/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 消息面板纯函数：筛选、时间/耗时格式化、结构化分析动作展示文本、诊断文本生成、GitHub Issue URL 构造。
 * Pure helpers for filtering, formatting, structured analysis-action rendering, diagnostics generation, and GitHub issue URL building.
 */
import {
  DUCKMAP_ISSUE_URL_MAX,
  DUCKMAP_ISSUES_URL,
  SESSION_MESSAGE_DIAGNOSTICS_MAX,
  type AnalysisActionInfo,
  type AnalysisActionKey,
  type AnalysisActionStatus,
  type AnalysisActionSurface,
  type AnalysisSummaryValue,
  type MessageCategory,
  type SessionMessageCommand,
  type SessionMessageCounts,
  type SessionMessageEntry,
  type SessionMessagesView,
  type SessionMessageMeta,
} from '@duckmap/shared/messages'
import type { WebgisKey, WebgisT } from '../i18n/keys.js'

export type MessageFilter = 'all' | MessageCategory

export const MESSAGE_FILTERS: readonly MessageFilter[] = ['all', 'error', 'warning', 'info', 'network', 'data_loss']

/** 来源筛选：全部 / SQL Console / 空间大数据 / 客户端导出。 */
export type MessageSourceFilter = 'all' | 'sql-studio' | 'spatial-bigdata' | 'client'

export const MESSAGE_SOURCE_FILTERS: readonly MessageSourceFilter[] = ['all', 'sql-studio', 'spatial-bigdata', 'client']

export function filterLabelKey(filter: MessageFilter): WebgisKey {
  switch (filter) {
    case 'all': return 'messages.filter.all'
    case 'error': return 'messages.filter.error'
    case 'warning': return 'messages.filter.warning'
    case 'info': return 'messages.filter.info'
    case 'network': return 'messages.filter.network'
    case 'data_loss': return 'messages.filter.data_loss'
  }
}

export function sourceFilterLabelKey(filter: MessageSourceFilter): WebgisKey {
  switch (filter) {
    case 'all': return 'messages.analysis.domain.all'
    case 'sql-studio': return 'messages.analysis.domain.sqlStudio'
    case 'spatial-bigdata': return 'messages.analysis.domain.spatialBigData'
    case 'client': return 'messages.analysis.domain.client'
  }
}

export function categoryLabelKey(category: MessageCategory): WebgisKey {
  switch (category) {
    case 'error': return 'messages.cat.error'
    case 'warning': return 'messages.cat.warning'
    case 'info': return 'messages.cat.info'
    case 'network': return 'messages.cat.network'
    case 'data_loss': return 'messages.cat.data_loss'
  }
}

export function analysisStatusLabelKey(status: AnalysisActionStatus): WebgisKey {
  switch (status) {
    case 'running': return 'messages.analysis.status.running'
    case 'ok': return 'messages.analysis.status.ok'
    case 'error': return 'messages.analysis.status.error'
    case 'cancelled': return 'messages.analysis.status.cancelled'
    case 'timeout': return 'messages.analysis.status.timeout'
    case 'interrupted': return 'messages.analysis.status.interrupted'
  }
}

export function analysisSurfaceLabelKey(surface: AnalysisActionSurface): WebgisKey {
  switch (surface) {
    case 'ui': return 'messages.analysis.surface.ui'
    case 'agent': return 'messages.analysis.surface.agent'
    case 'http': return 'messages.analysis.surface.http'
    case 'client': return 'messages.analysis.surface.client'
  }
}

