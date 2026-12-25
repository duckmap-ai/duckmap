/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 8-chunk 双通道懒加载策略（`globalThis.__dshWebgisAsync._r` + `registerChunk` 轮询幂等解析）：
 * 1. 通道 A（自注册）：chunk 顶层调用 `registerDshChunk(name, api)` 写入 `globalThis.__dshWebgisAsync._m[name]`；
 * 2. 通道 B（loader require）：bundle intro 将 `window.__ModuleLoader__` 下发的 `require` 捕获到
 *    `globalThis.__dshWebgisAsync._r`，轮询调用 `_r(`${pluginId}/${name}`)` 触发 chunk factory 执行并缓存 exports；
 * 3. 幂等并发去重：同名并发调用共享 `globalThis.__dshWebgisAsync._p[name]`，已加载秒回且绝不重复注入 `<script>`；
 *    失败或超时自动释放 `_p[name]` 允许下次重试。
 */
import {
  registerChunkLoader,
  type ChunkApi,
  type ChunkLoaderStrategy,
  type ChunkName,
} from '@duckmap/web-ui/chunk-loader'

export const DEFAULT_DSH_PLUGIN_ID = 'dsh-duckmap' as const
export const DSH_ASYNC_REGISTRY_KEY = '__dshWebgisAsync' as const

export const DSH_CHUNK_FILES: Readonly<Record<ChunkName, string>> = {
  gis: 'gis.js',
  deck: 'deck.js',
  tile3d: 'tile3d.js',
  draw: 'draw.js',
  export: 'export.js',
  sqlstudio: 'sqlstudio.js',
  dash: 'dash.js',
}

export interface DshAsyncRegistry {
  /** 已注册或已通过 loader require 解析的模块缓存。 */
  _m: Record<string, ChunkApi>
  /** 进行中的 ensure Promise（并发去重）。 */
  _p: Record<string, Promise<ChunkApi>>
  /** 由 bundle intro 捕获的 `__ModuleLoader__` require 函数。 */
  _r: ((id: string) => unknown) | null
}

export interface DshChunkLoaderOptions {
  /** DSH 插件模块 ID 前缀（默认 `'dsh-duckmap'`）。 */
  pluginId?: string
  /** 静态 chunk 脚本挂载路径前缀（默认 `'/webgis'`）。 */
  scriptBasePath?: string
  /** 轮询间隔毫秒数（默认 60ms）。 */
  pollIntervalMs?: number
  /** 默认加载超时毫秒数（默认 15000ms）。 */
  defaultTimeoutMs?: number
  /** 可选外部 loader require 读取器（未在 `__dshWebgisAsync._r` 捕获时作为回退）。 */
  loaderRequire?: () => ((id: string) => unknown) | null
}

/** 获取（或惰性创建）跨 bundle 共享的 `globalThis.__dshWebgisAsync` 单例。 */
export function getDshAsyncRegistry(): DshAsyncRegistry {
  const g = globalThis as unknown as Record<string, DshAsyncRegistry | undefined>
  const existing = g[DSH_ASYNC_REGISTRY_KEY]
  if (existing && typeof existing === 'object') {
    const record = existing as Partial<DshAsyncRegistry>
    record._m ??= {}
    record._p ??= {}
    if (record._r === undefined) record._r = null
    return record as DshAsyncRegistry
  }
  const created: DshAsyncRegistry = { _m: {}, _p: {}, _r: null }
  g[DSH_ASYNC_REGISTRY_KEY] = created
  return created
}

/** 写入捕获的 `__ModuleLoader__` require 函数至全局单例。 */
export function setDshLoaderRequire(req: ((id: string) => unknown) | null): void {
  getDshAsyncRegistry()._r = req
}

/** 通道 A：chunk 自注册接口（写入全局 `_m[name]`，双通道先到先得）。 */
export function registerDshChunk(name: ChunkName | string, api: ChunkApi): void {
  getDshAsyncRegistry()._m[name] = api
}

/** 同步检查指定 chunk 是否已加载并缓存在内存中。 */
export function isDshChunkLoaded(name: ChunkName | string): boolean {
  return Boolean(getDshAsyncRegistry()._m[name])
}

/** 清空全局异步注册表状态（仅供单测隔离使用）。 */
export function resetDshAsyncRegistry(): void {
  const r = getDshAsyncRegistry()
  r._m = {}
  r._p = {}
  r._r = null
}

/**
 * 构造符合 `@duckmap/web-ui/chunk-loader` 的双通道 DSH 加载策略函数。
 */
