/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * /webgis/* 请求 URL 构造器（支持同源 DSH 与跨端口 MCP / Studio 独立服务）。
 * - 默认 `apiBaseUrl = ''`（DSH 同源模式，100% 兼容原有路径）；
 * - MCP / Electron Studio 在应用启动时调用 `setApiBaseUrl('http://127.0.0.1:<port>')`，
 *   现有 26 个调用点无需逐个改写 fetch 逻辑。
 */

interface ApiBaseUrlSingleton {
  value: string
}

function getApiBaseUrlSingleton(): ApiBaseUrlSingleton {
  const g = globalThis as typeof globalThis & {
    __duckmapApiBaseUrl?: ApiBaseUrlSingleton
  }
  if (!g.__duckmapApiBaseUrl) {
    g.__duckmapApiBaseUrl = { value: '' }
  }
  return g.__duckmapApiBaseUrl
}

export function setApiBaseUrl(base: string): void {
  getApiBaseUrlSingleton().value = base.replace(/\/+$/, '')
}

export function getApiBaseUrl(): string {
  return getApiBaseUrlSingleton().value
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path
  const normalized = path.startsWith('/') ? path : `/${path}`
  return `${getApiBaseUrlSingleton().value}${normalized}`
}

export function sessionUrl(sessionId: string | undefined, path: string): string {
  const full = apiUrl(path)
  const sep = full.includes('?') ? '&' : '?'
  return `${full}${sep}session=${encodeURIComponent(sessionId ?? '')}`
}
