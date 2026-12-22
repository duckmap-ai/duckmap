/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 消息与诊断日志的浏览器端 REST 客户端（轮询、清除、客户端异常上报）。
 * Browser-side REST client for the messages/diagnostics log.
 */
import { apiFetch } from '../api-client.js'
import {
  domainOfAnalysisAction,
  sanitizeAnalysisSummary,
  type AnalysisActionInfo,
  type AnalysisActionLinked,
  type AnalysisActionSummary,
  type ClientAnalysisActionKey,
  type ClientMessageReport,
  type MessageCategory,
  type SessionMessagesResponse,
  type SessionMessagesSummary,
  type SessionMessagesSummaryResponse,
  type SessionMessagesView,
} from '@duckmap/shared/messages'
import { sessionUrl } from '../sessionUrl.js'

export async function fetchSessionMessages(
  sessionId: string | undefined,
  signal?: AbortSignal,
): Promise<SessionMessagesResponse | null> {
  try {
    const res = await apiFetch(sessionUrl(sessionId, '/webgis/messages'), { cache: 'no-store', signal })
    if (!res.ok) return null
    const body = (await res.json()) as SessionMessagesResponse
    if (!body || body.ok !== true || !Array.isArray(body.entries)) return null
    return body
  } catch {
    return null
  }
}

export async function fetchSessionMessagesSummary(
  sessionId: string | undefined,
  signal?: AbortSignal,
): Promise<SessionMessagesSummary | null> {
  try {
    const res = await apiFetch(sessionUrl(sessionId, '/webgis/messages?summary=1'), { cache: 'no-store', signal })
    if (!res.ok) return null
    const body = (await res.json()) as SessionMessagesSummaryResponse
    if (!body || body.ok !== true || !body.summary) return null
    return body.summary
  } catch {
    return null
  }
}

export async function clearSessionMessages(sessionId: string | undefined): Promise<boolean> {
  try {
    const res = await apiFetch(sessionUrl(sessionId, '/webgis/messages/clear'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    return res.ok
  } catch {
    return false
  }
}

/** 确认一条或多条消息；返回确认后的最新视图（确认后不再计入状态栏待处理问题数）。 */
export async function acknowledgeSessionMessages(
  sessionId: string | undefined,
  seqs: readonly number[],
): Promise<SessionMessagesView | null> {
  if (seqs.length === 0) return null
  try {
    const res = await apiFetch(sessionUrl(sessionId, '/webgis/messages/ack'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seqs }),
    })
    if (!res.ok) return null
    const body = (await res.json()) as ({ ok?: boolean } & SessionMessagesView)
    if (!body || body.ok !== true || !Array.isArray(body.entries)) return null
    return body
  } catch {
    return null
  }
}

const recentReports = new Map<string, number>()

/** 浏览器端异常上报（同标题 5 秒内本地去重；服务端另有每分钟限流）。
 *  带 analysis 的客户端分析动作是逐次事件，不做本地去重。 */
export function reportClientMessage(sessionId: string | undefined, report: ClientMessageReport): void {
  const title = report.title.trim()
  if (!title && !report.analysis) return
  if (!report.analysis) {
    const dedupeKey = `${report.category ?? 'error'}|${report.source ?? 'ui'}|${title}`
    const now = Date.now()
    for (const [k, t] of recentReports) {
      if (now - t > 10_000) recentReports.delete(k)
    }
    const last = recentReports.get(dedupeKey)
    if (last !== undefined && now - last < 5000) return
    if (recentReports.size > 100) recentReports.clear()
    recentReports.set(dedupeKey, now)
  }
  const payload: ClientMessageReport = {
    ...report,
    ...(title ? { title } : {}),
  }
  try {
    void apiFetch(sessionUrl(sessionId, '/webgis/messages/client'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {})
  } catch {
    // ignore network failures
  }
}

function newClientActionId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `client-${crypto.randomUUID()}`
    }
  } catch {
    // fall through
  }
  return `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export interface ClientAnalysisActionReport {
  action: ClientAnalysisActionKey
  summary?: AnalysisActionSummary
  linked?: AnalysisActionLinked
  origin?: string
  status?: 'ok' | 'error'
  title?: string
  detail?: string
  category?: MessageCategory
  code?: string
  /** 可选耗时；用于回填 startedAt / finishedAt。 */
  durationMs?: number
  startedAt?: number
}

/** 上报客户端瞬时交付动作（CSV/GeoJSON/Notebook/Dashboard 导出），失败静默不影响下载。 */
export function reportClientAnalysisAction(sessionId: string | undefined, input: ClientAnalysisActionReport): void {
  const now = Date.now()
  const durationMs = typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0
    ? Math.round(input.durationMs)
    : 0
  const startedAt = typeof input.startedAt === 'number' && Number.isFinite(input.startedAt) && input.startedAt > 0
    ? Math.floor(input.startedAt)
    : Math.max(0, now - durationMs)
  const finishedAt = Math.max(startedAt, now)
  const info: AnalysisActionInfo = {
    actionId: newClientActionId(),
    domain: domainOfAnalysisAction(input.action),
    action: input.action,
    surface: 'client',
    status: input.status ?? 'ok',
    startedAt,
    finishedAt,
    ...(input.origin?.trim() ? { origin: input.origin.trim().slice(0, 60) } : {}),
    summary: sanitizeAnalysisSummary(input.summary ?? {}),
    ...(input.linked ? { linked: input.linked } : {}),
  }
  reportClientMessage(sessionId, {
    ...(input.category ? { category: input.category } : {}),
    title: input.title ?? '',
    ...(input.detail ? { detail: input.detail } : {}),
    ...(input.code ? { code: input.code } : {}),
    ...(durationMs > 0 ? { durationMs } : {}),
    analysis: info,
  })
}

/** 复制文本到剪贴板（优先 Async Clipboard API，退回 execCommand）。 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to legacy fallback
  }
  if (typeof document === 'undefined') return false
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.left = '-9999px'
    document.body.appendChild(ta)
    ta.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    ta.remove()
    return ok
  } catch {
    return false
  }
}
