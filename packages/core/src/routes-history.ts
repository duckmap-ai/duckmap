/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * HTTP routes for per-session Undo / Redo history:
 * - `GET  /webgis/history`
 * - `POST /webgis/history/undo`
 * - `POST /webgis/history/redo`
 * - `POST /webgis/history/jump` ({ entryId })
 */
import { json, readBody } from './http-utils.js'
import { fail, requestLocale } from './i18n.js'
import type { RouteHandler } from './route-shared.js'
import type { SessionHistoryStore } from './session-history.js'
import type { GisLayer } from './geo-processing.js'

const MAX_HISTORY_BODY = 4 * 1024

function applyRestoredLayers(
  sessionId: string | undefined,
  state: { layers: GisLayer[]; layersRev?: number },
  layers: GisLayer[],
  notifyStateChanged: (sessionId?: string, opts?: { bumpRev?: boolean }) => number,
): void {
  state.layers = layers
  notifyStateChanged(sessionId, { bumpRev: true })
}

export function createHistoryHandlers(
  history: SessionHistoryStore,
  notifyStateChanged: (sessionId?: string, opts?: { bumpRev?: boolean }) => number,
): {
  handleHistoryGet: RouteHandler
  handleHistoryUndo: RouteHandler
  handleHistoryRedo: RouteHandler
  handleHistoryJump: RouteHandler
} {
  const handleHistoryGet: RouteHandler = (_req, res, _url, _pathname, sessionId) => {
    json(res, { ok: true, ...history.view(sessionId) })
  }

  const handleHistoryUndo: RouteHandler = (_req, res, _url, _pathname, sessionId, state) => {
    const result = history.undo(sessionId, state.layers, (layers) => {
      applyRestoredLayers(sessionId, state, layers, notifyStateChanged)
    })
    json(res, {
      ok: result.ok,
      ...result.view,
      ...(result.restoredLabel ? { restoredLabel: result.restoredLabel } : {}),
      ...(result.warning ? { warning: result.warning } : {}),
      ...(result.code ? { code: result.code } : {}),
      ...(result.message ? { message: result.message } : {}),
    })
  }

  const handleHistoryRedo: RouteHandler = (_req, res, _url, _pathname, sessionId, state) => {
    const result = history.redo(sessionId, state.layers, (layers) => {
      applyRestoredLayers(sessionId, state, layers, notifyStateChanged)
    })
    json(res, {
      ok: result.ok,
      ...result.view,
      ...(result.restoredLabel ? { restoredLabel: result.restoredLabel } : {}),
      ...(result.warning ? { warning: result.warning } : {}),
      ...(result.code ? { code: result.code } : {}),
      ...(result.message ? { message: result.message } : {}),
    })
  }

  const handleHistoryJump: RouteHandler = (req, res, _url, _pathname, sessionId, state) => {
    return void (async () => {
      let raw: string
      try {
        raw = await readBody(req, MAX_HISTORY_BODY)
      } catch {
        return void fail(req, res, 400, 'BAD_REQUEST', '请求体无效', 'Invalid request body')
      }
      let entryId = ''
      try {
        const parsed = JSON.parse(raw || '{}') as { entryId?: unknown }
        if (typeof parsed.entryId === 'string') entryId = parsed.entryId.trim()
      } catch {
        return void fail(req, res, 400, 'BAD_REQUEST', '请求体不是有效 JSON', 'Request body is not valid JSON')
      }
      if (!entryId) {
        return void fail(req, res, 400, 'ENTRY_ID_REQUIRED', '缺少 entryId', `entryId is required (${requestLocale(req)})`)
      }
      const result = history.jump(sessionId, entryId, state.layers, (layers) => {
        applyRestoredLayers(sessionId, state, layers, notifyStateChanged)
      })
      json(res, {
        ok: result.ok,
        ...result.view,
        ...(result.restoredLabel ? { restoredLabel: result.restoredLabel } : {}),
        ...(result.warning ? { warning: result.warning } : {}),
        ...(result.code ? { code: result.code } : {}),
        ...(result.message ? { message: result.message } : {}),
      })
    })()
  }

  return { handleHistoryGet, handleHistoryUndo, handleHistoryRedo, handleHistoryJump }
}
