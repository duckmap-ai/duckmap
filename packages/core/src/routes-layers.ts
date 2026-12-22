/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 图层面板与文件路由：layer-action（显隐/移除）/ import（导入文件为新图层）/ export（图层导出下载）。
 * 拆分自 src/index.ts 的 HTTP 路由大 handler；行为零变化。
 *
 * Layer panel and file routes: layer-action (visibility/removal) / import (import a file as a new layer) / export (layer export download).
 * Split out of the big HTTP route handler in src/index.ts; behavior unchanged.
 */
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { tmpdir } from 'node:os'
import {
  download, exportName, headerString, json as httpJson, jsonError, jsonErrorWithDetails,
  MAX_IMPORT_BODY, MAX_IMPORT_BYTES, MAX_LAYER_ACTION_BODY, notFound, readBody,
} from './http-utils.js'
import {
  assertExpectedRev, bumpLayersRev, CommitQueueError, parseExpectedRev, RevisionConflictError,
} from './session-commit.js'
import { toCsv, toGeoJSON, toShpZip } from './geo-export.js'
import { stripBom } from './text-utils.js'
import { loadCsvTextAsync, loadDataset, loadXlsxBuffer, parseShapefileBuffer, tryParseDeckTripsJson } from './dataset-load.js'
import { appendLayer, makeResultLayer, normalizeFC, setDuckFilteredCounter, summarize, type GisLayer } from './geo-processing.js'
import { moveLayerTo } from './layer-order.js'
import { normalizeHexColor, sanitizeChartSymbol, sanitizeVisualStyle } from '@duckmap/shared/map-style-presets'
import { buildThematic, type ClassifyMethod } from './thematic.js'
import { parseWhereExpr, evaluateWhereExpr, collectWhereIdentifiers, compileWhereToDuckSql, DEFAULT_LAYER_WHERE, normalizeLayerWhere, parseLayerWhere, type WhereAstNode } from './where-expr.js'
import { coincidentStatsOf, DEFAULT_CLUSTER_TOLERANCE_M, isPurePointCollection } from '@duckmap/shared/coincident-cluster'
import { getDuckDb } from './duckdb.js'
import { ingestBigGeojson, type IngestBigResult } from './duckdb/ingestion.js'
import {
  countDuckLayerRows, fetchDuckLayerFeatures, hasDuckQueryableTable, isUnmaterializedDuckLayer,
  MAX_DUCK_LAYER_EXPORT_FEATURES, openDuckLayerData,
} from './duckdb/layer-data.js'
import {
  applyRgisProjectToState,
  buildRgisBasemapMeta, buildSessionReferencePrompt, isRgisFileName, isRgisZipBuffer, parseRgisProject,
  saveRgisProjectToWorkspace, serializeRgisProject,
  type RgisBasemapMeta, type RgisImportMode,
} from './rgis-project.js'
import {
  analyzeDmapExportPlan,
  applyDmapProjectToState,
  DmapExportError,
  isDmapFileName,
  isDmapJsonBuffer,
  isDmapKgBuffer,
  isDmapKgFileName,
  isLegacyDuckmapFileName,
  isLegacyDuckmapZipBuffer,
  parseDmapProject,
  parseDmapProjectFromPath,
  saveDmapProjectToWorkspace,
  writeDmapProjectFile,
  LEGACY_DMAP_UNSUPPORTED_MESSAGE,
} from './dmap-project.js'
import { readServices } from './webgis-services-io.js'
import { addTile3DLayerToState, isTileset3DJson } from './tile3d.js'
import { readSessionTitleSafe, resolveSessionWorkDir, resolveSessionWorkDirDetailed } from './host-workdir.js'
import { isInsideWorkspaceMaps, resolveWorkspaceMapsDir, workspaceRelativePath } from './workspace-autosave.js'
import { inspectSource, isRegistryFormat, loadSelectedLayers } from './formats/registry.js'
import { prepareUploadTemp, getPlan, releasePlan, sessionKeyOf, verifyPlanSource, type PlanRecord } from './formats/plan-store.js'
import { sniffFile } from './formats/sniff.js'
import { TileArchiveError, errMessage } from './tiles/errors.js'
import { buildLayerFromLoadResult } from './format-layer-builder.js'
import { MAX_BROWSER_UPLOAD_BYTES, MAX_INSPECT_BODY_BYTES, uploadLimitGuide } from '@duckmap/shared/upload-limits'
import {
  DMAP_FILE_MAX_BYTES,
  isUnsupportedRgisFileName,
  RGIS_OPEN_UNSUPPORTED_MESSAGE,
} from '@duckmap/shared/dmap-project'
import type { VectorTileSublayer } from './tiles/types.js'
import { isRealPathInsideWorkspace, normalizeLocalPathInput } from './local-path.js'
import {
  copyLayerToClipboard,
  getLayerClipboardSummary,
  inspectLayerMetadata,
  pasteLayerFromClipboard,
} from './layer-clipboard.js'
import type { AutoGeometryMode } from './amap-geocode.js'
import type { Feature, FeatureCollection } from 'geojson'
import type { GeoJson, SessionBasemapSpec, WebgisState } from './session-state.js'
import type { RouteApi, RouteHandler } from './route-shared.js'
import {
  buildMessagesSidecarText,
  markResponseLogged,
  messagesSidecarPath,
  restoreMessagesFromSidecar,
  restoreMessagesFromText,
  saveMessagesSidecar,
} from './messages/index.js'

const json = httpJson

let layerGroupSeq = 0

function sanitizeExportFileBase(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\.(geojson|json|csv|zip|shp)$/i, '')
  return (cleaned || fallback).slice(0, 80)
}


function multiLayerThresholdOf(api: RouteApi): number {
  const raw = (api as { config?: { multiLayerThreshold?: number } }).config?.multiLayerThreshold
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 10
  return Math.max(1, Math.min(100, Math.round(raw)))
}

function formatErrorStatus(err: TileArchiveError): number {
  if (err.code === 'FILE_NOT_FOUND') return 404
  if (err.code === 'PATH_OUTSIDE_WORKSPACE') return 403
  return 400
}

function sendFormatError(res: import('node:http').ServerResponse, err: unknown): void {
  if (err instanceof TileArchiveError) {
    jsonError(res, formatErrorStatus(err), err.message, err.code)
    return
  }
  if (err instanceof DmapExportError) {
    jsonError(res, 400, err.message, err.code)
    return
  }
  const msg = errMessage(err)
  if (/不存在|找不到/.test(msg)) {
    jsonError(res, 404, msg, 'FILE_NOT_FOUND')
    return
  }
  jsonError(res, 400, msg)
}

/** 统一响应 handleImport / handleLoadLocal 的格式管道加载（needs_selection / 多图层 push / 部分失败）。 */
async function respondWithFormatPlan(opts: {
  res: import('node:http').ServerResponse
  state: WebgisState
  api: RouteApi
  sessionId: string | undefined
  plan: PlanRecord
  layer?: string
  layers?: string[]
  sourceCrs?: string
}): Promise<void> {
  const { res, state, api, sessionId, plan } = opts
  const inspect = plan.inspect
  const hasSelection = !!opts.layer || !!(opts.layers && opts.layers.length > 0)
  if (inspect.exceedsThreshold && !hasSelection) {
    json(res, { ...inspect, ok: true, status: 'needs_selection' })
    return
  }
  const engine = getDuckDb()
  const result = await loadSelectedLayers(engine, {
    inspect,
    realPath: plan.realPath,
    fileName: plan.fileName,
    displayPath: plan.displayPath,
    workspaceOnly: plan.workspaceOnly,
    workspaceRoot: plan.workspaceRoot ?? null,
    ownsSource: plan.sourceKind === 'upload',
  }, {
    ...(opts.layer ? { layer: opts.layer } : {}),
    ...(opts.layers && opts.layers.length > 0 ? { layers: opts.layers } : {}),
    ...(opts.sourceCrs ? { sourceCrs: opts.sourceCrs } : {}),
  })
  const pushed: GisLayer[] = []
  try {
    for (const lr of result.layers) {
      const id = `import_${++api.seqs.importSeq}`
      const layer = buildLayerFromLoadResult({
        id,
        result: lr,
        source: 'import',
        ...(plan.sourceKind === 'local' ? { sourcePath: plan.displayPath } : {}),
      })
      state.layers = appendLayer(state.layers, layer)
      pushed.push(layer)
    }
  } catch (err) {
    for (const l of pushed) api.dropLayerResources(l)
    throw err
  }
  releasePlan(plan.runId, { removeTemp: true })
  api.bumpActivateGis(sessionId)
  const summaries = pushed.map((l) => summarize(l))
  const first = pushed[0]!
  json(res, {
    ok: true,
    status: 'loaded',
    format: result.format,
    layers: summaries,
    layerId: first.id,
    name: first.name,
    featureCount: first.featureCount,
    bbox: first.bbox,
    ...(first.tile ? { tile: summaries[0]?.tile } : {}),
    skipped: result.skipped,
    warnings: result.warnings,
    failed: result.failed,
    message: result.message,
  })
}

export const handleInspectFile: RouteHandler = (req, res, _url, _pathname, sessionId, _state, api) => {
  // 轻量探测本地文件（不加载）：扩展名 + magic 嗅探 → 图层候选列表 → 阈值判定，返回 runId 供后续 load-local 选层。
  return void (async () => {
    try {
      let raw: string
      try { raw = await readBody(req, MAX_INSPECT_BODY_BYTES) } catch (e) {
        return void jsonError(res, 400, e instanceof Error ? e.message : '请求体无效')
      }
      const data = JSON.parse(raw || '{}') as { path?: unknown; workspaceOnly?: unknown }
      const inputPath = typeof data.path === 'string' ? data.path.trim() : ''
      if (!inputPath) return void jsonError(res, 400, '缺少文件路径 path', 'INVALID_REQUEST')
      const workspaceOnly = data.workspaceOnly === true
      const resolved = await resolveSessionFilePath(inputPath, sessionId, api)
      let workDir: string | null = null
      if (workspaceOnly) {
        workDir = (await api.runtime.workspace.resolveWorkdir(sessionId)) ?? null
        if (!workDir || !(await isRealPathInsideWorkspace(workDir, resolved))) {
          return void jsonError(res, 403, '仅允许加载当前工作区内的文件', 'PATH_OUTSIDE_WORKSPACE')
        }
      }
      const info = await inspectSource(getDuckDb(), resolved, {
        threshold: multiLayerThresholdOf(api),
        workspaceOnly,
        ...(workspaceOnly && workDir ? { workspaceRoot: workDir } : {}),
        sessionKey: sessionKeyOf(sessionId),
        persistPlan: true,
        sourceKind: 'local',
        displayPath: resolved,
        fileName: basename(resolved),
      })
      json(res, { ...info.inspect, ok: true })
    } catch (err) {
      sendFormatError(res, err)
    }
  })()
}

