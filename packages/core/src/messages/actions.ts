/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 分析动作记录器（SQL Console / 空间大数据 → 消息中心）。
 * 负责动作目录白名单、生命周期（begin → 终态）、标题/详情生成、错误归类与客户端上报。
 * Analysis-action recorder: begin/finish lifecycle, summary whitelists, error classification.
 */
import { randomUUID } from 'node:crypto'
import type { DuckMapLocale } from '@duckmap/shared/locale'
import {
  cloneAnalysisActionInfo,
  domainOfAnalysisAction,
  isAnalysisActionStatus,
  isClientAnalysisActionKey,
  normalizeAnalysisActionInfo,
  sanitizeAnalysisSummary,
  type AnalysisActionInfo,
  type AnalysisActionKey,
  type AnalysisActionLinked,
  type AnalysisActionStatus,
  type AnalysisActionSummary,
  type AnalysisActionSurface,
  type AnalysisDomain,
  type MessageCategory,
  type MessageSourceKind,
  type SessionMessageEntry,
} from '@duckmap/shared/messages'
import { categoryForFailure } from './classify.js'
import { sanitizeSingleLine } from './sanitize.js'
import type { FinishAnalysisInput, RunningAnalysisMatch, SessionMessageStore } from './store.js'

const ACTION_LABELS: Record<AnalysisActionKey, string> = {
  'sql.query': 'SQL 查询',
  'sql.cancel': 'SQL 取消',
  'sql.profile': 'SQL 概览',
  'sql.mount_result': 'SQL 结果挂载',
  'sql.sync_layer': '图层同步',
  'sql.mount_add': '挂载数据',
  'sql.mount_refresh': '挂载刷新',
  'sql.service_probe': '在线服务探测',
  'sql.service_add': '在线服务添加',
  'sql.service_load': '在线服务加载',
  'sql.wms_query': 'WMS 点查',
  'sql.items_geometry': '目录几何预览',
  'bigdata.parquet_inspect': 'GeoParquet 探测',
  'bigdata.parquet_attach': 'GeoParquet 挂载',
  'bigdata.h3_aggregate': 'H3 聚合',
  'bigdata.export_parquet': 'GeoParquet 导出',
  'sql.export_csv': 'CSV 导出',
  'sql.export_geojson': 'GeoJSON 导出',
  'doc.export_notebook': 'Notebook 导出',
  'doc.export_dashboard': 'Dashboard 导出',
}

const ACTION_LABELS_EN: Record<AnalysisActionKey, string> = {
  'sql.query': 'SQL Query',
  'sql.cancel': 'SQL Cancel',
  'sql.profile': 'SQL Profile',
  'sql.mount_result': 'SQL Result Mount',
  'sql.sync_layer': 'Layer Sync',
  'sql.mount_add': 'Mount Data',
  'sql.mount_refresh': 'Refresh Mount',
  'sql.service_probe': 'Probe Online Service',
  'sql.service_add': 'Add Online Service',
  'sql.service_load': 'Load Online Service',
  'sql.wms_query': 'WMS Query',
  'sql.items_geometry': 'Catalog Geometry Preview',
  'bigdata.parquet_inspect': 'GeoParquet Inspect',
  'bigdata.parquet_attach': 'GeoParquet Attach',
  'bigdata.h3_aggregate': 'H3 Aggregate',
  'bigdata.export_parquet': 'GeoParquet Export',
  'sql.export_csv': 'CSV Export',
  'sql.export_geojson': 'GeoJSON Export',
  'doc.export_notebook': 'Notebook Export',
  'doc.export_dashboard': 'Dashboard Export',
}

export function analysisActionLabel(action: AnalysisActionKey, locale: DuckMapLocale = 'zh'): string {
  return (locale === 'en' ? ACTION_LABELS_EN : ACTION_LABELS)[action] ?? action
}

export function analysisDomainLabel(domain: AnalysisDomain, locale: DuckMapLocale = 'zh'): string {
  if (locale === 'en') return domain === 'spatial-bigdata' ? 'Spatial Big Data' : 'SQL Console'
  return domain === 'spatial-bigdata' ? '空间大数据' : 'SQL Console'
}

