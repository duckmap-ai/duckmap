/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 工具执行结果与 HTTP 失败响应的消息分类器（错误 / 警告 / 信息 / 网络故障 / 数据损失）。
 * Classifies tool outcomes and failed HTTP responses into message categories.
 */
import { normalizeResultCitation, type MessageCategory, type SessionMessageCommand } from '@duckmap/shared/messages'
import type { DuckMapLocale } from '@duckmap/shared/locale'
import { sanitizeSingleLine } from './sanitize.js'
import { localizeRuntimeText, localizedErrorText } from '../runtime-error-i18n.js'
import type { RecordMessageInput } from './store.js'

const NETWORK_RE = /timeout|timed out|超时|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|fetch failed|network error|networkerror|socket hang up|offline|DNS|502|503|504/i
const DATA_LOSS_RE = /partial(?:ly)?\s*(?:write|update|save)|部分写入|部分更新|部分保存|数据丢失|data loss|未写入|未保存|已丢弃|discard(?:ed)?\s+(?:data|changes)|corrupt|损坏|truncat.*(?:write|save)|覆盖失败/i

/** 纯读取/高频查询工具：成功调用不写入消息列表（失败与警告仍记录；命令历史仍保留）。 */
const SILENT_SUCCESS_TOOLS: ReadonlySet<string> = new Set([
  'webgis_get_state',
  'webgis_list_layers',
  'webgis_layer_info',
  'webgis_layer_stats',
  'webgis_layer_fields',
  'webgis_db_list_tables',
  'webgis_db_schema',
  'webgis_db_query',
  'webgis_inspect_file',
  'webgis_list_dataset_layers',
  'webgis_get_pick',
  'webgis_stat_inspect',
  'webgis_get_export_image',
  'webgis_moran_inspect',
  'webgis_navigate',
  'webgis_set_layer_visibility',
  'webgis_set_render_mode',
  'webgis_set_heatmap_mode',
  'webgis_set_layer_style',
  'webgis_set_layer_thematic',
  'webgis_move_layer',
])

/**
 * 已由 AnalysisActionRecorder 完整记账的 Agent 工具：classifyToolOutcome 只保留命令历史，
 * 不再生成通用消息条目（成功与失败都由动作记录器负责，避免重复）。
 */
export const ANALYSIS_INSTRUMENTED_TOOLS: ReadonlySet<string> = new Set([
  'webgis_parquet_inspect',
  'webgis_parquet_attach',
  'webgis_h3_aggregate',
  'webgis_export_geoparquet',
])

/** 高频轮询与二进制数据路由：失败也无需写入消息。 */
const NOISY_ROUTE_PREFIXES = [
  '/webgis/state',
  '/webgis/status',
  '/webgis/events',
  '/webgis/messages',
  '/webgis/tiles',
  '/webgis/arrow',
  '/webgis/layer-render',
  '/webgis/layer-row',
  '/webgis/layer-attrs',
  '/webgis/dataset',
  '/webgis/gis-result',
  '/webgis/html-pane/',
  '/webgis/maplibre-gl',
  '/webgis/earcut-worker',
  '/webgis/draco_',
]

export function shouldObserveRoute(method: string, pathname: string): boolean {
  if (!pathname.startsWith('/webgis/')) return false
  if (pathname === '/webgis/state' || pathname === '/webgis/status' || pathname === '/webgis/events') return false
  for (const prefix of NOISY_ROUTE_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(prefix)) return false
  }
  if (/\.(?:js|css|wasm)$/i.test(pathname)) return false
  if (pathname === '/webgis/telemetry/ingest' && method === 'POST') return false
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pickString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function nonEmptyArray(value: unknown): unknown[] | null {
  return Array.isArray(value) && value.length > 0 ? value : null
}

function summarizeValue(value: unknown, depth = 0): unknown {
  if (depth > 3) return '…'
  if (value === null || value === undefined) return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') return value.length > 300 ? `${value.slice(0, 299)}…` : value
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.length > 12 ? [...value.slice(0, 12).map((v) => summarizeValue(v, depth + 1)), `…(+${value.length - 12})`] : value.map((v) => summarizeValue(v, depth + 1))
  }
  const obj = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [k, v] of Object.entries(obj)) {
    if (count >= 16) { out['…'] = 'truncated'; break }
    if (/^(geojson|features|rows|data|html|screenshot|image|style|values|bbox|crs)$/i.test(k)) continue
    out[k] = summarizeValue(v, depth + 1)
    count += 1
  }
  return out
}

function resultDetail(name: string, result: unknown, extra: string[] = [], locale: DuckMapLocale = 'zh'): string {
  const lines: string[] = [locale === 'en' ? `Tool: ${name}` : `工具：${name}`]
  if (isRecord(result)) {
    const summary = summarizeValue(result)
    if (isRecord(summary)) {
      const rest: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(summary)) {
        if (k === 'message' || k === 'ok') continue
        rest[k] = v
      }
      if (Object.keys(rest).length > 0) {
        try {
          lines.push(JSON.stringify(rest, null, 2))
        } catch {
          // ignore serialization failures
        }
      }
    }
  }
  for (const line of extra) {
    if (line.trim()) lines.push(line.trim())
  }
  return lines.join('\n')
}

