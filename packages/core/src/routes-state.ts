/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 会话状态类路由：state/status/plugin-config/dataset/gis-result/arrow/arrow-attr/arrow-rid。
 * 拆分自 src/index.ts 的 HTTP 路由大 handler；行为零变化。
 *
 * Session-state routes: state/status/plugin-config/dataset/gis-result/arrow/arrow-attr/arrow-rid.
 * Split out from the big HTTP route handler in src/index.ts; behavior is unchanged.
 */
import { join } from 'node:path'
import { summarize } from './geo-processing.js'
import { json, notFound, readBody } from './http-utils.js'
import { fail, requestLocale, say } from './i18n.js'
import { localizedErrorText, localizeRuntimeText, localizedErrorTextOr} from './runtime-error-i18n.js'
import { pickLocalized, type DuckMapLocale } from '@duckmap/shared/locale'
import { isPluginEnabled, savePluginEnabled, setPluginEnabled } from './enabled.js'
import { getRenderConfig } from './render-config.js'
import {
  arrowViewportWhere,
  buildGeomExpr, buildSpatialSampleQuery, DUCK_RID, getDuckDb, normalizeValue, quoteIdent,
  type ArrowBbox,
} from './duckdb.js'
import { pointCoordinatesToGeoArrowTable, pointsToGeoArrowFromIpc, pointsToGeoArrowTable, tableToIpc, wkbRowsToGeoArrowTable } from './geoarrow.js'
import { arrowCacheGet, arrowCacheSet } from './arrow-cache.js'
import { buildFullServiceCatalog } from '@duckmap/shared/map-services-catalog'
import { resolveActiveSchemeBaseMaps } from '@duckmap/shared/basemap-schemes'
import { getLayerClipboardSummary } from './layer-clipboard.js'
import { parseWhereExpr, evaluateWhereExpr, compileWhereToDuckSql, parseLayerWhere, localizeWhereExprMessage } from './where-expr.js'
import {
  countDuckLayerRows, fetchDuckLayerAttrPage, fetchDuckLayerAttrRowsByRids,
  fetchDuckLayerFeatures, fetchDuckLayerRowByRid, hasDuckQueryableTable,
  isUnmaterializedDuckLayer, openDuckLayerData,
} from './duckdb/layer-data.js'
import type { RouteApi, RouteHandler } from './route-shared.js'
import type { Feature, FeatureCollection } from 'geojson'
import type { ClientViewportState, GeoJson } from './session-state.js'

/**
 * 定义查询过滤：按图层 `where` 表达式过滤 GeoJSON 要素数组。
 * 返回 [匹配的要素数组, 匹配数]；无 where 或解析失败时返回原数组。
 * 解析失败时 silently 返回全集（不阻断渲染），但错误会输出到 console.warn。
 *
 * Definition-query filtering: filters a GeoJSON feature array by a layer's `where` expression.
 * Returns [matching features, match count]; returns the original array when there is no where clause or parsing fails.
 * On parse failure it silently returns the full set (so rendering is not blocked), but logs the error via console.warn.
 */
function filterFeaturesByWhere(
  features: Feature[],
  where: string | undefined,
): { filtered: Feature[]; total: number; whereError?: string } {
  if (!where || !where.trim()) return { filtered: features, total: features.length }
  try {
    const ast = parseWhereExpr(where)
    const out = features.filter((f) => evaluateWhereExpr(ast, f.properties as Record<string, unknown> | null | undefined))
    return { filtered: out, total: out.length }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.warn('[webgis] 定义查询解析失败，返回全集:', where, msg)
    return { filtered: features, total: features.length, whereError: msg }
  }
}

export const handleState: RouteHandler = (_req, res, _url, _pathname, sessionId, state, api) => {
  // 客户端心跳：每次拉状态都记时间戳，供 awaitCurrentViewCapture 等超时消息分辨 / Client heartbeat: record a timestamp on every status poll so timeout messages such as awaitCurrentViewCapture can tell
  // 「客户端不在」与「客户端在但没完成」（见 WebgisState.lastClientPollAt）。 / "client absent" from "client present but not done" (see WebgisState.lastClientPollAt).
  state.lastClientPollAt = Date.now()
  const resolvedSessionId = sessionId?.trim() || api.sessionRegistry?.activeSessionId || api.strictSessionId || null
  const sessionRecord = resolvedSessionId ? api.sessionRegistry?.get(resolvedSessionId) : undefined
  const activeAgentSessionId = api.sessionRegistry?.enabled ? api.sessionRegistry.activeSessionId : (api.strictSessionId ?? null)
  const datasetLayer = state.layers.find((l) => l.id === 'dataset')
  const tianditu = api.effectiveTianditu()
  const carto = api.effectiveCarto()
  const tile3d = api.effectiveTile3D()
  const serviceCatalog = buildFullServiceCatalog(api.customServicesCache.get(), {
    tiandituVector: tianditu.vector,
    tiandituImagery: tianditu.imagery,
  })
  const activeScheme = resolveActiveSchemeBaseMaps(api.basemapSchemesCache.get(), serviceCatalog)
  json(res, {
    instanceId: api.instanceId ?? null,
    sessionId: resolvedSessionId,
    activeSessionId: activeAgentSessionId,
    sessionRole: sessionRecord?.role ?? (api.sessionRegistry?.enabled ? 'agent' : null),
    isActiveAgentSession: api.sessionRegistry?.enabled
      ? Boolean(resolvedSessionId && resolvedSessionId === activeAgentSessionId)
      : null,
    layersRev: state.layersRev ?? 0,
    baseTileUrl: api.config.baseTileUrl,
    // 当前启用的基础底图方案（按方案内服务顺序下发，供新打开的 DuckMap 同步底图组合） / Currently enabled basemap scheme (emitted in the scheme's service order so newly opened DuckMap windows can sync the basemap combination)
    basemapScheme: {
      id: activeScheme.schemeId,
      name: activeScheme.schemeName,
      maps: activeScheme.maps,
    },
    // 天地图密钥：客户端据此填充瓦片 URL 的 {tk} 占位（设置页只回掩码，地图渲染仍需完整值）。 / Tianditu key: the client uses it to fill the {tk} placeholder in tile URLs (the settings page returns only a mask, but map rendering needs the full value).
    tiandituKey: tianditu.key,
    tiandituServices: { vector: tianditu.vector, imagery: tianditu.imagery },
    cartoKey: carto.key,
    // 3D Tiles 密钥（Cesium Ion / Google 3D Tiles，供客户端 Tile3DLayer 鉴权）。 / 3D Tiles keys (Cesium Ion / Google 3D Tiles, used by the client's Tile3DLayer for authentication).
    tile3dKeys: {
      cesiumIonToken: tile3d.cesiumIonToken,
      googleMapsApiKey: tile3d.googleMapsApiKey,
    },
    // HTML iframe 分屏窗格列表与单调序号（支持 Agent 工具打开与跨刷新恢复）。 / HTML iframe split-pane list and monotonic sequence number (supports Agent-tool opening and restore across refreshes).
    htmlPanes: state.htmlPanes,
    htmlPaneFocusId: state.htmlPaneFocusId,
    htmlPanesSeq: state.htmlPanesSeq,
    dataset: state.dataset
      ? {
          name: state.dataset.name,
          featureCount: state.dataset.featureCount,
          visible: datasetLayer?.visible ?? true,
        }
      : null,
    // 图层摘要（不含 geojson，避免 1s 轮询传全量数据）；变更检测靠每层 rev。 / Layer summaries (without geojson, to avoid sending full data on the 1s poll); change detection relies on each layer's rev.
    layers: state.layers.map(summarize),
    layerGroups: state.layerGroups,
    layerClipboard: getLayerClipboardSummary(),
    navigate: state.navigate,
    capture: state.capture ? { seq: state.capture.seq } : null,
    // 出图请求（AI 工具置；客户端见新 seq 打开弹窗预填）与最近一次出图元信息（不含附件 ref，客户端不需要）。 / Export request (set by AI tools; the client opens a prefilled dialog on a new seq) and metadata of the most recent export (without attachment ref, which the client does not need).
    exportRequest: state.exportRequest,
    // 导入其它会话的工程后待预填的「引用原会话」提示（客户端见新 seq 后填入输入框，不自动发送）。 / "Reference original session" hint to prefill after importing another session's project (the client fills the input on a new seq without auto-sending).
    referencePrompt: state.referencePrompt,
    // 底图要素导出请求（AI 工具置；客户端见新 seq 后按当前视窗提取并回传 /webgis/basemap-extract）。 / Basemap feature export request (set by AI tools; on a new seq the client extracts the current viewport and posts back to /webgis/basemap-extract).
    basemapRequest: state.basemapRequest,
    // 当前会话底图态（导入 .rgis 工程时下发 source='project' + 递增 seq 驱动客户端切换底图）。 / Current session basemap state (when importing a .rgis project, emits source='project' plus an incrementing seq to drive the client's basemap switch).
    basemap: state.basemap,
    // 地图名称（图层面板标题）：打开工程或工作区自动保存后为文件名，空白画布时为空 / Map name (layer panel title)
    mapName: state.mapName ?? null,
    // 当前已绑定工程文件信息（工作区自动保存的 .dmap 路径与实时同步状态）
    projectBound: Boolean(state.projectPath),
    projectFormat: state.projectFormat ?? null,
    projectPath: state.projectPath ?? null,
    autoSave: state.autoSave ?? null,
    renderConfig: getRenderConfig(),
    exportImage: state.exportImage
      ? { id: state.exportImage.id, width: state.exportImage.width, height: state.exportImage.height, title: state.exportImage.title }
      : null,
  })
}