export const handleLayerAction: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  // 图层面板操作（toggle/set-visible/remove/move/style/...）：
  // - 快速内存提交统一走每会话 `commitQueue` 短锁 + 可选 `expectedRev` 乐观锁（冲突返回 409 REV_CONFLICT）；
  // - `reload` 先在锁外完成数据库查询 I/O，再仅在替换图层状态阶段进入短锁，避免队头阻塞。
  return void (async () => {
    try {
      const raw = await readBody(req, MAX_LAYER_ACTION_BODY)
      const data = JSON.parse(raw) as {
        id?: unknown
        action?: unknown
        expectedRev?: unknown
        visible?: unknown
        toIndex?: unknown
        visualStyle?: unknown
        clearThematic?: unknown
        thematic?: unknown
        field?: unknown
        method?: unknown
        classes?: unknown
        ramp?: unknown
        reversed?: unknown
        colors?: unknown
        chartSymbol?: unknown
        name?: unknown
        afterLayerId?: unknown
        groupId?: unknown
        collapsed?: unknown
        opacity?: unknown
        zOffset?: unknown
        pointSize?: unknown
        direction?: unknown
        selectable?: unknown
        showLegend?: unknown
        zoomRange?: unknown
        where?: unknown
        cluster?: unknown
        clusterTolerance?: unknown
        tile?: unknown
      }
      const id = typeof data.id === 'string' ? data.id : ''
      const action = typeof data.action === 'string' ? data.action : ''
      const expectedRev = parseExpectedRev(data.expectedRev, headerString(req, 'x-webgis-expected-rev'))
      const runInCommit = <T>(fn: () => T | Promise<T>): Promise<T> =>
        api?.commitQueue ? api.commitQueue.run(sessionId, fn) : Promise.resolve(fn())

      // 成功提交响应包装器：推进结构版本号 layersRev 并触发 SSE 广播（copy 只读剪贴板不推进版本）
      const json = (targetRes: import('node:http').ServerResponse, body: unknown): void => {
        if (
          action !== 'copy'
          && body
          && typeof body === 'object'
          && (body as { ok?: unknown }).ok === true
        ) {
          const layersRev = api?.notifyStateChanged
            ? api.notifyStateChanged(sessionId, { bumpRev: true })
            : bumpLayersRev(state)
          httpJson(targetRes, { ...(body as Record<string, unknown>), layersRev })
          return
        }
        httpJson(targetRes, body)
      }

      // `reload` 包含外部数据库 I/O：绝不在查询期持有会话提交短锁，先查数再短锁提交
      if (action === 'reload') {
        const target = state.layers.find((l) => l.id === id)
        if (!target) return void notFound(res, 'unknown gis layer')
        const src = target.reload
        if (!src || src.kind !== 'db') return void jsonError(res, 400, '当前图层不是从数据库源添加的，不能重新加载数据')
        if (data.where !== null && typeof data.where !== 'string') return void jsonError(res, 400, '缺少查询条件 where')
        const nextWhere = normalizeLayerWhere(data.where)
        try {
          const fresh = await api.datasources.queryToLayer(src.sourceId, src.table, {
            ...(nextWhere ? { where: nextWhere } : {}),
            ...(src.geometryColumn ? { geometryColumn: src.geometryColumn } : {}),
            ...(src.sridOverride ? { sridOverride: src.sridOverride } : {}),
            layerName: target.name,
          })
          await runInCommit(() => {
            try {
              assertExpectedRev(state, expectedRev)
            } catch (conflictErr) {
              api.dropLayerResources(fresh.layer)
              throw conflictErr
            }
            const liveLayer = state.layers.find((l) => l.id === id)
            if (!liveLayer) {
              api.dropLayerResources(fresh.layer)
              notFound(res, 'unknown gis layer')
              return
            }
            const staleTable = liveLayer.duckTable
            replaceLayerData(liveLayer, fresh.layer)
            if (nextWhere) liveLayer.where = nextWhere
            else delete liveLayer.where
            clearLayerSelectionTokens(state, id)
            api.dropLayerResources({ id, duckTable: staleTable } as GisLayer)
            liveLayer.rev += 1
            const truncated = fresh.truncated === true
            json(res, {
              ok: true,
              layerId: id,
              where: liveLayer.where ?? DEFAULT_LAYER_WHERE,
              rowCount: fresh.rowCount,
              featureCount: liveLayer.featureCount,
              truncated,
              message: truncated
                ? `已按新的查询条件重新加载，匹配 ${fresh.rowCount} 行，已达到单表加载上限`
                : `已按新的查询条件重新加载，共 ${fresh.rowCount} 行`,
            })
          })
          return
        } catch (err) {
          if (err instanceof RevisionConflictError) {
            return void jsonErrorWithDetails(res, 409, err.message, err.code, {
              expectedRev: err.expectedRev,
              currentRev: err.currentRev,
            })
          }
          if (err instanceof CommitQueueError) {
            return void jsonError(res, err.status, err.message, err.code)
          }
          return void jsonError(res, 400, `重新加载图层失败：${err instanceof Error ? err.message : String(err)}`)
        }
      }

      await runInCommit(async () => {
        assertExpectedRev(state, expectedRev)

        // ---- 无需目标单图层 ID 的动作（全局粘贴 & 分组管理） ---- / ---- Actions that need no single target layer ID (global paste & group management) ----
      if (action === 'set-map-name') {
        // 清空图层后由客户端调用：地图恢复为「未保存地图」 / Called by the client after layers are cleared: the map goes back to "unsaved map"
        if (data.name === null || data.name === '') {
          state.mapName = null
          state.projectPath = null
          state.projectFormat = null
          state.projectDocState = null
          state.autoSave = null
        }
        return void json(res, { ok: true, mapName: state.mapName ?? null })
      }
      if (action === 'paste') {
        const afterId = typeof data.afterLayerId === 'string' && data.afterLayerId ? data.afterLayerId : (id || undefined)
        const pasted = pasteLayerFromClipboard(state, afterId)
        if (!pasted) return void jsonError(res, 400, '剪贴板为空，请先复制图层')
        return void json(res, {
          ok: true,
          layerId: pasted.id,
          name: pasted.name,
          message: `已粘贴图层「${pasted.name}」`,
        })
      }
      if (action === 'group-create') {
        const gName = typeof data.name === 'string' ? data.name.trim().slice(0, 60) : ''
        if (!gName) return void jsonError(res, 400, '分组名称不能为空')
        const groupId = `grp_${Date.now().toString(36)}_${++layerGroupSeq}`
        state.layerGroups = [...state.layerGroups, { id: groupId, name: gName, collapsed: false }]
        if (id) {
          const target = state.layers.find((l) => l.id === id)
          if (target) target.groupId = groupId
        }
        return void json(res, { ok: true, groupId, name: gName, message: `已创建分组「${gName}」` })
      }
      if (action === 'group-rename') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        const gName = typeof data.name === 'string' ? data.name.trim().slice(0, 60) : ''
        const grp = state.layerGroups.find((g) => g.id === gid)
        if (!grp) return void jsonError(res, 404, '未找到指定分组')
        if (!gName) return void jsonError(res, 400, '分组名称不能为空')
        grp.name = gName
        return void json(res, { ok: true, groupId: gid, name: gName, message: `分组已重命名为「${gName}」` })
      }
      if (action === 'group-toggle-collapse') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        const grp = state.layerGroups.find((g) => g.id === gid)
        if (!grp) return void jsonError(res, 404, '未找到指定分组')
        grp.collapsed = typeof data.collapsed === 'boolean' ? data.collapsed : !grp.collapsed
        return void json(res, { ok: true, groupId: gid, collapsed: grp.collapsed })
      }
      if (action === 'group-set-visible') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        const grp = state.layerGroups.find((g) => g.id === gid)
        if (!grp) return void jsonError(res, 404, '未找到指定分组')
        const visible = data.visible === true
        for (const l of state.layers) {
          if (l.groupId === gid) l.visible = visible
        }
        return void json(res, { ok: true, groupId: gid, visible })
      }
      if (action === 'group-ungroup') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        state.layerGroups = state.layerGroups.filter((g) => g.id !== gid)
        for (const l of state.layers) {
          if (l.groupId === gid) delete l.groupId
        }
        return void json(res, { ok: true, groupId: gid, message: '已解散分组' })
      }
      if (action === 'group-remove') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        state.layerGroups = state.layerGroups.filter((g) => g.id !== gid)
        const removed = state.layers.filter((l) => l.groupId === gid)
        for (const l of removed) {
          api.dropLayerResources(l)
          if (l.id === 'dataset') state.dataset = null
        }
        state.layers = state.layers.filter((l) => l.groupId !== gid)
        return void json(res, { ok: true, groupId: gid, removedCount: removed.length, message: `已移除分组及 ${removed.length} 个图层` })
      }
      if (action === 'group-move') {
        const gid = typeof data.groupId === 'string' ? data.groupId : ''
        const dir = data.direction === 'up' ? -1 : data.direction === 'down' ? 1 : 0
        if (dir === 0) return void jsonError(res, 400, 'group-move 需要 direction: up | down')
        const idx = state.layerGroups.findIndex((g) => g.id === gid)
        if (idx < 0) return void jsonError(res, 404, '未找到指定分组')
        const target = idx + dir
        if (target < 0 || target >= state.layerGroups.length) {
          return void json(res, { ok: true, groupId: gid, moved: false, message: '已在边界，无需移动' })
        }
        // 交换分组顺序 / Swap group order
        const groups = state.layerGroups
        const grpA = groups[idx]!
        const grpB = groups[target]!
        groups[idx] = grpB; groups[target] = grpA
        // 图层数组里两组成员整体互换位置，保持组内相对顺序 / Swap the two groups as blocks in the layer array, keeping relative order inside each group
        const layersA = state.layers.filter((l) => l.groupId === gid)
        const layersB = state.layers.filter((l) => l.groupId === grpB.id)
        const rest = state.layers.filter((l) => l.groupId !== gid && l.groupId !== grpB.id)
        const anchorIdx = state.layers.findIndex((l) => l.groupId === gid || l.groupId === grpB.id)
        const insertBlock = target < idx ? [...layersB, ...layersA] : [...layersA, ...layersB]
        state.layers = [...rest.slice(0, Math.max(0, anchorIdx)), ...insertBlock, ...rest.slice(Math.max(0, anchorIdx))]
        return void json(res, { ok: true, groupId: gid, moved: true, message: `分组已${dir < 0 ? '上移' : '下移'}` })
      }

      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void jsonError(res, 404, `图层 ${id} 不存在`)
      if (action === 'rename') {
        const nextName = typeof data.name === 'string' ? data.name.trim().slice(0, 120) : ''
        if (!nextName) return void jsonError(res, 400, '图层名称不能为空')
        layer.name = nextName
        if (id === 'dataset' && state.dataset) state.dataset.name = nextName
        return void json(res, { ok: true, layerId: id, name: nextName, message: `已重命名为「${nextName}」` })
      }
      if (action === 'copy') {
        if (layer.mode === 'tile') return void jsonError(res, 400, '瓦片图层暂不支持复制（令牌不可复制，请重新加载源文件）')
        const clip = copyLayerToClipboard(layer)
        return void json(res, { ok: true, layerId: id, clipboard: clip, message: `已复制图层「${layer.name}」` })
      }
      if (action === 'set-group') {
        const gid = typeof data.groupId === 'string' && data.groupId.trim() ? data.groupId.trim() : null
        if (gid && !state.layerGroups.some((g) => g.id === gid)) {
          return void jsonError(res, 404, '目标分组不存在')
        }
        if (gid) layer.groupId = gid
        else delete layer.groupId
        return void json(res, { ok: true, layerId: id, groupId: gid })
      }
      if (action === 'update-props') {
        // ---- 先校验全部入参，全部通过后再写入：一次保存同时改多项时，不会出现「前几项已生效、后一项报错」---- / ---- Validate every input first, then write: a multi-field save never applies earlier fields while a later one errors ----
        const isTileLayer = layer.mode === 'tile' && !!layer.tile
        if (isTileLayer && (data.where !== undefined || data.cluster !== undefined || data.clusterTolerance !== undefined)) {
          return void jsonError(res, 400, '瓦片图层不支持该属性更新（where/聚合等）')
        }
        // 可见范围：undefined = 不改；null = 清除；对象 = 设置（取整并限制在 0..24） / Zoom range: undefined = unchanged; null = clear; object = set (rounded and clamped to 0..24)
        let nextZoomRange: { min?: number; max?: number } | null | undefined
        if (data.zoomRange === null) {
          nextZoomRange = null
        } else if (data.zoomRange && typeof data.zoomRange === 'object') {
          const zrRaw = data.zoomRange as { min?: unknown; max?: unknown }
          const minNum = typeof zrRaw.min === 'number' && Number.isFinite(zrRaw.min) ? Math.max(0, Math.min(24, Math.round(zrRaw.min))) : undefined
          const maxNum = typeof zrRaw.max === 'number' && Number.isFinite(zrRaw.max) ? Math.max(0, Math.min(24, Math.round(zrRaw.max))) : undefined
          if (minNum !== undefined || maxNum !== undefined) {
            if (minNum !== undefined && maxNum !== undefined && minNum >= maxNum) {
              return void jsonError(res, 400, '可见范围最小值必须小于最大值')
            }
            nextZoomRange = {
              ...(minNum !== undefined ? { min: minNum } : {}),
              ...(maxNum !== undefined ? { max: maxNum } : {}),
            }
          }
        }
        // 瓦片图层子层/透明度入参校验（严格白名单；全部通过后才写入） / Tile sublayer/opacity validation (strict whitelist; write only after all pass)
        let nextTileOpacity: number | undefined
        let nextTileSublayers: VectorTileSublayer[] | undefined
        if (isTileLayer && data.tile !== undefined) {
          const rawTile = data.tile
          if (!rawTile || typeof rawTile !== 'object' || Array.isArray(rawTile)) {
            return void jsonError(res, 400, 'tile 必须是对象')
          }
          const rt = rawTile as Record<string, unknown>
          for (const k of Object.keys(rt)) {
            if (k !== 'opacity' && k !== 'sublayers') {
              return void jsonError(res, 400, `tile 不支持字段：${k}`)
            }
          }
          if (rt.opacity !== undefined) {
            if (typeof rt.opacity !== 'number' || !Number.isFinite(rt.opacity)) {
              return void jsonError(res, 400, 'tile.opacity 必须是 0.05~1 的数字')
            }
            nextTileOpacity = Math.max(0.05, Math.min(1, rt.opacity))
          }
          if (rt.sublayers !== undefined) {
            if (!Array.isArray(rt.sublayers)) return void jsonError(res, 400, 'tile.sublayers 必须是数组')
            const existing = layer.tile!.sublayers ?? []
            const byId = new Map(existing.map((sl) => [sl.id, sl]))
            const patches = new Map<string, Partial<VectorTileSublayer>>()
            for (const item of rt.sublayers) {
              if (!item || typeof item !== 'object' || Array.isArray(item)) {
                return void jsonError(res, 400, 'tile.sublayers 的每一项必须是对象')
              }
              const it = item as Record<string, unknown>
              for (const k of Object.keys(it)) {
                if (k !== 'id' && k !== 'visible' && k !== 'opacity' && k !== 'color') {
                  return void jsonError(res, 400, `tile.sublayers 不支持字段：${k}`)
                }
              }
              const sid = typeof it.id === 'string' ? it.id : ''
              if (!sid || !byId.has(sid)) return void jsonError(res, 400, `未知的瓦片子图层 id：${sid || '(空)'}`)
              const patch: Partial<VectorTileSublayer> = {}
              if (it.visible !== undefined) {
                if (typeof it.visible !== 'boolean') return void jsonError(res, 400, '子图层 visible 必须是布尔值')
                patch.visible = it.visible
              }
              if (it.opacity !== undefined) {
                if (typeof it.opacity !== 'number' || !Number.isFinite(it.opacity)) return void jsonError(res, 400, '子图层 opacity 必须是数字')
                patch.opacity = Math.max(0.05, Math.min(1, it.opacity))
              }
              if (it.color !== undefined) {
                const col = normalizeHexColor(it.color, '')
                if (!col) return void jsonError(res, 400, '子图层 color 必须是合法十六进制颜色（如 #f97316）')
                patch.color = col
              }
              patches.set(sid, { ...(patches.get(sid) ?? {}), ...patch })
            }
            if (patches.size > 0) {
              nextTileSublayers = existing.map((sl) => (patches.has(sl.id) ? { ...sl, ...patches.get(sl.id)! } : sl))
            }
          }
        }
        // 查询条件：undefined = 不改；null / 空串 / 全选条件（1=1，可带 WHERE 前缀）= 全选，即清除；字符串 = 设置（校验语法与字段名） / Query condition: undefined = unchanged; null / empty string / select-all (1=1, optional WHERE prefix) = all features, i.e. clear; string = set (validates syntax and field names)
        let nextWhere: string | null | undefined
        if (data.where === null || typeof data.where === 'string') {
          nextWhere = normalizeLayerWhere(data.where)
          if (nextWhere) {
            let ast
            try {
              ast = parseWhereExpr(nextWhere)
            } catch (e) {
              return void jsonError(res, 400, `定义查询语法错误: ${e instanceof Error ? e.message : String(e)}`)
            }
            const missing = await findMissingWhereFields(layer, ast)
            if (missing.length > 0) {
              return void jsonError(res, 400, `图层「${layer.name}」不存在字段：${missing.map((f) => `"${f}"`).join('、')}`)
            }
          }
        }
        // ---- 写入 ---- / ---- Write ----
        let changed = false
        if (typeof data.selectable === 'boolean') {
          layer.selectable = data.selectable
          changed = true
          // 图层被设为不可选：释放它在服务端登记的选中（客户端会同步清掉该图层的选中项） / Layer made non-selectable: release its server-side selection tokens (the client clears this layer's selection too)
          if (data.selectable === false) clearLayerSelectionTokens(state, id)
        }
        if (typeof data.showLegend === 'boolean') {
          layer.showLegend = data.showLegend
          changed = true
        }
        if (nextZoomRange === null) {
          if (layer.zoomRange) { delete layer.zoomRange; changed = true }
        } else if (nextZoomRange) {
          layer.zoomRange = nextZoomRange
          changed = true
        }
        if (nextWhere === null) {
          if (layer.where) {
            delete layer.where
            // 定义查询改变 = 图层内容改变：递增 rev，让客户端丢弃旧缓存并重新取数 / Definition query changed = layer content changed: bump rev so the client drops its cache and refetches
            layer.rev += 1
          }
          // 清除一个本就没有的定义查询：内容没变，但仍是有效操作（返回成功，不报「不支持该属性更新」） / Clearing a definition query that was already absent: content unchanged, but still a valid action (returns success instead of "property update not supported")
          changed = true
        } else if (nextWhere !== undefined) {
          if (nextWhere !== layer.where) {
            layer.where = nextWhere
            // 定义查询改变 = 图层内容改变：递增 rev，让客户端丢弃旧缓存并重新取数 / Definition query changed = layer content changed: bump rev so the client drops its cache and refetches
            layer.rev += 1
          }
          changed = true
        }
        // 聚合显示：undefined = 不改；true/false = 开/关（仅纯点矢量图层；开启时按重合值归并成气泡） / Clustering: undefined = unchanged; true/false = on/off (point vector layers only; when on, coincident points merge into bubbles by tolerance)
        let nextCluster: boolean | undefined
        if (typeof data.cluster === 'boolean') {
          if (data.cluster
            && (layer.mode === 'raster' || layer.mode === 'tile3d' || !layer.geojson || !isPurePointCollection(layer.geojson))) {
            return void jsonError(res, 400, '聚合显示仅支持纯点要素图层')
          }
          nextCluster = data.cluster
        }
        // 重合值（米）：1~10000 取整 / Coincidence tolerance (meters): integer in 1..10000
        let nextTolerance: number | undefined
        if (typeof data.clusterTolerance === 'number' && Number.isFinite(data.clusterTolerance)) {
          nextTolerance = Math.max(1, Math.min(10_000, Math.round(data.clusterTolerance)))
        }
        if (nextCluster !== undefined && nextCluster !== layer.cluster) {
          layer.cluster = nextCluster
          // 开启且尚未配置过重合值：给默认值（100 米） / Enabled without a tolerance yet: apply the default (100 m)
          if (nextCluster && layer.clusterTolerance === undefined) layer.clusterTolerance = DEFAULT_CLUSTER_TOLERANCE_M
          changed = true
        }
        if (nextTolerance !== undefined && nextTolerance !== layer.clusterTolerance) {
          layer.clusterTolerance = nextTolerance
          changed = true
        }
        if (nextCluster !== undefined || nextTolerance !== undefined) {
          recomputeLayerClusterStats(layer)
        }
        // 定义查询变化会改变参与判定的要素集合：聚合统计随之重算 / A definition-query change alters the feature set being clustered, so cluster stats are recomputed
        if (nextWhere !== undefined && layer.clusterTolerance) {
          recomputeLayerClusterStats(layer)
        }
        const extraProps = {
          ...(layer.selectable !== undefined ? { selectable: layer.selectable } : {}),
          ...(layer.showLegend !== undefined ? { showLegend: layer.showLegend } : {}),
          ...(layer.zoomRange ? { zoomRange: layer.zoomRange } : {}),
          ...(layer.where ? { where: layer.where } : {}),
          ...(layer.opacity !== undefined ? { opacity: layer.opacity } : {}),
          cluster: layer.cluster,
          ...(layer.clusterTolerance !== undefined ? { clusterTolerance: layer.clusterTolerance } : {}),
          ...(layer.clusterStats ? { clusterStats: layer.clusterStats } : {}),
        }
        // 矢量层整体不透明度：0.05~1（clamp） / Overall vector layer opacity: 0.05..1 (clamped)
        if (layer.mode !== 'raster' && layer.mode !== 'tile3d' && typeof data.opacity === 'number' && Number.isFinite(data.opacity)) {
          layer.opacity = Math.max(0.05, Math.min(1, data.opacity))
          changed = true
        }
        if (isTileLayer && layer.tile) {
          const hasTopOpacity = typeof data.opacity === 'number' && Number.isFinite(data.opacity)
          const hasTilePayload = data.tile !== undefined || hasTopOpacity || nextZoomRange !== undefined
            || typeof data.selectable === 'boolean' || typeof data.showLegend === 'boolean'
          if (!hasTilePayload) return void jsonError(res, 400, '当前图层不支持该属性更新')
          const topOpacity = hasTopOpacity ? Math.max(0.05, Math.min(1, data.opacity as number)) : undefined
          const tileOpacity = nextTileOpacity ?? topOpacity
          const nextTile = {
            ...layer.tile,
            ...(tileOpacity !== undefined ? { opacity: tileOpacity } : {}),
            ...(nextTileSublayers ? { sublayers: nextTileSublayers } : {}),
          }
          layer.tile = nextTile
          if (tileOpacity !== undefined) layer.opacity = tileOpacity
          return void json(res, {
            ok: true,
            layerId: id,
            tile: summarize(layer).tile,
            ...(layer.opacity !== undefined ? { opacity: layer.opacity } : {}),
            ...extraProps,
          })
        }
        if (layer.mode === 'raster' && layer.raster) {
          const op = Number(data.opacity)
          if (Number.isFinite(op)) {
            layer.raster = { ...layer.raster, opacity: Math.max(0.05, Math.min(1, op)) }
            changed = true
          }
          if (changed) return void json(res, { ok: true, layerId: id, raster: layer.raster, ...extraProps })
          return void json(res, { ok: true, layerId: id })
        }
        if (layer.mode === 'tile3d' && layer.tile3d) {
          const zOff = Number(data.zOffset)
          const ptSz = Number(data.pointSize)
          const op = Number(data.opacity)
          layer.tile3d = {
            ...layer.tile3d,
            ...(Number.isFinite(zOff) ? { zOffset: Math.max(-5000, Math.min(5000, zOff)) } : {}),
            ...(Number.isFinite(ptSz) ? { pointSize: Math.max(0.5, Math.min(24, ptSz)) } : {}),
            ...(Number.isFinite(op) ? { opacity: Math.max(0.05, Math.min(1, op)) } : {}),
          }
          if (changed) return void json(res, { ok: true, layerId: id, tile3d: layer.tile3d, ...extraProps })
          return void json(res, { ok: true, layerId: id, tile3d: layer.tile3d })
        }
        // 矢量层：selectable / showLegend / zoomRange / where / opacity 可更新 / Vector layers: selectable / showLegend / zoomRange / where / opacity can be updated
        if (changed) return void json(res, { ok: true, layerId: id, ...extraProps })
        return void jsonError(res, 400, '当前图层不支持该属性更新')
      }
      if (action === 'reload') {
        // 按新的查询条件从数据源重新加载图层：目前只有数据库源图层记录了来源（加载时超过行数上限被截断的数据也能按条件取回）。 / Reload a layer from its data source under a new query: only DB-sourced layers record their origin (rows truncated by the load-time row cap can still be fetched by condition).
        const src = layer.reload
        if (!src || src.kind !== 'db') return void jsonError(res, 400, '当前图层不是从数据库源添加的，不能重新加载数据')
        if (data.where !== null && typeof data.where !== 'string') return void jsonError(res, 400, '缺少查询条件 where')
        const nextWhere = normalizeLayerWhere(data.where)
        try {
          // 先在内存里按新条件查询；查询失败时下面的替换不会执行，原图层保持不变 / Query in memory with the new condition first; if that fails the replacement below never runs and the layer stays untouched
          const fresh = await api.datasources.queryToLayer(src.sourceId, src.table, {
            ...(nextWhere ? { where: nextWhere } : {}),
            ...(src.geometryColumn ? { geometryColumn: src.geometryColumn } : {}),
            ...(src.sridOverride ? { sridOverride: src.sridOverride } : {}),
            layerName: layer.name,
          })
          const staleTable = layer.duckTable
          replaceLayerData(layer, fresh.layer)
          if (nextWhere) layer.where = nextWhere
          else delete layer.where
          // 行号随数据变化：释放该图层已有的选中 / Row indices change with the data: release this layer's existing selection
          clearLayerSelectionTokens(state, id)
          // 释放旧的 DuckDB 内存表，并清掉该图层的 Arrow 缓存 / Drop the stale DuckDB in-memory table and clear this layer's Arrow cache
          api.dropLayerResources({ id, duckTable: staleTable } as GisLayer)
          layer.rev += 1
          const truncated = fresh.truncated === true
          return void json(res, {
            ok: true,
            layerId: id,
            where: layer.where ?? DEFAULT_LAYER_WHERE,
            rowCount: fresh.rowCount,
            featureCount: layer.featureCount,
            truncated,
            message: truncated
              ? `已按新的查询条件重新加载，匹配 ${fresh.rowCount} 行，已达到单表加载上限`
              : `已按新的查询条件重新加载，共 ${fresh.rowCount} 行`,
          })
        } catch (err) {
          return void jsonError(res, 400, `重新加载图层失败：${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (action === 'remove') {
        // 联动释放被移除图层引用的外部资源（DuckDB 内存表 DROP，否则右键删除会漏内存）。 / Release external resources held by the removed layer (DROP its DuckDB table, otherwise context-menu deletes leak memory).
        api.dropLayerResources(layer)
        if (id === 'dataset') {
          // 移除基础数据集层 = 清除当前数据集（含地图上的点/要素），result 层保留。 / Removing the base dataset layer clears the current dataset (including its points/features on the map); the result layer stays.
          state.dataset = null
          state.layers = state.layers.filter((l) => l.id !== 'dataset')
        } else {
          state.layers = state.layers.filter((l) => l.id !== id)
        }
        return void json(res, { ok: true, layerId: id, message: `已移除图层 ${id}` })
      }
      if (action === 'toggle' || action === 'set-visible') {
        const visible = action === 'toggle' ? !layer.visible : data.visible === true
        layer.visible = visible
        return void json(res, { ok: true, layerId: id, visible, message: `图层 ${id} ${visible ? '已显示' : '已隐藏'}` })
      }
      if (action === 'move') {
        // 调整叠放顺序：数组末尾 = 地图最上层。纯展示变更，不 bump rev、不重拉数据。 / Reorder stacking: end of the array = top of the map. Display-only: no rev bump, no data refetch.
        const toIndex = typeof data.toIndex === 'number' ? data.toIndex : Number.NaN
        if (!Number.isFinite(toIndex)) return void jsonError(res, 400, 'move 需要 toIndex（数字）')
        state.layers = moveLayerTo(state.layers, id, toIndex)
        return void json(res, {
          ok: true,
          layerId: id,
          order: state.layers.map((l) => l.id),
          message: `图层 ${id} 已移动到从下往上第 ${state.layers.findIndex((l) => l.id === id) + 1} 层`,
        })
      }
      if (action === 'set-style') {
        if (layer.mode === 'tile') return void jsonError(res, 400, '瓦片图层不支持该属性更新（请使用图层属性面板调整子图层与透明度）')
        // 地图样式纯展示变更：原地更新 visualStyle 与兼容字段（color/fillColor/pointStrokeWidth），不 bump rev。 / Map style is display-only: update visualStyle and legacy fields (color/fillColor/pointStrokeWidth) in place without bumping rev.
        if (data.visualStyle === null) {
          delete layer.visualStyle
          return void json(res, { ok: true, layerId: id, visualStyle: null, message: `图层 ${id} 已重置为默认样式` })
        }
        const style = sanitizeVisualStyle(data.visualStyle, {
          strokeColor: layer.color,
          fillColor: layer.fillColor ?? layer.color,
          strokeWidth: layer.pointStrokeWidth,
          labelField: layer.visualStyle?.labelField,
        })
        if (!style) return void jsonError(res, 400, 'set-style 需要合法的 visualStyle 对象')
        layer.visualStyle = style
        layer.color = style.strokeColor
        layer.fillColor = style.fillColor
        layer.pointStrokeWidth = style.strokeWidth
        if (data.clearThematic === true && layer.thematic) {
          delete layer.thematic
        }
        return void json(res, { ok: true, layerId: id, visualStyle: style, message: `图层 ${id} 样式已更新` })
      }
      if (action === 'set-thematic') {
        if (layer.mode === 'tile') return void jsonError(res, 400, '瓦片图层不支持分级色彩')
        // 分级色彩（单一符号 ↔ 分级色彩切换、切字段/方法/分类数/色带/反转色带/单级改色），纯展示变更，不 bump rev。 / Graduated colors (toggle single-symbol <-> graduated; change field/method/class count/ramp/reverse/single-class color): display-only, no rev bump.
        if (data.thematic === null) {
          delete layer.thematic
          return void json(res, { ok: true, layerId: id, thematic: null, message: `图层 ${id} 已切换回单一符号` })
        }
        const field = typeof data.field === 'string' ? data.field.trim() : ''
        if (!field) return void jsonError(res, 400, '分级色彩需要指定数值字段 field')
        const rawMethod = typeof data.method === 'string' ? data.method : 'jenks'
        const method: ClassifyMethod =
          rawMethod === 'quantile' || rawMethod === 'equal' || rawMethod === 'jenks'
            ? rawMethod
            : 'jenks'
        const rawClasses = typeof data.classes === 'number' && Number.isFinite(data.classes)
          ? Math.max(2, Math.min(12, Math.round(data.classes)))
          : 5
        const ramp = typeof data.ramp === 'string' && data.ramp.trim() ? data.ramp.trim() : 'ylorrd'
        const reversed = data.reversed === true
        const customColors = Array.isArray(data.colors)
          ? data.colors.map((c) => normalizeHexColor(c, '')).filter((c) => c.length === 7)
          : undefined

        // 快捷路径：仅对当前已分好的某一级/所有级重改填充颜色，保留既有断点免重算 Jenks / Fast path: recolor one class or all current classes only, reusing existing breaks so Jenks is not recomputed
        if (
          customColors
          && layer.thematic
          && layer.thematic.field === field
          && layer.thematic.method === method
          && layer.thematic.colors.length === customColors.length
        ) {
          layer.thematic = {
            ...layer.thematic,
            colors: customColors,
            ramp,
            ...(reversed ? { reversed: true } : { reversed: undefined }),
          }
          return void json(res, { ok: true, layerId: id, thematic: layer.thematic, message: `图层 ${id} 分级颜色已更新` })
        }

        const built = buildThematic(layer.geojson, {
          field,
          method,
          classes: rawClasses,
          ramp,
          reversed,
          ...(customColors && customColors.length > 0 ? { colors: customColors } : {}),
        })
        if (!built.ok) return void jsonError(res, 400, built.message)
        // 保留用户选中的连续色带 ID（即使传了 customColors，仍记录基线 ramp 以便 UI 回显） / Keep the user-selected continuous ramp ID (record the baseline ramp even when customColors is passed, so the UI can echo it)
        layer.thematic = { ...built.spec, ramp, ...(reversed ? { reversed: true } : {}) }
        return void json(res, {
          ok: true,
          layerId: id,
          thematic: layer.thematic,
          counts: built.counts,
          labels: built.labels,
          message: `图层 ${id} 已启用分级色彩`,
        })
      }
      if (action === 'set-chart') {
        if (layer.mode === 'tile') return void jsonError(res, 400, '瓦片图层不支持图表符号')
        // 叠加图表符号（饼形 / 条形），纯展示变更，不 bump rev。 / Overlay chart symbols (pie / bar): display-only change, no rev bump.
        if (data.chartSymbol === null) {
          delete layer.chartSymbol
          return void json(res, { ok: true, layerId: id, chartSymbol: null, message: `图层 ${id} 已移除图表符号` })
        }
        const chart = sanitizeChartSymbol(data.chartSymbol)
        if (!chart) return void jsonError(res, 400, 'set-chart 需要合法的 chartSymbol 对象')
        layer.chartSymbol = chart
        return void json(res, { ok: true, layerId: id, chartSymbol: chart, message: `图层 ${id} 图表符号已更新` })
      }
      return void jsonError(res, 400, `未知操作 ${action}`)
      })
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        return void jsonErrorWithDetails(res, 409, err.message, err.code, {
          expectedRev: err.expectedRev,
          currentRev: err.currentRev,
        })
      }
      if (err instanceof CommitQueueError) {
        return void jsonError(res, err.status, err.message, err.code)
      }
      return void jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleImport: RouteHandler = (req, res, url, _pathname, sessionId, state, api) => {
  // 导入文件为新图层（base64 上传 ≤32MB；支持新格式管线与旧格式兼容；runId 二次提交选层不重传 data）。
  return void (async () => {
    const startedAt = performance.now()
    try {
      let raw: string
      try {
        raw = await readBody(req, MAX_IMPORT_BODY)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (/过大|too large/i.test(msg)) {
          return void jsonError(res, 400, uploadLimitGuide('该文件'), 'FILE_TOO_LARGE')
        }
        return void jsonError(res, 400, msg)
      }
      const data = JSON.parse(raw) as {
        name?: unknown; data?: unknown; sheet?: unknown; geometryMode?: unknown; mode?: unknown
        runId?: unknown; layers?: unknown; layer?: unknown; sourceCrs?: unknown; clientCwd?: unknown
      }
      const clientCwd = headerString(req, 'x-webgis-cwd')
        || url.searchParams.get('cwd')?.trim()
        || (typeof data.clientCwd === 'string' && data.clientCwd.trim() ? data.clientCwd.trim() : undefined)
      const sessionKey = sessionKeyOf(sessionId)
      const engine = getDuckDb()
      const threshold = multiLayerThresholdOf(api)
      const runId = typeof data.runId === 'string' ? data.runId.trim() : ''
      const layerParam = typeof data.layer === 'string' && data.layer.trim() ? data.layer.trim() : undefined
      const layersParam = Array.isArray(data.layers)
        ? data.layers.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : undefined
      const sourceCrs = typeof data.sourceCrs === 'string' && data.sourceCrs.trim() ? data.sourceCrs.trim() : undefined

      // 选层阶段二次提交：按 runId 取计划加载（不重传 data）
      if (runId) {
        const plan = getPlan(runId, sessionKey)
        await verifyPlanSource(plan)
        await respondWithFormatPlan({
          res, state, api, sessionId, plan,
          ...(layerParam ? { layer: layerParam } : {}),
          ...(layersParam ? { layers: layersParam } : {}),
          ...(sourceCrs ? { sourceCrs } : {}),
        })
        return
      }

      const name = typeof data.name === 'string' && data.name ? data.name : 'import'
      const b64 = typeof data.data === 'string' ? data.data : ''
      if (!b64) return void jsonError(res, 400, '缺少文件内容 data')
      const buf = Buffer.from(b64, 'base64')
      if (buf.byteLength > MAX_BROWSER_UPLOAD_BYTES) {
        return void jsonError(res, 400, uploadLimitGuide(name.replace(/[\\/:*?"<>|]/g, '_'), buf.byteLength), 'FILE_TOO_LARGE')
      }
      const cleanName = name.replace(/[\\/:*?"<>|]/g, '_')
      const amapKey = api.effectiveAmap().key

      // 旧版 .duckmap / .duckmap.zip 彻底不再支持；非打包 .rgis / .rgisx 打开暂不再兼容
      if (isLegacyDuckmapFileName(cleanName) || (/\.zip$/i.test(cleanName) && isLegacyDuckmapZipBuffer(buf))) {
        return void jsonError(res, 400, LEGACY_DMAP_UNSUPPORTED_MESSAGE, 'LEGACY_FORMAT_UNSUPPORTED')
      }
      if (isUnsupportedRgisFileName(cleanName)) {
        return void jsonError(res, 400, RGIS_OPEN_UNSUPPORTED_MESSAGE, 'RGIS_FORMAT_UNSUPPORTED')
      }

      // 新版地图文件（.dmap / .dmapkg / 内含 .dmap 的 .zip 或标准 MapLibre Style JSON v8）
      if (
        isDmapFileName(cleanName) ||
        isDmapKgFileName(cleanName) ||
        (/\.zip$/i.test(cleanName) && isDmapKgBuffer(buf)) ||
        (/\.json$/i.test(cleanName) && isDmapJsonBuffer(buf))
      ) {
        const importMode: RgisImportMode = data.mode === 'merge' ? 'merge' : 'replace'
        const parsed = await parseDmapProject(buf, { fileName: cleanName })
        const applied = await applyDmapProjectToState(parsed, state, sessionId, importMode, {
          seqs: api.seqs,
          dropLayerResources: api.dropLayerResources,
          servicesFile: api.servicesFile,
          bumpActivateGis: api.bumpActivateGis,
          ingestBig: ingestBigGeojson,
          fileName: cleanName,
        })
        let restoredMessages: { status: string; path: string; entries: number; reason?: string } | null = null
        if (importMode === 'replace' && parsed.messagesSidecarText) {
          const embeddedRef = `${cleanName}#embedded.dmap.logs/messages.json`
          const restored = restoreMessagesFromText(api.messages, sessionId, parsed.messagesSidecarText, embeddedRef, {
            projectName: parsed.projectName,
          })
          restoredMessages = {
            status: restored.status,
            path: restored.path,
            entries: restored.entries,
            ...(restored.status === 'invalid' ? { reason: restored.reason } : {}),
          }
          if (restored.status === 'invalid') {
            api.messages?.record(sessionId, {
              category: 'warning',
              title: '内嵌消息日志无效，已忽略',
              detail: `${restored.path}\n${restored.reason}`,
              source: restored.path,
              sourceKind: 'system',
              code: 'MESSAGES_LOG_INVALID',
            })
          }
        }
        api.messages?.record(sessionId, {
          category: 'info',
          title: `已打开地图：${applied.mapName}`,
          detail: applied.message,
          source: '/webgis/import',
          sourceKind: 'route',
          code: 'PROJECT_OPENED',
          durationMs: performance.now() - startedAt,
          request: 'POST /webgis/import',
        })
        let workspace: Awaited<ReturnType<NonNullable<RouteApi['bindProjectToWorkspace']>>> | undefined
        if (importMode === 'replace' && api.bindProjectToWorkspace) {
          workspace = await api.bindProjectToWorkspace(sessionId, {
            ...(clientCwd ? { clientCwd } : {}),
          })
        }
        return void json(res, {
          ok: true,
          kind: 'project',
          projectFormat: parsed.sourceFormat,
          ...applied,
          ...(restoredMessages ? { restoredMessages } : {}),
          referencePrompt: state.referencePrompt,
          projectPath: state.projectPath ?? null,
          autoSave: state.autoSave ?? null,
          ...(workspace ? { workspace } : {}),
        })
      }

      // RustGIS 便携包（.rgispkg 或内含 .rgis 的工程压缩包 .zip）：只读打开，不绑定原压缩包覆写
      if (/\.rgispkg$/i.test(cleanName) || (/\.zip$/i.test(cleanName) && isRgisZipBuffer(buf))) {
        const importMode: RgisImportMode = data.mode === 'merge' ? 'merge' : 'replace'
        const parsed = await parseRgisProject(buf, { amapKey })
        state.referencePrompt = buildSessionReferencePrompt(
          parsed.dsh,
          sessionId,
          api.seqs.referenceSeq + 1,
        )
        if (state.referencePrompt) api.seqs.referenceSeq += 1
        const applied = await applyRgisProjectToState(parsed, state, sessionId, importMode, {
          seqs: api.seqs,
          dropLayerResources: api.dropLayerResources,
          servicesFile: api.servicesFile,
          bumpActivateGis: api.bumpActivateGis,
          ingestBig: ingestBigGeojson,
          fileName: cleanName,
        })
        if (importMode === 'replace') {
          state.projectPath = null
          state.projectFormat = null
        }
        api.messages?.record(sessionId, {
          category: 'info',
          title: `已打开地图：${applied.mapName}`,
          detail: applied.message,
          source: '/webgis/import',
          sourceKind: 'route',
          code: 'PROJECT_OPENED',
          durationMs: performance.now() - startedAt,
          request: 'POST /webgis/import',
        })
        let workspace: Awaited<ReturnType<NonNullable<RouteApi['bindProjectToWorkspace']>>> | undefined
        if (importMode === 'replace' && api.bindProjectToWorkspace) {
          workspace = await api.bindProjectToWorkspace(sessionId, {
            ...(clientCwd ? { clientCwd } : {}),
          })
        }
        return void json(res, {
          ok: true,
          kind: 'project',
          projectFormat: 'rgispkg',
          ...applied,
          referencePrompt: state.referencePrompt,
          projectPath: state.projectPath ?? null,
          autoSave: state.autoSave ?? null,
          ...(workspace ? { workspace } : {}),
        })
      }

      // 新格式统一管线：写入 plan-store 临时目录 → sniff 内容优先 → inspect（>阈值返回 needs_selection + runId）
      const prep = prepareUploadTemp(cleanName)
      let sniffedRegistry = false
      try {
        await writeFile(prep.filePath, buf)
        const sn = await sniffFile(prep.filePath, prep.fileName)
        sniffedRegistry = isRegistryFormat(sn.format)
      } catch {
        sniffedRegistry = false
      }
      if (sniffedRegistry) {
        let info
        try {
          info = await inspectSource(engine, prep.filePath, {
            runId: prep.runId,
            tempDir: prep.tempDir,
            fileName: prep.fileName,
            displayPath: cleanName,
            threshold,
            sessionKey,
            persistPlan: true,
            sourceKind: 'upload',
            sizeBytes: buf.byteLength,
          })
        } catch (err) {
          await rm(prep.tempDir, { recursive: true, force: true }).catch(() => {})
          throw err
        }
        await respondWithFormatPlan({
          res, state, api, sessionId, plan: info.plan!,
          ...(layerParam ? { layer: layerParam } : {}),
          ...(layersParam ? { layers: layersParam } : {}),
          ...(sourceCrs ? { sourceCrs } : {}),
        })
        return
      }
      await rm(prep.tempDir, { recursive: true, force: true }).catch(() => {})

      // ---- 旧格式兼容路径（zip/shp/csv/xlsx/xls/geojson/json） ---- / Legacy format path
      const ext = cleanName.toLowerCase().match(/\.(zip|shp|csv|xlsx|xls|geojson|json)$/)?.[1] ?? null
      const geometryMode: AutoGeometryMode =
        data.geometryMode === 'point' || data.geometryMode === 'polygon' ? data.geometryMode : 'auto'
      const sheetOpt = typeof data.sheet === 'string' || typeof data.sheet === 'number' ? data.sheet : undefined

      let geojson: GeoJson
      let note = ''
      let sheetSuffix = ''
      let suggestedMode: 'trips' | undefined
      if (ext === 'zip' || ext === 'shp') {
        geojson = await parseShapefileBuffer(buf, ext)
      } else if (ext === 'xlsx' || ext === 'xls') {
        const xl = await loadXlsxBuffer(buf, { amapKey, sheet: sheetOpt, geometryMode })
        geojson = xl.geojson
        note = xl.note
        if (xl.sheets.length > 1) sheetSuffix = `-${xl.sheetName}`
      } else if (ext === 'csv') {
        const csvRes = await loadCsvTextAsync(buf.toString('utf8'), { amapKey, geometryMode })
        geojson = csvRes.geojson
        note = csvRes.note
      } else {
        const parsedJson = JSON.parse(stripBom(buf.toString('utf8'))) as unknown
        const tripsFc = tryParseDeckTripsJson(parsedJson)
        if (tripsFc) {
          geojson = tripsFc
          suggestedMode = 'trips'
          note = 'Deck.gl Trips 轨迹数据'
        } else {
          geojson = normalizeFC(parsedJson as never) as unknown as GeoJson
        }
      }
      const baseName = (cleanName.replace(/\.(zip|shp|csv|xlsx|xls|geojson|json)$/i, '') || 'import') + sheetSuffix
      let big: IngestBigResult | null = null
      try { big = await ingestBigGeojson(geojson as unknown as FeatureCollection) } catch { big = null }
      const layer = makeResultLayer({
        id: `import_${++api.seqs.importSeq}`,
        name: baseName,
        geojson: big?.geojson ?? geojson,
        source: 'import',
        ...(suggestedMode ? { mode: suggestedMode } : {}),
        ...(big
          ? {
              duckTable: big.duckTable,
              duckGeom: big.duckGeom,
              totalCount: big.totalCount,
              families: big.families,
              fullBbox: big.fullBbox,
            }
          : {}),
      })
      state.layers = appendLayer(state.layers, layer)
      api.bumpActivateGis(sessionId)
      json(res, {
        ok: true,
        status: 'loaded',
        layerId: layer.id,
        name: layer.name,
        featureCount: layer.featureCount,
        bbox: layer.bbox,
        note,
        message: `导入 ${baseName} 完成：${layer.featureCount} 个要素${note ? `（${note}）` : ''}${big ? `（共 ${big.totalCount}，走 DuckDB arrow）` : ''}`,
      })
    } catch (err) {
      return sendFormatError(res, err)
    }
  })()
}

