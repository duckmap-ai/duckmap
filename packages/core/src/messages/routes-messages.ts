/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 消息与诊断日志 HTTP 路由：
 * - `GET  /webgis/messages`（完整视图 + 诊断元信息）与 `?summary=1`（徽标摘要）；
 * - `POST /webgis/messages/ack`（确认一条或多条消息，确认后不再计入状态栏待处理问题数）；
 * - `POST /webgis/messages/clear`（清除当前会话消息）；
 * - `POST /webgis/messages/client`（浏览器端异常与失败上报，带每分钟限流）。
 */
import {
  SESSION_MESSAGE_DIAGNOSTICS_COMMANDS,
  SESSION_MESSAGE_CLIENT_MAX_PER_MINUTE,
  isMessageCategory,
  type ClientMessageReport,
  type SessionMessageMeta,
  type SessionMessagesResponse,
  type SessionMessagesSummaryResponse,
} from '@duckmap/shared/messages'
import { json, readBody } from '../http-utils.js'
import { fail, requestLocale, say } from '../i18n.js'
import { localizedErrorTextOr } from '../runtime-error-i18n.js'
import type { RouteHandler } from '../route-shared.js'
import { DUCKMAP_CORE_VERSION } from '../version.js'
import { parseClientAnalysisReport } from './actions.js'
import { messagesSidecarPath } from './persist.js'

const MAX_CLIENT_REPORT_BODY = 16 * 1024

function maskSessionId(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined
  if (sessionId.length <= 8) return sessionId
  return `${sessionId.slice(0, 4)}…${sessionId.slice(-4)}`
}

export const handleMessagesGet: RouteHandler = (_req, res, url, _pathname, sessionId, state, api) => {
  const store = api.messages
  if (url.searchParams.get('summary') === '1') {
    const body: SessionMessagesSummaryResponse = { ok: true, summary: store.summary(sessionId) }
    return void json(res, body)
  }
  const view = store.view(sessionId)
  const meta: SessionMessageMeta = {
    version: DUCKMAP_CORE_VERSION,
    hostKind: api.runtime.hostKind,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    generatedAt: Date.now(),
    ...(maskSessionId(sessionId) ? { sessionId: maskSessionId(sessionId) } : {}),
    mapName: state.mapName ?? null,
    projectPath: state.projectPath ?? null,
    projectFormat: state.projectFormat ?? null,
    layerCount: state.layers.length,
    visibleLayerCount: state.layers.filter((l) => l.visible).length,
    basemapId: state.basemap?.id ?? null,
    commandCount: store.commandCount(sessionId),
    commands: store.commands(sessionId, SESSION_MESSAGE_DIAGNOSTICS_COMMANDS),
    sidecarPath: messagesSidecarPath(state.projectPath),
  }
  const body: SessionMessagesResponse = { ok: true, ...view, meta }
  json(res, body)
}

export const handleMessagesClear: RouteHandler = (_req, res, _url, _pathname, sessionId, _state, api) => {
  const view = api.messages.clear(sessionId)
  json(res, { ok: true, ...view })
}

export const handleMessagesAck: RouteHandler = (req, res, _url, _pathname, sessionId, _state, api) => {
  return void (async () => {
    let raw: string
    try {
      raw = await readBody(req, MAX_CLIENT_REPORT_BODY)
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '请求体无效', 'Invalid request body')
      return void fail(req, res, 400, 'BAD_REQUEST', msg, msg)
    }
    let data: { seq?: unknown; seqs?: unknown }
    try {
      const parsed = JSON.parse(raw || '{}') as unknown
      if (typeof parsed !== 'object' || parsed === null) return void fail(req, res, 400, 'BAD_REQUEST', '请求体无效', 'Invalid request body')
      data = parsed as { seq?: unknown; seqs?: unknown }
    } catch {
      return void fail(req, res, 400, 'BAD_REQUEST', '请求体不是有效 JSON', 'Request body is not valid JSON')
    }
    const seqs: number[] = []
    if (Array.isArray(data.seqs)) {
      for (const value of data.seqs) {
        if (typeof value === 'number' && Number.isFinite(value)) seqs.push(Math.floor(value))
      }
    }
    if (typeof data.seq === 'number' && Number.isFinite(data.seq)) seqs.push(Math.floor(data.seq))
    if (seqs.length === 0) return void fail(req, res, 400, 'BAD_REQUEST', '缺少消息序号 seq', 'Missing message seq')
    const view = api.messages.acknowledge(sessionId, seqs)
    json(res, { ok: true, ...view })
  })()
}