const ACTION_LABEL_KEYS: Record<AnalysisActionKey, WebgisKey> = {
  'sql.query': 'messages.analysis.action.sqlQuery',
  'sql.cancel': 'messages.analysis.action.sqlCancel',
  'sql.profile': 'messages.analysis.action.sqlProfile',
  'sql.mount_result': 'messages.analysis.action.sqlMountResult',
  'sql.sync_layer': 'messages.analysis.action.sqlSyncLayer',
  'sql.mount_add': 'messages.analysis.action.sqlMountAdd',
  'sql.mount_refresh': 'messages.analysis.action.sqlMountRefresh',
  'sql.service_probe': 'messages.analysis.action.sqlServiceProbe',
  'sql.service_add': 'messages.analysis.action.sqlServiceAdd',
  'sql.service_load': 'messages.analysis.action.sqlServiceLoad',
  'sql.wms_query': 'messages.analysis.action.sqlWmsQuery',
  'sql.items_geometry': 'messages.analysis.action.sqlItemsGeometry',
  'bigdata.parquet_inspect': 'messages.analysis.action.bigdataParquetInspect',
  'bigdata.parquet_attach': 'messages.analysis.action.bigdataParquetAttach',
  'bigdata.h3_aggregate': 'messages.analysis.action.bigdataH3Aggregate',
  'bigdata.export_parquet': 'messages.analysis.action.bigdataExportParquet',
  'sql.export_csv': 'messages.analysis.action.sqlExportCsv',
  'sql.export_geojson': 'messages.analysis.action.sqlExportGeojson',
  'doc.export_notebook': 'messages.analysis.action.docExportNotebook',
  'doc.export_dashboard': 'messages.analysis.action.docExportDashboard',
}

export function analysisActionLabelKey(action: AnalysisActionKey): WebgisKey {
  return ACTION_LABEL_KEYS[action] ?? 'messages.analysis.action.sqlQuery'
}

