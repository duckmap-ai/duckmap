/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 遥测上下文解析器（TelemetryContextResolver）与 Cordis 旁路观测器：
 * - 固定标识 `surface: 'dsh'`、`host_name: 'dsh'`；
 * - 4 级 `dsh_version` 探测（环境变量 -> 宿主 @deepseek-ai 包版本 -> argv 入口包 -> 'unknown'）；
 * - 4 级会话模型解析 + 500 条有界 LRU 缓存；
 * - 严格 opt-in：仅在 `engine.isEnabled()` 为 true 时记录耗时与事件，关闭态零事件、零业务副作用；
 * - 绝不读取工具入参、工具正文、用户或助手对话内容。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DUCKMAP_CORE_VERSION,
  sanitizeHostVersion,
  sanitizeLocale,
  sanitizeVersion,
  type TelemetryContextResolverLike,
  type TelemetryEnv,
} from '@duckmap/core'
import { getOptionalDshService, type DshOptionalServiceContextLike } from './dsh-workdir.js'

export const DEFAULT_DSH_MODEL_CACHE_SIZE = 500
const MAX_MODEL_PROVIDER_LEN = 64
const MAX_MODEL_NAME_LEN = 128
const MAX_TIMING_ENTRIES = 500
const TIMING_TTL_MS = 5 * 60 * 1000

export interface DshModelPair {
  provider: string | null
  model: string | null
}

export interface DshAgentLike {
  id?: string
  model?: {
    current?: () => { provider?: unknown; model?: unknown } | undefined
  }
  options?: {
    provider?: unknown
    model?: unknown
  }
  session?: {
    requestContext?: () => { provider?: unknown; model?: unknown } | undefined
    requestHeader?: () => { config?: { provider?: unknown; model?: unknown } } | undefined
  }
}

export interface DetectDshVersionOptions {
  env?: NodeJS.ProcessEnv
  /** 可选注入包版本解析器（便于测试 Tier 2，不依赖真实宿主依赖树）。 */
  resolvePackageVersion?: (pkgId: string) => string | undefined
  /** 可选覆盖启动脚本路径（便于测试 Tier 3）。 */
  argvEntry?: string | undefined
}

export interface DshTelemetryResolverOverrides {
  pluginVersion?: string
  dshVersion?: string
  os?: TelemetryEnv['os']
  arch?: TelemetryEnv['arch']
  locale?: string
  maxModelCacheSize?: number
  detectVersionOpts?: DetectDshVersionOptions
}

export interface DshTelemetryContextLike extends DshOptionalServiceContextLike {
  on?(event: string, listener: (...args: any[]) => any): (() => void) | void
}

export interface DshTelemetryEngineLike {
  readonly contextResolver: {
    resolveModel(rawSessionId?: string | null, agentHint?: DshAgentLike | null): DshModelPair
    recordSessionModel?(rawSessionId: string | undefined, provider: unknown, model: unknown): DshModelPair | null | undefined
    deleteSession?(rawSessionId: string | undefined): void
  }
  isEnabled(): boolean
  track(
    input: {
      source: 'host' | 'client'
      type: 'lifecycle' | 'session' | 'tool' | 'map' | 'export' | 'project' | 'error' | 'ui'
      name: string
      rawSessionId?: string
      status?: 'ok' | 'error' | 'canceled'
      errorCode?: string | null
      durationMs?: number | null
      properties?: Record<string, unknown>
    },
    agentHint?: DshAgentLike | null,
  ): void
}

export interface DshTelemetryObserversOptions {
  /** 可选：读取某会话当前图层数（仅转为离散分桶，绝不读取图层名/业务数据）。 */
  getLayerCount?: (sessionId: string) => number
}

function normalizeOs(raw: string): TelemetryEnv['os'] {
  if (raw === 'darwin' || raw === 'win32' || raw === 'linux') return raw
  return 'unknown'
}

function normalizeArch(raw: string): TelemetryEnv['arch'] {
  if (raw === 'arm64' || raw === 'x64' || raw === 'ia32') return raw
  return 'unknown'
}