/** 解析会话工作区下的相对/绝对文件路径（供对话内文件右键「用 GIS 窗口打开」或路径拖拽直读）。 / Resolve a relative or absolute file path under the session workspace (for "Open in GIS window" on chat files, or a directly dropped path). */
async function resolveSessionFilePath(
  rawPath: string,
  sessionId: string | undefined,
  api: RouteApi,
): Promise<string> {
  const cleaned = normalizeLocalPathInput(rawPath)
  if (!cleaned) throw new Error('文件路径为空')
  if (isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned)) {
    if (!existsSync(cleaned)) throw new Error(`文件不存在：${cleaned}`)
    return cleaned
  }
  // 尝试从 DSH 会话工作目录解析相对路径 / Try resolving the relative path from the DSH session working directory
  const workDir = await api.runtime.workspace.resolveWorkdir(sessionId)
  if (workDir) {
    const candidate = resolvePath(workDir, cleaned)
    if (existsSync(candidate)) return candidate
  }
  const fromCwd = resolvePath(process.cwd(), cleaned)
  if (existsSync(fromCwd)) return fromCwd
  throw new Error(`找不到本地文件：${cleaned}`)
}

/** 本地路径地图工程格式（内容优先识别，扩展名仅作兜底；v0.4 暂不兼容纯 .rgis 打开）。 */
type LocalProjectFormat = 'dmap' | 'dmapkg' | 'rgispkg'

