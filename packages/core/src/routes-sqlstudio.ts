/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * SQL Console HTTP 路由：/webgis/sql-studio/*（信任围栏由 index.ts 统一处理）。
 * SQL Console HTTP routes under /webgis/sql-studio/* (trust fence handled centrally in index.ts).
 */
import { json, jsonErrorWithDetails, readBody } from './http-utils.js'
import { fail, requestLocale } from './i18n.js'
import { route, type RouteDef, type RouteHandler } from './route-shared.js'
import { StudioError, toStudioError } from './sql-studio/errors.js'
import {
  localizeStudioError,
  localizeStudioPayload,
  localizeStudioText,
} from './sql-studio/error-i18n.js'
import { markResponseLogged, type AnalysisActionHandle, type AnalysisActionKey, type AnalysisActionLinked, type AnalysisActionSummary } from './messages/index.js'
import { sanitizeSingleLine } from './messages/sanitize.js'
import { basename } from 'node:path'
import {
  STUDIO_MAX_FILE_WRITE_BODY_BYTES,
  STUDIO_MAX_MOUNT_BODY_BYTES,
  STUDIO_MAX_QUERY_BODY_BYTES,
  STUDIO_MAX_SERVICE_BODY_BYTES,
  STUDIO_MAX_SMALL_BODY_BYTES,
  STUDIO_MAX_WMS_BODY_BYTES,
} from './sql-studio/limits.js'
import {
  deleteWorkspaceDoc,
  listWorkspaceDocs,
  readWorkspaceDoc,
  renameWorkspaceDoc,
  statWorkspaceDocs,
  writeWorkspaceDoc,
} from './sql-studio/workspace-files.js'
import { removeHtmlPanesBySourcePath, updateHtmlPanePathsInState } from './html-panes.js'
import type { StudioViewport, StudioWmsQueryBody } from './sql-studio/types.js'

type Body = Record<string, unknown>

async function readJsonObject(
  req: Parameters<RouteHandler>[0],
  res: Parameters<RouteHandler>[1],
  maxBytes: number,
): Promise<Body | null> {
  const ct = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : ''
  if (ct && !ct.includes('application/json')) {
    fail(req, res, 400, 'BAD_REQUEST', 'Content-Type 必须为 application/json', 'Content-Type must be application/json')
    return null
  }
  let raw: string
  try {
    raw = await readBody(req, maxBytes)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('过大') || /too large/i.test(msg)) {
      fail(req, res, 413, 'BODY_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`, `Request body exceeds the ${maxBytes}-byte limit`)
    } else {
      fail(req, res, 400, 'BAD_REQUEST', '读取请求体失败', 'Failed to read request body')
    }
    return null
  }
  if (!raw.trim()) {
    fail(req, res, 400, 'BAD_REQUEST', '请求体不能为空', 'Request body cannot be empty')
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    fail(req, res, 400, 'BAD_REQUEST', '请求体不是合法 JSON', 'Request body is not valid JSON')
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(req, res, 400, 'BAD_REQUEST', '请求体必须是 JSON 对象', 'Request body must be a JSON object')
    return null
  }
  return parsed as Body
}

function sendError(req: Parameters<RouteHandler>[0], res: Parameters<RouteHandler>[1], err: unknown): void {
  const e = localizeStudioError(err, requestLocale(req))
  const status = e.status >= 400 && e.status <= 599 ? e.status : 400
  jsonErrorWithDetails(res, status, e.message, e.code, e.details)
}

/* ------------------------------------------------------------------ */
/* 分析动作埋点辅助 / Analysis-action instrumentation helpers          */
/* ------------------------------------------------------------------ */

const STUDIO_VIEWS: ReadonlySet<string> = new Set(['editor', 'notebook', 'dashboard', 'catalog', 'api'])
const STUDIO_CELL_ID_RE = /[^A-Za-z0-9_.:-]/g

interface StudioRequestContext {
  view: string
  origin: string
  explicit: boolean
  docPath?: string
  cellId?: string
  cardId?: string
}

