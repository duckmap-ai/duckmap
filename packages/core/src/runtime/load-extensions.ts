/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 通用外部扩展加载器：从可选环境变量 `DUCKMAP_EXTENSIONS` 读取外部插件模块（绝对路径、相对路径或包名），
 * 默认空列表。核心只识别中性的 DuckMapExtension 契约，不感知任何具体插件实现。
 */
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DuckMapExtension } from './extension.js'
import type { HostLogger } from './host-runtime.js'

/** 拆分逗号 / 分号 / 换行分隔的扩展模块列表，去重并忽略空白项。 */
export function parseExtensionModuleSpecs(raw: string | undefined | null): string[] {
  if (!raw) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[,\n;]+/)) {
    const spec = part.trim()
    if (!spec || seen.has(spec)) continue
    seen.add(spec)
    out.push(spec)
  }
  return out
}

/** 判断对象是否符合中性 DuckMapExtension 最小契约（必须具备字符串 id 与 version）。 */
export function isDuckMapExtension(value: unknown): value is DuckMapExtension {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.id === 'string' && candidate.id.trim().length > 0
    && typeof candidate.version === 'string' && candidate.version.trim().length > 0
  )
}

function normalizeModuleSpec(spec: string): string {
  if (spec.startsWith('./') || spec.startsWith('../')) {
    return pathToFileURL(resolve(process.cwd(), spec)).href
  }
  if (spec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(spec)) {
    return pathToFileURL(spec).href
  }
  return spec
}

/** 加载单个扩展模块：支持 `createExtension(opts)`、default 导出（工厂或对象）、`extension` 导出或模块命名空间本身。 */
export async function loadExtensionModule(spec: string): Promise<DuckMapExtension> {
  const target = normalizeModuleSpec(spec)
  let mod: Record<string, unknown>
  try {
    mod = (await import(target)) as Record<string, unknown>
  } catch (err) {
    throw new Error(`Failed to import extension module "${spec}": ${err instanceof Error ? err.message : String(err)}`)
  }
  let candidate: unknown
  if (typeof mod.createExtension === 'function') {
    candidate = await (mod.createExtension as (opts?: Record<string, unknown>) => unknown)({})
  } else if (mod.default !== undefined) {
    candidate = typeof mod.default === 'function'
      ? await (mod.default as (opts?: Record<string, unknown>) => unknown)({})
      : mod.default
  } else if (mod.extension !== undefined) {
    candidate = mod.extension
  } else {
    candidate = mod
  }
  if (!isDuckMapExtension(candidate)) {
    throw new Error(`Extension module "${spec}" does not export a valid DuckMap extension (requires string id and version).`)
  }
  return candidate
}

export interface LoadExternalExtensionsOptions {
  /** 显式模块列表（优先于 env）；未传时读取 env.DUCKMAP_EXTENSIONS。 */
  specs?: string | readonly string[]
  env?: NodeJS.ProcessEnv
  logger?: HostLogger
}

/** 按需加载全部外部扩展；未配置时直接返回空数组（零副作用）。 */
export async function loadExternalExtensions(opts: LoadExternalExtensionsOptions = {}): Promise<DuckMapExtension[]> {
  const raw = opts.specs ?? opts.env?.DUCKMAP_EXTENSIONS ?? process.env.DUCKMAP_EXTENSIONS ?? ''
  const specs = typeof raw === 'string' ? parseExtensionModuleSpecs(raw) : raw.map((s) => s.trim()).filter(Boolean)
  if (specs.length === 0) return []
  const out: DuckMapExtension[] = []
  for (const spec of specs) {
    const ext = await loadExtensionModule(spec)
    opts.logger?.info?.(`Loaded extension ${ext.id}@${ext.version}`)
    out.push(ext)
  }
  return out
}