/** 每个动作允许进入 summary 的字段白名单（与动作目录保持同步）。 */
export const ACTION_SUMMARY_FIELDS: Record<AnalysisActionKey, readonly string[]> = {
  'sql.query': [
    'statementKind', 'queryId', 'clientQueryId', 'targetQueryId', 'cancelled', 'rowCount', 'columnCount', 'truncated',
    'truncatedReason', 'elapsedMs', 'referencedRelations', 'warnings', 'origin', 'sqlPreview',
  ],
  'sql.cancel': ['targetQueryId', 'clientQueryId', 'cancelled', 'elapsedMs'],
  'sql.profile': ['targetKind', 'targetName', 'columnCount', 'elapsedMs', 'sqlPreview', 'warnings'],
  'sql.mount_result': [
    'layerId', 'layerName', 'featureCount', 'geometrySource', 'truncated', 'bbox', 'elapsedMs', 'sqlPreview', 'clientQueryId',
  ],
  'sql.sync_layer': ['layerId', 'sqlName', 'status', 'rowCount', 'columnCount', 'elapsedMs', 'warnings'],
  'sql.mount_add': ['fileName', 'fileKind', 'mountId', 'sqlName', 'rowCount', 'columnCount', 'spatial', 'warnings', 'elapsedMs'],
  'sql.mount_refresh': ['mountId', 'sqlName', 'rowCountBefore', 'rowCountAfter', 'columnCount', 'elapsedMs', 'warnings'],
  'sql.service_probe': ['url', 'kind', 'version', 'layerCount', 'layers', 'warnings', 'elapsedMs'],
  'sql.service_add': ['serviceId', 'name', 'kind', 'sqlName', 'layerId', 'rowCap', 'cachedRowCount', 'elapsedMs'],
  'sql.service_load': ['serviceId', 'name', 'bbox', 'zoom', 'cacheRowCount', 'truncated', 'truncatedReason', 'elapsedMs', 'warnings'],
  'sql.wms_query': ['serviceId', 'name', 'pixel', 'infoFormat', 'kind', 'featureCount', 'truncated', 'wasHtml', 'elapsedMs'],
  'sql.items_geometry': ['itemKind', 'itemId', 'sqlName', 'featureCount', 'truncated', 'bbox', 'elapsedMs'],
  'bigdata.parquet_inspect': [
    'uri', 'isRemote', 'totalRows', 'totalRowsEstimated', 'fileCount', 'rowGroupCount', 'geoVersion', 'geomCol',
    'geomFormat', 'geometryTypes', 'lonCol', 'latCol', 'h3Col', 'crs', 'bbox', 'hasBboxCovering', 'bboxCovering', 'elapsedMs', 'warnings',
  ],
  'bigdata.parquet_attach': [
    'uri', 'layerId', 'layerName', 'viewName', 'totalRows', 'previewCount', 'bboxFilter', 'pushdownStrategy',
    'hasBboxCovering', 'elapsedMs', 'previewOnly', 'bbox', 'warnings',
  ],
  'bigdata.h3_aggregate': [
    'sourceKind', 'sourceName', 'resolution', 'agg', 'metricField', 'bbox', 'zoom', 'totalPoints', 'cellCount',
    'topHotspot', 'addLayer', 'layerId', 'pushdownStrategy', 'elapsedMs', 'truncated', 'warnings',
  ],
  'bigdata.export_parquet': [
    'sourceKind', 'sourceName', 'outputPath', 'format', 'compression', 'rowGroupSize', 'withBboxCovering',
    'hasBboxCovering', 'rows', 'bytes', 'elapsedMs', 'sqlPreview', 'warnings',
  ],
  'sql.export_csv': ['fileName', 'rowCount', 'columnCount', 'queryId', 'elapsedMs'],
  'sql.export_geojson': ['fileName', 'featureCount', 'queryId', 'elapsedMs'],
  'doc.export_notebook': ['format', 'fileName', 'cellCount', 'usedSnapshot', 'elapsedMs'],
  'doc.export_dashboard': ['fileName', 'cardCount', 'missingData', 'elapsedMs'],
}

/** 按动作白名单裁剪并清洗摘要。 */
export function filterActionSummary(action: AnalysisActionKey, raw: unknown): AnalysisActionSummary {
  const allowed = ACTION_SUMMARY_FIELDS[action] ?? []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const picked: Record<string, unknown> = {}
  const o = raw as Record<string, unknown>
  for (const field of allowed) {
    if (Object.prototype.hasOwnProperty.call(o, field) && o[field] !== undefined) picked[field] = o[field]
  }
  if (o.elapsedMs !== undefined && picked.elapsedMs === undefined) picked.elapsedMs = o.elapsedMs
  return sanitizeAnalysisSummary(picked)
}

/* ------------------------------------------------------------------ */
/* 格式化工具 / Formatting helpers                                     */
/* ------------------------------------------------------------------ */

export function formatAnalysisDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0 ms'
  const ms = Math.round(durationMs)
  if (ms < 1000) return `${ms} ms`
  const sec = ms / 1000
  const rounded = sec >= 10 ? sec.toFixed(0) : sec.toFixed(1).replace(/\.0$/, '')
  return `${rounded} s`
}