const FIELD_LABEL_KEYS: Record<string, WebgisKey> = {
  statementKind: 'messages.analysis.field.statementKind',
  queryId: 'messages.analysis.field.queryId',
  clientQueryId: 'messages.analysis.field.clientQueryId',
  targetQueryId: 'messages.analysis.field.targetQueryId',
  cancelled: 'messages.analysis.field.cancelled',
  rowCount: 'messages.analysis.field.rowCount',
  columnCount: 'messages.analysis.field.columnCount',
  truncated: 'messages.analysis.field.truncated',
  truncatedReason: 'messages.analysis.field.truncatedReason',
  elapsedMs: 'messages.analysis.field.elapsedMs',
  referencedRelations: 'messages.analysis.field.referencedRelations',
  warnings: 'messages.analysis.field.warnings',
  origin: 'messages.analysis.field.origin',
  sqlPreview: 'messages.analysis.field.sqlPreview',
  targetKind: 'messages.analysis.field.targetKind',
  targetName: 'messages.analysis.field.targetName',
  layerId: 'messages.analysis.field.layerId',
  layerName: 'messages.analysis.field.layerName',
  featureCount: 'messages.analysis.field.featureCount',
  geometrySource: 'messages.analysis.field.geometrySource',
  bbox: 'messages.analysis.field.bbox',
  sqlName: 'messages.analysis.field.sqlName',
  status: 'messages.analysis.field.status',
  fileName: 'messages.analysis.field.fileName',
  fileKind: 'messages.analysis.field.fileKind',
  mountId: 'messages.analysis.field.mountId',
  spatial: 'messages.analysis.field.spatial',
  rowCountBefore: 'messages.analysis.field.rowCountBefore',
  rowCountAfter: 'messages.analysis.field.rowCountAfter',
  url: 'messages.analysis.field.url',
  kind: 'messages.analysis.field.kind',
  version: 'messages.analysis.field.version',
  layerCount: 'messages.analysis.field.layerCount',
  layers: 'messages.analysis.field.layers',
  serviceId: 'messages.analysis.field.serviceId',
  name: 'messages.analysis.field.name',
  rowCap: 'messages.analysis.field.rowCap',
  cachedRowCount: 'messages.analysis.field.cachedRowCount',
  cacheRowCount: 'messages.analysis.field.cacheRowCount',
  pixel: 'messages.analysis.field.pixel',
  infoFormat: 'messages.analysis.field.infoFormat',
  wasHtml: 'messages.analysis.field.wasHtml',
  itemKind: 'messages.analysis.field.itemKind',
  itemId: 'messages.analysis.field.itemId',
  uri: 'messages.analysis.field.uri',
  isRemote: 'messages.analysis.field.isRemote',
  totalRows: 'messages.analysis.field.totalRows',
  totalRowsEstimated: 'messages.analysis.field.totalRowsEstimated',
  fileCount: 'messages.analysis.field.fileCount',
  rowGroupCount: 'messages.analysis.field.rowGroupCount',
  geoVersion: 'messages.analysis.field.geoVersion',
  geomCol: 'messages.analysis.field.geomCol',
  geomFormat: 'messages.analysis.field.geomFormat',
  geometryTypes: 'messages.analysis.field.geometryTypes',
  lonCol: 'messages.analysis.field.lonCol',
  latCol: 'messages.analysis.field.latCol',
  h3Col: 'messages.analysis.field.h3Col',
  crs: 'messages.analysis.field.crs',
  hasBboxCovering: 'messages.analysis.field.hasBboxCovering',
  bboxCovering: 'messages.analysis.field.bboxCovering',
  viewName: 'messages.analysis.field.viewName',
  previewCount: 'messages.analysis.field.previewCount',
  bboxFilter: 'messages.analysis.field.bboxFilter',
  pushdownStrategy: 'messages.analysis.field.pushdownStrategy',
  previewOnly: 'messages.analysis.field.previewOnly',
  sourceKind: 'messages.analysis.field.sourceKind',
  sourceName: 'messages.analysis.field.sourceName',
  resolution: 'messages.analysis.field.resolution',
  agg: 'messages.analysis.field.agg',
  metricField: 'messages.analysis.field.metricField',
  zoom: 'messages.analysis.field.zoom',
  totalPoints: 'messages.analysis.field.totalPoints',
  cellCount: 'messages.analysis.field.cellCount',
  topHotspot: 'messages.analysis.field.topHotspot',
  addLayer: 'messages.analysis.field.addLayer',
  outputPath: 'messages.analysis.field.outputPath',
  format: 'messages.analysis.field.format',
  compression: 'messages.analysis.field.compression',
  rowGroupSize: 'messages.analysis.field.rowGroupSize',
  withBboxCovering: 'messages.analysis.field.withBboxCovering',
  rows: 'messages.analysis.field.rows',
  bytes: 'messages.analysis.field.bytes',
  usedSnapshot: 'messages.analysis.field.usedSnapshot',
  cardCount: 'messages.analysis.field.cardCount',
  missingData: 'messages.analysis.field.missingData',
  path: 'messages.analysis.field.path',
}

export function analysisFieldLabel(field: string, t: WebgisT): string {
  const key = FIELD_LABEL_KEYS[field]
  if (key) return t(key)
  const humanized = field.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim()
  return humanized ? humanized.charAt(0).toUpperCase() + humanized.slice(1) : field
}

function resolveLocale(t: WebgisT, explicit?: string): string {
  if (explicit) return explicit
  try {
    return t('meta.lang') === 'en' ? 'en-US' : 'zh-CN'
  } catch {
    return 'zh-CN'
  }
}

function formatLocaleNumber(n: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale).format(n)
  } catch {
    return String(n)
  }
}

