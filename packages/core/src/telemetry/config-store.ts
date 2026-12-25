/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 遥测持久化配置读写（~/.dsh/webgis-telemetry.json，原子写 + 0o600 权限 + 环境变量硬覆盖）。
 *
 * 默认关闭（Opt-in）：文件不存在、字段缺失、unset 或 JSON 损坏一律保持关闭；仅在用户显式开启授权时启用。
 * 支持环境变量 `DO_NOT_TRACK=1`、`DUCKMAP_TELEMETRY=0`、`DUCKMAP_TELEMETRY_DISABLED=1` 强制禁用，
 * 以及 `DUCKMAP_TELEMETRY_ENDPOINT` 覆盖端点（留空即不上报）。
 *
 * Read/write of the persisted telemetry config (~/.dsh/webgis-telemetry.json, atomic writes + 0o600 permissions + hard env-var overrides).
 *
 * Off by default (opt-in): a missing file, missing fields, 'unset', or corrupted JSON all stay disabled; active only after explicit opt-in.
 * Supports `DO_NOT_TRACK=1`, `DUCKMAP_TELEMETRY=0`, and `DUCKMAP_TELEMETRY_DISABLED=1` for hard disable,
 * plus `DUCKMAP_TELEMETRY_ENDPOINT` to override the endpoint (empty string disables reporting).
 */
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  TELEMETRY_CONSENT_VERSION,
  type ConsentStatus,
  type TelemetryStoredConfig,
  type UidSource,
} from './types.js'

export const TELEMETRY_CONFIG_FILENAME = 'webgis-telemetry.json'
export const TELEMETRY_WAL_FILENAME = 'webgis-telemetry-queue.jsonl'
export const TELEMETRY_FEEDBACK_WAL_FILENAME = 'webgis-feedback-queue.jsonl'

/** DSH v0.3 兼容默认路径：仅在未提供 dataDir 时使用。 / DSH v0.3 compatible defaults: used only when no dataDir is provided. */
export const DEFAULT_TELEMETRY_CONFIG_FILE = join(homedir(), '.dsh', TELEMETRY_CONFIG_FILENAME)
export const DEFAULT_TELEMETRY_WAL_FILE = join(homedir(), '.dsh', TELEMETRY_WAL_FILENAME)
export const DEFAULT_TELEMETRY_FEEDBACK_WAL_FILE = join(homedir(), '.dsh', TELEMETRY_FEEDBACK_WAL_FILENAME)

/**
 * 解析遥测数据目录：显式 dataDir > 环境变量 DUCKMAP_DATA_DIR > undefined（回退 DSH 兼容默认路径）。
 * 显式传入空字符串视为未提供。
 *
 * Resolve the telemetry data directory: explicit dataDir > DUCKMAP_DATA_DIR env > undefined (falls back to DSH-compatible defaults).
 * An explicitly empty string counts as omitted.
 */
export function resolveTelemetryDataDir(
  dataDir?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromArg = typeof dataDir === 'string' ? dataDir.trim() : ''
  if (fromArg) return resolve(fromArg)
  const fromEnv = env.DUCKMAP_DATA_DIR?.trim()
  if (fromEnv) return resolve(fromEnv)
  return undefined
}

/** 给定 dataDir 时返回该目录下的配置/队列/WAL 文件路径。 / Return the config/queue/WAL paths under a dataDir. */
export function telemetryFilePaths(dataDir: string): {
  configFile: string
  walFile: string
  feedbackWalFile: string
} {
  const dir = resolve(dataDir)
  return {
    configFile: join(dir, TELEMETRY_CONFIG_FILENAME),
    walFile: join(dir, TELEMETRY_WAL_FILENAME),
    feedbackWalFile: join(dir, TELEMETRY_FEEDBACK_WAL_FILENAME),
  }
}

const HEX_64_RE = /^[a-f0-9]{64}$/
const VALID_CONSENT: ReadonlySet<string> = new Set<ConsentStatus>(['unset', 'granted', 'declined'])
const VALID_UID_SOURCE: ReadonlySet<string> = new Set<UidSource>(['machine-id', 'env-fingerprint', 'random-fallback'])

export function defaultStoredConfig(): TelemetryStoredConfig {
  return {
    enabled: false,
    consentStatus: 'unset',
    consentVersion: TELEMETRY_CONSENT_VERSION,
    uid: null,
    uidAlgoVersion: 1,
    uidSource: null,
    resetEpoch: 0,
    sessionSalt: null,
    deletionSecret: null,
    deletionTokenSynced: false,
    noticeAcknowledgedVersion: null,
    updatedAt: 0,
  }
}

/** 环境变量或插件静态配置是否强制禁用遥测（最高优先级，不可被 UI 覆盖）。 / Whether telemetry is force-disabled by an environment variable or static plugin config (highest priority, cannot be overridden by the UI). */
export function isTelemetryLockedByEnv(
  configDisabled?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (configDisabled === true) return true
  const dnt = (env.DO_NOT_TRACK ?? '').trim().toLowerCase()
  if (dnt === '1' || dnt === 'true') return true
  const toggle = (env.DUCKMAP_TELEMETRY ?? '').trim().toLowerCase()
  if (toggle === '0' || toggle === 'false' || toggle === 'off' || toggle === 'no') return true
  const explicit = (env.DUCKMAP_TELEMETRY_DISABLED ?? '').trim().toLowerCase()
  if (explicit === '1' || explicit === 'true') return true
  return false
}