export const handleStatus: RouteHandler = (_req, res, _url, _pathname, sessionId, _state, api) => {
  // 启停状态 + 会话自动展开 GIS 地图信号：客户端（GisSurface / 设置卡片）轮询用；关闭时也常驻可用。
  // 当传入明确 sessionId 或处于受控会话注册表模式时，仅返回该合法会话的激活信号，不暴露同进程其他会话 ID。
  const activateGis: Record<string, number> = {}
  const reqSid = sessionId?.trim()
  let scopedKey: string | undefined
  if (api.sessionRegistry?.enabled) {
    scopedKey = reqSid && api.sessionRegistry.has(reqSid)
      ? reqSid
      : (api.sessionRegistry.activeSessionId ?? api.strictSessionId)
  } else {
    scopedKey = api.strictSessionId ?? reqSid
  }
  if (scopedKey) {
    const seq = api.activateGisSessions.get(scopedKey)
    if (seq !== undefined) activateGis[scopedKey] = seq
  } else {
    for (const [k, v] of api.activateGisSessions.entries()) activateGis[k] = v
  }
  json(res, {
    enabled: isPluginEnabled(),
    instanceId: api.instanceId ?? null,
    activeSessionId: api.sessionRegistry?.activeSessionId ?? api.strictSessionId ?? null,
    activateGis,
  })
}

export const handlePluginConfig: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  // 启停开关：写内存 + 持久化（~/.dsh/webgis-enabled.json），立即生效。 / Enable/disable toggle: update memory + persist (~/.dsh/webgis-enabled.json), effective immediately.
  return void (async () => {
    try {
      const raw = await readBody(req, 4 * 1024)
      const data = JSON.parse(raw) as { enabled?: unknown }
      const next = data.enabled === true
      setPluginEnabled(next)
      await savePluginEnabled(next, join(api.runtime.dataDir, 'webgis-enabled.json')).catch((err: unknown) => {
        api.runtime.logger.warn?.('[webgis] 启停配置持久化失败: %s', err instanceof Error ? err.message : String(err))
      })
      json(res, { ok: true, enabled: next })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '请求体无效', 'Invalid request body')
      fail(req, res, 400, 'BAD_REQUEST', msg, msg)
    }
  })()
}

export const handleDataset: RouteHandler = (req, res, _url, _pathname, _sessionId, state) => {
  if (!state.dataset) return void notFound(res, say(req, '未加载数据集', 'No dataset loaded'))
  json(res, state.dataset.geojson)
}

/** 未物化 DuckDB 图层是否应由 DuckDB 全量读取（渲染/属性表/导出共用判据）。 / Whether an unmaterialized DuckDB layer should be read in full from DuckDB (shared by render/attrs/export). */
function isDuckFullLayer(layer: Parameters<typeof hasDuckQueryableTable>[0]): boolean {
  return hasDuckQueryableTable(layer) && isUnmaterializedDuckLayer(layer)
}