function projectFormatFromFileName(filePath: string): LocalProjectFormat | null {
  if (isDmapKgFileName(filePath)) return 'dmapkg'
  if (isDmapFileName(filePath)) return 'dmap'
  if (/\.rgispkg$/i.test(filePath)) return 'rgispkg'
  return null
}

/**
 * 按文件内容识别地图工程格式，扩展名仅作兜底。
 * 旧 `.duckmap` / `.duckmap.zip` 直接拒绝；非打包 `.rgis` / `.rgisx` 暂不兼容打开。
 */
async function detectLocalProjectFormat(filePath: string, bytes: Buffer): Promise<LocalProjectFormat | null> {
  if (isLegacyDuckmapFileName(filePath)) {
    throw new DmapExportError('LEGACY_FORMAT_UNSUPPORTED', LEGACY_DMAP_UNSUPPORTED_MESSAGE)
  }
  if (isUnsupportedRgisFileName(filePath)) {
    throw new DmapExportError('RGIS_FORMAT_UNSUPPORTED', RGIS_OPEN_UNSUPPORTED_MESSAGE)
  }
  const u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (u8.byteLength >= 4 && u8[0] === 0x50 && u8[1] === 0x4b) {
    if (isLegacyDuckmapZipBuffer(u8)) {
      throw new DmapExportError('LEGACY_FORMAT_UNSUPPORTED', LEGACY_DMAP_UNSUPPORTED_MESSAGE)
    }
    if (isDmapKgBuffer(u8)) return 'dmapkg'
    if (isRgisZipBuffer(u8)) return 'rgispkg'
    return projectFormatFromFileName(filePath)
  }
  const headBytes = u8.subarray(0, Math.min(u8.byteLength, 64 * 1024))
  const head = stripBom(new TextDecoder('utf-8', { fatal: false }).decode(headBytes)).trimStart()
  if (head.startsWith('{')) {
    // 非打包 RustGIS Format 2 JSON：v0.4 打开暂不再兼容
    if (/"format"\s*:\s*\d+/.test(head) && (/"requires"\s*:/.test(head) || /"maps"\s*:\s*\[/.test(head))) {
      throw new DmapExportError('RGIS_FORMAT_UNSUPPORTED', RGIS_OPEN_UNSUPPORTED_MESSAGE)
    }
    if (/"requires"\s*:/.test(head) && /"maps"\s*:\s*\[/.test(head)) {
      throw new DmapExportError('RGIS_FORMAT_UNSUPPORTED', RGIS_OPEN_UNSUPPORTED_MESSAGE)
    }
    // 新版 .dmap / 标准 MapLibre Style Spec v8
    if (/"version"\s*:\s*8\b/.test(head) && (/"sources"\s*:/.test(head) || /"duckmap"\s*:/.test(head) || /"layers"\s*:/.test(head))) return 'dmap'
  }
  return projectFormatFromFileName(filePath)
}

/** 将本地解析好的 `.dmap` / `.dmapkg` 工程应用到会话态，恢复消息日志并记录事件。 */
async function applyLocalDmapParsed(opts: {
  parsed: Awaited<ReturnType<typeof parseDmapProject>>
  resolved: string
  mode: unknown
  state: WebgisState
  sessionId: string | undefined
  api: RouteApi
  startedAt: number
  routePath: string
  clientCwd?: string
}): Promise<Record<string, unknown>> {
  const { parsed, resolved, state, sessionId, api, startedAt, routePath, clientCwd } = opts
  const importMode: RgisImportMode = opts.mode === 'merge' ? 'merge' : 'replace'
  const applied = await applyDmapProjectToState(parsed, state, sessionId, importMode, {
    seqs: api.seqs,
    dropLayerResources: api.dropLayerResources,
    servicesFile: api.servicesFile,
    bumpActivateGis: api.bumpActivateGis,
    ingestBig: ingestBigGeojson,
    fileName: resolved,
    resolvedProjectPath: resolved,
  })
  let restoredMessages: { status: string; path: string; entries: number; reason?: string } | null = null
  if (importMode === 'replace') {
    let restored: Awaited<ReturnType<typeof restoreMessagesFromSidecar>> | null = null
    if (parsed.messagesSidecarText) {
      const embeddedRef = `${resolved}#embedded.dmap.logs/messages.json`
      restored = restoreMessagesFromText(api.messages, sessionId, parsed.messagesSidecarText, embeddedRef, {
        projectName: parsed.projectName,
      })
    } else if (isDmapFileName(resolved)) {
      restored = await restoreMessagesFromSidecar(api.messages, sessionId, resolved)
    }
    if (restored && restored.status !== 'missing') {
      restoredMessages = {
        status: restored.status,
        path: restored.path,
        entries: restored.entries,
        ...(restored.status === 'invalid' ? { reason: restored.reason } : {}),
      }
      if (restored.status === 'invalid') {
        api.messages?.record(sessionId, {
          category: 'warning',
          title: '消息日志文件无效，已忽略',
          detail: `${restored.path}\n${restored.reason}`,
          source: restored.path,
          sourceKind: 'system',
          code: 'MESSAGES_LOG_INVALID',
        })
      }
    }
  }
  api.messages?.record(sessionId, {
    category: 'info',
    title: `已打开地图：${state.mapName ?? applied.mapName}`,
    detail: applied.message,
    source: routePath,
    sourceKind: 'route',
    code: 'PROJECT_OPENED',
    durationMs: performance.now() - startedAt,
    request: `POST ${routePath}`,
  })
  let workspace: Awaited<ReturnType<NonNullable<RouteApi['bindProjectToWorkspace']>>> | undefined
  if (importMode === 'replace' && api.bindProjectToWorkspace) {
    workspace = await api.bindProjectToWorkspace(sessionId, {
      ...(clientCwd ? { clientCwd } : {}),
      sourcePath: resolved,
    })
  }
  return {
    ok: true,
    kind: 'project',
    projectFormat: parsed.sourceFormat,
    ...applied,
    ...(restoredMessages ? { restoredMessages } : {}),
    referencePrompt: state.referencePrompt,
    projectPath: state.projectPath ?? null,
    autoSave: state.autoSave ?? null,
    ...(workspace ? { workspace } : {}),
  }
}

/** 将本地路径读到的地图工程字节应用到会话态，并记录消息中心事件。 */
async function applyLocalProjectFromBytes(opts: {
  format: LocalProjectFormat
  bytes: Buffer
  resolved: string
  mode: unknown
  state: WebgisState
  sessionId: string | undefined
  api: RouteApi
  startedAt: number
  routePath: string
  clientCwd?: string
}): Promise<Record<string, unknown>> {
  const { format, bytes, resolved, state, sessionId, api, startedAt, routePath, clientCwd } = opts
  if (format === 'dmap' || format === 'dmapkg') {
    const parsed = await parseDmapProject(bytes, {
      baseDir: dirname(resolved),
      fileName: resolved,
    })
    return applyLocalDmapParsed({ ...opts, parsed })
  }

  const importMode: RgisImportMode = opts.mode === 'merge' ? 'merge' : 'replace'
  const parsed = await parseRgisProject(bytes, {
    baseDir: dirname(resolved),
    amapKey: api.effectiveAmap().key,
  })
  state.referencePrompt = buildSessionReferencePrompt(
    parsed.dsh,
    sessionId,
    api.seqs.referenceSeq + 1,
  )
  if (state.referencePrompt) api.seqs.referenceSeq += 1
  const applied = await applyRgisProjectToState(parsed, state, sessionId, importMode, {
    seqs: api.seqs,
    dropLayerResources: api.dropLayerResources,
    servicesFile: api.servicesFile,
    bumpActivateGis: api.bumpActivateGis,
    ingestBig: ingestBigGeojson,
    fileName: resolved,
  })
  if (importMode === 'replace') {
    // .rgispkg 只读打开，不绑定原压缩包路径；后续编辑自动保存到工作区 .dmap
    state.projectPath = null
    state.projectFormat = null
  }
  api.messages?.record(sessionId, {
    category: 'info',
    title: `已打开地图：${state.mapName ?? applied.projectName}`,
    detail: applied.message,
    source: routePath,
    sourceKind: 'route',
    code: 'PROJECT_OPENED',
    durationMs: performance.now() - startedAt,
    request: `POST ${routePath}`,
  })
  let workspace: Awaited<ReturnType<NonNullable<RouteApi['bindProjectToWorkspace']>>> | undefined
  if (importMode === 'replace' && api.bindProjectToWorkspace) {
    workspace = await api.bindProjectToWorkspace(sessionId, {
      ...(clientCwd ? { clientCwd } : {}),
      sourcePath: resolved,
    })
  }
  return {
    ok: true,
    kind: 'project',
    projectFormat: 'rgispkg',
    ...applied,
    referencePrompt: state.referencePrompt,
    projectPath: state.projectPath ?? null,
    autoSave: state.autoSave ?? null,
    ...(workspace ? { workspace } : {}),
  }
}

export const handleLoadMapLocal: RouteHandler = (req, res, url, _pathname, sessionId, state, api) => {
  return void (async () => {
    const startedAt = performance.now()
    try {
      let raw: string
      try {
        raw = await readBody(req, 64 * 1024)
      } catch (e) {
        return void jsonError(res, 400, e instanceof Error ? e.message : '请求体无效')
      }
      let data: { path?: unknown; mode?: unknown; clientCwd?: unknown }
      try {
        data = JSON.parse(raw) as { path?: unknown; mode?: unknown; clientCwd?: unknown }
      } catch {
        return void jsonError(res, 400, '请求体不是合法的 JSON')
      }
      const clientCwd = headerString(req, 'x-webgis-cwd')
        || url.searchParams.get('cwd')?.trim()
        || (typeof data.clientCwd === 'string' && data.clientCwd.trim() ? data.clientCwd.trim() : undefined)
      const inputPath = typeof data.path === 'string' ? data.path.trim() : ''
      if (!inputPath) return void jsonError(res, 400, '缺少地图文件路径 path')
      const resolved = await resolveSessionFilePath(inputPath, sessionId, api)
      if (isLegacyDuckmapFileName(resolved)) {
        throw new DmapExportError('LEGACY_FORMAT_UNSUPPORTED', LEGACY_DMAP_UNSUPPORTED_MESSAGE)
      }
      if (isUnsupportedRgisFileName(resolved)) {
        throw new DmapExportError('RGIS_FORMAT_UNSUPPORTED', RGIS_OPEN_UNSUPPORTED_MESSAGE)
      }
      const info = await stat(resolved)
      if (!info.isFile()) return void jsonError(res, 400, `地图工程必须是单个文件：${resolved}`)

      // `.dmapkg` 无整包大小上限：直接按中央目录按需解压，不整体读入内存
      if (isDmapKgFileName(resolved)) {
        const parsed = await parseDmapProjectFromPath(resolved)
        const body = await applyLocalDmapParsed({
          parsed,
          resolved,
          mode: data.mode,
          state,
          sessionId,
          api,
          startedAt,
          routePath: '/webgis/load-map-local',
          ...(clientCwd ? { clientCwd } : {}),
        })
        return void json(res, body)
      }

      if (isDmapFileName(resolved) && info.size > DMAP_FILE_MAX_BYTES) {
        throw new DmapExportError(
          'DMAP_FILE_TOO_LARGE',
          `.dmap 文件过大（${Math.round(info.size / 1024 / 1024)} MiB，上限 32 MiB），请改用 .dmapkg`,
        )
      }
      const maxBytes = 256 * 1024 * 1024
      if (info.size > maxBytes) {
        return void jsonError(res, 400, `工程文件过大（${Math.round(info.size / 1024 / 1024)} MiB，上限 256 MiB）`)
      }
      const bytes = await readFile(resolved)
      const format = await detectLocalProjectFormat(resolved, bytes)
      if (!format) {
        return void jsonError(
          res,
          400,
          `无法识别地图工程格式：${basename(resolved)}（支持 .dmap / .dmapkg / .rgispkg 或标准 MapLibre Style v8 JSON；旧 .duckmap 与纯 .rgis 暂不支持）`,
        )
      }
      const body = await applyLocalProjectFromBytes({
        format,
        bytes,
        resolved,
        mode: data.mode,
        state,
        sessionId,
        api,
        startedAt,
        routePath: '/webgis/load-map-local',
        ...(clientCwd ? { clientCwd } : {}),
      })
      return void json(res, body)
    } catch (err) {
      return sendFormatError(res, err)
    }
  })()
}

export const handleLoadLocal: RouteHandler = (req, res, url, _pathname, sessionId, state, api) => {
  // 对话内文件直接按宿主机路径加载上图（统一 formats 管道 + 旧格式兼容；支持 runId 选层、workspaceOnly、.gdb 目录）。
  return void (async () => {
    const startedAt = performance.now()
    try {
      let raw: string
      try {
        raw = await readBody(req, 64 * 1024)
      } catch (e) {
        return void jsonError(res, 400, e instanceof Error ? e.message : '请求体无效')
      }
      const data = JSON.parse(raw) as {
        path?: unknown; sheet?: unknown; geometryMode?: unknown; mode?: unknown; workspaceOnly?: unknown
        runId?: unknown; layers?: unknown; layer?: unknown; sourceCrs?: unknown; clientCwd?: unknown
      }
      const clientCwd = headerString(req, 'x-webgis-cwd')
        || url.searchParams.get('cwd')?.trim()
        || (typeof data.clientCwd === 'string' && data.clientCwd.trim() ? data.clientCwd.trim() : undefined)
      const sessionKey = sessionKeyOf(sessionId)
      const engine = getDuckDb()
      const threshold = multiLayerThresholdOf(api)
      const runId = typeof data.runId === 'string' ? data.runId.trim() : ''
      const layerParam = typeof data.layer === 'string' && data.layer.trim() ? data.layer.trim() : undefined
      const layersParam = Array.isArray(data.layers)
        ? data.layers.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : undefined
      const sourceCrs = typeof data.sourceCrs === 'string' && data.sourceCrs.trim() ? data.sourceCrs.trim() : undefined

      if (runId) {
        const plan = getPlan(runId, sessionKey)
        await verifyPlanSource(plan)
        await respondWithFormatPlan({
          res, state, api, sessionId, plan,
          ...(layerParam ? { layer: layerParam } : {}),
          ...(layersParam ? { layers: layersParam } : {}),
          ...(sourceCrs ? { sourceCrs } : {}),
        })
        return
      }

      const inputPath = typeof data.path === 'string' ? data.path.trim() : ''
      if (!inputPath) return void jsonError(res, 400, '缺少文件路径 path')
      const resolved = await resolveSessionFilePath(inputPath, sessionId, api)
      let workDir: string | null = null
      if (data.workspaceOnly === true) {
        workDir = (await api.runtime.workspace.resolveWorkdir(sessionId, clientCwd)) ?? null
        if (!workDir || !(await isRealPathInsideWorkspace(workDir, resolved))) {
          return void jsonError(res, 403, '仅允许加载当前工作区内的文件', 'PATH_OUTSIDE_WORKSPACE')
        }
      }

      // 旧版 .duckmap / .duckmap.zip 与非打包 .rgis / .rgisx 拒绝
      if (isLegacyDuckmapFileName(resolved)) {
        throw new DmapExportError('LEGACY_FORMAT_UNSUPPORTED', LEGACY_DMAP_UNSUPPORTED_MESSAGE)
      }
      if (isUnsupportedRgisFileName(resolved)) {
        throw new DmapExportError('RGIS_FORMAT_UNSUPPORTED', RGIS_OPEN_UNSUPPORTED_MESSAGE)
      }

      // `.dmapkg` 本地工程（无整包大小上限）：流式按需解压并打开
      if (isDmapKgFileName(resolved)) {
        const parsed = await parseDmapProjectFromPath(resolved)
        const body = await applyLocalDmapParsed({
          parsed,
          resolved,
          mode: data.mode,
          state,
          sessionId,
          api,
          startedAt,
          routePath: '/webgis/load-local',
          ...(clientCwd ? { clientCwd } : {}),
        })
        return void json(res, body)
      }

      // 本地工程文件（.dmap / .rgispkg / .zip / MapLibre Style .json，内容优先识别）
      let localBytesForProbe: Buffer | null = null
      if (isDmapFileName(resolved) || /\.rgispkg$/i.test(resolved) || /\.zip$/i.test(resolved) || /\.json$/i.test(resolved)) {
        const probeStat = await stat(resolved)
        if (isDmapFileName(resolved) && probeStat.isFile() && probeStat.size > DMAP_FILE_MAX_BYTES) {
          throw new DmapExportError('DMAP_FILE_TOO_LARGE', `.dmap 文件过大（${Math.round(probeStat.size / 1024 / 1024)} MiB，上限 32 MiB），请改用 .dmapkg`)
        }
        if (probeStat.isFile() && probeStat.size <= 32 * 1024 * 1024) {
          localBytesForProbe = await readFile(resolved)
        } else if (!/\.json$/i.test(resolved) && probeStat.isFile()) {
          localBytesForProbe = await readFile(resolved)
        }
      }
      if (localBytesForProbe) {
        const projectFormat = await detectLocalProjectFormat(resolved, localBytesForProbe)
        if (projectFormat) {
          const body = await applyLocalProjectFromBytes({
            format: projectFormat,
            bytes: localBytesForProbe,
            resolved,
            mode: data.mode,
            state,
            sessionId,
            api,
            startedAt,
            routePath: '/webgis/load-local',
            ...(clientCwd ? { clientCwd } : {}),
          })
          return void json(res, body)
        }
      }

      // 3D Tiles tileset.json：自动签发本地令牌静态目录并作为 Tile3DLayer 加载 / 3D Tiles tileset.json
      if (/\.json$/i.test(resolved)) {
        try {
          const headText = stripBom(await readFile(resolved, 'utf8'))
          const parsedJson = JSON.parse(headText) as unknown
          if (isTileset3DJson(parsedJson)) {
            const layer = await addTile3DLayerToState(api.runtime,
              state,
              sessionId,
              { provider: 'local', path: resolved },
              api.effectiveTile3D(),
            )
            api.bumpActivateGis(sessionId)
            return void json(res, {
              ok: true,
              layerId: layer.id,
              name: layer.name,
              featureCount: 0,
              bbox: null,
              message: `已加载 3D Tiles 图层：${layer.name}`,
            })
          }
        } catch {
          // 非 3D Tiles JSON，交由常规矢量解析 / Not a 3D Tiles JSON; hand it to the regular vector parser
        }
      }

      // 新格式统一管道：sniff 内容优先（扩展名可缺失/误改；目录 .gdb 由 sniffFile 判断）
      let sniffFormat: string = 'unknown'
      try {
        const sn = await sniffFile(resolved, basename(resolved))
        sniffFormat = sn.format
      } catch {
        sniffFormat = 'unknown'
      }
      if (isRegistryFormat(sniffFormat)) {
        const info = await inspectSource(engine, resolved, {
          threshold,
          workspaceOnly: data.workspaceOnly === true,
          ...(data.workspaceOnly === true && workDir ? { workspaceRoot: workDir } : {}),
          sessionKey,
          persistPlan: true,
          sourceKind: 'local',
          displayPath: resolved,
          fileName: basename(resolved),
        })
        await respondWithFormatPlan({
          res, state, api, sessionId, plan: info.plan!,
          ...(layerParam ? { layer: layerParam } : {}),
          ...(layersParam ? { layers: layersParam } : {}),
          ...(sourceCrs ? { sourceCrs } : {}),
        })
        return
      }

      // ---- 旧格式兼容路径（xlsx/csv/geojson/shp/zip 等） ---- / Legacy format path
      const geometryMode: AutoGeometryMode =
        data.geometryMode === 'point' || data.geometryMode === 'polygon' ? data.geometryMode : 'auto'
      const sheetOpt = typeof data.sheet === 'string' || typeof data.sheet === 'number' ? data.sheet : undefined
      const ds = await loadDataset(resolved, {
        amapKey: api.effectiveAmap().key,
        sheet: sheetOpt,
        geometryMode,
      })
      const fc = normalizeFC(ds.geojson as never)
      let big: IngestBigResult | null = null
      try { big = await ingestBigGeojson(fc) } catch { big = null }
      const baseName = ds.name.replace(/\.(zip|shp|csv|xlsx|xls|geojson|json)$/i, '') || 'dataset'
      const layer = makeResultLayer({
        id: `import_${++api.seqs.importSeq}`,
        name: baseName,
        geojson: (big?.geojson ?? fc) as unknown as GeoJson,
        source: 'import',
        ...(ds.suggestedMode ? { mode: ds.suggestedMode } : {}),
        ...(big
          ? {
              duckTable: big.duckTable,
              duckGeom: big.duckGeom,
              totalCount: big.totalCount,
              families: big.families,
              fullBbox: big.fullBbox,
            }
          : {}),
      })
      layer.sourcePath = resolved
      state.layers = appendLayer(state.layers, layer)
      api.bumpActivateGis(sessionId)
      json(res, {
        ok: true,
        status: 'loaded',
        layerId: layer.id,
        name: layer.name,
        featureCount: layer.featureCount,
        bbox: layer.bbox,
        note: ds.note ?? '',
        message: `已上图 ${baseName}：${layer.featureCount} 个要素${ds.note ? `（${ds.note}）` : ''}`,
      })
    } catch (err) {
      return sendFormatError(res, err)
    }
  })()
}

/**
 * 定义查询引用的、图层里不存在的字段名。
 * DuckDB 表按表结构校验；其余图层按要素属性校验（找到全部字段即停止扫描；空图层不校验）。
 * DuckDB 不可用时返回空数组（交给后续链路各自降级，不因校验本身阻断保存）。
 *
 * Field names referenced by the definition query that the layer does not have.
 * DuckDB tables validate against the table schema; other layers validate against feature properties (scanning stops once all fields are found; empty layers are not validated).
 * Returns an empty array when DuckDB is unavailable (later stages degrade on their own; validation itself never blocks saving).
 */
async function findMissingWhereFields(layer: GisLayer, ast: WhereAstNode): Promise<string[]> {
  const idents = collectWhereIdentifiers(ast)
  if (idents.length === 0) return []
  if (layer.duckTable) {
    try {
      const desc = await getDuckDb().describe(layer.duckTable)
      const cols = new Set(desc.map((c) => c.name))
      return idents.filter((f) => !cols.has(f))
    } catch {
      return []
    }
  }
  const feats = layer.geojson.features
  if (feats.length === 0) return []
  const known = new Set<string>()
  for (const f of feats) {
    const props = f?.properties as Record<string, unknown> | null | undefined
    if (!props) continue
    for (const k of Object.keys(props)) known.add(k)
    if (idents.every((f) => known.has(f))) break
  }
  return idents.filter((f) => !known.has(f))
}

/** 释放某图层在服务端登记的全部选中（图层被设为不可选或重新加载时调用）。 / Release every server-side selection token of a layer (called when it is made non-selectable or reloaded). */
function clearLayerSelectionTokens(state: WebgisState, layerId: string): void {
  for (const [key, token] of state.selectionTokens.entries()) {
    if (token.layerId === layerId) state.selectionTokens.delete(key)
  }
}

/**
 * 重新加载后用新图层的数据替换原图层的数据。原图层对象不变：编号、名称、分组、顺序和全部显示设置都保留，
 * 只替换几何、要素数、范围、聚合开关以及 DuckDB 相关字段。
 *
 * After a reload, replace the original layer's data with the fresh layer's data. The layer object stays the same: ID, name, group,
 * stacking order and every display setting are kept; only geometry, feature count, extent, clustering flags and DuckDB fields are swapped.
 */
function replaceLayerData(layer: GisLayer, fresh: GisLayer): void {
  layer.geojson = fresh.geojson
  layer.featureCount = fresh.featureCount
  layer.bbox = fresh.bbox
  layer.geometryTypes = fresh.geometryTypes
  // 聚合开关取决于行数，随新数据更新；重合值等显示参数保留 / Clustering depends on the row count, so it follows the new data; display parameters such as tolerance are kept
  layer.cluster = fresh.cluster
  if (fresh.clusterStats) layer.clusterStats = fresh.clusterStats
  else delete layer.clusterStats
  // DuckDB 相关字段整体以新图层为准（新数据可能不再需要内存表） / DuckDB-related fields follow the fresh layer wholesale (the new data may no longer need an in-memory table)
  delete layer.duckTable
  delete layer.duckCoords
  delete layer.duckGeom
  delete layer.totalCount
  if (fresh.duckTable) layer.duckTable = fresh.duckTable
  if (fresh.duckCoords) layer.duckCoords = fresh.duckCoords
  if (fresh.duckGeom) layer.duckGeom = fresh.duckGeom
  if (fresh.totalCount !== undefined) layer.totalCount = fresh.totalCount
  layer.materialized = fresh.materialized
  layer.renderer = fresh.renderer
  layer.dataFormat = fresh.dataFormat
  layer.reload = fresh.reload
}

/** 重算图层重合统计（按当前重合值 + 定义查询过滤后的要素；符号系统提示用）。非纯点或无重合值时清除。 / Recompute cluster statistics (features left after the current tolerance and definition query; used for symbology hints). Cleared for non-point layers or when nothing is coincident. */
function recomputeLayerClusterStats(layer: GisLayer): void {
  const fc = layer.geojson
  if (!fc || !layer.clusterTolerance || !isPurePointCollection(fc)) {
    if (layer.clusterStats) delete layer.clusterStats
    return
  }
  const whereAst = parseLayerWhere(layer.where)
  let feats = fc.features as Feature[]
  if (whereAst) {
    feats = feats.filter((f) => evaluateWhereExpr(whereAst, f.properties as Record<string, unknown> | null | undefined))
  }
  const stats = coincidentStatsOf({ ...fc, features: feats }, layer.clusterTolerance)
  if (stats) layer.clusterStats = { total: stats.total, coincident: stats.coincident }
  else if (layer.clusterStats) delete layer.clusterStats
}

/**
 * 未物化的 DuckDB 大图层按定义查询统计匹配要素数（本地 geojson 只是抽样，按抽样计数会明显偏小）。
 * 无法统计（没有表、表达式无法编译、查询出错）时返回 null，调用方保留抽样计数。
 *
 * Count features matching the definition query for unmaterialized large DuckDB layers (local GeoJSON is only a sample, so counting it undercounts badly).
 * Returns null when counting is impossible (no table, expression fails to compile, query error); the caller then keeps the sampled count.
 */
async function countFilteredInDuck(layer: GisLayer): Promise<number | null> {
  if (!layer.duckTable) return null
  if (layer.totalCount === undefined || layer.totalCount <= layer.geojson.features.length) return null
  const ast = parseLayerWhere(layer.where)
  if (ast == null) return null
  try {
    const engine = getDuckDb()
    const desc = await engine.describe(layer.duckTable)
    const sqlWhere = compileWhereToDuckSql(ast, new Set(desc.map((c) => c.name)), new Map(desc.map((c) => [c.name, c.type])))
    const rows = await engine.run(`SELECT count(*) AS __n FROM ${layer.duckTable} WHERE ${sqlWhere}`)
    const n = Number(rows[0]?.__n)
    return Number.isFinite(n) ? n : null
  } catch (err) {
    console.warn('[webgis] 定义查询过滤后数量统计失败，退回抽样计数:', layer.id, err instanceof Error ? err.message : String(err))
    return null
  }
}

// 图层摘要里的过滤后数量：未物化的 DuckDB 图层按全表统计（见 geo-processing.summarize） / Filtered count in layer summaries: unmaterialized DuckDB layers count over the whole table (see geo-processing.summarize)
setDuckFilteredCounter(countFilteredInDuck)

export const handleLayerMeta: RouteHandler = (_req, res, url, _pathname, _sessionId, state) => {
  const id = url.searchParams.get('id') ?? ''
  const layer = state.layers.find((l) => l.id === id)
  if (!layer) return void notFound(res, 'unknown gis layer')
  return void (async () => {
    const meta = inspectLayerMetadata(layer)
    // 大图层的过滤后数量：抽样计数不准，改为在 DuckDB 全表上统计 / Large layers: sampled counts are inaccurate, so count over the full DuckDB table instead
    if (meta.filteredCount !== undefined) {
      const n = await countFilteredInDuck(layer)
      if (n !== null) meta.filteredCount = n
    }
    json(res, { ok: true, meta, clipboard: getLayerClipboardSummary() })
  })()
}

/**
 * POST /webgis/export-layer：单图层导出对话框后端（右键「导出要素...」）。
 * 支持 GeoJSON / CSV / Shapefile ZIP，可选仅导出选中要素，支持「导出到工作区」或「返回下载内容」。
 *
 * POST /webgis/export-layer: backend for the single-layer export dialog (context menu "Export features...").
 * Supports GeoJSON / CSV / Shapefile ZIP, optionally selected features only, and either "export to workspace" or "return download content".
 */
export const handleExportLayer: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 2 * 1024 * 1024)
      const data = JSON.parse(raw) as {
        id?: unknown
        format?: unknown
        fileName?: unknown
        onlySelected?: unknown
        rowIndices?: unknown
        rids?: unknown
        serverSelectionId?: unknown
        destination?: unknown
        clientCwd?: unknown
      }
      const id = typeof data.id === 'string' ? data.id : ''
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void jsonError(res, 404, `图层 ${id} 不存在`)
      if (layer.mode === 'tile') {
        return void jsonError(res, 400, '瓦片图层不支持要素导出')
      }
      if (layer.mode === 'tile3d' || layer.mode === 'raster') {
        return void jsonError(res, 400, '当前图层不支持要素导出')
      }

      const format = data.format === 'csv' || data.format === 'shp' ? data.format : 'geojson'
      const destination = data.destination === 'workspace' ? 'workspace' : 'download'
      const onlySelected = data.onlySelected === true
      const rawIndices = Array.isArray(data.rowIndices) ? data.rowIndices : []
      const rawRids = Array.isArray(data.rids) ? data.rids : []

      let fc: FeatureCollection = layer.geojson
      let exportedFromDuck = false

      // 未物化 DuckDB 图层（如未物化挂载的 GeoParquet 图层）：全量数据在 duckTable，layer.geojson 只是抽样预览；
      // 导出时直接从 DuckDB 读取完整要素（含定义查询过滤），支持「仅导出选中要素」（rids / serverSelectionId 令牌）。
      // Unmaterialized DuckDB layers: full data lives in duckTable (layer.geojson is only a sample preview); export reads full features from DuckDB (with definition query), supporting selected-only export via rids / serverSelectionId token.
      if (hasDuckQueryableTable(layer) && isUnmaterializedDuckLayer(layer)) {
        const engine = getDuckDb()
        const ctx = await openDuckLayerData(layer, engine)
        if (ctx) {
          exportedFromDuck = true
          if (onlySelected) {
            const ridSet = new Set<number>()
            let tokenRids: number[] | null = null
            if (typeof data.serverSelectionId === 'string' && data.serverSelectionId.trim()) {
              const token = state.selectionTokens.get(data.serverSelectionId.trim())
              if (token && token.layerId === layer.id && Array.isArray(token.rids)) tokenRids = token.rids
            }
            if (tokenRids) for (const r of tokenRids) ridSet.add(r)
            for (const rawId of rawRids) {
              const n = Number(rawId)
              if (Number.isInteger(n) && n >= 0) ridSet.add(n)
            }
            // 兼容旧调用：rowIndices 指向 geojson 预览数组，预览要素 id 即 __rid（抽样预览写入 id=__rid）
            if (ridSet.size === 0 && rawIndices.length > 0) {
              const preview = layer.geojson.features ?? []
              for (const rawIdx of rawIndices) {
                const idx = Number(rawIdx)
                if (!Number.isInteger(idx) || idx < 0) continue
                const f = preview[idx]
                const fid = typeof f?.id === 'number' ? f.id : idx
                if (Number.isFinite(fid) && fid >= 0) ridSet.add(fid)
              }
            }
            const rids = [...ridSet].sort((a, b) => a - b)
            if (rids.length === 0) {
              return void jsonError(res, 400, '该图层当前没有可导出的选中要素')
            }
            if (rids.length > MAX_DUCK_LAYER_EXPORT_FEATURES) {
              return void jsonError(res, 400, `选中要素数（${rids.length}）超过单次导出上限 ${MAX_DUCK_LAYER_EXPORT_FEATURES}`)
            }
            const features = await fetchDuckLayerFeatures(ctx, { rids })
            if (features.length === 0) {
              return void jsonError(res, 400, '该图层当前没有可导出的选中要素')
            }
            fc = { type: 'FeatureCollection', features }
          } else {
            const total = await countDuckLayerRows(ctx)
            if (total > MAX_DUCK_LAYER_EXPORT_FEATURES) {
              return void jsonError(res, 400, `图层要素数（${total}）超过单次导出上限 ${MAX_DUCK_LAYER_EXPORT_FEATURES}，请先设置定义查询筛选或仅导出选中要素`)
            }
            const features = await fetchDuckLayerFeatures(ctx)
            fc = { type: 'FeatureCollection', features }
          }
        }
      }

      if (!exportedFromDuck) {
        // 定义查询过滤：仅导出匹配 where 表达式的要素 / Definition-query filter: export only features matching the where expression
        if (layer.where && layer.where.trim()) {
          try {
            const whereAst = parseWhereExpr(layer.where)
            const allFeats = layer.geojson.features ?? []
            fc = { type: 'FeatureCollection', features: allFeats.filter((f) => evaluateWhereExpr(whereAst, f.properties as Record<string, unknown> | null | undefined)) }
          } catch {
            // WHERE 解析失败：导出全集（与渲染路径一致的降级策略） / WHERE parsing failed: export everything (same fallback as the render path)
          }
        }

        if (onlySelected) {
          const idxSet = new Set<number>()
          for (const n of rawIndices) {
            const i = Number(n)
            if (Number.isInteger(i) && i >= 0) idxSet.add(i)
          }
          const filtered: Feature[] = []
          // onlySelected 的 rowIndices 指向原始 layer.geojson.features 数组下标； / onlySelected rowIndices are indexes into the original layer.geojson.features array;
          // 若定义查询已过滤，需要从原始数组按下标取出并二次校验是否仍在过滤集中。 / when the definition query already filtered features, fetch them by index from the original array and re-check membership in the filtered set.
          const origFeats = layer.geojson.features ?? []
          const inFiltered = new Set(fc.features)
          for (let i = 0; i < origFeats.length; i++) {
            if (idxSet.has(i) && inFiltered.has(origFeats[i]!)) {
              filtered.push(origFeats[i]!)
            }
          }
          if (filtered.length === 0) {
            return void jsonError(res, 400, '该图层当前没有可导出的选中要素')
          }
          fc = { type: 'FeatureCollection', features: filtered }
        }
      }

      const ext = format === 'shp' ? 'zip' : format
      const baseName = sanitizeExportFileBase(
        typeof data.fileName === 'string' ? data.fileName : '',
        layer.name || 'layer',
      )
      const finalFileName = `${baseName}.${ext}`
      const payloadBuf: Buffer = format === 'geojson'
        ? Buffer.from(toGeoJSON(fc), 'utf8')
        : format === 'csv'
          ? Buffer.from(toCsv(fc), 'utf8')
          : Buffer.from(toShpZip(fc, baseName.replace(/[^\x20-\x7e]/g, '_') || 'layer'))

      if (destination === 'workspace') {
        const clientCwd = typeof data.clientCwd === 'string' ? data.clientCwd.trim() : undefined
        const workDir = await api.runtime.workspace.resolveWorkdir(sessionId, clientCwd)
        if (!workDir) return void jsonError(res, 400, '未检测到当前会话工作区目录，请改用「下载到本地」')
        await mkdir(workDir, { recursive: true })
        const absPath = join(workDir, finalFileName)
        await writeFile(absPath, payloadBuf)
        return void json(res, {
          ok: true,
          destination: 'workspace',
          fileName: finalFileName,
          filePath: absPath,
          featureCount: fc.features.length,
          message: `已导出 ${fc.features.length} 个要素至 ${finalFileName}`,
        })
      }

      const mime = format === 'geojson'
        ? 'application/geo+json; charset=utf-8'
        : format === 'csv'
          ? 'text/csv; charset=utf-8'
          : 'application/zip'
      json(res, {
        ok: true,
        destination: 'download',
        fileName: finalFileName,
        mime,
        base64: payloadBuf.toString('base64'),
        featureCount: fc.features.length,
      })
    } catch (err) {
      jsonError(res, 400, err instanceof Error ? err.message : '导出图层失败')
    }
  })()
}

