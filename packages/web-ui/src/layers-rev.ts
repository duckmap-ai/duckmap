/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 前端 `layersRev` 结构版本跟踪与 `409 REV_CONFLICT` 自动重同步通道（零 Node / 零 DSH 依赖）。
 *
 * 策略：
 * - `MapView` 在每次 `/webgis/state` 拉取与 SSE `state`/`ready` 事件中同步服务端 `layersRev`；
 * - 结构性/破坏性图层操作（remove / move / group-delete / set-map-name / paste）默认携带 `x-webgis-expected-rev`；
 * - 快速连续属性/显隐微调默认不强加 `expectedRev`（避免用户连点两次 checkbox 触发自冲突），
 *   后端仍通过 `SessionCommitQueue` 保证串行无损提交，并在响应中回写最新 `layersRev`；
 * - 任何请求一旦收到 `409 REV_CONFLICT`，立即更新本地版本并通知 `MapView` 清空指纹全量刷新。
 */
import { apiFetch } from './api-client.js'
import { sessionUrl } from './sessionUrl.js'

const STRUCTURAL_OPTIMISTIC_ACTIONS = new Set([
  'remove',
  'move',
  'group-delete',
  'set-map-name',
  'paste',
])

const knownRevBySession = new Map<string, number>()
const conflictListeners = new Map<string, Set<(info: { currentRev?: number }) => void>>()

function keyOf(sessionId: string | undefined): string {
  return sessionId?.trim() || 'anon'
}

export function setKnownLayersRev(sessionId: string | undefined, rev: number): void {
  if (!Number.isInteger(rev) || rev < 0) return
  knownRevBySession.set(keyOf(sessionId), rev)
}

export function getKnownLayersRev(sessionId: string | undefined): number | undefined {
  return knownRevBySession.get(keyOf(sessionId))
}

export function clearKnownLayersRev(sessionId: string | undefined): void {
  knownRevBySession.delete(keyOf(sessionId))
}

export function registerRevConflictHandler(
  sessionId: string | undefined,
  handler: (info: { currentRev?: number }) => void,
): () => void {
  const k = keyOf(sessionId)
  let set = conflictListeners.get(k)
  if (!set) {
    set = new Set()
    conflictListeners.set(k, set)
  }
  set.add(handler)
  return () => {
    set?.delete(handler)
    if (set && set.size === 0) conflictListeners.delete(k)
  }
}

export function notifyRevConflict(sessionId: string | undefined, currentRev?: number): void {
  if (typeof currentRev === 'number' && Number.isInteger(currentRev) && currentRev >= 0) {
    setKnownLayersRev(sessionId, currentRev)
  }
  const set = conflictListeners.get(keyOf(sessionId))
  if (!set) return
  for (const fn of [...set]) {
    try {
      fn({ currentRev })
    } catch { /* ignore */ }
  }
}

export interface PostLayerActionOptions {
  /** 是否显式启用乐观锁 `x-webgis-expected-rev`；省略时仅对结构性/破坏性操作启用。 */
  optimisticRev?: boolean
}

/** 统一发送 `/webgis/layer-action`：自动携带可选乐观版本、回写最新 `layersRev`，遇 409 自动触发全量重同步。 */
export async function postLayerAction(
  sessionId: string | undefined,
  body: Record<string, unknown>,
  opts: PostLayerActionOptions = {},
): Promise<Response> {
  const actionName = typeof body.action === 'string' ? body.action : ''
  const useRev = opts.optimisticRev ?? STRUCTURAL_OPTIMISTIC_ACTIONS.has(actionName)
  const knownRev = useRev ? getKnownLayersRev(sessionId) : undefined
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (knownRev !== undefined) {
    headers['x-webgis-expected-rev'] = String(knownRev)
  }

  const res = await apiFetch(sessionUrl(sessionId, '/webgis/layer-action'), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })

  if (res.status === 409) {
    try {
      const payload = (await res.clone().json()) as {
        code?: string
        details?: { currentRev?: unknown }
      }
      const cur = typeof payload?.details?.currentRev === 'number' ? payload.details.currentRev : undefined
      notifyRevConflict(sessionId, cur)
    } catch {
      notifyRevConflict(sessionId)
    }
    return res
  }

  if (res.ok) {
    try {
      const payload = (await res.clone().json()) as { layersRev?: unknown }
      if (typeof payload?.layersRev === 'number') {
        setKnownLayersRev(sessionId, payload.layersRev)
      }
    } catch { /* non-JSON or clone unsupported */ }
  }
  return res
}
