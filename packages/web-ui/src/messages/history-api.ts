/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 会话级撤销 / 重做历史（Undo / Redo）的浏览器端轻量 REST 客户端与快捷键守卫。
 * Lightweight browser REST client, change-event bus, and keydown focus guard
 * for per-session Undo / Redo history.
 */
import type { SessionHistoryActionResponse } from '@duckmap/shared/history'
import { apiFetch } from '../api-client.js'
import { sessionUrl } from '../sessionUrl.js'

const HISTORY_CHANGED_EVENT = 'duckmap:history-changed'

export interface HistoryChangedDetail {
  sessionId?: string
  view?: SessionHistoryActionResponse
}

async function parseHistoryResponse(res: Response): Promise<SessionHistoryActionResponse | null> {
  try {
    const body = (await res.json()) as SessionHistoryActionResponse
    if (!body || !Array.isArray(body.entries)) return null
    return body
  } catch {
    return null
  }
}

export async function fetchHistory(
  sessionId: string | undefined,
  signal?: AbortSignal,
): Promise<SessionHistoryActionResponse | null> {
  try {
    const res = await apiFetch(sessionUrl(sessionId, '/webgis/history'), { cache: 'no-store', signal })
    if (!res.ok) return null
    return parseHistoryResponse(res)
  } catch {
    return null
  }
}

export async function postUndo(
  sessionId: string | undefined,
): Promise<SessionHistoryActionResponse | null> {
  try {
    const res = await apiFetch(sessionUrl(sessionId, '/webgis/history/undo'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    return parseHistoryResponse(res)
  } catch {
    return null
  }
}

export async function postRedo(
  sessionId: string | undefined,
): Promise<SessionHistoryActionResponse | null> {
  try {
    const res = await apiFetch(sessionUrl(sessionId, '/webgis/history/redo'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    return parseHistoryResponse(res)
  } catch {
    return null
  }
}

export async function postJump(
  sessionId: string | undefined,
  entryId: string,
): Promise<SessionHistoryActionResponse | null> {
  try {
    const res = await apiFetch(sessionUrl(sessionId, '/webgis/history/jump'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entryId }),
    })
    return parseHistoryResponse(res)
  } catch {
    return null
  }
}

/** Notify workbench undo/redo buttons and the history drawer tab to stay in sync. */
export function emitHistoryChanged(detail?: HistoryChangedDetail): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try {
    window.dispatchEvent(new CustomEvent<HistoryChangedDetail>(HISTORY_CHANGED_EVENT, { detail }))
  } catch { /* ignore */ }
}

/** Subscribe to local history mutations emitted by undo/redo/jump actions. */
export function onHistoryChanged(listener: (detail?: HistoryChangedDetail) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  const handler = (event: Event): void => {
    listener((event as CustomEvent<HistoryChangedDetail>).detail)
  }
  window.addEventListener(HISTORY_CHANGED_EVENT, handler)
  return () => window.removeEventListener(HISTORY_CHANGED_EVENT, handler)
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

/**
 * Pure focus guard for global Cmd/Ctrl+Z shortcuts.
 * Yields undo/redo to native inputs, textareas, selects, contenteditable elements,
 * and CodeMirror editors (`.cm-editor`).
 */
export function shouldIgnoreUndoKeyTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as {
    tagName?: unknown
    isContentEditable?: unknown
    getAttribute?: (name: string) => string | null
    closest?: (selector: string) => unknown
  }
  if (typeof el.tagName === 'string' && EDITABLE_TAGS.has(el.tagName.toUpperCase())) {
    return true
  }
  if (el.isContentEditable === true) return true
  if (typeof el.getAttribute === 'function') {
    const ce = el.getAttribute('contenteditable')
    if (ce !== null && ce.toLowerCase() !== 'false') return true
  }
  if (typeof el.closest === 'function') {
    if (el.closest('.cm-editor')) return true
    if (el.closest('[contenteditable="true"]')) return true
  }
  return false
}