function formatByteSize(value: number): string {
  if (!Number.isFinite(value) || value < 0) return String(value)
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

export function formatAnalysisValue(field: string, value: AnalysisSummaryValue, t: WebgisT, locale?: string): string {
  const loc = resolveLocale(t, locale)
  if (value === null) return '—'
  if (typeof value === 'boolean') return t(value ? 'messages.analysis.yes' : 'messages.analysis.no')
  if (typeof value === 'number') {
    if (field === 'elapsedMs') return formatMessageDuration(value, t)
    if (field === 'bytes') return formatByteSize(value)
    return formatLocaleNumber(value, loc)
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '—'
    const sep = loc.toLowerCase().startsWith('zh') ? '、' : ', '
    return value.map((v) => (typeof v === 'number' ? formatLocaleNumber(v, loc) : v)).join(sep)
  }
  return value
}

export interface AnalysisSummaryRow {
  field: string
  label: string
  value: AnalysisSummaryValue
  text: string
  isSql: boolean
}

export interface AnalysisRowOptions {
  includeSql?: boolean
  locale?: string
  skipFields?: readonly string[]
}

export function analysisSummaryRows(
  analysis: AnalysisActionInfo,
  t: WebgisT,
  opts: AnalysisRowOptions = {},
): AnalysisSummaryRow[] {
  const skip = opts.skipFields ? new Set(opts.skipFields) : null
  const rows: AnalysisSummaryRow[] = []
  for (const [field, value] of Object.entries(analysis.summary)) {
    if (skip?.has(field)) continue
    const isSql = field === 'sqlPreview'
    if (isSql && opts.includeSql !== true) continue
    rows.push({
      field,
      label: analysisFieldLabel(field, t),
      value,
      text: formatAnalysisValue(field, value, t, opts.locale),
      isSql,
    })
  }
  return rows
}

export function analysisHasSqlPreview(analysis: AnalysisActionInfo | undefined): boolean {
  if (!analysis) return false
  const v = analysis.summary.sqlPreview
  return typeof v === 'string' && v.length > 0
}

export function analysisLinkedRows(analysis: AnalysisActionInfo, t: WebgisT): Array<{ field: string; label: string; text: string }> {
  if (!analysis.linked) return []
  const rows: Array<{ field: string; label: string; text: string }> = []
  for (const [field, value] of Object.entries(analysis.linked)) {
    if (typeof value !== 'string' || !value) continue
    rows.push({ field, label: analysisFieldLabel(field, t), text: value })
  }
  return rows
}

const HEADLINE_FIELDS: Record<AnalysisActionKey, readonly string[]> = {
  'sql.query': ['rowCount', 'columnCount', 'statementKind'],
  'sql.cancel': ['targetQueryId', 'cancelled'],
  'sql.profile': ['targetName', 'columnCount', 'targetKind'],
  'sql.mount_result': ['layerName', 'featureCount', 'geometrySource'],
  'sql.sync_layer': ['sqlName', 'rowCount', 'status'],
  'sql.mount_add': ['fileName', 'fileKind', 'rowCount'],
  'sql.mount_refresh': ['sqlName', 'rowCountAfter'],
  'sql.service_probe': ['kind', 'url', 'layerCount'],
  'sql.service_add': ['name', 'sqlName', 'kind'],
  'sql.service_load': ['name', 'cacheRowCount', 'truncated'],
  'sql.wms_query': ['kind', 'name', 'featureCount'],
  'sql.items_geometry': ['sqlName', 'itemKind', 'featureCount'],
  'bigdata.parquet_inspect': ['totalRows', 'fileCount', 'geoVersion', 'isRemote'],
  'bigdata.parquet_attach': ['layerName', 'totalRows', 'previewOnly'],
  'bigdata.h3_aggregate': ['cellCount', 'totalPoints', 'resolution', 'agg'],
  'bigdata.export_parquet': ['outputPath', 'rows', 'bytes', 'format'],
  'sql.export_csv': ['fileName', 'rowCount', 'columnCount'],
  'sql.export_geojson': ['fileName', 'featureCount'],
  'doc.export_notebook': ['fileName', 'format', 'cellCount'],
  'doc.export_dashboard': ['fileName', 'cardCount', 'missingData'],
}

/** 卡片主摘要行：按动作挑选关键字段，避免重复 SQL 与长文本。 */
export function analysisHeadline(analysis: AnalysisActionInfo, t: WebgisT, locale?: string): string {
  const loc = resolveLocale(t, locale)
  const parts: string[] = []
  for (const field of HEADLINE_FIELDS[analysis.action] ?? []) {
    if (!Object.prototype.hasOwnProperty.call(analysis.summary, field)) continue
    const value = analysis.summary[field]
    if (value === null || value === undefined) continue
    if (typeof value === 'boolean') {
      if (field === 'cancelled') {
        parts.push(`${analysisFieldLabel(field, t)} ${t(value ? 'messages.analysis.yes' : 'messages.analysis.no')}`)
      } else if (value) {
        parts.push(field === 'truncated' ? t('messages.analysis.truncatedTag') : analysisFieldLabel(field, t))
      }
      continue
    }
    let text = formatAnalysisValue(field, value, t, loc)
    if (!text) continue
    if (text.length > 84) text = `${text.slice(0, 83)}…`
    parts.push(`${analysisFieldLabel(field, t)} ${text}`)
    if (parts.length >= 4) break
  }
  return parts.join(' · ')
}

export function countForFilter(counts: SessionMessageCounts, filter: MessageFilter): number {
  if (filter === 'all') return counts.all
  return counts[filter] ?? 0
}

export function entryMatchesSourceFilter(entry: SessionMessageEntry, filter: MessageSourceFilter): boolean {
  if (filter === 'all') return true
  const analysis = entry.analysis
  if (!analysis) return false
  if (filter === 'client') return analysis.surface === 'client'
  if (filter === 'spatial-bigdata') return analysis.domain === 'spatial-bigdata'
  return analysis.domain === 'sql-studio' && analysis.surface !== 'client'
}

export function countForSourceFilter(entries: readonly SessionMessageEntry[], filter: MessageSourceFilter): number {
  if (filter === 'all') return entries.filter((e) => Boolean(e.analysis)).length
  let n = 0
  for (const entry of entries) {
    if (entryMatchesSourceFilter(entry, filter)) n += 1
  }
  return n
}

export function filterMessageEntries(
  entries: readonly SessionMessageEntry[],
  filter: MessageFilter,
  sourceFilter: MessageSourceFilter = 'all',
): SessionMessageEntry[] {
  return entries.filter((e) => {
    if (filter !== 'all' && e.category !== filter) return false
    return entryMatchesSourceFilter(e, sourceFilter)
  })
}

export function hasErrorCategory(counts: SessionMessageCounts): boolean {
  return counts.error + counts.network + counts.data_loss > 0
}

/** 底部状态条入口摘要：按严重程度取最优先的非空分类及其数量。
 *  Bottom-bar entry summary: highest-severity non-empty category and its count. */
export const MESSAGE_CATEGORY_PRIORITY: readonly MessageCategory[] = ['data_loss', 'error', 'network', 'warning', 'info']

export interface PrimaryMessageSummary {
  category: MessageCategory
  count: number
}

export function pickPrimaryMessageSummary(counts: SessionMessageCounts): PrimaryMessageSummary | null {
  for (const category of MESSAGE_CATEGORY_PRIORITY) {
    const count = counts[category] ?? 0
    if (count > 0) return { category, count }
  }
  return null
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatMessageClock(ts: number): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '--:--:--'
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function formatMessageDateTime(ts: number): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '-'
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function formatMessageDuration(ms: number | undefined, t: WebgisT): string {
  if (ms === undefined || !Number.isFinite(ms)) return ''
  if (ms >= 1000) {
    const s = ms % 1000 === 0 ? String(ms / 1000) : (ms / 1000).toFixed(1).replace(/\.0$/, '')
    return t('messages.durationSec', { s })
  }
  return t('messages.durationMs', { n: Math.round(ms) })
}

export function formatRepeatCount(entry: Pick<SessionMessageEntry, 'count'>, t: WebgisT): string {
  return entry.count > 1 ? t('messages.repeat', { n: entry.count }) : ''
}

export interface SingleEntryTextOptions {
  /** 默认不包含 SQL 预览；显式开启时包含脱敏截断后的 sqlPreview。 */
  includeSql?: boolean
}

/** 单条消息的纯文本（用于卡片「复制此条」）；分析动作按结构化摘要输出，默认不含 SQL 预览。 */
export function buildSingleEntryText(entry: SessionMessageEntry, t: WebgisT, opts: SingleEntryTextOptions = {}): string {
  const lines: string[] = []
  if (!entry.analysis) {
    lines.push(`[${formatMessageDateTime(entry.ts)}] ${t(categoryLabelKey(entry.category))} · ${entry.title}`)
    lines.push(`source: ${entry.source}`)
    if (entry.code) lines.push(`code: ${entry.code}`)
    if (entry.request) lines.push(`request: ${entry.request}`)
    if (entry.durationMs !== undefined) lines.push(`duration: ${formatMessageDuration(entry.durationMs, t)}`)
    if (entry.count > 1) lines.push(`count: ${entry.count} (last ${formatMessageDateTime(entry.lastTs ?? entry.ts)})`)
    if (entry.detail) lines.push('', entry.detail)
    return lines.join('\n')
  }

  const a = entry.analysis
  const statusLabel = t(analysisStatusLabelKey(a.status))
  const actionLabel = t(analysisActionLabelKey(a.action))
  lines.push(`[${formatMessageDateTime(entry.ts)}] ${statusLabel} · ${actionLabel} · ${entry.title}`)
  lines.push(`action: ${a.action}`)
  lines.push(`domain: ${a.domain}`)
  lines.push(`status: ${a.status}`)
  lines.push(`surface: ${a.surface}`)
  if (a.origin) lines.push(`origin: ${a.origin}`)
  lines.push(`source: ${entry.source}`)
  if (entry.code) lines.push(`code: ${entry.code}`)
  if (entry.request) lines.push(`request: ${entry.request}`)
  if (entry.durationMs !== undefined) lines.push(`duration: ${formatMessageDuration(entry.durationMs, t)}`)
  if (entry.count > 1) lines.push(`count: ${entry.count} (last ${formatMessageDateTime(entry.lastTs ?? entry.ts)})`)
  lines.push(`started: ${formatMessageDateTime(a.startedAt)}`)
  if (a.finishedAt !== undefined) lines.push(`finished: ${formatMessageDateTime(a.finishedAt)}`)
  const rows = analysisSummaryRows(a, t, { includeSql: opts.includeSql === true })
  if (rows.length > 0) {
    lines.push('', `[${t('messages.analysis.summaryHeading')}]`)
    for (const row of rows) lines.push(`- ${row.label}: ${row.text}`)
  }
  const linked = analysisLinkedRows(a, t)
  if (linked.length > 0) {
    lines.push('', `[${t('messages.analysis.linkedHeading')}]`)
    for (const row of linked) lines.push(`- ${row.label}: ${row.text}`)
  }
  return lines.join('\n')
}

export interface DiagnosticsInput {
  view: Pick<SessionMessagesView, 'entries' | 'total' | 'counts' | 'cap' | 'dropped' | 'persisted'>
  meta: SessionMessageMeta
  t: WebgisT
  locale?: string
  generatedAt?: number
  /** 是否在诊断信息中包含 SQL 预览（默认不包含）。 */
  includeSql?: boolean
  /** 已加载的匿名支持 ID（64 位小写 hex）；仅在已加载且合法时追加到诊断信息，不会触发额外读取或派生。 */
  supportId?: string | null
}

function currentLocale(explicit?: string): string {
  if (explicit) return explicit
  if (typeof document !== 'undefined' && document.documentElement.lang) return document.documentElement.lang
  return 'zh-CN'
}

/** 生成可复制 / 可编辑的诊断文本（与原型消息面板的诊断模板一致）。
 *  分析动作默认只输出结构化摘要，排除 sqlPreview / SQL 文本；显式 includeSql 时才包含。 */
export function buildDiagnosticsText(input: DiagnosticsInput): string {
  const { view, meta, t } = input
  const entries = view.entries
  const includeSql = input.includeSql === true
  const locale = currentLocale(input.locale)
  const lines: string[] = []
  lines.push(t('messages.diag.title'))
  lines.push(t('messages.diag.version', { value: meta.version }))
  lines.push(t('messages.diag.host', { value: meta.hostKind }))
  lines.push(t('messages.diag.system', { value: `${meta.platform} ${meta.arch} · Node ${meta.nodeVersion}` }))
  lines.push(t('messages.diag.locale', { value: locale }))
  if (typeof input.supportId === 'string' && /^[a-f0-9]{64}$/.test(input.supportId)) {
    lines.push(t('messages.diag.supportId', { value: input.supportId }))
  }
  if (meta.sessionId) lines.push(t('messages.diag.session', { value: meta.sessionId }))
  const projectValue = meta.mapName
    ? t('messages.diag.projectValue', { name: meta.mapName, layers: meta.layerCount, visible: meta.visibleLayerCount })
    : t('messages.diag.unsaved')
  lines.push(t('messages.diag.project', { value: projectValue }))
  if (meta.projectPath) lines.push(t('messages.diag.backend', { value: meta.projectPath }))
  const savedLog = view.persisted?.path ?? meta.sidecarPath
  if (savedLog) lines.push(t('messages.diag.savedLog', { value: savedLog }))
  lines.push(t('messages.diag.generated', { value: new Date(input.generatedAt ?? meta.generatedAt ?? Date.now()).toISOString() }))
  const redactions = entries.reduce((sum, e) => sum + (e.redactions ?? 0), 0)
  lines.push(redactions > 0 ? t('messages.diag.removed', { n: redactions }) : t('messages.diag.removedNone'))
  lines.push('')

  lines.push(t('messages.diag.incidents', { n: entries.length }))
  if (entries.length === 0) {
    lines.push(t('messages.diag.none'))
  } else {
    for (const e of entries) {
      const repeat = e.count > 1 ? ` (×${e.count})` : ''
      lines.push(`# ${formatMessageDateTime(e.ts)} [${e.category}] ${e.source} — ${e.title}${repeat}`)
    }
  }
  lines.push('')

  const analysisEntries = entries.filter((e): e is SessionMessageEntry & { analysis: AnalysisActionInfo } => Boolean(e.analysis))
  const recentAnalysis = analysisEntries.slice(0, 20)
  lines.push(t('messages.diag.analysis', { n: recentAnalysis.length }))
  if (recentAnalysis.length === 0) {
    lines.push(t('messages.diag.none'))
  } else {
    for (const e of recentAnalysis) {
      const a = e.analysis
      const dur = e.durationMs !== undefined ? ` · ${e.durationMs} ms` : ''
      lines.push(`# ${formatMessageDateTime(e.ts)} [${a.domain}] ${a.action} [${a.status}]${dur} — ${e.title}`)
      const metaParts: string[] = []
      if (a.origin) metaParts.push(`origin=${a.origin}`)
      metaParts.push(`surface=${a.surface}`)
      if (e.request) metaParts.push(e.request)
      if (e.code) metaParts.push(e.code)
      lines.push(metaParts.join(' · '))
      const rows = analysisSummaryRows(a, t, { includeSql, locale })
      for (const row of rows) lines.push(`- ${row.label}: ${row.text}`)
      const linked = analysisLinkedRows(a, t)
      if (linked.length > 0) lines.push(`linked: ${linked.map((r) => `${r.field}=${r.text}`).join(' · ')}`)
      lines.push('')
    }
  }

  const commands: SessionMessageCommand[] = meta.commands ?? []
  lines.push(t('messages.diag.commands', { shown: commands.length, total: meta.commandCount }))
  if (commands.length === 0) {
    lines.push(t('messages.diag.none'))
  } else {
    for (const cmd of commands) {
      lines.push(`# ${formatMessageDateTime(cmd.ts)}, ${cmd.durationMs} ms, ${cmd.ok ? 'ok' : 'error'}`)
      lines.push(cmd.tool)
    }
  }
  lines.push('')

  const failed = entries.filter((e) => (e.request || e.category === 'network') && e.category !== 'info')
  lines.push(t('messages.diag.failedRequests', { n: failed.length }))
  if (failed.length === 0) {
    lines.push(t('messages.diag.none'))
  } else {
    for (const e of failed) {
      const dur = e.durationMs !== undefined ? ` (${e.durationMs} ms)` : ''
      lines.push(`- ${formatMessageClock(e.ts)} ${e.request || e.source} — ${e.code || 'REQUEST_FAILED'}${dur}`)
    }
  }
  lines.push('')

  lines.push(t('messages.diag.messages', { n: entries.length }))
  if (entries.length === 0) {
    lines.push(t('messages.diag.none'))
  } else {
    for (const e of entries) {
      lines.push(`# ${formatMessageDateTime(e.ts)} [${e.category}] ${e.title}`)
      const metaParts = [e.source]
      if (e.code) metaParts.push(e.code)
      if (e.durationMs !== undefined) metaParts.push(`${e.durationMs} ms`)
      if (e.count > 1) metaParts.push(`×${e.count}`)
      lines.push(metaParts.join(' · '))
      if (e.analysis) {
        const rows = analysisSummaryRows(e.analysis, t, { includeSql, locale })
        for (const row of rows) lines.push(`- ${row.label}: ${row.text}`)
        const linked = analysisLinkedRows(e.analysis, t)
        if (linked.length > 0) lines.push(`linked: ${linked.map((r) => `${r.field}=${r.text}`).join(' · ')}`)
      } else if (e.detail) {
        lines.push(e.detail)
      }
      lines.push('')
    }
  }

  let text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
  if (text.length > SESSION_MESSAGE_DIAGNOSTICS_MAX) {
    const suffix = `\n${t('messages.diag.truncated', { max: SESSION_MESSAGE_DIAGNOSTICS_MAX })}\n`
    text = text.slice(0, Math.max(0, SESSION_MESSAGE_DIAGNOSTICS_MAX - suffix.length)).trimEnd() + suffix
  }
  return text
}

export interface IssueUrlInput {
  diagText: string
  entries: readonly SessionMessageEntry[]
  counts: SessionMessageCounts
  total: number
  version: string
  t: WebgisT
}

export interface IssueUrlResult {
  url: string
  title: string
  trimmed: boolean
}

export function normalizeIssueTitle(seed: string, t: WebgisT): string {
  const raw = seed.replace(/\s+/g, ' ').trim() || t('messages.report.defaultIssueTitle')
  return `[Bug] ${raw}`.slice(0, 100)
}

/** 构造 GitHub Issue 预填链接；超长时按 URL 长度上限二分裁剪并标记 trimmed。 */
export function buildIssueUrl(input: IssueUrlInput): IssueUrlResult {
  const { diagText, entries, counts, total, version, t } = input
  const problem = entries.find((e) => e.category !== 'info')
  const title = normalizeIssueTitle(problem ? problem.title : t('messages.report.defaultIssueTitle'), t)
  const context = [
    t('messages.report.issueIntro'),
    '',
    `### ${t('messages.report.issueContextHeading')}`,
    `- ${t('messages.report.issueVersion', { version })}`,
    `- ${t('messages.report.issueSummary', {
      total,
      error: counts.error,
      warning: counts.warning,
      network: counts.network,
      data_loss: counts.data_loss,
      info: counts.info,
    })}`,
    '',
    `### ${t('messages.report.issueDiagnosticsHeading')}`,
    '~~~text',
    diagText.trimEnd(),
    '~~~',
    '',
  ].join('\n')
  const make = (body: string): string => `${DUCKMAP_ISSUES_URL}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`
  const full = make(context)
  if (full.length <= DUCKMAP_ISSUE_URL_MAX) return { url: full, title, trimmed: false }
  const suffix = t('messages.report.issueTrimSuffix')
  let lo = 0
  let hi = context.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (make(context.slice(0, mid) + suffix).length <= DUCKMAP_ISSUE_URL_MAX) lo = mid
    else hi = mid - 1
  }
  return { url: make(context.slice(0, lo) + suffix), title, trimmed: true }
}