function formatCount(value: number): string {
  if (!Number.isFinite(value)) return String(value)
  const rounded = Math.round(value)
  return rounded.toLocaleString('en-US')
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return ''
  if (value < 1024) return `${Math.round(value)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let n = value / 1024
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i += 1
  }
  return `${n >= 10 ? n.toFixed(0) : n.toFixed(1)} ${units[i]}`
}

function num(summary: AnalysisActionSummary, key: string): number | undefined {
  const v = summary[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function str(summary: AnalysisActionSummary, key: string): string | undefined {
  const v = summary[key]
  return typeof v === 'string' && v ? v : undefined
}

function primarySummaryText(action: AnalysisActionKey, summary: AnalysisActionSummary, locale: DuckMapLocale = 'zh'): string {
  const en = locale === 'en'
  const duration = num(summary, 'elapsedMs')
  const durPart = duration !== undefined ? ` · ${formatAnalysisDuration(duration)}` : ''
  const rowsText = (n: number) => (en ? `${formatCount(n)} rows` : `${formatCount(n)} 行`)
  const colsText = (n: number) => (en ? `${formatCount(n)} columns` : `${formatCount(n)} 列`)
  const featuresText = (n: number) => (en ? `${formatCount(n)} features` : `${formatCount(n)} 个要素`)
  const layersText = (n: number) => (en ? `${formatCount(n)} layers` : `${formatCount(n)} 个图层`)
  const filesText = (n: number) => (en ? `${formatCount(n)} files` : `${formatCount(n)} 个文件`)
  const truncated = en ? 'truncated' : '已截断'
  switch (action) {
    case 'sql.query': {
      const parts: string[] = []
      const rows = num(summary, 'rowCount')
      if (rows !== undefined) parts.push(rowsText(rows))
      const cols = num(summary, 'columnCount')
      if (cols !== undefined) parts.push(colsText(cols))
      if (summary.truncated === true) parts.push(truncated)
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'sql.cancel':
      if (summary.cancelled === false) return en ? 'No running query found' : '未找到运行中的查询'
      return en ? 'Cancelled the running query' : '已取消运行中的查询'
    case 'sql.profile': {
      const cols = num(summary, 'columnCount')
      const target = str(summary, 'targetName')
      const parts: string[] = []
      if (target) parts.push(target)
      if (cols !== undefined) parts.push(colsText(cols))
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'sql.mount_result': {
      const features = num(summary, 'featureCount')
      const parts: string[] = []
      if (features !== undefined) parts.push(featuresText(features))
      if (summary.truncated === true) parts.push(truncated)
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'sql.sync_layer': {
      const rows = num(summary, 'rowCount')
      const parts: string[] = []
      if (rows !== undefined) parts.push(rowsText(rows))
      if (summary.truncated === true) parts.push(truncated)
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'sql.mount_add': {
      const file = str(summary, 'fileName')
      const rows = num(summary, 'rowCount')
      const parts: string[] = []
      if (file) parts.push(file)
      if (rows !== undefined) parts.push(rowsText(rows))
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'sql.mount_refresh': {
      const after = num(summary, 'rowCountAfter') ?? num(summary, 'rowCountBefore')
      return after !== undefined ? `${rowsText(after)}${durPart}` : ''
    }
    case 'sql.service_probe': {
      const kind = str(summary, 'kind')
      const layers = num(summary, 'layerCount')
      const parts: string[] = []
      if (kind) parts.push(kind)
      if (layers !== undefined) parts.push(layersText(layers))
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'sql.service_add': {
      const name = str(summary, 'name') ?? str(summary, 'sqlName') ?? str(summary, 'kind')
      return name ? `${name}${durPart}` : ''
    }
    case 'sql.service_load': {
      const rows = num(summary, 'cacheRowCount')
      const parts: string[] = []
      if (rows !== undefined) parts.push(rowsText(rows))
      if (summary.truncated === true) parts.push(truncated)
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'sql.wms_query': {
      const features = num(summary, 'featureCount')
      const kind = str(summary, 'kind')
      const parts: string[] = []
      if (features !== undefined) parts.push(featuresText(features))
      else if (kind) parts.push(kind === 'text' ? (en ? 'Text result' : '文本结果') : kind)
      if (summary.truncated === true) parts.push(truncated)
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'sql.items_geometry': {
      const features = num(summary, 'featureCount')
      const parts: string[] = []
      if (features !== undefined) parts.push(featuresText(features))
      if (summary.truncated === true) parts.push(truncated)
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'bigdata.parquet_inspect': {
      const rows = num(summary, 'totalRows')
      const files = num(summary, 'fileCount')
      const parts: string[] = []
      if (rows !== undefined) parts.push(rowsText(rows))
      if (files !== undefined && files > 1) parts.push(filesText(files))
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'bigdata.parquet_attach': {
      const layer = str(summary, 'layerName') ?? str(summary, 'viewName')
      const rows = num(summary, 'totalRows')
      const parts: string[] = []
      if (layer) parts.push(layer)
      if (rows !== undefined) parts.push(rowsText(rows))
      if (summary.previewOnly === true) parts.push(en ? 'preview only' : '仅预览')
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'bigdata.h3_aggregate': {
      const cells = num(summary, 'cellCount')
      const parts: string[] = []
      if (cells !== undefined) parts.push(en ? `${formatCount(cells)} H3 cells` : `${formatCount(cells)} 个 H3 网格`)
      if (summary.truncated === true) parts.push(truncated)
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'bigdata.export_parquet': {
      const rows = num(summary, 'rows')
      const bytes = num(summary, 'bytes')
      const parts: string[] = []
      if (rows !== undefined) parts.push(rowsText(rows))
      if (bytes !== undefined) parts.push(formatBytes(bytes))
      return parts.join(' · ') + (parts.length ? durPart : '')
    }
    case 'sql.export_csv': {
      const file = str(summary, 'fileName')
      const rows = num(summary, 'rowCount')
      const parts: string[] = []
      if (file) parts.push(file)
      if (rows !== undefined) parts.push(rowsText(rows))
      return parts.join(' · ')
    }
    case 'sql.export_geojson': {
      const file = str(summary, 'fileName')
      const features = num(summary, 'featureCount')
      const parts: string[] = []
      if (file) parts.push(file)
      if (features !== undefined) parts.push(featuresText(features))
      return parts.join(' · ')
    }
    case 'doc.export_notebook': {
      const file = str(summary, 'fileName')
      const format = str(summary, 'format')
      return [file, format].filter(Boolean).join(' · ')
    }
    case 'doc.export_dashboard': {
      const file = str(summary, 'fileName')
      const cards = num(summary, 'cardCount')
      const parts: string[] = []
      if (file) parts.push(file)
      if (cards !== undefined) parts.push(en ? `${formatCount(cards)} cards` : `${formatCount(cards)} 张卡片`)
      return parts.join(' · ')
    }
    default:
      return ''
  }
}

function outcomeSummary(
  action: AnalysisActionKey,
  startSummary: AnalysisActionSummary,
  inputSummary: AnalysisActionSummary | undefined,
  warnings: string[] | undefined,
): AnalysisActionSummary {
  const merged: AnalysisActionSummary = { ...startSummary, ...(inputSummary ?? {}) }
  if (warnings && warnings.length > 0) {
    const existing = Array.isArray(merged.warnings)
      ? (merged.warnings as unknown[]).filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
      : []
    const combined = [...existing]
    for (const w of warnings) {
      if (typeof w === 'string' && w.trim() && !combined.includes(w.trim())) combined.push(w.trim())
    }
    if (combined.length > 0) merged.warnings = combined
  }
  return merged
}

function warningsOf(summary: AnalysisActionSummary): string[] {
  const w = summary.warnings
  if (!Array.isArray(w)) return []
  return w.filter((x): x is string => typeof x === 'string' && x.length > 0)
}

function summaryValueText(value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => summaryValueText(v)).join(', ')
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value === null || value === undefined) return ''
  return String(value)
}

export function buildAnalysisDetail(input: {
  action: AnalysisActionKey
  status: AnalysisActionStatus
  summary: AnalysisActionSummary
  linked?: AnalysisActionLinked
  origin?: string
  request?: string
  errorMessage?: string
  durationMs?: number
  locale?: DuckMapLocale
}): string {
  const en = input.locale === 'en'
  const lines: string[] = []
  lines.push(en ? `Action: ${input.action} (${analysisActionLabel(input.action, 'en')})` : `动作：${input.action}（${analysisActionLabel(input.action, input.locale)}）`)
  lines.push(en ? `Status: ${input.status}` : `状态：${input.status}`)
  if (input.durationMs !== undefined) lines.push(en ? `Duration: ${formatAnalysisDuration(input.durationMs)}` : `耗时：${formatAnalysisDuration(input.durationMs)}`)
  if (input.origin) lines.push(en ? `Origin: ${input.origin}` : `来源：${input.origin}`)
  if (input.request) lines.push(en ? `Request: ${input.request}` : `请求：${input.request}`)
  if (input.errorMessage) lines.push(en ? `Error: ${input.errorMessage}` : `错误：${input.errorMessage}`)
  const entries = Object.entries(input.summary)
  if (entries.length > 0) {
    lines.push(en ? 'Summary:' : '摘要：')
    for (const [k, v] of entries) {
      const text = summaryValueText(v)
      if (text) lines.push(`- ${k}: ${text}`)
    }
  }
  if (input.linked) {
    const linkedEntries = Object.entries(input.linked).filter(([, v]) => typeof v === 'string' && v)
    if (linkedEntries.length > 0) {
      lines.push(en ? 'Linked:' : '关联：')
      for (const [k, v] of linkedEntries) lines.push(`- ${k}: ${String(v)}`)
    }
  }
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* 错误归类 / Error classification                                     */
/* ------------------------------------------------------------------ */

export interface AnalysisFailure {
  status: 'error' | 'cancelled' | 'timeout'
  category: MessageCategory
  code: string
  message: string
}

interface ErrorFields {
  message: string
  code?: string
  status?: number
  name?: string
}

function errorFields(error: unknown, locale: DuckMapLocale = 'zh'): ErrorFields {
  if (error && typeof error === 'object') {
    const e = error as { message?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; name?: unknown }
    const message = typeof e.message === 'string' && e.message ? e.message : String(error)
    let code = typeof e.code === 'string' && e.code ? e.code : undefined
    const status = typeof e.status === 'number' ? e.status : (typeof e.statusCode === 'number' ? e.statusCode : undefined)
    const name = typeof e.name === 'string' ? e.name : undefined
    if (!code && status === 402) code = 'EXTENSION_UNAVAILABLE'
    return {
      message,
      ...(code ? { code } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(name ? { name } : {}),
    }
  }
  return { message: error === undefined || error === null ? (locale === 'en' ? 'Unknown error' : '未知错误') : String(error) }
}

export function classifyAnalysisError(error: unknown, locale: DuckMapLocale = 'zh'): AnalysisFailure {
  const f = errorFields(error, locale)
  const probe = `${f.name ?? ''} ${f.code ?? ''} ${f.message}`
  if (
    f.code === 'QUERY_CANCELLED'
    || f.status === 499
    || f.name === 'AbortError'
    || /查询已取消|查询已被中断|请求已取消|\bcancel(?:led|ed)\b|\babort(?:ed)?\b/i.test(f.message)
  ) {
    return { status: 'cancelled', category: 'info', code: f.code ?? 'ACTION_CANCELLED', message: f.message }
  }
  if (
    f.code === 'QUERY_TIMEOUT'
    || /TIMEOUT|TIMED_OUT/i.test(f.code ?? '')
    || /timeout|timed out|查询超时|超时/i.test(probe)
  ) {
    return { status: 'timeout', category: 'network', code: f.code ?? 'ACTION_TIMEOUT', message: f.message }
  }
  if (
    f.status === 402
    || f.code === 'EXTENSION_UNAVAILABLE'
    || /extension required|extension unavailable|capability unavailable|is locked|扩展.*未启用|扩展.*不可用/i.test(probe)
  ) {
    return { status: 'error', category: 'error', code: 'EXTENSION_UNAVAILABLE', message: f.message }
  }
  const category = categoryForFailure(f.message, f.code)
  return { status: 'error', category, code: f.code ?? 'ACTION_FAILED', message: f.message }
}

/* ------------------------------------------------------------------ */
/* Recorder                                                            */
/* ------------------------------------------------------------------ */

export interface AnalysisBeginInput {
  action: AnalysisActionKey
  surface: AnalysisActionSurface
  sourceKind: MessageSourceKind
  origin?: string
  /** 稳定来源标识（默认 action key）。 */
  source?: string
  /** "POST /webgis/sql-studio/query" 或 "tool:webgis_parquet_attach"。 */
  request?: string
  summary?: AnalysisActionSummary
  linked?: AnalysisActionLinked
  actionId?: string
  title?: string
  detail?: string
  /** 本动作记录写入时使用的语言；后续结构化展示按当前 UI 语言渲染。 */
  locale?: DuckMapLocale
}

export interface AnalysisOutcomeInput {
  summary?: AnalysisActionSummary
  linked?: AnalysisActionLinked
  warnings?: string[]
  title?: string
  detail?: string
  category?: MessageCategory
  code?: string
  durationMs?: number
  /** 输出语言（取消等非 handle 终态路径使用）。 */
  locale?: DuckMapLocale
}

export interface AnalysisActionHandle {
  readonly actionId: string
  readonly action: AnalysisActionKey
  readonly startedAt: number
  /** 是否已写入终态（路由层据此 markResponseLogged，跳过通用 HTTP 失败观察器）。 */
  readonly logged: boolean
  succeed(input?: AnalysisOutcomeInput): SessionMessageEntry | null
  fail(error: unknown, input?: AnalysisOutcomeInput): SessionMessageEntry | null
  cancel(input?: AnalysisOutcomeInput): SessionMessageEntry | null
  timeout(input?: AnalysisOutcomeInput): SessionMessageEntry | null
}

export interface ClientAnalysisReportInput {
  info: AnalysisActionInfo
  title?: string
  detail?: string
  category?: MessageCategory
  code?: string
  locale?: DuckMapLocale
}

function filterLinked(raw: AnalysisActionLinked | undefined): AnalysisActionLinked | undefined {
  if (!raw) return undefined
  const out: AnalysisActionLinked = {}
  for (const field of ['queryId', 'clientQueryId', 'layerId', 'sqlName', 'path'] as const) {
    const value = raw[field]
    if (typeof value === 'string' && value.trim()) out[field] = value.trim()
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function mergeLinked(base: AnalysisActionLinked | undefined, extra: AnalysisActionLinked | undefined): AnalysisActionLinked | undefined {
  const merged: AnalysisActionLinked = { ...(filterLinked(base) ?? {}) }
  const filteredExtra = filterLinked(extra)
  if (filteredExtra) {
    for (const [k, v] of Object.entries(filteredExtra)) {
      if (typeof v === 'string' && v.trim()) (merged as Record<string, string>)[k] = v
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function mergeSummary(base: AnalysisActionSummary, extra: AnalysisActionSummary | undefined): AnalysisActionSummary {
  if (!extra) return { ...base }
  const out: AnalysisActionSummary = { ...base }
  for (const [k, v] of Object.entries(extra)) out[k] = Array.isArray(v) ? (v.slice() as typeof v) : v
  return out
}

function buildSuccessTitle(action: AnalysisActionKey, summary: AnalysisActionSummary, durationMs: number, warning: boolean, locale: DuckMapLocale = 'zh'): string {
  const en = locale === 'en'
  const label = analysisActionLabel(action, locale)
  if (action === 'sql.cancel') {
    if (summary.cancelled === false) return en ? `${label} missed · No running query found` : `${label}未命中 · 未找到运行中的查询`
    return en ? `SQL query cancelled · ${formatAnalysisDuration(durationMs)}` : `SQL 查询已取消 · ${formatAnalysisDuration(durationMs)}`
  }
  const primary = primarySummaryText(action, summary, locale)
  const verb = en ? (warning ? ' completed' : ' succeeded') : (warning ? '完成' : '成功')
  const head = en ? `${label}${verb}` : `${label}${verb}`
  return primary.length > 0 ? `${head} · ${primary}` : `${head} · ${formatAnalysisDuration(durationMs)}`
}

function failureTitle(failure: AnalysisFailure, action: AnalysisActionKey, durationMs: number, locale: DuckMapLocale = 'zh'): string {
  const en = locale === 'en'
  const label = analysisActionLabel(action, locale)
  const dur = formatAnalysisDuration(durationMs)
  if (failure.status === 'cancelled') return en ? `${label} cancelled · ${dur}` : `${label}已取消 · ${dur}`
  if (failure.status === 'timeout') return en ? `${label} timed out · ${dur}` : `${label}超时 · ${dur}`
  const msg = sanitizeSingleLine(failure.message, 80).text
  return en ? (msg ? `${label} failed · ${msg}` : `${label} failed`) : (msg ? `${label}失败 · ${msg}` : `${label}失败`)
}

function statusCategoryForReport(status: AnalysisActionStatus, summary: AnalysisActionSummary): MessageCategory {
  switch (status) {
    case 'ok':
      return summary.truncated === true || warningsOf(summary).length > 0 ? 'warning' : 'info'
    case 'cancelled':
    case 'running':
      return 'info'
    case 'timeout':
    case 'interrupted':
      return 'network'
    case 'error':
    default:
      return 'error'
  }
}

function statusCodeForReport(status: AnalysisActionStatus, summary: AnalysisActionSummary): string | undefined {
  switch (status) {
    case 'ok':
      if (summary.truncated === true) return 'RESULT_TRUNCATED'
      if (warningsOf(summary).length > 0) return 'ACTION_WARNING'
      return undefined
    case 'cancelled':
      return 'ACTION_CANCELLED'
    case 'timeout':
      return 'ACTION_TIMEOUT'
    case 'interrupted':
      return 'ACTION_INTERRUPTED'
    default:
      return undefined
  }
}

export class AnalysisActionRecorder {
  constructor(
    private readonly store: SessionMessageStore,
    private readonly now: () => number = () => Date.now(),
  ) {}

  begin(sessionId: string | undefined, input: AnalysisBeginInput): AnalysisActionHandle {
    const action = input.action
    const locale: DuckMapLocale = input.locale === 'en' ? 'en' : 'zh'
    const en = locale === 'en'
    const actionId = (input.actionId && /^[A-Za-z0-9_.:-]{1,64}$/.test(input.actionId))
      ? input.actionId
      : randomUUID()
    const startedAt = this.now()
    const domain = domainOfAnalysisAction(action)
    const summary = filterActionSummary(action, input.summary ?? {})
    const linked = filterLinked(input.linked)
    const origin = input.origin?.trim() || undefined
    const source = input.source?.trim() || action
    const label = analysisActionLabel(action, locale)
    const runningTitle = input.title ?? (en ? `${label} running…` : `${label}运行中…`)
    const runningDetail = input.detail ?? buildAnalysisDetail({
      action,
      status: 'running',
      summary,
      ...(linked ? { linked } : {}),
      ...(origin ? { origin } : {}),
      ...(input.request ? { request: input.request } : {}),
      locale,
    })
    const info: AnalysisActionInfo = {
      actionId,
      domain,
      action,
      surface: input.surface,
      status: 'running',
      startedAt,
      ...(origin ? { origin } : {}),
      summary,
      ...(linked ? { linked } : {}),
    }
    try {
      this.store.recordAnalysisBegin(sessionId, {
        category: 'info',
        title: runningTitle,
        detail: runningDetail,
        source,
        sourceKind: input.sourceKind,
        ...(input.request ? { request: input.request } : {}),
        ts: startedAt,
        locale,
        analysis: info,
      })
    } catch {
      // 记录器异常不得影响主流程
    }

    let logged = false

    const finish = (
      status: Exclude<AnalysisActionStatus, 'running'>,
      inputOutcome: AnalysisOutcomeInput | undefined,
      failure?: AnalysisFailure,
    ): SessionMessageEntry | null => {
      const finishedAt = this.now()
      const durationMs = typeof inputOutcome?.durationMs === 'number' && Number.isFinite(inputOutcome.durationMs) && inputOutcome.durationMs >= 0
        ? Math.round(inputOutcome.durationMs)
        : Math.max(0, finishedAt - startedAt)
      const outcomeSummaryRaw = outcomeSummary(
        action,
        summary,
        inputOutcome?.summary ? filterActionSummary(action, inputOutcome.summary) : undefined,
        inputOutcome?.warnings,
      )
      const outcome: AnalysisActionSummary = { ...outcomeSummaryRaw }
      if (outcome.elapsedMs === undefined) outcome.elapsedMs = durationMs
      const outcomeLinked = mergeLinked(linked, inputOutcome?.linked)
      const warnings = warningsOf(outcome)
      const truncated = outcome.truncated === true
      const cancelMiss = action === 'sql.cancel' && outcome.cancelled === false

      let category: MessageCategory
      let code: string | undefined
      let title: string
      let detail: string
      let errorMessage: string | undefined

      if (failure) {
        errorMessage = failure.message
        if (failure.status === 'cancelled') {
          category = inputOutcome?.category ?? 'info'
          code = inputOutcome?.code ?? failure.code
          title = inputOutcome?.title ?? failureTitle(failure, action, durationMs, locale)
        } else if (failure.status === 'timeout') {
          category = inputOutcome?.category ?? 'network'
          code = inputOutcome?.code ?? failure.code
          title = inputOutcome?.title ?? failureTitle(failure, action, durationMs, locale)
        } else {
          category = inputOutcome?.category ?? failure.category
          code = inputOutcome?.code ?? failure.code
          title = inputOutcome?.title ?? failureTitle(failure, action, durationMs, locale)
        }
        detail = inputOutcome?.detail ?? buildAnalysisDetail({
          action,
          status: failure.status,
          summary: outcome,
          ...(outcomeLinked ? { linked: outcomeLinked } : {}),
          ...(origin ? { origin } : {}),
          ...(input.request ? { request: input.request } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          durationMs,
          locale,
        })
      } else if (status === 'ok') {
        const warning = inputOutcome?.category === 'warning' || warnings.length > 0 || truncated || cancelMiss
        category = inputOutcome?.category ?? (warning ? 'warning' : 'info')
        code = inputOutcome?.code ?? (cancelMiss ? 'ACTION_CANCEL_MISS' : truncated ? 'RESULT_TRUNCATED' : warnings.length > 0 ? 'ACTION_WARNING' : undefined)
        title = inputOutcome?.title ?? buildSuccessTitle(action, outcome, durationMs, warning, locale)
        detail = inputOutcome?.detail ?? buildAnalysisDetail({
          action,
          status: 'ok',
          summary: outcome,
          ...(outcomeLinked ? { linked: outcomeLinked } : {}),
          ...(origin ? { origin } : {}),
          ...(input.request ? { request: input.request } : {}),
          durationMs,
          locale,
        })
      } else {
        category = inputOutcome?.category ?? (status === 'cancelled' ? 'info' : status === 'timeout' ? 'network' : 'warning')
        code = inputOutcome?.code ?? statusCodeForReport(status, outcome)
        const label = analysisActionLabel(action, locale)
        if (status === 'cancelled') title = inputOutcome?.title ?? (en ? `${label} cancelled · ${formatAnalysisDuration(durationMs)}` : `${label}已取消 · ${formatAnalysisDuration(durationMs)}`)
        else if (status === 'timeout') title = inputOutcome?.title ?? (en ? `${label} timed out · ${formatAnalysisDuration(durationMs)}` : `${label}超时 · ${formatAnalysisDuration(durationMs)}`)
        else title = inputOutcome?.title ?? (en ? `${label} unfinished when the session closed (session ended)` : `会话关闭时未完成的${label}（会话已结束）`)
        detail = inputOutcome?.detail ?? buildAnalysisDetail({
          action,
          status,
          summary: outcome,
          ...(outcomeLinked ? { linked: outcomeLinked } : {}),
          ...(origin ? { origin } : {}),
          ...(input.request ? { request: input.request } : {}),
          durationMs,
          locale,
        })
      }

      try {
        const patch: FinishAnalysisInput = {
          status,
          category,
          title,
          detail,
          ...(code ? { code } : {}),
          durationMs,
          ts: finishedAt,
          summary: outcome,
          ...(outcomeLinked ? { linked: outcomeLinked } : {}),
        }
        const entry = this.store.finishAnalysis(sessionId, actionId, patch)
        logged = true
        return entry
      } catch {
        logged = true
        return null
      }
    }

    return {
      actionId,
      action,
      startedAt,
      get logged() {
        return logged
      },
      succeed: (out) => finish('ok', out),
      fail: (error, out) => {
        const failure = classifyAnalysisError(error, locale)
        return finish(failure.status, out, failure)
      },
      cancel: (out) => finish('cancelled', out),
      timeout: (out) => finish('timeout', out),
    }
  }

  /** 以 begin → 执行 → 终态 包裹任意异步动作；失败自动归类且不吞异常。 */
  async track<T>(
    sessionId: string | undefined,
    input: AnalysisBeginInput,
    fn: () => Promise<T>,
    summarize: (out: T) => AnalysisOutcomeInput,
    opts?: { onError?: (error: unknown) => AnalysisOutcomeInput | undefined },
  ): Promise<T> {
    const handle = this.begin(sessionId, input)
    try {
      const out = await fn()
      handle.succeed(summarize(out))
      return out
    } catch (err) {
      handle.fail(err, opts?.onError?.(err))
      throw err
    }
  }

  /**
   * 把命中的运行中动作标记为 cancelled（用于 sql.cancel / 取消排队）；
   * 未命中返回 null，由调用方决定是否记录独立的 `sql.cancel` 条目。
   */
  cancelLatestRunning(
    sessionId: string | undefined,
    match: RunningAnalysisMatch & { action: AnalysisActionKey },
    input?: AnalysisOutcomeInput,
  ): SessionMessageEntry | null {
    try {
      const exact = this.store.findRunningAnalysis(sessionId, { ...match, linkedOnly: true })
      const info = exact ?? this.store.findRunningAnalysis(sessionId, { action: match.action })
      if (!info) return null
      const finishedAt = this.now()
      const durationMs = typeof input?.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0
        ? Math.round(input.durationMs)
        : Math.max(0, finishedAt - info.startedAt)
      const summary = mergeSummary(info.summary, input?.summary ? filterActionSummary(info.action, input.summary) : undefined)
      if (summary.elapsedMs === undefined) summary.elapsedMs = durationMs
      const linked = mergeLinked(info.linked, input?.linked)
      const locale: DuckMapLocale = input?.locale === 'en' ? 'en' : 'zh'
      const label = analysisActionLabel(info.action, locale)
      const title = input?.title ?? (locale === 'en' ? `${label} cancelled · ${formatAnalysisDuration(durationMs)}` : `${label}已取消 · ${formatAnalysisDuration(durationMs)}`)
      const detail = input?.detail ?? buildAnalysisDetail({
        action: info.action,
        status: 'cancelled',
        summary,
        ...(linked ? { linked } : {}),
        ...(info.origin ? { origin: info.origin } : {}),
        durationMs,
        locale,
      })
      return this.store.finishAnalysis(sessionId, info.actionId, {
        status: 'cancelled',
        category: input?.category ?? 'info',
        title,
        detail,
        code: input?.code ?? 'ACTION_CANCELLED',
        durationMs,
        ts: finishedAt,
        summary,
        ...(linked ? { linked } : {}),
      })
    } catch {
      return null
    }
  }

  /** 记录客户端瞬时完成动作（导出 CSV/GeoJSON/Notebook/Dashboard），无需 running 阶段。 */
  reportClient(sessionId: string | undefined, input: ClientAnalysisReportInput): SessionMessageEntry | null {
    const info = input.info
    const locale: DuckMapLocale = input.locale === 'en' ? 'en' : 'zh'
    const en = locale === 'en'
    const summary = filterActionSummary(info.action, info.summary)
    const finishedAt = info.finishedAt ?? this.now()
    const startedAt = info.startedAt || finishedAt
    const durationMs = Math.max(0, finishedAt - startedAt)
    if (summary.elapsedMs === undefined) summary.elapsedMs = durationMs
    const status: Exclude<AnalysisActionStatus, 'running'> = info.status === 'running' ? 'ok' : info.status
    const category = input.category ?? statusCategoryForReport(status, summary)
    const code = input.code ?? statusCodeForReport(status, summary)
    const label = analysisActionLabel(info.action, locale)
    let title = input.title
    if (!title) {
      if (status === 'ok') {
        const warning = category === 'warning'
        title = buildSuccessTitle(info.action, summary, durationMs, warning, locale)
      } else if (status === 'cancelled') title = en ? `${label} cancelled · ${formatAnalysisDuration(durationMs)}` : `${label}已取消 · ${formatAnalysisDuration(durationMs)}`
      else if (status === 'timeout') title = en ? `${label} timed out · ${formatAnalysisDuration(durationMs)}` : `${label}超时 · ${formatAnalysisDuration(durationMs)}`
      else if (status === 'interrupted') title = en ? `${label} unfinished when the session closed (session ended)` : `会话关闭时未完成的${label}（会话已结束）`
      else title = en ? `${label} failed` : `${label}失败`
    }
    const detail = input.detail ?? buildAnalysisDetail({
      action: info.action,
      status,
      summary,
      ...(info.linked ? { linked: info.linked } : {}),
      ...(info.origin ? { origin: info.origin } : {}),
      durationMs,
      locale,
    })
    const normalized: AnalysisActionInfo = {
      ...cloneAnalysisActionInfo(info),
      status,
      domain: domainOfAnalysisAction(info.action),
      surface: 'client',
      startedAt,
      finishedAt,
      summary,
    }
    try {
      return this.store.record(sessionId, {
        category,
        title,
        detail,
        source: info.action,
        sourceKind: 'client',
        ...(code ? { code } : {}),
        durationMs,
        ts: finishedAt,
        locale,
        analysis: normalized,
      })
    } catch {
      return null
    }
  }
}

/** 校验并归一化客户端上报的 analysis 载荷（仅客户端白名单动作）。 */
export function parseClientAnalysisReport(raw: unknown, now = Date.now(), locale: DuckMapLocale = 'zh'): { info: AnalysisActionInfo | null; error?: string } {
  const en = locale === 'en'
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { info: null, error: en ? 'analysis must be an object' : 'analysis 必须是对象' }
  const o = raw as Record<string, unknown>
  if (!isClientAnalysisActionKey(o.action)) return { info: null, error: en ? 'analysis.action is not in the client action allowlist' : 'analysis.action 不在客户端动作白名单内' }
  if (o.surface !== undefined && o.surface !== 'client') return { info: null, error: en ? 'analysis.surface must be client' : 'analysis.surface 必须为 client' }
  const status = o.status ?? 'ok'
  if (!isAnalysisActionStatus(status)) return { info: null, error: en ? 'analysis.status is invalid' : 'analysis.status 非法' }
  if (status === 'running') return { info: null, error: en ? 'Client actions cannot report running status' : '客户端动作不能上报 running 状态' }
  const actionId = typeof o.actionId === 'string' && o.actionId.trim() ? o.actionId : `client-${randomUUID()}`
  const startedAt = typeof o.startedAt === 'number' && Number.isFinite(o.startedAt) && o.startedAt > 0 ? Math.floor(o.startedAt) : now
  const finishedAt = typeof o.finishedAt === 'number' && Number.isFinite(o.finishedAt) && o.finishedAt > 0 ? Math.floor(o.finishedAt) : startedAt
  const normalized = normalizeAnalysisActionInfo({
    actionId,
    action: o.action,
    surface: 'client',
    status,
    startedAt,
    finishedAt,
    ...(typeof o.origin === 'string' ? { origin: o.origin } : {}),
    ...(o.summary !== undefined ? { summary: o.summary } : {}),
    ...(o.linked !== undefined ? { linked: o.linked } : {}),
  })
  if (!normalized) return { info: null, error: en ? 'analysis payload is invalid' : 'analysis 载荷无效' }
  const summary = filterActionSummary(normalized.action, normalized.summary)
  return { info: { ...normalized, summary } }
}

/** 恢复遗留 running 动作时使用的标题/摘要生成（供 persist 恢复链复用）。 */
export function formatInterruptedAction(info: AnalysisActionInfo, locale: DuckMapLocale = 'zh'): { title: string; detail: string } {
  const label = analysisActionLabel(info.action, locale)
  return {
    title: locale === 'en' ? `${label} unfinished when the session closed (session ended)` : `会话关闭时未完成的${label}（会话已结束）`,
    detail: buildAnalysisDetail({
      action: info.action,
      status: 'interrupted',
      summary: filterActionSummary(info.action, info.summary),
      ...(info.linked ? { linked: info.linked } : {}),
      ...(info.origin ? { origin: info.origin } : {}),
      locale,
    }),
  }
}