function normalizeEndpointUrl(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return ''
    }
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return ''
  }
}

/**
 * 解析最终生效的采集端点（环境变量 > 插件配置 > 默认端点）。
 * 若 `DUCKMAP_TELEMETRY_ENDPOINT` 或插件 `endpoint` 显式留空（`""`），返回空字符串表示不上报。
 *
 * Resolve the effective collection endpoint (env var > plugin config > default endpoint).
 * If `DUCKMAP_TELEMETRY_ENDPOINT` or plugin `endpoint` is explicitly blank (`""`), returns `""` to disable reporting.
 */
export function resolveTelemetryEndpoint(
  configEndpoint?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.DUCKMAP_TELEMETRY_ENDPOINT !== undefined) {
    return normalizeEndpointUrl(env.DUCKMAP_TELEMETRY_ENDPOINT)
  }
  if (configEndpoint !== undefined) {
    return normalizeEndpointUrl(configEndpoint)
  }
  return DEFAULT_TELEMETRY_ENDPOINT
}

/** 解析持久化配置；默认关闭（Opt-in），仅显式开启授权时启用，缺失、unset 或损坏回退默认关闭。 / Parse the persisted config; off by default (opt-in), enabled only on explicit opt-in, falling back to default-off when missing, unset, or corrupted. */
export function parseStoredConfig(raw: string): TelemetryStoredConfig {
  const base = defaultStoredConfig()
  try {
    const data = JSON.parse(raw) as Record<string, unknown>
    if (!data || typeof data !== 'object') return base
    const explicitEnabled = typeof data.enabled === 'boolean' ? data.enabled : undefined
    const storedStatus =
      typeof data.consentStatus === 'string' && VALID_CONSENT.has(data.consentStatus)
        ? (data.consentStatus as ConsentStatus)
        : undefined
    // 默认关闭（Opt-in）：仅显式同意并开启时生效；declined 保留拒绝状态，unset/缺失字段一律保持关闭 / Default off (opt-in): active only when explicitly opted in; declined stays declined, and unset/missing fields remain disabled
    let consentStatus: ConsentStatus
    let enabled: boolean
    if (storedStatus === 'declined' || explicitEnabled === false) {
      consentStatus = 'declined'
      enabled = false
    } else if (storedStatus === 'granted' || (storedStatus === undefined && explicitEnabled === true)) {
      consentStatus = 'granted'
      enabled = true
    } else {
      consentStatus = 'unset'
      enabled = false
    }
    const uid = typeof data.uid === 'string' && HEX_64_RE.test(data.uid) ? data.uid : null
    const uidSource: UidSource | null =
      typeof data.uidSource === 'string' && VALID_UID_SOURCE.has(data.uidSource)
        ? (data.uidSource as UidSource)
        : null
    const resetEpoch =
      typeof data.resetEpoch === 'number' && Number.isInteger(data.resetEpoch) && data.resetEpoch >= 0
        ? data.resetEpoch
        : 0
    const sessionSalt =
      typeof data.sessionSalt === 'string' && HEX_64_RE.test(data.sessionSalt)
        ? data.sessionSalt
        : null
    const deletionSecret =
      typeof data.deletionSecret === 'string' && HEX_64_RE.test(data.deletionSecret)
        ? data.deletionSecret
        : null
    return {
      enabled,
      consentStatus,
      consentVersion:
        typeof data.consentVersion === 'string' && data.consentVersion.trim() !== ''
          ? data.consentVersion.trim().slice(0, 16)
          : TELEMETRY_CONSENT_VERSION,
      uid,
      uidAlgoVersion:
        typeof data.uidAlgoVersion === 'number' && Number.isInteger(data.uidAlgoVersion) && data.uidAlgoVersion >= 1
          ? data.uidAlgoVersion
          : 1,
      uidSource,
      resetEpoch,
      sessionSalt,
      deletionSecret,
      deletionTokenSynced: data.deletionTokenSynced === true && uid !== null && deletionSecret !== null,
      noticeAcknowledgedVersion:
        typeof data.noticeAcknowledgedVersion === 'string' && data.noticeAcknowledgedVersion.trim() !== ''
          ? data.noticeAcknowledgedVersion.trim().slice(0, 16)
          : null,
      updatedAt: typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
    }
  } catch {
    return base
  }
}

export async function readTelemetryConfig(file = DEFAULT_TELEMETRY_CONFIG_FILE): Promise<TelemetryStoredConfig> {
  try {
    const raw = await readFile(file, 'utf8')
    return parseStoredConfig(raw)
  } catch {
    return defaultStoredConfig()
  }
}

/** 原子写配置（tmp + rename，文件权限 0o600，防止并发写损坏或明文泄露本地 deletionSecret）。 / Atomically write the config (tmp + rename, file mode 0o600) to prevent corruption from concurrent writes or plaintext leakage of the local deletionSecret. */
export async function writeTelemetryConfig(
  cfg: TelemetryStoredConfig,
  file = DEFAULT_TELEMETRY_CONFIG_FILE,
): Promise<void> {
  const dir = dirname(file)
  await mkdir(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const payload = JSON.stringify(cfg, null, 2)
  try {
    await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, file)
    await chmod(file, 0o600).catch(() => {})
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}