function readStudioContext(body: Body): StudioRequestContext {
  const raw = body.context
  let view: string | undefined
  let docPath: string | undefined
  let cellId: string | undefined
  let cardId: string | undefined
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const c = raw as Record<string, unknown>
    if (typeof c.view === 'string' && STUDIO_VIEWS.has(c.view)) view = c.view
    if (typeof c.docPath === 'string' && c.docPath.trim()) {
      docPath = c.docPath.trim().replace(/\\/g, '/').slice(0, 240)
    }
    if (typeof c.cellId === 'string' && c.cellId.trim()) {
      cellId = c.cellId.trim().replace(STUDIO_CELL_ID_RE, '').slice(0, 32) || undefined
    }
    if (typeof c.cardId === 'string' && c.cardId.trim()) {
      cardId = c.cardId.trim().replace(STUDIO_CELL_ID_RE, '').slice(0, 32) || undefined
    }
  }
  if (!view && typeof body.origin === 'string' && STUDIO_VIEWS.has(body.origin)) view = body.origin
  if (!view) return { view: 'api', origin: 'api', explicit: false }
  const fileName = docPath ? basename(docPath) : undefined
  const suffix = cellId ? `#${cellId}` : cardId ? `#${cardId}` : ''
  const origin = `${view}${fileName ? `:${fileName}` : ''}${suffix}`.slice(0, 60)
  return {
    view,
    origin,
    explicit: true,
    ...(docPath ? { docPath } : {}),
    ...(cellId ? { cellId } : {}),
    ...(cardId ? { cardId } : {}),
  }
}

function sqlPreviewOf(rawSql: unknown): string | undefined {
  if (typeof rawSql !== 'string' || !rawSql.trim()) return undefined
  const preview = sanitizeSingleLine(rawSql, 240).text
  return preview || undefined
}

function beginStudioAction(
  api: Parameters<RouteHandler>[6],
  sessionId: string | undefined,
  locale: ReturnType<typeof requestLocale>,
  action: AnalysisActionKey,
  routePath: string,
  context: StudioRequestContext,
  extra: { summary?: AnalysisActionSummary; linked?: AnalysisActionLinked } = {},
): AnalysisActionHandle {
  return api.analysisActions.begin(sessionKey(sessionId), {
    action,
    surface: context.explicit ? 'ui' : 'http',
    sourceKind: 'route',
    origin: context.origin,
    request: `POST /webgis/sql-studio/${routePath}`,
    source: action,
    locale,
    ...(extra.summary ? { summary: extra.summary } : {}),
    ...(extra.linked ? { linked: extra.linked } : {}),
  })
}

function failStudioAction(req: Parameters<RouteHandler>[0], res: Parameters<RouteHandler>[1], handle: AnalysisActionHandle, err: unknown): void {
  handle.fail(localizeStudioError(err, requestLocale(req)))
  if (handle.logged) markResponseLogged(res)
  sendError(req, res, err)
}

function columnCountOf(columns: unknown): number | undefined {
  return Array.isArray(columns) ? columns.length : undefined
}

function stringsOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
  return out.length > 0 ? out : undefined
}

function baseNameOf(rawPath: unknown): string | undefined {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return undefined
  const base = basename(rawPath.trim().replace(/\\/g, '/'))
  return base || undefined
}

const CLIENT_QUERY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

async function requireWorkDir(api: Parameters<RouteHandler>[6], sessionId: string | undefined, cwdHint?: string): Promise<string> {
  const dir = await api.sqlStudio.sessionWorkDir(sessionKey(sessionId), cwdHint)
  if (!dir) throw new StudioError('WORKSPACE_NOT_FOUND', '当前会话没有可用的工作区目录', 400)
  return dir
}

function sessionKey(sessionId: string | undefined): string {
  return sessionId && sessionId.trim() ? sessionId : 'anon'
}

