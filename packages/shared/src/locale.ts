/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 全栈语言/本地化基础工具（纯逻辑，零 Node / DOM 依赖）：
 * - 统一 UI locale 识别与请求头规范化；
 * - 轻量中英双语模板插值，供共享包、core、pro-engine 与 web-ui 复用。
 *
 * Shared locale helpers (pure logic, no Node/DOM dependencies):
 * - Canonical locale normalization and request locale resolution;
 * - Tiny bilingual template interpolation shared by shared packages, core, pro-engine, and web-ui.
 */

export const DUCK_MAP_LOCALE_HEADER = 'x-duckmap-locale' as const
export const DUCK_MAP_LOCALE_ACCEPT = 'zh-CN,zh;q=0.9,en;q=0.8' as const

export type DuckMapLocale = 'zh' | 'en'

/** 将任意语言标记归一化为支持的 locale；无法识别返回 null。 / Normalize an arbitrary language tag to a supported locale, or null. */
export function normalizeDuckMapLocale(raw: unknown): DuckMapLocale | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase().replace(/_/g, '-')
  if (!value) return null
  if (value === 'zh' || value.startsWith('zh-')) return 'zh'
  if (value === 'en' || value.startsWith('en-')) return 'en'
  return null
}

/** 按优先级解析 locale；缺省回退中文。 / Resolve locale from candidate values; falls back to Chinese. */
export function resolveDuckMapLocale(...candidates: unknown[]): DuckMapLocale {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        const normalized = normalizeDuckMapLocale(item)
        if (normalized) return normalized
      }
      continue
    }
    const normalized = normalizeDuckMapLocale(candidate)
    if (normalized) return normalized
  }
  return 'zh'
}

/** 解析标准 Accept-Language 头（取最高优先级的受支持语言）。 / Resolve an Accept-Language header to the highest-priority supported locale. */
export function localeFromAcceptLanguage(header: unknown): DuckMapLocale | null {
  if (typeof header !== 'string' || !header.trim()) return null
  const entries = header.split(',').map((part, index) => {
    const [tagRaw, ...params] = part.trim().split(';')
    let q = 1
    for (const param of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(param)
      if (m) {
        const n = Number(m[1])
        if (Number.isFinite(n)) q = n
      }
    }
    return { tag: tagRaw?.trim() ?? '', q, index }
  }).filter((e) => e.tag)
  entries.sort((a, b) => (b.q - a.q) || (a.index - b.index))
  for (const entry of entries) {
    const locale = normalizeDuckMapLocale(entry.tag)
    if (locale) return locale
  }
  return null
}

/** 请求头 / query 解析统一入口：显式 header 优先，其次 query lang，再其次 Accept-Language。 / Resolve request locale: explicit header > ?lang= > Accept-Language. */
export function resolveRequestLocale(input: {
  headers?: Record<string, string | string[] | undefined>
  query?: Record<string, string | string[] | null | undefined> | { get(name: string): string | null }
}): DuckMapLocale {
  const headers = input.headers ?? {}
  const pickHeader = (name: string): string | string[] | undefined => {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === name) return v
    }
    return undefined
  }
  const explicit = pickHeader(DUCK_MAP_LOCALE_HEADER)
  const explicitStr = Array.isArray(explicit) ? explicit[0] : explicit
  const fromExplicit = normalizeDuckMapLocale(explicitStr)
  if (fromExplicit) return fromExplicit

  let fromQuery: unknown
  if (input.query && typeof (input.query as { get?: unknown }).get === 'function') {
    fromQuery = (input.query as { get(name: string): string | null }).get('lang')
  } else if (input.query) {
    for (const [k, v] of Object.entries(input.query)) {
      if (k.toLowerCase() === 'lang') {
        fromQuery = Array.isArray(v) ? v[0] : v
        break
      }
    }
  }
  const normalizedQuery = normalizeDuckMapLocale(fromQuery)
  if (normalizedQuery) return normalizedQuery

  const accept = pickHeader('accept-language')
  return localeFromAcceptLanguage(Array.isArray(accept) ? accept[0] : accept) ?? 'zh'
}

/** 按 locale 选择中/英文案。 / Pick zh/en copy for the given locale. */
export function pickLocalized(locale: DuckMapLocale, zhText: string, enText: string): string {
  return locale === 'en' ? enText : zhText
}

export type LocaleTemplateParams = Record<string, string | number | boolean | null | undefined>

/** 轻量 `{name}` 模板插值；未命中占位符保留原样。 / Tiny `{name}` interpolation that preserves unknown placeholders. */
export function formatLocaleTemplate(template: string, params?: LocaleTemplateParams): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, key)) return match
    const value = params[key]
    return value === undefined || value === null ? '' : String(value)
  })
}

/** 按 locale 选择模板并插值。 / Pick a zh/en template by locale and interpolate params. */
export function localizeTemplate(
  locale: DuckMapLocale,
  zhTemplate: string,
  enTemplate: string,
  params?: LocaleTemplateParams,
): string {
  return formatLocaleTemplate(pickLocalized(locale, zhTemplate, enTemplate), params)
}