export const handleGisResult: RouteHandler = (req, res, url, _pathname, _sessionId, state) => {
  return void (async () => {
    try {
      // 客户端按 rev 变更拉取某个结果图层的全量 GeoJSON。 / The client fetches the full GeoJSON of one result layer when its rev changes.
      const id = url.searchParams.get('id') ?? ''
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, say(req, '图层不存在', 'Layer not found'))

      // 未物化 DuckDB 图层（如未物化挂载的 GeoParquet 图层）：layer.geojson 只是 2000 行抽样预览，
      // 全量数据在 duckTable 里。行数在渲染阈值内时直接从 DuckDB 读取完整要素（带 __i = __rid 供行回查/高亮），
      // 超出阈值才回退到抽样路径，避免一次把几十万要素塞给浏览器。
      // Unmaterialized DuckDB layers (e.g. unmaterialized GeoParquet layers): layer.geojson is only a sample preview; read full features from DuckDB when within the render threshold (with __i = __rid for row lookup/highlight), falling back to the sampled path for larger layers.
      if (isDuckFullLayer(layer)) {
        const engine = getDuckDb()
        const ctx = await openDuckLayerData(layer, engine)
        if (ctx) {
          const total = await countDuckLayerRows(ctx)
          if (total <= Math.max(1, engine.threshold)) {
            const fetched = await fetchDuckLayerFeatures(ctx, { includeRidProperty: true })
            const features: Feature[] = []
            for (const f of fetched) {
              const props = { ...(f.properties ?? {}) }
              const rid = Number(props[DUCK_RID])
              delete props[DUCK_RID]
              features.push({
                ...f,
                properties: {
                  ...props,
                  [LAYER_RENDER_ROW_KEY]: Number.isFinite(rid) ? rid : features.length,
                  [LAYER_RENDER_ID_KEY]: id,
                },
              })
            }
            return void json(res, { type: 'FeatureCollection', features } as unknown as GeoJson)
          }
        }
      }

      // 定义查询：deck 特效 / 平面热力 / 蜂窝热力 / deck 原始点回退都从本接口取数，只返回匹配要素。 / Definition query: deck effects / planar heatmap / hex heatmap / deck raw-point fallback all fetch from this endpoint, returning only matching features.
      // 每个要素带 __i（在 layer.geojson.features 里的原始行号）：客户端按行号高亮、定位选中项时据此回查， / Each feature carries __i (its original row index in layer.geojson.features): the client uses it to highlight by row and look up selected items,
      // 过滤后的数组下标不再等于行号。未设置定义查询时原样返回整层。 / since the index in the filtered array no longer equals the row number. The whole layer is returned as-is when no definition query is set.
      const whereAst = parseLayerWhere(layer.where)
      if (whereAst === undefined) return void json(res, layer.geojson)
      if (whereAst === null) {
        console.warn('[webgis] 定义查询解析失败，返回全集:', layer.where)
        return void json(res, layer.geojson)
      }
      const source = layer.geojson.features as Feature[]
      const features: Feature[] = []
      for (let i = 0; i < source.length; i++) {
        const f = source[i]!
        if (!evaluateWhereExpr(whereAst, f.properties as Record<string, unknown> | null | undefined)) continue
        features.push({ ...f, properties: { ...(f.properties ?? {}), [LAYER_RENDER_ROW_KEY]: i } })
      }
      json(res, { ...layer.geojson, features } as unknown as GeoJson)
    } catch (err) {
      const detail = localizedErrorText(err, requestLocale(req))
      fail(req, res, 500, 'LAYER_DATA_READ_FAILED', `读取图层数据失败：${detail}`, `Failed to read layer data: ${detail}`)
    }
  })()
}

/** 属性表单页可取的最大行数（防一次响应过大）。 / Max rows retrievable per page in the attribute table (guards against oversized responses). */
const ATTR_PAGE_MAX = 500

export const handleLayerAttrs: RouteHandler = (req, res, url, _pathname, _sessionId, state) => {
  return void (async () => {
    try {
      // 属性抽屉分页取数：按 offset/limit 只返回一页属性行 + 全部列并集。 / Attribute drawer pagination: returns only one page of attribute rows plus the union of all columns, via offset/limit.
      // 不再走 gis-result 整层 GeoJSON——几万行图层整层序列化 + 客户端 JSON.parse 会卡 3~5s， / It no longer goes through gis-result's full-layer GeoJSON: serializing a layer with tens of thousands of rows plus the client's JSON.parse would stall for 3–5s,
      // 而表格其实每屏只看 ~200 行。数据在宿主内存里就是 features 数组，切片零成本。 / while the table actually only shows ~200 rows per screen. The data is already a features array in host memory, so slicing is free.
      const id = url.searchParams.get('id') ?? ''
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, say(req, '图层不存在', 'Layer not found'))
      if (layer.mode === 'tile') return void fail(req, res, 400, 'LAYER_MODE_UNSUPPORTED', '瓦片图层不支持属性表', 'Attribute table is not supported for tile layers')
      const offsetRaw = Number(url.searchParams.get('offset'))
      const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0
      const limitRaw = Number(url.searchParams.get('limit'))
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(ATTR_PAGE_MAX, Math.floor(limitRaw)) : 200
      const rowsParam = url.searchParams.get('rows')
      const selectionIdParam = (url.searchParams.get('selectionId') ?? '').trim()

      // 未物化 DuckDB 图层：全量数据在 DuckDB 表中（layer.geojson 只是预览抽样），属性表直接从表里分页读取。
      // 同时支持：
      // - rows=<rid,rid,...>：按 __rid 取行（聚合气泡 / 表行定位）；
      // - selectionId=<serverSelectionId>：按服务端选中集令牌分页读取“仅所选”（支持 2000+ 选中要素翻页查看）。
      // Unmaterialized DuckDB layers: full data lives in DuckDB (layer.geojson is only a preview sample), so page attributes directly from the table. Also supports rows= (by __rid) and selectionId= (server-side selection token) for full selected-only paging.
      if (isDuckFullLayer(layer)) {
        const engine = getDuckDb()
        const ctx = await openDuckLayerData(layer, engine)
        if (ctx) {
          if (rowsParam) {
            const rids: number[] = []
            for (const part of rowsParam.split(',')) {
              const n = Number(part)
              if (Number.isInteger(n) && n >= 0) rids.push(n)
            }
            const picked = rids.slice(0, ATTR_PAGE_MAX)
            const rows = await fetchDuckLayerAttrRowsByRids(ctx, picked)
            const keys = new Set<string>()
            for (const r of rows) {
              for (const k of Object.keys(r)) if (k !== DUCK_RID) keys.add(k)
            }
            return void json(res, { total: picked.length, keys: [...keys], rows })
          }
          if (selectionIdParam) {
            const token = state.selectionTokens.get(selectionIdParam)
            if (!token || token.layerId !== layer.id) {
              return void fail(req, res, 404, 'SELECTION_EXPIRED', '选中集不存在或已失效，请重新选择要素', 'Selection no longer exists or has expired; select features again')
            }
            const rids = token.rids ?? []
            const pageRids = rids.slice(offset, offset + limit)
            const rows = await fetchDuckLayerAttrRowsByRids(ctx, pageRids)
            return void json(res, { total: rids.length, offset, limit, keys: ctx.attrs, rows })
          }
          const page = await fetchDuckLayerAttrPage(ctx, { offset, limit })
          return void json(res, {
            total: page.total,
            offset,
            limit,
            keys: ctx.attrs,
            rows: page.rows,
            ...(ctx.whereError ? { whereError: localizeWhereExprMessage(ctx.whereError, requestLocale(req)) } : {}),
          })
        }
      }

      // 定义查询过滤：仅匹配要素参与属性表 / Definition-query filtering: only matching features participate in the attribute table
      const { filtered: feats, total, whereError } = filterFeaturesByWhere(
        (layer.geojson?.features ?? []) as Feature[], layer.where,
      )
      // rows=0,1,2：按行号集合取整行（聚合气泡点击弹窗用；行号 = layer.geojson.features 下标， / rows=0,1,2: fetch whole rows by a set of row indices (used by the cluster-bubble click popup; row index = index in layer.geojson.features,
      // 成员来自渲染轻量数据、已过定义查询过滤，这里不再重复过滤）。上限一页 500 行。 / members come from render-light data and have already passed definition-query filtering, so they are not filtered again here). Capped at 500 rows per page.
      if (rowsParam) {
        const allFeats = (layer.geojson?.features ?? []) as Feature[]
        const idxs: number[] = []
        for (const part of rowsParam.split(',')) {
          const n = Number(part)
          if (Number.isInteger(n) && n >= 0 && n < allFeats.length) idxs.push(n)
        }
        const picked = idxs.slice(0, ATTR_PAGE_MAX)
        const rows: Array<Record<string, unknown>> = []
        const keys = new Set<string>()
        for (const i of picked) {
          const p = allFeats[i]!.properties ?? {}
          rows.push(p)
          for (const k of Object.keys(p)) keys.add(k)
        }
        return void json(res, { total: idxs.length, keys: [...keys], rows })
      }
      // 列并集跨页稳定：每页都扫一遍 keys（几万行 JS 对象取键 <10ms）；行数才是主要负载，只切一页返回。 / Column union is stable across pages: keys are scanned on every page (reading keys from tens of thousands of JS objects takes <10ms); rows are the real payload, so only one page is sliced and returned.
      const keys = new Set<string>()
      for (const f of feats) {
        const p = f.properties
        if (!p) continue
        for (const k of Object.keys(p)) keys.add(k)
      }
      const rows = feats.slice(offset, offset + limit).map((f) => f.properties ?? {})
      json(res, { total, offset, limit, keys: [...keys], rows, ...(whereError ? { whereError: localizeWhereExprMessage(whereError, requestLocale(req)) } : {}) })
    } catch (err) {
      const detail = localizedErrorText(err, requestLocale(req))
      fail(req, res, 500, 'LAYER_ATTR_READ_FAILED', `读取属性失败：${detail}`, `Failed to read attributes: ${detail}`)
    }
  })()
}