function optStr(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

export const handleSqlStudioCatalog: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  try {
    const catalog = await api.sqlStudio.catalog(sessionKey(sessionId))
    json(res, localizeStudioPayload(catalog, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioStatus: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  try {
    const status = await api.sqlStudio.status(sessionKey(sessionId))
    json(res, status)
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioQuery: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_QUERY_BODY_BYTES)
  if (!body) return
  let clientQueryId: string | undefined
  if (body.clientQueryId !== undefined) {
    if (typeof body.clientQueryId !== 'string' || !CLIENT_QUERY_ID_RE.test(body.clientQueryId)) {
      fail(req, res, 400, 'BAD_REQUEST', 'clientQueryId 格式非法（需匹配 ^[A-Za-z0-9_-]{1,64}$）', 'Invalid clientQueryId format (must match ^[A-Za-z0-9_-]{1,64}$)')
      return
    }
    clientQueryId = body.clientQueryId
  }
  const context = readStudioContext(body)
  const sqlPreview = sqlPreviewOf(body.sql)
  const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.query', 'query', context, {
    summary: {
      origin: context.origin,
      ...(clientQueryId ? { clientQueryId } : {}),
      ...(sqlPreview ? { sqlPreview } : {}),
    },
    ...(clientQueryId ? { linked: { clientQueryId } } : {}),
  })
  try {
    const viewport = body.viewport && typeof body.viewport === 'object' && !Array.isArray(body.viewport)
      ? (body.viewport as StudioViewport)
      : undefined
    const out = await api.sqlStudio.query(sessionKey(sessionId), {
      sql: typeof body.sql === 'string' ? body.sql : '',
      ...(body.maxRows !== undefined ? { maxRows: Number(body.maxRows) } : {}),
      ...(viewport ? { viewport } : {}),
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
      ...(clientQueryId ? { clientQueryId } : {}),
    })
    const localizedOut = localizeStudioPayload(out, requestLocale(req))
    handle.succeed({
      summary: {
        statementKind: out.statementKind,
        queryId: out.queryId,
        ...(out.clientQueryId ? { clientQueryId: out.clientQueryId } : {}),
        rowCount: out.rowCount,
        columnCount: out.columns.length,
        truncated: out.truncated,
        ...(out.truncatedReason ? { truncatedReason: out.truncatedReason } : {}),
        elapsedMs: out.elapsedMs,
        ...(out.referencedRelations ? { referencedRelations: out.referencedRelations.slice(0, 10) } : {}),
        ...(localizedOut.warnings && localizedOut.warnings.length > 0 ? { warnings: localizedOut.warnings } : {}),
        origin: context.origin,
        ...(sqlPreview ? { sqlPreview } : {}),
      },
      linked: {
        queryId: out.queryId,
        ...(out.clientQueryId ? { clientQueryId: out.clientQueryId } : {}),
      },
    })
    json(res, localizedOut)
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}

export const handleSqlStudioCancel: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const targetQueryId = typeof body.queryId === 'string' && body.queryId ? body.queryId : undefined
  const targetClientQueryId = typeof body.clientQueryId === 'string' && body.clientQueryId ? body.clientQueryId : undefined
  const queryId = targetQueryId ?? targetClientQueryId ?? ''
  const targetSummary: AnalysisActionSummary = {
    ...(targetQueryId ? { targetQueryId } : {}),
    ...(targetClientQueryId ? { clientQueryId: targetClientQueryId } : {}),
  }
  try {
    const out = await api.sqlStudio.cancel(sessionKey(sessionId), queryId)
    const finished = api.analysisActions.cancelLatestRunning(
      sessionKey(sessionId),
      {
        action: 'sql.query',
        ...(targetQueryId ? { queryId: targetQueryId } : {}),
        ...(targetClientQueryId ? { clientQueryId: targetClientQueryId } : {}),
      },
      {
        summary: { ...targetSummary, cancelled: true },
        locale: requestLocale(req),
        ...((targetQueryId || targetClientQueryId)
          ? {
              linked: {
                ...(targetQueryId ? { queryId: targetQueryId } : {}),
                ...(targetClientQueryId ? { clientQueryId: targetClientQueryId } : {}),
              },
            }
          : {}),
      },
    )
    if (!finished) {
      // 运行中动作条目不在本会话存储（例如已淘汰）时记录独立的取消动作，避免丢失痕迹
      const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.cancel', 'cancel', context, { summary: targetSummary })
      handle.succeed({ summary: { ...targetSummary, cancelled: true } })
    }
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    const studioErr = toStudioError(err)
    const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.cancel', 'cancel', context, { summary: targetSummary })
    if (studioErr.code === 'QUERY_NOT_FOUND') {
      handle.succeed({
        summary: { ...targetSummary, cancelled: false },
        category: 'warning',
        code: 'ACTION_CANCEL_MISS',
      })
    } else {
      handle.fail(localizeStudioError(err, requestLocale(req)))
    }
    if (handle.logged) markResponseLogged(res)
    sendError(req, res, err)
  }
}

export const handleSqlStudioProfile: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_QUERY_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const targetRaw = body.target && typeof body.target === 'object' && !Array.isArray(body.target)
    ? (body.target as Record<string, unknown>)
    : null
  const targetKind = targetRaw?.kind === 'relation' || targetRaw?.kind === 'sql' ? targetRaw.kind : undefined
  const targetName = targetKind === 'relation' && typeof targetRaw?.sqlName === 'string' && targetRaw.sqlName.trim()
    ? targetRaw.sqlName.trim().slice(0, 120)
    : undefined
  const targetSqlPreview = targetKind === 'sql' ? sqlPreviewOf(targetRaw?.sql) : undefined
  const preSummary: AnalysisActionSummary = {
    ...(targetKind ? { targetKind } : {}),
    ...(targetName ? { targetName } : {}),
    ...(targetSqlPreview ? { sqlPreview: targetSqlPreview } : {}),
  }
  const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.profile', 'profile', context, {
    summary: preSummary,
    ...(targetName ? { linked: { sqlName: targetName } } : {}),
  })
  try {
    const out = await api.sqlStudio.profile(sessionKey(sessionId), {
      target: body.target,
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    })
    handle.succeed({
      summary: {
        ...preSummary,
        columnCount: out.columns.length,
        elapsedMs: out.elapsedMs,
      },
      ...(targetName ? { linked: { sqlName: targetName } } : {}),
    })
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}