function sanitizeAsciiField(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/[^\x20-\x7e]/g, '').slice(0, maxLen)
  return cleaned.length > 0 ? cleaned : null
}

function sanitizeUtf8Field(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, maxLen)
  return cleaned.length > 0 ? cleaned : null
}

function sanitizeErrorCode(raw: unknown): string | null {
  if (raw == null) return null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed || /[\s/\\]/.test(trimmed)) return 'UNKNOWN_ERROR'
    const cleaned = trimmed.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 64)
    return cleaned || 'UNKNOWN_ERROR'
  }
  return 'UNKNOWN_ERROR'
}

function bucketCount(n: number | undefined | null): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0'
  if (n <= 10) return '1_10'
  if (n <= 100) return '11_100'
  if (n <= 1_000) return '101_1k'
  if (n <= 10_000) return '1k_10k'
  if (n <= 100_000) return '10k_100k'
  return '100k+'
}

function normalizeModelPair(provider: unknown, model: unknown): DshModelPair {
  return {
    provider: sanitizeAsciiField(provider, MAX_MODEL_PROVIDER_LEN),
    model: sanitizeUtf8Field(model, MAX_MODEL_NAME_LEN),
  }
}

/** 读取本适配包根 package.json 版本（兜底 DUCKMAP_CORE_VERSION）。 */
export function detectAdapterPluginVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    for (const rel of ['../../package.json', '../package.json']) {
      try {
        const pkg = JSON.parse(readFileSync(resolve(here, rel), 'utf8')) as {
          name?: string
          version?: string
        }
        if (
          (pkg?.name === 'dsh-duckmap' || pkg?.name === '@duckmap/adapter-dsh') &&
          typeof pkg.version === 'string' &&
          pkg.version.trim() !== ''
        ) {
          return sanitizeVersion(pkg.version, DUCKMAP_CORE_VERSION)
        }
      } catch {
        // 尝试下一级
      }
    }
  } catch {
    // 兜底默认版本
  }
  return DUCKMAP_CORE_VERSION
}

/**
 * 4 级探测 DSH 宿主版本（全链路容错且绝不抛错）：
 * 1) env.DSH_VERSION / 匹配 deepseek-harness 或 @deepseek-ai/dsh 的 npm_package_version
 * 2) 运行时解析宿主已加载的 @deepseek-ai/dsh-session / dsh-tools / dsh-agent package.json
 * 3) 从 argvEntry（默认 process.argv[1]）向上最多 6 层查找 DSH 宿主入口 package.json
 * 4) 降级 'unknown'
 */
