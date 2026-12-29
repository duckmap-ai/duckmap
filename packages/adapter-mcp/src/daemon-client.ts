/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 共享本地守护进程客户端侧工具（发现文件、原子启动锁、健康探测、spawn 与 HTTP 客户端）。
 * - `ensureDaemonRunning()` 通过 `<dataDir>/daemon.lock` 原子目录锁串行化启动，
 *   保证多个并发 MCP 桥接进程同时启动时只拉起 1 个守护进程；
 * - 存活判断绝不只看 PID：必须通过带 Bearer token 的 `/webgis/_daemon/health`
 *   校验 instanceId / version / pid 完全匹配。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isProcessAlive, writeFileAtomic } from '@duckmap/core'
import type { McpToolProfile } from './profiles.js'
import { DUCKMAP_MCP_VERSION } from './version.js'

export const DAEMON_DISCOVERY_FILENAME = 'daemon.json'
export const DAEMON_LOCK_DIRNAME = 'daemon.lock'
export const DAEMON_LOCK_STALE_MS = 15_000
export const DAEMON_START_TIMEOUT_MS = 8_000
export const DAEMON_DEFAULT_PORT_START = 18920
export const DAEMON_DEFAULT_PORT_SPAN = 20
export const DAEMON_DEFAULT_MAX_SESSIONS = 32
export const DAEMON_DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000
export const DAEMON_MAX_BODY_BYTES = 16 * 1024 * 1024
export const DAEMON_RELEASE_TIMEOUT_MS = 800
export const DAEMON_HEALTH_TIMEOUT_MS = 900

export interface DaemonDiscovery {
  version: string
  instanceId: string
  pid: number
  port: number
  token: string
  startedAt: number
}

export type DaemonUnavailableCode =
  | 'DAEMON_UNAVAILABLE'
  | 'DAEMON_SANDBOX'
  | 'DAEMON_TIMEOUT'
  | 'DAEMON_VERSION_MISMATCH'

/**
 * 轻量 SemVer 2.0.0 比较函数（支持 prerelease，如 `0.4.0-dev.0 < 0.4.0-rc.2 < 0.4.0 < 0.4.1`，忽略 `+build`）。
 * 返回 `< 0` 表示 `a < b`，`0` 表示相等，`> 0` 表示 `a > b`。
 */
export function compareSemver(a: string, b: string): number {
  const parse = (raw: string): { core: [number, number, number]; pre: string[] } | null => {
    const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned)
    if (!match) return null
    return {
      core: [Number(match[1]), Number(match[2]), Number(match[3])],
      pre: match[4] ? match[4].split('.') : [],
    }
  }
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) {
    const sa = a.trim()
    const sb = b.trim()
    return sa === sb ? 0 : sa < sb ? -1 : 1
  }
  for (let i = 0; i < 3; i++) {
    if (pa.core[i]! !== pb.core[i]!) return pa.core[i]! - pb.core[i]!
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    const ia = pa.pre[i]
    const ib = pb.pre[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    if (ia === ib) continue
    const na = /^\d+$/.test(ia) ? Number(ia) : null
    const nb = /^\d+$/.test(ib) ? Number(ib) : null
    if (na !== null && nb !== null) return na - nb
    if (na !== null) return -1
    if (nb !== null) return 1
    return ia < ib ? -1 : 1
  }
  return 0
}

export class DaemonUnavailableError extends Error {
  readonly code: DaemonUnavailableCode
  constructor(code: DaemonUnavailableCode, message: string) {
    super(message)
    this.name = 'DaemonUnavailableError'
    this.code = code
  }
}

export interface DaemonHealthResponse {
  ok: true
  version: string
  instanceId: string
  workerId: string
  pid: number
  port: number
  startedAt: number
  activeSessions: number
  activeLeases?: number
  inFlightCalls: number
  sseClients: number
  activeGeoJobs: number
  runningSql: number
}

export type DaemonProbeResult =
  | { state: 'ok'; version: string; health: DaemonHealthResponse }
  | { state: 'version-mismatch'; version: string; comparison: number; health: DaemonHealthResponse }
  | { state: 'unhealthy' }

export interface DaemonWorkspaceInfo {
  dir: string | null
  source: string | null
  mapsDir: string | null
  roots: string[]
  candidateDir: string | null
  projectPath: string | null
}

