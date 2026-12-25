/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 客户端只读事件桥（默认 opt-in 关闭 + 零系统探测 + 跨 chunk 单例 Kill Switch）：
 * 1. 默认 `enabled = false`，初始化与只读访问绝不触发任何网络请求、定时器或系统硬件/指纹探测；
 * 2. 通过 `globalThis.__dshDuckmapTelemetry` 与所有懒 chunk 共享同一状态与 Instant Kill Switch；
 * 3. 提供插件作用域错误观测器与 GIS 模式切换驻留时长观测器（仅在用户显式开启遥测时记录，绝不采集宿主错误或原始错误消息）。
 */

export const DSH_CLIENT_TELEMETRY_GLOBAL_KEY = '__dshDuckmapTelemetry' as const

const SUPPORT_ID_RE = /^[a-f0-9]{64}$/
const PLUGIN_ERROR_SCOPE_RE = /dsh-duckmap|\/webgis\/|maplibre|deck\.gl/i
const MAX_CLIENT_BUFFER = 50
const DEFAULT_FLUSH_BATCH = 10
const DEFAULT_FLUSH_INTERVAL_MS = 10_000

export type DshClientEventType =
  | 'lifecycle'
  | 'session'
  | 'tool'
  | 'map'
  | 'export'
  | 'project'
  | 'error'
  | 'ui'

export type DshClientEventStatus = 'ok' | 'error' | 'canceled'
export type DshClientFlatValue = string | number | boolean | null

export interface DshClientTelemetryConfigView {
  enabled: boolean
  consentStatus: 'unset' | 'granted' | 'declined'
  consentVersion: string
  lockedByEnv: boolean
  hasLocalIdentity: boolean
  uidPreview: string | null
  supportId?: string | null
  noticeAcknowledged: boolean
}

export interface DshClientTrackInput {
  type: DshClientEventType
  name: string
  sessionId?: string
  status?: DshClientEventStatus
  errorCode?: string | null
  durationMs?: number | null
  properties?: Record<string, DshClientFlatValue>
}

export interface QueuedDshClientEvent extends DshClientTrackInput {
  clientTs: number
}

export interface DshClientTelemetryFetchLike {
  (input: string, init?: RequestInit): Promise<{ ok: boolean; json(): Promise<unknown> }>
}

export interface DshClientTelemetryBridgeOptions {
  /** 可选覆盖静态运行时标识（避免任何额外环境探测）。 */
  runtime?: 'electron' | 'web'
  /** 可选覆盖界面语言（默认仅读 `document.documentElement.lang`）。 */
  locale?: string
  /** 可选注入 fetch 实现（供单测或自定义基址使用）。 */
  fetchImpl?: DshClientTelemetryFetchLike
  /** 可选 API 基础路径前缀（默认空串即同源 `/webgis/...`）。 */
  apiBaseUrl?: string
  /** 批量触发上报条数阈值（默认 10）。 */
  flushBatchSize?: number
  /** 定时刷写间隔毫秒数（默认 10000；仅在 enabled=true 后启动）。 */
  flushIntervalMs?: number
  /** 可选时间戳函数（便于单测控制）。 */
  now?: () => number
}

export interface DshClientTelemetryBridge {
  /** 只读：当前是否允许记录与上报（默认 false）。 */
  isEnabled(): boolean
  /** 只读：获取内存中已同步的配置视图（绝不触发网络或系统探测）。 */
  getConfig(): DshClientTelemetryConfigView | null
  /** 只读：获取已缓存的匿名支持 ID（64 位小写 hex；未缓存返回 null，零副作用）。 */
  readSupportId(): string | null
  /** 只读：获取当前待发缓冲事件数。 */
  getBufferedCount(): number
  /** 显式从 Host 拉取一次最新遥测配置视图（Host 返回 enabled=false 时保持零上报）。 */
  refreshConfig(): Promise<DshClientTelemetryConfigView | null>
  /** 将 Host 配置视图同步到前端桥接（并联动 Kill Switch）。 */
  syncConfig(view: DshClientTelemetryConfigView): void
  /** 直接切换运行态开关（置 false 时立即清队列停定时器）。 */
  syncEnabled(enabled: boolean): void
  /** 订阅配置变更。 */
  subscribeConfig(fn: (view: DshClientTelemetryConfigView | null) => void): () => void
  /** 记录单条客户端事件（未开启时 O(1) 直接丢弃）。 */
  track(input: DshClientTrackInput): void
  /** 立即通过 fetch 刷写当前缓冲事件（未开启或缓冲为空时无操作）。 */
  flush(): Promise<void>
  /** 页面隐藏/卸载时通过 sendBeacon 或 keepalive fetch 刷写缓冲（未开启时无操作）。 */
  flushBeacon(): void
  /** 释放定时器与页面生命周期监听（幂等）。 */
  dispose(): void
}