/** 渲染轻量 GeoJSON 里每个要素带的稳定行号属性名（指向 layer.geojson.features 数组下标）。 / Property name of the stable row number carried by each feature in render-light GeoJSON (index into the layer.geojson.features array). */
export const LAYER_RENDER_ROW_KEY = '__i'

/** 渲染轻量 GeoJSON 里标记所属图层 id 的属性名（客户端点击据此调 /webgis/layer-row）。 / Property name marking the owning layer id in render-light GeoJSON (the client uses it to call /webgis/layer-row on click). */
export const LAYER_RENDER_ID_KEY = '__layer'

function buildRenderLightFC(id: string, fieldList: readonly string[], indexedFeats: Array<{ feat: Feature; idx: number }>): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: indexedFeats.map(({ feat: f, idx: i }) => {
      const props: Record<string, unknown> = { [LAYER_RENDER_ROW_KEY]: i, [LAYER_RENDER_ID_KEY]: id }
      if (fieldList.length > 0 && f.properties) {
        for (const col of fieldList) {
          if (!Object.prototype.hasOwnProperty.call(f.properties, col)) continue
          const val = f.properties[col]
          if (val == null || val === '') continue
          if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') {
            props[col] = val
          } else {
            props[col] = String(val)
          }
        }
      }
      return {
        type: 'Feature',
        geometry: f.geometry,
        properties: props,
      }
    }),
  }
}

export const handleLayerRender: RouteHandler = (req, res, url, _pathname, _sessionId, state) => {
  return void (async () => {
    try {
      // maplibre 显示的「渲染版」GeoJSON：只带几何 + 稳定行号 __i + 图层标记 __layer，**不带其余属性**； / "Render-version" GeoJSON shown by maplibre: geometry + stable row number __i + layer marker __layer only, **without other properties**;
      // 按需投影 1~N 个轻量字段：?labelField=<col>、?fields=a,b,c，以及当前图层已启用的分级色彩字段与图表符号字段。 / projects 1–N lightweight fields on demand: ?labelField=<col>, ?fields=a,b,c, plus the graduation-color and chart-symbol fields enabled on the current layer.
      const id = url.searchParams.get('id') ?? ''
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, say(req, '图层不存在', 'Layer not found'))
      if (layer.mode === 'tile') return void fail(req, res, 400, 'LAYER_MODE_UNSUPPORTED', '瓦片图层不提供 GeoJSON 渲染数据接口', 'GeoJSON render data is not available for tile layers')

      const projFields = new Set<string>()
      const addField = (raw: string | undefined): void => {
        const f = (raw ?? '').trim()
        if (f && f.length <= 128 && !f.startsWith('__')) projFields.add(f)
      }
      addField(url.searchParams.get('labelField') ?? undefined)
      const fieldsParam = url.searchParams.get('fields') ?? ''
      if (fieldsParam) {
        for (const part of fieldsParam.split(',')) addField(part)
      }
      if (layer.thematic?.field) addField(layer.thematic.field)
      if (layer.chartSymbol?.enabled) {
        for (const item of layer.chartSymbol.fields) addField(item.field)
      }
      const fieldList = [...projFields]

      // 未物化 DuckDB 图层：从 duckTable 全量读取（含定义查询），行数在阈值内时取代 geojson 抽样预览，
      // 让 9k+ 等图层的地图显示完整而不是只显示 2000 行抽样。__i 使用 __rid（行回查 /webgis/layer-row 与导出选中一致）。
      // Unmaterialized DuckDB layers: read in full from duckTable (with definition query) when within the render threshold, so layers like 9k+ show all features instead of the 2000-row preview sample. __i is the __rid (consistent with layer-row lookup and selection export).
      if (isDuckFullLayer(layer)) {
        const engine = getDuckDb()
        try {
          const ctx = await openDuckLayerData(layer, engine)
          if (ctx) {
            const total = await countDuckLayerRows(ctx)
            if (total <= Math.max(1, engine.threshold)) {
              const fetched = await fetchDuckLayerFeatures(ctx, {
                columns: fieldList,
                includeRidProperty: true,
              })
              const features: Feature[] = []
              for (const f of fetched) {
                const projected = { ...(f.properties ?? {}) }
                const rid = Number(projected[DUCK_RID])
                delete projected[DUCK_RID]
                features.push({
                  type: 'Feature',
                  geometry: f.geometry,
                  properties: {
                    [LAYER_RENDER_ROW_KEY]: Number.isFinite(rid) ? rid : features.length,
                    [LAYER_RENDER_ID_KEY]: id,
                    ...projected,
                  },
                })
              }
              return void json(res, { type: 'FeatureCollection', features })
            }
          }
        } catch (err) {
          console.warn('[webgis] DuckDB 图层全量渲染读取失败，回退抽样渲染:', id, err instanceof Error ? err.message : String(err))
        }
      }

      // 定义查询过滤：仅匹配要素参与渲染；保留原始行号（__i）以供属性回查。 / Definition-query filtering: only matching features participate in rendering; original row number (__i) is kept for attribute lookups.
      const allFeats = (layer.geojson?.features ?? []) as Feature[]
      let whereAst: ReturnType<typeof parseWhereExpr> | null = null
      if (layer.where && layer.where.trim()) {
        try { whereAst = parseWhereExpr(layer.where) } catch { whereAst = null }
      }
      // 构建 [要素, 原始下标] 列表；有定义查询时仅保留匹配要素。 / Build a [feature, original index] list; with a definition query, keep only matching features.
      const indexedFeats: Array<{ feat: Feature; idx: number }> = []
      for (let i = 0; i < allFeats.length; i++) {
        const f = allFeats[i]!
        if (!whereAst || evaluateWhereExpr(whereAst, f.properties as Record<string, unknown> | null | undefined)) {
          indexedFeats.push({ feat: f, idx: i })
        }
      }
      json(res, buildRenderLightFC(id, fieldList, indexedFeats))
    } catch (err) {
      const detail = localizedErrorText(err, requestLocale(req))
      fail(req, res, 500, 'LAYER_RENDER_READ_FAILED', `读取渲染数据失败：${detail}`, `Failed to read render data: ${detail}`)
    }
  })()
}

