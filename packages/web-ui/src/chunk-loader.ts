/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 可插拔懒 chunk 加载器：同时兼容 DSH 8-chunk (`window.__ModuleLoader__`) 与 Vite 原生 ESM 动态 `import()`。
 *
 * - DSH 适配层在 shell `apply()` 时调用 `registerChunkLoader(dshLoader)` 接管加载；
 * - 独立 Vite SPA / MCP / Studio 可直接调用 `registerChunkImporter(name, () => import(...))`
 *   注册各 chunk 的原生动态导入工厂，实现标准浏览器按需分包；
 * - 并发同名请求自动去重，失败后清除进行中缓存允许重试。
 */

export type ChunkName = 'gis' | 'deck' | 'tile3d' | 'draw' | 'export' | 'sqlstudio' | 'dash'

export type ChunkApi = Record<string, unknown>

export type ChunkLoaderStrategy = (name: ChunkName, timeoutMs?: number) => Promise<ChunkApi>

interface ChunkLoaderSingletonState {
  loadedChunks: Map<string, ChunkApi>
  inflightChunks: Map<string, Promise<ChunkApi>>
  dynamicImporters: Map<ChunkName, () => Promise<ChunkApi>>
  customStrategy: ChunkLoaderStrategy | null
}

function getChunkLoaderState(): ChunkLoaderSingletonState {
  const g = globalThis as typeof globalThis & {
    __duckmapChunkLoaderState?: ChunkLoaderSingletonState
  }
  if (!g.__duckmapChunkLoaderState) {
    g.__duckmapChunkLoaderState = {
      loadedChunks: new Map<string, ChunkApi>(),
      inflightChunks: new Map<string, Promise<ChunkApi>>(),
      dynamicImporters: new Map<ChunkName, () => Promise<ChunkApi>>(),
      customStrategy: null,
    }
  }
  return g.__duckmapChunkLoaderState
}

/** 由宿主适配器注入自定义加载策略（如 DSH 的 `<script>` + `window.__ModuleLoader__`）。 */
export function registerChunkLoader(strategy: ChunkLoaderStrategy | null): void {
  getChunkLoaderState().customStrategy = strategy
}

/** 为独立 Vite/ESM 环境注册单个懒 chunk 的原生 `import()` 工厂。 */
export function registerChunkImporter(name: ChunkName, importer: () => Promise<ChunkApi>): void {
  getChunkLoaderState().dynamicImporters.set(name, importer)
}

/** 手动注册已就绪的 chunk 模块（用于测试注入或脚本自注册）。 */
export function registerChunk(name: ChunkName | string, api: ChunkApi): void {
  getChunkLoaderState().loadedChunks.set(name, api)
}

export function getLoadedChunk<T extends ChunkApi = ChunkApi>(name: ChunkName | string): T | undefined {
  return getChunkLoaderState().loadedChunks.get(name) as T | undefined
}

export function clearChunkLoaderCache(): void {
  const st = getChunkLoaderState()
  st.loadedChunks.clear()
  st.inflightChunks.clear()
}

function withTimeout<T>(promise: Promise<T>, name: string, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out loading DuckMap chunk "${name}" after ${timeoutMs}ms`))
    }, timeoutMs)
    promise.then(
      (val) => {
        clearTimeout(timer)
        resolve(val)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/** 按需加载懒 chunk（幂等、并发合并、失败可重试）。 */
export function ensureChunk<T extends ChunkApi = ChunkApi>(
  name: ChunkName,
  timeoutMs = 15_000,
): Promise<T> {
  const st = getChunkLoaderState()
  const cached = st.loadedChunks.get(name)
  if (cached) return Promise.resolve(cached as T)

  const existing = st.inflightChunks.get(name)
  if (existing) return existing as Promise<T>

  const loadPromise = (async (): Promise<ChunkApi> => {
    let api: ChunkApi
    if (st.customStrategy) {
      api = await withTimeout(st.customStrategy(name, timeoutMs), name, timeoutMs)
    } else {
      const importer = st.dynamicImporters.get(name)
      if (!importer) {
        throw new Error(
          `No chunk loader or dynamic importer registered for DuckMap chunk "${name}".`,
        )
      }
      api = await withTimeout(importer(), name, timeoutMs)
    }
    st.loadedChunks.set(name, api)
    return api
  })().finally(() => {
    st.inflightChunks.delete(name)
  })

  st.inflightChunks.set(name, loadPromise)
  return loadPromise as Promise<T>
}

/** 兼容原客户端 `import { ensure } from './chunk-loader.js'` 调用名。 */
export const ensure = ensureChunk
