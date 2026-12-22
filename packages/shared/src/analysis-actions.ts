/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 分析动作（SQL Console / 空间大数据）共享契约：
 * 动作目录、生命周期状态、摘要结构清洗与持久化归一化（零 Node / 零 DOM / 零 React）。
 * Shared contracts for SQL Console & spatial big-data analysis actions pushed to the message center.
 */

export const ANALYSIS_DOMAINS = ['sql-studio', 'spatial-bigdata'] as const
export type AnalysisDomain = (typeof ANALYSIS_DOMAINS)[number]

export const ANALYSIS_ACTION_KEYS = [
  // SQL Console 服务端查询/分析动作
  'sql.query',
  'sql.cancel',
  'sql.profile',
  'sql.mount_result',
  'sql.sync_layer',
  'sql.mount_add',
  'sql.mount_refresh',
  'sql.service_probe',
  'sql.service_add',
  'sql.service_load',
  'sql.wms_query',
  'sql.items_geometry',
  // 空间大数据分析动作
  'bigdata.parquet_inspect',
  'bigdata.parquet_attach',
  'bigdata.h3_aggregate',
  'bigdata.export_parquet',
  // SQL Console 客户端交付动作
  'sql.export_csv',
  'sql.export_geojson',
  'doc.export_notebook',
  'doc.export_dashboard',
] as const
export type AnalysisActionKey = (typeof ANALYSIS_ACTION_KEYS)[number]

/** 客户端（浏览器）可直接上报的动作白名单。 */
export const CLIENT_ANALYSIS_ACTION_KEYS = [
  'sql.export_csv',
  'sql.export_geojson',
  'doc.export_notebook',
  'doc.export_dashboard',
] as const
export type ClientAnalysisActionKey = (typeof CLIENT_ANALYSIS_ACTION_KEYS)[number]

export const ANALYSIS_ACTION_STATUSES = ['running', 'ok', 'error', 'cancelled', 'timeout', 'interrupted'] as const
export type AnalysisActionStatus = (typeof ANALYSIS_ACTION_STATUSES)[number]

export const ANALYSIS_ACTION_SURFACES = ['ui', 'agent', 'http', 'client'] as const
export type AnalysisActionSurface = (typeof ANALYSIS_ACTION_SURFACES)[number]

export type AnalysisSummaryValue = string | number | boolean | null | string[] | number[]
export type AnalysisActionSummary = Record<string, AnalysisSummaryValue>

export const ANALYSIS_SUMMARY_MAX_KEYS = 24
export const ANALYSIS_SUMMARY_STRING_MAX = 300
export const ANALYSIS_SUMMARY_ARRAY_MAX = 10
export const ANALYSIS_LINKED_STRING_MAX = 240
export const ANALYSIS_ORIGIN_MAX = 60
export const ANALYSIS_ACTION_ID_MAX = 64

export interface AnalysisActionLinked {
  queryId?: string
  clientQueryId?: string
  layerId?: string
  sqlName?: string
  path?: string
}

export interface AnalysisActionInfo {
  /** 生命周期唯一 id；生命周期更新按此 id 原位更新同一条消息。 */
  actionId: string
  domain: AnalysisDomain
  action: AnalysisActionKey
  surface: AnalysisActionSurface
  status: AnalysisActionStatus
  startedAt: number
  finishedAt?: number
  origin?: string
  summary: AnalysisActionSummary
  linked?: AnalysisActionLinked
}

export interface SessionMessageAnalysisCounts {
  total: number
  running: number
  sqlStudio: number
  spatialBigData: number
}

const ACTION_KEY_SET: ReadonlySet<string> = new Set(ANALYSIS_ACTION_KEYS)
const DOMAIN_SET: ReadonlySet<string> = new Set(ANALYSIS_DOMAINS)
const STATUS_SET: ReadonlySet<string> = new Set(ANALYSIS_ACTION_STATUSES)
const SURFACE_SET: ReadonlySet<string> = new Set(ANALYSIS_ACTION_SURFACES)
const CLIENT_ACTION_SET: ReadonlySet<string> = new Set(CLIENT_ANALYSIS_ACTION_KEYS)

export function isAnalysisActionKey(value: unknown): value is AnalysisActionKey {
  return typeof value === 'string' && ACTION_KEY_SET.has(value)
}

export function isClientAnalysisActionKey(value: unknown): value is ClientAnalysisActionKey {
  return typeof value === 'string' && CLIENT_ACTION_SET.has(value)
}

export function isAnalysisDomain(value: unknown): value is AnalysisDomain {
  return typeof value === 'string' && DOMAIN_SET.has(value)
}

export function isAnalysisActionStatus(value: unknown): value is AnalysisActionStatus {
  return typeof value === 'string' && STATUS_SET.has(value)
}