export const handleSqlStudioMountResult: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_QUERY_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const sqlPreview = sqlPreviewOf(body.sql)
  const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.mount_result', 'mount-result', context, {
    summary: { ...(sqlPreview ? { sqlPreview } : {}) },
  })
  try {
    const out = await api.sqlStudio.mountResult(sessionKey(sessionId), {
      sql: typeof body.sql === 'string' ? body.sql : '',
      ...(optStr(body.name) ? { name: optStr(body.name) } : {}),
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    })
    api.bumpActivateGis(sessionId)
    handle.succeed({
      summary: {
        layerId: out.layerId,
        layerName: out.name,
        featureCount: out.featureCount,
        geometrySource: out.geometrySource,
        truncated: out.truncated === true,
        ...(out.bbox ? { bbox: out.bbox } : {}),
        ...(sqlPreview ? { sqlPreview } : {}),
      },
      linked: { layerId: out.layerId },
    })
    json(res, localizeStudioPayload({ ok: true, ...out }, requestLocale(req)))
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}

export const handleSqlStudioLayersSync: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const layerIdIn = typeof body.layerId === 'string' ? body.layerId : ''
  const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.sync_layer', 'layers/sync', context, {
    summary: { ...(layerIdIn ? { layerId: layerIdIn } : {}) },
  })
  try {
    const out = localizeStudioPayload(await api.sqlStudio.syncLayer(sessionKey(sessionId), layerIdIn), requestLocale(req))
    const summary: AnalysisActionSummary = {
      layerId: out.layerId,
      sqlName: out.sqlName,
      status: out.status,
      ...(out.rowCount !== undefined ? { rowCount: out.rowCount } : {}),
      ...(columnCountOf(out.columns) !== undefined ? { columnCount: columnCountOf(out.columns)! } : {}),
    }
    if (out.error || out.status === 'error') {
      handle.fail(
        { code: 'LAYER_SYNC_FAILED', message: out.error || localizeStudioText('图层同步失败', requestLocale(req)), status: 400 },
        { summary },
      )
    } else {
      handle.succeed({ summary, linked: { layerId: out.layerId, sqlName: out.sqlName } })
    }
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}