export interface DaemonSessionRecord {
  id: string
  role: 'agent' | 'manual'
  label?: string
  computeMode?: 'shared' | 'dedicated'
  workerId?: string
  createdAt: number
  lastActivityAt: number
  dehydrated: boolean
  snapshotPath?: string
}

export interface DaemonSessionListResponse {
  ok: true
  instanceId: string
  maxSessions: number
  activeSessionId: string | null
  sessions: Array<DaemonSessionRecord & {
    active: boolean
    leased: boolean
    activeLeases: number
    sseClients: number
    workbenchUrl: string
    workspace: DaemonWorkspaceInfo
  }>
  snapshots: Array<{ sessionId: string; fileName: string; path: string; bytes: number; updatedAt: number }>
}

export interface DaemonAttachRequest {
  explicitSessionId?: string
  host?: string
  hostSessionId?: string
  clientName?: string
  /** 调用方客户端版本号（向后兼容可选字段，供 Agent 接入状态聚合展示）。 */
  clientVersion?: string
  /** 调用方传输通道类型（向后兼容可选字段：'mcp' | 'cli'）。 */
  transport?: 'mcp' | 'cli'
  cwd?: string | null
  label?: string
  leaseId?: string
  /** 计算隔离模式（预留多实例扩展位：'shared' 共享池 | 'dedicated' 独立计算实例）。 */
  computeMode?: 'shared' | 'dedicated'
  /** 桥接进程 PID；守护进程据此在宿主被 SIGKILL 后立即判定旧租约失效并允许同粘性键无缝重连。 / Bridge PID; lets the daemon treat a killed host's lease as dead immediately and allow seamless sticky reattach. */
  bridgePid?: number
}

export interface DaemonAttachResponse {
  ok: boolean
  sessionId?: string
  leaseId?: string
  reattached?: boolean
  resumed?: boolean
  tier?: string
  workbenchUrl?: string
  workspace?: DaemonWorkspaceInfo
  session?: DaemonSessionRecord
  code?: string
  message?: string
  activeSessionId?: string | null
}

export interface DaemonClientInfo {
  name?: string
  version?: string
}

export interface DaemonCallRequest {
  sessionId: string
  toolName: string
  args?: Record<string, unknown>
  locale?: 'zh' | 'en'
  hostContext?: Record<string, unknown>
  roots?: string[]
  leaseId?: string
  profile?: McpToolProfile
  /** 调用方 MCP 客户端自报身份（用于逐调用遥测环境归属，绝不回写共享 resolver）。 / Calling MCP client identity for per-call telemetry attribution without mutating the shared resolver. */
  clientInfo?: DaemonClientInfo
}

export interface DaemonCallResponse {
  ok: boolean
  isError?: boolean
  content?: Array<Record<string, unknown>>
  activated?: boolean
  workspace?: DaemonWorkspaceInfo
  code?: string
  message?: string
}

export interface DaemonToolTelemetryHostContext {
  host?: string
  hostVersion?: string
  cwd?: string
  workspaceAvailable?: boolean
  modelProvider?: string
  modelName?: string
}

export interface DaemonToolTelemetryRequest {
  toolName: string
  ok: boolean
  errorCode?: string
  durationMs?: number
  sessionId?: string
  clientInfo?: DaemonClientInfo
  hostContext?: DaemonToolTelemetryHostContext
}

export interface DaemonResponse<T = Record<string, unknown>> {
  status: number
  body: T
}

export function daemonDiscoveryPath(dataDir: string): string {
  return join(dataDir, DAEMON_DISCOVERY_FILENAME)
}

export function daemonLockPath(dataDir: string): string {
  return join(dataDir, DAEMON_LOCK_DIRNAME)
}

export function daemonBaseUrl(discovery: Pick<DaemonDiscovery, 'port'>): string {
  return `http://127.0.0.1:${discovery.port}`
}

export function resolveDaemonDataDir(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromArg = explicit?.trim()
  if (fromArg) return resolve(fromArg)
  const fromEnv = env.DUCKMAP_DATA_DIR?.trim()
  if (fromEnv) return resolve(fromEnv)
  return join(homedir(), '.duckmap')
}

function isSandboxFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
}

