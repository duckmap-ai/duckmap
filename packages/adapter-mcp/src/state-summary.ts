/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 会话状态摘要构建（in-process MCP 与共享本地守护进程共用）。
 */
import type { DuckMapApp } from '@duckmap/core'
import type { McpWorkspaceInfo } from './local-workbench.js'
import { sessionHintFor, workspaceHintFor } from './workspace-utils.js'

export interface StateSummaryInput {
  app: DuckMapApp
  sessionId: string
  workbenchUrl: string
  embeddedWorkbenchUrl: string
  desktopWorkbenchUrl: string
  workspace: McpWorkspaceInfo
}

export interface StateSummaryLayer {
  id: string
  name: string
  visible: boolean
  mode: unknown
  color: unknown
  geometryTypes: unknown
  featureCount: unknown
  totalCount: unknown
  materialized: unknown
  bbox: unknown
  source: unknown
  groupId: unknown
}

export interface StateSummary {
  ok: true
  sessionId: string
  workbenchUrl: string
  embeddedWorkbenchUrl: string
  desktopWorkbenchUrl: string
  workspace: McpWorkspaceInfo
  workspaceHint?: string
  sessionHint?: string
  clientConnected: boolean
  viewport: unknown
  selectionTotal: number
  mapName: string | null
  basemap: unknown
  layerCount: number
  layers: StateSummaryLayer[]
  layerGroups: unknown
  hasExportImage: boolean
  hasLatestPick: boolean
}

export function buildStateSummary(input: StateSummaryInput): StateSummary {
  const { app, sessionId, workspace } = input
  const st = app.routeApi.stateFor(sessionId)
  const serverSelected = [...st.selectionTokens.values()].reduce((acc, tok) => acc + tok.totalCount, 0)
  const selectionTotal = typeof st.viewport?.selectionCount === 'number'
    ? Math.max(st.viewport.selectionCount, serverSelected)
    : serverSelected
  const clientConnected = st.lastClientPollAt !== null && (Date.now() - st.lastClientPollAt) < 15_000
  const layerCount = st.layers.length
  const workspaceHint = workspaceHintFor(workspace, {
    includeUnboundGuidance: true,
    layerCount,
  })
  const sessionHint = sessionHintFor(workspace, layerCount)
  return {
    ok: true,
    sessionId,
    workbenchUrl: input.workbenchUrl,
    embeddedWorkbenchUrl: input.embeddedWorkbenchUrl,
    desktopWorkbenchUrl: input.desktopWorkbenchUrl,
    workspace,
    ...(workspaceHint ? { workspaceHint } : {}),
    ...(sessionHint ? { sessionHint } : {}),
    clientConnected,
    viewport: st.viewport ?? null,
    selectionTotal,
    mapName: st.mapName ?? null,
    basemap: st.basemap ?? null,
    layerCount,
    layers: st.layers.map((l) => ({
      id: l.id,
      name: l.name,
      visible: l.visible,
      mode: l.mode,
      color: l.fillColor ?? l.color,
      geometryTypes: l.geometryTypes ?? [],
      featureCount: l.featureCount,
      totalCount: l.totalCount,
      materialized: l.materialized,
      bbox: l.bbox ?? null,
      source: l.source,
      groupId: l.groupId ?? null,
    })),
    layerGroups: st.layerGroups,
    hasExportImage: Boolean(st.exportImage),
    hasLatestPick: Boolean(st.pick),
  }
}