export function createDshChunkLoaderStrategy(
  opts: DshChunkLoaderOptions = {},
): ChunkLoaderStrategy {
  const pluginId = opts.pluginId ?? DEFAULT_DSH_PLUGIN_ID
  const scriptBasePath = (opts.scriptBasePath ?? '/webgis').replace(/\/+$/, '')
  const pollIntervalMs =
    typeof opts.pollIntervalMs === 'number' && opts.pollIntervalMs > 0
      ? opts.pollIntervalMs
      : 60
  const defaultTimeoutMs =
    typeof opts.defaultTimeoutMs === 'number' && opts.defaultTimeoutMs > 0
      ? opts.defaultTimeoutMs
      : 15_000

  return function loadDshChunk(name: ChunkName, timeoutMs = defaultTimeoutMs): Promise<ChunkApi> {
    const r = getDshAsyncRegistry()
    if (r._m[name]) return Promise.resolve(r._m[name])

    const inflight = r._p[name]
    if (inflight) return inflight

    const file = DSH_CHUNK_FILES[name] ?? `${name}.js`
    const moduleId = `${pluginId}/${name}`

    const promise = new Promise<ChunkApi>((resolve, reject) => {
      const effectiveTimeout = timeoutMs > 0 ? timeoutMs : defaultTimeoutMs
      const deadline = Date.now() + effectiveTimeout
      let scriptInjected = false
      let finished = false
      let pollTimer: ReturnType<typeof setTimeout> | null = null

      const finish = (cb: () => void): void => {
        if (finished) return
        finished = true
        if (pollTimer !== null) {
          clearTimeout(pollTimer)
          pollTimer = null
        }
        cb()
      }

      const tryResolve = (): ChunkApi | undefined => {
        // 通道 A：registerDshChunk 已写入缓存
        if (r._m[name]) return r._m[name]

        // 通道 B：通过捕获的 __ModuleLoader__ require 解析模块并触发 factory
        const reqFn = r._r ?? opts.loaderRequire?.() ?? null
        if (typeof reqFn === 'function') {
          try {
            const mod = reqFn(moduleId)
            if (mod && typeof mod === 'object') {
              const api = mod as ChunkApi
              r._m[name] = api
              return api
            }
          } catch {
            // 模块脚本尚未完成注册，等待下一拍轮询
          }
        }
        return undefined
      }

      const injectScript = (): void => {
        if (scriptInjected) return
        scriptInjected = true
        if (typeof document === 'undefined' || !document.head) {
          finish(() => reject(new Error(`DSH chunk "${name}" requires browser DOM to inject ${file}`)))
          return
        }
        const script = document.createElement('script')
        script.src = `${scriptBasePath}/${file}`
        script.async = true
        script.onload = () => {
          // 脚本加载完成立刻触发一次解析，避免白等一个轮询周期
          const got = tryResolve()
          if (got) finish(() => resolve(got))
        }
        script.onerror = () => {
          finish(() => reject(new Error(`Failed to load DSH chunk "${name}" from ${scriptBasePath}/${file}`)))
        }
        document.head.appendChild(script)
      }

      const step = (): void => {
        if (finished) return
        const got = tryResolve()
        if (got) {
          finish(() => resolve(got))
          return
        }
        if (Date.now() >= deadline) {
          finish(() => reject(new Error(`Timed out loading DSH chunk "${name}" after ${effectiveTimeout}ms`)))
          return
        }
        injectScript()
        if (!finished) {
          pollTimer = setTimeout(step, pollIntervalMs)
        }
      }

      step()
    })

    r._p[name] = promise
    promise.then(
      () => {
        if (r._p[name] === promise) delete r._p[name]
      },
      () => {
        if (r._p[name] === promise) delete r._p[name]
      },
    )

    return promise
  }
}

/** 按需加载单个 DSH 懒 chunk（便捷函数，直接使用双通道策略）。 */
export function ensureDshChunk(
  name: ChunkName,
  opts: DshChunkLoaderOptions & { timeoutMs?: number } = {},
): Promise<ChunkApi> {
  const strategy = createDshChunkLoaderStrategy(opts)
  return strategy(name, opts.timeoutMs)
}

/** 将双通道 DSH 加载策略安装至 `@duckmap/web-ui/chunk-loader`。 */
export function installDshChunkLoader(opts: DshChunkLoaderOptions = {}): ChunkLoaderStrategy {
  const strategy = createDshChunkLoaderStrategy(opts)
  registerChunkLoader(strategy)
  return strategy
}
