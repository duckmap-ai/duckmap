/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 前端统一 API 请求封装：为所有 /webgis/* 请求自动附带当前界面语言头，
 * 让服务端返回的 message / error / 导出提示与当前 UI 语言一致。
 *
 * Unified frontend API fetch wrapper: attaches the active UI locale to every /webgis/* request
 * so server messages, errors, and export notices match the current interface language.
 */
import {
  DUCK_MAP_LOCALE_HEADER,
  normalizeDuckMapLocale,
  type DuckMapLocale,
} from '@duckmap/shared/locale'

const CWD_HEADER = 'x-webgis-cwd'

interface ApiClientSingletonState {
  activeLocale: DuckMapLocale | null
  activeSessionCwd: string | null
}

function getApiClientState(): ApiClientSingletonState {
  const g = globalThis as typeof globalThis & {
    __duckmapApiClientState?: ApiClientSingletonState
  }
  if (!g.__duckmapApiClientState) {
    g.__duckmapApiClientState = {
      activeLocale: null,
      activeSessionCwd: null,
    }
  }
  return g.__duckmapApiClientState
}

export function setApiLocale(locale: DuckMapLocale): void {
  getApiClientState().activeLocale = locale
}

/** 同步当前会话工作区目录，供所有 /webgis/* 请求附带 x-webgis-cwd。 / Sync current session workspace dir for x-webgis-cwd on every /webgis/* request. */
export function setApiSessionCwd(cwd?: string | null): void {
  const trimmed = cwd?.trim()
  getApiClientState().activeSessionCwd = trimmed || null
}

/** 读取当前同步的会话工作区目录（跨 8-chunk 单例共享）。 */
export function getApiSessionCwd(): string | null {
  return getApiClientState().activeSessionCwd
}

export function getApiLocale(): DuckMapLocale {
  const activeLocale = getApiClientState().activeLocale
  if (activeLocale) return activeLocale
  try {
    if (typeof document !== 'undefined') {
      const fromHtml = normalizeDuckMapLocale(document.documentElement.lang)
      if (fromHtml) return fromHtml
    }
  } catch { /* ignore */ }
  try {
    if (typeof navigator !== 'undefined') {
      const fromNav = normalizeDuckMapLocale(navigator.language)
      if (fromNav) return fromNav
    }
  } catch { /* ignore */ }
  return 'zh'
}

function inputUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input
  if (typeof URL !== 'undefined' && input instanceof URL) return input.href
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url
  return String(input)
}

function isWebgisUrl(url: string): boolean {
  try {
    const parsed = new URL(url, typeof location !== 'undefined' ? location.href : 'http://localhost')
    return parsed.pathname.startsWith('/webgis/')
  } catch {
    return url.startsWith('/webgis/')
  }
}

/** 仅对 /webgis/* 请求注入语言头；静态资源与外部地图服务请求保持原样。 */
export function apiFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): ReturnType<typeof fetch> {
  const url = inputUrl(input)
  if (!isWebgisUrl(url)) return fetch(input, init)
  const locale = getApiLocale()
  const activeSessionCwd = getApiClientState().activeSessionCwd
  const headers = new Headers(
    init?.headers
      ?? (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined),
  )
  if (!headers.has(DUCK_MAP_LOCALE_HEADER)) headers.set(DUCK_MAP_LOCALE_HEADER, locale)
  if (activeSessionCwd && !headers.has(CWD_HEADER)) headers.set(CWD_HEADER, activeSessionCwd)
  if (!headers.has('accept-language')) {
    headers.set('accept-language', locale === 'en' ? 'en-US,en;q=0.9' : 'zh-CN,zh;q=0.9')
  }
  return fetch(input, { ...init, headers })
}

/** 从 API 错误响应体中读取展示文案（服务端已按 locale 本地化）。 */
export function apiErrorText(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const rec = body as { message?: unknown; error?: unknown }
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error
  }
  return fallback
}