export const handleExport: RouteHandler = (_req, res, url, _pathname, _sessionId, state) => {
  return void (async () => {
    try {
      // 导出图层：format=geojson|csv|shp，附件下载；shp 为 zip 包。 / Export a layer: format=geojson|csv|shp as an attachment download; shp is delivered as a zip archive.
      const id = url.searchParams.get('id') ?? ''
      const format = url.searchParams.get('format') ?? 'geojson'
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, 'unknown gis layer')
      let fc: FeatureCollection = layer.geojson
      // 未物化 DuckDB 图层：导出 duckTable 全量数据（含定义查询），而非 geojson 抽样预览。
      // Unmaterialized DuckDB layers: export full duckTable data (with definition query) instead of the geojson sample preview.
      if (hasDuckQueryableTable(layer) && isUnmaterializedDuckLayer(layer)) {
        const engine = getDuckDb()
        const ctx = await openDuckLayerData(layer, engine)
        if (ctx) {
          const total = await countDuckLayerRows(ctx)
          if (total > MAX_DUCK_LAYER_EXPORT_FEATURES) {
            return void jsonError(res, 400, `图层要素数（${total}）超过单次导出上限 ${MAX_DUCK_LAYER_EXPORT_FEATURES}，请先设置定义查询筛选或使用图层导出对话框仅导出选中要素`)
          }
          fc = { type: 'FeatureCollection', features: await fetchDuckLayerFeatures(ctx) }
        }
      }
      if (format === 'geojson') {
        const fn = exportName(layer.name, 'geojson')
        download(res, toGeoJSON(fc), fn.ascii, fn.utf8enc, 'application/geo+json; charset=utf-8')
      } else if (format === 'csv') {
        const fn = exportName(layer.name, 'csv')
        download(res, toCsv(fc), fn.ascii, fn.utf8enc, 'text/csv; charset=utf-8')
      } else if (format === 'shp') {
        const fn = exportName(layer.name, 'zip')
        download(res, toShpZip(fc, fn.asciiBase), fn.ascii, fn.utf8enc, 'application/zip')
      } else {
        return void jsonError(res, 400, `未知导出格式 ${format}（geojson/csv/shp）`)
      }
    } catch (err) {
      jsonError(res, 500, `导出图层失败：${err instanceof Error ? err.message : String(err)}`)
    }
  })()
}