/** 确保数据目录存在并收紧权限（POSIX 下 0700）。 */
export async function ensureDaemonDataDir(dataDir: string): Promise<void> {
  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(dataDir, 0o700).catch(() => {})
    }
  } catch (err) {
    if (isSandboxFsError(err)) {
      throw new DaemonUnavailableError(
        'DAEMON_SANDBOX',
        `data directory is not writable: ${dataDir} (${(err as NodeJS.ErrnoException).code ?? String(err)})`,
      )
    }
    throw new DaemonUnavailableError(
      'DAEMON_UNAVAILABLE',
      `failed to prepare data directory ${dataDir}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

export function isValidDaemonDiscovery(value: unknown): value is DaemonDiscovery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.version === 'string' && rec.version.length > 0
    && typeof rec.instanceId === 'string' && rec.instanceId.length > 0
    && typeof rec.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 0
    && typeof rec.port === 'number' && Number.isInteger(rec.port) && rec.port > 0 && rec.port <= 65535
    && typeof rec.token === 'string' && rec.token.length >= 16
    && typeof rec.startedAt === 'number' && Number.isFinite(rec.startedAt)
  )
}

export async function readDaemonDiscovery(dataDir: string): Promise<DaemonDiscovery | null> {
  try {
    const raw = await readFile(daemonDiscoveryPath(dataDir), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    return isValidDaemonDiscovery(parsed) ? parsed : null
  } catch {
    return null
  }
}

export async function writeDaemonDiscovery(dataDir: string, discovery: DaemonDiscovery): Promise<void> {
  await ensureDaemonDataDir(dataDir)
  await writeFileAtomic(daemonDiscoveryPath(dataDir), JSON.stringify(discovery, null, 2), { mode: 0o600 })
  if (process.platform !== 'win32') {
    await chmod(daemonDiscoveryPath(dataDir), 0o600).catch(() => {})
  }
}

/** 仅当发现文件仍属于当前实例时才删除，避免误删新守护进程的发现文件。 */
export async function removeDaemonDiscoveryIfMatches(dataDir: string, instanceId: string): Promise<void> {
  const path = daemonDiscoveryPath(dataDir)
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw) as Partial<DaemonDiscovery>
    if (parsed?.instanceId !== instanceId) return
    await unlink(path)
  } catch {
    // 文件不存在或已损坏：忽略
  }
}

export function daemonRequestHeaders(discovery: Pick<DaemonDiscovery, 'token'>): Record<string, string> {
  return { Authorization: `Bearer ${discovery.token}` }
}

/** 结构化健康探针：校验 instanceId / pid / port 与真实 health.version，区分同版本、版本不匹配与不可达。 */
export async function probeDaemon(
  discovery: DaemonDiscovery,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch; expectedVersion?: string } = {},
): Promise<DaemonProbeResult> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const expectedVersion = opts.expectedVersion ?? DUCKMAP_MCP_VERSION
  try {
    const res = await fetchImpl(`${daemonBaseUrl(discovery)}/webgis/_daemon/health`, {
      method: 'GET',
      headers: daemonRequestHeaders(discovery),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DAEMON_HEALTH_TIMEOUT_MS),
    })
    if (res.status !== 200) return { state: 'unhealthy' }
    const body = (await res.json()) as Partial<DaemonHealthResponse>
    if (
      body?.ok !== true
      || body.instanceId !== discovery.instanceId
      || body.pid !== discovery.pid
      || body.port !== discovery.port
      || typeof body.version !== 'string'
      || !body.version.trim()
    ) {
      return { state: 'unhealthy' }
    }
    const health = body as DaemonHealthResponse
    const comparison = compareSemver(health.version, expectedVersion)
    if (comparison === 0) {
      return { state: 'ok', version: health.version, health }
    }
    return { state: 'version-mismatch', version: health.version, comparison, health }
  } catch {
    return { state: 'unhealthy' }
  }
}

/** 通过带 token 的 health 接口做完整存活校验（不信任 PID 存在性；仅同版本健康返回 true）。 */
export async function probeDaemonHealth(
  discovery: DaemonDiscovery,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch; expectedVersion?: string } = {},
): Promise<boolean> {
  const expectedVersion = opts.expectedVersion ?? DUCKMAP_MCP_VERSION
  if (discovery.version !== expectedVersion) return false
  const probe = await probeDaemon(discovery, opts)
  return probe.state === 'ok'
}

export interface DaemonClientOptions {
  fetchImpl?: typeof fetch
}

export class DaemonClient {
  readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(
    readonly discovery: DaemonDiscovery,
    opts: DaemonClientOptions = {},
  ) {
    this.baseUrl = daemonBaseUrl(discovery)
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  async request<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    opts: { timeoutMs?: number } = {},
  ): Promise<DaemonResponse<T>> {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`
    const headers: Record<string, string> = daemonRequestHeaders(this.discovery)
    let payload: string | undefined
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const init: RequestInit = {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    }
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      init.signal = AbortSignal.timeout(opts.timeoutMs)
    }
    const res = await this.fetchImpl(url, init)
    const text = await res.text()
    let parsed: unknown
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = { ok: false, error: text.slice(0, 500) }
    }
    return { status: res.status, body: parsed as T }
  }

  get<T = Record<string, unknown>>(path: string, opts?: { timeoutMs?: number }): Promise<DaemonResponse<T>> {
    return this.request<T>('GET', path, undefined, opts)
  }

  post<T = Record<string, unknown>>(path: string, body?: unknown, opts?: { timeoutMs?: number }): Promise<DaemonResponse<T>> {
    return this.request<T>('POST', path, body ?? {}, opts)
  }

  health(opts?: { timeoutMs?: number }): Promise<DaemonResponse<DaemonHealthResponse>> {
    return this.get<DaemonHealthResponse>('/webgis/_daemon/health', opts)
  }

  tools(opts?: { timeoutMs?: number; profile?: McpToolProfile }): Promise<DaemonResponse<{ ok: boolean; tools: Array<Record<string, unknown>>; instanceId?: string; version?: string }>> {
    const query = opts?.profile === 'lite' ? '?profile=lite' : opts?.profile === 'full' ? '?profile=full' : ''
    return this.get(`/webgis/_daemon/tools${query}`, opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined)
  }

  prompts(opts?: { timeoutMs?: number }): Promise<DaemonResponse<{ ok: boolean; systemPrompts?: Record<string, string> }>> {
    return this.get('/webgis/_daemon/prompts', opts)
  }

  attach(payload: DaemonAttachRequest, opts?: { timeoutMs?: number }): Promise<DaemonResponse<DaemonAttachResponse>> {
    return this.post('/webgis/_daemon/session/attach', payload, opts)
  }

  release(sessionId: string, leaseId: string, opts?: { timeoutMs?: number }): Promise<DaemonResponse<{ ok: boolean; released?: boolean; sessionId?: string }>> {
    return this.post('/webgis/_daemon/session/release', { sessionId, leaseId }, opts)
  }

  list(opts?: { timeoutMs?: number }): Promise<DaemonResponse<DaemonSessionListResponse>> {
    return this.post('/webgis/_daemon/session/list', {}, opts)
  }

  create(payload: { sessionId?: string; label?: string; workdir?: string; activate?: boolean; role?: 'agent' | 'manual' }, opts?: { timeoutMs?: number }): Promise<DaemonResponse<Record<string, unknown>>> {
    return this.post('/webgis/_daemon/session/create', payload, opts)
  }

  resume(payload: { sessionId: string; label?: string; workdir?: string; activate?: boolean }, opts?: { timeoutMs?: number }): Promise<DaemonResponse<Record<string, unknown>>> {
    return this.post('/webgis/_daemon/session/resume', payload, opts)
  }

  close(sessionId: string, opts?: { timeoutMs?: number }): Promise<DaemonResponse<Record<string, unknown>>> {
    return this.post('/webgis/_daemon/session/close', { sessionId }, opts)
  }

  workdir(payload: { sessionId: string; action: string; dir?: string | null; roots?: string[]; filePath?: string; leaseId?: string }, opts?: { timeoutMs?: number }): Promise<DaemonResponse<{ ok: boolean; workspace?: DaemonWorkspaceInfo; code?: string; message?: string }>> {
    return this.post('/webgis/_daemon/session/workdir', payload, opts)
  }

  state(sessionId: string, opts?: { timeoutMs?: number; leaseId?: string }): Promise<DaemonResponse<Record<string, unknown>>> {
    return this.post(
      '/webgis/_daemon/state',
      { sessionId, ...(opts?.leaseId ? { leaseId: opts.leaseId } : {}) },
      opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined,
    )
  }

  navigate(payload: { sessionId: string; lng: number; lat: number; zoom?: number; leaseId?: string }, opts?: { timeoutMs?: number }): Promise<DaemonResponse<Record<string, unknown>>> {
    return this.post('/webgis/_daemon/navigate', payload, opts)
  }

  exportImage(sessionId: string, opts?: { timeoutMs?: number; leaseId?: string }): Promise<DaemonResponse<Record<string, unknown>>> {
    return this.post(
      '/webgis/_daemon/export-image',
      { sessionId, ...(opts?.leaseId ? { leaseId: opts.leaseId } : {}) },
      opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined,
    )
  }

  call(payload: DaemonCallRequest, opts?: { timeoutMs?: number }): Promise<DaemonResponse<DaemonCallResponse>> {
    return this.post('/webgis/_daemon/call', payload, opts)
  }

  /** 上报桥接层本地处理的编排工具调用遥测（Fire-and-forget，调用方负责忽略失败）。 / Report telemetry for bridge-local orchestration tool calls. */
  reportToolTelemetry(payload: DaemonToolTelemetryRequest, opts?: { timeoutMs?: number }): Promise<DaemonResponse<{ ok?: boolean }>> {
    return this.post('/webgis/_daemon/tool-telemetry', payload, opts)
  }

  /** 请求空闲守护进程优雅退出（用于高版本平滑接管首选端口；忙碌时返回 409 DAEMON_BUSY）。 */
  shutdown(opts?: { timeoutMs?: number }): Promise<DaemonResponse<{ ok?: boolean; code?: string; message?: string }>> {
    return this.post('/webgis/_daemon/shutdown', {}, opts)
  }
}