export const handleMessagesClient: RouteHandler = (req, res, _url, _pathname, sessionId, _state, api) => {
  return void (async () => {
    let raw: string
    try {
      raw = await readBody(req, MAX_CLIENT_REPORT_BODY)
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '请求体无效', 'Invalid request body')
      return void fail(req, res, 400, 'BAD_REQUEST', msg, msg)
    }
    let data: Partial<ClientMessageReport>
    try {
      const parsed = JSON.parse(raw || '{}') as unknown
      if (typeof parsed !== 'object' || parsed === null) return void fail(req, res, 400, 'BAD_REQUEST', '请求体无效', 'Invalid request body')
      data = parsed as Partial<ClientMessageReport>
    } catch {
      return void fail(req, res, 400, 'BAD_REQUEST', '请求体不是有效 JSON', 'Request body is not valid JSON')
    }
    const title = typeof data.title === 'string' ? data.title.trim() : ''
    const hasAnalysis = data.analysis !== undefined
    if (!title && !hasAnalysis) return void fail(req, res, 400, 'BAD_REQUEST', '缺少消息标题 title', 'Missing message title')
    let parsedAnalysis: ReturnType<typeof parseClientAnalysisReport> | null = null
    if (hasAnalysis) {
      const locale = requestLocale(req)
      parsedAnalysis = parseClientAnalysisReport(data.analysis, Date.now(), locale)
      if (!parsedAnalysis.info) {
        return void fail(req, res, 400, 'BAD_REQUEST', parsedAnalysis.error ?? 'analysis 载荷无效', parsedAnalysis.error ?? 'Invalid analysis payload')
      }
    }
    if (!api.messages.allowClientReport(sessionId)) {
      return void json(res, { ok: true, skipped: true, reason: 'rate_limited', limitPerMinute: SESSION_MESSAGE_CLIENT_MAX_PER_MINUTE })
    }
    if (parsedAnalysis?.info) {
      const entry = api.analysisActions.reportClient(sessionId, {
        info: parsedAnalysis.info,
        ...(title ? { title } : {}),
        ...(typeof data.detail === 'string' && data.detail ? { detail: data.detail } : {}),
        ...(isMessageCategory(data.category) ? { category: data.category } : {}),
        ...(typeof data.code === 'string' && data.code.trim() ? { code: data.code.trim() } : {}),
        locale: requestLocale(req),
      })
      if (!entry) return void fail(req, res, 400, 'ACTION_RECORD_FAILED', '分析动作记录失败', 'Failed to record analysis action')
      return void json(res, { ok: true, id: entry.id, seq: entry.seq })
    }
    const category = isMessageCategory(data.category) ? data.category : 'error'
    const entry = api.messages.record(sessionId, {
      category,
      title,
      detail: typeof data.detail === 'string' ? data.detail : '',
      source: typeof data.source === 'string' && data.source.trim() ? data.source.trim() : 'ui',
      sourceKind: 'client',
      ...(typeof data.code === 'string' && data.code.trim() ? { code: data.code.trim() } : {}),
      ...(typeof data.durationMs === 'number' && Number.isFinite(data.durationMs) ? { durationMs: data.durationMs } : {}),
      ...(typeof data.request === 'string' && data.request.trim() ? { request: data.request.trim() } : {}),
      locale: requestLocale(req),
    })
    json(res, { ok: true, id: entry.id, seq: entry.seq })
  })()
}