export const handleLayerRow: RouteHandler = (req, res, url, _pathname, _sessionId, state) => {
  return void (async () => {
    try {
      // 按行号取整行属性（与 arrow-rid 同思路，面向 maplibre 渲染轻量图层）。row = layer.geojson.features 下标； / Fetch a whole row's attributes by row number (same idea as arrow-rid, for maplibre render-light layers). row = index into layer.geojson.features;
      // 未物化 DuckDB 图层的渲染行号 __i 就是 __rid，按 __rid 从 duckTable 取整行。 / for unmaterialized DuckDB layers the render row number __i is the __rid, so fetch the row from duckTable by __rid.
      const id = url.searchParams.get('id') ?? ''
      const rowRaw = Number(url.searchParams.get('row'))
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, say(req, '图层不存在', 'Layer not found'))
      if (isDuckFullLayer(layer)) {
        const engine = getDuckDb()
        const ctx = await openDuckLayerData(layer, engine)
        if (ctx) {
          if (!Number.isInteger(rowRaw) || rowRaw < 0) {
            return void fail(req, res, 400, 'ROW_INVALID', '行号非法（row 应为非负整数 __rid）', 'Invalid row number (row must be a non-negative integer __rid)')
          }
          const attrs = await fetchDuckLayerRowByRid(ctx, rowRaw)
          if (!attrs) return void fail(req, res, 400, 'ROW_INVALID', `行号非法（__rid=${rowRaw} 不存在）`, `Invalid row number (__rid=${rowRaw} does not exist)`)
          return void json(res, { ok: true, id, name: layer.name, attrs })
        }
      }
      const feats = (layer.geojson?.features ?? []) as Array<{ properties?: Record<string, unknown> }>
      if (!Number.isInteger(rowRaw) || rowRaw < 0 || rowRaw >= feats.length) {
        return void fail(req, res, 400, 'ROW_INVALID', `行号非法（0 ≤ row < ${feats.length}）`, `Invalid row number (0 ≤ row < ${feats.length})`)
      }
      json(res, { ok: true, id, name: layer.name, attrs: feats[rowRaw]?.properties ?? {} })
    } catch (err) {
      const detail = localizedErrorText(err, requestLocale(req))
      fail(req, res, 500, 'ROW_ATTR_READ_FAILED', `读取属性行失败：${detail}`, `Failed to read attribute row: ${detail}`)
    }
  })()
}