export function isAnalysisActionSurface(value: unknown): value is AnalysisActionSurface {
  return typeof value === 'string' && SURFACE_SET.has(value)
}

export function domainOfAnalysisAction(action: AnalysisActionKey): AnalysisDomain {
  return action.startsWith('bigdata.') ? 'spatial-bigdata' : 'sql-studio'
}

export function emptyMessageAnalysisCounts(): SessionMessageAnalysisCounts {
  return { total: 0, running: 0, sqlStudio: 0, spatialBigData: 0 }
}

function cleanInlineText(raw: string, max: number): string {
  // 摘要值统一压成单行，去掉控制字符并截断。 / Single-line, control-char-free, truncated.
  const text = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return max > 1 ? `${text.slice(0, max - 1)}…` : text.slice(0, max)
}

/** 摘要结构清洗：仅保留原始值与短数组，键名/长度/键数有上限。 */
export function sanitizeAnalysisSummary(raw: unknown): AnalysisActionSummary {
  const out: AnalysisActionSummary = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  let count = 0
  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= ANALYSIS_SUMMARY_MAX_KEYS) break
    const key = String(rawKey).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40)
    if (!key) continue
    let value: AnalysisSummaryValue | undefined
    if (rawValue === null) {
      value = null
    } else if (typeof rawValue === 'string') {
      value = cleanInlineText(rawValue, ANALYSIS_SUMMARY_STRING_MAX)
    } else if (typeof rawValue === 'number') {
      if (Number.isFinite(rawValue)) value = rawValue
    } else if (typeof rawValue === 'boolean') {
      value = rawValue
    } else if (Array.isArray(rawValue)) {
      const items = rawValue.slice(0, ANALYSIS_SUMMARY_ARRAY_MAX)
      if (items.every((x) => typeof x === 'number' && Number.isFinite(x))) {
        value = items as number[]
      } else {
        const strings = items
          .filter((x) => typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x)))
          .map((x) => cleanInlineText(String(x), 120))
        if (strings.length > 0) value = strings
      }
    }
    if (value === undefined) continue
    out[key] = value
    count += 1
  }
  return out
}

function normalizeLinked(raw: unknown): AnalysisActionLinked | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const linked: AnalysisActionLinked = {}
  for (const field of ['queryId', 'clientQueryId', 'layerId', 'sqlName', 'path'] as const) {
    const v = o[field]
    if (typeof v === 'string' && v.trim()) linked[field] = cleanInlineText(v, ANALYSIS_LINKED_STRING_MAX)
  }
  return Object.keys(linked).length > 0 ? linked : undefined
}

/** 校验并归一化结构化动作信息（用于客户端上报与 sidecar 回读）；非法返回 null。 */
export function normalizeAnalysisActionInfo(raw: unknown): AnalysisActionInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (!isAnalysisActionKey(o.action)) return null
  if (!isAnalysisActionStatus(o.status)) return null
  if (!isAnalysisActionSurface(o.surface)) return null
  if (typeof o.actionId !== 'string') return null
  const actionId = o.actionId.trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, ANALYSIS_ACTION_ID_MAX)
  if (!actionId) return null
  const startedAt = typeof o.startedAt === 'number' && Number.isFinite(o.startedAt) && o.startedAt > 0
    ? Math.floor(o.startedAt)
    : 0
  const finishedAt = typeof o.finishedAt === 'number' && Number.isFinite(o.finishedAt) && o.finishedAt > 0
    ? Math.floor(o.finishedAt)
    : undefined
  const origin = typeof o.origin === 'string' && o.origin.trim()
    ? cleanInlineText(o.origin, ANALYSIS_ORIGIN_MAX)
    : undefined
  const linked = normalizeLinked(o.linked)
  const info: AnalysisActionInfo = {
    actionId,
    domain: domainOfAnalysisAction(o.action),
    action: o.action,
    surface: o.surface,
    status: o.status,
    startedAt,
    summary: sanitizeAnalysisSummary(o.summary),
  }
  if (finishedAt !== undefined) info.finishedAt = finishedAt
  if (origin) info.origin = origin
  if (linked) info.linked = linked
  return info
}

/** 深拷贝结构化动作信息（摘要/关联为扁平结构，逐层复制）。 */
export function cloneAnalysisActionInfo(info: AnalysisActionInfo): AnalysisActionInfo {
  const summary: AnalysisActionSummary = {}
  for (const [k, v] of Object.entries(info.summary)) {
    summary[k] = Array.isArray(v) ? (v.slice() as AnalysisSummaryValue) : v
  }
  return {
    ...info,
    summary,
    ...(info.linked ? { linked: { ...info.linked } } : {}),
  }
}