function warningLines(result: Record<string, unknown>, locale: DuckMapLocale = 'zh'): string[] {
  const en = locale === 'en'
  const loc = (text: string): string => localizeRuntimeText(text, locale)
  const lines: string[] = []
  if (Array.isArray(result.warnings)) {
    for (const w of result.warnings) {
      if (typeof w === 'string' && w.trim()) lines.push(loc(w.trim()))
      else if (w && typeof w === 'object') lines.push(JSON.stringify(w))
    }
  } else if (typeof result.warnings === 'string' && result.warnings.trim()) {
    lines.push(loc(result.warnings.trim()))
  }
  if (typeof result.notice === 'string' && result.notice.trim()) lines.push(loc(result.notice.trim()))
  if (typeof result.truncatedReason === 'string' && result.truncatedReason.trim()) lines.push(loc(result.truncatedReason.trim()))
  if (Array.isArray(result.skipped)) {
    for (const s of result.skipped) {
      if (typeof s === 'string' && s.trim()) lines.push(loc(s.trim()))
    }
  } else if (typeof result.skipped === 'number' && result.skipped > 0) {
    lines.push(en ? `${result.skipped} item(s) skipped` : `已跳过 ${result.skipped} 项`)
  }
  if (Array.isArray(result.missingLayers)) {
    for (const m of result.missingLayers) {
      if (typeof m === 'string' && m.trim()) lines.push(en ? `Missing layer: ${m.trim()}` : `缺少图层：${m.trim()}`)
    }
  }
  if (result.hasUnsavedBigMemoryLayers === true) {
    lines.push(en ? 'Contains sampled previews of memory-derived big layers; use File → Save As → .dmapkg (portable package) to save the full data.' : '含内存派生大数据抽样预览，完整保存请使用「文件 → 另存为 → .dmapkg（打包地图）」')
  }
  return lines
}

export function categoryForFailure(message: string, code: string | undefined): MessageCategory {
  const probe = `${code ?? ''} ${message}`
  if (/^FILE_TOO_LARGE$/i.test(code ?? '')) return 'info'
  if (DATA_LOSS_RE.test(probe) || /PARTIAL_WRITE|PARTIAL_UPDATE|DATA_LOSS/i.test(code ?? '')) return 'data_loss'
  if (NETWORK_RE.test(probe)) return 'network'
  return 'error'
}

export interface ClassifiedToolOutcome {
  command: SessionMessageCommand
  entry: RecordMessageInput | null
}

export function classifyToolOutcome(
  name: string,
  result: unknown,
  error: unknown,
  durationMs: number,
  ts = Date.now(),
  locale: DuckMapLocale = 'zh',
): ClassifiedToolOutcome {
  const en = locale === 'en'
  const instrumented = ANALYSIS_INSTRUMENTED_TOOLS.has(name)
  const rounded = Math.max(0, Math.round(durationMs))
  if (error !== undefined && error !== null) {
    const message = localizedErrorText(error, locale)
    const code = isRecord(error) && typeof error.code === 'string'
      ? error.code
      : (typeof (error as { code?: unknown })?.code === 'string' ? String((error as { code?: unknown }).code) : undefined)
    const category = categoryForFailure(message, code)
    const title = sanitizeSingleLine(message || (en ? `${name} failed` : `${name} 执行失败`), 160).text
    const entry: RecordMessageInput = {
      category,
      title,
      detail: [message, error instanceof Error && error.stack ? error.stack.split('\n').slice(0, 8).join('\n') : '']
        .filter(Boolean)
        .join('\n'),
      source: name,
      sourceKind: 'tool',
      code: code ?? (category === 'network' ? 'NETWORK_ERROR' : 'TOOL_THREW'),
      durationMs: rounded,
      ts,
    }
    return {
      command: { ts, tool: name, ok: false, durationMs: rounded, category },
      entry: instrumented ? null : entry,
    }
  }

  const rec = isRecord(result) ? result : null
  if (rec && rec.ok === false) {
    const raw = pickString(rec.message) ?? pickString(rec.error)
    const message = raw ? localizeRuntimeText(raw, locale) : (en ? `${name} returned failure` : `${name} 返回失败`)
    const code = pickString(rec.code)
    const category = categoryForFailure(message, code)
    const entry: RecordMessageInput = {
      category,
      title: sanitizeSingleLine(message, 160).text,
      detail: resultDetail(name, rec, [], locale),
      source: name,
      sourceKind: 'tool',
      code: code ?? 'TOOL_FAILED',
      durationMs: rounded,
      ts,
    }
    return { command: { ts, tool: name, ok: false, durationMs: rounded, category }, entry: instrumented ? null : entry }
  }

  if (rec) {
    const warnings = warningLines(rec, locale)
    const truncated = rec.truncated === true
    if (warnings.length > 0 || truncated) {
      const rawMessage = pickString(rec.message)
      const message = rawMessage ? localizeRuntimeText(rawMessage, locale) : rawMessage
      let title: string
      if (truncated) {
        const rawReason = pickString(rec.truncatedReason)
        title = rawReason ? localizeRuntimeText(rawReason, locale) : (en ? 'Result truncated' : '结果已截断')
      } else if (rec.hasUnsavedBigMemoryLayers === true && warnings.length === 1) {
        title = en ? 'Memory-derived big layers are not fully archived' : '存在未完整归档的内存派生大图层'
      } else {
        title = warnings[0]!
      }
      const detailParts = [message, ...warnings]
      const citation = normalizeResultCitation(rec.citation)
      const entry: RecordMessageInput = {
        category: 'warning',
        title: sanitizeSingleLine(title, 160).text,
        detail: resultDetail(name, rec, detailParts.filter(Boolean) as string[], locale),
        source: name,
        sourceKind: 'tool',
        code: truncated ? 'RESULT_TRUNCATED' : (pickString(rec.code) ?? 'TOOL_WARNING'),
        durationMs: rounded,
        ...(citation ? { citation } : {}),
        ts,
      }
      return { command: { ts, tool: name, ok: true, durationMs: rounded, category: 'warning' }, entry: instrumented ? null : entry }
    }

    if (!SILENT_SUCCESS_TOOLS.has(name)) {
      const rawMessage = pickString(rec.message)
      const message = rawMessage ? localizeRuntimeText(rawMessage, locale) : rawMessage
      if (message || Object.keys(rec).some((k) => k !== 'ok')) {
        const citation = normalizeResultCitation(rec.citation)
        const entry: RecordMessageInput = {
          category: 'info',
          title: sanitizeSingleLine(message ?? (en ? `${name} completed` : `${name} 完成`), 160).text,
          detail: resultDetail(name, rec, [], locale),
          source: name,
          sourceKind: 'tool',
          code: pickString(rec.code),
          durationMs: rounded,
          ...(citation ? { citation } : {}),
          ts,
        }
        return { command: { ts, tool: name, ok: true, durationMs: rounded, category: 'info' }, entry: instrumented ? null : entry }
      }
    }
  }

  return { command: { ts, tool: name, ok: true, durationMs: rounded }, entry: null }
}

