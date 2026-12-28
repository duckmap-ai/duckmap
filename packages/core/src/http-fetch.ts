/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * SSRF 防护的数据抓取层：供 `webgis_load_dataset` 与 SQL Console 在线服务（WFS / OGC API Features / ArcGIS / WMS）使用。
 * SSRF-protected data fetching layer used by `webgis_load_dataset` and SQL Console online services (WFS / OGC API Features / ArcGIS / WMS).
 *
 * 修复「任意 http(s) 地址可被读取」的 SSRF 面：
 * - 解析主机名并对**每个**解析出的 IP 做内网/回环/链路本地/保留地址黑名单，命中任一即拒绝；
 * - 手动控制重定向（最多 MAX_REDIRECTS 跳，每跳重新做一次 IP 检查——防跟随重定向逃逸到内网）；
 * - 拒绝 HTML 内容类型（登录页/错误页/门户页常以 text/html 返回）；
 * - 支持 POST（表单体）/内容类型白名单；
 * - 大小上限（流式累计）+ 超时。
 * 纯函数 `isBlockedIp` 导出供单测。
 */
import dns from 'node:dns/promises'
import { isIP } from 'node:net'

/** 重定向最大跳数（0 = 不跟随）。 / Maximum redirect hops (0 = do not follow redirects). */
export const MAX_REDIRECTS = 3

/** 带错误码的抓取异常（SQL Console 路由据此映射 HTTP 状态 / 错误码）。 / Coded fetch error (mapped to HTTP status/codes by SQL Console routes). */
export class FetchDataError extends Error {
  readonly code: string
  readonly status?: number
  constructor(code: string, message: string, status?: number) {
    super(message)
    this.name = 'FetchDataError'
    this.code = code
    this.status = status
  }
}

/** 剥离 URL.hostname 中 IPv6 字面量外层的方括号（如 `[::1]` → `::1`）。 */
function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return trimmed.slice(1, -1)
  return trimmed
}

/** 将 IPv4-mapped IPv6 的十六进制后两段（如 `7f00:1`）转为点分 IPv4（`127.0.0.1`）。 */
function decodeHexIpv4Pair(tail: string): string | null {
  const parts = tail.split(':')
  if (parts.length !== 2) return null
  const hi = Number.parseInt(parts[0]!, 16)
  const lo = Number.parseInt(parts[1]!, 16)
  if (!Number.isInteger(hi) || !Number.isInteger(lo) || hi < 0 || hi > 0xffff || lo < 0 || lo > 0xffff) return null
  if (!/^[0-9a-f]{1,4}$/i.test(parts[0]!) || !/^[0-9a-f]{1,4}$/i.test(parts[1]!)) return null
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

/**
 * 某 IP 地址是否属于不可访问范围（内网/回环/链路本地/保留/组播）。
 * 支持 IPv4、IPv6、IPv4-mapped IPv6（`::ffff:a.b.c.d` 与十六进制 `::ffff:7f00:1`）及 NAT64（`64:ff9b::/96`）。
 */
export function isBlockedIp(rawIp: string): boolean {
  const ip = stripIpv6Brackets(rawIp).toLowerCase()
  if (!ip) return true
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7)
    if (tail.includes('.')) return isBlockedIp(tail)
    const mapped = decodeHexIpv4Pair(tail)
    return mapped ? isBlockedIp(mapped) : true
  }
  if (ip.startsWith('64:ff9b::') || ip.startsWith('64:ff9b:1::')) {
    const tail = ip.slice(ip.lastIndexOf('::') + 2)
    if (tail.includes('.')) return isBlockedIp(tail)
    const mapped = decodeHexIpv4Pair(tail)
    return mapped ? isBlockedIp(mapped) : true
  }
  if (ip === '::1' || ip === '::' || ip === '0:0:0:0:0:0:0:1' || ip === '0:0:0:0:0:0:0:0') return true
  if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true
  if (ip.startsWith('ff')) return true
  if (/^f[cd][0-9a-f]/i.test(ip)) return true
  if (ip.includes('.')) {
    // IPv4 点分；IPv6 未命中上述范围（公网）放行
  } else {
    return false
  }
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const a = parts[0] ?? 0
  const b = parts[1] ?? 0
  if (a === 0) return true
  if (a === 10) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