/** 从请求体/查询参数解析可选的底图规格（经 buildRgisBasemapMeta 规范化并脱敏）。 / Parse the optional basemap spec from body/query params (normalized and redacted by buildRgisBasemapMeta). */
function parseRequestBasemap(
  rawBasemap: unknown,
  rawBasemapId: unknown,
  baseTileUrl: string | undefined,
): RgisBasemapMeta | undefined {
  if (rawBasemap && typeof rawBasemap === 'object' && !Array.isArray(rawBasemap)) {
    const o = rawBasemap as Record<string, unknown>
    const id = typeof o.id === 'string' ? o.id.trim() : ''
    if (id) {
      const tileSizeRaw = Number(o.tileSize)
      return buildRgisBasemapMeta({
        id,
        ...(typeof o.name === 'string' && o.name.trim() ? { name: o.name.trim() } : {}),
        ...(o.kind === 'raster' || o.kind === 'style' ? { kind: o.kind } : {}),
        ...(typeof o.url === 'string' && o.url.trim() ? { url: o.url.trim() } : {}),
        ...(typeof o.labelUrl === 'string' && o.labelUrl.trim() ? { labelUrl: o.labelUrl.trim() } : {}),
        ...(o.crs === 'GCJ02' || o.crs === 'WGS84' ? { crs: o.crs } : {}),
        ...(Number.isInteger(tileSizeRaw) && tileSizeRaw >= 64 && tileSizeRaw <= 1024 ? { tileSize: tileSizeRaw } : {}),
      }, baseTileUrl)
    }
  }
  if (typeof rawBasemapId === 'string' && rawBasemapId.trim()) {
    return buildRgisBasemapMeta({ id: rawBasemapId.trim() }, baseTileUrl)
  }
  return undefined
}