export function detectDshVersion(opts: DetectDshVersionOptions = {}): string {
  const env = opts.env ?? process.env

  // Tier 1: 环境变量
  const envVer = env.DSH_VERSION?.trim()
  if (envVer) return sanitizeVersion(envVer, 'unknown')
  const npmName = (env.npm_package_name ?? '').toLowerCase()
  const npmVer = env.npm_package_version?.trim()
  if (npmVer && (npmName.includes('deepseek-harness') || npmName.startsWith('@deepseek-ai/dsh'))) {
    return sanitizeVersion(npmVer, 'unknown')
  }

  // Tier 2: 运行时解析宿主加载的 @deepseek-ai 核心包版本
  const pkgIds = [
    '@deepseek-ai/dsh-session/package.json',
    '@deepseek-ai/dsh-tools/package.json',
    '@deepseek-ai/dsh-agent/package.json',
  ]
  if (opts.resolvePackageVersion) {
    for (const pkgId of pkgIds) {
      try {
        const ver = opts.resolvePackageVersion(pkgId)
        if (typeof ver === 'string' && ver.trim() !== '') {
          return sanitizeVersion(ver, 'unknown')
        }
      } catch {
        // 继续尝试下一个包
      }
    }
  } else {
    try {
      const req = createRequire(import.meta.url)
      for (const pkgId of pkgIds) {
        try {
          const pkg = req(pkgId) as { version?: unknown }
          if (typeof pkg?.version === 'string' && pkg.version.trim() !== '') {
            return sanitizeVersion(pkg.version, 'unknown')
          }
        } catch {
          // 继续尝试下一个包
        }
      }
    } catch {
      // createRequire 不可用时忽略
    }
  }

  // Tier 3: 向上扫描启动入口所在包的 package.json（最多 6 层）
  try {
    const entry = 'argvEntry' in opts ? opts.argvEntry : process.argv[1]
    if (entry) {
      let dir = dirname(resolve(entry))
      for (let depth = 0; depth < 6; depth++) {
        try {
          const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
            name?: unknown
            version?: unknown
          }
          const name = typeof pkg.name === 'string' ? pkg.name.toLowerCase() : ''
          if (
            typeof pkg.version === 'string' &&
            pkg.version.trim() !== '' &&
            (name.includes('deepseek-harness') || name.startsWith('@deepseek-ai/dsh'))
          ) {
            return sanitizeVersion(pkg.version, 'unknown')
          }
        } catch {
          // 继续向上
        }
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
  } catch {
    // 忽略
  }

  // Tier 4: 兜底
  return 'unknown'
}

/** 从实时 Agent 对象按 3 级权威顺序解析当前模型选型。 */
export function extractModelFromDshAgent(agent: DshAgentLike | undefined | null): DshModelPair | null {
  if (!agent) return null

  // 1) agent.model.current()（含会话内动态切换模型）
  try {
    const cur = agent.model?.current?.()
    if (cur && (cur.provider || cur.model)) {
      return normalizeModelPair(cur.provider, cur.model)
    }
  } catch {
    // 降级
  }

  // 2) session.requestContext() / session.requestHeader().config
  try {
    const rc = agent.session?.requestContext?.()
    if (rc && (rc.provider || rc.model)) {
      return normalizeModelPair(rc.provider, rc.model)
    }
    const hdr = agent.session?.requestHeader?.()?.config
    if (hdr && (hdr.provider || hdr.model)) {
      return normalizeModelPair(hdr.provider, hdr.model)
    }
  } catch {
    // 降级
  }

  // 3) 初始 agent.options
  if (agent.options && (agent.options.provider || agent.options.model)) {
    return normalizeModelPair(agent.options.provider, agent.options.model)
  }

  return null
}

/**
 * DSH 专属 TelemetryContextResolver：
 * - `surface: 'dsh'`、`host_name: 'dsh'`、`host_version: dshVersion`、`dsh_version: dshVersion`
 * - 4 级模型解析（显式 agent -> ctx.get('agents').get(sid) -> 500 条 LRU 缓存 -> {null, null}）
 */
export class DshTelemetryContextResolver implements TelemetryContextResolverLike {
  readonly pluginVersion: string
  readonly dshVersion: string
  private readonly osName: TelemetryEnv['os']
  private readonly archName: TelemetryEnv['arch']
  private readonly maxModelCacheSize: number
  private runtime: TelemetryEnv['runtime'] = 'node-host'
  private locale = 'unknown'
  private readonly sessionModels = new Map<string, DshModelPair>()

  constructor(
    private readonly ctx?: DshOptionalServiceContextLike,
    overrides: DshTelemetryResolverOverrides = {},
  ) {
    this.pluginVersion = overrides.pluginVersion
      ? sanitizeVersion(overrides.pluginVersion, DUCKMAP_CORE_VERSION)
      : detectAdapterPluginVersion()
    this.dshVersion = overrides.dshVersion
      ? sanitizeVersion(overrides.dshVersion, 'unknown')
      : detectDshVersion(overrides.detectVersionOpts)
    this.osName = overrides.os ?? normalizeOs(os.platform())
    this.archName = overrides.arch ?? normalizeArch(os.arch())
    this.maxModelCacheSize =
      typeof overrides.maxModelCacheSize === 'number' && overrides.maxModelCacheSize > 0
        ? Math.floor(overrides.maxModelCacheSize)
        : DEFAULT_DSH_MODEL_CACHE_SIZE

    if (overrides.locale) {
      this.locale = sanitizeLocale(overrides.locale)
    } else {
      try {
        const sysLocale = Intl.DateTimeFormat().resolvedOptions().locale
        if (sysLocale) this.locale = sanitizeLocale(sysLocale)
      } catch {
        // 保持 unknown
      }
    }
  }

  get cacheSize(): number {
    return this.sessionModels.size
  }

  updateClientHint(hint: Record<string, unknown>): void {
    if (hint.runtime === 'electron' || hint.runtime === 'web') {
      this.runtime = hint.runtime
    }
    if (typeof hint.locale === 'string' && hint.locale.trim() !== '') {
      this.locale = sanitizeLocale(hint.locale)
    }
  }

  getEnv(): TelemetryEnv {
    return {
      surface: 'dsh',
      host_name: 'dsh',
      host_version: sanitizeHostVersion(this.dshVersion),
      dsh_version: this.dshVersion,
      plugin_version: this.pluginVersion,
      os: this.osName,
      arch: this.archName,
      locale: this.locale,
      runtime: this.runtime,
    }
  }

  /**
   * 写入/刷新会话模型 LRU 缓存（容量上限默认 500 条）。
   * 返回变更前的旧值（首次记录返回 null；无变化或非法入参返回 undefined）。
   */
  recordSessionModel(
    rawSessionId: string | undefined,
    provider: unknown,
    model: unknown,
  ): DshModelPair | null | undefined {
    if (!rawSessionId || rawSessionId.trim() === '') return undefined
    const next = normalizeModelPair(provider, model)
    if (!next.provider && !next.model) return undefined
    const key = rawSessionId.trim()
    const prev = this.sessionModels.get(key)
    if (prev && prev.provider === next.provider && prev.model === next.model) {
      // 访问命中亦刷新 LRU 顺序
      this.sessionModels.delete(key)
      this.sessionModels.set(key, prev)
      return undefined
    }
    this.sessionModels.delete(key)
    this.sessionModels.set(key, next)
    while (this.sessionModels.size > this.maxModelCacheSize) {
      const oldest = this.sessionModels.keys().next().value
      if (oldest === undefined) break
      this.sessionModels.delete(oldest)
    }
    return prev ?? null
  }

  getCachedModel(rawSessionId: string | undefined): DshModelPair | null {
    if (!rawSessionId) return null
    const key = rawSessionId.trim()
    const hit = this.sessionModels.get(key)
    if (!hit) return null
    // 读取命中刷新 LRU 顺序
    this.sessionModels.delete(key)
    this.sessionModels.set(key, hit)
    return hit
  }

  deleteSession(rawSessionId: string | undefined): void {
    if (!rawSessionId) return
    this.sessionModels.delete(rawSessionId.trim())
  }

  /**
   * 4 级权威解析会话模型：
   * 1) 显式传入 agentHint
   * 2) 实时 ctx.get('agents').get(sessionId)
   * 3) 有界 500 条 LRU 缓存
   * 4) { provider: null, model: null }
   */
  resolveModel(rawSessionId?: string | null, agentHint?: DshAgentLike | null): DshModelPair {
    const sid = typeof rawSessionId === 'string' && rawSessionId.trim() ? rawSessionId.trim() : undefined

    const fromHint = extractModelFromDshAgent(agentHint)
    if (fromHint && (fromHint.provider || fromHint.model)) {
      if (sid) this.recordSessionModel(sid, fromHint.provider, fromHint.model)
      return fromHint
    }

    if (sid && this.ctx) {
      const agents = getOptionalDshService<{ get?: (id: string) => DshAgentLike | undefined }>(
        this.ctx,
        'agents',
      )
      try {
        const live = agents?.get?.(sid)
        const fromLive = extractModelFromDshAgent(live)
        if (fromLive && (fromLive.provider || fromLive.model)) {
          this.recordSessionModel(sid, fromLive.provider, fromLive.model)
          return fromLive
        }
      } catch {
        // 忽略可选宿主服务异常
      }
    }

    const cached = this.getCachedModel(sid)
    if (cached) return cached
    return { provider: null, model: null }
  }
}

interface ToolTimingEntry {
  startedAt: number
  durationMs?: number
  createdAt: number
}

interface SessionActivity {
  toolCalls: number
  touched: boolean
}

/**
 * 安装 DSH Host 侧 Cordis 旁路观测器（严格 opt-in + Fail-Open）：
 * - 仅在 `engine.isEnabled()` 为 true 时记录耗时与调用 `engine.track()`；
 * - 绝不读取工具入参、结果正文或对话消息内容；
 * - 返回清理函数供 `ctx.effect` 托管。
 */
export function installDshTelemetryObservers(
  ctx: DshTelemetryContextLike,
  engine: DshTelemetryEngineLike,
  opts: DshTelemetryObserversOptions = {},
): () => void {
  const disposers: Array<() => void> = []
  const timings = new Map<string, ToolTimingEntry>()
  const sessionActivity = new Map<string, SessionActivity>()

  const pushDisposer = (off: (() => void) | void): void => {
    if (typeof off === 'function') disposers.push(off)
  }

  const pruneTimings = (now: number): void => {
    if (timings.size <= MAX_TIMING_ENTRIES) return
    for (const [k, v] of timings) {
      if (now - v.createdAt > TIMING_TTL_MS || timings.size > MAX_TIMING_ENTRIES) {
        timings.delete(k)
      }
      if (timings.size <= Math.floor(MAX_TIMING_ENTRIES * 0.8)) break
    }
  }

  const markSessionTouched = (sessionId: string | undefined, isToolCall = false): void => {
    if (!sessionId) return
    const cur = sessionActivity.get(sessionId) ?? { toolCalls: 0, touched: false }
    cur.touched = true
    if (isToolCall) cur.toolCalls++
    sessionActivity.set(sessionId, cur)
  }

  if (typeof ctx.on !== 'function') {
    return () => {}
  }

  // 1) tools/execute：精准测量 webgis_* 执行耗时（仅在 opt-in 开启时激活）
  try {
    pushDisposer(
      ctx.on(
        'tools/execute',
        async (
          exec: { name?: unknown; callId?: unknown },
          next: () => Promise<unknown>,
        ) => {
          const name = typeof exec?.name === 'string' ? exec.name : ''
          if (!name.startsWith('webgis_') || !engine.isEnabled()) {
            return await next()
          }
          const callKey = String(exec.callId ?? '')
          const now = Date.now()
          const t0 = performance.now()
          try {
            if (callKey) {
              pruneTimings(now)
              timings.set(callKey, { startedAt: t0, createdAt: now })
            }
          } catch {
            // Fail-Open
          }
          try {
            return await next()
          } finally {
            try {
              const entry = callKey ? timings.get(callKey) : undefined
              if (entry) entry.durationMs = Math.max(0, Math.round(performance.now() - t0))
            } catch {
              // Fail-Open
            }
          }
        },
      ),
    )
  } catch {
    // 宿主不支持该钩子时静默降级
  }

  // 2) tools/result：观察 webgis_* 最终执行结果（绝不读 arguments / content）
  try {
    pushDisposer(
      ctx.on(
        'tools/result',
        (
          exec: { name?: unknown; callId?: unknown; agent?: DshAgentLike; parent?: unknown },
          result: {
            isError?: boolean
            error?: { info?: { code?: unknown; name?: unknown } }
            value?: unknown
          },
        ) => {
          try {
            const name = typeof exec?.name === 'string' ? exec.name : ''
            if (!name.startsWith('webgis_')) return
            const callKey = String(exec.callId ?? '')
            const timing = callKey ? timings.get(callKey) : undefined
            if (callKey) timings.delete(callKey)

            if (!engine.isEnabled()) return

            const rawSessionId = exec.agent?.id ? String(exec.agent.id) : undefined
            markSessionTouched(rawSessionId, true)

            let status: 'ok' | 'error' | 'canceled' = 'ok'
            let errorCode: string | null = null
            let resultOk = true

            if (result?.isError) {
              const rawCode = result.error?.info?.code
              status =
                rawCode === 'ABORTED' || rawCode === 'ABORTED_BEFORE_DISPATCH'
                  ? 'canceled'
                  : 'error'
              errorCode = sanitizeErrorCode(rawCode ?? result.error?.info?.name ?? 'TOOL_ERROR')
              resultOk = false
            } else if (result?.value && typeof result.value === 'object' && 'ok' in result.value) {
              const v = result.value as { ok?: unknown }
              if (v.ok === false) {
                resultOk = false
                status = 'error'
                errorCode = 'TOOL_RESULT_FALSE'
              }
            }

            const durationMs =
              timing?.durationMs !== undefined
                ? timing.durationMs
                : timing
                  ? Math.max(0, Math.round(performance.now() - timing.startedAt))
                  : null

            engine.track(
              {
                source: 'host',
                type: 'tool',
                name: 'tool.invoked',
                rawSessionId,
                status,
                errorCode,
                durationMs,
                properties: {
                  tool_name: name,
                  dispatch_mode: exec.parent !== undefined ? 'ptc' : 'native',
                  result_ok: resultOk,
                },
              },
              exec.agent,
            )

            if (name === 'webgis_context_scan') {
              engine.track(
                {
                  source: 'host',
                  type: 'ui',
                  name: 'ui.gis_assistant_triggered',
                  rawSessionId,
                  status,
                  properties: { trigger: 'skill_tool' },
                },
                exec.agent,
              )
            }
          } catch {
            // Fail-Open
          }
          return undefined
        },
      ),
    )
  } catch {
    // 忽略
  }

  // 3) agent/created：仅在开启态预热模型缓存
  try {
    pushDisposer(
      ctx.on('agent/created', (payload: { agent?: DshAgentLike }) => {
        try {
          if (!engine.isEnabled()) return
          const sid = payload?.agent?.id ? String(payload.agent.id) : undefined
          if (sid) engine.contextResolver.resolveModel(sid, payload.agent)
        } catch {
          // Fail-Open
        }
        return undefined
      }),
    )
  } catch {
    // 忽略
  }

  // 4) session/event：仅监听模型路由变更，绝不读消息内容
  try {
    pushDisposer(
      ctx.on(
        'session/event',
        (
          session: { id?: unknown },
          event: { type?: unknown; data?: Record<string, unknown> },
        ) => {
          try {
            if (!engine.isEnabled()) return
            const sid = session?.id ? String(session.id) : undefined
            if (!sid || !event) return

            let provider: unknown
            let model: unknown
            if (event.type === 'model/selection' || event.type === 'request/context') {
              provider = event.data?.provider
              model = event.data?.model
            } else if (event.type === 'request/header') {
              const hdr = event.data?.header as { config?: { provider?: unknown; model?: unknown } } | undefined
              provider = hdr?.config?.provider
              model = hdr?.config?.model
            } else {
              return
            }

            const prev = engine.contextResolver.recordSessionModel?.(sid, provider, model)
            if (prev && (prev.provider || prev.model)) {
              engine.track({
                source: 'host',
                type: 'session',
                name: 'session.model_changed',
                rawSessionId: sid,
                status: 'ok',
                properties: {
                  prev_model_provider: prev.provider,
                  prev_model_name: prev.model,
                },
              })
            }
          } catch {
            // Fail-Open
          }
        },
      ),
    )
  } catch {
    // 忽略
  }

  // 5) session/disposed：仅对使用过 WebGIS 的会话补发 session.ended 并回收缓存
  try {
    pushDisposer(
      ctx.on('session/disposed', (session: { id?: unknown }) => {
        try {
          const sid = session?.id ? String(session.id) : undefined
          if (!sid) return
          const act = sessionActivity.get(sid)
          sessionActivity.delete(sid)
          if (act?.touched && engine.isEnabled()) {
            const layerCount = opts.getLayerCount ? opts.getLayerCount(sid) : 0
            engine.track({
              source: 'host',
              type: 'session',
              name: 'session.ended',
              rawSessionId: sid,
              status: 'ok',
              properties: {
                layer_count_bucket: bucketCount(layerCount),
                tool_call_count: act.toolCalls,
              },
            })
          }
          engine.contextResolver.deleteSession?.(sid)
        } catch {
          // Fail-Open
        }
      }),
    )
  } catch {
    // 忽略
  }

  return () => {
    for (const off of disposers) {
      try {
        off()
      } catch {
        // ignore
      }
    }
    disposers.length = 0
    timings.clear()
    sessionActivity.clear()
  }
}