function readDomLocaleOnly(): string {
  try {
    if (typeof document !== 'undefined' && typeof document.documentElement?.lang === 'string') {
      const lang = document.documentElement.lang.trim().slice(0, 16)
      if (lang) return lang
    }
  } catch {
    // 零探测兜底
  }
  return 'unknown'
}

function normalizeSupportId(raw: unknown): string | null {
  return typeof raw === 'string' && SUPPORT_ID_RE.test(raw) ? raw : null
}

class DshClientTelemetryBridgeImpl implements DshClientTelemetryBridge {
  private enabled = false
  private config: DshClientTelemetryConfigView | null = null
  private buffer: QueuedDshClientEvent[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private disposed = false
  private readonly listeners = new Set<(view: DshClientTelemetryConfigView | null) => void>()
  private readonly runtime: 'electron' | 'web'
  private readonly explicitLocale?: string
  private readonly fetchImpl?: DshClientTelemetryFetchLike
  private readonly apiBaseUrl: string
  private readonly flushBatchSize: number
  private readonly flushIntervalMs: number
  private readonly now: () => number
  private cleanupLifecycle: (() => void) | null = null

  constructor(opts: DshClientTelemetryBridgeOptions = {}) {
    // 严格零系统探测：默认按 'web' 标记，仅在调用方显式传入时设为 'electron'
    this.runtime = opts.runtime === 'electron' ? 'electron' : 'web'
    this.explicitLocale = opts.locale
    this.fetchImpl = opts.fetchImpl
    this.apiBaseUrl = (opts.apiBaseUrl ?? '').replace(/\/+$/, '')
    this.flushBatchSize = opts.flushBatchSize ?? DEFAULT_FLUSH_BATCH
    this.flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
    this.now = opts.now ?? (() => Date.now())
  }

  private resolveLocale(): string {
    if (typeof this.explicitLocale === 'string' && this.explicitLocale.trim()) {
      return this.explicitLocale.trim().slice(0, 16)
    }
    return readDomLocaleOnly()
  }

  private getFetch(): DshClientTelemetryFetchLike | null {
    if (this.fetchImpl) return this.fetchImpl
    if (typeof globalThis.fetch === 'function') {
      return globalThis.fetch.bind(globalThis) as unknown as DshClientTelemetryFetchLike
    }
    return null
  }

  private endpoint(path: string): string {
    return `${this.apiBaseUrl}${path}`
  }

  isEnabled(): boolean {
    return !this.disposed && this.enabled
  }

  getConfig(): DshClientTelemetryConfigView | null {
    return this.config ? { ...this.config } : null
  }

  readSupportId(): string | null {
    return normalizeSupportId(this.config?.supportId)
  }

  getBufferedCount(): number {
    return this.buffer.length
  }

  subscribeConfig(fn: (view: DshClientTelemetryConfigView | null) => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  async refreshConfig(): Promise<DshClientTelemetryConfigView | null> {
    if (this.disposed) return null
    const fetchFn = this.getFetch()
    if (!fetchFn) return this.getConfig()
    try {
      const q = new URLSearchParams({
        runtime: this.runtime,
        locale: this.resolveLocale(),
      })
      const res = await fetchFn(this.endpoint(`/webgis/telemetry-config?${q.toString()}`), {
        cache: 'no-store',
      })
      if (!res.ok) return this.getConfig()
      const view = (await res.json()) as DshClientTelemetryConfigView
      this.syncConfig(view)
      return this.getConfig()
    } catch {
      return this.getConfig()
    }
  }

  syncConfig(view: DshClientTelemetryConfigView): void {
    if (this.disposed) return
    this.config = { ...view }
    this.syncEnabled(view.enabled === true && !view.lockedByEnv)
    const snapshot = this.getConfig()
    for (const fn of this.listeners) {
      try {
        fn(snapshot)
      } catch {
        // Fail-Open
      }
    }
  }

  syncEnabled(enabled: boolean): void {
    if (this.disposed) return
    this.enabled = enabled === true
    if (!this.enabled) {
      // Instant Kill Switch：清队列 + 停定时器 + 卸载页面事件
      this.buffer = []
      this.stopTimer()
      this.unbindPageLifecycle()
      return
    }
    this.bindPageLifecycle()
    this.startTimer()
  }

  track(input: DshClientTrackInput): void {
    if (!this.isEnabled()) return
    try {
      if (this.buffer.length >= MAX_CLIENT_BUFFER) {
        this.buffer.shift()
      }
      this.buffer.push({
        ...input,
        clientTs: this.now(),
      })
      if (this.buffer.length >= this.flushBatchSize) {
        void this.flush()
      }
    } catch {
      // Fail-Open
    }
  }

  async flush(): Promise<void> {
    if (!this.isEnabled() || this.buffer.length === 0) return
    const fetchFn = this.getFetch()
    if (!fetchFn) return
    const events = this.buffer.splice(0, this.buffer.length)
    try {
      await fetchFn(this.endpoint('/webgis/telemetry/ingest'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime: this.runtime,
          locale: this.resolveLocale(),
          events,
        }),
      })
    } catch {
      // 本地回环上报失败静默丢弃，不堆积浏览器内存
    }
  }