function sanitizeProjectFileBase(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\.+$/g, '').trim()
  return cleaned || fallback
}

async function writeFileAtomicLocal(targetPath: string, data: Uint8Array | string): Promise<number> {
  await mkdir(dirname(targetPath), { recursive: true })
  const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    await writeFile(tmp, data, { mode: 0o600 })
    await rename(tmp, targetPath)
    return typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

async function writeRgisProjectToPath(
  state: WebgisState,
  outPath: string,
  opts: {
    projectName: string
    session?: { id?: string; name?: string }
    viewport: { lng: number; lat: number; zoom?: number } | null
    overlayServices: Awaited<ReturnType<typeof readServices>>
    basemap: SessionBasemapSpec | RgisBasemapMeta | null | undefined
    baseTileUrl: string | undefined
  },
): Promise<{
  format: 'rgis' | 'rgispkg'
  projectName: string
  fileName: string
  projectPath: string
  layerCount: number
  tableCount: number
  bytes: number
  overwritten: boolean
  notices: string[]
  message: string
}> {
  const lower = outPath.toLowerCase()
  const format: 'rgis' | 'rgispkg' = lower.endsWith('.rgispkg') ? 'rgispkg' : 'rgis'
  const serialized = await serializeRgisProject(state, {
    projectName: opts.projectName,
    format,
    viewport: opts.viewport,
    overlayServices: opts.overlayServices,
    basemap: opts.basemap,
    baseTileUrl: opts.baseTileUrl,
    ...(opts.session ? { session: opts.session } : {}),
  })
  const payload = format === 'rgispkg' && serialized.pkgBytes
    ? serialized.pkgBytes
    : Buffer.from(serialized.rgisJson, 'utf8')
  const overwritten = existsSync(outPath)
  const bytes = await writeFileAtomicLocal(outPath, payload)
  const fileName = basename(outPath)
  const noteText = serialized.notices.length > 0 ? `（${serialized.notices.length} 条提示）` : ''
  return {
    format,
    projectName: opts.projectName,
    fileName,
    projectPath: outPath,
    layerCount: serialized.layerCount,
    tableCount: serialized.tableCount,
    bytes,
    overwritten,
    notices: serialized.notices,
    message: overwritten
      ? `已保存「${fileName}」（${serialized.layerCount} 个图层，${Math.max(1, Math.round(bytes / 1024))} KB）${noteText}`
      : `已保存至：${outPath}（${serialized.layerCount} 个图层）${noteText}`,
  }
}

async function streamExportFile(
  res: import('node:http').ServerResponse,
  filePath: string,
  fileNameBase: string,
  ext: string,
  contentType: string,
  cleanupDir: string,
): Promise<void> {
  const st = await stat(filePath)
  const fn = exportName(fileNameBase, ext)
  const cleanup = () => { void rm(cleanupDir, { recursive: true, force: true }).catch(() => {}) }
  res.once('close', cleanup)
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': String(st.size),
    'content-disposition': `attachment; filename="${fn.ascii}"; filename*=UTF-8''${fn.utf8enc}`,
    'cache-control': 'no-store',
  })
  const rs = createReadStream(filePath)
  rs.on('error', () => {
    cleanup()
    if (!res.writableEnded) res.destroy()
  })
  rs.pipe(res)
}

async function finalizeDmapSave(
  saved: Awaited<ReturnType<typeof writeDmapProjectFile>>,
  ctx: {
    api: RouteApi
    state: WebgisState
    sessionId: string | undefined
    startedAt: number
    workDir?: string
    workDirSource?: string
    /** 便携包导出落盘（.dmapkg 等）不改变当前工作区 .dmap 绑定与自动保存状态。 */
    preserveBinding?: boolean
  },
): Promise<Record<string, unknown>> {
  const { api, state, sessionId, startedAt, workDir, workDirSource, preserveBinding } = ctx
  api.runtime.logger?.info?.(
    `[webgis] project-save: session=${sessionId ?? 'anon'} format=${saved.format} path=${saved.projectPath} layers=${saved.layerCount} overwritten=${saved.overwritten}`,
  )
  if (!preserveBinding) {
    state.mapName = saved.projectName
    state.projectPath = saved.projectPath
    state.projectFormat = saved.format
    // 只有真正位于当前工作区 maps/ 下的 .dmap 才是“已保存的工作区地图”；
    // 其他路径（外部文件 / dmapkg 包）明确标为 external，避免标题栏状态与工作区列表矛盾。
    if (workDir && isInsideWorkspaceMaps(workDir, saved.projectPath)) {
      state.autoSave = {
        status: 'saved',
        updatedAt: Date.now(),
        relativePath: workspaceRelativePath(workDir, saved.projectPath) ?? `maps/${saved.fileName}`,
      }
    } else {
      state.autoSave = {
        status: 'external',
        updatedAt: Date.now(),
        externalPath: saved.projectPath,
      }
    }
  }
  const durationMs = performance.now() - startedAt
  api.messages?.record(sessionId, {
    category: 'info',
    title: `地图已保存：${saved.fileName}`,
    detail: saved.message,
    source: '/webgis/project-save',
    sourceKind: 'route',
    code: 'PROJECT_SAVED',
    durationMs,
    request: 'POST /webgis/project-save',
  })
  if (saved.notices.some((n) => /元数据占位|未内联且无本地/.test(n))) {
    api.messages?.record(sessionId, {
      category: 'warning',
      title: '地图已保存，但部分内存图层仅保存了元数据占位',
      detail: saved.notices.join('\n'),
      source: '/webgis/project-save',
      sourceKind: 'route',
      code: 'DMAP_MEMORY_PLACEHOLDER',
      durationMs,
      request: 'POST /webgis/project-save',
    })
  }
  let messagesSaved = false
  let messagesEmbedded = false
  let messagesPath: string | null = messagesSidecarPath(saved.projectPath)
  let messagesError: string | undefined
  if (saved.format === 'dmap') {
    try {
      const side = await saveMessagesSidecar(api.messages, sessionId, saved.projectPath, { projectName: saved.projectName })
      messagesSaved = true
      messagesPath = side.path
    } catch (err) {
      messagesError = err instanceof Error ? err.message : String(err)
      api.messages?.record(sessionId, {
        category: 'warning',
        title: '消息日志未能随地图保存',
        detail: `目标：${messagesPath ?? saved.projectPath}\n${messagesError}`,
        source: '/webgis/project-save',
        sourceKind: 'route',
        code: 'MESSAGES_SAVE_FAILED',
        durationMs: performance.now() - startedAt,
        request: 'POST /webgis/project-save',
      })
    }
  } else if (saved.messagesEmbedded) {
    messagesSaved = true
    messagesEmbedded = true
    const safe = sanitizeProjectFileBase(saved.projectName, 'DuckMap_Project')
    messagesPath = `${saved.projectPath}#${safe}.dmap.logs/messages.json`
    api.messages?.markPersisted(sessionId, {
      path: messagesPath,
      savedAt: Date.now(),
      projectName: saved.projectName,
    })
  }
  return {
    ok: true,
    ...(workDir ? { workDir } : {}),
    ...(workDirSource ? { workDirSource } : {}),
    format: saved.format,
    projectName: saved.projectName,
    fileName: saved.fileName,
    layerCount: saved.layerCount,
    bytes: saved.bytes,
    overwritten: saved.overwritten,
    dataFiles: saved.dataFiles,
    packagedLayerIds: saved.packagedLayerIds,
    externalDependencies: saved.externalDependencies,
    notices: saved.notices,
    message: saved.message,
    messagesSaved,
    messagesEmbedded,
    ...(messagesPath ? { messagesPath } : {}),
    ...(messagesError ? { messagesError } : {}),
    filePath: saved.projectPath,
    projectPath: saved.projectPath,
    autoSave: state.autoSave ?? null,
  }
}