/** 校验目标主机可访问：IP 字面量（含带方括号 IPv6）直接判黑名单；主机名解析后逐 IP 判黑名单。 */
export async function assertPublicHost(hostname: string): Promise<void> {
  const normalized = stripIpv6Brackets(hostname)
  const ipKind = isIP(normalized)
  if (ipKind !== 0) {
    if (isBlockedIp(normalized)) throw new FetchDataError('SSRF_BLOCKED', `目标地址被拒绝（内网/回环地址 ${normalized}）`)
    return
  }
  let addrs: Array<{ address: string }>
  try {
    addrs = await dns.lookup(normalized, { all: true, verbatim: true })
  } catch {
    throw new FetchDataError('DNS_ERROR', `域名解析失败: ${normalized}`)
  }
  if (addrs.length === 0) throw new FetchDataError('DNS_ERROR', `域名解析失败: ${normalized}`)
  for (const { address } of addrs) {
    if (isBlockedIp(address)) throw new FetchDataError('SSRF_BLOCKED', `目标地址被拒绝（内网/回环地址 ${address}）`)
  }
}

export interface FetchDataOptions {
  /** 响应体大小上限（字节）。 / Max response body size in bytes. */
  maxBytes: number
  /** 单请求超时（毫秒），默认 15000。 / Per-request timeout in ms (default 15000). */
  timeoutMs?: number
  /** 是否拒绝 HTML 内容类型，默认 true。 / Whether to reject HTML content types (default true). */
  rejectHtml?: boolean
  /** 允许的响应 Content-Type 列表（精确小写，如 application/json；为空表示不限制）。 / Allowed response content-types (exact lowercase; empty = unrestricted). */
  allowedContentTypes?: string[]
  /** HTTP 方法，默认 GET。 / HTTP method, defaults to GET. */
  method?: 'GET' | 'POST'
  /** POST 请求体（如 application/x-www-form-urlencoded）。 / POST body (e.g. application/x-www-form-urlencoded). */
  body?: string
  /** 额外请求头。 / Extra request headers. */
  headers?: Record<string, string>
}

export interface FetchDataResult {
  buffer: Buffer
  /** 响应 Content-Type（去除参数、小写）；缺失为空串。 / Response Content-Type (parameters stripped, lowercased; empty string if absent). */
  contentType: string
  /** 最终 URL（跟随重定向后）。 / Final URL after following redirects. */
  finalUrl: string
  /** HTTP 状态码。 / HTTP status code. */
  status: number
}

/** 需要按 data URL 后缀检查的格式；HTML 一律拒绝。 / HTML content types rejected unconditionally for data URLs. */
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml'])

function contentTypeAllowed(actual: string, allowed: string[] | undefined): boolean {
  if (!allowed || allowed.length === 0) return true
  if (!actual) return true // 缺失 Content-Type 时交由解析器兜底 / Missing content-type falls back to parser validation
  const normalized = actual.toLowerCase()
  for (const raw of allowed) {
    const a = raw.toLowerCase()
    if (normalized === a) return true
    if (a.endsWith('/*') && normalized.startsWith(a.slice(0, -1))) return true
    // 结构化后缀：application/json 匹配 application/geo+json / Structured suffix matching
    if (a === 'application/json' && (normalized === 'application/geo+json' || normalized === 'application/problem+json')) return true
    if (a === 'application/xml' && (normalized === 'application/gml+xml' || normalized.endsWith('+xml'))) return true
  }
  return false
}

/**
 * SSRF 安全地抓取 http(s) URL 为字节流：逐跳 IP 检查 + 手动重定向 + 内容类型过滤 + 流式大小上限。
 */