// ---- Startup lock (atomic mkdir + stale recovery) ----

interface LockOwnerMeta {
  pid: number
  ts: number
  ownerId: string
}

async function readLockOwner(lockPath: string): Promise<{ raw: string; meta: LockOwnerMeta | null } | null> {
  try {
    const raw = await readFile(join(lockPath, 'owner.json'), 'utf8')
    let meta: LockOwnerMeta | null = null
    try {
      const parsed = JSON.parse(raw) as Partial<LockOwnerMeta>
      if (
        typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
        && typeof parsed.ts === 'number' && Number.isFinite(parsed.ts)
        && typeof parsed.ownerId === 'string'
      ) {
        meta = { pid: parsed.pid, ts: parsed.ts, ownerId: parsed.ownerId }
      }
    } catch {
      meta = null
    }
    return { raw, meta }
  } catch {
    return null
  }
}

/**
 * 尝试获取启动锁：成功返回 ownerId，锁被他人持有返回 null。
 * 过期锁（owner 进程已退出或超过 staleMs）通过 rename+CAS 校验安全回收。
 */
export async function acquireDaemonLock(
  lockPath: string,
  opts: { staleMs?: number } = {},
): Promise<string | null> {
  const staleMs = opts.staleMs ?? DAEMON_LOCK_STALE_MS
  const ownerId = randomBytes(8).toString('hex')

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await mkdir(lockPath)
      try {
        await writeFileAtomic(
          join(lockPath, 'owner.json'),
          JSON.stringify({ pid: process.pid, ts: Date.now(), ownerId } satisfies LockOwnerMeta),
          { mode: 0o600 },
        )
      } catch (err) {
        await rm(lockPath, { recursive: true, force: true }).catch(() => {})
        throw err
      }
      return ownerId
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code !== 'EEXIST') throw err
    }

    const lockStat = await stat(lockPath).catch(() => null)
    if (!lockStat) continue
    const observed = await readLockOwner(lockPath)
    const ts = observed?.meta?.ts ?? lockStat.mtimeMs
    const age = Date.now() - ts
    const ownerDead = observed?.meta ? !isProcessAlive(observed.meta.pid) : false
    if (!ownerDead && age <= staleMs) {
      return null
    }

    // 回收前用 rename 原子抢占 + 元数据/ino 对比，避免误删他人刚重新获取的新锁。
    const tombstone = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString('hex')}`
    try {
      await rename(lockPath, tombstone)
    } catch {
      continue
    }
    const grabbed = await readLockOwner(tombstone)
    const grabbedStat = await stat(tombstone).catch(() => null)
    const inoChanged = Boolean(lockStat.ino && grabbedStat?.ino && lockStat.ino !== grabbedStat.ino)
    const rawChanged = (observed?.raw ?? null) !== (grabbed?.raw ?? null)
    if (rawChanged || inoChanged) {
      // 抢到的是别人才创建的新锁：尽量原样放回。
      await rename(tombstone, lockPath).catch(() => {})
      return null
    }
    await rm(tombstone, { recursive: true, force: true }).catch(() => {})
  }
  return null
}

export async function releaseDaemonLock(lockPath: string, ownerId: string): Promise<void> {
  try {
    const owner = await readLockOwner(lockPath)
    if (owner?.meta?.ownerId !== ownerId) return
    await rm(lockPath, { recursive: true, force: true })
  } catch {
    // 忽略释放失败
  }
}

export interface EnsureDaemonOptions {
  dataDir?: string
  /** 合并到子进程环境的覆盖项（测试注入 DUCKMAP_* 用）。 */
  env?: Record<string, string | undefined>
  port?: number
  maxSessions?: number
  idleTimeoutMs?: number
  sessionDehydrateMs?: number
  memoryLimit?: string
  lang?: 'zh' | 'en'
  /** 默认工具档位（仅在守护进程自身未带 `--profile` 且环境变量未设置时兜底）。 / Default tool profile fallback for the spawned daemon. */
  profile?: McpToolProfile
  verbose?: boolean
  /** 默认 true；false 时只探测/等待，不拉起新守护进程。 */
  spawn?: boolean
  daemonEntry?: string
  startTimeoutMs?: number
  lockStaleMs?: number
  /** 可选期望版本号覆盖（测试版本矩阵用；默认当前 `DUCKMAP_MCP_VERSION`）。 */
  expectedVersion?: string
  /** 可选 fetch 实现注入（测试用）。 */
  fetchImpl?: typeof fetch
}

export function resolveDaemonEntryPath(): string {
  return fileURLToPath(new URL('./cli.js', import.meta.url))
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function spawnDaemonProcess(
  dataDir: string,
  opts: EnsureDaemonOptions,
): { pid: number | undefined; getFailure: () => Error | null } {
  const entry = opts.daemonEntry ?? resolveDaemonEntryPath()
  if (!existsSync(entry)) {
    throw new DaemonUnavailableError('DAEMON_UNAVAILABLE', `daemon entry not found: ${entry}`)
  }
  const args = [entry, '__daemon', '--data-dir', dataDir]
  if (typeof opts.port === 'number') args.push('--port', String(opts.port))
  if (typeof opts.maxSessions === 'number') args.push('--max-sessions', String(opts.maxSessions))
  if (typeof opts.idleTimeoutMs === 'number') args.push('--idle-timeout-ms', String(opts.idleTimeoutMs))
  if (typeof opts.sessionDehydrateMs === 'number') args.push('--dehydrate-ms', String(opts.sessionDehydrateMs))
  if (opts.memoryLimit?.trim()) args.push('--memory-limit', opts.memoryLimit.trim())
  if (opts.lang) args.push('--lang', opts.lang)
  if (opts.profile) args.push('--profile', opts.profile)
  if (opts.verbose) args.push('--verbose')
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env,
    cwd: process.cwd(),
  })
  let failure: Error | null = null
  child.once('error', (err) => {
    failure = err
  })
  child.once('exit', (code, signal) => {
    if (!failure) {
      failure = new Error(`daemon exited early (code=${code ?? 'null'}, signal=${signal ?? 'none'})`)
    }
  })
  child.unref()
  return { pid: child.pid, getFailure: () => failure }
}

/**
 * 确保共享本地守护进程可用：
 * - 同版本健康实例：直接复用；
 * - 更高版本实例在运行：严禁覆盖 `daemon.json` 或重复拉起，抛出 `DAEMON_VERSION_MISMATCH` 供 CLI 安全回退；
 * - 更低版本实例在运行：持锁后先尝试优雅 `/shutdown` 接管首选端口；若旧实例忙碌（409）或不支持（404/405），
 *   不强杀旧实例，在下一空闲端口拉起新守护进程并原子更新发现文件。
 */
export async function ensureDaemonRunning(opts: EnsureDaemonOptions = {}): Promise<DaemonDiscovery> {
  const dataDir = resolveDaemonDataDir(opts.dataDir, opts.env ? { ...process.env, ...opts.env } : process.env)
  const expectedVersion = opts.expectedVersion ?? DUCKMAP_MCP_VERSION
  const fetchImpl = opts.fetchImpl ?? fetch
  const startTimeoutMs = opts.startTimeoutMs ?? DAEMON_START_TIMEOUT_MS
  const deadline = Date.now() + startTimeoutMs

  const inspectExisting = async (): Promise<{ disc: DaemonDiscovery; probe: DaemonProbeResult } | null> => {
    const disc = await readDaemonDiscovery(dataDir)
    if (!disc) return null
    const probe = await probeDaemon(disc, { expectedVersion, fetchImpl })
    return { disc, probe }
  }

  const throwIfNewerDaemon = (probe: DaemonProbeResult): void => {
    if (probe.state === 'version-mismatch' && probe.comparison > 0) {
      throw new DaemonUnavailableError(
        'DAEMON_VERSION_MISMATCH',
        `running local daemon (v${probe.version}) is newer than this duckmap-mcp client (v${expectedVersion}); upgrade global duckmap-mcp (npm i -g duckmap-mcp@latest)`,
      )
    }
  }

  const existing = await inspectExisting()
  if (existing) {
    if (existing.probe.state === 'ok') return existing.disc
    throwIfNewerDaemon(existing.probe)
  }

  await ensureDaemonDataDir(dataDir)
  const lockPath = daemonLockPath(dataDir)
  let lastReason = 'daemon did not become healthy in time'

  while (Date.now() < deadline) {
    let ownerId: string | null = null
    try {
      ownerId = await acquireDaemonLock(lockPath, { staleMs: opts.lockStaleMs })
    } catch (err) {
      if (err instanceof DaemonUnavailableError) throw err
      if (isSandboxFsError(err)) {
        throw new DaemonUnavailableError(
          'DAEMON_SANDBOX',
          `data directory is not writable: ${dataDir} (${(err as NodeJS.ErrnoException).code ?? String(err)})`,
        )
      }
      throw new DaemonUnavailableError(
        'DAEMON_UNAVAILABLE',
        `failed to acquire daemon startup lock: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    if (ownerId) {
      try {
        const again = await inspectExisting()
        if (again) {
          if (again.probe.state === 'ok') return again.disc
          throwIfNewerDaemon(again.probe)
        }
        if (opts.spawn === false) {
          throw new DaemonUnavailableError('DAEMON_UNAVAILABLE', 'no healthy local daemon is running')
        }
        // 高版本客户端遇到低版本存活 daemon：先尝试优雅关闭空闲旧实例以平滑接管首选端口。
        if (again && again.probe.state === 'version-mismatch' && again.probe.comparison < 0) {
          const oldClient = new DaemonClient(again.disc, { fetchImpl })
          try {
            const shut = await oldClient.shutdown({ timeoutMs: 1500 })
            if (shut.status === 200 && shut.body?.ok === true) {
              const waitExitUntil = Math.min(deadline, Date.now() + 2000)
              while (Date.now() < waitExitUntil) {
                const curDisc = await readDaemonDiscovery(dataDir)
                if (!curDisc || curDisc.instanceId !== again.disc.instanceId) break
                const stillUp = await probeDaemon(again.disc, {
                  expectedVersion: again.probe.version,
                  fetchImpl,
                  timeoutMs: 300,
                })
                if (stillUp.state === 'unhealthy') break
                await delay(80)
              }
            }
          } catch {
            // 旧实例忙碌、不支持 /shutdown 或超时：绝不强杀，继续在下一空闲端口拉起新实例
          }
        }
        const child = spawnDaemonProcess(dataDir, opts)
        while (Date.now() < deadline) {
          const current = await inspectExisting()
          if (current?.probe.state === 'ok') return current.disc
          const failure = child.getFailure()
          if (failure) {
            lastReason = failure.message
            break
          }
          await delay(100)
        }
        throw new DaemonUnavailableError(
          Date.now() >= deadline ? 'DAEMON_TIMEOUT' : 'DAEMON_UNAVAILABLE',
          `local daemon failed to start: ${lastReason}`,
        )
      } finally {
        await releaseDaemonLock(lockPath, ownerId)
      }
    }

    // 另一个进程正在启动：等待其发布发现文件。
    const current = await inspectExisting()
    if (current) {
      if (current.probe.state === 'ok') return current.disc
      throwIfNewerDaemon(current.probe)
    }
    await delay(100)
  }

  throw new DaemonUnavailableError('DAEMON_TIMEOUT', `timed out waiting for local daemon to start: ${lastReason}`)
}