export const handleSqlStudioFsList: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_MOUNT_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.fsList(sessionKey(sessionId), {
      ...(typeof body.dir === 'string' ? { dir: body.dir } : {}),
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    })
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioMountsAdd: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_MOUNT_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const fileNameIn = baseNameOf(body.path)
  const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.mount_add', 'mounts/add', context, {
    summary: { ...(fileNameIn ? { fileName: fileNameIn } : {}) },
  })
  try {
    const out = localizeStudioPayload(await api.sqlStudio.mountsAdd(sessionKey(sessionId), {
      path: typeof body.path === 'string' ? body.path : '',
      ...(typeof body.sheet === 'string' ? { sheet: body.sheet } : {}),
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    }), requestLocale(req))
    const mount = out.mounts[0]
    const warnings = [...(stringsOf(out.warnings) ?? []), ...(stringsOf(mount?.warnings) ?? [])]
    handle.succeed({
      summary: {
        ...(baseNameOf(mount?.filePath) ?? fileNameIn ? { fileName: baseNameOf(mount?.filePath) ?? fileNameIn } : {}),
        ...(mount?.fileKind ? { fileKind: mount.fileKind } : {}),
        ...(mount ? { mountId: mount.id } : {}),
        ...(mount?.sqlName ? { sqlName: mount.sqlName } : {}),
        ...(mount?.rowCount !== undefined ? { rowCount: mount.rowCount } : {}),
        ...(columnCountOf(mount?.columns) !== undefined ? { columnCount: columnCountOf(mount?.columns)! } : {}),
        ...(mount ? { spatial: mount.spatial } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      ...(mount?.sqlName ? { linked: { sqlName: mount.sqlName } } : {}),
    })
    json(res, { ok: true, mount: out.mounts[0], mounts: out.mounts, ...(out.warnings ? { warnings: out.warnings } : {}) })
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}

export const handleSqlStudioMountsRemove: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.mountsRemove(sessionKey(sessionId), typeof body.mountId === 'string' ? body.mountId : '')
    json(res, localizeStudioPayload({ ...out, ok: true }, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioMountsRefresh: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const mountId = typeof body.mountId === 'string' ? body.mountId : ''
  const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.mount_refresh', 'mounts/refresh', context, {
    summary: { ...(mountId ? { mountId } : {}) },
  })
  try {
    const out = localizeStudioPayload(await api.sqlStudio.mountsRefresh(
      sessionKey(sessionId),
      mountId,
      optStr(body.cwdHint),
    ), requestLocale(req))
    const item = out.mount
    const warnings = stringsOf(item.warnings)
    handle.succeed({
      summary: {
        mountId: item.id,
        sqlName: item.sqlName,
        ...(item.rowCount !== undefined ? { rowCountAfter: item.rowCount } : {}),
        ...(columnCountOf(item.columns) !== undefined ? { columnCount: columnCountOf(item.columns)! } : {}),
        ...(warnings ? { warnings } : {}),
      },
      linked: { sqlName: item.sqlName },
    })
    json(res, localizeStudioPayload({ ok: true, ...out }, requestLocale(req)))
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}


export const handleSqlStudioDatabasesAttach: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_MOUNT_BODY_BYTES)
  if (!body) return
  try {
    const path = optStr(body.path)
    const url = optStr(body.url)
    const alias = optStr(body.alias)
    const cwdHint = optStr(body.cwdHint)
    const out = await api.sqlStudio.attachDatabase(sessionKey(sessionId), {
      ...(path ? { path } : {}),
      ...(url ? { url } : {}),
      ...(alias ? { alias } : {}),
      ...(cwdHint ? { cwdHint } : {}),
    })
    json(res, localizeStudioPayload({ ok: true, ...out }, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioDatabasesDetach: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.detachDatabase(
      sessionKey(sessionId),
      typeof body.alias === 'string' ? body.alias : '',
      optStr(body.cwdHint),
    )
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioDatabasesRefresh: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.refreshDatabase(
      sessionKey(sessionId),
      typeof body.alias === 'string' ? body.alias : '',
      optStr(body.cwdHint),
    )
    json(res, localizeStudioPayload({ ok: true, ...out }, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioDatabasesSave: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_MOUNT_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.saveDatabase(sessionKey(sessionId), {
      path: typeof body.path === 'string' ? body.path : '',
      ...(body.overwrite === true ? { overwrite: true } : {}),
      ...(optStr(body.cwdHint) ? { cwdHint: optStr(body.cwdHint) } : {}),
    })
    json(res, localizeStudioPayload({ ok: true, ...out }, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioServicesProbe: RouteHandler = async (req, res, _u, _p, _sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SERVICE_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const urlIn = typeof body.url === 'string' ? body.url.trim().slice(0, 300) : undefined
  const handle = beginStudioAction(api, _sessionId, requestLocale(req), 'sql.service_probe', 'services/probe', context, {
    summary: {
      ...(urlIn ? { url: urlIn } : {}),
      ...(typeof body.kind === 'string' && body.kind ? { kind: body.kind } : {}),
    },
  })
  try {
    const out = localizeStudioPayload(await api.sqlStudio.servicesProbe({
      url: typeof body.url === 'string' ? body.url : '',
      ...(typeof body.kind === 'string' && body.kind ? { kind: body.kind } : {}),
      ...(typeof body.version === 'string' && body.version ? { version: body.version } : {}),
    }), requestLocale(req))
    const layers = out.layers.slice(0, 5).map((l) => l.title || l.id).filter((x) => typeof x === 'string' && x.trim())
    const warnings = stringsOf(out.warnings)
    handle.succeed({
      summary: {
        ...(urlIn ? { url: urlIn } : {}),
        kind: out.kind,
        ...(out.version ? { version: out.version } : {}),
        layerCount: out.layers.length,
        ...(layers.length > 0 ? { layers } : {}),
        ...(warnings ? { warnings } : {}),
      },
    })
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}

export const handleSqlStudioServicesAdd: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SERVICE_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.service_add', 'services/add', context, {
    summary: {
      ...(typeof body.kind === 'string' && body.kind ? { kind: body.kind } : {}),
      ...(optStr(body.name) ? { name: optStr(body.name) } : {}),
    },
  })
  try {
    const out = localizeStudioPayload(await api.sqlStudio.servicesAdd(sessionKey(sessionId), {
      url: typeof body.url === 'string' ? body.url : '',
      kind: typeof body.kind === 'string' ? body.kind : '',
      layerId: typeof body.layerId === 'string' ? body.layerId : '',
      ...(optStr(body.name) ? { name: optStr(body.name) } : {}),
      ...(body.rowCap !== undefined ? { rowCap: Number(body.rowCap) } : {}),
      ...(optStr(body.version) ? { version: optStr(body.version) } : {}),
    }), requestLocale(req))
    const svc = out.service
    const warnings = svc.lastError ? [svc.lastError] : undefined
    handle.succeed({
      summary: {
        serviceId: svc.id,
        name: svc.name,
        kind: svc.kind,
        sqlName: svc.sqlName,
        layerId: svc.layerId,
        rowCap: svc.rowCap,
        ...(svc.cache?.rowCount !== undefined ? { cachedRowCount: svc.cache.rowCount } : {}),
        ...(warnings ? { warnings } : {}),
      },
      linked: { layerId: svc.layerId, sqlName: svc.sqlName },
    })
    json(res, localizeStudioPayload({ ok: true, ...out }, requestLocale(req)))
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}

export const handleSqlStudioServicesRemove: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const out = await api.sqlStudio.servicesRemove(sessionKey(sessionId), typeof body.serviceId === 'string' ? body.serviceId : '')
    json(res, localizeStudioPayload({ ...out, ok: true }, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioServicesLoad: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SERVICE_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const serviceIdIn = typeof body.serviceId === 'string' ? body.serviceId : undefined
  const zoomIn = body.zoom !== undefined && Number.isFinite(Number(body.zoom)) ? Number(body.zoom) : undefined
  const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.service_load', 'services/load', context, {
    summary: {
      ...(serviceIdIn ? { serviceId: serviceIdIn } : {}),
      ...(zoomIn !== undefined ? { zoom: zoomIn } : {}),
    },
  })
  try {
    const out = localizeStudioPayload(await api.sqlStudio.servicesLoad(sessionKey(sessionId), {
      serviceId: typeof body.serviceId === 'string' ? body.serviceId : '',
      bbox: body.bbox,
      ...(body.zoom !== undefined ? { zoom: Number(body.zoom) } : {}),
    }), requestLocale(req))
    const svc = out.service
    const warnings = svc.lastError ? [svc.lastError] : undefined
    handle.succeed({
      summary: {
        serviceId: svc.id,
        name: svc.name,
        ...(svc.cache?.loadedBbox ? { bbox: svc.cache.loadedBbox } : {}),
        ...(zoomIn !== undefined ? { zoom: zoomIn } : {}),
        ...(svc.cache?.rowCount !== undefined ? { cacheRowCount: svc.cache.rowCount } : {}),
        ...(svc.cache ? { truncated: svc.cache.truncated === true } : {}),
        ...(svc.cache?.truncatedReason ? { truncatedReason: svc.cache.truncatedReason } : {}),
        ...(warnings ? { warnings } : {}),
      },
      linked: { sqlName: svc.sqlName },
    })
    json(res, localizeStudioPayload({ ok: true, ...out }, requestLocale(req)))
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}

export const handleSqlStudioWmsQuery: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_WMS_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const serviceIdIn = typeof body.serviceId === 'string' ? body.serviceId : undefined
  const pixelRaw = body.pixel && typeof body.pixel === 'object' && !Array.isArray(body.pixel)
    ? (body.pixel as { x?: unknown; y?: unknown })
    : null
  const pixelText = pixelRaw && typeof pixelRaw.x === 'number' && typeof pixelRaw.y === 'number'
    ? `${Math.round(pixelRaw.x)},${Math.round(pixelRaw.y)}`
    : undefined
  const infoFormatIn = typeof body.infoFormat === 'string' && body.infoFormat ? body.infoFormat.slice(0, 80) : undefined
  const preSummary: AnalysisActionSummary = {
    ...(serviceIdIn ? { serviceId: serviceIdIn } : {}),
    ...(pixelText ? { pixel: pixelText } : {}),
    ...(infoFormatIn ? { infoFormat: infoFormatIn } : {}),
  }
  const locale = requestLocale(req)
  const handle = beginStudioAction(api, sessionId, locale, 'sql.wms_query', 'wms/query', context, { summary: preSummary })
  try {
    const rawOut = await api.sqlStudio.wmsQuery(sessionKey(sessionId), body as unknown as StudioWmsQueryBody)
    const out = locale === 'en' && rawOut.kind === 'text' && typeof rawOut.text === 'string'
      ? { ...rawOut, text: rawOut.text.replace('\n…（已截断）', '\n… (truncated)') }
      : rawOut
    handle.succeed({
      summary: {
        ...preSummary,
        serviceId: out.serviceId,
        kind: out.kind,
        ...(out.features ? { featureCount: out.features.length } : {}),
        ...(out.truncated !== undefined ? { truncated: out.truncated === true } : {}),
        ...(out.wasHtml !== undefined ? { wasHtml: out.wasHtml === true } : {}),
      },
    })
    json(res, localizeStudioPayload(out, locale))
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}

export const handleSqlStudioItemsGeometry: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_MOUNT_BODY_BYTES)
  if (!body) return
  const context = readStudioContext(body)
  const item = body.item && typeof body.item === 'object' && !Array.isArray(body.item)
    ? (body.item as { kind?: string; id?: string; sqlName?: string })
    : {}
  const itemKind = typeof item.kind === 'string' ? item.kind : undefined
  const itemId = typeof item.id === 'string' ? item.id.slice(0, 120) : undefined
  const sqlName = typeof item.sqlName === 'string' && item.sqlName.trim() ? item.sqlName.trim().slice(0, 120) : undefined
  const preSummary: AnalysisActionSummary = {
    ...(itemKind ? { itemKind } : {}),
    ...(itemId ? { itemId } : {}),
    ...(sqlName ? { sqlName } : {}),
  }
  const preLinked: AnalysisActionLinked = {
    ...(itemKind === 'layer' && itemId ? { layerId: itemId } : {}),
    ...(sqlName ? { sqlName } : {}),
  }
  const handle = beginStudioAction(api, sessionId, requestLocale(req), 'sql.items_geometry', 'items/geometry', context, {
    summary: preSummary,
    ...(Object.keys(preLinked).length > 0 ? { linked: preLinked } : {}),
  })
  try {
    const out = await api.sqlStudio.itemsGeometry(sessionKey(sessionId), {
      item,
      ...(body.limit !== undefined ? { limit: Number(body.limit) } : {}),
    })
    const fc = out.featureCollection as { features?: unknown[] } | null | undefined
    const featureCount = Array.isArray(fc?.features) ? fc.features.length : 0
    handle.succeed({
      summary: {
        ...preSummary,
        featureCount,
        truncated: out.truncated === true,
        ...(Array.isArray(out.bbox) ? { bbox: out.bbox } : {}),
      },
      ...(Object.keys(preLinked).length > 0 ? { linked: preLinked } : {}),
    })
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    failStudioAction(req, res, handle, err)
  }
}

/* ------------------------------------------------------------------ */
/* 工作区文档文件路由 F1-F6 / Workspace document file routes           */
/* ------------------------------------------------------------------ */

export const handleSqlStudioFilesList: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await listWorkspaceDocs(root, {
      ...(typeof body.dir === 'string' ? { dir: body.dir } : {}),
      ...(body.maxDepth !== undefined ? { maxDepth: Number(body.maxDepth) } : {}),
      ...(body.limit !== undefined ? { limit: Number(body.limit) } : {}),
    })
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioFilesRead: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await readWorkspaceDoc(root, typeof body.path === 'string' ? body.path : '')
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioFilesWrite: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_FILE_WRITE_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await writeWorkspaceDoc(root, {
      path: typeof body.path === 'string' ? body.path : '',
      content: body.content as string,
      ...(body.kind !== undefined ? { kind: body.kind as string } : {}),
      ...(body.expectedMtimeMs !== undefined ? { expectedMtimeMs: body.expectedMtimeMs as number | null } : {}),
      ...(body.expectedHash !== undefined ? { expectedHash: body.expectedHash as string } : {}),
      ...(body.createDirs !== undefined ? { createDirs: body.createDirs === true } : {}),
    })
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioFilesRename: RouteHandler = async (req, res, _u, _p, sessionId, state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await renameWorkspaceDoc(root, {
      from: typeof body.from === 'string' ? body.from : '',
      to: typeof body.to === 'string' ? body.to : '',
      ...(body.expectedMtimeMs !== undefined ? { expectedMtimeMs: body.expectedMtimeMs as number | null } : {}),
      ...(body.overwrite !== undefined ? { overwrite: body.overwrite === true } : {}),
      ...(body.createDirs !== undefined ? { createDirs: body.createDirs === true } : {}),
    })
    const panesUpdated = updateHtmlPanePathsInState(state, out.from, out.to, out.meta.mtimeMs)
    json(res, localizeStudioPayload({ ...out, panesUpdated }, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioFilesDelete: RouteHandler = async (req, res, _u, _p, sessionId, state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await deleteWorkspaceDoc(root, {
      path: typeof body.path === 'string' ? body.path : '',
      ...(body.expectedMtimeMs !== undefined ? { expectedMtimeMs: body.expectedMtimeMs as number | null } : {}),
    })
    const panesRemoved = removeHtmlPanesBySourcePath(state, out.path)
    json(res, localizeStudioPayload({ ok: true, path: out.path, panesRemoved }, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

export const handleSqlStudioFilesStat: RouteHandler = async (req, res, _u, _p, sessionId, _state, api) => {
  const body = await readJsonObject(req, res, STUDIO_MAX_SMALL_BODY_BYTES)
  if (!body) return
  try {
    const root = await requireWorkDir(api, sessionId, optStr(body.cwdHint))
    const out = await statWorkspaceDocs(root, body.paths)
    json(res, localizeStudioPayload(out, requestLocale(req)))
  } catch (err) {
    sendError(req, res, err)
  }
}

/** SQL Console 路由表（spread 进 index.ts 的 routeDefs）。 */
export function sqlStudioRouteDefs(): RouteDef[] {
  return [
    route('GET', '/webgis/sql-studio/catalog', handleSqlStudioCatalog),
    route('GET', '/webgis/sql-studio/status', handleSqlStudioStatus),
    route('POST', '/webgis/sql-studio/query', handleSqlStudioQuery),
    route('POST', '/webgis/sql-studio/cancel', handleSqlStudioCancel),
    route('POST', '/webgis/sql-studio/files/list', handleSqlStudioFilesList),
    route('POST', '/webgis/sql-studio/files/read', handleSqlStudioFilesRead),
    route('POST', '/webgis/sql-studio/files/write', handleSqlStudioFilesWrite),
    route('POST', '/webgis/sql-studio/files/rename', handleSqlStudioFilesRename),
    route('POST', '/webgis/sql-studio/files/delete', handleSqlStudioFilesDelete),
    route('POST', '/webgis/sql-studio/files/stat', handleSqlStudioFilesStat),
    route('POST', '/webgis/sql-studio/profile', handleSqlStudioProfile),
    route('POST', '/webgis/sql-studio/mount-result', handleSqlStudioMountResult),
    route('POST', '/webgis/sql-studio/layers/sync', handleSqlStudioLayersSync),
    route('POST', '/webgis/sql-studio/fs/list', handleSqlStudioFsList),
    route('POST', '/webgis/sql-studio/mounts/add', handleSqlStudioMountsAdd),
    route('POST', '/webgis/sql-studio/mounts/remove', handleSqlStudioMountsRemove),
    route('POST', '/webgis/sql-studio/mounts/refresh', handleSqlStudioMountsRefresh),
    route('POST', '/webgis/sql-studio/databases/attach', handleSqlStudioDatabasesAttach),
    route('POST', '/webgis/sql-studio/databases/detach', handleSqlStudioDatabasesDetach),
    route('POST', '/webgis/sql-studio/databases/refresh', handleSqlStudioDatabasesRefresh),
    route('POST', '/webgis/sql-studio/databases/save', handleSqlStudioDatabasesSave),
    route('POST', '/webgis/sql-studio/services/probe', handleSqlStudioServicesProbe),
    route('POST', '/webgis/sql-studio/services/add', handleSqlStudioServicesAdd),
    route('POST', '/webgis/sql-studio/services/remove', handleSqlStudioServicesRemove),
    route('POST', '/webgis/sql-studio/services/load', handleSqlStudioServicesLoad),
    route('POST', '/webgis/sql-studio/wms/query', handleSqlStudioWmsQuery),
    route('POST', '/webgis/sql-studio/items/geometry', handleSqlStudioItemsGeometry),
  ]
}