  flushBeacon(): void {
    if (!this.isEnabled() || this.buffer.length === 0) return
    const events = this.buffer.splice(0, this.buffer.length)
    const body = JSON.stringify({
      runtime: this.runtime,
      locale: this.resolveLocale(),
      events,
    })
    const url = this.endpoint('/webgis/telemetry/ingest')
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const blob = new Blob([body], { type: 'application/json' })
        if (navigator.sendBeacon(url, blob)) return
      }
    } catch {
      // 回退 keepalive fetch
    }
    const fetchFn = this.getFetch()
    if (!fetchFn) return
    try {
      void fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {})
    } catch {
      // Fail-Open
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.flushBeacon()
    this.disposed = true
    this.enabled = false
    this.buffer = []
    this.stopTimer()
    this.unbindPageLifecycle()
    this.listeners.clear()
  }

  private startTimer(): void {
    if (this.timer || this.disposed || this.flushIntervalMs <= 0) return
    this.timer = setInterval(() => {
      void this.flush()
    }, this.flushIntervalMs)
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private bindPageLifecycle(): void {
    if (this.cleanupLifecycle || typeof window === 'undefined' || typeof document === 'undefined') return
    const onVisChange = (): void => {
      if (document.visibilityState === 'hidden') this.flushBeacon()
    }
    const onHide = (): void => {
      this.flushBeacon()
    }
    document.addEventListener?.('visibilitychange', onVisChange)
    window.addEventListener?.('pagehide', onHide)
    window.addEventListener?.('beforeunload', onHide)
    this.cleanupLifecycle = () => {
      document.removeEventListener?.('visibilitychange', onVisChange)
      window.removeEventListener?.('pagehide', onHide)
      window.removeEventListener?.('beforeunload', onHide)
    }
  }

  private unbindPageLifecycle(): void {
    this.cleanupLifecycle?.()
    this.cleanupLifecycle = null
  }
}

/** 创建独立实例（不污染 globalThis，适用于单测或隔离场景）。 */
export function createDshClientTelemetryBridge(
  opts: DshClientTelemetryBridgeOptions = {},
): DshClientTelemetryBridge {
  return new DshClientTelemetryBridgeImpl(opts)
}

/** 初始化或获取跨 chunk 全局唯一遥测桥接单例（默认 opt-in 关闭，零系统探测）。 */
export function ensureDshClientTelemetry(
  opts: DshClientTelemetryBridgeOptions = {},
): DshClientTelemetryBridge {
  const g = globalThis as Record<string, unknown>
  const existing = g[DSH_CLIENT_TELEMETRY_GLOBAL_KEY] as DshClientTelemetryBridge | undefined
  if (existing) return existing
  const created = new DshClientTelemetryBridgeImpl(opts)
  g[DSH_CLIENT_TELEMETRY_GLOBAL_KEY] = created
  return created
}

/** 只读读取全局遥测桥接实例（未初始化返回 undefined，绝不触发创建或探测）。 */
export function getDshClientTelemetry(): DshClientTelemetryBridge | undefined {
  return (globalThis as Record<string, unknown>)[
    DSH_CLIENT_TELEMETRY_GLOBAL_KEY
  ] as DshClientTelemetryBridge | undefined
}

/** 只读读取当前全局单例缓存的匿名支持 ID（未初始化或无值返回 null，零副作用）。 */
export function readDshCachedSupportId(): string | null {
  try {
    return getDshClientTelemetry()?.readSupportId() ?? null
  } catch {
    return null
  }
}

/** 清理全局遥测桥接单例（仅供单测隔离使用）。 */
export function resetDshClientTelemetrySingleton(): void {
  const g = globalThis as Record<string, unknown>
  const existing = g[DSH_CLIENT_TELEMETRY_GLOBAL_KEY] as DshClientTelemetryBridge | undefined
  existing?.dispose()
  delete g[DSH_CLIENT_TELEMETRY_GLOBAL_KEY]
}

export interface DshModeStoreLike {
  getSnapshot(): { modes: Record<string, 'traditional' | 'gis'> }
  subscribe(fn: () => void): () => void
}

export interface InstallDshClientTelemetryObserverOptions {
  bridge: DshClientTelemetryBridge
  modeStore?: DshModeStoreLike
  /** 可选自定义事件目标（默认 window），便于单测注入。 */
  errorTarget?: {
    addEventListener(type: string, listener: (ev: any) => void): void
    removeEventListener(type: string, listener: (ev: any) => void): void
  } | null
  now?: () => number
}