export const handleArrow: RouteHandler = (req, res, url, _pathname, sessionId, state) => {
  // 大文件点图层 → GeoArrow IPC 二进制（deck.gl 原始点渲染的传输路径；只有带 duckTable 的图层有）。 / Large point layers → GeoArrow IPC binary (the transport path for deck.gl raw-point rendering; only layers with a duckTable have it).
  // duckCoords 点层：engine 按 chunk 列式读取 → interleaved Point 表（免 spatial、免百万 JS 行对象）； / duckCoords point layers: the engine reads columns by chunk → interleaved Point table (no spatial extension, no millions of JS row objects);
  // duckGeom 线/面：ST_AsWKB → objex-utils。 / duckGeom line/polygon: ST_AsWKB → objex-utils.
  // 视口裁剪（高 zoom）：客户端带 bbox=west,south,east,north 时，先按视野过滤再取 max cap—— / Viewport clipping (high zoom): when the client sends bbox=west,south,east,north, filter by view first and then apply the max cap —
  // 高 zoom 不再无差别抽全表（60 万），只拉「当前视野内」再套上限抽样（见 arrowViewportWhere）。 / at high zoom it no longer samples the whole table (600k) indiscriminately, but pulls only "within the current view" and then applies the cap (see arrowViewportWhere).
  return void (async () => {
    try {
      const id = url.searchParams.get('id') ?? ''
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, say(req, '图层不存在', 'Layer not found'))
      if (!layer.duckTable) return void fail(req, res, 400, 'ARROW_DATA_MISSING', '该图层无 Arrow 数据，请走 /webgis/gis-result', 'This layer has no Arrow data; use /webgis/gis-result instead')
      const engine = getDuckDb()
      // 缩放分级密度：客户端按 zoom 传 max（目标条数），低缩放抽样显示、放大逐级加密度、高缩放全量； / Zoom-tiered density: the client sends max (target row count) by zoom; low zoom shows a sample, zooming in adds density tier by tier, high zoom shows all;
      // 点(duckCoords)/线/面(duckGeom) 共用。带 bbox 时 max 表示「视野内 cap」。 / shared by points (duckCoords) and lines/polygons (duckGeom). With bbox, max means "cap within view".
      const maxRaw = Number(url.searchParams.get('max'))
      const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 0
      // 视口裁剪参数：bbox=west,south,east,north。缺省 = 旧全量/抽样行为；非法给 400。 / Viewport-clipping parameter: bbox=west,south,east,north. Omitted = previous full/sample behavior; invalid = 400.
      const bboxInfo = parseArrowBbox(url.searchParams.get('bbox'), requestLocale(req))
      if (bboxInfo && 'error' in bboxInfo) return void fail(req, res, 400, 'BBOX_INVALID', bboxInfo.error, bboxInfo.errorEn)
      const bbox = bboxInfo ? bboxInfo.bbox : null
      // 分档 IPC 缓存（0=全量）：会话+图层+档位维度——同档秒回、抽样稳定，且不同会话的同名图层不串数据。 / Tiered IPC cache (0 = full): keyed by session + layer + tier — same tier returns instantly with stable sampling, and same-named layers in different sessions never mix data.
      // ⚠️ 带 bbox 的请求视野键难缓存，一律不读也不写缓存；缓存只在无 bbox 分档路径使用。 / ⚠️ Requests with bbox have hard-to-cache view keys, so they never read from or write to the cache; caching is used only on the bbox-less tiered path.
      // ⚠️ 有定义查询（layer.where）时也不缓存：WHERE 变化后缓存键不变会导致 stale 数据。 / ⚠️ Do not cache when a definition query (layer.where) exists either: the cache key stays the same after WHERE changes, which would serve stale data.
      const hasWhere = !!(layer.where && layer.where.trim())
      const sKey = sessionId ?? 'anon'
      let bytes = (bbox || hasWhere) ? undefined : arrowCacheGet(sKey, id, max)
      if (!bytes) {
        // ⚠️ 只拉几何坐标，不拉任何属性列：deck 原始点/线渲染 pickable=false，属性全无用。 / ⚠️ Fetch only geometry coordinates, no attribute columns: deck raw point/line rendering is pickable=false, so attributes are useless.
        // 早期用 SELECT * 把全部字符串属性（如 22 列 CSV 的 16 个字符串列）拉成 JS 对象， / Earlier versions used SELECT * and pulled every string attribute (e.g. 16 string columns of a 22-column CSV) into JS objects,
        // 1.68M 行 × 16 字符串列把宿主堆撑爆（FATAL ERROR: JavaScript heap out of memory）。 / and 1.68M rows × 16 string columns blew the host heap (FATAL ERROR: JavaScript heap out of memory).
        // 带 bbox：FROM 子查询先 WHERE 视野再抽样（filtered<cap 时 DuckDB 自然返回全部）； / With bbox: the FROM subquery filters by view before sampling (DuckDB naturally returns everything when filtered<cap);
        // 无 bbox：保持旧路径（全表 / 全表 USING SAMPLE）。 / without bbox: keep the old path (full table / full table USING SAMPLE).
        const duckTable = layer.duckTable // 已判非空；闭包内属性访问不保留 narrowing，先抽成 const / Already checked non-null; property access loses narrowing inside closures, so hoist it to a const
        // 定义查询（layer.where）编译为 DuckDB SQL WHERE 子句；与 bbox 视口过滤组合 AND。 / Definition query (layer.where) compiled to a DuckDB SQL WHERE clause; combined with the bbox viewport filter via AND.
        let defWhereSql: string | null = null
        if (layer.where && layer.where.trim()) {
          try {
            const ast = parseWhereExpr(layer.where)
            const desc = await engine.describe(duckTable)
            const allowed = new Set(desc.map((c) => c.name))
            defWhereSql = compileWhereToDuckSql(ast, allowed, new Map(desc.map((c) => [c.name, c.type])))
          } catch (e) {
            console.warn('[webgis] Arrow 定义查询编译失败，返回全集:', layer.where, e instanceof Error ? e.message : String(e))
          }
        }
        const arrowFrom = (where: string | null): string => {
          // 合并定义查询 WHERE 与 bbox 视口 WHERE / Combine the definition-query WHERE with the bbox viewport WHERE
          const combined = [defWhereSql, where].filter(Boolean).join(' AND ')
          const base = combined ? `(SELECT * FROM ${duckTable} WHERE ${combined}) __v` : duckTable
          return max > 0 ? `${base} USING SAMPLE ${max} ROWS` : base
        }
        const knownSampleBbox = bbox
          ? ([bbox.west, bbox.south, bbox.east, bbox.north] as [number, number, number, number])
          : layer.bbox
        const useSpatialGrid = getRenderConfig().samplingStrategy !== 'uniform'
        if (layer.duckCoords) {
          const sel = `${quoteIdent(layer.duckCoords.lon)}, ${quoteIdent(layer.duckCoords.lat)}`
          const where = bbox ? arrowViewportWhere({ coords: layer.duckCoords }, bbox) : null
          const combinedWhere = [defWhereSql, where].filter(Boolean).join(' AND ') || null
          const fallbackSql = `SELECT ${sel} FROM ${arrowFrom(where)}`
          const coordsSql = max > 0 && useSpatialGrid
            ? buildSpatialSampleQuery({
                fromSql: duckTable,
                selectCols: sel,
                cap: max,
                spatial: { kind: 'coords', lon: layer.duckCoords.lon, lat: layer.duckCoords.lat },
                knownBbox: knownSampleBbox,
                ridExpr: quoteIdent(DUCK_RID),
                whereSql: combinedWhere,
              })
            : fallbackSql
          if (!bbox) {
            const native = await engine.arrowIpc(coordsSql)
            if (native) {
              const t = pointsToGeoArrowFromIpc(native, layer.duckCoords.lon, layer.duckCoords.lat)
              if (t) bytes = tableToIpc(t)
            }
          }
          if (!bytes) {
            try {
              const positions = await engine.readPointCoordinates(coordsSql)
              bytes = tableToIpc(pointCoordinatesToGeoArrowTable(positions))
            } catch {
              const rows = await engine.run(fallbackSql)
              bytes = tableToIpc(pointsToGeoArrowTable(rows, layer.duckCoords.lon, layer.duckCoords.lat, []))
            }
          }
        } else if (layer.duckGeom) {
          if (!(await engine.ensureSpatial())) {
            return void fail(req, res, 500, 'EXTENSION_UNAVAILABLE', '几何列 Arrow 需要 DuckDB spatial 扩展（首次需联网 INSTALL，之后本地缓存）', 'Geometry Arrow requires the DuckDB spatial extension (first use needs online INSTALL, then cached locally)')
          }
          const g = layer.duckGeom
          const where = bbox ? arrowViewportWhere({ geom: g }, bbox) : null
          const combinedWhere = [defWhereSql, where].filter(Boolean).join(' AND ') || null
          const geomExpr = buildGeomExpr(g.column, g.format, g.sourceCrs)
          const sel = `ST_AsWKB(${geomExpr}) AS __wkb, ${DUCK_RID}`
          const isPointOnly = layer.geometryTypes.length > 0 && layer.geometryTypes.every((t) => t === 'Point' || t === 'MultiPoint')
          let rows: Array<Record<string, unknown>>
          if (max > 0 && useSpatialGrid) {
            try {
              const spatialSql = buildSpatialSampleQuery({
                fromSql: duckTable,
                selectCols: sel,
                cap: max,
                spatial: { kind: 'geom', geomExpr, sizePriority: !isPointOnly },
                knownBbox: knownSampleBbox,
                ridExpr: quoteIdent(DUCK_RID),
                whereSql: combinedWhere,
              })
              rows = await engine.run(spatialSql)
            } catch {
              rows = await engine.run(`SELECT ${sel} FROM ${arrowFrom(where)}`)
            }
          } else {
            rows = await engine.run(`SELECT ${sel} FROM ${arrowFrom(where)}`)
          }
          const table = wkbRowsToGeoArrowTable(rows, '__wkb', [DUCK_RID])
          if (!table) {
            // 视野内无几何要素（bbox 空窗）：返回合法空 arrow（0 行 geoarrow.point），不 500—— / No geometry features in view (empty bbox window): return a valid empty arrow (0 rows, geoarrow.point), not a 500 —
            // 客户端拿空表渲染空、下一轮视野变化再拉；无 bbox 的全空图层仍报错（与旧行为一致）。 / the client renders an empty table and refetches when the view changes; a fully empty layer without bbox still errors (matching old behavior).
            if (bbox) bytes = tableToIpc(pointsToGeoArrowTable([], 'lon', 'lat', []))
            else return void fail(req, res, 500, 'NO_ENCODABLE_GEOMETRY', '没有可编码的几何要素', 'No geometry features to encode')
          } else {
            bytes = tableToIpc(table)
          }
        } else {
          return void fail(req, res, 400, 'ARROW_DATA_MISSING', '该图层无 Arrow 数据，请走 /webgis/gis-result', 'This layer has no Arrow data; use /webgis/gis-result instead')
        }
        if (!bbox && !hasWhere) arrowCacheSet(sKey, id, max, bytes)
      }
      res.writeHead(200, {
        'content-type': 'application/vnd.apache.arrow.stream',
        'cache-control': 'no-store',
      })
      res.end(bytes)
    } catch (err) {
      const detail = localizedErrorText(err, requestLocale(req))
      fail(req, res, 500, 'ARROW_ENCODE_FAILED', `Arrow 编码失败: ${detail}`, `Arrow encoding failed: ${detail}`)
    }
  })()
}

