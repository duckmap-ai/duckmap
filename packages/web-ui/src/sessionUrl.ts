/**
 * /webgis/* 请求 URL 构造器（支持同源 DSH 与跨端口 MCP / Studio 独立服务）。
 * - 默认 `apiBaseUrl = ''`（DSH 同源模式，100% 兼容原有路径）；
 * - MCP / Electron Studio 在应用启动时调用 `setApiBaseUrl('http://127.0.0.1:<port>')`，
 *   现有 26 个调用点无需逐个改写 fetch 逻辑。
 */

let apiBaseUrl = ''

export function setApiBaseUrl(base: string): void {
  apiBaseUrl = base.replace(/\/+$/, '')
}

export function getApiBaseUrl(): string {
  return apiBaseUrl
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path
  const normalized = path.startsWith('/') ? path : `/${path}`
  return `${apiBaseUrl}${normalized}`
}

export function sessionUrl(sessionId: string | undefined, path: string): string {
  const full = apiUrl(path)
  const sep = full.includes('?') ? '&' : '?'
  return `${full}${sep}session=${encodeURIComponent(sessionId ?? '')}`
}