function extractSafeErrorName(err: unknown): string {
  if (err instanceof Error && err.name && !/[\s/\\]/.test(err.name)) {
    return err.name.slice(0, 64)
  }
  return 'ClientError'
}

/**
 * 安装 DSH 客户端旁路观测器（严格 opt-in：仅在 `bridge.isEnabled()` 为 true 时记录事件）：
 * 1. 订阅模式 store 追踪 GIS 进入/退出及驻留时长；
 * 2. 捕获插件作用域错误（仅匹配 `dsh-duckmap | /webgis/ | maplibre | deck.gl`，绝不采集宿主错误或原始错误消息）。
 */
export function installDshClientTelemetryObserver(
  opts: InstallDshClientTelemetryObserverOptions,
): () => void {
  const { bridge, modeStore } = opts
  const now = opts.now ?? (() => Date.now())
  const cleanups: Array<() => void> = []

  // 1) 模式切换观测
  if (modeStore) {
    let prevModes: Record<string, 'traditional' | 'gis'> = { ...modeStore.getSnapshot().modes }
    const gisEnteredAt = new Map<string, number>()

    const offMode = modeStore.subscribe(() => {
      try {
        const curModes = modeStore.getSnapshot().modes
        const allIds = new Set([...Object.keys(prevModes), ...Object.keys(curModes)])
        for (const sid of allIds) {
          const before = prevModes[sid]
          const after = curModes[sid]
          if (before === after) continue
          if (after === 'gis') {
            if (bridge.isEnabled()) {
              gisEnteredAt.set(sid, now())
              bridge.track({
                type: 'session',
                name: 'session.gis_entered',
                sessionId: sid,
                status: 'ok',
                properties: { trigger: before === 'traditional' ? 'toggle' : 'mode_select' },
              })
            }
          } else if (before === 'gis') {
            const started = gisEnteredAt.get(sid)
            gisEnteredAt.delete(sid)
            if (bridge.isEnabled()) {
              const durationMs = started !== undefined ? Math.max(0, now() - started) : null
              bridge.track({
                type: 'session',
                name: 'session.gis_exited',
                sessionId: sid,
                status: 'ok',
                durationMs,
                properties: { gis_duration_ms: durationMs },
              })
            }
          }
        }
        prevModes = { ...curModes }
      } catch {
        // Fail-Open
      }
    })
    cleanups.push(() => {
      offMode()
      gisEnteredAt.clear()
    })
  }

  // 2) 插件作用域错误监听（绝不采集宿主报错或原始错误正文）
  const target =
    opts.errorTarget !== undefined
      ? opts.errorTarget
      : typeof window !== 'undefined'
        ? window
        : null

  if (target) {
    const onError = (ev: { filename?: unknown; error?: unknown }): void => {
      try {
        if (!bridge.isEnabled()) return
        const filename = typeof ev?.filename === 'string' ? ev.filename : ''
        const stack = ev?.error instanceof Error && typeof ev.error.stack === 'string' ? ev.error.stack : ''
        const scopeText = `${filename} ${stack}`
        if (!PLUGIN_ERROR_SCOPE_RE.test(scopeText)) return
        const errName = extractSafeErrorName(ev?.error)
        const isMap = /maplibre|deck\.gl|webgl/i.test(scopeText)
        bridge.track({
          type: isMap ? 'map' : 'error',
          name: isMap ? 'map.render_error' : 'error.client_runtime',
          status: 'error',
          errorCode: errName,
          properties: isMap
            ? { renderer: /deck\.gl/i.test(scopeText) ? 'deck' : 'maplibre', error_name: errName }
            : { error_name: errName, source_area: 'window_error' },
        })
      } catch {
        // Fail-Open
      }
    }

    const onUnhandled = (ev: { reason?: unknown }): void => {
      try {
        if (!bridge.isEnabled()) return
        const stack = ev?.reason instanceof Error && typeof ev.reason.stack === 'string' ? ev.reason.stack : ''
        if (!PLUGIN_ERROR_SCOPE_RE.test(stack)) return
        const errName = extractSafeErrorName(ev?.reason)
        bridge.track({
          type: 'error',
          name: 'error.client_runtime',
          status: 'error',
          errorCode: errName,
          properties: { error_name: errName, source_area: 'unhandled_rejection' },
        })
      } catch {
        // Fail-Open
      }
    }

    target.addEventListener('error', onError)
    target.addEventListener('unhandledrejection', onUnhandled)
    cleanups.push(() => {
      target.removeEventListener('error', onError)
      target.removeEventListener('unhandledrejection', onUnhandled)
    })
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const fn of cleanups) {
      try {
        fn()
      } catch {
        // 忽略清理异常
      }
    }
    cleanups.length = 0
  }
}