/**
 * 解析 /webgis/arrow 的 bbox=west,south,east,north：
 * - 缺省（null/空串）→ 返回 null（调用方走无 bbox 旧路径）；
 * - 非法（非 4 个有限数 / west>east / south>north）→ 返回 { error }（调用方给 400）。
 *
 * Parse bbox=west,south,east,north for /webgis/arrow:
 * - Omitted (null/empty string) → return null (caller uses the old bbox-less path);
 * - Invalid (not 4 finite numbers / west>east / south>north) → return { error } (caller responds 400).
 */
function parseArrowBbox(
  raw: string | null,
  locale: DuckMapLocale = 'zh',
): { bbox: ArrowBbox } | { error: string; errorEn: string } | null {
  if (!raw) return null
  const parts = raw.split(',')
  if (parts.length !== 4) {
    return {
      error: pickLocalized(locale, 'bbox 参数需为 west,south,east,north 四个数值（逗号分隔）', 'bbox must be four comma-separated numbers: west,south,east,north'),
      errorEn: 'bbox must be four comma-separated numbers: west,south,east,north',
    }
  }
  const nums = parts.map((x) => {
    const t = x.trim()
    return t === '' ? NaN : Number(t)
  })
  if (nums.some((v) => !Number.isFinite(v))) {
    return {
      error: pickLocalized(locale, 'bbox 参数需为四个数值（west,south,east,north）', 'bbox must be four numbers: west,south,east,north'),
      errorEn: 'bbox must be four numbers: west,south,east,north',
    }
  }
  const [west, south, east, north] = nums as [number, number, number, number]
  if (west > east) {
    return {
      error: pickLocalized(locale, 'bbox 参数非法：west 需 ≤ east', 'Invalid bbox: west must be ≤ east'),
      errorEn: 'Invalid bbox: west must be ≤ east',
    }
  }
  if (south > north) {
    return {
      error: pickLocalized(locale, 'bbox 参数非法：south 需 ≤ north', 'Invalid bbox: south must be ≤ north'),
      errorEn: 'Invalid bbox: south must be ≤ north',
    }
  }
  return { bbox: { west, south, east, north } }
}

export const handleArrowAttr: RouteHandler = (req, res, url, _pathname, _sessionId, state) => {
  // 原始点图层点击属性查询：arrow 只传坐标（防大图层爆内存），点击时按坐标查 duck 内存表那一行的全部属性。 / Attribute lookup on click for raw-point layers: arrow transports only coordinates (to avoid blowing memory on large layers); on click, all attributes are looked up in the duck in-memory table by coordinate.
  return void (async () => {
    try {
      const id = url.searchParams.get('id') ?? ''
      const lon = Number(url.searchParams.get('lon'))
      const lat = Number(url.searchParams.get('lat'))
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, say(req, '图层不存在', 'Layer not found'))
      if (!layer.duckTable || !layer.duckCoords) {
        return void fail(req, res, 400, 'COORD_ATTR_UNSUPPORTED', '该图层无坐标属性查询数据（仅 duckTable 点图层支持）', 'This layer has no coordinate attribute lookup data (only duckTable point layers are supported)')
      }
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return void fail(req, res, 400, 'COORD_INVALID', '坐标参数非法', 'Invalid coordinate parameters')
      const engine = getDuckDb()
      const qlon = quoteIdent(layer.duckCoords.lon)
      const qlat = quoteIdent(layer.duckCoords.lat)
      // 1) 精确匹配：箭头链路与查询读同一 duck 列，同一 DOUBLE 值，等值应命中。 / 1) Exact match: the arrow path and this query read the same duck column and the same DOUBLE value, so equality should match.
      //    lon/lat 已通过 Number.isFinite 校验，内联为数值字面量，避免动态列名与参数绑定混用。 /    lon/lat have passed Number.isFinite validation and are inlined as numeric literals, avoiding mixing dynamic column names with bound parameters.
      let rows = await engine.run(
        `SELECT * FROM ${layer.duckTable} WHERE ${qlon} = ${lon} AND ${qlat} = ${lat} LIMIT 1`,
      )
      // 2) 兜底：±1e-5 度（≈1m）最近邻，吸收子像素/浮点舍入差异。 / 2) Fallback: nearest neighbor within ±1e-5 degrees (≈1m), absorbing sub-pixel/float-rounding differences.
      if (rows.length === 0) {
        rows = await engine.run(
          `SELECT * FROM ${layer.duckTable} WHERE abs(${qlon} - ${lon}) < 1e-5 AND abs(${qlat} - ${lat}) < 1e-5 ORDER BY abs(${qlon} - ${lon}) + abs(${qlat} - ${lat}) LIMIT 1`,
        )
      }
      const row = rows[0]
      if (!row) {
        // 诊断：报告全表最近距离，区分「精度差」与「index 错位（坐标差很远）」。 / Diagnostic: report the nearest distance across the whole table to distinguish "precision difference" from "index mismatch (coordinates far apart)".
        const probe = await engine.run(`SELECT min(abs(${qlon} - ${lon}) + abs(${qlat} - ${lat})) AS d FROM ${layer.duckTable}`)
        const d = probe[0]?.d
        return void json(res, {
          ok: false,
          message: pickLocalized(
            requestLocale(req),
            `未命中该坐标的要素（点击坐标 ${lon},${lat}，全表最近距离 ${d != null ? `${d}°` : '未知'}）`,
            `No feature found at this coordinate (clicked ${lon},${lat}; nearest distance in table ${d != null ? `${d}°` : 'unknown'})`,
          ),
        })
      }
      const attrs: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(row)) {
        if (k === layer.duckCoords.lon || k === layer.duckCoords.lat || k === DUCK_RID) continue
        attrs[k] = normalizeValue(v)
      }
      const ridNum = Number(row[DUCK_RID])
      json(res, {
        ok: true,
        id,
        name: layer.name,
        attrs,
        ...(Number.isInteger(ridNum) && ridNum >= 0 ? { rid: ridNum } : {}),
      })
    } catch (err) {
      const detail = localizedErrorText(err, requestLocale(req))
      fail(req, res, 500, 'COORD_ATTR_FAILED', `坐标属性查询失败: ${detail}`, `Coordinate attribute lookup failed: ${detail}`)
    }
  })()
}