export const handleProjectExportOptions: RouteHandler = (_req, res, url, _pathname, sessionId, state, api) => {
  return void (async () => {
    try {
      const clientCwd = url.searchParams.get('clientCwd')?.trim() || headerString(_req, 'x-webgis-cwd')?.trim()
      const workDir = (await api.runtime.workspace.resolveWorkdir(sessionId, clientCwd)) ?? undefined
      const plan = await analyzeDmapExportPlan(state, workDir ? { baseDir: workDir } : {})
      json(res, { ok: true, plan })
    } catch (err) {
      jsonError(res, 500, err instanceof Error ? err.message : '生成导出计划失败')
    }
  })()
}

export const handleProjectSidecar: RouteHandler = (_req, res, url, _pathname, sessionId, state, api) => {
  try {
    const rawName = (url.searchParams.get('name') ?? '').trim() || state.mapName?.trim() || 'DuckMap-Project'
    const safe = sanitizeProjectFileBase(rawName, 'DuckMap_Project')
    const content = buildMessagesSidecarText(api.messages, sessionId, { projectName: rawName })
    json(res, {
      ok: true,
      name: rawName,
      sidecarPath: `${safe}.dmap.logs/messages.json`,
      content,
    })
  } catch (err) {
    jsonError(res, 500, err instanceof Error ? err.message : '生成消息日志失败')
  }
}

export const handleProjectExport: RouteHandler = (req, res, url, _pathname, sessionId, state, api) => {
  // 另存为导出：
  // - dmap：轻量 MapLibre Style v8 单文件（超出 2000 要素/4MiB/16MiB/32MiB 规则见规范）
  // - dmapkg：ZIP 便携地图包，按 selectedPackLayers 打包数据，内嵌 .dmap.logs/messages.json
  // - rgis / rgispkg：RustGIS 兼容格式
  return void (async () => {
    let tempDir: string | null = null
    try {
      let bodyObj: Record<string, unknown> = {}
      if (req.method === 'POST') {
        const raw = await readBody(req, 64 * 1024)
        try {
          bodyObj = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
        } catch {
          return void jsonError(res, 400, '请求体不是合法的 JSON')
        }
      }
      const getParam = (key: string): string => {
        const q = url.searchParams.get(key)
        if (q !== null) return q
        const v = bodyObj[key]
        return typeof v === 'string' ? v : ''
      }
      const rawFmt = (getParam('format') || 'dmap').trim().toLowerCase()
      if (rawFmt === 'duckmap' || rawFmt === 'duckmap-package' || rawFmt === 'duckmap-zip') {
        return void jsonError(res, 400, LEGACY_DMAP_UNSUPPORTED_MESSAGE, 'LEGACY_FORMAT_UNSUPPORTED')
      }
      if (rawFmt !== 'dmap' && rawFmt !== 'dmapkg' && rawFmt !== 'rgis' && rawFmt !== 'rgispkg') {
        return void jsonError(res, 400, `不支持的导出格式 ${rawFmt}（支持 dmap / dmapkg / rgis / rgispkg）`)
      }
      const rawName = (getParam('name') ?? '').trim() || 'DuckMap-Project'
      const lng = Number(getParam('lng'))
      const lat = Number(getParam('lat'))
      const zoom = Number(getParam('zoom'))
      const viewport = Number.isFinite(lng) && Number.isFinite(lat)
        ? { lng, lat, ...(Number.isFinite(zoom) ? { zoom } : {}) }
        : null
      const baseTileUrl = api.baseTileUrl ?? api.config.baseTileUrl
      const basemapId = getParam('basemapId').trim()
      const reqBasemap = parseRequestBasemap(bodyObj.basemap, basemapId, baseTileUrl)
      const clientCwd = getParam('clientCwd').trim() || headerString(req, 'x-webgis-cwd')?.trim()
      const services = await readServices(api.servicesFile).catch(() => [])
      const sessionName = await readSessionTitleSafe(api.runtime, sessionId)
      const selectedPackLayers = Array.isArray(bodyObj.selectedPackLayers)
        ? bodyObj.selectedPackLayers.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : undefined

      if (rawFmt === 'dmap' || rawFmt === 'dmapkg') {
        const workDir = (await api.runtime.workspace.resolveWorkdir(sessionId, clientCwd)) ?? undefined
        tempDir = await mkdtemp(join(tmpdir(), 'dmap-export-'))
        const safeName = sanitizeProjectFileBase(rawName, 'DuckMap_Project')
        const outPath = join(tempDir, `${safeName}.${rawFmt}`)
        const sidecarText = rawFmt === 'dmapkg'
          ? buildMessagesSidecarText(api.messages, sessionId, { projectName: rawName })
          : undefined
        const saved = await writeDmapProjectFile(state, outPath, {
          projectName: rawName,
          ...(workDir ? { baseDir: workDir } : {}),
          viewport,
          overlayServices: services,
          basemap: reqBasemap ?? state.basemap,
          baseTileUrl,
          session: sessionId ? { id: sessionId, name: sessionName } : undefined,
          ...(selectedPackLayers ? { selectedPackLayers } : {}),
          ...(sidecarText ? { messagesSidecarText: sidecarText } : {}),
        })
        // 另存为导出是便携副本，不改变当前工作区地图绑定与自动保存状态
        res.setHeader('X-Dmap-Export-Format', saved.format)
        if (saved.notices.length > 0) {
          res.setHeader('X-Dmap-Export-Notice', encodeURIComponent(saved.notices.join('；').slice(0, 1500)))
        }
        if (saved.format === 'dmapkg') res.setHeader('X-Dmap-Messages-Embedded', saved.messagesEmbedded ? '1' : '0')
        const cleanupDir = tempDir
        tempDir = null
        await streamExportFile(
          res,
          outPath,
          rawName,
          saved.format,
          saved.format === 'dmapkg' ? 'application/zip' : 'application/json; charset=utf-8',
          cleanupDir,
        )
        return
      }

      const out = await serializeRgisProject(state, {
        session: sessionId ? { id: sessionId, name: sessionName } : undefined,
        projectName: rawName,
        format: rawFmt,
        viewport,
        overlayServices: services,
        basemap: reqBasemap ?? state.basemap,
        baseTileUrl,
      })
      // 另存为导出是便携副本，不改变当前工作区地图绑定与自动保存状态
      res.setHeader('X-Dmap-Export-Format', out.format)
      if (out.notices.length > 0) res.setHeader('X-Dmap-Export-Notice', encodeURIComponent(out.notices.join('；').slice(0, 1500)))
      if ((out.format === 'rgispkg') && out.pkgBytes) {
        const fn = exportName(out.projectName, out.format)
        download(res, out.pkgBytes, fn.ascii, fn.utf8enc, 'application/zip')
      } else {
        const fn = exportName(out.projectName, 'rgis')
        download(res, out.rgisJson, fn.ascii, fn.utf8enc, 'application/json; charset=utf-8')
      }
    } catch (err) {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
      if (res.headersSent) {
        if (!res.writableEnded) res.end()
        return
      }
      if (err instanceof DmapExportError) return void jsonError(res, 400, err.message, err.code)
      jsonError(res, 500, err instanceof Error ? err.message : '导出工程失败')
    }
  })()
}

export const handleProjectSave: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  // 「保存地图」：已绑定原文件时原地覆写（.dmap/.dmapkg/.rgis/.rgispkg 同格式）；未绑定时在工作区创建新文件。
  // 消息日志：.dmap 写入同级 `<name>.dmap.logs/messages.json`；.dmapkg 内嵌到 ZIP 包内。
  return void (async () => {
    const startedAt = performance.now()
    let overwriteAttempted = false
    try {
      const raw = await readBody(req, 64 * 1024)
      const data = JSON.parse(raw || '{}') as {
        name?: unknown
        format?: unknown
        overwriteExisting?: unknown
        selectedPackLayers?: unknown
        lng?: unknown
        lat?: unknown
        zoom?: unknown
        basemap?: unknown
        basemapId?: unknown
        clientCwd?: unknown
      }
      const rawFormat = typeof data.format === 'string' ? data.format.trim().toLowerCase() : ''
      const boundPath = state.projectPath && /\.(?:dmap|dmapkg|rgis|rgisx|rgispkg)$/i.test(state.projectPath)
        ? state.projectPath
        : null
      const overwriteRequested = data.overwriteExisting === true && Boolean(boundPath)
      const rawName = typeof data.name === 'string' && data.name.trim()
        ? data.name.trim()
        : (state.mapName?.trim() || 'DuckMap项目')
      const lng = typeof data.lng === 'number' ? data.lng : Number.NaN
      const lat = typeof data.lat === 'number' ? data.lat : Number.NaN
      const zoom = typeof data.zoom === 'number' ? data.zoom : Number.NaN
      const viewport = Number.isFinite(lng) && Number.isFinite(lat)
        ? { lng, lat, ...(Number.isFinite(zoom) ? { zoom } : {}) }
        : null
      const clientCwd = (typeof data.clientCwd === 'string' && data.clientCwd.trim() ? data.clientCwd.trim() : undefined)
        ?? headerString(req, 'x-webgis-cwd')?.trim()
      const resolved = await resolveSessionWorkDirDetailed(api.runtime, sessionId, clientCwd)
      // 仅允许覆写当前工作区 maps/ 内已绑定的地图；外部来源文件与只读包永不覆写
      const overwriteExisting = overwriteRequested
        && Boolean(boundPath && resolved && isInsideWorkspaceMaps(resolved.dir, boundPath))
      overwriteAttempted = overwriteExisting
      if (!resolved && !overwriteExisting) {
        return void jsonError(
          res,
          400,
          '未检测到当前会话绑定的本地工作区目录，请先绑定工作区或使用「文件 → 另存为」保存到本地',
        )
      }
      const baseTileUrl = api.baseTileUrl ?? api.config.baseTileUrl
      const reqBasemap = parseRequestBasemap(data.basemap, data.basemapId, baseTileUrl)
      const services = await readServices(api.servicesFile).catch(() => [])
      const sessionName = await readSessionTitleSafe(api.runtime, sessionId)
      const selectedPackLayers = Array.isArray(data.selectedPackLayers)
        ? data.selectedPackLayers.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : undefined

      // 1) 已绑定原文件：原地覆写
      if (overwriteExisting && boundPath) {
        const lower = boundPath.toLowerCase()
        if (lower.endsWith('.dmap') || lower.endsWith('.dmapkg')) {
          const format: 'dmap' | 'dmapkg' = lower.endsWith('.dmapkg') ? 'dmapkg' : 'dmap'
          const sidecarText = format === 'dmapkg'
            ? buildMessagesSidecarText(api.messages, sessionId, { projectName: rawName })
            : undefined
          const saved = await writeDmapProjectFile(state, boundPath, {
            projectName: rawName,
            baseDir: dirname(boundPath),
            viewport,
            overlayServices: services,
            basemap: reqBasemap ?? state.basemap,
            baseTileUrl,
            session: sessionId ? { id: sessionId, name: sessionName } : undefined,
            ...(selectedPackLayers ? { selectedPackLayers } : {}),
            ...(sidecarText ? { messagesSidecarText: sidecarText } : {}),
          })
          return void json(res, await finalizeDmapSave(saved, {
            api, state, sessionId, startedAt,
            ...(resolved ? { workDir: resolved.dir, workDirSource: resolved.source } : { workDir: dirname(boundPath) }),
            ...(format === 'dmapkg' ? { preserveBinding: true } : {}),
          }))
        }
        const saved = await writeRgisProjectToPath(state, boundPath, {
          projectName: rawName,
          session: sessionId ? { id: sessionId, name: sessionName } : undefined,
          viewport,
          overlayServices: services,
          basemap: reqBasemap ?? state.basemap,
          baseTileUrl,
        })
        api.messages?.record(sessionId, {
          category: 'info',
          title: `地图已保存：${saved.fileName}`,
          detail: saved.message,
          source: '/webgis/project-save',
          sourceKind: 'route',
          code: 'PROJECT_SAVED',
          durationMs: performance.now() - startedAt,
          request: 'POST /webgis/project-save',
        })
        return void json(res, {
          ok: true,
          ...(resolved ? { workDir: resolved.dir, workDirSource: resolved.source } : {}),
          ...saved,
          filePath: saved.projectPath,
          autoSave: state.autoSave ?? null,
        })
      }

      // 2) 未绑定 / 不覆写：在工作区创建新文件
      const workDir = resolved!.dir
      if (rawFormat === 'rgis' || rawFormat === 'rgispkg') {
        const safeName = sanitizeProjectFileBase(rawName, 'DuckMap_Project')
        const outPath = join(workDir, `${safeName}.${rawFormat}`)
        const saved = await writeRgisProjectToPath(state, outPath, {
          projectName: rawName,
          session: sessionId ? { id: sessionId, name: sessionName } : undefined,
          viewport,
          overlayServices: services,
          basemap: reqBasemap ?? state.basemap,
          baseTileUrl,
        })
        api.messages?.record(sessionId, {
          category: 'info',
          title: `地图已保存：${saved.fileName}`,
          detail: saved.message,
          source: '/webgis/project-save',
          sourceKind: 'route',
          code: 'PROJECT_SAVED',
          durationMs: performance.now() - startedAt,
          request: 'POST /webgis/project-save',
        })
        return void json(res, {
          ok: true,
          workDir,
          workDirSource: resolved!.source,
          ...saved,
          filePath: saved.projectPath,
          autoSave: state.autoSave ?? null,
        })
      }

      const explicitFormat = rawFormat === 'dmap' || rawFormat === 'dmapkg' ? rawFormat : undefined
      // 未指定 dmapkg 时（自动推荐）也传入 sidecar 文本；writeDmapProjectFile 仅在 dmapkg 格式下内嵌。
      const sidecarText = buildMessagesSidecarText(api.messages, sessionId, { projectName: rawName })
      const saved = await saveDmapProjectToWorkspace(state, workDir, {
        session: sessionId ? { id: sessionId, name: sessionName } : undefined,
        projectName: rawName,
        ...(explicitFormat ? { format: explicitFormat } : {}),
        ...(selectedPackLayers ? { selectedPackLayers } : {}),
        viewport,
        overlayServices: services,
        basemap: reqBasemap ?? state.basemap,
        baseTileUrl,
        messagesSidecarText: sidecarText,
      })
      return void json(res, await finalizeDmapSave(saved, {
        api, state, sessionId, startedAt, workDir, workDirSource: resolved!.source,
        ...(saved.format === 'dmapkg' ? { preserveBinding: true } : {}),
      }))
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存到工作目录失败'
      api.runtime.logger?.warn?.(`[webgis] project-save failed: session=${sessionId ?? 'anon'} error=${msg}`)
      const explicitCode = err instanceof DmapExportError ? err.code : undefined
      const category = explicitCode ? 'error' : overwriteAttempted ? 'data_loss' : 'error'
      const code = explicitCode ?? (overwriteAttempted ? 'OVERWRITE_SAVE_FAILED' : 'PROJECT_SAVE_FAILED')
      api.messages?.record(sessionId, {
        category,
        title: overwriteAttempted ? `覆盖保存地图失败：${msg}` : `保存地图失败：${msg}`,
        detail: overwriteAttempted && !explicitCode
          ? `目标工程：${state.projectPath ?? '(unknown)'}\n${msg}\n覆盖写入失败可能导致原工程不完整，请检查磁盘空间与文件权限后重试。`
          : msg,
        source: '/webgis/project-save',
        sourceKind: 'route',
        code,
        durationMs: performance.now() - startedAt,
        request: 'POST /webgis/project-save',
      })
      markResponseLogged(res)
      jsonError(res, err instanceof DmapExportError ? 400 : 500, msg, code)
    }
  })()
}