export async function fetchData(url: string, opts: FetchDataOptions): Promise<FetchDataResult> {
  if (!/^https?:\/\//i.test(url)) throw new FetchDataError('INVALID_URL', '仅支持 http(s) URL')
  const rejectHtml = opts.rejectHtml !== false
  let current = url
  let method: 'GET' | 'POST' = opts.method === 'POST' ? 'POST' : 'GET'
  let currentBody: string | undefined = method === 'POST' ? opts.body : undefined

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let u: URL
    try {
      u = new URL(current)
    } catch {
      throw new FetchDataError('INVALID_URL', 'URL 不合法')
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new FetchDataError('INVALID_URL', '仅支持 http(s) URL')
    await assertPublicHost(u.hostname)

    const controller = new AbortController()
    const timeoutMs = opts.timeoutMs ?? 15000
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let res: Response
    try {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) }
      if (method === 'POST' && currentBody !== undefined && !headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8'
      }
      res = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        method,
        ...(method === 'POST' && currentBody !== undefined ? { body: currentBody } : {}),
        headers,
      })
    } catch (err) {
      clearTimeout(timer)
      if (controller.signal.aborted) {
        throw new FetchDataError('TIMEOUT', `请求超时（>${timeoutMs}ms）`)
      }
      const msg = err instanceof Error ? err.message : String(err)
      throw new FetchDataError('NETWORK_ERROR', `网络请求失败: ${msg}`)
    }
    try {
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        await res.body?.cancel().catch(() => {})
        if (!loc) throw new FetchDataError('REDIRECT', '重定向缺少 Location 头')
        let nextUrl: string
        try {
          nextUrl = new URL(loc, current).toString()
        } catch {
          throw new FetchDataError('REDIRECT', '重定向 Location 不合法')
        }
        // 303 或 301/302 的 POST 降级为 GET；307/308 保持方法与请求体
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET'
          currentBody = undefined
        }
        current = nextUrl
        clearTimeout(timer)
        continue
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new FetchDataError('HTTP_ERROR', `HTTP ${res.status} 获取失败`, res.status)
      }
      const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (rejectHtml && HTML_TYPES.has(contentType)) {
        await res.body?.cancel().catch(() => {})
        throw new FetchDataError('HTML_REJECTED', `拒绝 HTML 响应（可能被重定向到登录页/错误页）: ${contentType}`)
      }
      if (!contentTypeAllowed(contentType, opts.allowedContentTypes)) {
        await res.body?.cancel().catch(() => {})
        throw new FetchDataError('CONTENT_TYPE', `不支持的响应类型: ${contentType || '(空)'}`)
      }
      const declared = Number(res.headers.get('content-length') ?? '')
      if (Number.isFinite(declared) && declared > opts.maxBytes) {
        await res.body?.cancel().catch(() => {})
        throw new FetchDataError('TOO_LARGE', `数据超过 ${Math.round(opts.maxBytes / 1024 / 1024)}MB 上限`)
      }
      const chunks: Buffer[] = []
      let total = 0
      const bodyAny = res.body as unknown as { getReader?: unknown } | null
      if (res.body && typeof bodyAny?.getReader === 'function') {
        const reader = res.body.getReader()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value) continue
            const buf = Buffer.from(value)
            total += buf.byteLength
            if (total > opts.maxBytes) {
              try { await reader.cancel() } catch { /* 忽略 / ignore */ }
              throw new FetchDataError('TOO_LARGE', `数据超过 ${Math.round(opts.maxBytes / 1024 / 1024)}MB 上限`)
            }
            chunks.push(buf)
          }
        } catch (err) {
          if (err instanceof FetchDataError) throw err
          if (controller.signal.aborted) throw new FetchDataError('TIMEOUT', `请求超时（>${timeoutMs}ms）`)
          throw err
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.byteLength > opts.maxBytes) {
          throw new FetchDataError('TOO_LARGE', `数据超过 ${Math.round(opts.maxBytes / 1024 / 1024)}MB 上限`)
        }
        chunks.push(buf)
        total = buf.byteLength
      }
      return { buffer: Buffer.concat(chunks, total), contentType, finalUrl: current, status: res.status }
    } catch (err) {
      if (err instanceof FetchDataError) throw err
      if (controller.signal.aborted) throw new FetchDataError('TIMEOUT', `请求超时（>${timeoutMs}ms）`)
      throw new FetchDataError('NETWORK_ERROR', `网络请求失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      clearTimeout(timer)
    }
  }
  throw new FetchDataError('REDIRECT', `重定向超过 ${MAX_REDIRECTS} 跳`)
}

export interface PreflightRemoteFileOptions {
  /** 是否仅允许 https 协议（默认 true）。 */
  httpsOnly?: boolean
  /** 最大重定向跳数（默认 MAX_REDIRECTS = 3）。 */
  maxRedirects?: number
  /** 单跳超时毫秒数（默认 10000）。 */
  timeoutMs?: number
  /** 流式读取的头部字节数（默认 16），读满后立即 cancel 响应体。 */
  peekBytes?: number
  /** 仅允许的文件后缀（小写，如 ['.duckdb', '.ddb']；仅校验初始 URL path，避免误杀 CDN/GitHub Releases 重定向后的签名 Blob 路径）。 */
  allowedExtensions?: readonly string[]
  /** 拒绝的响应 Content-Type（默认拒绝 HTML/XML/JSON 错误页）。 */
  rejectedContentTypes?: readonly string[]
  /** 是否要求服务端具备 Range 随机读能力（206 或 200 且带 accept-ranges: bytes / content-length）。 */
  requireRangeSupport?: boolean
  /** 单元测试可注入的 fetch 实现。 */
  fetchImpl?: typeof fetch
  /** 单元测试可注入的主机公网校验实现（默认 assertPublicHost）。 */
  resolveHost?: (hostname: string) => Promise<void>
}

export interface PreflightRemoteFileResult {
  /** 规范化后的用户输入 URL（保留 query，剥离 fragment）。 */
  inputUrl: string
  /** 重定向追踪并逐跳校验后的最终 URL（剥离 fragment）。 */
  finalUrl: string
  /** 展示/日志用脱敏 URL（仅 origin + pathname，剥离 query 与 fragment）。 */
  displayUrl: string
  status: number
  contentType: string
  acceptRanges: string
  contentLength: number | null
  contentRange: string
  /** 至多读取 peekBytes 的文件头部字节。 */
  headBytes: Buffer
  redirected: boolean
  hasInputQuery: boolean
  hasFinalQuery: boolean
}

const DEFAULT_REJECTED_BINARY_TYPES = [
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'application/json',
] as const

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

/**
 * 远程二进制文件（如 .duckdb）轻量安全预检：
 * - Range GET（bytes=0-15）优先，兼容 SigV4 GET 预签名与拒 HEAD 的 CDN；
 * - 逐跳手动跟随重定向（≤maxRedirects），每跳校验协议、无凭据、无控制字符与公网 IP；
 * - 流式仅读前 peekBytes 字节后立刻 `body.cancel()`，绝不将数 GB 响应体读入内存。
 */
export async function preflightRemoteFile(
  rawUrl: string,
  opts: PreflightRemoteFileOptions = {},
): Promise<PreflightRemoteFileResult> {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed) throw new FetchDataError('INVALID_URL', '缺少远程数据库 URL')
  if (trimmed.length > 2048) throw new FetchDataError('INVALID_URL', '远程 URL 超过 2048 字符上限')
  if (CONTROL_CHARS_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw new FetchDataError('INVALID_URL', 'URL 包含非法控制字符或空白字符')
  }

  const httpsOnly = opts.httpsOnly !== false
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS
  const timeoutMs = opts.timeoutMs ?? 10_000
  const peekBytes = Math.max(1, Math.min(opts.peekBytes ?? 16, 4096))
  const fetchFn = opts.fetchImpl ?? fetch
  const resolveHost = opts.resolveHost ?? assertPublicHost
  const rejectedTypes = new Set((opts.rejectedContentTypes ?? DEFAULT_REJECTED_BINARY_TYPES).map((s) => s.toLowerCase()))

  const parseCheckedUrl = (candidate: string, checkExt: boolean): URL => {
    if (CONTROL_CHARS_RE.test(candidate)) throw new FetchDataError('INVALID_URL', 'URL 包含非法控制字符')
    let u: URL
    try {
      u = new URL(candidate)
    } catch {
      throw new FetchDataError('INVALID_URL', 'URL 不合法')
    }
    if (httpsOnly ? u.protocol !== 'https:' : (u.protocol !== 'https:' && u.protocol !== 'http:')) {
      throw new FetchDataError('INVALID_URL', httpsOnly ? '远程数据库仅支持 https:// URL' : '仅支持 http(s) URL')
    }
    if (u.username || u.password) {
      throw new FetchDataError('INVALID_URL', '不支持在 URL 中携带用户名/密码')
    }
    u.hash = ''
    if (checkExt && opts.allowedExtensions && opts.allowedExtensions.length > 0) {
      const p = u.pathname.toLowerCase()
      const matched = opts.allowedExtensions.some((ext) => p.endsWith(ext.toLowerCase()))
      if (!matched) {
        throw new FetchDataError(
          'UNSUPPORTED_FILE_TYPE',
          `不支持的远程文件类型（仅支持 ${opts.allowedExtensions.join(' / ')}）`,
        )
      }
    }
    return u
  }

  const initialUrl = parseCheckedUrl(trimmed, true)
  const inputUrl = initialUrl.toString()
  const displayUrl = `${initialUrl.origin}${initialUrl.pathname}`
  const hasInputQuery = initialUrl.search.length > 0

  let currentUrl = initialUrl
  let redirected = false

  for (let hop = 0; hop <= maxRedirects; hop++) {
    await resolveHost(currentUrl.hostname)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let res: Response
    try {
      res = await fetchFn(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Range: `bytes=0-${peekBytes - 1}`,
        },
      })
    } catch (err) {
      clearTimeout(timer)
      if (controller.signal.aborted) {
        throw new FetchDataError('TIMEOUT', `远程连接超时（>${timeoutMs}ms）`)
      }
      const msg = err instanceof Error ? err.message : String(err)
      throw new FetchDataError('NETWORK_ERROR', `网络请求失败: ${msg}`)
    }

    try {
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        await res.body?.cancel().catch(() => {})
        if (!loc) throw new FetchDataError('REDIRECT', '重定向缺少 Location 头')
        let resolvedNext: string
        try {
          resolvedNext = new URL(loc, currentUrl.toString()).toString()
        } catch {
          throw new FetchDataError('REDIRECT', '重定向 Location 不合法')
        }
        currentUrl = parseCheckedUrl(resolvedNext, false)
        redirected = true
        clearTimeout(timer)
        continue
      }

      if (res.status === 416) {
        await res.body?.cancel().catch(() => {})
        throw new FetchDataError('HTTP_ERROR', '远程文件为空或范围无效（HTTP 416）', 416)
      }
      if (res.status !== 200 && res.status !== 206) {
        await res.body?.cancel().catch(() => {})
        throw new FetchDataError('HTTP_ERROR', `HTTP ${res.status} 获取失败`, res.status)
      }

      const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (contentType && rejectedTypes.has(contentType)) {
        await res.body?.cancel().catch(() => {})
        if (HTML_TYPES.has(contentType)) {
          throw new FetchDataError('HTML_REJECTED', `拒绝 HTML 响应（可能被重定向到登录页/错误页）: ${contentType}`)
        }
        throw new FetchDataError('CONTENT_TYPE', `不支持的响应类型: ${contentType}`)
      }

      const acceptRanges = (res.headers.get('accept-ranges') ?? '').trim().toLowerCase()
      const contentRange = (res.headers.get('content-range') ?? '').trim()
      const rawLen = res.headers.get('content-length')
      const parsedLen = rawLen !== null && rawLen.trim() !== '' ? Number(rawLen) : Number.NaN
      const contentLength = Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : null

      if (opts.requireRangeSupport !== false && res.status === 200) {
        const hasRangeHeader = acceptRanges.includes('bytes')
        if (!hasRangeHeader && contentLength === null) {
          await res.body?.cancel().catch(() => {})
          throw new FetchDataError('REMOTE_RANGE_UNSUPPORTED', '服务器不支持 HTTP Range，无法按需读取远程 DuckDB')
        }
      }

      // 仅流式读取至多 peekBytes 字节，立即 cancel 释放连接
      let headBytes = Buffer.alloc(0)
      const bodyAny = res.body as unknown as { getReader?: unknown } | null
      if (res.body && typeof bodyAny?.getReader === 'function') {
        const reader = res.body.getReader()
        const parts: Buffer[] = []
        let collected = 0
        try {
          while (collected < peekBytes) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue
            const need = peekBytes - collected
            const slice = value.byteLength > need ? Buffer.from(value.subarray(0, need)) : Buffer.from(value)
            parts.push(slice)
            collected += slice.byteLength
          }
        } finally {
          await reader.cancel().catch(() => {})
        }
        headBytes = Buffer.concat(parts, collected)
      } else if (res.body) {
        const buf = Buffer.from(await res.arrayBuffer())
        headBytes = buf.subarray(0, peekBytes)
      }

      const finalUrl = currentUrl.toString()
      return {
        inputUrl,
        finalUrl,
        displayUrl,
        status: res.status,
        contentType,
        acceptRanges,
        contentLength,
        contentRange,
        headBytes,
        redirected,
        hasInputQuery,
        hasFinalQuery: currentUrl.search.length > 0,
      }
    } catch (err) {
      if (err instanceof FetchDataError) throw err
      if (controller.signal.aborted) {
        throw new FetchDataError('TIMEOUT', `远程连接超时（>${timeoutMs}ms）`)
      }
      const msg = err instanceof Error ? err.message : String(err)
      throw new FetchDataError('NETWORK_ERROR', `网络请求失败: ${msg}`)
    } finally {
      clearTimeout(timer)
    }
  }

  throw new FetchDataError('REDIRECT', `重定向超过 ${maxRedirects} 跳`)
}