export interface HttpFailureInput {
  method: string
  pathname: string
  status: number
  bodyText?: string
  durationMs: number
  ts?: number
  locale?: DuckMapLocale
}

export function classifyHttpFailure(input: HttpFailureInput): RecordMessageInput {
  const ts = input.ts ?? Date.now()
  const durationMs = Math.max(0, Math.round(input.durationMs))
  let message: string | undefined
  let code: string | undefined
  let parsed: Record<string, unknown> | null = null
  if (input.bodyText) {
    try {
      const raw = JSON.parse(input.bodyText) as unknown
      if (isRecord(raw)) {
        parsed = raw
        message = pickString(raw.message) ?? pickString(raw.error)
        code = pickString(raw.code)
      }
    } catch {
      // non-JSON error body: capture a trimmed excerpt as detail only
    }
  }
  const statusCat: MessageCategory =
    (input.status === 408 || input.status === 429 || input.status === 502 || input.status === 503 || input.status === 504)
      ? 'network'
      : 'error'
  const category = message || code ? categoryForFailure(message ?? '', code) : statusCat
  const finalCategory: MessageCategory = category === 'error' && statusCat === 'network' ? 'network' : category
  const method = input.method.toUpperCase()
  const en = input.locale === 'en'
  const localizedMessage = message ? localizeRuntimeText(message, input.locale ?? 'zh') : message
  const title = sanitizeSingleLine(
    localizedMessage ?? (en ? `${method} ${input.pathname} failed (HTTP ${input.status})` : `${method} ${input.pathname} 失败（HTTP ${input.status}）`),
    160,
  ).text
  const detailLines = [`HTTP ${input.status} ${method} ${input.pathname}`]
  if (localizedMessage) detailLines.push(localizedMessage)
  if (input.bodyText && !message) {
    detailLines.push(input.bodyText.replace(/\s+/g, ' ').slice(0, 400))
  }
  if (parsed && isRecord(parsed.details)) {
    try {
      detailLines.push(JSON.stringify(parsed.details).slice(0, 400))
    } catch { /* ignore */ }
  }
  return {
    category: finalCategory,
    title,
    detail: detailLines.join('\n'),
    source: input.pathname,
    sourceKind: 'route',
    code: code ?? `HTTP_${input.status}`,
    durationMs,
    request: `${method} ${input.pathname}`,
    ts,
  }
}

/** 响应已由路由显式写入消息日志时，跳过通用的 HTTP 失败观察（避免重复条目）。 */
export const RESPONSE_LOGGED = Symbol('duckmap.messageLogged')

export function markResponseLogged(res: object): void {
  ;(res as Record<symbol, unknown>)[RESPONSE_LOGGED] = true
}

export function isResponseLogged(res: object): boolean {
  return (res as Record<symbol, unknown>)[RESPONSE_LOGGED] === true
}