export const handleArrowRid: RouteHandler = (req, res, url, _pathname, _sessionId, state) => {
  // Arrow 几何列图层（点/线/面，duckGeom）点击属性查询：arrow 只带几何 + 稳定行号 rowid()， / Attribute lookup on click for Arrow geometry-column layers (point/line/polygon, duckGeom): arrow carries only geometry + the stable row-number rowid(),
  // 点击命中行的 __rid 回查整行属性（跨 zoom 分档稳定，不像坐标/索引会错位）。响应形状与 arrow-attr 一致。 / and a click looks up the whole row's attributes by __rid (stable across zoom tiers, unlike coordinates/indices which can shift). The response shape matches arrow-attr.
  return void (async () => {
    try {
      const id = url.searchParams.get('id') ?? ''
      const ridRaw = Number(url.searchParams.get('rid'))
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void notFound(res, say(req, '图层不存在', 'Layer not found'))
      if (!layer.duckTable || !layer.duckGeom) {
        return void fail(req, res, 400, 'RID_ATTR_UNSUPPORTED', '该图层无行号属性查询数据（仅 duckGeom 几何列图层支持）', 'This layer has no row-number attribute lookup data (only duckGeom geometry-column layers are supported)')
      }
      if (!Number.isInteger(ridRaw)) return void fail(req, res, 400, 'RID_INVALID', 'rid 参数非法', 'Invalid rid parameter')
      const engine = getDuckDb()
      const g = layer.duckGeom
      // 同时取回该行几何（ST_AsGeoJSON，已归一到 4326）：客户端用它做「与 maplibre 图层一致」的点击高亮。 / Also fetch that row's geometry (ST_AsGeoJSON, already normalized to 4326): the client uses it for click highlighting consistent with the maplibre layer.
      let geomSql: string
      try {
        geomSql = `ST_AsGeoJSON(${buildGeomExpr(g.column, g.format, g.sourceCrs)}) AS __geometry`
      } catch {
        geomSql = `ST_AsGeoJSON(${quoteIdent(g.column)}) AS __geometry`
      }
      const rows = await engine.run(
        `SELECT ${geomSql}, * FROM ${layer.duckTable} WHERE ${DUCK_RID} = ${ridRaw} LIMIT 1`,
      )
      const row = rows[0]
      if (!row) return void json(res, { ok: false, message: pickLocalized(requestLocale(req), `未命中行号 ${ridRaw}（图层数据可能已变更）`, `Row number ${ridRaw} not found (layer data may have changed)`) })
      const attrs: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(row)) {
        // 跳过几何列、保留行号列与内部取回的几何串（几何/内部列不进属性浮窗） / Skip the geometry column, keep the row-number column and the internally fetched geometry string (geometry/internal columns do not enter the attribute popup)
        if (k === g.column || k === DUCK_RID || k === '__geometry') continue
        attrs[k] = normalizeValue(v)
      }
      let geometry: unknown = null
      const rawGeom = row.__geometry
      if (typeof rawGeom === 'string' && rawGeom) {
        try { geometry = JSON.parse(rawGeom) } catch { geometry = null }
      }
      json(res, { ok: true, id, name: layer.name, attrs, ...(geometry ? { geometry } : {}) })
    } catch (err) {
      const detail = localizedErrorText(err, requestLocale(req))
      fail(req, res, 500, 'RID_ATTR_FAILED', `行号属性查询失败: ${detail}`, `Row-number attribute lookup failed: ${detail}`)
    }
  })()
}

/**
 * 接收前端防抖上报的当前地图视口与框选计数（`POST /webgis/viewport`）。
 * 让 MCP / Agent 在独立桌面浏览器或内嵌浏览器模式下都能通过 `webgis_get_state` 准确感知用户当前视野与选中规模。
 */
export const handleViewportSync: RouteHandler = (req, res, _url, _pathname, _sessionId, state) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 8 * 1024)
      const body = JSON.parse(raw) as {
        center?: unknown
        zoom?: unknown
        bbox?: unknown
        width?: unknown
        height?: unknown
        selectionCount?: unknown
        surfaceMode?: unknown
      }
      if (!Array.isArray(body.center) || body.center.length !== 2) {
        return void fail(req, res, 400, 'VIEWPORT_INVALID', 'center 必须为 [lng, lat]', 'center must be [lng, lat]')
      }
      const cLng = Number(body.center[0])
      const cLat = Number(body.center[1])
      const zoom = Number(body.zoom)
      if (!Number.isFinite(cLng) || !Number.isFinite(cLat) || !Number.isFinite(zoom)) {
        return void fail(req, res, 400, 'VIEWPORT_INVALID', 'center/zoom 数值非法', 'Invalid center/zoom values')
      }
      if (!Array.isArray(body.bbox) || body.bbox.length !== 4) {
        return void fail(req, res, 400, 'VIEWPORT_INVALID', 'bbox 必须为 [west, south, east, north]', 'bbox must be [west, south, east, north]')
      }
      const b0 = Number(body.bbox[0])
      const b1 = Number(body.bbox[1])
      const b2 = Number(body.bbox[2])
      const b3 = Number(body.bbox[3])
      if (![b0, b1, b2, b3].every(Number.isFinite)) {
        return void fail(req, res, 400, 'VIEWPORT_INVALID', 'bbox 数值非法', 'Invalid bbox values')
      }
      const next: ClientViewportState = {
        center: [Number(cLng.toFixed(6)), Number(cLat.toFixed(6))],
        zoom: Number(zoom.toFixed(2)),
        bbox: [Number(b0.toFixed(6)), Number(b1.toFixed(6)), Number(b2.toFixed(6)), Number(b3.toFixed(6))],
        updatedAt: Date.now(),
      }
      const w = Number(body.width)
      const h = Number(body.height)
      if (Number.isFinite(w) && w > 0) next.width = Math.round(w)
      if (Number.isFinite(h) && h > 0) next.height = Math.round(h)
      const sel = Number(body.selectionCount)
      if (Number.isFinite(sel) && sel >= 0) next.selectionCount = Math.floor(sel)
      if (body.surfaceMode === 'desktop' || body.surfaceMode === 'embedded' || body.surfaceMode === 'host-plugin') {
        next.surfaceMode = body.surfaceMode
      }
      state.viewport = next
      state.lastClientPollAt = next.updatedAt
      json(res, { ok: true, viewport: next })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '请求体无效', 'Invalid request body')
      fail(req, res, 400, 'BAD_REQUEST', msg, msg)
    }
  })()
}
