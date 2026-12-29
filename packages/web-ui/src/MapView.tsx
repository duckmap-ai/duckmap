/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { apiFetch } from './api-client.js'
import { uiIsEn, uiText } from './ui-locale.js'
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import maplibregl from 'maplibre-gl'
import type { GeoJSONSource, Map as MapLibreMap, MapGeoJSONFeature, MapMouseEvent, Point, RasterTileSource } from 'maplibre-gl'
import { booleanIntersects } from '@turf/boolean-intersects'
import styles from './webgis.module.css'
import { LayerPanel } from './LayerPanel.js'
import { StyleDrawer } from './StyleDrawer.js'
import { MapLegendOverlay, useLegendOverlayPrefs } from './MapLegendOverlay.js'
import { buildLegendModel, legendDisplayRows } from './legend-model.js'
import { MessagesLayer } from './messages/MessagesDrawer.js'
import { SurfaceOverlays } from './SurfaceOverlays.js'
import { applyThematicToMap, applyVisualStyleToMap } from './map-render-spec.js'
import { pickDefaultLabelField } from '@duckmap/shared/map-style-presets'
import type { ExportPrefill } from './ExportMapDialog.js'
import type { WorkspaceAutoSaveState } from '@duckmap/shared/dmap-project'
import type { ExportedFeatureFile, ExportFeaturesDialogProps } from './ExportFeaturesDialog.js'
import type { WebgisT } from './webgis-i18n.js'
import { ensure } from './chunk-loader.js'
import { sessionUrl } from './sessionUrl.js'
import { clearKnownLayersRev, registerRevConflictHandler, setKnownLayersRev } from './layers-rev.js'
import { postJsonReportingFailure } from './post-json.js'
import { showFileEntryToast, syncActiveSessionForFileEntry } from './file-entry.js'
import { prefillComposerDraft } from './composer-prefill.js'
import { parseViewportInput } from './viewport-input.js'
import {
  AMAP_VEC_TILES,
  BASE_MAPS,
  baseMapAction,
  baseMapsForLocale,
  defaultBaseMapForLocale,
  defaultInitialViewportForLocale,
  isGcj02Basemap,
  isGlobalLocale,
  needsCartoKey,
  needsTiandituKey,
  type BaseMapCrs,
  type BaseMapDef,
} from '@duckmap/shared/basemaps'
import { DEFAULT_SCHEME_ID, GLOBAL_SCHEME_ID, isPresetSchemeId } from '@duckmap/shared/basemap-schemes'
import { gcj02ToWgs84, transformGeoJsonCoords, wgs84ToGcj02 } from '@duckmap/shared/crs-gcj02'
import type { OverlayService } from '@duckmap/shared/webgis-services'
import { BasemapSwitcher } from './BasemapSwitcher.js'
import { hexbinFC } from './hex-bins.js'
import type { DeckController, DeckControllerHost, TripsPlaybackSnapshot } from './deck/controller.js'
import type { Layer as DeckLayer } from '@deck.gl/core'
import type { Tile3DController, Tile3DKeys } from './deck/tile3d-controller.js'
import { TripsPlaybackBar } from './TripsPlaybackBar.js'
import { IframePanesDock } from './IframePanesDock.js'
import { iframePanesStore, useIframePanes, type ServerHtmlPaneEntry } from './html-panes-store.js'
import type { DeckChartMode } from './deck-charts.js'
import { geojsonKindOf, rawLineData, rawPointData, rawPolygonData } from './geoarrow-utils.js'
import type { ChartSymbolSpec, DisplayMode, FeaturePayload, LayerGroup, LayerSummary, LayerVisualStyle, ThematicSpec } from './gis-types.js'
import type { Feature, FeatureCollection, Polygon } from 'geojson'
import { formatArea, formatDistance, haversineM, pathMeters, polygonAreaM2, ringPathMeters, segmentMeters, type Pt } from './measure-utils.js'
// 自本文件拆分出的模块级 helper（样式/高亮/浮窗/点击链路/渲染规格） / Module-level helpers split out of this file (styles, highlighting, popups, click pipeline, render specs).
import { EMPTY_COLLECTION, applyBaseMap, baseStyle, fmtCoord, ensureDataLayers, ensureMeasureLayers, resolveRuntimeStyleUrl } from './map-style.js'
import { useMapMeasure } from './use-map-measure.js'
import { createLayerSync, type LayerSync } from './layer-sync.js'
import { clearMapSelection, clearMapBrightSelection, setMapBrightSelection, setMapSelectionCollection, isSelectionLayerId } from './map-highlight.js'
import { clearSqlStudioHighlight, setSqlStudioHighlight } from './sql-studio-highlight.js'
import type { MapViewportSnapshot, SqlStudioBridge, SqlStudioProps, StudioOpenDocRequest, StudioViewport, WmsPickPayload } from './sql-studio/types.js'
import { getStudioRuntime, type StudioMapBridge, type StudioPaneBridge } from './sql-studio/runtime.js'
import { useMapSelection, computeSelectionBbox, type LayerSelection, type MapInteractionMode } from './use-map-selection.js'
import type { AttributeDrawerSource } from './attribute-table-utils.js'
import { SelectionToolbar, type SpatialDragResult } from './SelectionToolbar.js'
import { CompareLayersModal, type CompareSelectionValue } from './CompareLayersModal.js'
import { CompareView, type CompareInitialView, type CompareViewHandle } from './CompareView.js'
import { QuickStartTutor } from './QuickStartTutor.js'
import { COMPARE_ALLOW_DECK_OPTS, DEFAULT_COMPARE_CONFIG, effectiveCompareSyncView, pruneCompareIds, type CompareMode } from './compare-logic.js'
import { SelectByAttrModal, type SelectByAttrResult } from './SelectByAttrModal.js'
import { useOptionalHostBridge } from './bridge/context.js'
import { useWorkbenchTopbarSlot } from './workbench/topbar-slot.js'
import { listUiExtensions } from './bridge/types.js'
import { PluginErrorBoundary } from './plugins/host-sdk.js'
import { PluginCenterModal } from './plugins/PluginCenterModal.js'
import {
  dispatchPluginsChangedEvent,
  resolvePluginText,
  useRuntimePlugins,
  type RuntimePluginMenuEntry,
  type RuntimePluginSummary,
} from './plugins/runtime-loader.js'
import { SelectionBottomDrawer } from './SelectionBottomDrawer.js'
import { extractBasemapFeatures } from './basemap-extract.js'
import type { BasemapExportParams } from '@duckmap/shared/wire-types'
import { isScalar, scalarRows, featureTitle, fmtCell, makeAttrTable, buildPopupContent, buildClusterPopupContent } from './map-popup.js'
import { queryFeatures, collectCoords, captureMapScreenshot, drawPin, fitToGeoJSON, clearPick, recordPick } from './map-pick.js'
import type { ScreenshotPayload } from './map-pick.js'
import { renderKinds, makeRenderLayer, darkenHex, maxDensityOf, hexHeightFor, makeHeatLayer, makeHexLayer, CLUSTER_BASE_RADIUS, shadeColor, clusterColorFor, clusterRadius, makeClusterLayer, makeClusterCountLayer, LAYER_KINDS, ALL_RENDER_SUFFIXES, RENDER_ROW_KEY, RENDER_LAYER_KEY, DECK_MODES, SRC, RID, SRC_HEX, layerShapeKey, rowLookupOf } from './map-render-spec.js'
import type { RenderKind, RenderStyle } from './map-render-spec.js'

/**
 * 点选容差（像素）。精确命中落空时，扩成 (2t+1)² 的方框再查一次。 / Pick tolerance in pixels. When an exact hit misses, retry inside a (2t+1)^2 box.
 * 8px 接近触摸屏的常规容差：既能捞回 1px 宽的线和半径 2px 的点，又不至于抓到明显不在光标下的东西。 / 8px approximates a typical touch tolerance: recovers 1px-wide lines and 2px-radius points without selecting clearly unrelated features.
 */
const PICK_TOLERANCE_PX = 8

interface StateResponse {
  baseTileUrl: string
  /** 当前生效的基础底图方案（新打开的 DuckMap 同步该方案底图组合，第 1 项为默认底图）。 / Active base map scheme (newly opened DuckMap views sync this scheme; the first entry is the default basemap). */
  basemapScheme?: {
    id: string
    name: string
    maps: BaseMapDef[]
  }
  /** 天地图密钥（插件配置下发）；空串 = 未配置，切换器锁定天地图条目。 / Tianditu key (from plugin config); empty string = not configured, so the switcher locks Tianditu entries. */
  tiandituKey: string
  /** 设置页启用的天地图服务；决定切换器显示哪些条目。 / Tianditu services enabled on the settings page; determines which switcher entries are shown. */
  tiandituServices?: { vector: boolean; imagery: boolean }
  /** CartoDB API Key（插件配置下发）；空串 = 未配置，切换器锁定 CartoDB 条目。 / CartoDB API key (from config); empty string = not configured, so CartoDB entries stay locked. */
  cartoKey?: string
  /** 3D Tiles 密钥（Cesium Ion / Google 3D Tiles）。 */
  tile3dKeys?: Tile3DKeys
  /** 用户可配置的渲染与空间抽样阈值（设置页修改后立即下发）。 */
  renderConfig?: { sampleThreshold: number; deckThreshold: number; samplingStrategy: 'spatial-grid' | 'uniform' }
  /** 地图分屏 HTML iframe 窗格列表与单调版本号。 / Iframe pane list for map split view plus a monotonic version counter. */
  htmlPanes?: ServerHtmlPaneEntry[]
  htmlPaneFocusId?: string | null
  htmlPanesSeq?: number
  dataset: { name: string; featureCount: number; visible: boolean } | null
  navigate: { id: number; lng: number; lat: number; zoom?: number } | null
  /** host 请求「捕获当前视图」：seq 变化即需要截一次当前地图（中心为关注点）。 / Host request to capture the current view: a seq change triggers one map screenshot centered on the focus point. */
  capture: { seq: number } | null
  /** host 发起的出图请求（AI 工具 webgis_export_map）：见新 seq → 打开出图弹窗并预填。 / Host-initiated export request (AI tool webgis_export_map): on a new seq, open the export dialog with prefilled settings. */
  exportRequest: {
    seq: number
    params?: ExportPrefill
  } | null
  exportImage: { id: number; width: number; height: number; title?: string } | null
  /** host 发起的底图要素导出（AI 工具 webgis_export_basemap）：见新 seq → 按当前视窗提取并回传。 / Host-initiated basemap feature export (AI tool webgis_export_basemap): on a new seq, extract features in the current viewport and report back. */
  basemapRequest: { seq: number; params: BasemapExportParams } | null
  /** 导入其它会话工程后待预填的「引用原会话」文本（见新 seq 填入输入框，不自动发送）。 / Text for prefilling the "reference original session" input after importing another session project (a new seq fills the input without sending). */
  referencePrompt?: { seq: number; text: string; sessionId: string } | null
  /** 会话底图态（客户端手动切换同步，或打开 .rgis 工程恢复底图时由服务端下发）。 / Session basemap state (synced on manual switch, or pushed by the server when opening a .rgis project). */
  basemap?: {
    seq: number
    id: string
    name?: string
    kind?: 'raster' | 'style'
    url?: string
    labelUrl?: string
    crs?: BaseMapCrs
    tileSize?: number
    attribution?: string
    source: 'client' | 'project'
  } | null
  /** 图层注册表摘要（无 geojson）：rev 变化时按 id 拉全量渲染。 / Layer registry summary (without geojson): refetch full render data by id when rev changes. */
  layers: LayerSummary[]
  /** 单层可折叠图层分组列表。 / Flat, collapsible layer group list. */
  layerGroups?: LayerGroup[]
  /** 地图名称（图层面板标题）：打开工程或保存后为文件名（不含后缀），未保存时为 null。 / Map name (layer panel title): file name without extension after opening or saving a project, null when unsaved. */
  mapName?: string | null
  /** 当前是否已关联工作区/本地地图工程路径。 */
  projectBound?: boolean
  projectFormat?: 'dmap' | 'dmapkg' | 'rgis' | 'rgispkg' | null
  /** 当前工作区 `.dmap` 绝对路径。 */
  projectPath?: string | null
  /** 工作空间自动保存实时状态（saved 仅代表确实位于工作区 maps/ 下）。 */
  autoSave?: WorkspaceAutoSaveState | null
  /** 进程级全局图层剪贴板状态（支持跨会话粘贴）。 / Process-wide layer clipboard state (supports pasting across sessions). */
  layerClipboard?: { hasItem: boolean; name?: string; mode?: DisplayMode }
}

// ---- 底图切换 + 叠加服务 + 样式重建 ---- / Basemap switching + overlay services + style rebuild

// ---- supercluster 聚合圈：单层 circle + circle-blur 羽化边缘（内发光） ---- / supercluster cluster circles: a single circle layer with circle-blur feathering (inner glow)
// maplibre 官方 paint 属性 circle-blur 直接生成"实心核心 + 高斯羽化边缘"，单层即内发光效果， / MapLibre's circle-blur paint property produces a solid core with a Gaussian feathered edge, giving an inner-glow effect in one layer
// 比多同心圆叠加省约 20 倍绘制、无环纹、增删/点击管理更简单。 / ~20x cheaper than stacked concentric circles, no banding, and simpler add/remove/click management.
// 数量越大：圈越大、颜色越深（在图层基色上加深，支持用户指定任意颜色）。 / Larger counts yield larger, darker circles (darkened from the layer base color; any user color is supported).

/** ExportMapDialog（export 懒 chunk）的 props（镜像自 ExportMapDialog.tsx 实际签名）。 / Props for ExportMapDialog (export lazy chunk), mirrored from the actual ExportMapDialog.tsx signature. */
interface ExportDialogProps {
  open: boolean
  onClose: () => void
  layers: LayerSummary[]
  mapRef: { current: MapLibreMap | null }
  t: WebgisT
  prefill?: ExportPrefill | null
  onExported?: (dataUrl: string, width: number, height: number, title: string) => void | Promise<void>
  onSentToAgent?: () => void
  setExportHiddenLayers?: (ids: string[] | null) => void
  onToast?: (kind: 'ok' | 'fail', msg: string, durationMs?: number) => void
}

interface CompareState {
  leftIds: string[]
  rightIds: string[]
  showBasemap: boolean
  showLegend: boolean
  exportLegend: boolean
  initialView: CompareInitialView
  /** P1 预留（P0 恒为默认值，不渲染对应 UI）。 / P1 placeholders (defaults in P0, no UI yet). */
  mode: CompareMode
  syncView: boolean
  leftBaseMapId: string | null
  rightBaseMapId: string | null
}

const WEBMERCATOR_HALF = 20037508.342789244

/** 经纬度 → EPSG:3857（Web Mercator）。 */
function lngLatTo3857(lng: number, lat: number): [number, number] {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat))
  const x = (lng * WEBMERCATOR_HALF) / 180
  const y = (Math.log(Math.tan(((90 + clampedLat) * Math.PI) / 360)) * WEBMERCATOR_HALF) / Math.PI
  return [x, y]
}

/** 计算地图当前视口（WGS84 包络 + EPSG:3857 包络；GCJ-02 底图自动反算为 WGS84）。 */
function mapViewportSnapshot(map: MapLibreMap, gcj02: boolean): MapViewportSnapshot {
  const bounds = map.getBounds()
  let w = bounds.getWest()
  let e = bounds.getEast()
  let s = bounds.getSouth()
  let n = bounds.getNorth()
  if (gcj02) {
    ;[w, s] = gcj02ToWgs84(w, s)
    ;[e, n] = gcj02ToWgs84(e, n)
  }
  w = Math.max(-180, Math.min(180, w))
  e = Math.max(-180, Math.min(180, e))
  s = Math.max(-90, Math.min(90, s))
  n = Math.max(-90, Math.min(90, n))
  if (w > e) {
    // 跨日期变更线：退化取全球经度范围，保证 bbox 合法 / Antimeridian crossing: fall back to full longitude range for a valid bbox
    w = -180
    e = 180
  }
  if (s > n) {
    const t = s
    s = n
    n = t
  }
  const [minx, miny] = lngLatTo3857(w, s)
  const [maxx, maxy] = lngLatTo3857(e, n)
  const container = map.getContainer()
  return {
    bboxWgs84: [w, s, e, n],
    bbox3857: [minx, miny, maxx, maxy],
    zoom: map.getZoom(),
    sizePx: { width: container.clientWidth || 1, height: container.clientHeight || 1 },
  }
}

/** WMS 点查载荷（当前视口 3857 包络 + 点击像素）。 */
function wmsPickPayload(map: MapLibreMap, gcj02: boolean, pixel: { x: number; y: number }): WmsPickPayload {
  const snap = mapViewportSnapshot(map, gcj02)
  return {
    bbox3857: snap.bbox3857,
    width: snap.sizePx.width,
    height: snap.sizePx.height,
    pixel: { x: pixel.x, y: pixel.y },
  }
}

/** 将任意 GeoJSON 对象归一化为 FeatureCollection（地图高亮桥只渲染面/线/点要素集合）。 */
function toFeatureCollection(input: unknown): FeatureCollection | null {
  if (!input || typeof input !== 'object') return null
  const g = input as { type?: unknown; features?: unknown }
  if (g.type === 'FeatureCollection' && Array.isArray(g.features)) return input as FeatureCollection
  if (g.type === 'Feature') return { type: 'FeatureCollection', features: [input as Feature] }
  return null
}

/** 全帧 WebGIS 地图（GIS 模式下填满对话页主区域）。 / Full-frame WebGIS map (fills the conversation main area in GIS mode). */
export function MapView({
  sessionId,
  sessionCwd,
  t,
  onAskProjectImportMode,
}: {
  sessionId?: string
  sessionCwd?: string
  t: WebgisT
  onAskProjectImportMode?: (fileName: string) => Promise<'merge' | 'replace' | null>
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  /** 提供给 MapLibre IControl（SelectionToolbar）的响应式地图实例。 / Reactive map instance exposed to MapLibre IControl (SelectionToolbar). */
  const [mapInst, setMapInst] = useState<MapLibreMap | null>(null)
  /** 地图容器真实像素尺寸（由 ResizeObserver 实时同步，驱动窄屏自动收起与拉宽自动展开）。 / Real pixel size of the map container (live-synced by ResizeObserver; drives auto-collapse on narrow screens and auto-expand when widened). */
  const [mapSize, setMapSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const markerRef = useRef<maplibregl.Marker | null>(null)
  /** 当前会话 id（随渲染更新；异步轮询/事件回调经 ref 读取最新值）。 / Current session id (updated per render; async polls and event callbacks read the latest via ref). */
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const sessionCwdRef = useRef(sessionCwd)
  sessionCwdRef.current = sessionCwd
  /** 当前翻译函数（随语言切换更新；一次性绑定的事件回调经此读取最新 t，避免 stale）。 / Current translate function (updated on locale switch; one-shot event callbacks read the latest t via ref to avoid stale closures). */
  const tRef = useRef(t)
  tRef.current = t
  /** 点击属性浮窗（maplibre Popup）：同一时刻最多一个，新点击/空点击/捕获会先关闭旧的。 / Click attribute popup (MapLibre Popup): at most one at a time; a new click, empty click, or capture closes the previous one first. */
  const popupRef = useRef<maplibregl.Popup | null>(null)
  /** 跨图层持久要素选中态 + 交互模式（默认平移 pan）。 / Persistent cross-layer feature selection state + interaction mode (pan by default). */
  const mapSel = useMapSelection()
  /** 地图分屏 HTML iframe 状态（驱动 Flex 左右/上下分屏布局）。 / Map split-view HTML iframe state (drives the Flex left/right or top/bottom layout). */
  const iframeSnap = useIframePanes()
  /** TripsLayer 轨迹动画控制条实时快照（仅存在可见 trips 图层时非空）。 / Live snapshot of the TripsLayer animation control bar (non-null only when a visible trips layer exists). */
  const [tripsSnap, setTripsSnap] = useState<TripsPlaybackSnapshot | null>(null)
  const tripsUnsubRef = useRef<(() => void) | null>(null)
  /** Tile3DLayer 独立懒 chunk 控制器引用与加载 Promise（按需加载 assets/tile3d.js）。 / Tile3DLayer lazy-chunk controller ref and load promise (loads assets/tile3d.js on demand). */
  const tile3dRef = useRef<Tile3DController | null>(null)
  const tile3dPromiseRef = useRef<Promise<Tile3DController> | null>(null)
  const tile3dKeysRef = useRef<Tile3DKeys>({ cesiumIonToken: '', googleMapsApiKey: '' })
  const warnedTile3dGcjRef = useRef(false)
  const [attrSelectOpen, setAttrSelectOpen] = useState(false)
  const [attrSelectLayerId, setAttrSelectLayerId] = useState<string | null>(null)
  const [bottomDrawerOpen, setBottomDrawerOpen] = useState(false)
  const [bottomLayerId, setBottomLayerId] = useState<string | null>(null)
  const [bottomSource, setBottomSource] = useState<AttributeDrawerSource>('layer')
  const [bottomOpenSeq, setBottomOpenSeq] = useState(0)
  const bottomSourceRef = useRef<AttributeDrawerSource>('layer')
  bottomSourceRef.current = bottomSource
  /** 地图点选/空间选择后自动打开底部属性表的“所选要素”视图；从图层视图切过来时重置筛选。 / Auto-open the bottom attribute table in selection view after picking/spatial selection; reset filters when switching over from layer view. */
  const openSelectionDrawer = (layerId: string | null): void => {
    const switchingFromLayer = bottomSourceRef.current === 'layer'
    setBottomSource('selection')
    setBottomLayerId(layerId)
    if (switchingFromLayer) setBottomOpenSeq((n) => n + 1)
    setBottomDrawerOpen(true)
  }
  const [exportFeaturesOpen, setExportFeaturesOpen] = useState(false)
  const [ExportFeaturesDialogComp, setExportFeaturesDialogComp] = useState<ComponentType<ExportFeaturesDialogProps> | null>(null)
  /** SQL Console 工作台：closed / half（地图下方半屏） / full（覆盖整个地图视图） / minimized（收起为悬浮胶囊，保活不销毁）。 / SQL Console workbench mode. */
  const [sqlStudioMode, setSqlStudioMode] = useState<'closed' | 'half' | 'full' | 'minimized'>('closed')
  const sqlStudioLastModeRef = useRef<'half' | 'full'>('half')
  const hostBridge = useOptionalHostBridge()
  const surface = hostBridge?.surface
  const hostBridgeRef = useRef(hostBridge)
  hostBridgeRef.current = hostBridge
  const [layerCollapseSeq, setLayerCollapseSeq] = useState(0)
  /** 退出对比时恢复图层面板展开的递增信号（经 expandRequestSeq 传给 LayerPanel）。 / Incrementing signal to re-expand the layer panel when leaving compare (passed to LayerPanel as expandRequestSeq). */
  const [layerExpandSeq, setLayerExpandSeq] = useState(0)
  /** 进入对比前图层面板是否处于展开态（退出对比时据此决定是否恢复）。 / Whether the layer panel was open before entering compare (drives restore on exit). */
  const layerOpenBeforeCompareRef = useRef(false)
  const [webglLost, setWebglLost] = useState(false)
  const [sessionMismatch, setSessionMismatch] = useState<{
    activeSessionId: string | null
    instanceId: string | null
    requestedSessionId?: string | null
    resumableSnapshot?: boolean
    resuming?: boolean
    resumeError?: string | null
  } | null>(null)
  /** 恢复旧会话磁盘快照（保活当前 URL 的 session/cwd 并整页重载，让页面无缝重新挂载图层与工作区）。 / Restore the stale session's disk snapshot (keeps URL session/cwd and reloads so layers & workspace remount seamlessly). */
  const restoreRequestedSession = async (): Promise<void> => {
    const target = sessionMismatch?.requestedSessionId
    if (!target || sessionMismatch?.resuming) return
    setSessionMismatch((prev) => (prev ? { ...prev, resuming: true, resumeError: null } : prev))
    try {
      const res = await apiFetch(sessionUrl(sessionRef.current || target, '/webgis/sessions'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'resume', sessionId: target, activate: false }),
      })
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean
        resumed?: { ok?: boolean; error?: string } | null
        message?: string
        error?: string
      } | null
      if (res.ok && body?.resumed?.ok !== false) {
        if (typeof window !== 'undefined') window.location.reload()
        return
      }
      const msg = body?.resumed?.error || body?.message || body?.error || t('workbench.sessionMismatchRestoreFailed')
      setSessionMismatch((prev) => (prev ? { ...prev, resuming: false, resumeError: msg } : prev))
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : t('workbench.sessionMismatchRestoreFailed')
      setSessionMismatch((prev) => (prev ? { ...prev, resuming: false, resumeError: msg } : prev))
    }
  }
  const selectionTotalRef = useRef(0)
  const reportViewportRef = useRef<(() => void) | null>(null)
  selectionTotalRef.current = mapSel.selection.totalSelected
  useEffect(() => {
    reportViewportRef.current?.()
  }, [mapSel.selection.totalSelected])
  /** sqlstudio 懒 chunk 加载完成的工作台组件（打开时才拉取编辑器等代码）。 / Workbench component loaded from the sqlstudio lazy chunk on demand. */
  const [SqlStudioComp, setSqlStudioComp] = useState<ComponentType<SqlStudioProps> | null>(null)
  const [sqlStudioHeight, setSqlStudioHeight] = useState(360)
  const [sqlStudioInitialQuery, setSqlStudioInitialQuery] = useState<string | undefined>(undefined)
  const [sqlStudioFocus, setSqlStudioFocus] = useState<string | undefined>(undefined)
  /** 当前打开的通用扩展面板（由 hostBridge.uiExtensions 与插件中心动态加载的 map-panel 槽位共同提供）。 */
  const [extensionPanel, setExtensionPanel] = useState<{
    id: string
    pluginId?: string
    layerId?: string
    minimized?: boolean
    label?: string
  } | null>(null)
  const [pluginCenterOpen, setPluginCenterOpen] = useState(false)
  const [pluginCenterFocusId, setPluginCenterFocusId] = useState<string | null>(null)
  const runtimePluginsState = useRuntimePlugins(hostBridge?.apiBaseUrl ?? '', hostBridge?.hostKind)
  const topbarMenuSlot = useWorkbenchTopbarSlot()
  const mergedUiExtensions = useMemo(() => {
    const out = [...(hostBridge?.uiExtensions ?? [])]
    const seen = new Set(out.map((e) => e.id))
    for (const ext of runtimePluginsState.dynamicUiExtensions) {
      if (seen.has(ext.id)) continue
      seen.add(ext.id)
      out.push(ext)
    }
    return out
  }, [hostBridge?.uiExtensions, runtimePluginsState.dynamicUiExtensions])
  const mapPanelExtensions = listUiExtensions({ uiExtensions: mergedUiExtensions }, 'map-panel')
  const activeExtensionPanel = extensionPanel
    ? (mapPanelExtensions.find((ext) => ext.id === extensionPanel.id) ?? null)
    : null
  const ActiveExtensionComponent = activeExtensionPanel?.component ?? null
  /** 最小化恢复胶囊展示名称：优先宿主记录的入口本地化标签，回退扩展自身 label / title。 */
  const extensionPanelLabel = extensionPanel?.label || activeExtensionPanel?.label || activeExtensionPanel?.title || ''
  /** 外部（停靠面板「在 SQL Console 编辑」等）请求 Studio 打开的文档与递增序号。 */
  const [openDocRequest, setOpenDocRequest] = useState<StudioOpenDocRequest | null>(null)
  const openDocSeqRef = useRef(0)
  /** 高亮来源登记（多来源按 source 记录/清除；底图切换重建后恢复最后显示的要素）。 */
  const highlightBySourceRef = useRef<Map<string, FeatureCollection>>(new Map())
  const highlightSourceRef = useRef<string>('sql-studio')
  /** WMS 点查拾取回调（激活时地图点击优先交给 SQL Console）。 / WMS point-query pick callback (takes precedence over other map click handling while active). */
  const wmsPickRef = useRef<((payload: WmsPickPayload) => void) | null>(null)
  /** 最近一次 SQL Console 高亮（WGS84，底图样式重建后重挂）。 / Latest SQL Console highlight (WGS84; re-applied after style rebuild). */
  const sqlHighlightRef = useRef<FeatureCollection | null>(null)
  /** 立即触发一次 /webgis/state 轮询的钩子（导出新图层后秒级回显）。 / Hook to trigger a /webgis/state poll immediately (so newly exported layers appear within a second). */
  const pollNowRef = useRef<(() => Promise<void>) | null>(null)
  /** 最近一次已应用的工程底图还原序号（防止重复切换）。 / Sequence number of the last applied project basemap restore (prevents repeated switching). */
  const lastProjectBasemapSeqRef = useRef(0)
  /** 清除 Pan 点选 / 属性表行点选专用亮蓝高亮（不动持久选中集）。 / Clear the bright-blue focus highlight used by pan picks / table row clicks (persistent selection untouched). */
  const clearFocusHighlight = useCallback((): void => {
    const m = mapRef.current
    if (m) {
      try { clearMapBrightSelection(m) } catch { /* 样式未就绪/已卸载：忽略 / style not ready / component unmounted: ignore */ }
    }
    deckRef.current?.clearFocusSelection()
  }, [])
  /** 关闭属性浮窗（新点击/空点击/视图捕获/卸载时复用；只依赖 ref，可在组件各处调用）。 / Close the attribute popup (reused on new click, empty click, view capture, and unmount; ref-only deps so it can be called anywhere).
   *  同时清除亮蓝点选高亮；若当前存在持久多要素选中集，立即恢复持久选中高亮（避免 pan 模式单点临时高亮残留）。 / Also clears the bright focus highlight; if a persistent selection exists, restores its highlight immediately. */
  const closePopup = (): void => {
    popupRef.current?.remove()
    popupRef.current = null
    clearFocusHighlight()
    if (mapSel.selectionRef.current.totalSelected > 0) {
      syncSelectionHighlightRef.current()
      return
    }
    // 关闭浮窗/空点击/右键时一并清掉临时点击高亮（maplibre 的 gis-sel 与 deck 侧各一份）。 / Closing the popup, empty clicks, and right-clicks also clear temporary click highlights (one on the MapLibre gis-sel layer and one on the deck side).
    const m = mapRef.current
    if (m) {
      try { clearMapSelection(m) } catch { /* 样式未就绪/已卸载：忽略 / style not ready / component unmounted: ignore */ }
    }
    deckRef.current?.clearSelection()
  }
  /** 出图结果上传 host（下载与「发给 Agent」共用；带 AI 请求的 seq 回传，供等待中的 webgis_export_map 收）。 / Upload export results to host (shared by download and "send to Agent"; reports back the seq of a pending AI request).
   *  成功回传后消费掉 seq：之后关闭弹窗不会再发一个本该无效的「取消」信号。失败静默（本地下载仍可用）。 / Consume the seq after a successful report so closing the dialog no longer emits a now-invalid cancel signal. Failures are silent (local download still works). */
  /** 本次上报是否在答复一个等待中的 AI 出图请求（发给 Agent 时用来选提示文案）。 / Whether this report answers a pending AI export request (used to pick the prompt copy when sending to Agent). */
  const exportWasWaitingRef = useRef(false)
  const postExportImage = async (dataUrl: string, width: number, height: number, title: string): Promise<void> => {
    const seq = lastExportSeq.current
    exportWasWaitingRef.current = seq > 0
    try {
      await apiFetch(sessionUrl(sessionRef.current, '/webgis/export-image'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          seq: seq > 0 ? seq : undefined,
          title: title || undefined,
          width,
          height,
          dataUrl,
        }),
      })
      if (seq > 0) lastExportSeq.current = 0
    } catch {
      // 网络失败忽略：用户已能本地下载 / Ignore network failures: the user can still download locally
    }
  }

  /**
   * 执行一次「底图要素导出」并回传 host：按当前视窗从矢量瓦片提取 → POST /webgis/basemap-extract。 / Run one basemap feature export and report to host: extract from vector tiles in the current viewport, then POST /webgis/basemap-extract.
   * 失败（栅格底图 / 视野内无该图层 / 筛选后为空）也要回传，让等待中的工具立刻拿到原因，而不是干等超时。 / Report failures too (raster basemap, layer absent in view, empty after filtering) so the waiting tool gets the reason immediately instead of timing out.
   */
  const runBasemapExtract = async (
    map: maplibregl.Map,
    req: { seq: number; params: BasemapExportParams },
  ): Promise<void> => {
    let payload: Record<string, unknown>
    try {
      const res = extractBasemapFeatures(map, req.params)
      payload = res.ok
        ? {
            seq: req.seq, ok: true, groups: res.outputs, source: res.source,
            rawCount: res.rawCount, dedupedCount: res.dedupedCount,
            usedLayers: res.usedLayers, missingLayers: res.missingLayers,
            names: res.names, classes: res.classes, note: res.note,
          }
        : { seq: req.seq, ok: false, message: res.message }
    } catch (err) {
      payload = { seq: req.seq, ok: false, message: uiText(`底图要素提取失败：${err instanceof Error ? err.message : String(err)}`, `Basemap feature extraction failed: ${err instanceof Error ? err.message : String(err)}`) }
    }
    // 回传失败原先只 console.warn：host 侧同样只剩「超时」。改为把原因也送回去 / Previously report failures only console.warn'd, leaving host with just a timeout; now the reason is sent back too
    // （小请求带 seq，见 post-json.ts），等待中的 webgis_export_basemap 立刻拿到真因。 / (the small request carries seq, see post-json.ts), so a waiting webgis_export_basemap gets the real cause immediately.
    await postJsonReportingFailure('/webgis/basemap-extract', sessionRef.current, payload, { seq: req.seq })
  }

  const lastNavigateId = useRef(0)
  /** 最近一次已处理的底图要素导出请求 seq（避免同一次请求被重复执行）。 / Seq of the last processed basemap feature export request (prevents duplicate execution). */
  const lastBasemapSeq = useRef(0)
  /** 已处理过的「引用原会话」预填序号（避免 1s 轮询重复填草稿）。 / Processed seq for the "reference original session" prefill (prevents the 1s poll from refilling twice). */
  const lastReferenceSeq = useRef(0)
  /** 最近一轮 /webgis/state 的指纹：轮询时状态没变就整轮跳过（空转零开销）。 / Fingerprint of the latest /webgis/state round: skip the whole round when polling sees no change (zero idle cost). */
  const pollFpRef = useRef('')
  const lastCaptureSeq = useRef(0)
  const datasetSeen = useRef('')
  /** 结果图层变更检测：每层记录 rev + visible + mode（+modeParams + 内容形态签名），相同则不重拉。 / Result-layer change detection: per layer track rev + visible + mode (+modeParams + content-shape signature); skip refetch when unchanged. */
  const gisSeen = useRef<Record<string, {
    rev: number; visible: boolean; mode: DisplayMode; color?: string; params?: string; style?: string; shape?: string
  }>>({})
  /** 客户端已拉取的图层全量数据缓存（deck 出图/raw geojson/热力等需要属性的路径用）。 / Client cache of full layer data (used by deck charts, raw geojson, heatmaps, and other attribute-dependent paths). */
  const dataCache = useRef<Record<string, FeatureCollection>>({})
  /** 客户端已拉取的「渲染轻量」缓存（/webgis/layer-render：几何+__i，无属性；maplibre 直接渲染用， / Client cache of "render-light" data (/webgis/layer-render: geometry + __i, no attributes; used for direct MapLibre rendering,
   *  避免属性极重的大图层整层拖到浏览器）。点击属性按 __i 走 /webgis/layer-row 按行取。 / avoiding pulling attribute-heavy large layers into the browser). Click attributes are fetched per row via /webgis/layer-row using __i. */
  const renderCache = useRef<Record<string, FeatureCollection>>({})
  /** 当前激活的聚合层 id（点击放大用；syncLayers 维护）。 / Currently active cluster layer id (for click-to-zoom; maintained by syncLayers). */
  const clusterLayerIds = useRef<Set<string>>(new Set())
  /** 图层面板数据（轮询 /webgis/state 回填）与全局唯一右侧符号系统抽屉状态。 / Layer panel data (filled by /webgis/state polling) and the single global right-side symbology drawer state. */
  const [layers, setLayers] = useState<LayerSummary[]>([])
  /** 最新图层摘要 ref：保证防抖回调/异步回调里的乐观更新不会用旧闭包覆盖其它变更。 / Latest layer-summary ref so optimistic updates from debounced/async callbacks never clobber newer changes with a stale closure. */
  const layersRef = useRef<LayerSummary[]>([])
  layersRef.current = layers
  const [layerGroups, setLayerGroups] = useState<LayerGroup[]>([])
  const [mapName, setMapName] = useState<string | null>(null)
  const [projectBound, setProjectBound] = useState(false)
  const [projectFormat, setProjectFormat] = useState<'dmap' | 'dmapkg' | 'rgis' | 'rgispkg' | null>(null)
  const [projectPath, setProjectPath] = useState<string | null>(null)
  const [autoSave, setAutoSave] = useState<WorkspaceAutoSaveState | null>(null)
  const [layerClipboard, setLayerClipboard] = useState<{ hasItem: boolean; name?: string; mode?: DisplayMode }>({ hasItem: false })
  /** 卷帘对比状态：非空即进入对比；弹窗控制左右图层选择。 / Swipe compare state: non-null means active; modal edits the selection. */
  const [compareState, setCompareState] = useState<CompareState | null>(null)
  const [compareModalOpen, setCompareModalOpen] = useState(false)
  const compareViewRef = useRef<CompareViewHandle | null>(null)
  const compareActiveRef = useRef(false)
  compareActiveRef.current = compareState !== null
  const [rightDrawer, setRightDrawer] = useState<{ kind: 'style'; layerId: string; minimized?: boolean } | null>(null)
  /** 左侧图层面板当前是否展开（由 LayerPanel 上报，用于画布图例左上角避让）。 / Whether the left layer panel is open (reported by LayerPanel for legend top-left avoidance). */
  const [layerPanelOpen, setLayerPanelOpen] = useState(false)
  /** 画布图例位置/折叠偏好与统一图例模型（画布浮层、导出弹窗与快速导出共用）。 / Legend overlay prefs and unified legend model shared by the overlay, dialog, and quick export. */
  const legendPrefs = useLegendOverlayPrefs()
  const legendModel = useMemo(() => buildLegendModel(layers, { t }), [layers, t])
  const legendRows = useMemo(() => legendDisplayRows(legendModel), [legendModel])
  /** 快速导出防重入与最新上下文（快捷键监听闭包经 ref 读取，避免陈旧）。 / Quick-export re-entrancy guard and latest context for the keydown listener. */
  const quickBusyRef = useRef(false)
  const quickCtxRef = useRef<() => {
    rows: typeof legendRows
    corner: typeof legendPrefs.corner
    collapsed: boolean
    layers: LayerSummary[]
    t: WebgisT
  }>(() => ({ rows: legendRows, corner: legendPrefs.corner, collapsed: legendPrefs.collapsed, layers, t: tRef.current }))
  quickCtxRef.current = () => ({ rows: legendRows, corner: legendPrefs.corner, collapsed: legendPrefs.collapsed, layers, t: tRef.current })
  /** 地图内消息与诊断抽屉（与样式抽屉 / 大数据抽屉互斥）。 / In-map messages & diagnostics drawer (mutually exclusive with style / big-data drawers). */
  const [messagesOpen, setMessagesOpen] = useState(false)
  const [messagesEntrySlot, setMessagesEntrySlot] = useState<HTMLSpanElement | null>(null)
  const activeDrawerLayer = rightDrawer
    ? (layers.find((l) => l.id === rightDrawer.layerId) ?? null)
    : null
  const hasIframePanel = iframeSnap.panes.length > 0 || iframeSnap.panelOpen
  const hasIframeDock = hasIframePanel && !iframeSnap.collapsed
  const styleDrawerExpanded = rightDrawer?.kind === 'style' && !rightDrawer.minimized && activeDrawerLayer !== null && !hasIframeDock
  // 当前绑定图层被删除或清空时自动关闭抽屉 / Auto-close the drawer when the bound layer is deleted or cleared
  useEffect(() => {
    if (rightDrawer && !layers.some((l) => l.id === rightDrawer.layerId)) {
      setRightDrawer(null)
    }
  }, [rightDrawer, layers])
  // 看板 / 网页面板展开时自动最小化符号系统（反向互斥：打开符号系统时在 onShowStyle / 恢复胶囊里收起看板） / Auto-minimize symbology when the dashboard/web dock expands (reverse direction collapses the dock when opening symbology)
  useEffect(() => {
    if (!hasIframeDock) return
    const snap = iframePanesStore.getSnapshot()
    if (snap.collapsed || (snap.panes.length === 0 && !snap.panelOpen)) return
    setRightDrawer((prev) => (prev && !prev.minimized ? { ...prev, minimized: true } : prev))
  }, [hasIframeDock, rightDrawer])
  // 让拖拽/对话文件入口共享当前会话与工作区 cwd，发往 /webgis/load-local 时不再丢工作区绑定
  useEffect(() => {
    syncActiveSessionForFileEntry(sessionId, sessionCwd)
  }, [sessionId, sessionCwd])

  /** 地图样式面板 60fps 乐观渲染：直接改 MapLibre/Deck 画布并同步本地图层摘要。 / 60fps optimistic rendering for the map style panel: directly mutate the MapLibre/Deck canvas and sync local layer summaries. */
  const handleOptimisticStyle = (layerId: string, nextStyle: LayerVisualStyle, clearThematic: boolean): void => {
    const target = layers.find((l) => l.id === layerId)
    if (!target) return
    const nextLayer: LayerSummary = {
      ...target,
      visualStyle: nextStyle,
      color: nextStyle.strokeColor,
      fillColor: nextStyle.fillColor,
      pointStrokeWidth: nextStyle.strokeWidth,
      ...(clearThematic ? { thematic: undefined } : {}),
    }
    const labelField = nextStyle.labelField ?? pickDefaultLabelField(target.labelFields)
    applyVisualStyleToMap(mapRef.current, layerId, nextStyle, {
      visible: target.visible,
      thematic: nextLayer.thematic,
      labelField,
      opacity: target.opacity,
    })
    if (target.renderer === 'deck' && deckRef.current?.hasRaw(layerId)) {
      deckRef.current.rebuildRaw(nextLayer)
    }
    setLayers((prev) => prev.map((l) => (l.id === layerId ? nextLayer : l)))
  }

  /** 分级色彩 60fps 乐观渲染：立即更新填充色表达式并触发 syncLayers 补投影字段（若尚未投影）。 / 60fps optimistic rendering for graduated colors: update the fill-color expression immediately and trigger syncLayers to project fields if needed. */
  const handleOptimisticThematic = (layerId: string, thematic: ThematicSpec | undefined): void => {
    const target = layers.find((l) => l.id === layerId)
    if (!target) return
    const nextLayer: LayerSummary = { ...target, thematic }
    applyThematicToMap(mapRef.current, layerId, thematic, target.visualStyle?.fillColor ?? target.fillColor ?? target.color)
    if (target.renderer === 'deck' && deckRef.current?.hasRaw(layerId)) {
      deckRef.current.rebuildRaw(nextLayer)
    }
    const next = layers.map((l) => (l.id === layerId ? nextLayer : l))
    setLayers(next)
    if (mapRef.current) void layerSyncRef.current?.syncLayers(mapRef.current, next)
  }

  /** 叠加图表符号乐观同步：立即更新本地摘要并驱动 layerSync 绘制 Canvas2D 图表层。 / Optimistic chart-symbol sync: update the local summary immediately and drive layerSync to draw the Canvas2D chart layer. */
  const handleOptimisticChart = (layerId: string, chartSymbol: ChartSymbolSpec | undefined): void => {
    const next = layers.map((l) => (l.id === layerId ? { ...l, chartSymbol } : l))
    setLayers(next)
    if (mapRef.current) void layerSyncRef.current?.syncLayers(mapRef.current, next)
  }

  /** 聚合显示乐观同步：立即更新本地图层摘要（开关/重合值）并驱动 layerSync 用缓存数据重建气泡（不重拉数据）。 / Optimistic cluster-display sync: update the local layer summary (toggle/tolerance) immediately and drive layerSync to rebuild bubbles from cache (no refetch). */
  const handleOptimisticCluster = (layerId: string, patch: { cluster?: boolean; clusterTolerance?: number }): void => {
    const next = layers.map((l) => (l.id === layerId
      ? {
          ...l,
          ...(patch.cluster !== undefined ? { cluster: patch.cluster } : {}),
          ...(patch.clusterTolerance !== undefined ? { clusterTolerance: patch.clusterTolerance } : {}),
        }
      : l))
    setLayers(next)
    if (mapRef.current) void layerSyncRef.current?.syncLayers(mapRef.current, next)
  }

  /** 展示方式（含 3D 参数）乐观切换：立即更新本地图层摘要并驱动 layerSync 用缓存数据重建渲染，不重拉数据。 / Optimistic display-mode (incl. 3D params) switch: update local summary and rebuild rendering from cache without refetching. */
  const handleOptimisticMode = (layerId: string, mode: DisplayMode, modeParams: Record<string, number>): void => {
    const current = layersRef.current
    const target = current.find((l) => l.id === layerId)
    if (!target) return
    const nextLayer: LayerSummary = { ...target, mode }
    if (Object.keys(modeParams).length > 0) nextLayer.modeParams = modeParams
    else delete nextLayer.modeParams
    const next = current.map((l) => (l.id === layerId ? nextLayer : l))
    layersRef.current = next
    lastLayersRef.current = next
    setLayers(next)
    const map = mapRef.current
    if (map) {
      void layerSyncRef.current?.syncLayers(map, next)
      // 与轮询逻辑一致：蜂窝热力图自动俯仰 60°，其它二维模式回落 0°（不打断进行中的飞行） / Match poll behavior: pitch to 60° for visible hex layers and back to 0° for other 2D modes without interrupting flights
      if (!map.isMoving()) {
        const anyHexVisible = next.some(
          (l) => l.visible && (l.mode ?? 'points') === 'hex' && l.geometryTypes.some((gt) => gt.includes('Point')),
        )
        const anyTile3DVisible = next.some((l) => l.visible && l.mode === 'tile3d')
        const pitch = map.getPitch()
        if (anyHexVisible && pitch !== 60) map.setPitch(60, { duration: 500 })
        else if (!anyHexVisible && !anyTile3DVisible && pitch !== 0) map.setPitch(0, { duration: 500 })
      }
    }
  }
  /** 打开/恢复符号系统前收起已展开的看板/网页面板（与符号系统右侧停靠互斥）。 / Collapse an expanded dashboard/web dock before opening or restoring symbology (mutually exclusive right docking). */
  const collapseIframeForStyle = (): void => {
    const snap = iframePanesStore.getSnapshot()
    if ((snap.panes.length > 0 || snap.panelOpen) && !snap.collapsed) {
      iframePanesStore.setCollapsed(true)
    }
  }
  const restoreStyleDrawer = (): void => {
    collapseIframeForStyle()
    setRightDrawer((prev) => (prev ? { ...prev, minimized: false } : prev))
  }

  /** 出图弹窗开关。 / Export dialog open state. */
  const [exportOpen, setExportOpen] = useState(false)
  /** 底部状态条：当前缩放级别 + 中心点（WGS-84），move/zoom 结束后刷新；null = 地图未就绪前不显示。 / Bottom status bar: current zoom + center (WGS-84), refreshed after move/zoom; null hides it until the map is ready. */
  const [viewInfo, setViewInfo] = useState<{ zoom: number; lng: number; lat: number } | null>(null)
  /** 双击状态条后的编辑草稿（三输入框）；null = 只读态。 / Edit draft after double-clicking the status bar (three inputs); null = read-only. */
  const [viewEditor, setViewEditor] = useState<{ zoom: string; lng: string; lat: string } | null>(null)
  /** 编辑校验失败的提示（非法数字）。 / Validation error message (invalid number). */
  const [viewEditError, setViewEditError] = useState(false)
  /** host 下发的默认底图瓦片（用于把默认项显示为「自定义底图」）。 / Default basemap tile pushed by host (shows the default entry as "custom basemap"). */
  const [hostBaseTileUrl, setHostBaseTileUrl] = useState('')

  // ---- 测量：点击加点沿折线测长；点回起点闭合 → 同时给周长+面积；自动吸附图层点。只读，不落地成图层。 ---- / Measure: click to add vertices and measure length along the polyline; clicking the start closes it and gives perimeter + area; auto-snaps to layer points. Read-only, never persisted as a layer.
  // 测量工具（状态 + 地图交互）内聚在 hook 里；本组件只做事件委托与 readout 渲染。 / Measure tool state and map interaction live in a hook; this component only delegates events and renders the readout.
  const measure = useMapMeasure(mapRef)
  /** AI 出图请求预填（webgis_export_map）。 / Prefill for an AI export request (webgis_export_map). */
  const [exportPrefill, setExportPrefill] = useState<ExportPrefill | null>(null)
  const lastExportSeq = useRef(0)
  /** export 懒 chunk 加载完成的出图弹窗组件（点「出图」/AI 请求时才拉导出相关代码）。 / Export dialog component loaded from the export lazy chunk (export code is fetched only when clicking "Export" or handling an AI request). */
  const [ExportDialogComp, setExportDialogComp] = useState<ComponentType<ExportDialogProps> | null>(null)
  /** 打开出图弹窗（手点「出图」与 AI webgis_export_map 同一入口）：先确保 export chunk 已加载，再开弹窗。 / Open the export dialog (same entry for manual "Export" and AI webgis_export_map): ensure the export chunk is loaded, then open. */
  const openExport = (prefill: ExportPrefill | null): void => {
    if (compareActiveRef.current) {
      void runQuick('layout', prefill?.title)
      return
    }
    setExportPrefill(prefill)
    setExportOpen(true)
    void ensure('export')
      .then((m) => {
        const C = m.ExportMapDialog as ComponentType<ExportDialogProps> | undefined
        if (C) setExportDialogComp(() => C)
      })
      .catch((err: unknown) => console.warn('[webgis] export chunk 加载失败', err))
  }
  /** 打开「导出要素」弹窗（与出图共用 export 懒 chunk）。 / Open the "Export features" dialog (shares the export lazy chunk with map export). */
  const openExportFeatures = (): void => {
    if (compareActiveRef.current) {
      showFileEntryToast('fail', tRef.current('compare.exportBlocked'), 4500)
      return
    }
    setExportFeaturesOpen(true)
    void ensure('export')
      .then((m) => {
        const C = m.ExportFeaturesDialog as ComponentType<ExportFeaturesDialogProps> | undefined
        if (C) setExportFeaturesDialogComp(() => C)
      })
      .catch((err: unknown) => console.warn('[webgis] export chunk 加载失败', err))
  }
  /**
   * 关闭出图弹窗。若有 AI 在等这次出图（`webgis_export_map` 的等待），回传一个「用户取消」信号 —— / Close the export dialog. If an AI is waiting on this export (`webgis_export_map`), report a "user cancelled" signal —
   * 否则 host 只能干等到 60s 超时才返回，用户看到的是"工具卡住了"。 / otherwise host blocks until the 60s timeout and the user sees a stuck tool.
   * 没有等待中的请求时不发（seq 已消费/为 0），host 侧也只认 seq 匹配的取消。 / Send nothing when no request is pending (seq consumed/zero); host also only accepts a cancel whose seq matches.
   */
  const closeExport = (): void => {
    setExportOpen(false)
    const seq = lastExportSeq.current
    if (seq <= 0) return
    lastExportSeq.current = 0
    void apiFetch(sessionUrl(sessionRef.current, '/webgis/export-image'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cancelSeq: seq }),
    }).catch(() => { /* 网络失败：host 侧仍会按超时收尾 / network failure: host will still finish on timeout */ })
  }
  /** 快速导出（下载/复制）：经 export 懒 chunk 调用，不触发 onExported、不上报 host。 / Quick export via the export lazy chunk; no onExported or host reporting. */
  const runQuick = async (mode: 'download' | 'copy' | 'layout', titleOverride?: string): Promise<void> => {
    if (quickBusyRef.current) return
    quickBusyRef.current = true
    try {
      const m = await ensure('export')
      const c = quickCtxRef.current()
      const notify = (kind: 'ok' | 'fail', msg: string, dur?: number): void => showFileEntryToast(kind, msg, dur ?? 3200)
      if (compareActiveRef.current) {
        const maps = compareViewRef.current?.getMaps()
        const info = compareViewRef.current?.getCaptureInfo()
        const fn = m.runCompareExportAction as ((input: unknown) => Promise<void>) | undefined
        if (!info || typeof fn !== 'function') throw new Error('compare export unavailable')
        await fn({ action: mode, leftMap: maps?.left ?? null, rightMap: maps?.right ?? null, ...info, layers: c.layers, corner: c.corner, collapsed: c.collapsed, title: titleOverride ?? mapName ?? undefined, t: c.t, notify })
        return
      }
      const fn = mode === 'copy' ? m.runCopyPng : m.runQuickExportPng
      if (typeof fn !== 'function') throw new Error('quick export unavailable')
      await (fn as (ctx: {
        map: MapLibreMap | null
        rows: typeof c.rows
        corner: typeof c.corner
        collapsed: boolean
        layers: LayerSummary[]
        t: WebgisT
        notify: (kind: 'ok' | 'fail', msg: string, durationMs?: number) => void
      }) => Promise<void>)({
        map: mapRef.current,
        rows: c.rows,
        corner: c.corner,
        collapsed: c.collapsed,
        layers: c.layers,
        t: c.t,
        notify,
      })
    } catch (err) {
      console.warn('[webgis] quick export failed', err)
      showFileEntryToast('fail', tRef.current('export.quickFailed'), 4500)
    } finally {
      quickBusyRef.current = false
    }
  }
  const runQuickRef = useRef(runQuick)
  runQuickRef.current = runQuick
  // 快速下载快捷键：⌘/Ctrl+Shift+E（输入框/可编辑元素内不触发，忽略重复与 Alt 组合）。 / Quick-download shortcut: Cmd/Ctrl+Shift+E, skipped in inputs and on key repeat.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.key.toLowerCase() !== 'e') return
      const el = document.activeElement as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return
      if (e.repeat || e.altKey) return
      e.preventDefault()
      void runQuickRef.current('download')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const initialLocale = t('meta.lang')
  /** 当前底图（左下角切换器）；中文默认高德，海外/英文默认 OpenFreeMap Liberty（WGS-84 零 Key）。 */
  const [baseMap, setBaseMap] = useState<BaseMapDef>(() => defaultBaseMapForLocale(initialLocale))
  /** 本次会话启动时锁定的基础底图方案（保存新方案并启用后，新打开的 DuckMap 同步生效）。 / Base map scheme locked at session start (saving and activating a new scheme applies to newly opened DuckMap views). */
  const [schemeInfo, setSchemeInfo] = useState<{ id: string; maps: BaseMapDef[] }>(() => ({
    id: 'default',
    maps: baseMapsForLocale(initialLocale),
  }))
  const schemeAppliedRef = useRef(false)
  const baseMapRef = useRef(baseMap)
  baseMapRef.current = baseMap
  /** 当前底图是否处于 GCJ-02 坐标系（高德系列为 true；天地图/OpenFreeMap/Esri 为 false）。 / Whether the current basemap uses GCJ-02 (true for Amap; false for Tianditu/OpenFreeMap/Esri). */
  const isGcj02Ref = useRef<boolean>(isGcj02Basemap(baseMap))
  /** 将 WGS-84 几何投影到当前底图显示坐标系（deck GeoJSON 原始层 / 属性表行高亮使用；Arrow 层几何保持原始 WGS-84）。 / Project WGS-84 geometry into the current basemap display CRS (deck GeoJSON raw layers / table-row highlights; Arrow layers stay raw WGS-84). */
  const projectWgsGeometryForHighlight = useCallback((geometry: unknown): unknown => {
    if (!geometry || !isGcj02Ref.current) return geometry
    const fc: FeatureCollection = {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', properties: {}, geometry: geometry as Feature['geometry'] }],
    }
    return transformGeoJsonCoords(fc, wgs84ToGcj02).features[0]?.geometry ?? geometry
  }, [])
  const layerSyncRef = useRef<LayerSync | null>(null)
  /** 最新 /webgis/state 的图层摘要与 baseTileUrl（样式重建 / 底图切换用）。 / Latest /webgis/state layer summaries and baseTileUrl (used for style rebuilds and basemap switches). */
  const lastLayersRef = useRef<LayerSummary[]>([])
  const applyMapHighlight = (
    fc: FeatureCollection | null,
    opts?: { fit?: boolean; source?: string },
  ): void => {
    const source = opts?.source ?? 'sql-studio'
    const m = mapRef.current
    if (!fc || fc.features.length === 0) {
      highlightBySourceRef.current.delete(source)
      if (highlightSourceRef.current !== source) return
      const entries = Array.from(highlightBySourceRef.current.entries())
      if (entries.length > 0) {
        const [nextSource, nextFc] = entries[entries.length - 1]!
        highlightSourceRef.current = nextSource
        sqlHighlightRef.current = nextFc
        if (!m) return
        const displayed = isGcj02Ref.current ? transformGeoJsonCoords(nextFc, wgs84ToGcj02) : nextFc
        try { setSqlStudioHighlight(m, displayed) } catch { /* 样式未就绪：忽略 */ }
        return
      }
      highlightSourceRef.current = 'sql-studio'
      sqlHighlightRef.current = null
      if (!m) return
      try { setSqlStudioHighlight(m, null) } catch { /* 样式未就绪：忽略 */ }
      return
    }
    highlightBySourceRef.current.set(source, fc)
    highlightSourceRef.current = source
    sqlHighlightRef.current = fc
    if (!m) return
    const displayed = isGcj02Ref.current ? transformGeoJsonCoords(fc, wgs84ToGcj02) : fc
    try { setSqlStudioHighlight(m, displayed) } catch { /* 样式未就绪：忽略 */ }
    if (opts?.fit) {
      try { fitToGeoJSON(m, displayed) } catch { /* 忽略 */ }
    }
  }
  /** 注入 SQL Console 的地图桥接：视口、高亮、WMS 点查拾取、状态刷新（GCJ-02 转换在此处理）。 / Bridge injected into SQL Console (viewport, highlight, WMS pick, state refresh; GCJ-02 transforms live here). */
  const [sqlStudioBridge] = useState<SqlStudioBridge>(() => ({
    getViewport: () => {
      const m = mapRef.current
      if (!m) {
        return {
          bboxWgs84: [-180, -85, 180, 85],
          bbox3857: [-WEBMERCATOR_HALF, -WEBMERCATOR_HALF, WEBMERCATOR_HALF, WEBMERCATOR_HALF],
          zoom: 2,
          sizePx: { width: 1024, height: 768 },
        }
      }
      return mapViewportSnapshot(m, isGcj02Ref.current)
    },
    highlight: (fc, opts) => {
      const source = opts?.source ?? 'sql-studio'
      applyMapHighlight(fc && fc.features.length > 0 ? fc : null, { ...(opts ?? {}), source })
    },
    startWmsPick: (onPick) => {
      wmsPickRef.current = onPick
      const m = mapRef.current
      if (m) {
        try { m.getCanvas().style.cursor = 'crosshair' } catch { /* 忽略 */ }
      }
    },
    cancelWmsPick: () => {
      wmsPickRef.current = null
      const m = mapRef.current
      if (m) {
        try { m.getCanvas().style.cursor = '' } catch { /* 忽略 */ }
      }
    },
    refreshState: () => {
      pollFpRef.current = ''
      void pollNowRef.current?.()
    },
    isGcj02: () => isGcj02Ref.current,
  }))
  const handleSetExtensionOverlayLayers = (sourceId: string, nextLayers: readonly unknown[] | null): void => {
    const key = sourceId.trim()
    if (!key) return
    const map = mapRef.current
    if (!map) return
    if (!nextLayers || nextLayers.length === 0) {
      deckRef.current?.setExtensionOverlayLayers(key, null)
      return
    }
    void ensureDeckForMap(map).then((deck) => {
      deck?.setExtensionOverlayLayers(key, nextLayers as readonly DeckLayer[])
    })
  }

  const openSqlStudio = (opts?: { sql?: string; focusSqlName?: string }, keepDocRequest = false): void => {
    if (!keepDocRequest) setOpenDocRequest(null)
    setSqlStudioInitialQuery(opts?.sql)
    setSqlStudioFocus(opts?.focusSqlName)
    setSqlStudioMode((prev) => {
      if (prev === 'closed') return 'half'
      if (prev === 'minimized') return sqlStudioLastModeRef.current
      return prev
    })
    if (!SqlStudioComp) {
      void ensure('sqlstudio')
        .then((m) => {
          const C = m.SqlStudio as ComponentType<SqlStudioProps> | undefined
          if (C) setSqlStudioComp(() => C)
        })
        .catch((err: unknown) => {
          console.warn('[webgis] sqlstudio chunk 加载失败', err)
          setSqlStudioMode('closed')
          showFileEntryToast('fail', `${tRef.current('studio.loadFailed')}: ${err instanceof Error ? err.message : String(err)}`, 5000)
        })
    }
  }
  const openSqlStudioRef = useRef<((opts?: { sql?: string; focusSqlName?: string }, keepDocRequest?: boolean) => void) | null>(null)
  openSqlStudioRef.current = openSqlStudio
  const minimizeSqlStudio = (): void => {
    setSqlStudioMode((prev) => {
      if (prev === 'half' || prev === 'full') sqlStudioLastModeRef.current = prev
      return prev === 'closed' ? 'closed' : 'minimized'
    })
  }
  const restoreSqlStudio = (): void => {
    setSqlStudioMode(sqlStudioLastModeRef.current)
  }
  const closeSqlStudio = (): void => {
    setSqlStudioMode('closed')
    setOpenDocRequest(null)
    wmsPickRef.current = null
    sqlHighlightRef.current = null
    highlightBySourceRef.current.clear()
    highlightSourceRef.current = 'sql-studio'
    const m = mapRef.current
    if (m) {
      try { m.getCanvas().style.cursor = '' } catch { /* 忽略 */ }
      try { clearSqlStudioHighlight(m) } catch { /* 忽略 */ }
    }
  }
  // 注册跨 chunk 运行时桥（dash 停靠看板 / Studio 工作区文件操作共用）
  useEffect(() => {
    const rt = getStudioRuntime()
    const prevMap = rt.mapBridge
    const prevPane = rt.paneBridge
    const mapBridge: StudioMapBridge = {
      highlight: (geojson, opts) => {
        const fc = toFeatureCollection(geojson)
        applyMapHighlight(fc, opts ?? { source: 'sql-studio' })
      },
      fit: (geojson) => {
        const fc = toFeatureCollection(geojson)
        const m = mapRef.current
        if (!fc || !m) return
        const displayed = isGcj02Ref.current ? transformGeoJsonCoords(fc, wgs84ToGcj02) : fc
        try { fitToGeoJSON(m, displayed) } catch { /* 忽略 */ }
      },
      openStudioDoc: (req) => {
        openDocSeqRef.current += 1
        const seq = Math.max(openDocSeqRef.current, req.seq > 0 ? req.seq : 0)
        openDocSeqRef.current = seq
        setOpenDocRequest({ ...req, seq })
        openSqlStudioRef.current?.(undefined, true)
      },
      getViewport: (): StudioViewport | undefined => {
        const m = mapRef.current
        if (!m) return undefined
        const snap = mapViewportSnapshot(m, isGcj02Ref.current)
        return { bbox: snap.bboxWgs84, zoom: snap.zoom, sizePx: snap.sizePx }
      },
    }
    const paneBridge: StudioPaneBridge = {
      openDashboardPane: (filePath, opts) => {
        void (async () => {
          try {
            const res = await apiFetch(sessionUrl(sessionRef.current, '/webgis/html-pane/open'), {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                path: filePath,
                ...(opts?.title ? { title: opts.title } : {}),
                ...(sessionCwd ? { clientCwd: sessionCwd } : {}),
                workspaceOnly: true,
              }),
            })
            const body = (await res.json().catch(() => ({}))) as {
              ok?: boolean
              message?: string
              pane?: ServerHtmlPaneEntry
              panes?: ServerHtmlPaneEntry[]
              focusId?: string | null
              seq?: number
            }
            if (!res.ok || body.ok === false) {
              throw new Error(typeof body.message === 'string' ? body.message : `HTTP ${res.status}`)
            }
            const panes = Array.isArray(body.panes) ? body.panes : undefined
            if (body.pane) {
              iframePanesStore.addOrFocusServerPane(body.pane, {
                ...(panes ? { panes } : {}),
                ...(typeof body.seq === 'number' ? { seq: body.seq } : {}),
                focus: true,
              })
            } else if (panes) {
              iframePanesStore.syncFromServer(panes, typeof body.seq === 'number' ? body.seq : Date.now(), body.focusId ?? null)
            }
            iframePanesStore.openPanel()
          } catch (err) {
            showFileEntryToast(
              'fail',
              tRef.current('studio.panePushFailed').replace('{msg}', err instanceof Error ? err.message : String(err)),
              4500,
            )
          }
        })()
      },
      refreshPaneByPath: (filePath) => {
        getStudioRuntime().bus.emit('doc:externalChanged', { filePath })
      },
    }
    rt.mapBridge = mapBridge
    rt.paneBridge = paneBridge
    return () => {
      if (rt.mapBridge === mapBridge) rt.mapBridge = prevMap
      if (rt.paneBridge === paneBridge) rt.paneBridge = prevPane
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, sessionCwd])

  const stBaseTileUrlRef = useRef('')
  /** 天地图密钥（/webgis/state 下发）：底图切换填 {tk}、切换器决定天地图条目可用性。 / Tianditu key (pushed by /webgis/state): fills {tk} for basemap switching and determines Tianditu entry availability. */
  const stTiandituKeyRef = useRef('')
  /** CartoDB API Key（/webgis/state 下发）：底图切换填 {cartoKey}、切换器决定 CartoDB 条目可用性。 / CartoDB API key (pushed by /webgis/state): fills {cartoKey} and gates CartoDB entries. */
  const stCartoKeyRef = useRef('')
  const stRenderThresholdRef = useRef<number | null>(null)
  const [tiandituKey, setTiandituKey] = useState('')
  const [cartoKey, setCartoKey] = useState('')
  /** 设置页启用的天地图服务；与密钥一起从 state 同步。 / Tianditu services enabled on the settings page, synced from state together with the key. */
  const [tiandituServices, setTiandituServices] = useState<{ vector: boolean; imagery: boolean }>({ vector: true, imagery: true })
  /** 最新叠加服务清单（/webgis/services 轮询回填）。 / Latest overlay service list (filled by /webgis/services polling). */
  const overlaysRef = useRef<OverlayService[]>([])
  /** 绘图工具条激活时置 true：MapView 点击逻辑（属性弹窗/图钉/pick）让位给 terradraw。 / True while the drawing toolbar is active: MapView click handling (attribute popup/pin/pick) yields to terradraw. */
  const drawingActiveRef = useRef(false)
  /** 样式重建去重（style.load 可能重复触发）。 / Style-rebuild dedupe (style.load can fire more than once). */
  const styleRebuildPending = useRef(false)
  /** deck.gl 运行时控制器（出图 overlay / raw 分级拉取 / 点选回查 / trips 动画；实现见 ./deck/controller.ts）。 / deck.gl runtime controller (chart overlay / raw tiered fetch / pick lookup / trips animation; implementation in ./deck/controller.ts).
   *  不再建图时 eager 构造：首个「需 deck 渲染」的图层出现时经 {@link ensureDeckForMap} 懒建。 / No longer constructed eagerly with the map: lazily created by {@link ensureDeckForMap} when the first deck-rendered layer appears. */
  const deckRef = useRef<DeckController | null>(null)
  /** deck 懒 chunk 加载进行中 Promise（并发去重；失败清空便于后续重试）。 / In-flight promise for the deck lazy chunk (dedupes concurrent loads; cleared on failure to allow retry). */
  const deckPromiseRef = useRef<Promise<DeckController> | null>(null)
  /** 拉 deck.js chunk → 懒建 controller（host 绑定 session / dataCache / arrow 回退写缓存）。 / Fetch the deck.js chunk -> lazily create the controller (host-bound session / dataCache / arrow fallback cache writes). */
  const getDeck = (): Promise<DeckController> => {
    if (deckRef.current) return Promise.resolve(deckRef.current)
    if (deckPromiseRef.current) return deckPromiseRef.current
    const p = ensure('deck').then((m) => {
      const factory = m.createDeckController as ((host: DeckControllerHost) => DeckController) | undefined
      if (typeof factory !== 'function') throw new Error('deck chunk 未导出 createDeckController')
      deckRef.current = factory({
        getSessionId: () => sessionRef.current,
        getCachedData: (id) => dataCache.current[id] ?? renderCache.current[id],
        onArrowFallbackGeojson: (id, fc) => { dataCache.current[id] = fc },
        onOverlayUnavailable: (reason) => { showFileEntryToast('fail', reason, 6500) },
      })
      if (stRenderThresholdRef.current != null) {
        deckRef.current.setSampleThreshold(stRenderThresholdRef.current)
      }
      tripsUnsubRef.current?.()
      tripsUnsubRef.current = deckRef.current.onTripsSnapshot((snap) => {
        setTripsSnap(snap)
      })
      return deckRef.current
    })
    deckPromiseRef.current = p
    // 失败清空占位：允许下次重试（成功后 deckRef.current 已置位，走顶部短路）。 / Clear the placeholder on failure so a retry can happen (on success deckRef.current is set and the early return applies).
    p.catch(() => { if (deckPromiseRef.current === p) deckPromiseRef.current = null })
    return p
  }
  /** 首个需 deck 渲染的图层出现时调用：懒建 controller + 挂 map + 建 overlay。失败返回 null。 / Called when the first deck-rendered layer appears: lazily create the controller, attach the map, and build the overlay. Returns null on failure. */
  const ensureDeckForMap = async (map: MapLibreMap): Promise<DeckController | null> => {
    if (deckRef.current) return deckRef.current
    try {
      const deck = await getDeck()
      deck.setMap(map)
      // interleaved overlay 需 WebGL painter 与样式就绪：MapLibre 的 map.loaded() 在底图瓦片加载中会返回 false， / Interleaved overlay needs the WebGL painter and a ready style: MapLibre's map.loaded() returns false while basemap tiles are loading,
      // 若此前 'load' 事件已触发，仅挂 once('load') 会永久失联——改用 isStyleLoaded() || loaded() + idle 兜底。 / and if 'load' already fired earlier, once('load') alone would never resolve — fall back to isStyleLoaded() || loaded() + idle.
      deck.ensureOverlay()
      if (!map.isStyleLoaded() && !map.loaded()) {
        map.once('idle', () => { deckRef.current?.ensureOverlay(); deckRef.current?.syncLayers() })
      }
      return deck
    } catch (err) {
      console.warn('[MapView] deck chunk 加载失败，本轮跳过该图层（下轮图层状态变更时重试）', err)
      return null
    }
  }

  /** 按需加载 tile3d 懒 chunk（仅当会话出现 3D Tiles 图层时触发，不拖慢首屏）。 / Lazily load the tile3d chunk (only when a 3D Tiles layer appears, so first paint is not delayed). */
  const ensureTile3DForMap = async (map: MapLibreMap): Promise<Tile3DController | null> => {
    if (tile3dRef.current) {
      tile3dRef.current.attach(map)
      return tile3dRef.current
    }
    if (!tile3dPromiseRef.current) {
      const p = ensure('tile3d').then((m) => {
        const factory = m.createTile3DController as (() => Tile3DController) | undefined
        if (typeof factory !== 'function') throw new Error('tile3d chunk 未导出 createTile3DController')
        const ctrl = factory()
        ctrl.setKeys(tile3dKeysRef.current)
        ctrl.setOnTilesetLoad((info) => {
          const curMap = mapRef.current
          if (!curMap) return
          curMap.flyTo({
            center: [info.lng, info.lat],
            zoom: info.zoom,
            pitch: 52,
            bearing: -15,
            duration: 1200,
          })
        })
        ctrl.setOnTileError((_id, name, message) => {
          showFileEntryToast('fail', `${tRef.current('tile3d.loadFailed', { name })}: ${message}`, 6000)
        })
        tile3dRef.current = ctrl
        return ctrl
      })
      tile3dPromiseRef.current = p
      p.catch(() => { if (tile3dPromiseRef.current === p) tile3dPromiseRef.current = null })
    }
    try {
      const ctrl = await tile3dPromiseRef.current
      ctrl.attach(map)
      return ctrl
    } catch (err) {
      console.warn('[MapView] tile3d chunk 加载失败', err)
      return null
    }
  }

  const handleZoomToTile3D = (layerId: string): void => {
    const map = mapRef.current
    const target = tile3dRef.current?.getViewTarget(layerId)
    if (!map || !target) return
    map.flyTo({
      center: [target.lng, target.lat],
      zoom: target.zoom,
      pitch: 52,
      bearing: -15,
      duration: 900,
    })
  }

  /** 右键「缩放至图层」：矢量层按全量 BBox 飞入（高德底图自动转 GCJ-02）；3D Tiles 走三维俯仰飞入。 / Right-click "Zoom to layer": vector layers fly to their full BBox (Amap basemap auto-converts to GCJ-02); 3D Tiles use a pitched 3D flight. */
  const handleZoomToLayer = (layer: LayerSummary): void => {
    if (layer.mode === 'tile3d') {
      handleZoomToTile3D(layer.id)
      return
    }
    const map = mapRef.current
    if (!map || !layer.bbox || layer.bbox.length < 4) return
    const [w, s, e, n] = layer.bbox
    if (![w, s, e, n].every(Number.isFinite)) return
    const [x1, y1] = isGcj02Ref.current ? wgs84ToGcj02(w, s) : [w, s]
    const [x2, y2] = isGcj02Ref.current ? wgs84ToGcj02(e, n) : [e, n]
    if (Math.abs(x2 - x1) < 1e-6 && Math.abs(y2 - y1) < 1e-6) {
      map.flyTo({ center: [x1, y1], zoom: Math.max(map.getZoom(), 14), duration: 700 })
    } else {
      map.fitBounds([[x1, y1], [x2, y2]], { padding: 64, maxZoom: 17, duration: 700 })
    }
  }

  // 创建地图 / Create the map
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    maplibregl.setWorkerUrl('/webgis/maplibre-gl-csp-worker.js')
    const initBm = baseMapRef.current
    const initVp = defaultInitialViewportForLocale(tRef.current('meta.lang'))
    const initCenter: [number, number] = initVp.crs === 'GCJ02'
      ? wgs84ToGcj02(initVp.center[0], initVp.center[1])
      : initVp.center
    const map = new maplibregl.Map({
      container,
      style: initBm.kind === 'style' ? resolveRuntimeStyleUrl(initBm.url) : baseStyle([AMAP_VEC_TILES]),
      center: initCenter,
      zoom: initVp.zoom,
      attributionControl: false,
      // 启用本机 CJK 字体渲染中文地名标注，避免远程拉取中文字形 PBF 导致缺失/卡顿。 / Enable local CJK font rendering for Chinese place labels, avoiding missing/garbled glyphs from remote Chinese PBF fetches.
      localIdeographFontFamily: "'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif",
      // 必须保留绘制缓冲区：否则浏览器合成后清空 WebGL buffer， / The drawing buffer must be preserved: otherwise the browser clears the WebGL buffer after compositing and
      // getCanvas().toDataURL() 截图是空白（点击截图就只剩合成上去的图钉）。 / getCanvas().toDataURL() screenshots come out blank (only the composited map pin remains).
      canvasContextAttributes: { preserveDrawingBuffer: true },
    })
    mapRef.current = map
    setMapInst(map)
    ;(window as unknown as Record<string, unknown>).__webgisMap = map
    ;(window as unknown as Record<string, unknown>).__webgisBasemapCrs = isGcj02Ref.current ? 'GCJ02' : 'WGS84'
    map.addControl(new maplibregl.NavigationControl(), 'top-left')
    // 底部状态条：当前缩放 + 中心点（统一还原为标准 WGS-84 经纬度展示）。 / Bottom status bar: current zoom + center (normalized to standard WGS-84 lng/lat for display).
    const syncViewInfo = (): void => {
      const c = map.getCenter()
      const [lng, lat] = isGcj02Ref.current ? gcj02ToWgs84(c.lng, c.lat) : [c.lng, c.lat]
      setViewInfo({ zoom: map.getZoom(), lng, lat })
    }
    map.on('load', () => {
      map.resize()
      syncViewInfo()
      // 测距常驻源/层（初始光栅样式就绪时建好；此后切底图整重建由 rebuildAfterStyleLoad 补齐）。 / Persistent measure source/layer (created once the initial raster style is ready; full rebuilds after basemap switches are restored by rebuildAfterStyleLoad).
      ensureMeasureLayers(map)
      // 预取 export 懒 chunk（降低首次快速导出/复制丢失 Safari 用户手势的概率）。 / Prefetch the export lazy chunk so the first quick export keeps Safari user activation.
      const prefetchExport = (): void => { void ensure('export').catch(() => {}) }
      if (typeof requestIdleCallback === 'function') requestIdleCallback(prefetchExport, { timeout: 2000 })
      else window.setTimeout(prefetchExport, 0)
    })
    map.on('moveend', syncViewInfo)
    map.on('zoomend', syncViewInfo)

    // 属性浮窗：复用组件级 closePopup（同一时刻最多一个，新点击先关旧的）。 / Attribute popup: reuse the component-level closePopup (at most one; a new click closes the previous one first).
    const showFeaturePopup = (feature: FeaturePayload, lngLat: { lng: number; lat: number }): void => {
      closePopup()
      const popup = new maplibregl.Popup({
        closeButton: true,
        closeOnClick: false,
        maxWidth: '340px',
        offset: 12,
      })
      popupRef.current = popup
      // 展开「全部属性」后内容变高，setLngLat(同值) 触发 _update 重排。 / After expanding "all attributes" the content grows taller; setLngLat(same value) triggers _update to reposition.
      const reposition = (): void => { popup.setLngLat(popup.getLngLat()) }
      popup.setLngLat([lngLat.lng, lngLat.lat])
        .setDOMContent(buildPopupContent(feature, tRef.current, reposition))
        .addTo(map)
    }

    // zoom 分级密度：缩放结束 → 大图层 arrow 原始点跨档位时拉新分档（低缩放稀疏、放大逐渐加密、高缩放全量）。 / Zoom-tier density: after zoom ends, fetch a new tier for large Arrow layers when crossing tiers (sparse when zoomed out, denser when zoomed in, full at high zoom).
    map.on('zoomend', () => { deckRef.current?.syncRawTiers(lastLayersRef.current) })
    // 可见范围：deck 特效 / raw 大图层没有原生 minzoom / maxzoom，缩放过程中按当前级别开关带可见范围的层（无此类图层时空操作）。 / Zoom range: deck effects / raw large layers have no native minzoom / maxzoom, so toggle range-limited layers by current zoom level during zooming (no-op when no such layers).
    map.on('zoom', () => { deckRef.current?.applyZoomRange() })
    // 视口裁剪：平移/缩放结束（moveend 都触发）→ ~350ms 尾随防抖后按新视野刷新 arrow 大层（只拉视野内）。 / Viewport culling: after pan/zoom ends (both fire moveend), refresh Arrow large layers for the new viewport after ~350ms trailing debounce (fetch only what is visible).
    // zoomend 已驱动的 syncRawTiers 保留；两者都汇聚到 lastViewKey（档位|bbox）去重，同键不再重复拉。 / Keep the syncRawTiers driven by zoomend; both funnel into lastViewKey (tier|bbox) dedupe so the same key is not re-fetched.
    const viewRefreshTimer = { id: 0 }
    const reportViewport = (): void => {
      try {
        const c = map.getCenter()
        const b = map.getBounds()
        const [cLng, cLat] = isGcj02Ref.current ? gcj02ToWgs84(c.lng, c.lat) : [c.lng, c.lat]
        const [w, s] = isGcj02Ref.current ? gcj02ToWgs84(b.getWest(), b.getSouth()) : [b.getWest(), b.getSouth()]
        const [e, n] = isGcj02Ref.current ? gcj02ToWgs84(b.getEast(), b.getNorth()) : [b.getEast(), b.getNorth()]
        const rect = map.getContainer().getBoundingClientRect()
        void apiFetch(sessionUrl(sessionRef.current, '/webgis/viewport'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            center: [cLng, cLat],
            zoom: map.getZoom(),
            bbox: [w, s, e, n],
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            selectionCount: selectionTotalRef.current,
            surfaceMode: hostBridgeRef.current?.surface?.mode ?? 'desktop',
          }),
        }).catch(() => { /* ignore transient network failures */ })
      } catch {
        // 地图销毁期间忽略
      }
    }
    reportViewportRef.current = reportViewport
    const scheduleViewportRefresh = (): void => {
      if (viewRefreshTimer.id) window.clearTimeout(viewRefreshTimer.id)
      viewRefreshTimer.id = window.setTimeout(() => {
        viewRefreshTimer.id = 0
        deckRef.current?.viewportRefresh(lastLayersRef.current)
        reportViewport()
      }, 350)
    }
    map.on('moveend', scheduleViewportRefresh)
    map.once('load', () => { reportViewport() })

    // WebGL 上下文丢失监听（内嵌 WebView / 低配 GPU 容错恢复与一键弹出桌面浏览器）。
    const canvas = map.getCanvas()
    const onWebglLost = (ev: Event): void => {
      ev.preventDefault()
      setWebglLost(true)
    }
    const onWebglRestored = (): void => {
      setWebglLost(false)
    }
    canvas.addEventListener('webglcontextlost', onWebglLost)
    canvas.addEventListener('webglcontextrestored', onWebglRestored)

    // 外部底图连续失败检测（离线或宿主 CSP 拦截时静默提示一次，不阻断本地矢量图层）。
    let basemapErrCount = 0
    let basemapErrWindowStart = 0
    let basemapFallbackNotified = false
    map.on('error', (ev) => {
      if (basemapFallbackNotified) return
      const srcId = (ev as { sourceId?: string }).sourceId
      if (srcId && (srcId.startsWith('gis-') || srcId === 'data')) return
      const now = Date.now()
      if (now - basemapErrWindowStart > 10_000) {
        basemapErrWindowStart = now
        basemapErrCount = 0
      }
      basemapErrCount += 1
      if (basemapErrCount >= 6) {
        basemapFallbackNotified = true
        showFileEntryToast('fail', tRef.current('workbench.basemapFallback'), 6500)
      }
    })

    // 点击联动（GIS 交互重构：点击 = 属性查询，LLM 出环，全部路径都上报 pick 供 webgis_get_pick 消费）： / Click pipeline (GIS interaction refactor: click = attribute query, LLM draws the circle, every path reports a pick for webgis_get_pick):
    //   聚合圈 → 放大一级（导航手势，不弹属性） / cluster circle -> zoom in one level (navigation gesture, no attribute popup)
    //   命中要素 → 弹属性浮窗（maplibre Popup，显示最上层要素）+ 记录 pick（供 AI 引用被点要素），不落图钉 / feature hit -> show attribute popup (MapLibre Popup, topmost feature) + record pick (for AI to reference the clicked feature), no map pin
    //   空点击   → 落图钉标记关注点 + 记录 pick（供 AI 引用坐标） / empty click -> drop a pin marking the point of interest + record pick (for AI to reference the coordinate)
    // 截图红点 = 关注位置（点击处或图框中心），始终合成在截图里（与 DOM 图钉无关）。 / Screenshot red dot = focus location (click point or map-frame center), always composited into the screenshot (independent of DOM pins).
    map.on('click', (e) => {
      // SQL Console WMS 点查激活：本次点击只作为拾取点，不弹属性/不落图钉。 / SQL Console WMS pick active: consume click as pick only.
      const wmsPick = wmsPickRef.current
      if (wmsPick) {
        wmsPickRef.current = null
        try { map.getCanvas().style.cursor = '' } catch { /* 忽略 */ }
        try {
          wmsPick(wmsPickPayload(map, isGcj02Ref.current, e.point))
        } catch (err) {
          console.warn('[MapView] WMS 点查拾取失败', err)
        }
        return
      }
      // 测量激活：左键加点/点回起点闭合（细节见 use-map-measure）。 / Measure active: left-click adds vertices / clicking the start closes the ring (details in use-map-measure).
      if (measure.onMapClick(map, e)) return
      // 绘图工具条激活时（点/线/面/贝塞尔/选择）：点击让位给 terradraw，不做属性查询/落图钉/pick。 / While the drawing toolbar is active (point/line/polygon/bezier/select): clicks go to terradraw; no attribute query, pin, or pick.
      if (drawingActiveRef.current) return
      // 空间选择模式：拉框/套索交由 SelectionToolbar 拖拽覆层处理；单击点选走要素多选（不落红图钉、不弹阻塞浮窗）。 / Spatial selection mode: box/lasso drags are handled by the SelectionToolbar overlay; single-click selects multiple features (no red pin, no blocking popup).
      const selMode = mapSel.modeRef.current
      if (selMode === 'select-box' || selMode === 'select-lasso') return
      if (selMode === 'select-point') {
        void handlePointSelectRef.current(map, e)
        return
      }
      const clusterHits = map.queryRenderedFeatures(e.point, { layers: [...clusterLayerIds.current] })
      const cluster = clusterHits[0]
      if (cluster?.properties?.cluster_id != null) {
        closePopup()
        const src = map.getSource(cluster.source) as GeoJSONSource | undefined
        src?.getClusterExpansionZoom(cluster.properties.cluster_id)
          .then((z) => {
            if (typeof z === 'number') {
              const center = (cluster.geometry as { coordinates: number[] }).coordinates as [number, number]
              map.easeTo({ center, zoom: Math.max(map.getZoom() + 1, z) })
            }
          })
          .catch(() => {})
        return
      }
      // 聚合显示（重合值归并）气泡：不放大拆散，点击弹出该位置重合的记录明细（行号走 /webgis/layer-attrs?rows=） / Cluster-display (coincident values) bubbles: click does not zoom apart but opens the records merged at that location (row ids via /webgis/layer-attrs?rows=)
      const coincidentHit = clusterHits.find((h) => h.properties?.__cluster === true)
      if (coincidentHit) {
        const lid = /^gis-(.+)-cluster(?:-count)?$/.exec(coincidentHit.layer.id)?.[1] ?? null
        const count = Number(coincidentHit.properties?.point_count ?? 0)
        const membersRaw = coincidentHit.properties?.__members
        const members = Array.isArray(membersRaw)
          ? membersRaw.map(Number).filter((n) => Number.isInteger(n) && n >= 0)
          : []
        closePopup()
        const showClusterPopup = (payload: { count: number; rows: Array<Record<string, unknown>> }): void => {
          const popup = new maplibregl.Popup({ closeButton: true, closeOnClick: false, maxWidth: '340px', offset: 12 })
          popupRef.current = popup
          popup.setLngLat([e.lngLat.lng, e.lngLat.lat])
            .setDOMContent(buildClusterPopupContent(payload, tRef.current))
            .addTo(map)
        }
        if (lid && members.length > 0) {
          const qs = `/webgis/layer-attrs?id=${encodeURIComponent(lid)}&rows=${encodeURIComponent(members.slice(0, 100).join(','))}`
          void apiFetch(sessionUrl(sessionRef.current, qs), { cache: 'no-store' })
            .then((r) => (r.ok ? (r.json() as Promise<{ keys?: string[]; rows?: Array<Record<string, unknown>>; total?: number }>) : null))
            .then((d) => {
              if (!d) return
              showClusterPopup({ count: d.total ?? count, rows: d.rows ?? [] })
            })
            .catch((err) => console.warn('[MapView] 聚合气泡成员查询失败', err))
        } else {
          showClusterPopup({ count, rows: [] })
        }
        return
      }

      const lng = e.lngLat.lng
      const lat = e.lngLat.lat
      const [wgsLng, wgsLat] = isGcj02Ref.current ? gcj02ToWgs84(lng, lat) : [lng, lat]
      // deck 原始数据图层（>10 万 arrow / 大 geojson 点层）：maplibre queryRenderedFeatures 查不到 deck 层， / deck raw-data layers (>100k Arrow / large geojson point layers): MapLibre queryRenderedFeatures cannot see deck layers,
      // 用 controller.pickObject（proxy overlay.pickObject）同步判中；命中则按坐标查 host duck 表属性 / so use controller.pickObject (proxying overlay.pickObject) for a synchronous hit test; on hit, query host DuckDB attributes by coordinate
      // （arrow 只传坐标，属性点击时才查）。缺 overlay/异常已由 controller 内拦截为日志并返回 null。 / (Arrow passes only coordinates; attributes are queried on click). Missing overlay/errors are caught in the controller as logs returning null.
      const deckHit = deckRef.current?.pickObject(e.point.x, e.point.y)
      // deck 命中解析：arrow 层 id `deck-<id>-raw`；geojson 分族子层 `deck-<id>-raw-{point|line|polygon}`。 / deck hit resolution: Arrow layer id `deck-<id>-raw`; geojson per-kind sublayers `deck-<id>-raw-{point|line|polygon}`.
      const deckRawMatch = deckHit?.picked && deckHit.layer?.id
        ? /^deck-(.+?)-raw(-(?:point|line|polygon))?$/.exec(deckHit.layer.id)
        : null
      const deckRawId = deckRawMatch?.[1] ?? null
      const deckRawKind = (deckRawMatch?.[2]?.slice(1) as 'point' | 'line' | 'polygon' | undefined) ?? null
      if (deckRawId && deckHit) {
        // 可选性检查：selectable === false 的图层跳过 deck 拾取，继续走 maplibre 路径 / Selectability check: skip deck picking for layers with selectable === false and continue down the MapLibre path
        const deckLayerSummary = lastLayersRef.current.find((l) => l.id === deckRawId)
        if (deckLayerSummary?.selectable === false) {
          // 不处理 deck 命中，落入下方 maplibre queryRenderedFeatures 路径（该路径也有 selectable 检查） / Do not handle deck hits; fall through to the MapLibre queryRenderedFeatures path below (which also checks selectable)
        } else {
        const arrowTable = deckRef.current?.arrowTableFor(deckRawId)
        if (arrowTable) {
          // Arrow 几何列图层（点/线/面，duckGeom）带稳定行号列 __rid：命中行 → host 按 rowid 回查整行属性。 / Arrow geometry-column layers (point/line/polygon, duckGeom) carry a stable row-number column __rid: on hit, host looks up the full row by rowid.
          // 跨 zoom 分档稳定（抽样子集/行索引都会变，rowid 不变）；坐标像素反投影有误差、polygon 无中心点可投。 / Stable across zoom tiers (sampled subsets/row indexes change but rowid does not); pixel unprojection is imprecise and polygons have no center point to project.
          const ridChild = arrowTable.getChild('__rid')
          const rid = ridChild == null ? null : Number(ridChild.get(deckHit.index))
          if (ridChild != null && Number.isFinite(rid)) {
            closePopup()
            const url = sessionUrl(sessionRef.current, `/webgis/arrow-rid?id=${encodeURIComponent(deckRawId)}&rid=${rid}`)
            void apiFetch(url, { cache: 'no-store' })
              .then((r) => (r.ok ? (r.json() as Promise<{ ok?: boolean; name?: string; message?: string; attrs?: Record<string, unknown>; geometry?: unknown }>) : null))
              .then((d) => {
                if (!d?.ok || !d.attrs) {
                  if (d?.message) console.warn('[MapView] Arrow 行号属性未命中', deckRawId, 'index', deckHit.index, 'rid', rid, '|', d.message)
                  return
                }
                const feature: FeaturePayload = {
                  id: null,
                  layer: d.name ?? deckRawId,
                  source: 'duckdb',
                  geometryType: d.geometry && typeof d.geometry === 'object' ? ((d.geometry as { type?: string }).type ?? null) : null,
                  properties: d.attrs,
                }
                closePopup()
                showFeaturePopup(feature, { lng, lat })
                // deck 图层（arrow 大图层）也要和 maplibre 图层一样高亮：host 已随属性返回该行几何。 / deck layers (large Arrow layers) must be highlighted like MapLibre layers: host already returns that row's geometry with the attributes.
                // ⚠️ 走 deck 侧高亮（不是 gis-sel）：maplibre 图层压不过 deck 的 group 自定义层。 / ⚠️ Use deck-side highlighting (not gis-sel): MapLibre layers cannot render above deck's custom group layer.
                if (d.geometry) deckRef.current?.setFocusSelection(d.geometry)
                recordPick(map, lng, lat, [feature], undefined, sessionRef.current)
              })
              .catch((err) => console.warn('[MapView] Arrow 行号属性查询失败', deckRawId, err))
            return
          }
          // 旧 duckCoords 点表（无 __rid）：info.coordinate 是「点击像素反投影」（有半像素误差）→ / Legacy duckCoords point tables (no __rid): info.coordinate is a click-pixel unprojection (half-pixel error) ->
          // 按 pick 的 index 从 arrow 表几何列取精确坐标 → host 坐标属性查询。 / take the exact coordinate from the Arrow table's geometry column using pick.index -> host coordinate attribute query.
          // ⚠️ FixedSizeList.get(i) 返回的是 apache-arrow 的 Vector（iterable），必须 Array.from 展开。 / ⚠️ FixedSizeList.get(i) returns an apache-arrow Vector (iterable); it must be expanded with Array.from.
          let p: number[] | undefined
          const v = arrowTable.getChild('__geometry')?.get(deckHit.index)
          if (v != null && typeof (v as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function') {
            const arr = Array.from(v as ArrayLike<number>)
            if (arr.length >= 2 && Number.isFinite(arr[0]) && Number.isFinite(arr[1])) p = [Number(arr[0]), Number(arr[1])]
          }
          const dlon = p?.[0] ?? lng
          const dlat = p?.[1] ?? lat
          closePopup()
          const url = sessionUrl(sessionRef.current, `/webgis/arrow-attr?id=${encodeURIComponent(deckRawId)}&lon=${dlon}&lat=${dlat}`)
          void apiFetch(url, { cache: 'no-store' })
            .then((r) => (r.ok ? (r.json() as Promise<{ ok?: boolean; name?: string; message?: string; attrs?: Record<string, unknown> }>) : null))
            .then((d) => {
              if (!d?.ok || !d.attrs) {
                if (d?.message) console.warn('[MapView] Arrow 属性未命中', deckRawId, 'index', deckHit.index, '坐标', dlon, dlat, '|', d.message)
                return
              }
              const feature: FeaturePayload = {
                id: null,
                layer: d.name ?? deckRawId,
                source: 'duckdb',
                geometryType: 'Point',
                properties: d.attrs,
              }
              closePopup()
              showFeaturePopup(feature, { lng: dlon, lat: dlat })
              // 与 maplibre 图层一致：deck 命中的点要素也高亮（用 arrow 表里的精确坐标） / Match MapLibre behavior: highlight deck-hit point features too (using exact coordinates from the Arrow table)
              deckRef.current?.setFocusSelection({ type: 'Point', coordinates: [dlon, dlat] })
              recordPick(map, dlon, dlat, [feature], undefined, sessionRef.current)
            })
            .catch((err) => console.warn('[MapView] Arrow 属性查询失败', deckRawId, err))
          return
        }
        // geojson 原始层（materialized 大层 / 多族混合 / 面）：分族子层 id 带 kind 后缀，pickObject 的 index / geojson raw layers (materialized large layers / mixed kinds / polygons): per-kind sublayer ids carry a kind suffix, and pickObject's index
        // 对齐对应族（rawPolygonData/rawLineData/rawPointData）过滤数组；旧单族层无后缀时按首族兜底。 / maps to the corresponding kind array (rawPolygonData/rawLineData/rawPointData); legacy single-kind layers without a suffix fall back to the first kind.
        const fullCachedFC = dataCache.current[deckRawId]
        const cachedFC = fullCachedFC ?? renderCache.current[deckRawId]
        if (cachedFC) {
          const kind = deckRawKind ?? (geojsonKindOf(cachedFC) as 'point' | 'line' | 'polygon')
          const f =
            kind === 'polygon' ? rawPolygonData(cachedFC)[deckHit.index]
            : kind === 'line' ? rawLineData(cachedFC)[deckHit.index]
            : rawPointData(cachedFC)[deckHit.index]
          if (f?.properties) {
            const lightId = !fullCachedFC ? f.properties[RENDER_LAYER_KEY] : undefined
            const lightRow = !fullCachedFC ? f.properties[RENDER_ROW_KEY] : undefined
            if (typeof lightId === 'string' && typeof lightRow === 'number') {
              closePopup()
              deckRef.current?.setFocusSelection(projectWgsGeometryForHighlight(f.geometry))
              const popup = new maplibregl.Popup({
                closeButton: true,
                closeOnClick: false,
                maxWidth: '340px',
                offset: 12,
              })
              popupRef.current = popup
              const loadingEl = document.createElement('div')
              loadingEl.className = styles.popupRoot!
              loadingEl.textContent = tRef.current('attr.loading')
              popup.setLngLat([lng, lat]).setDOMContent(loadingEl).addTo(map)
              void apiFetch(
                sessionUrl(sessionRef.current, `/webgis/layer-row?id=${encodeURIComponent(lightId)}&row=${lightRow}`),
                { cache: 'no-store' },
              )
                .then((r) => (r.ok ? (r.json() as Promise<{ ok?: boolean; name?: string; message?: string; attrs?: Record<string, unknown> }>) : null))
                .then((d) => {
                  if (!d?.ok || !d.attrs) {
                    closePopup()
                    return
                  }
                  const reposition = (): void => { popup.setLngLat(popup.getLngLat()) }
                  const feat: FeaturePayload = {
                    id: null,
                    layer: d.name ?? lightId,
                    source: 'layer',
                    geometryType: f.geometry.type,
                    properties: d.attrs,
                  }
                  popup.setDOMContent(buildPopupContent(feat, tRef.current, reposition))
                  recordPick(map, wgsLng, wgsLat, [feat], undefined, sessionRef.current, true, [lng, lat])
                })
                .catch((err) => {
                  console.warn('[MapView] deck 轻量层行号属性查询失败', lightId, err)
                  closePopup()
                })
              return
            }
            const feature: FeaturePayload = {
              id: null,
              layer: deckRawId,
              source: 'geojson',
              geometryType: f.geometry.type,
              properties: f.properties,
            }
            closePopup()
            showFeaturePopup(feature, { lng, lat })
            // 与 maplibre 图层一致：geojson 原始 deck 层用要素几何高亮（面填充/线描边/点圆点） / Match MapLibre behavior: geojson raw deck layers highlight with feature geometry (filled polygon / stroked line / point circle)
            deckRef.current?.setFocusSelection(projectWgsGeometryForHighlight(f.geometry))
            recordPick(map, lng, lat, [feature], undefined, sessionRef.current)
          }
          return
        }
        } // else（selectable !== false）
      }
      // 排除聚合圈自身（聚合层已在上面单独处理，这里兜底过滤掉混入的 cluster 要素）。 / Exclude cluster circles themselves (cluster layers are handled above; this filters stray cluster features).
      // 点中要素：取最上层非聚合要素（连同原始 geometry，供点击高亮）与其 payload 列表。 / Feature hit: take the topmost non-cluster feature (with its raw geometry for click highlighting) and its payload list.
      let topPayload: FeaturePayload | null = null
      let topGeometry: unknown = null
      const payloads: FeaturePayload[] = []
      // 本地矢量瓦片拾取：识别 gis-*-vt-* 渲染层，按 sourceLayer + id（无 id 时属性摘要）去重，
      // 弹属性浮窗 + 高亮 + recordPick 上报（selectable === false 跳过）。
      // Local vector-tile picking: match gis-*-vt-* render layers, dedupe by sourceLayer + id (or property digest fallback),
      // show popup + highlight + recordPick (skipped when selectable === false).
      {
        const vtLayerRe = /^gis-(.+)-vt-/
        const isVtHit = (f: MapGeoJSONFeature): boolean => {
          const lid = vtLayerRe.exec(f.layer.id)?.[1]
          if (!lid || isSelectionLayerId(f.layer.id)) return false
          const summary = lastLayersRef.current.find((l) => l.id === lid)
          if (!summary || summary.mode !== 'tile' || summary.tile?.tileKind !== 'vector' || summary.selectable === false) return false
          const slId = typeof (f as MapGeoJSONFeature & { sourceLayer?: string }).sourceLayer === 'string'
            ? (f as MapGeoJSONFeature & { sourceLayer?: string }).sourceLayer!
            : (typeof f.properties?.__sourceLayer === 'string' ? String(f.properties.__sourceLayer) : '')
          const sl = (summary.tile.sublayers ?? []).find((x) => x.id === slId)
          if (sl && sl.visible === false) return false
          return true
        }
        let vtHits = map.queryRenderedFeatures(e.point).filter(isVtHit)
        if (vtHits.length === 0) {
          const tol = PICK_TOLERANCE_PX
          vtHits = map.queryRenderedFeatures([
            [e.point.x - tol, e.point.y - tol],
            [e.point.x + tol, e.point.y + tol],
          ]).filter(isVtHit)
        }
        if (vtHits.length > 0) {
          const seenVt = new Set<string>()
          const vtPayloads: FeaturePayload[] = []
          let topFeature: MapGeoJSONFeature | null = null
          for (const f of vtHits.slice(0, 30)) {
            const lid = vtLayerRe.exec(f.layer.id)?.[1]
            if (!lid) continue
            const summary = lastLayersRef.current.find((l) => l.id === lid)
            if (!summary || !summary.tile) continue
            const sourceLayer = typeof (f as MapGeoJSONFeature & { sourceLayer?: string }).sourceLayer === 'string'
              ? (f as MapGeoJSONFeature & { sourceLayer?: string }).sourceLayer!
              : (typeof f.properties?.__sourceLayer === 'string' ? String(f.properties.__sourceLayer) : '')
            const props: Record<string, unknown> = { ...(f.properties ?? {}) }
            if (sourceLayer) props.__sourceLayer = sourceLayer
            const dedupeKey = `${sourceLayer}:${f.id ?? JSON.stringify(props)}`
            if (seenVt.has(dedupeKey)) continue
            seenVt.add(dedupeKey)
            const payload: FeaturePayload = {
              id: f.id ?? null,
              layer: sourceLayer || summary.name || lid,
              source: summary.tile.provider,
              geometryType: f.geometry?.type ?? null,
              properties: props,
            }
            vtPayloads.push(payload)
            if (!topFeature) topFeature = f
          }
          if (vtPayloads.length > 0 && topFeature) {
            markerRef.current?.remove()
            markerRef.current = null
            closePopup()
            showFeaturePopup(vtPayloads[0]!, e.lngLat)
            setMapBrightSelection(map, topFeature.geometry ?? null)
            recordPick(map, wgsLng, wgsLat, vtPayloads, undefined, sessionRef.current, true, [lng, lat])
            return
          }
        }
      }
      // 可拾取：排除聚合圈自身（聚合已在上面处理）与点击高亮层（它被置顶且 properties 为空， / Pickable: exclude cluster circles (handled above) and the click-highlight layer (it is on top with empty properties,
      // 会抢走 topPayload → 表现为「同一要素第二次点选提示无属性字段」）。 / so it would steal topPayload -> manifesting as "second click on the same feature reports no attribute fields").
      const usable = (f: MapGeoJSONFeature): boolean =>
        f.properties?.cluster_id == null && !isSelectionLayerId(f.layer.id) && !/^gis-.+-vt-/.test(f.layer.id) && !(typeof f.source === 'string' && f.source.endsWith('-tile-src'))
      // 先精确命中（保持"取最上层"的常规语义）；落空再扩成一个方框重查。 / Exact hit first (preserving the usual topmost semantics); on miss, expand to a box and retry.
      // maplibre 的 queryRenderedFeatures(point) 是逐像素命中：1px 宽的线、半径 2px 的圆点 / MapLibre queryRenderedFeatures(point) is per-pixel: 1px-wide lines and 2px-radius points
      // 几乎点不上 —— 这不是用户手抖，是没有容差。 / are nearly impossible to click — not user error, there is simply no tolerance.
      let hits = map.queryRenderedFeatures(e.point).filter(usable)
      if (hits.length === 0) {
        const t = PICK_TOLERANCE_PX
        hits = map.queryRenderedFeatures([
          [e.point.x - t, e.point.y - t],
          [e.point.x + t, e.point.y + t],
        ]).filter(usable)
      }
      for (const f of hits.slice(0, 30)) {
        const pl: FeaturePayload = {
          id: f.id ?? null,
          layer: f.layer.id,
          source: f.source,
          geometryType: f.geometry?.type ?? null,
          properties: f.properties ?? {},
        }
        payloads.push(pl)
        if (!topPayload) { topPayload = pl; topGeometry = f.geometry ?? null }
      }

      if (topPayload) {
        markerRef.current?.remove()
        markerRef.current = null
        const lightId = topPayload.properties[RENDER_LAYER_KEY]
        const lightRow = topPayload.properties[RENDER_ROW_KEY]
        if (typeof lightId === 'string' && typeof lightRow === 'number') {
          // 轻量渲染层（无属性，面/线）命中：先关旧浮窗/清旧高亮，再高亮当前几何 + 按行取属性弹窗。 / Light render layer (no attributes, polygon/line) hit: close the old popup and clear the old highlight first, then highlight the geometry and fetch per-row attributes for the popup.
          closePopup()
          setMapBrightSelection(map, topGeometry)
          const popup = new maplibregl.Popup({
            closeButton: true,
            closeOnClick: false,
            maxWidth: '340px',
            offset: 12,
          })
          popupRef.current = popup
          const loadingEl = document.createElement('div')
          loadingEl.className = styles.popupRoot!
          loadingEl.textContent = tRef.current('attr.loading')
          popup.setLngLat([lng, lat]).setDOMContent(loadingEl).addTo(map)
          void apiFetch(
            sessionUrl(sessionRef.current, `/webgis/layer-row?id=${encodeURIComponent(lightId)}&row=${lightRow}`),
            { cache: 'no-store' },
          )
            .then((r) => (r.ok ? (r.json() as Promise<{ ok?: boolean; name?: string; message?: string; attrs?: Record<string, unknown> }>) : null))
            .then((d) => {
              if (!d?.ok || !d.attrs) {
                if (d?.message) console.warn('[MapView] 行号属性未命中', lightId, 'row', lightRow, '|', d.message)
                closePopup() // 属性没取到：关掉 loading 浮窗与高亮 / closePopup() // attributes unavailable: close the loading popup and highlight
                return
              }
              const reposition = (): void => { popup.setLngLat(popup.getLngLat()) }
              const feat: FeaturePayload = {
                id: null,
                layer: d.name ?? lightId,
                source: 'layer',
                geometryType: topPayload?.geometryType ?? null,
                properties: d.attrs,
              }
              popup.setDOMContent(buildPopupContent(feat, tRef.current, reposition))
              recordPick(map, wgsLng, wgsLat, [feat], undefined, sessionRef.current, true, [lng, lat])
            })
            .catch((err) => {
              console.warn('[MapView] 行号属性查询失败', lightId, err)
              closePopup()
            })
          return
        }
        showFeaturePopup(topPayload, e.lngLat)
        // 普通（未瘦身）图层：同样高亮被点几何——点要素画圆点、线/面画描边（此前只有瘦身层才高亮， / Regular (non-slimmed) layers: also highlight the clicked geometry — points draw a circle, lines/polygons draw a stroke (previously only slim layers highlighted,
        // 导致「点的点选完全看不出高亮」）。 / so clicking a point showed no visible highlight at all).
        setMapBrightSelection(map, topGeometry)
        recordPick(map, wgsLng, wgsLat, payloads, undefined, sessionRef.current, true, [lng, lat])
        return
      }

      // 空点击：落图钉标记关注点，供用户/AI 引用坐标。 / Empty click: drop a pin marking the focus point for users/AI to reference the coordinate.
      closePopup()
      if (markerRef.current) {
        markerRef.current.setLngLat([lng, lat])
      } else {
        markerRef.current = new maplibregl.Marker({ color: '#ef4444' }).setLngLat([lng, lat]).addTo(map)
      }
      recordPick(map, wgsLng, wgsLat, [], undefined, sessionRef.current, true, [lng, lat])
    })

    // 右键：测距中 = 丢弃本次测量；否则清除图钉/关闭属性浮窗并通知 host 清掉最近一次 pick。 / Right-click: while measuring, discard the current measurement; otherwise clear pins, close the attribute popup, and tell host to clear the latest pick.
    map.on('contextmenu', (e) => {
      e.originalEvent?.preventDefault()
      if (measure.onContextMenu()) return
      closePopup()
      if (markerRef.current) {
        markerRef.current.remove()
        markerRef.current = null
      }
      clearPick(sessionRef.current)
    })

    // 测量预览：移动光标把「末点→光标」画成虚线并实时刷新待加段长（有顶点才画）。 / Measure preview: moving the cursor draws a dashed "last point -> cursor" segment and live-updates the pending segment length (only when vertices exist).
    // 自动吸附（自己已画顶点）：≥3 点后光标靠近起点/中间顶点即贴过去并高亮，点击可精确闭合或回折。 / Auto-snap (to already drawn vertices): after 3+ points, the cursor near the start or an intermediate vertex snaps and highlights, so a click can close or fold back precisely.
    map.on('mousemove', (e) => {
      measure.onMouseMove(map, e)
    })
    // 双击收尾（测距中）：保留结果。click 里已对 <300ms 第二记做去抖，不会多加一个点。 / Double-click to finish (while measuring): keep the result. Click already debounces a second click within <300ms and will not add a point.
    map.on('dblclick', (e) => { measure.onDblClick(e) })
    // 测距键盘：Enter 收尾保留结果，Esc 丢弃并退出测距。 / Measure keyboard: Enter finishes and keeps the result, Esc discards and exits measuring.
    // 测距键盘：Enter 收尾保留结果，Esc 丢弃并退出测距。 / Measure keyboard: Enter finishes and keeps the result, Esc discards and exits measuring.
    const onMeasureKey = (e: KeyboardEvent): void => { measure.onKeyDown(e) }
    window.addEventListener('keydown', onMeasureKey)

    const syncMapSize = (): void => {
      const w = Math.round(container.clientWidth)
      const h = Math.round(container.clientHeight)
      setMapSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
    }
    syncMapSize()
    const resizeAndRedraw = (): void => {
      try {
        map.resize()
        map.redraw()
      } catch { /* 地图释放/上下文丢失时忽略 / ignore during teardown or context loss */ }
    }
    const onResize = (): void => {
      resizeAndRedraw()
      syncMapSize()
    }
    window.addEventListener('resize', onResize)
    // 容器尺寸变化（地图层 left 被推进到会话列表之后、拖动分隔条、GIS 布局切换等）时同步地图大小与响应式宽度， / When the container size changes (map pane pushed behind the session list, splitter dragged, GIS layout switch), sync the map size and responsive width
    // 并紧跟 map.redraw() 在本帧 Paint 前填回 WebGL 缓冲区，避免拖动分隔条时 canvas 被清成透明露底闪烁。 / and call map.redraw() synchronously so the WebGL buffer is repainted before compositing, preventing transparent/black flash while dragging the splitter.
    let resizeObserver: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        resizeAndRedraw()
        syncMapSize()
      })
      resizeObserver.observe(container)
    }
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('keydown', onMeasureKey)
      canvas.removeEventListener('webglcontextlost', onWebglLost)
      canvas.removeEventListener('webglcontextrestored', onWebglRestored)
      reportViewportRef.current = null
      resizeObserver?.disconnect()
      if (viewRefreshTimer.id) window.clearTimeout(viewRefreshTimer.id)
      tripsUnsubRef.current?.()
      tripsUnsubRef.current = null
      deckRef.current?.dispose()
      deckRef.current = null
      tile3dRef.current?.destroy()
      tile3dRef.current = null
      tile3dPromiseRef.current = null
      markerRef.current?.remove()
      markerRef.current = null
      popupRef.current?.remove()
      popupRef.current = null
      delete (window as unknown as Record<string, unknown>).__webgisMap
      map.remove()
      mapRef.current = null
      setMapInst(null)
    }
  }, [])

  // ---- 跨图层选中高亮同步 + 底图切换/工程底图还原 + 空间点选/框选/套索 ---- / Cross-layer selection highlight sync + basemap switching/project basemap restore + spatial click/box/lasso selection

  const { selectionRef: mapSelectionRef, pruneRemovedLayers, clearSelection: clearMapSelState } = mapSel
  const prevSessionIdRef = useRef(sessionId)

  // 切换/新开会话时立即清空旧会话残留的图层列表与选中状态，并立刻轮询新会话， / On session switch/new session, immediately clear the old session's layers and selection state and poll the new session right away,
  // 彻底避免旧会话图层数污染 LayerPanel 的自动展开基线。 / fully preventing stale layer counts from polluting LayerPanel's auto-expand baseline.
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return
    prevSessionIdRef.current = sessionId
    setLayers([])
    setLayerGroups([])
    lastLayersRef.current = []
    pollFpRef.current = ''
    lastProjectBasemapSeqRef.current = 0
    schemeAppliedRef.current = false
    warnedTile3dGcjRef.current = false
    iframePanesStore.resetForSessionSwitch()
    tile3dRef.current?.sync([])
    setTripsSnap(null)
    setRightDrawer(null)
    setBottomDrawerOpen(false)
    setCompareState(null)
    setCompareModalOpen(false)
    layerOpenBeforeCompareRef.current = false
    clearMapSelState({ resetMode: true })
    const m = mapRef.current
    if (m) {
      try { clearMapSelection(m) } catch { /* 忽略 / ignore */ }
    }
    clearFocusHighlight()
    deckRef.current?.clearSelection()
    void pollNowRef.current?.()
  }, [sessionId, clearMapSelState, clearFocusHighlight])

  // 卷帘对比期间图层被删除/变为不支持类型：实时从对比集合移除并提示 / Prune removed or unsupported compare layers in real time
  useEffect(() => {
    if (!compareState) return
    const leftIds = pruneCompareIds(layers, compareState.leftIds, COMPARE_ALLOW_DECK_OPTS)
    const rightIds = pruneCompareIds(layers, compareState.rightIds, COMPARE_ALLOW_DECK_OPTS)
    if (leftIds.length === compareState.leftIds.length && rightIds.length === compareState.rightIds.length) return
    if (leftIds.length === 0 && rightIds.length === 0) {
      setCompareState(null)
      setCompareModalOpen(false)
      restoreLayersAfterCompare()
      showFileEntryToast('fail', tRef.current('compare.bothEmpty'), 5000)
      return
    }
    setCompareState({ ...compareState, leftIds, rightIds })
    showFileEntryToast('ok', tRef.current('compare.layerRemoved'), 4500)
  }, [layers, compareState])

  /** 应用卷帘对比选择：首次进入时清理会与对比冲突的交互态并记录当前相机。 / Apply compare selection; entering clears conflicting tools and snapshots camera. */
  const applyCompareSelection = (value: CompareSelectionValue): void => {
    const leftIds = pruneCompareIds(layers, value.leftIds, COMPARE_ALLOW_DECK_OPTS)
    const rightIds = pruneCompareIds(layers, value.rightIds, COMPARE_ALLOW_DECK_OPTS)
    if (leftIds.length === 0 || rightIds.length === 0) return
    setCompareModalOpen(false)
    if (!compareState) {
      // 进入对比时自动折叠图层面板；记录原展开态，退出时再恢复。 / Auto-collapse layers on entering compare; remember prior open state to restore on exit.
      layerOpenBeforeCompareRef.current = layerPanelOpen
      if (layerPanelOpen) setLayerCollapseSeq((n) => n + 1)
      if (measure.measuring || measure.measureDone) measure.end()
      mapSel.setMode('pan')
      setBottomDrawerOpen(false)
      setAttrSelectOpen(false)
      popupRef.current?.remove()
      popupRef.current = null
      markerRef.current?.remove()
      markerRef.current = null
      mapSel.clearSelection({ resetMode: true })
      const map = mapRef.current
      if (map) {
        try { clearMapSelection(map) } catch { /* ignore */ }
      }
      clearFocusHighlight()
      deckRef.current?.clearSelection()
      const c = map?.getCenter()
      const initialView: CompareInitialView = {
        center: c ? [c.lng, c.lat] : [0, 0],
        zoom: map?.getZoom() ?? 2,
        bearing: map?.getBearing() ?? 0,
        pitch: map?.getPitch() ?? 0,
      }
      setCompareState({
        leftIds,
        rightIds,
        showBasemap: value.showBasemap,
        showLegend: value.showLegend ?? false,
        exportLegend: value.exportLegend ?? false,
        initialView,
        mode: value.mode ?? DEFAULT_COMPARE_CONFIG.mode,
        syncView: value.syncView ?? DEFAULT_COMPARE_CONFIG.syncView,
        leftBaseMapId: value.leftBaseMapId ?? DEFAULT_COMPARE_CONFIG.leftBaseMapId,
        rightBaseMapId: value.rightBaseMapId ?? DEFAULT_COMPARE_CONFIG.rightBaseMapId,
      })
    } else {
      const nextMode = value.mode ?? compareState.mode
      setCompareState({
        ...compareState,
        leftIds,
        rightIds,
        showBasemap: value.showBasemap,
        showLegend: value.showLegend ?? compareState.showLegend,
        exportLegend: value.exportLegend ?? compareState.exportLegend,
        mode: nextMode,
        syncView: effectiveCompareSyncView(nextMode, value.syncView ?? compareState.syncView),
        leftBaseMapId: value.leftBaseMapId !== undefined ? value.leftBaseMapId : compareState.leftBaseMapId,
        rightBaseMapId: value.rightBaseMapId !== undefined ? value.rightBaseMapId : compareState.rightBaseMapId,
      })
    }
  }

  /** 打开对比选择弹窗（仅弹窗，不在此处折叠图层；实际折叠发生在应用选择进入对比时）。 / Open the compare selection modal (collapsing happens when the selection is applied, not on modal open). */
  const openCompareModal = (): void => {
    setCompareModalOpen(true)
  }

  /** 退出对比时恢复进入前展开的图层面板。 / Restore the layer panel that was open before entering compare. */
  const restoreLayersAfterCompare = (): void => {
    if (!layerOpenBeforeCompareRef.current) return
    layerOpenBeforeCompareRef.current = false
    setLayerExpandSeq((n) => n + 1)
  }

  const exitCompare = (): void => {
    setCompareState(null)
    setCompareModalOpen(false)
    restoreLayersAfterCompare()
    const map = mapRef.current
    if (map) {
      window.requestAnimationFrame(() => {
        try { map.resize(); map.redraw() } catch { /* ignore */ }
      })
    }
  }

  // 卷帘对比 Esc 退出（弹窗/出图打开或输入框聚焦时不拦截）。 / Esc exits swipe compare (skipped while a modal is open or an input is focused).
  useEffect(() => {
    if (!compareState) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (compareModalOpen || exportOpen) return
      const el = document.activeElement as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return
      e.preventDefault()
      exitCompare()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [compareState, compareModalOpen, exportOpen, exitCompare])

  const syncMainMapCamera = useCallback((view: CompareInitialView): void => {
    const map = mapRef.current
    if (!map) return
    try {
      map.jumpTo({ center: view.center, zoom: view.zoom, bearing: view.bearing, pitch: view.pitch })
    } catch { /* ignore */ }
  }, [])

  /** 把当前持久选中集同步渲染到 MapLibre（gis-sel-*）与 Deck.gl（gis-sel-polygon/line/point）。 / Render the current persistent selection on MapLibre (gis-sel-*) and Deck.gl (gis-sel-polygon/line/point). */
  const syncSelectionHighlight = useCallback((): void => {
    const map = mapRef.current
    if (!map) return
    const byLayer = mapSelectionRef.current.byLayer
    const entries = Object.values(byLayer)
    if (entries.length === 0) {
      try { clearMapSelection(map) } catch { /* 忽略 / ignore */ }
      deckRef.current?.clearSelection()
      return
    }
    const MAX_PER_RENDERER = 20_000
    const maplibreFeats: Feature[] = []
    const deckFeats: Feature[] = []
    const layerMap = new Map(lastLayersRef.current.map((l) => [l.id, l]))

    for (const sel of entries) {
      if (sel.totalCount <= 0) continue
      const summary = layerMap.get(sel.layerId)
      const isDeck = sel.renderer === 'deck' || summary?.renderer === 'deck'
      const isArrow = isDeck && summary?.dataFormat === 'arrow'
      const target = isDeck ? deckFeats : maplibreFeats
      const remaining = Math.max(0, MAX_PER_RENDERER - target.length)
      if (remaining === 0) continue

      const wgsFeats: Feature[] = []
      if (sel.rowIndices && sel.rowIndices.length > 0) {
        const srcFc = dataCache.current[sel.layerId] ?? renderCache.current[sel.layerId]
        if (srcFc) {
          // 经定义查询过滤的缓存里数组下标不等于行号，按原始行号查找 / In caches filtered by a definition query, array indexes differ from row numbers; look up by the original row number
          const rowFeat = rowLookupOf(srcFc)
          for (const idx of sel.rowIndices) {
            if (wgsFeats.length >= remaining) break
            const f = rowFeat(idx)
            if (f?.geometry) wgsFeats.push(f)
          }
        }
      }
      if (wgsFeats.length === 0 && sel.previewFeatures && sel.previewFeatures.length > 0) {
        for (const f of sel.previewFeatures) {
          if (wgsFeats.length >= remaining) break
          if (f?.geometry) wgsFeats.push(f)
        }
      }
      if (wgsFeats.length === 0) continue

      // MapLibre 层与 Deck GeoJSON 层在高德底图下均已转 GCJ-02；Deck Arrow 层保持原始 WGS-84。 / MapLibre layers and Deck GeoJSON layers are GCJ-02 under the Amap basemap; Deck Arrow layers stay in raw WGS-84.
      const needGcj = isGcj02Ref.current && !isArrow
      const projected = needGcj
        ? transformGeoJsonCoords({ type: 'FeatureCollection', features: wgsFeats }, wgs84ToGcj02).features
        : wgsFeats
      for (const f of projected) target.push(f)
    }

    try {
      setMapSelectionCollection(map, { type: 'FeatureCollection', features: maplibreFeats })
    } catch { /* 样式未就绪时忽略 / ignore while the style is not ready */ }
    if (deckFeats.length > 0) {
      deckRef.current?.setSelection({ type: 'FeatureCollection', features: deckFeats })
    } else {
      deckRef.current?.clearSelection()
    }
  }, [mapSelectionRef])

  const syncSelectionHighlightRef = useRef(syncSelectionHighlight)
  syncSelectionHighlightRef.current = syncSelectionHighlight

  useEffect(() => {
    syncSelectionHighlight()
  }, [mapSel.selection.rev, baseMap, syncSelectionHighlight])

  // 图层删除、或图层被设为不可选后，自动清理这些图层的选中项；若原有选中项因此清零且浮窗处于「所选要素」视图，同步收起底部浮窗。 / When a layer is deleted or made unselectable, prune its selections; collapse the drawer only if it is in selection view and the selection becomes empty.
  useEffect(() => {
    const hadSelected = mapSelectionRef.current.totalSelected > 0
    pruneRemovedLayers(new Set(layers.filter((l) => l.selectable !== false).map((l) => l.id)))
    if (hadSelected && mapSelectionRef.current.totalSelected === 0 && bottomSourceRef.current === 'selection') {
      setBottomDrawerOpen(false)
    }
  }, [layers, mapSelectionRef, pruneRemovedLayers])

  const prevTotalSelectedRef = useRef(0)
  useEffect(() => {
    if (prevTotalSelectedRef.current > 0 && mapSel.selection.totalSelected === 0 && bottomSourceRef.current === 'selection') {
      setBottomDrawerOpen(false)
    }
    prevTotalSelectedRef.current = mapSel.selection.totalSelected
  }, [mapSel.selection.totalSelected])

  /** 统一底图切换：更新坐标系标记、补偿相机与缓存、可选同步至服务端 POST /webgis/basemap。 / Unified basemap switch: update the CRS flag, compensate camera and caches, and optionally POST to /webgis/basemap. */
  const applyBasemapDef = useCallback(async (
    def: BaseMapDef,
    opts?: { syncToServer?: boolean; compensateCamera?: boolean },
  ): Promise<void> => {
    const map = mapRef.current
    const prevGcj = isGcj02Ref.current
    const nextGcj = isGcj02Basemap(def, stBaseTileUrlRef.current)
    isGcj02Ref.current = nextGcj
    if (!nextGcj) warnedTile3dGcjRef.current = false
    ;(window as unknown as Record<string, unknown>).__webgisBasemapCrs = nextGcj ? 'GCJ02' : 'WGS84'
    setBaseMap(def)
    if (opts?.syncToServer) {
      void apiFetch(sessionUrl(sessionRef.current, '/webgis/basemap'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: def.id,
          name: def.name,
          kind: def.kind,
          url: def.url,
          ...(def.labelUrl ? { labelUrl: def.labelUrl } : {}),
          ...(def.crs ? { crs: def.crs } : {}),
          ...(def.tileSize ? { tileSize: def.tileSize } : {}),
          ...(def.attribution ? { attribution: def.attribution } : {}),
        }),
      }).catch(() => {})
    }
    if (map) {
      if ((opts?.compensateCamera ?? true) && prevGcj !== nextGcj) {
        const c = map.getCenter()
        const [ncLng, ncLat] = nextGcj ? wgs84ToGcj02(c.lng, c.lat) : gcj02ToWgs84(c.lng, c.lat)
        map.jumpTo({ center: [ncLng, ncLat] })
      }
      await applyBaseMap(map, def, [stBaseTileUrlRef.current || AMAP_VEC_TILES], stTiandituKeyRef.current, stCartoKeyRef.current)
      if (prevGcj !== nextGcj) {
        const dsFc = dataCache.current.dataset
        const dataSrc = map.getSource('data') as GeoJSONSource | undefined
        if (dsFc && dataSrc) {
          const projDs = nextGcj ? transformGeoJsonCoords(dsFc, wgs84ToGcj02) : dsFc
          dataSrc.setData({
            ...projDs,
            features: projDs.features.map((f, idx) => ({
              ...f,
              properties: { ...(f.properties ?? {}), [RENDER_ROW_KEY]: idx, [RENDER_LAYER_KEY]: 'dataset' },
            })),
          })
        }
        await layerSyncRef.current?.syncLayers(map, lastLayersRef.current, false)
      }
      clearFocusHighlight()
      syncSelectionHighlightRef.current()
    }
  }, [clearFocusHighlight])

  const applyBasemapDefRef = useRef(applyBasemapDef)
  applyBasemapDefRef.current = applyBasemapDef

  /** 解析工程 .rgis 恢复下发的底图规格（内置匹配 / 自定义合成 / 天地图缺密钥自动降级提示）。 / Resolve the basemap spec restored from a .rgis project (builtin match / custom compose / automatic Tianditu degradation hint when the key is missing). */
  const resolveProjectBasemapDef = (
    bm: NonNullable<StateResponse['basemap']>,
    tdtKey: string,
    cartoKeyValue = '',
  ): BaseMapDef => {
    const builtin = BASE_MAPS.find((d) => d.id === bm.id)
    let target: BaseMapDef
    if (builtin) {
      target = builtin
    } else if (bm.url) {
      const crs: BaseMapCrs = bm.crs ?? (/autonavi\.com|amap\.com/i.test(bm.url) ? 'GCJ02' : 'WGS84')
      target = {
        id: bm.id || 'custom-project',
        name: bm.name || bm.id || uiText('工程底图', 'Project basemap'),
        category: bm.kind === 'style' ? '矢量' : '矢量',
        kind: bm.kind === 'style' ? 'style' : 'raster',
        url: bm.url,
        ...(bm.labelUrl ? { labelUrl: bm.labelUrl } : {}),
        crs,
        tileSize: bm.tileSize ?? 256,
        ...(bm.attribution ? { attribution: bm.attribution } : {}),
      }
    } else {
      target = BASE_MAPS[0]!
    }
    if (needsTiandituKey(target) && !tdtKey) {
      showFileEntryToast(
        'fail',
        tRef.current('meta.lang') === 'en'
          ? 'Project basemap requires a Tianditu key; fell back to default basemap'
          : '工程底图为天地图，但未配置天地图密钥，已自动降级为默认底图',
        5500,
      )
      return BASE_MAPS[0]!
    }
    if (needsCartoKey(target) && !cartoKeyValue) {
      showFileEntryToast(
        'fail',
        tRef.current('meta.lang') === 'en'
          ? 'Project basemap requires a CartoDB API Key; fell back to default basemap'
          : '工程底图为 CartoDB，但未配置 CartoDB API Key，已自动降级为默认底图',
        5500,
      )
      return BASE_MAPS[0]!
    }
    return target
  }

  /** 空间选择：单击点选（支持 Shift 添加、Ctrl/Cmd 移除、普通替换；兼容 MapLibre 与 Deck 层）。 / Spatial selection: single click to pick (Shift adds, Ctrl/Cmd removes, a plain click replaces; works with MapLibre and Deck layers). */
  const handlePointSelect = async (map: MapLibreMap, e: MapMouseEvent): Promise<void> => {
    // 空间点选用持久选中（深蓝），先清掉 Pan 点选/行点选遗留的亮蓝高亮 / Spatial point select uses persistent (dark-blue) highlight; clear any bright focus highlight first
    clearFocusHighlight()
    const ev = e.originalEvent
    const combineMode: 'new' | 'add' | 'remove' = ev.shiftKey
      ? 'add'
      : (ev.ctrlKey || ev.metaKey)
        ? 'remove'
        : 'new'
    const layerMap = new Map(lastLayersRef.current.map((l) => [l.id, l]))

    // 1) 优先检测 Deck.gl 原始图层（Arrow / Raw GeoJSON）
    const deckHit = deckRef.current?.pickObject(e.point.x, e.point.y)
    const deckRawMatch = deckHit?.picked && deckHit.layer?.id
      ? /^deck-(.+?)-raw(-(?:point|line|polygon))?$/.exec(deckHit.layer.id)
      : null
    const deckRawId = deckRawMatch?.[1] ?? null
    const deckRawKind = (deckRawMatch?.[2]?.slice(1) as 'point' | 'line' | 'polygon' | undefined) ?? null
    if (deckRawId && deckHit) {
      const summary = layerMap.get(deckRawId)
      const layerName = summary?.name ?? deckRawId
      const arrowTable = deckRef.current?.arrowTableFor(deckRawId)
      if (arrowTable) {
        const ridChild = arrowTable.getChild('__rid')
        const rid = ridChild == null ? null : Number(ridChild.get(deckHit.index))
        if (rid !== null && Number.isFinite(rid)) {
          try {
            const r = await apiFetch(sessionUrl(sessionRef.current, `/webgis/arrow-rid?id=${encodeURIComponent(deckRawId)}&rid=${rid}`), { cache: 'no-store' })
            const d = r.ok ? (await r.json() as { ok?: boolean; name?: string; attrs?: Record<string, unknown>; geometry?: Feature['geometry'] }) : null
            if (d?.ok && d.geometry) {
              const feat: Feature = { type: 'Feature', id: rid, properties: { ...(d.attrs ?? {}), __rid: rid }, geometry: d.geometry }
              mapSel.applyLayerSelection(
                { layerId: deckRawId, layerName: d.name ?? layerName, rids: [rid], totalCount: 1, previewFeatures: [feat], renderer: 'deck' },
                { combineMode, replaceAll: combineMode === 'new' },
              )
              openSelectionDrawer(deckRawId)
              return
            }
          } catch { /* ignore */ }
        } else {
          // duckCoords 点表（>10万 CSV 无 __rid 列进 Arrow）：取精确坐标回查 /webgis/arrow-attr 并消费服务端回传的 rid / duckCoords point tables (>100k CSV without __rid going into Arrow): fetch exact coordinates via /webgis/arrow-attr and consume the rid returned by the server
          let pt: [number, number] | undefined
          const v = arrowTable.getChild('__geometry')?.get(deckHit.index)
          if (v != null && typeof (v as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function') {
            const arr = Array.from(v as ArrayLike<number>)
            if (arr.length >= 2 && Number.isFinite(arr[0]) && Number.isFinite(arr[1])) {
              pt = [Number(arr[0]), Number(arr[1])]
            }
          }
          const dlon = pt?.[0] ?? e.lngLat.lng
          const dlat = pt?.[1] ?? e.lngLat.lat
          try {
            const r = await apiFetch(
              sessionUrl(sessionRef.current, `/webgis/arrow-attr?id=${encodeURIComponent(deckRawId)}&lon=${dlon}&lat=${dlat}`),
              { cache: 'no-store' },
            )
            const d = r.ok ? (await r.json() as { ok?: boolean; name?: string; rid?: number; attrs?: Record<string, unknown> }) : null
            if (d?.ok && d.attrs && typeof d.rid === 'number' && Number.isFinite(d.rid)) {
              const feat: Feature = {
                type: 'Feature',
                id: d.rid,
                properties: { ...d.attrs, __rid: d.rid },
                geometry: { type: 'Point', coordinates: [dlon, dlat] },
              }
              mapSel.applyLayerSelection(
                { layerId: deckRawId, layerName: d.name ?? layerName, rids: [d.rid], totalCount: 1, previewFeatures: [feat], renderer: 'deck' },
                { combineMode, replaceAll: combineMode === 'new' },
              )
              openSelectionDrawer(deckRawId)
              return
            }
          } catch { /* ignore */ }
        }
      }
      const cachedFC = dataCache.current[deckRawId]
      if (cachedFC) {
        const kind = deckRawKind ?? (geojsonKindOf(cachedFC) as 'point' | 'line' | 'polygon')
        const subArr = kind === 'polygon' ? rawPolygonData(cachedFC) : kind === 'line' ? rawLineData(cachedFC) : rawPointData(cachedFC)
        const hitFeat = subArr[deckHit.index]
        if (hitFeat) {
          const origIdx = cachedFC.features.indexOf(hitFeat as Feature)
          const rowIdx = origIdx >= 0 ? origIdx : deckHit.index
          mapSel.applyLayerSelection(
            { layerId: deckRawId, layerName, rowIndices: [rowIdx], totalCount: 1, previewFeatures: [hitFeat as Feature], renderer: 'deck' },
            { combineMode, replaceAll: combineMode === 'new' },
          )
          openSelectionDrawer(deckRawId)
          return
        }
      }
    }

    // 2) MapLibre 渲染层拾取（仅限用户数据层，过滤底图矢量要素、聚合圈与高亮层） / 2) MapLibre render-layer picking (user data layers only; filters out basemap vector features, cluster circles, and highlight layers)
    const resolveLayerAndRow = (f: MapGeoJSONFeature): { layerId: string; rowIndex: number } | null => {
      if (f.properties?.cluster_id != null || isSelectionLayerId(f.layer.id)) return null
      // 本地瓦片层（矢量瓦片渲染层 / 瓦片 source）没有全局要素行号，不参与点选 / Tile layers (vt render layers / tile sources) have no global row ids; exclude from point selection
      if (/^gis-.+-vt-/.test(f.layer.id)) return null
      if (typeof f.source === 'string' && f.source.endsWith('-tile-src')) return null
      const propLayer = typeof f.properties?.[RENDER_LAYER_KEY] === 'string' ? (f.properties[RENDER_LAYER_KEY] as string) : null
      const srcLayer = f.source === 'data'
        ? 'dataset'
        : (typeof f.source === 'string' && f.source.startsWith('gis-') && !f.source.endsWith('-hex') && !f.source.endsWith('-chart')
          ? f.source.slice(4)
          : null)
      const layerId = propLayer ?? srcLayer
      if (!layerId || !layerMap.has(layerId)) return null
      // 可选性检查：selectable === false 的图层不响应点击拾取 / Selectability check: layers with selectable === false ignore click picking
      if (layerMap.get(layerId)?.selectable === false) return null
      const propRow = f.properties?.[RENDER_ROW_KEY]
      const rowIndex = typeof propRow === 'number'
        ? propRow
        : (typeof f.id === 'number' ? f.id : null)
      if (rowIndex == null || !Number.isInteger(rowIndex) || rowIndex < 0) return null
      return { layerId, rowIndex }
    }

    let hits = map.queryRenderedFeatures(e.point)
    let matched: { layerId: string; rowIndex: number } | null = null
    for (const h of hits) {
      const m = resolveLayerAndRow(h)
      if (m) { matched = m; break }
    }
    if (!matched) {
      const tol = PICK_TOLERANCE_PX
      hits = map.queryRenderedFeatures([[e.point.x - tol, e.point.y - tol], [e.point.x + tol, e.point.y + tol]])
      for (const h of hits) {
        const m = resolveLayerAndRow(h)
        if (m) { matched = m; break }
      }
    }

    if (!matched) {
      if (combineMode === 'new') {
        mapSel.clearSelection({ resetMode: false })
      }
      return
    }

    const { layerId, rowIndex } = matched
    const summary = layerMap.get(layerId)
    const layerName = summary?.name ?? layerId
    const fullFeat = dataCache.current[layerId]?.features[rowIndex]
    if (fullFeat) {
      const tagged: Feature = { ...fullFeat, id: rowIndex, properties: { ...(fullFeat.properties ?? {}), __i: rowIndex } }
      mapSel.applyLayerSelection(
        { layerId, layerName, rowIndices: [rowIndex], totalCount: 1, previewFeatures: [tagged], renderer: summary?.renderer ?? 'maplibre' },
        { combineMode, replaceAll: combineMode === 'new' },
      )
      openSelectionDrawer(layerId)
      return
    }

    // 轻量渲染层（renderCache）：先高亮几何，再按行取完整属性回填底部表 / Light render layer (renderCache): highlight the geometry first, then fetch full attributes per row to fill the bottom table
    const lightFeat = renderCache.current[layerId]?.features[rowIndex]
    let preview: Feature | null = lightFeat ? { ...lightFeat, id: rowIndex } : null
    try {
      const r = await apiFetch(sessionUrl(sessionRef.current, `/webgis/layer-row?id=${encodeURIComponent(layerId)}&row=${rowIndex}`), { cache: 'no-store' })
      const d = r.ok ? (await r.json() as { ok?: boolean; attrs?: Record<string, unknown> }) : null
      if (d?.ok && d.attrs && lightFeat) {
        preview = { type: 'Feature', id: rowIndex, geometry: lightFeat.geometry, properties: { ...d.attrs, __i: rowIndex } }
      }
    } catch { /* 保留几何预览 / keep the geometry preview */ }
    mapSel.applyLayerSelection(
      {
        layerId,
        layerName,
        rowIndices: [rowIndex],
        totalCount: 1,
        ...(preview ? { previewFeatures: [preview] } : {}),
        renderer: summary?.renderer ?? 'maplibre',
      },
      { combineMode, replaceAll: combineMode === 'new' },
    )
    openSelectionDrawer(layerId)
  }

  const handlePointSelectRef = useRef(handlePointSelect)
  handlePointSelectRef.current = handlePointSelect

  /** 空间选择：拉框（四边形）与套索（自由多边形）松手后触发，兼容普通缓存层 + 轻量层 + DuckDB 未物化大层。 / Spatial selection: triggered when box (rectangle) or lasso (free polygon) is released; supports regular caches + light layers + unmaterialized DuckDB large layers. */
  const handleSpatialDragEnd = async (result: SpatialDragResult): Promise<void> => {
    const map = mapRef.current
    if (!map) return
    // 框选/套索用持久选中（深蓝），先清掉 Pan 点选/行点选遗留的亮蓝高亮 / Box/lasso selection uses persistent (dark-blue) highlight; clear any bright focus highlight first
    clearFocusHighlight()
    const visibleLayers = lastLayersRef.current.filter((l) => l.visible && l.mode !== 'tile')
    if (visibleLayers.length === 0) return

    // 将地图当前坐标系下的选择多边形统一归一到 WGS-84 / Normalize the selection polygon from the map's current CRS to WGS-84
    const wgsPoly: Polygon = isGcj02Ref.current
      ? (transformGeoJsonCoords(
          { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: result.mapPolygon }] },
          gcj02ToWgs84,
        ).features[0]?.geometry as Polygon)
      : result.mapPolygon
    const wgsPolyFeature: Feature<Polygon> = { type: 'Feature', properties: {}, geometry: wgsPoly }
    const queryBbox = computeSelectionBbox({ type: 'FeatureCollection', features: [wgsPolyFeature] })

    const clientUpdates: LayerSelection[] = []
    const serverLayerIds: string[] = []
    const layerMap = new Map(visibleLayers.map((l) => [l.id, l]))

    // 1) 若为非聚合 MapLibre 缓存层，可借助 queryRenderedFeatures(screenBbox) 预筛候选下标 / 1) For a non-cluster MapLibre cache layer, prefilter candidate indexes with queryRenderedFeatures(screenBbox)
    const renderedByLayer = new Map<string, Set<number>>()
    if (result.kind === 'box' || result.kind === 'lasso') {
      const rendered = map.queryRenderedFeatures(result.screenBbox)
      for (const f of rendered) {
        if (f.properties?.cluster_id != null || isSelectionLayerId(f.layer.id)) continue
        if (/^gis-.+-vt-/.test(f.layer.id)) continue
        if (typeof f.source === 'string' && f.source.endsWith('-tile-src')) continue
        const propLayer = typeof f.properties?.[RENDER_LAYER_KEY] === 'string' ? (f.properties[RENDER_LAYER_KEY] as string) : null
        const srcLayer = f.source === 'data'
          ? 'dataset'
          : (typeof f.source === 'string' && f.source.startsWith('gis-') && !f.source.endsWith('-hex') && !f.source.endsWith('-chart')
            ? f.source.slice(4)
            : null)
        const lid = propLayer ?? srcLayer
        if (!lid || !layerMap.has(lid)) continue
        const propRow = f.properties?.[RENDER_ROW_KEY]
        const rowIdx = typeof propRow === 'number' ? propRow : (typeof f.id === 'number' ? f.id : null)
        if (rowIdx == null || !Number.isInteger(rowIdx) || rowIdx < 0) continue
        let set = renderedByLayer.get(lid)
        if (!set) { set = new Set<number>(); renderedByLayer.set(lid, set) }
        set.add(rowIdx)
      }
    }

    const bboxOverlaps = (a: [number, number, number, number], b: [number, number, number, number]): boolean =>
      !(a[2] < b[0] || a[0] > b[2] || a[3] < b[1] || a[1] > b[3])

    for (const l of visibleLayers) {
      // 可选性检查：selectable === false 的图层不参与框选/套索选 / Selectability check: layers with selectable === false are not included in box/lasso selection
      if (l.selectable === false) continue
      const cachedFc = dataCache.current[l.id]
      // 未物化 DuckDB 大图层或仅在 renderCache（无客户端属性）的轻量图层：交给后端 /webgis/select-spatial 查全量并带完整属性 / Unmaterialized DuckDB large layers or light layers that only exist in renderCache (no client-side attributes): delegate to backend /webgis/select-spatial for full results with attributes
      if (l.materialized === false || !cachedFc) {
        serverLayerIds.push(l.id)
        continue
      }

      const feats = cachedFc.features
      const matchedIndices: number[] = []
      const previews: Feature[] = []
      const useRenderedPrefilter = l.renderer !== 'deck' && !l.cluster && (l.mode ?? 'points') === 'points'
      const candIndices = useRenderedPrefilter ? [...(renderedByLayer.get(l.id) ?? [])] : null

      const testIndex = (idx: number): void => {
        const feat = feats[idx]
        if (!feat?.geometry) return
        // 经定义查询过滤的缓存里数组下标不等于行号：选中项一律记录原始行号 / In caches filtered by a definition query, array indexes differ from row numbers: selections always record original row numbers
        const row = typeof feat.properties?.[RENDER_ROW_KEY] === 'number' ? feat.properties[RENDER_ROW_KEY] as number : idx
        if (queryBbox && !candIndices) {
          const fb = computeSelectionBbox({ type: 'FeatureCollection', features: [feat] })
          if (fb && !bboxOverlaps(fb, queryBbox)) return
        }
        let hit = false
        if (result.kind === 'box' && useRenderedPrefilter) {
          hit = true
        } else {
          try { hit = booleanIntersects(feat, wgsPolyFeature) } catch { hit = false }
        }
        if (hit) {
          matchedIndices.push(row)
          if (previews.length < 20_000) {
            previews.push({ ...feat, id: row, properties: { ...(feat.properties ?? {}), __i: row } })
          }
        }
      }

      if (candIndices) {
        candIndices.sort((a, b) => a - b)
        for (const idx of candIndices) testIndex(idx)
      } else {
        for (let idx = 0; idx < feats.length; idx++) testIndex(idx)
      }

      if (matchedIndices.length > 0 || result.combineMode === 'new') {
        clientUpdates.push({
          layerId: l.id,
          layerName: l.name,
          rowIndices: matchedIndices,
          totalCount: matchedIndices.length,
          previewFeatures: previews,
          renderer: l.renderer ?? 'maplibre',
        })
      }
    }

    // 2) 后端查询未物化 DuckDB 大图层与轻量层 / 2) Backend query for unmaterialized DuckDB large layers and light layers
    let serverResults: Array<{
      layerId: string
      layerName: string
      rids?: number[]
      rowIndices?: number[]
      serverSelectionId?: string
      totalCount: number
      previewFeatures?: Feature[]
    }> = []
    if (serverLayerIds.length > 0) {
      try {
        const currentSelections: Record<string, { rids?: number[]; rowIndices?: number[]; serverSelectionId?: string }> = {}
        for (const lid of serverLayerIds) {
          const cur = mapSel.selectionRef.current.byLayer[lid]
          if (cur) {
            currentSelections[lid] = {
              ...(cur.rids ? { rids: cur.rids } : {}),
              ...(cur.rowIndices ? { rowIndices: cur.rowIndices } : {}),
              ...(cur.serverSelectionId ? { serverSelectionId: cur.serverSelectionId } : {}),
            }
          }
        }
        const res = await apiFetch(sessionUrl(sessionRef.current, '/webgis/select-spatial'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            layerIds: serverLayerIds,
            geometry: wgsPoly,
            mode: result.combineMode,
            currentSelections,
          }),
        })
        const body = res.ok ? (await res.json() as { ok?: boolean; results?: typeof serverResults }) : null
        if (body?.ok && Array.isArray(body.results)) {
          serverResults = body.results
        }
      } catch (err) {
        console.warn('[MapView] 空间选择后端查询失败', err)
      }
    }

    // 3) 统一合并写入多图层选中态 / 3) Merge results and write the multi-layer selection state
    if (result.combineMode === 'new') {
      // 先清空再写入本次全部可见图层命中结果 / Clear first, then write all visible-layer hits from this round
      const combined: LayerSelection[] = [...clientUpdates]
      for (const sr of serverResults) {
        const summary = layerMap.get(sr.layerId)
        combined.push({
          layerId: sr.layerId,
          layerName: sr.layerName || summary?.name || sr.layerId,
          ...(sr.rowIndices ? { rowIndices: sr.rowIndices } : {}),
          ...(sr.rids ? { rids: sr.rids } : {}),
          ...(sr.serverSelectionId ? { serverSelectionId: sr.serverSelectionId } : {}),
          totalCount: sr.totalCount,
          ...(sr.previewFeatures ? { previewFeatures: sr.previewFeatures } : {}),
          renderer: summary?.renderer ?? 'maplibre',
        })
      }
      mapSel.applyBatchSelection(combined, 'new')
    } else {
      if (clientUpdates.length > 0) {
        mapSel.applyBatchSelection(clientUpdates, result.combineMode)
      }
      for (const sr of serverResults) {
        const summary = layerMap.get(sr.layerId)
        mapSel.applyLayerSelection(
          {
            layerId: sr.layerId,
            layerName: sr.layerName || summary?.name || sr.layerId,
            ...(sr.rowIndices ? { rowIndices: sr.rowIndices } : {}),
            ...(sr.rids ? { rids: sr.rids } : {}),
            ...(sr.serverSelectionId ? { serverSelectionId: sr.serverSelectionId } : {}),
            totalCount: sr.totalCount,
            ...(sr.previewFeatures ? { previewFeatures: sr.previewFeatures } : {}),
            renderer: summary?.renderer ?? 'maplibre',
          },
          { combineMode: result.combineMode, alreadyCombined: true },
        )
      }
    }

    const firstHit = [...clientUpdates, ...serverResults].find((x) => x.totalCount > 0)
    if (firstHit) {
      openSelectionDrawer(firstHit.layerId)
    }
  }

  /** 结束态：清除当次测量图形、关闭结果面板并恢复默认平移鼠标态。 / End state: clear the current measurement geometry, close the result panel, and restore the default pan mouse mode. */
  const handleEndMeasure = (): void => {
    measure.end()
    mapSel.setMode('pan')
  }

  /** 模式切换（与测距工具严格互斥）。 / Mode switch (strictly mutually exclusive with the measure tool). */
  const handleModeChange = (next: MapInteractionMode): void => {
    if (next !== 'pan') {
      if (measure.measuring || measure.measureDone) measure.end()
      popupRef.current?.remove()
      popupRef.current = null
      markerRef.current?.remove()
      markerRef.current = null
      // 亮蓝高亮仅属于 Pan 点选/属性表行点选；切到选择工具即清除 / Bright highlight belongs to pan picks / table row clicks only; clear when switching to selection tools
      clearFocusHighlight()
    }
    mapSel.setMode(next)
  }

  /** 清空所有图层的选中要素并恢复默认平移，同时清理后端大表选择令牌与底部浮窗。 / Clear selections across all layers and restore default pan, also clearing backend large-table selection tokens and the bottom drawer. */
  const handleClearSelection = (): void => {
    mapSel.clearSelection({
      resetMode: true,
      onClearTokens: (serverSelectionIds) => {
        void apiFetch(sessionUrl(sessionRef.current, '/webgis/select-clear'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ serverSelectionIds }),
        }).catch(() => {})
      },
    })
    // 选择视图下由上面的选中清零副作用自动收起；图层属性表视图下保持打开 / Selection view closes via the empty-selection effect above; layer attribute table view stays open
    const m = mapRef.current
    if (m) {
      try { clearMapSelection(m) } catch { /* 忽略 / ignore */ }
    }
    clearFocusHighlight()
    deckRef.current?.clearSelection()
  }

  /** 单图层属性表工具栏「清除选中」：仅移除该图层选中要素，其他图层选中与高亮保持不变；清空后若无剩余选中则恢复平移。 / Per-layer attribute-table toolbar "Clear Selection": remove only this layer's selected features while keeping other layers' selections/highlights; restore pan when no selections remain. */
  const handleClearLayerSelection = (layerId: string): void => {
    clearFocusHighlight()
    mapSel.clearLayerSelection(layerId, {
      resetMode: true,
      onClearTokens: (serverSelectionIds) => {
        void apiFetch(sessionUrl(sessionRef.current, '/webgis/select-clear'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ serverSelectionIds, layerIds: [layerId] }),
        }).catch(() => {})
      },
    })
  }

  /** 属性表顶部「全部取消」：清空所有图层选中；若当前为「所选要素」视图则切到图层属性表并保持浮窗打开。 / Attribute-table header "Deselect All": clear all selections; switch a selection-view drawer to layer view and keep it open. */
  const handleDrawerDeselectAll = (): void => {
    const fromSelection = bottomSourceRef.current === 'selection'
    handleClearSelection()
    if (fromSelection) {
      setBottomSource('layer')
      setBottomOpenSeq((n) => n + 1)
      setBottomDrawerOpen(true)
    }
  }

  /** 缩放到选中要素（可限定单个图层，缺省缩放至全部选中要素）。 / Zoom to selected features (optionally limited to one layer; defaults to all selected features). */
  const handleZoomToSelection = (onlyLayerId?: string): void => {
    const map = mapRef.current
    if (!map) return
    const feats: Feature[] = []
    for (const sel of Object.values(mapSel.selectionRef.current.byLayer)) {
      if (onlyLayerId && sel.layerId !== onlyLayerId) continue
      if (sel.rowIndices && sel.rowIndices.length > 0) {
        const src = dataCache.current[sel.layerId] ?? renderCache.current[sel.layerId]
        if (src) {
          // 经定义查询过滤的缓存里数组下标不等于行号，按原始行号查找 / In caches filtered by a definition query, array indexes differ from row numbers; look up by the original row number
          const rowFeat = rowLookupOf(src)
          for (const idx of sel.rowIndices) {
            const f = rowFeat(idx)
            if (f?.geometry) feats.push(f)
          }
          continue
        }
      }
      if (sel.previewFeatures) {
        for (const f of sel.previewFeatures) {
          if (f?.geometry) feats.push(f)
        }
      }
    }
    if (feats.length === 0) return
    const fc: FeatureCollection = { type: 'FeatureCollection', features: feats }
    const displayed = isGcj02Ref.current ? transformGeoJsonCoords(fc, wgs84ToGcj02) : fc
    fitToGeoJSON(map, displayed)
  }

  /** 属性表逐行点选的亮蓝高亮（与 Pan 左键点选同款，仅作用于当前行要素，不写入持久选中集）。 / Bright-blue focus highlight for attribute-table row clicks (same style as pan left-click picks; does not mutate persistent selection). */
  const applyFeatureFocusHighlight = (layerId: string, feature: Feature): void => {
    const map = mapRef.current
    if (!map || !feature?.geometry) return
    const summary = lastLayersRef.current.find((l) => l.id === layerId)
    const isDeck = summary?.renderer === 'deck'
    const isArrow = isDeck && summary?.dataFormat === 'arrow'
    // Arrow 层保持原始 WGS-84 显示；MapLibre 与 deck GeoJSON 层随底图显示坐标系（GCJ-02 / WGS-84） / Arrow layers keep raw WGS-84 display; MapLibre & deck GeoJSON layers follow the basemap display CRS
    const geom = isArrow ? feature.geometry : projectWgsGeometryForHighlight(feature.geometry)
    clearFocusHighlight()
    if (isDeck) {
      deckRef.current?.setFocusSelection(geom)
    } else {
      try { setMapBrightSelection(map, geom) } catch { /* 样式未就绪：忽略 / style not ready: ignore */ }
    }
  }

  /** 单击底部属性表某一行：将地图中心平移到该要素（保持当前缩放级别）并显示亮蓝高亮边框。 / Single-click a row in the bottom attribute table: pan the map center to the feature (without changing zoom) and show the bright-blue outline highlight. */
  const handlePanToFeature = (layerId: string, feature: Feature): void => {
    const map = mapRef.current
    if (!map || !feature?.geometry) return
    applyFeatureFocusHighlight(layerId, feature)
    const fc: FeatureCollection = { type: 'FeatureCollection', features: [feature] }
    const displayed = isGcj02Ref.current ? transformGeoJsonCoords(fc, wgs84ToGcj02) : fc
    const bbox = computeSelectionBbox(displayed)
    if (!bbox) return
    const [west, south, east, north] = bbox
    map.panTo([(west + east) / 2, (south + north) / 2], { duration: 500 })
  }

  /** 双击底部属性表某一行：缩放到该要素（点要素飞至合适缩放，线/面 fitBounds），并显示亮蓝高亮边框。 / Double-click a row in the bottom attribute table: zoom to that feature (flyTo for points, fitBounds for lines/polygons) and show the bright-blue outline highlight. */
  const handleZoomToFeature = (layerId: string, feature: Feature): void => {
    const map = mapRef.current
    if (!map || !feature?.geometry) return
    applyFeatureFocusHighlight(layerId, feature)
    const fc: FeatureCollection = { type: 'FeatureCollection', features: [feature] }
    const displayed = isGcj02Ref.current ? transformGeoJsonCoords(fc, wgs84ToGcj02) : fc
    fitToGeoJSON(map, displayed)
  }

  /** 按属性选择应用成功：更新选中态并自动打开底部属性表展示结果。 / Select-by-attribute applied successfully: update the selection state and auto-open the bottom attribute table with the results. */
  const handleAttrSelectApplied = (res: SelectByAttrResult): void => {
    // 按属性选择使用持久选中（深蓝），先清掉 Pan 点选/行点选遗留的亮蓝高亮 / Attribute selection uses persistent (dark-blue) highlight; clear any bright focus highlight first
    clearFocusHighlight()
    const summary = lastLayersRef.current.find((l) => l.id === res.layerId)
    mapSel.applyLayerSelection(
      {
        layerId: res.layerId,
        layerName: res.layerName,
        ...(res.rowIndices ? { rowIndices: res.rowIndices } : {}),
        ...(res.rids ? { rids: res.rids } : {}),
        ...(res.serverSelectionId ? { serverSelectionId: res.serverSelectionId } : {}),
        totalCount: res.totalCount,
        ...(res.previewFeatures ? { previewFeatures: res.previewFeatures } : {}),
        renderer: summary?.renderer ?? 'maplibre',
      },
      { combineMode: res.selectionType, alreadyCombined: true },
    )
    setBottomSource('selection')
    setBottomLayerId(res.layerId)
    setBottomOpenSeq((n) => n + 1)
    setBottomDrawerOpen(true)
  }

  /** 点击底部坐标条「所选要素」：弹出属性表；selection 视图下再次点击关闭，图层属性表视图下切换到选中要素视图。 / Bottom status-bar "Selected features": open the attribute table; toggles closed in selection view, switches a layer-attribute view to selection view while selections exist.
   */
  const handleOpenSelectionTable = (): void => {
    if (bottomDrawerOpen && bottomSourceRef.current === 'selection') {
      setBottomDrawerOpen(false)
      return
    }
    setBottomSource('selection')
    setBottomLayerId(null)
    setBottomOpenSeq((n) => n + 1)
    setBottomDrawerOpen(true)
  }

  const getCachedFeatures = useCallback(
    (lid: string) => dataCache.current[lid]?.features ?? null,
    [],
  )

  /** 解析属性表行几何：优先全量属性缓存，其次渲染轻量缓存（轻量层/远端分页行无行属性缓存时仍可平移/缩放定位）。 / Resolve a table row's geometry: prefer full data cache, then render-light cache so light/remote paginated rows can still be panned/zoomed to. */
  const getRowFeature = useCallback((lid: string, rowIndex: number): Feature | null => {
    // 行号可能是原始行号/__rid（DuckDB 图层与定义查询过滤后的缓存带 __i），优先按 __i 查表；未带 __i 的缓存按数组下标回退。
    // Row ids may be original row numbers / __rid (DuckDB layers and definition-query filtered caches carry __i); look up by __i first, falling back to array index for caches without __i.
    const hits = (fc: FeatureCollection | undefined): Feature | null => {
      if (!fc) return null
      const byRow = rowLookupOf(fc)
      const f = byRow(rowIndex) ?? fc.features[rowIndex]
      return f ?? null
    }
    const full = hits(dataCache.current[lid])
    if (full) return full
    const lightFc = renderCache.current[lid]
    if (!lightFc) return null
    // 轻量缓存仅在完整覆盖该层可见要素时才可信任 __i 映射（超过渲染阈值时后端只返回抽样，__i 不是 __rid）
    // Trust __i mapping in the light cache only when it fully covers the layer's visible features (above the render threshold the server returns a sample whose __i is not __rid)
    const summary = lastLayersRef.current.find((l) => l.id === lid)
    const visibleCount = summary ? (summary.filteredCount ?? summary.totalCount ?? summary.featureCount) : undefined
    if (visibleCount === undefined || lightFc.features.length === visibleCount) {
      return hits(lightFc)
    }
    return lightFc.features[rowIndex] ?? null
  }, [])

  /** 导出要素完成：预填 `所选空间要素已导出：{图层名}_export.geojson` 到对话输入框，提示并按是否上图决定是否刷新图层列表。 / Export features finished: prefill `Selected spatial features exported: {layerName}_export.geojson` in the chat composer, notify, and refresh the layer list only when layers were added to the map. */
  const handleFeaturesExported = (files: ExportedFeatureFile[]): void => {
    if (files.length === 0) return
    const sep = uiIsEn() ? ', ' : '、'
    const names = files.map((f) => f.fileName).join(sep)
    const msg = uiText(`所选空间要素已导出：${names}`, `Selected spatial features exported: ${names}`)
    prefillComposerDraft(sessionRef.current, msg)
    const addedToMap = files.some((f) => Boolean(f.newLayerId))
    showFileEntryToast('ok', addedToMap
      ? uiText(`${msg}（已作为新图层加载）`, `${msg} (loaded as a new layer)`)
      : uiText(`${msg}（已保存到工作区）`, `${msg} (saved to workspace)`), 5000)
    if (addedToMap) {
      // 立即触发一次轮询，使新导出的 GeoJSON 图层马上呈现在地图与图层面板中 / Trigger a poll immediately so the newly exported GeoJSON layer shows up on the map and in the layer panel right away
      pollFpRef.current = ''
      void pollNowRef.current?.()
    }
  }

  // 轮询状态：数据集 + 导航意图 / Polling state: datasets + navigation intent
  useEffect(() => {
    let cancelled = false
    let inFlight = false

    const loadDataset = async (map: MapLibreMap, fit = true): Promise<void> => {
      const res = await apiFetch(sessionUrl(sessionRef.current, '/webgis/dataset'), { cache: 'no-store' })
      if (!res.ok) throw new Error('dataset fetch failed')
      const geojson = (await res.json()) as FeatureCollection
      // 缓存进 dataCache（始终存纯净 WGS-84）：dataset 切底图或切 plane/hex 时按当前 CRS 动态投影 / Cache in dataCache (always pure WGS-84): reproject dynamically per current CRS when the dataset switches basemap or plane/hex mode
      dataCache.current.dataset = geojson
      const projected = isGcj02Ref.current ? transformGeoJsonCoords(geojson, wgs84ToGcj02) : geojson
      const displayed: FeatureCollection = {
        ...projected,
        features: projected.features.map((f, idx) => ({
          ...f,
          properties: { ...(f.properties ?? {}), [RENDER_ROW_KEY]: idx, [RENDER_LAYER_KEY]: 'dataset' },
        })),
      }
      const source = map.getSource('data') as GeoJSONSource | undefined
      if (source) source.setData(displayed)
      if (fit) fitToGeoJSON(map, displayed)
    }


    // 换底图（setStyle）后：样式 load 时把数据图层补挂回来——data-points、叠加服务、结果图层。 / After a basemap switch (setStyle): on style load, reattach data layers — data-points, overlay services, and result layers.
    const mountMap = mapRef.current
    if (mountMap) {
      mountMap.on('style.load', () => {
        void rebuildAfterStyleLoad(mountMap).then(() => {
          const hl = sqlHighlightRef.current
          if (!hl) return
          try {
            const displayed = isGcj02Ref.current ? transformGeoJsonCoords(hl, wgs84ToGcj02) : hl
            setSqlStudioHighlight(mountMap, displayed)
          } catch { /* 样式未就绪：忽略 */ }
        })
      })
    }
    // ⚠️ 底图切换的 setStyle 已统一带 { diff: false } 强制整样式重建（见 applyBaseMap），会触发 style.load。 / ⚠️ Basemap switch setStyle always uses { diff: false } to force a full style rebuild (see applyBaseMap), which fires style.load.
    // 兜底：万一有别的路径以 diff 方式换样式（diff 不触发 style.load 且可能丢自定义层/源）， / Fallback: if some other path switches styles with diff (diff does not fire style.load and may drop custom layers/sources),
    // styledata 触发时若我们的 data-points 层被清掉且本地还有图层记录，强制重建。 / then on styledata, if our data-points layer was removed and local layer records remain, force a rebuild.
    if (mountMap) mountMap.on('styledata', () => {
      if (mountMap.getLayer('data-points') == null && Object.keys(gisSeen.current).length > 0) {
        void rebuildAfterStyleLoad(mountMap)
      }
    })

    // 图层同步器（从本组件拆出，ref 原样注入；见 layer-sync.ts）。 / Layer synchronizer (split out of this component; refs injected as-is; see layer-sync.ts).
    const layerSync = createLayerSync({
      gisSeen, dataCache, renderCache, clusterLayerIds, styleRebuildPending, datasetSeen,
      overlaysRef, deckRef, mapRef, sessionRef,
      ensureDeck: ensureDeckForMap,
      restoreMeasure: () => measure.restoreIfActive(),
      restoreSelection: () => syncSelectionHighlightRef.current(),
      loadDataset,
      lastLayersRef,
      isGcj02Ref,
    })
    layerSyncRef.current = layerSync
    const syncLayers = async (map: MapLibreMap, summaries: LayerSummary[], force = false): Promise<void> => {
      await layerSync.syncLayers(map, summaries, force)
    }
    const rebuildAfterStyleLoad = (map: MapLibreMap): Promise<void> => layerSync.rebuildAfterStyleLoad(map)
    // 引导自述：轮询循环起来了、以及它**实际请求的 URL**。 / Startup self-report: the polling loop started, and the URL it **actually requests**.
    // 若这行出现而 host 侧仍报 lastClientPollAt=null，说明请求没到达 /webgis/state 路由 / If this line appears while host still reports lastClientPollAt=null, requests are not reaching the /webgis/state route
    // （会话 id / 端口 / 路径不匹配），而不是客户端没挂载——两者处置完全不同。 / (session id / port / path mismatch) rather than the client not being mounted — different remedies.
    console.info('[webgis] MapView polling:', sessionUrl(sessionRef.current, '/webgis/state'))
    // 会话 id 缺失 = 致命且**静默**：客户端会落到 host 的 anon 桶，而工具用 exec.agent.id 那个桶， / Missing session id is fatal and **silent**: the client falls into host's anon bucket while tools use exec.agent.id's bucket,
    // 两个桶互不相通 → 所有「等客户端回传」的工具（get_pick / export_basemap / export_map）全部超时， / The two buckets are isolated -> every tool that waits for a client round-trip (get_pick / export_basemap / export_map) times out,
    // 且 host 侧只看到"客户端从未拉取过状态"，完全指不到真正的原因。所以这里必须响亮地报出来。 / and host only sees "client never fetched state" and cannot identify the real cause. So report it loudly here.
    if (!sessionRef.current) {
      console.error('[webgis] 会话 id 缺失：客户端与工具将落在不同的状态桶，所有"等客户端回传"的工具都会超时。'
        + '根因在 GisSurface 拿不到当前会话 id（见该文件里 useSessions 的窄选择器注释）。')
    }
    let consecutivePollFailures = 0
    let wasDisconnected = false
    let lastInstanceId: string | null = null
    let sessionTerminated = false
    const poll = async (): Promise<void> => {
      if (inFlight || sessionTerminated) return
      inFlight = true
      try {
        const res = await apiFetch(sessionUrl(sessionRef.current, '/webgis/state'), {
          cache: 'no-store',
          ...(sessionCwdRef.current ? { headers: { 'x-webgis-cwd': sessionCwdRef.current } } : {}),
        })
        if (!res.ok) {
          if (res.status === 404) {
            try {
              const errBody = (await res.json()) as {
                code?: string
                activeSessionId?: string | null
                instanceId?: string | null
                requestedSessionId?: string | null
                resumableSnapshot?: boolean
              }
              if (errBody?.code === 'SESSION_MISMATCH') {
                sessionTerminated = true
                eventSource?.close()
                hostBridgeRef.current?.onConnectionStateChange?.('disconnected')
                setSessionMismatch({
                  activeSessionId: errBody.activeSessionId ?? null,
                  instanceId: errBody.instanceId ?? null,
                  requestedSessionId: errBody.requestedSessionId ?? sessionRef.current ?? null,
                  resumableSnapshot: Boolean(errBody.resumableSnapshot),
                  resuming: false,
                  resumeError: null,
                })
                return
              }
            } catch { /* non-JSON 404 */ }
          }
          consecutivePollFailures += 1
          hostBridgeRef.current?.onConnectionStateChange?.(consecutivePollFailures >= 3 ? 'disconnected' : 'reconnecting')
          if (consecutivePollFailures >= 3) wasDisconnected = true
          return
        }
        const st = (await res.json()) as StateResponse & { instanceId?: string | null; layersRev?: number }
        if (cancelled) return
        if (typeof st.layersRev === 'number') {
          setKnownLayersRev(sessionRef.current, st.layersRev)
        }
        if (typeof st.instanceId === 'string' && st.instanceId) {
          if (lastInstanceId && lastInstanceId !== st.instanceId) {
            // 检测到后端进程重启（同端口新实例）：清空本地状态指纹强制全量重同步
            pollFpRef.current = ''
            showFileEntryToast('ok', uiText('后端工作台已重启，已重新同步最新地图状态', 'The backend workbench restarted; the latest map state has been resynced'), 4000)
          }
          lastInstanceId = st.instanceId
        }
        if (consecutivePollFailures > 0 || wasDisconnected) {
          consecutivePollFailures = 0
          // 服务重启恢复后清空指纹，强制全量同步最新会话状态
          if (wasDisconnected) {
            wasDisconnected = false
            pollFpRef.current = ''
          }
          hostBridgeRef.current?.onConnectionStateChange?.('connected')
        }
        const map = mapRef.current
        if (!map) return

        // AI 出图请求（webgis_export_map）：见新 seq → 预填出图弹窗并打开（用户确认后导出回传）。 / AI export request (webgis_export_map): on a new seq, prefill and open the export dialog (export and report back after user confirmation).
        if (st.exportRequest && st.exportRequest.seq !== lastExportSeq.current) {
          lastExportSeq.current = st.exportRequest.seq
          const p = st.exportRequest.params
          openExport(p ? { ...p, seq: st.exportRequest.seq } : { seq: st.exportRequest.seq })
        }

        // AI 底图要素导出（webgis_export_basemap）：见新 seq → 按当前视窗从矢量瓦片提取并回传。 / AI basemap feature export (webgis_export_basemap): on a new seq, extract from vector tiles in the current viewport and report back.
        // 纯内存读取，无需用户确认，也就没有弹窗。 / Pure in-memory read, no user confirmation needed, so no dialog.
        // AI 工具导入其它会话的工程：把「引用原会话」预填到输入框（用户确认后自己发送）。 / AI tool importing another session's project: prefill the "reference original session" input (the user confirms and sends it).
        if (st.referencePrompt && st.referencePrompt.seq !== lastReferenceSeq.current) {
          lastReferenceSeq.current = st.referencePrompt.seq
          const ok = prefillComposerDraft(sessionRef.current, st.referencePrompt.text)
          showFileEntryToast(ok ? 'ok' : 'fail', t(ok ? 'project.referencePrefilled' : 'project.referencePrefillFailed'), 5000)
        }

        if (st.basemapRequest && st.basemapRequest.seq !== lastBasemapSeq.current) {
          lastBasemapSeq.current = st.basemapRequest.seq
          void runBasemapExtract(map, st.basemapRequest)
        }

        stBaseTileUrlRef.current = st.baseTileUrl
        setHostBaseTileUrl((prev) => (prev === st.baseTileUrl ? prev : st.baseTileUrl))
        stTiandituKeyRef.current = st.tiandituKey ?? ''
        stCartoKeyRef.current = st.cartoKey ?? ''
        if (typeof st.renderConfig?.sampleThreshold === 'number') {
          stRenderThresholdRef.current = st.renderConfig.sampleThreshold
          deckRef.current?.setSampleThreshold(st.renderConfig.sampleThreshold)
        }
        // 状态没变 → 整轮跳过（图层同步/导航/捕获全由状态驱动，相同就没有可做的工作）。 / State unchanged -> skip the whole round (layer sync/navigation/capture are state-driven, so there is nothing to do).
        // 长时间挂机时每 1s 轮询只做一次 JSON 序列化比较，不再触发 syncLayers/重渲染/重复请求处理， / During long idle periods, each 1s poll does only one JSON serialization comparison, without syncLayers/rerender/repeated request handling,
        // 内存与 CPU 几乎零开销；SSE `sync` 消息只在状态真变化时才推，那时 fp 才会变。 / so memory and CPU cost is near zero; SSE `sync` messages are pushed only on real state changes, when the fingerprint changes.
        const services = st.tiandituServices ?? { vector: true, imagery: true }
        const bmFp = st.basemap ? { seq: st.basemap.seq, id: st.basemap.id, src: st.basemap.source } : null
        const t3Keys = st.tile3dKeys ?? { cesiumIonToken: '', googleMapsApiKey: '' }
        const fp = JSON.stringify({
          b: st.baseTileUrl,
          tk: st.tiandituKey,
          ck: st.cartoKey ?? '',
          ts: services,
          t3k: t3Keys,
          hp: st.htmlPanesSeq ?? 0,
          bm: bmFp,
          ds: st.dataset,
          nav: st.navigate,
          cap: st.capture,
          ls: st.layers,
          lg: st.layerGroups ?? [],
          lc: st.layerClipboard ?? null,
          // 工作区地图元信息与自动保存状态必须参与指纹，否则仅有状态变化时轮询会跳过更新
          mn: st.mapName ?? null,
          pb: st.projectBound ?? false,
          pf: st.projectFormat ?? null,
          pp: st.projectPath ?? null,
          as: st.autoSave ?? null,
        })
        if (fp === pollFpRef.current) return
        pollFpRef.current = fp
        // 同步 3D Tiles 密钥与 HTML 分屏窗格列表 / Sync the 3D Tiles key and the HTML split-view pane list
        tile3dKeysRef.current = t3Keys
        tile3dRef.current?.setKeys(t3Keys)
        if (Array.isArray(st.htmlPanes)) {
          iframePanesStore.syncFromServer(st.htmlPanes, st.htmlPanesSeq ?? 0, st.htmlPaneFocusId ?? null)
        }
        // 密钥 / 服务选择变更（插件配置改动）→ 切换器可用性重渲染。 / Key / service selection changed (plugin config edit) -> rerender switcher availability.
        setTiandituKey((prev) => (prev === stTiandituKeyRef.current ? prev : stTiandituKeyRef.current))
        setCartoKey((prev) => (prev === stCartoKeyRef.current ? prev : stCartoKeyRef.current))
        setTiandituServices((prev) => (
          prev.vector === services.vector && prev.imagery === services.imagery ? prev : services
        ))
        // 提前同步最新图层列表到 lastLayersRef：若下方切换工程底图触发异步 style.load → rebuildAfterStyleLoad， / Sync the latest layer list to lastLayersRef early: if switching the project basemap below triggers async style.load -> rebuildAfterStyleLoad,
        // 能立刻拿到本轮新图层列表而不会误用旧图层重建。 / it can use this round's new layer list immediately instead of rebuilding with stale layers.
        if (st.layers) lastLayersRef.current = st.layers
        // 新打开的 DuckMap 首次拉到状态时，锁定并应用当前激活的基础底图方案（第 1 项可用服务作为初始底图）。
        // 若用户未切换自定义方案（id === 'default'）且处于海外/英文环境，则保留全球零 Key 默认底图方案（OpenFreeMap Liberty）。
        if (!schemeAppliedRef.current && st.basemapScheme && Array.isArray(st.basemapScheme.maps) && st.basemapScheme.maps.length > 0) {
          schemeAppliedRef.current = true
          const curLang = tRef.current('meta.lang')
          const activeSchemeId = st.basemapScheme.id
          let effectiveSchemeId = activeSchemeId
          let sMaps = st.basemapScheme.maps
          // 预设方案（中文 / 英文）首次随语言切换；一旦本地记录了当前语言，就尊重用户在设置中的手动选择。 / Preset schemes follow language on first use, then respect explicit selection in Settings.
          if (isPresetSchemeId(activeSchemeId)) {
            let prevLang: string | null = null
            try { prevLang = window.localStorage.getItem('duckmap:basemapLang') } catch { /* ignore */ }
            if (prevLang !== curLang) {
              effectiveSchemeId = isGlobalLocale(curLang) ? GLOBAL_SCHEME_ID : DEFAULT_SCHEME_ID
              sMaps = baseMapsForLocale(curLang)
              void apiFetch(sessionUrl(sessionRef.current, '/webgis/basemap-schemes/activate'), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: effectiveSchemeId }),
              }).catch(() => {})
            }
          }
          try { window.localStorage.setItem('duckmap:basemapLang', curLang) } catch { /* ignore */ }
          setSchemeInfo({ id: effectiveSchemeId, maps: sMaps })
          const hasProjectBm = Boolean(st.basemap && st.basemap.source === 'project' && st.basemap.seq > lastProjectBasemapSeqRef.current)
          if (!hasProjectBm) {
            const firstUsable = sMaps.find((m) =>
              (!needsTiandituKey(m) || Boolean(stTiandituKeyRef.current))
              && (!needsCartoKey(m) || Boolean(stCartoKeyRef.current))) ?? sMaps[0]!
            if (firstUsable && firstUsable.id !== baseMapRef.current.id) {
              await applyBasemapDefRef.current(firstUsable, { syncToServer: false, compensateCamera: true })
            }
          }
        }
        // 工程底图自动还原：必须严格在 loadDataset / syncLayers / flyTo(navigate) 之前切换并更新 isGcj02Ref， / Project basemap auto-restore: must switch and update isGcj02Ref strictly before loadDataset / syncLayers / flyTo(navigate),
        // 避免图层与镜头先按旧坐标系落位导致偏差。 / Avoid layers and camera landing in the old CRS first, which would cause an offset.
        if (st.basemap && st.basemap.source === 'project' && st.basemap.seq > lastProjectBasemapSeqRef.current) {
          lastProjectBasemapSeqRef.current = st.basemap.seq
          const targetDef = resolveProjectBasemapDef(st.basemap, stTiandituKeyRef.current, stCartoKeyRef.current)
          await applyBasemapDefRef.current(targetDef, { syncToServer: false, compensateCamera: false })
        }
        // 仅默认底图才跟随 host 的 baseTileUrl 换瓦片；用户选了别的底图（Esri 影像/矢量样式）不被顶掉。 / Only the default basemap follows host's baseTileUrl for tiles; a user-selected basemap (Esri imagery/vector style) is not overridden.
        if (baseMapRef.current.id === 'default') {
          const baseSource = map.getSource('base') as RasterTileSource | undefined
          const tiles = baseSource?.tiles ?? []
          if (tiles.length > 0 && tiles[0] !== st.baseTileUrl) {
            baseSource?.setTiles([st.baseTileUrl])
          }
        }

        if (st.dataset && st.dataset.name !== datasetSeen.current) {
          datasetSeen.current = st.dataset.name
          try {
            await loadDataset(map)
          } catch {
            // 数据集加载失败忽略，下一轮重试 / Ignore dataset load failures and retry next round
          }
        } else if (!st.dataset && datasetSeen.current) {
          // 数据集被移除（layer-action remove）：清空 data-points 的要素，地图不再显示。 / Dataset removed (layer-action remove): clear data-points features so the map stops showing it.
          datasetSeen.current = ''
          delete dataCache.current.dataset
          const source = map.getSource('data') as GeoJSONSource | undefined
          if (source) source.setData(EMPTY_COLLECTION)
          // 清理 dataset 平面/蜂窝模式下残留的渲染层/源 / Clean up leftover render layers/sources from dataset plane/hex mode
          for (const suffix of ALL_RENDER_SUFFIXES) {
            const r = RID('dataset', suffix)
            if (map.getLayer(r)) map.removeLayer(r)
          }
          if (map.getSource(SRC('dataset'))) map.removeSource(SRC('dataset'))
          if (map.getSource(SRC_HEX('dataset'))) map.removeSource(SRC_HEX('dataset'))
          deckRef.current?.removeOut('dataset')
        }

        // 结果图层注册表同步（dataset 层由 data-points 处理；此处只渲染 result_* 层） / Result-layer registry sync (dataset layers are handled by data-points; only result_* layers are rendered here)
        // ⚠️ 底图样式整体替换兜底：setStyle 对已存在样式走 maplibre diff（不触发 style.load，也不一定触发 styledata）， / ⚠️ Basemap style replacement fallback: setStyle on an existing style uses MapLibre diff (no style.load, and not necessarily styledata),
        // 我们的自定义层/源会被清掉。只要「本地还有图层记录但 data-points 层已消失」即强制重建（每 1s poll 检查）。 / so our custom layers/sources are removed. Whenever local layer records remain but the data-points layer is gone, force a rebuild (checked every 1s poll).
        // 线/面数据集走 gis-dataset-* 层（非 data-points）——diff 后 data-points 可能仍在但 gis-dataset-line/fill 已丢， / Line/polygon datasets use gis-dataset-* layers (not data-points); after a diff, data-points may survive while gis-dataset-line/fill are lost,
        // 单独判缺失强制重建（deck 渲染走 raw 层不在此列，由 controller.syncLayers 恢复）。 / so check their absence separately and force a rebuild (deck rendering uses raw layers and is restored by controller.syncLayers).
        const dsSummary = (st.layers ?? []).find((l) => l.id === 'dataset')
        const dsKinds = dsSummary ? renderKinds(dsSummary.geometryTypes ?? []).filter((k) => k !== 'circle') : []
        const dsMissing = !!dsSummary && dsKinds.length > 0
          && dsSummary.renderer !== 'deck'
          && dsKinds.some((k) => !map.getLayer(RID('dataset', k)))
        if ((Object.keys(gisSeen.current).length > 0 && !map.getLayer('data-points')) || dsMissing) {
          await rebuildAfterStyleLoad(map)
        }
        if (st.layers) {
          await syncLayers(map, st.layers)
          // 按需加载与同步 Tile3DLayer（仅存在 tile3d 图层时才拉取 assets/tile3d.js） / Lazily load and sync Tile3DLayer (fetch assets/tile3d.js only when a tile3d layer exists)
          const hasTile3D = st.layers.some((l) => l.mode === 'tile3d')
          const hasLocalTile = st.layers.some((l) => l.mode === 'tile')
          if (hasTile3D) {
            const ctrl = await ensureTile3DForMap(map)
            ctrl?.setKeys(tile3dKeysRef.current)
            ctrl?.sync(st.layers)
          } else if (tile3dRef.current) {
            tile3dRef.current.sync([])
          }
          if (isGcj02Ref.current && (hasTile3D || hasLocalTile) && !warnedTile3dGcjRef.current) {
            warnedTile3dGcjRef.current = true
            showFileEntryToast('ok', tRef.current('tile3d.gcj02Warn'), 6500)
          }
          lastLayersRef.current = st.layers
          setLayers(st.layers)
        }
        if (Array.isArray(st.layerGroups)) setLayerGroups(st.layerGroups)
        if (typeof st.mapName === 'string' || st.mapName === null) setMapName(st.mapName)
        if (typeof st.projectBound === 'boolean') setProjectBound(st.projectBound)
        if (typeof st.projectFormat === 'string' || st.projectFormat === null) setProjectFormat(st.projectFormat as 'dmap' | 'dmapkg' | 'rgis' | 'rgispkg' | null)
        if (typeof st.projectPath === 'string' || st.projectPath === null) setProjectPath(st.projectPath)
        if (st.autoSave !== undefined) setAutoSave(st.autoSave ?? null)
        if (st.layerClipboard) setLayerClipboard(st.layerClipboard)

        // 叠加地图服务已并入「在线地图服务 → 自定义」，不再对所有地图全局常驻叠加（按需走「添加 ▸ 在线服务」）。 / Overlay map services are now unified under "Online map services -> Custom" and no longer globally overlaid; add them on demand via "Add > Online service".

        // 蜂窝热力图需俯视才见柱高：有可见蜂窝层 → 自动俯仰 60°；有可见 3D Tiles 时保留用户/三维视角不强制归零。 / Hex heatmaps need a tilted view to show bar height: when a visible hex layer exists, pitch to 60 degrees automatically; when visible 3D Tiles exist, keep the user/3D view instead of resetting.
        // 用 map.isMoving() 守卫，不打断 navigate / fitBounds 等飞行。 / Guard with map.isMoving() so flights such as navigate / fitBounds are not interrupted.
        const anyHexVisible = st.layers.some(
          (l) => l.visible && (l.mode ?? 'points') === 'hex' && l.geometryTypes.some((t) => t.includes('Point')),
        )
        const anyTile3DVisible = st.layers.some((l) => l.visible && l.mode === 'tile3d')
        if (!map.isMoving()) {
          const pitch = map.getPitch()
          if (anyHexVisible && pitch !== 60) map.setPitch(60, { duration: 500 })
          else if (!anyHexVisible && !anyTile3DVisible && pitch !== 0) map.setPitch(0, { duration: 500 })
        }

        if (st.navigate && st.navigate.id !== lastNavigateId.current) {
          lastNavigateId.current = st.navigate.id
          const zoom = st.navigate.zoom ?? Math.max(map.getZoom(), 5)
          const [navLng, navLat] = isGcj02Ref.current
            ? wgs84ToGcj02(st.navigate.lng, st.navigate.lat)
            : [st.navigate.lng, st.navigate.lat]
          map.flyTo({ center: [navLng, navLat], zoom, duration: 1200 })
        }

        // host 请求「捕获当前视图」 / Host requests "capture current view"
        if (st.capture && st.capture.seq !== lastCaptureSeq.current) {
          lastCaptureSeq.current = st.capture.seq
          if (map.isMoving()) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 3000)
              map.once('idle', () => { clearTimeout(timer); resolve() })
            })
          }
          const center = map.getCenter()
          const lng = center.lng
          const lat = center.lat
          const [wgsLng, wgsLat] = isGcj02Ref.current ? gcj02ToWgs84(lng, lat) : [lng, lat]
          closePopup()
          markerRef.current?.remove()
          markerRef.current = null
          const features = queryFeatures(map, map.project(center))
          recordPick(map, wgsLng, wgsLat, features, st.capture.seq, sessionRef.current, false, [lng, lat])
        }
      } catch {
        // 网络/解析错误记录连续失败次数，驱动顶栏重连状态点；下一轮自动重试 / Track consecutive poll failures for top-bar reconnect indicator; retry automatically next round
        consecutivePollFailures += 1
        hostBridgeRef.current?.onConnectionStateChange?.(consecutivePollFailures >= 3 ? 'disconnected' : 'reconnecting')
        if (consecutivePollFailures >= 3) wasDisconnected = true
      } finally {
        inFlight = false
      }
    }

    // SSE 状态推送订阅：host 写状态 → 即时触发一轮 poll（交互秒达，主通道）。 / SSE state-push subscription: host writes state -> trigger a poll immediately (instant interaction, the main channel).
    // 1s 心跳轮询只作掉线/SSE 不可用/配置项(baseTileUrl)变更的兜底（EventSource 断线自动重连； / The 1s heartbeat poll is only a fallback for disconnects, unavailable SSE, or baseTileUrl config changes (EventSource reconnects automatically;
    // 指纹短路让空转心跳几乎零成本）。切回前台立即补一轮，避免隐藏期被浏览器节流的更新滞后。 / the fingerprint short-circuit makes idle heartbeats nearly free). Refresh immediately when returning to foreground to avoid stale throttled updates.
    let eventSource: EventSource | null = null
    if (typeof EventSource !== 'undefined') {
      try {
        eventSource = new EventSource(sessionUrl(sessionRef.current, '/webgis/events'))
        // 服务端发送命名事件 `event: state`；同时保留 `message` 兜底兼容旧版未命名事件
        const onStateEvent = (ev: Event) => {
          try {
            const payload = JSON.parse((ev as MessageEvent).data as string) as { layersRev?: unknown }
            if (typeof payload?.layersRev === 'number') {
              setKnownLayersRev(sessionRef.current, payload.layersRev)
            }
          } catch { /* ignore */ }
          pollFpRef.current = ''
          void poll()
        }
        eventSource.addEventListener('state', onStateEvent)
        eventSource.addEventListener('message', onStateEvent)
        eventSource.addEventListener('plugins', () => {
          dispatchPluginsChangedEvent()
        })
        eventSource.addEventListener('ready', (ev) => {
          try {
            const payload = JSON.parse((ev as MessageEvent).data as string) as { instanceId?: string | null; layersRev?: unknown }
            if (typeof payload?.layersRev === 'number') {
              setKnownLayersRev(sessionRef.current, payload.layersRev)
            }
            if (payload.instanceId && lastInstanceId && payload.instanceId !== lastInstanceId) {
              pollFpRef.current = ''
              void poll()
            }
          } catch { /* ignore */ }
        })
        eventSource.addEventListener('session_closed', () => {
          sessionTerminated = true
          eventSource?.close()
          hostBridgeRef.current?.onConnectionStateChange?.('disconnected')
          showFileEntryToast('fail', uiText('当前地图会话已结束，请重新打开最新工作台链接', 'This map session has ended. Please reopen the latest workbench link.'), 6000)
        })
        eventSource.addEventListener('error', () => {
          if (sessionTerminated) return
          if (consecutivePollFailures >= 1) {
            hostBridgeRef.current?.onConnectionStateChange?.(consecutivePollFailures >= 3 ? 'disconnected' : 'reconnecting')
          }
        })
      } catch {
        eventSource = null
      }
    }
    const unsubscribeConflict = registerRevConflictHandler(sessionRef.current, () => {
      pollFpRef.current = ''
      void poll()
      showFileEntryToast('ok', uiText('图层状态刚被更新，已自动同步最新视图', 'Layer state was updated; the latest view has been synced automatically'), 3000)
    })
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void poll()
    }
    document.addEventListener('visibilitychange', onVisible)
    pollNowRef.current = poll
    const timer = setInterval(poll, 1000)
    poll()
    return () => {
      cancelled = true
      pollNowRef.current = null
      clearInterval(timer)
      unsubscribeConflict()
      clearKnownLayersRev(sessionRef.current)
      document.removeEventListener('visibilitychange', onVisible)
      eventSource?.close()
    }
  }, [])

  /** 进入状态条编辑态：用当前取整缩放与中心点作为初值。 / Enter status-bar edit mode with the current rounded zoom and center as initial values. */
  const startViewEdit = (): void => {
    if (!viewInfo) return
    setViewEditError(false)
    setViewEditor({
      zoom: viewInfo.zoom.toFixed(1),
      lng: String(Number(viewInfo.lng.toFixed(6))),
      lat: String(Number(viewInfo.lat.toFixed(6))),
    })
  }

  const cancelViewEdit = (): void => {
    setViewEditor(null)
    setViewEditError(false)
  }

  /** 回车应用：缩放取整 + 1–22 钳制，经纬度作为 WGS-84 中心点（高德底图内部转 GCJ-02）。 / Apply on Enter: zoom rounded and clamped to 1-22; lng/lat become the WGS-84 center (converted to GCJ-02 internally under Amap). */
  const applyViewEdit = (): void => {
    if (!viewEditor) return
    const parsed = parseViewportInput(viewEditor)
    if (!parsed) {
      setViewEditError(true)
      return
    }
    const map = mapRef.current
    if (map) {
      const [lng, lat] = isGcj02Ref.current ? wgs84ToGcj02(parsed.lng, parsed.lat) : [parsed.lng, parsed.lat]
      map.jumpTo({ center: [lng, lat], zoom: parsed.zoom })
    }
    cancelViewEdit()
  }

  const onViewEditKey = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      e.preventDefault()
      applyViewEdit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      cancelViewEdit()
    }
  }

  const mapViewClass = `${styles.mapView}${sqlStudioMode === 'half' ? ` ${styles.mapViewStudioHalf ?? ''}` : ''}`
  const mapWorkspaceClass = `${styles.mapWorkspace} ${
    hasIframeDock && iframeSnap.dock === 'bottom' ? styles.mapViewSplitBottom : styles.mapViewSplitRight
  }`

  /** 底部工具栏最左侧的底图切换入口。 / Basemap switcher entry at the far left of the bottom toolbar. */
  const basemapSwitcherNode = (
    <BasemapSwitcher
      baseMap={baseMap}
      maps={schemeInfo.maps}
      schemeId={schemeInfo.id}
      tiandituKey={tiandituKey}
      cartoKey={cartoKey}
      tiandituServices={tiandituServices}
      defaultCustom={hostBaseTileUrl !== '' && !/autonavi\.com|amap\.com/i.test(hostBaseTileUrl)}
      onSwitch={async (def) => {
        await applyBasemapDef(def, { syncToServer: true, compensateCamera: true })
      }}
      t={t}
    />
  )

  return (
    <div className={mapViewClass}>
      <div className={mapWorkspaceClass}>
      <div
        className={`${styles.mapStage}${sqlStudioMode === 'half' ? ` ${styles.mapStageStudioHalf ?? ''}` : ''}`}
        data-fallback-topbar={topbarMenuSlot ? undefined : 'true'}
      >
      <div
        ref={containerRef}
        className={`${styles.mapViewCanvas}${compareState ? ` ${styles.mapViewCanvasHidden}` : ''}`}
      />
      {sessionMismatch && (
        <div
          role="alert"
          style={{
            position: 'absolute',
            top: 'calc(var(--dm-map-top-inset, 0px) + 12px)',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 48,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '8px 12px',
            borderRadius: 8,
            background: 'var(--dm-panel-bg-strong)',
            border: '1px solid var(--dm-amber-border)',
            color: 'var(--dm-text-strong)',
            boxShadow: 'var(--dm-shadow)',
            fontSize: 12.5,
            maxWidth: 'calc(100% - 24px)',
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontWeight: 500 }}>{t('workbench.sessionMismatchTitle')}</span>
          {sessionMismatch.resumableSnapshot && sessionMismatch.requestedSessionId && (
            <button
              type="button"
              disabled={Boolean(sessionMismatch.resuming)}
              onClick={() => void restoreRequestedSession()}
              style={{
                padding: '4px 10px',
                borderRadius: 5,
                border: 'none',
                background: 'var(--dm-accent-bg)',
                color: 'var(--dm-on-accent, #ffffff)',
                fontWeight: 600,
                fontSize: 12,
                cursor: sessionMismatch.resuming ? 'default' : 'pointer',
                opacity: sessionMismatch.resuming ? 0.7 : 1,
              }}
            >
              {sessionMismatch.resuming
                ? t('workbench.sessionMismatchRestoring')
                : t('workbench.sessionMismatchRestore')}
            </button>
          )}
          {sessionMismatch.activeSessionId && (
            <button
              type="button"
              onClick={() => {
                if (typeof window === 'undefined' || !sessionMismatch.activeSessionId) return
                const u = new URL(window.location.href)
                u.searchParams.set('session', sessionMismatch.activeSessionId)
                u.searchParams.delete('cwd')
                window.location.assign(u.toString())
              }}
              style={{
                padding: '4px 10px',
                borderRadius: 5,
                border: sessionMismatch.resumableSnapshot && sessionMismatch.requestedSessionId
                  ? '1px solid var(--dm-border)'
                  : 'none',
                background: sessionMismatch.resumableSnapshot && sessionMismatch.requestedSessionId
                  ? 'transparent'
                  : 'var(--dm-accent-bg)',
                color: sessionMismatch.resumableSnapshot && sessionMismatch.requestedSessionId
                  ? 'var(--dm-text-strong)'
                  : 'var(--dm-on-accent, #ffffff)',
                fontWeight: 600,
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              {t('workbench.sessionMismatchConnectActive')}
            </button>
          )}
          {sessionMismatch.resumeError && (
            <span style={{ flexBasis: '100%', color: 'var(--dm-danger, #d33)', fontSize: 12 }}>
              {sessionMismatch.resumeError}
            </span>
          )}
        </div>
      )}
      {compareState && (
        <CompareView
          ref={compareViewRef}
          sessionId={sessionId}
          layers={layers}
          leftIds={compareState.leftIds}
          rightIds={compareState.rightIds}
          showBasemap={compareState.showBasemap}
          baseMap={baseMap}
          baseTileUrl={hostBaseTileUrl}
          tiandituKey={tiandituKey}
          cartoKey={cartoKey}
          initialView={compareState.initialView}
          t={t}
          onEditSelection={() => setCompareModalOpen(true)}
          onExit={exitCompare}
          onToggleBasemap={(show) => setCompareState((prev) => (prev ? { ...prev, showBasemap: show } : prev))}
          showLegend={compareState.showLegend}
          exportLegend={Boolean(compareState.showLegend && compareState.exportLegend)}
          onToggleLegend={(next) => setCompareState((prev) => (prev ? { ...prev, showLegend: next, exportLegend: next ? prev.exportLegend : false } : prev))}
          onCameraSync={syncMainMapCamera}
          mode={compareState.mode}
          syncView={compareState.syncView}
          leftBaseMap={compareState.leftBaseMapId ? schemeInfo.maps.find((m) => m.id === compareState.leftBaseMapId) : undefined}
          rightBaseMap={compareState.rightBaseMapId ? schemeInfo.maps.find((m) => m.id === compareState.rightBaseMapId) : undefined}
          baseMaps={schemeInfo.maps}
          leftBaseMapId={compareState.leftBaseMapId}
          rightBaseMapId={compareState.rightBaseMapId}
          allowDeck
          onChangeMode={(nextMode) => setCompareState((prev) => (prev ? { ...prev, mode: nextMode, syncView: effectiveCompareSyncView(nextMode, prev.syncView) } : prev))}
          onChangeSyncView={(nextSync) => setCompareState((prev) => (prev ? { ...prev, syncView: effectiveCompareSyncView(prev.mode, nextSync) } : prev))}
          onChangeSideBaseMap={(side, id) => setCompareState((prev) => (prev ? (side === 'left' ? { ...prev, leftBaseMapId: id } : { ...prev, rightBaseMapId: id }) : prev))}
          onQuickExport={(action) => void runQuick(action)}
          layerPanelOpen={layerPanelOpen}
        />
      )}
      {!compareState && (
        <MapLegendOverlay
          rows={legendRows}
          t={t}
          corner={legendPrefs.corner}
          collapsed={legendPrefs.collapsed}
          onCornerChange={legendPrefs.setCorner}
          onCollapsedChange={legendPrefs.setCollapsed}
          styleDrawerOpen={messagesOpen}
          bottomDrawerOpen={bottomDrawerOpen}
          layerPanelOpen={layerPanelOpen}
        />
      )}
      <SelectionToolbar
        map={mapInst}
        sessionId={sessionId}
        mapWidth={mapSize.w}
        mapHeight={mapSize.h}
        mode={mapSel.mode}
        lastSpatialMode={mapSel.lastSpatialMode}
        totalSelected={mapSel.selection.totalSelected}
        measuring={measure.measuring}
        measureDone={measure.measureDone}
        bottomDrawerOpen={bottomDrawerOpen}
        t={t}
        onModeChange={(next) => {
          setLayerCollapseSeq((n) => n + 1)
          handleModeChange(next)
        }}
        onSpatialDragEnd={(res) => { void handleSpatialDragEnd(res) }}
        onOpenAttrSelect={() => {
          setLayerCollapseSeq((n) => n + 1)
          setAttrSelectLayerId(bottomLayerId)
          setAttrSelectOpen(true)
        }}
        onOpenCompare={openCompareModal}
        onToggleMeasure={() => {
          setLayerCollapseSeq((n) => n + 1)
          if (measure.measuring || measure.measureDone) {
            // 结束态：测量中/已收尾时点击测量按钮 → 清除图形与结果面板并恢复平移。 / End state: clicking the measure button while measuring or showing a result clears geometry & panel and restores pan.
            handleEndMeasure()
          } else {
            mapSel.setMode('pan')
            measure.toggle()
          }
        }}
        onZoomToSelection={() => {
          setLayerCollapseSeq((n) => n + 1)
          handleZoomToSelection()
        }}
      />
      {(measure.measuring || measure.measureDone) && (
        mapSize.w > 0 && mapSize.w < 380 && measure.measuring && measure.vertexCount() < 2 ? (
          <div
            className={styles.measureReadoutCompact}
            role="status"
            title={measure.vertexCount() === 0 ? t('measure.hintStart') : t('measure.hintEnd')}
            aria-label={measure.vertexCount() === 0 ? t('measure.hintStart') : t('measure.hintEnd')}
          >
            i
          </div>
        ) : (
          <div
            className={styles.measureReadout}
            role="status"
            title={measure.measuring ? (measure.vertexCount() === 0 ? t('measure.hintStart') : t('measure.hintEnd')) : undefined}
          >
            <div className={styles.measureHeader}>
              {measure.measuring && (mapSize.w === 0 || mapSize.w >= 380) ? (
                <div className={styles.measureHint}>
                  {measure.vertexCount() === 0 ? t('measure.hintStart') : t('measure.hintEnd')}
                </div>
              ) : (
                <div className={styles.measureTitle}>
                  {measure.measureDone ? t('measure.result') : ''}
                </div>
              )}
            </div>
            {measure.measureClosed && measure.vertexCount() >= 3 ? (
              // 闭合为面：给周长 + 面积 / Closed ring: show perimeter + area
              <>
                <div className={styles.measureSegRow}>
                  {t('measure.perimeter')} <b className={styles.measureAmber}>{measure.perimeterText()}</b>
                </div>
                <div className={styles.measureTotal}>
                  {t('measure.area')} <b>{measure.areaText()}</b>
                </div>
              </>
            ) : (
              // 开环折线：逐段 + 累计长度（测量中带实时预览段） / Open polyline: per-segment and cumulative length (with a live preview segment while measuring)
              <>
                {measure.measureSegs.length > 0 && (
                  <div className={styles.measureSegs}>
                    {measure.measureSegs.map((m, i) => (
                      <div key={i} className={styles.measureSegRow}>
                        {t('measure.seg', { n: i + 1 })} {formatDistance(m)}
                      </div>
                    ))}
                  </div>
                )}
                {measure.lengthText() !== '' && (
                  <div className={styles.measureTotal}>
                    {t('measure.total')} <b>{measure.lengthText()}</b>
                    <span ref={measure.previewEl} className={styles.measurePreview} />
                  </div>
                )}
              </>
            )}
          </div>
        )
      )}
      {!compareState && viewInfo && (viewEditor || mapSize.w === 0 || mapSize.w >= 420) && (viewEditor ? (
        <div
          className={styles.mapViewportInfo}
          style={bottomDrawerOpen ? { bottom: 242, transition: 'bottom 0.16s ease' } : { transition: 'bottom 0.16s ease' }}
          onDoubleClick={(e) => e.stopPropagation()}
          onBlur={(e) => {
            // 焦点离开整个状态条才取消；在三个输入框间切换不打断编辑。 / Cancel only when focus leaves the whole status bar; switching among the three inputs does not interrupt editing.
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) cancelViewEdit()
          }}
        >
          {basemapSwitcherNode}
          <span className={styles.mapInfoItem}>
            {t('mapinfo.zoom')}
            <input
              className={`${styles.mapInfoInput} ${styles.mapInfoInputZoom}${viewEditError ? ` ${styles.mapInfoInvalid}` : ''}`}
              autoFocus
              value={viewEditor.zoom}
              onChange={(e) => setViewEditor((v) => (v ? { ...v, zoom: e.target.value } : v))}
              onKeyDown={onViewEditKey}
              inputMode="decimal"
              aria-label={t('mapinfo.zoom')}
            />
          </span>
          <span className={styles.mapInfoItem}>
            {t('mapinfo.lng')}
            <input
              className={`${styles.mapInfoInput}${viewEditError ? ` ${styles.mapInfoInvalid}` : ''}`}
              value={viewEditor.lng}
              onChange={(e) => setViewEditor((v) => (v ? { ...v, lng: e.target.value } : v))}
              onKeyDown={onViewEditKey}
              inputMode="decimal"
              aria-label={t('mapinfo.lng')}
            />
          </span>
          <span className={styles.mapInfoItem}>
            {t('mapinfo.lat')}
            <input
              className={`${styles.mapInfoInput}${viewEditError ? ` ${styles.mapInfoInvalid}` : ''}`}
              value={viewEditor.lat}
              onChange={(e) => setViewEditor((v) => (v ? { ...v, lat: e.target.value } : v))}
              onKeyDown={onViewEditKey}
              inputMode="decimal"
              aria-label={t('mapinfo.lat')}
            />
          </span>
          <button
            type="button"
            className={`${styles.mapInfoSelectionBtn}${bottomDrawerOpen && bottomSource === 'selection' ? ` ${styles.mapInfoSelectionBtnActive}` : ''}`}
            title={t('mapinfo.selectedFeaturesTip')}
            aria-label={t('mapinfo.selectedFeaturesTip')}
            data-mapinfo-selected-features=""
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              handleOpenSelectionTable()
            }}
          >
            {t('mapinfo.selectedFeatures')}: <b data-mapinfo-selected-count="">{mapSel.selection.totalSelected}</b>
          </button>
          <span ref={setMessagesEntrySlot} className={styles.mapInfoMessagesSlot ?? ''} />
        </div>
      ) : (
        <div
          className={styles.mapViewportInfo}
          style={bottomDrawerOpen ? { bottom: 242, transition: 'bottom 0.16s ease' } : { transition: 'bottom 0.16s ease' }}
          title={t('mapinfo.editHint')}
          onDoubleClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            startViewEdit()
          }}
        >
          {basemapSwitcherNode}
          <span className={styles.mapInfoItem}>
            {t('mapinfo.zoom')} <b>{viewInfo.zoom.toFixed(1)}</b>
          </span>
          <span className={styles.mapInfoItem}>
            {t('mapinfo.lng')} {fmtCoord(viewInfo.lng, viewInfo.zoom)}
          </span>
          <span className={styles.mapInfoItem}>
            {t('mapinfo.lat')} {fmtCoord(viewInfo.lat, viewInfo.zoom)}
          </span>
          <button
            type="button"
            className={`${styles.mapInfoSelectionBtn}${bottomDrawerOpen && bottomSource === 'selection' ? ` ${styles.mapInfoSelectionBtnActive}` : ''}`}
            title={t('mapinfo.selectedFeaturesTip')}
            aria-label={t('mapinfo.selectedFeaturesTip')}
            data-mapinfo-selected-features=""
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              handleOpenSelectionTable()
            }}
          >
            {t('mapinfo.selectedFeatures')}: <b data-mapinfo-selected-count="">{mapSel.selection.totalSelected}</b>
          </button>
          <span ref={setMessagesEntrySlot} className={styles.mapInfoMessagesSlot ?? ''} />
        </div>
      ))}
      {!compareState && baseMap.attribution && (
        <div
          className={styles.mapAttribution}
          style={bottomDrawerOpen ? { bottom: 242, transition: 'bottom 0.16s ease' } : { transition: 'bottom 0.16s ease' }}
          data-map-attribution=""
          title={baseMap.attribution}
        >
          {baseMap.attribution}
        </div>
      )}
      <LayerPanel
        layers={layers}
        layerGroups={layerGroups}
        mapName={mapName}
        projectBound={projectBound}
        projectFormat={projectFormat}
        projectPath={projectPath}
        autoSave={autoSave}
        layerClipboard={layerClipboard}
        selectionByLayer={mapSel.selection.byLayer}
        sessionId={sessionId}
        sessionCwd={sessionCwd}
        baseMap={baseMap}
        isGcj02={isGcj02Ref.current}
        selectedCount={mapSel.selection.totalSelected}
        mapWidth={mapSize.w}
        mapHeight={mapSize.h}
        t={t}
        onShowAttributes={(l) => {
          setBottomSource('layer')
          setBottomLayerId(l.id)
          setBottomOpenSeq((n) => n + 1)
          setBottomDrawerOpen(true)
        }}
        onShowStyle={(l) => {
          setMessagesOpen(false)
          if (surface?.exclusiveDrawers) setLayerCollapseSeq((n) => n + 1)
          collapseIframeForStyle()
          setRightDrawer({ kind: 'style', layerId: l.id, minimized: false })
        }}
        onZoomToLayer={handleZoomToLayer}
        mapRef={mapRef}
        onDrawingActive={(active) => {
          drawingActiveRef.current = active
          if (active) mapSel.setMode('pan')
        }}
        onExportMap={() => openExport(null)}
        onQuickExport={() => void runQuick('download')}
        onCopyPng={() => void runQuick('copy')}
        onAskProjectImportMode={onAskProjectImportMode}
        onZoomToTile3D={handleZoomToTile3D}
        onRefreshState={() => {
          pollFpRef.current = ''
          void pollNowRef.current?.()
        }}
        onOpenSqlStudio={(layerId) => openSqlStudio(layerId ? { focusSqlName: layerId } : undefined)}
        onOpenExtensionPanel={(extensionId, opts) => {
          setRightDrawer(null)
          setMessagesOpen(false)
          if (surface?.exclusiveDrawers) setLayerCollapseSeq((n) => n + 1)
          const ext = mapPanelExtensions.find((e) => e.id === extensionId)
          setExtensionPanel({
            id: extensionId,
            layerId: opts?.layerId,
            minimized: false,
            label: ext?.label ?? ext?.title,
          })
        }}
        runtimePlugins={runtimePluginsState.plugins}
        onOpenPluginEntry={(plugin: RuntimePluginSummary, entry: RuntimePluginMenuEntry) => {
          if (plugin.status === 'activation_required' || plugin.status === 'error' || plugin.status === 'disabled') {
            setPluginCenterFocusId(plugin.id)
            setPluginCenterOpen(true)
            return
          }
          setRightDrawer(null)
          setMessagesOpen(false)
          if (surface?.exclusiveDrawers) setLayerCollapseSeq((n) => n + 1)
          setExtensionPanel({
            id: entry.slotId,
            pluginId: plugin.id,
            minimized: false,
            label: resolvePluginText(entry.label, t('meta.lang') !== 'en', entry.id),
          })
        }}
        onOpenPluginCenter={(focusPluginId) => {
          setPluginCenterFocusId(focusPluginId ?? null)
          setPluginCenterOpen(true)
        }}
        collapseRequestSeq={layerCollapseSeq}
        expandRequestSeq={layerExpandSeq}
        preferCollapsed={surface?.preferCollapsedLayerPanel}
        onOpenChange={setLayerPanelOpen}
        compareActive={compareState !== null}
        onOpenCompare={openCompareModal}
        onExitCompare={exitCompare}
        sqlStudioOpen={sqlStudioMode === 'half' || sqlStudioMode === 'full'}
        onCloseSqlStudio={closeSqlStudio}
      />
      {ActiveExtensionComponent && extensionPanel && sessionId && (
        <PluginErrorBoundary
          pluginId={extensionPanel.pluginId ?? extensionPanel.id}
          fallbackText={(reason) => t('plugins.renderError', { reason })}
        >
          <ActiveExtensionComponent
            sessionId={sessionId}
            t={t}
            pluginId={extensionPanel.pluginId}
            layers={layers}
            mapRef={mapRef}
            theme={hostBridge?.theme}
            defaultDrawerDock={surface?.defaultDrawerDock}
            initialLayerId={extensionPanel.layerId}
            minimized={Boolean(extensionPanel.minimized)}
            onMinimize={() => setExtensionPanel((prev) => (prev ? { ...prev, minimized: true } : prev))}
            setDeckOverlayLayers={handleSetExtensionOverlayLayers}
            onClose={() => setExtensionPanel(null)}
            onRefreshPlugins={runtimePluginsState.refresh}
            onRefreshState={() => {
              pollFpRef.current = ''
              void pollNowRef.current?.()
            }}
            onOpenInSqlStudio={(sql) => openSqlStudio(sql ? { sql } : undefined)}
            onFlyTo={(lng, lat, zoom) => {
              const m = mapRef.current
              if (!m) return
              const [dlng, dlat] = isGcj02Ref.current ? wgs84ToGcj02(lng, lat) : [lng, lat]
              m.flyTo({ center: [dlng, dlat], ...(zoom ? { zoom } : {}), duration: 650 })
            }}
            onFitBbox={(bbox) => {
              const m = mapRef.current
              if (!m) return
              const [w, s] = isGcj02Ref.current ? wgs84ToGcj02(bbox[0], bbox[1]) : [bbox[0], bbox[1]]
              const [e, n] = isGcj02Ref.current ? wgs84ToGcj02(bbox[2], bbox[3]) : [bbox[2], bbox[3]]
              try { m.fitBounds([[w, s], [e, n]], { padding: 48, duration: 650 }) } catch { /* ignore */ }
            }}
          />
        </PluginErrorBoundary>
      )}
      <PluginCenterModal
        open={pluginCenterOpen}
        sessionId={sessionId ?? ''}
        apiBaseUrl={hostBridge?.apiBaseUrl ?? ''}
        theme={hostBridge?.theme ?? 'dark'}
        t={t}
        plugins={runtimePluginsState.plugins}
        uiExtensions={mergedUiExtensions}
        airGapped={runtimePluginsState.airGapped}
        uiRuntimeDegraded={runtimePluginsState.uiRuntimeDegraded}
        initialActivatePluginId={pluginCenterFocusId}
        onClose={() => {
          setPluginCenterOpen(false)
          setPluginCenterFocusId(null)
        }}
        onRefreshPlugins={runtimePluginsState.refresh}
        onOpenPluginPanel={(plugin, entry) => {
          setRightDrawer(null)
          setMessagesOpen(false)
          if (surface?.exclusiveDrawers) setLayerCollapseSeq((n) => n + 1)
          setExtensionPanel({
            id: entry.slotId,
            pluginId: plugin.id,
            minimized: false,
            label: resolvePluginText(entry.label, t('meta.lang') !== 'en', entry.id),
          })
        }}
      />
      {tripsSnap && (
        <TripsPlaybackBar
          snapshot={tripsSnap}
          bottomOffsetPx={bottomDrawerOpen ? 250 : 48}
          compact={mapSize.w > 0 && mapSize.w < 540}
          t={t}
          onTogglePlay={() => deckRef.current?.setTripsPlaying(!tripsSnap.playing)}
          onSeek={(p) => deckRef.current?.setTripsProgress(p)}
          onCycleSpeed={(m) => deckRef.current?.setTripsSpeedMultiplier(m)}
          onCycleTrail={(f) => deckRef.current?.setTripsTrailFraction(f)}
          onToggleBasePath={() => deckRef.current?.setTripsShowBasePath(!tripsSnap.showBasePath)}
          onToggleLoop={() => deckRef.current?.setTripsLoop(!tripsSnap.loop)}
        />
      )}
      <SelectByAttrModal
        open={attrSelectOpen}
        layers={layers}
        defaultLayerId={attrSelectLayerId}
        selection={mapSel.selection}
        sessionId={sessionId}
        t={t}
        onClose={() => setAttrSelectOpen(false)}
        onApplied={handleAttrSelectApplied}
      />
      <CompareLayersModal
        open={compareModalOpen}
        layers={layers}
        initialLeftIds={compareState?.leftIds}
        initialRightIds={compareState?.rightIds}
        initialShowBasemap={compareState?.showBasemap ?? true}
        initialShowLegend={compareState?.showLegend ?? false}
        initialExportLegend={compareState?.exportLegend ?? false}
        initialMode={compareState?.mode ?? DEFAULT_COMPARE_CONFIG.mode}
        initialSyncView={compareState?.syncView ?? DEFAULT_COMPARE_CONFIG.syncView}
        initialLeftBaseMapId={compareState?.leftBaseMapId ?? null}
        initialRightBaseMapId={compareState?.rightBaseMapId ?? null}
        baseMaps={schemeInfo.maps}
        mainBaseMap={baseMap}
        baseTileUrl={hostBaseTileUrl}
        allowDeck
        t={t}
        onClose={() => setCompareModalOpen(false)}
        onApply={applyCompareSelection}
      />
      <SelectionBottomDrawer
        key={`${bottomSource}:${bottomOpenSeq}:${bottomDrawerOpen ? 'open' : 'closed'}`}
        open={bottomDrawerOpen}
        layers={layers}
        selection={mapSel.selection}
        activeLayerId={bottomLayerId}
        source={bottomSource}
        openRequestSeq={bottomOpenSeq}
        onActiveLayerChange={setBottomLayerId}
        getCachedFeatures={getCachedFeatures}
        getRowFeature={getRowFeature}
        sessionId={sessionId}
        t={t}
        onClose={() => setBottomDrawerOpen(false)}
        onOpenAttrSelect={(lid) => {
          setAttrSelectLayerId(lid)
          setAttrSelectOpen(true)
        }}
        onZoomToSelection={handleZoomToSelection}
        onZoomToFeature={handleZoomToFeature}
        onPanToFeature={handlePanToFeature}
        onClearRowHighlight={clearFocusHighlight}
        onOpenExportFeatures={openExportFeatures}
        onClearSelection={handleClearSelection}
        onClearLayerSelection={handleClearLayerSelection}
        onDeselectAll={handleDrawerDeselectAll}
      />
      {ExportFeaturesDialogComp && (
        <ExportFeaturesDialogComp
          open={exportFeaturesOpen}
          selection={mapSel.selection}
          layers={layers}
          sessionId={sessionId}
          clientCwd={sessionCwd}
          t={t}
          onClose={() => setExportFeaturesOpen(false)}
          onExported={handleFeaturesExported}
        />
      )}
      <MessagesLayer
        sessionId={sessionId}
        open={messagesOpen}
        onOpenChange={setMessagesOpen}
        onBeforeOpen={() => {
          cancelViewEdit()
          setRightDrawer(null)
          setExtensionPanel(null)
          if (surface?.exclusiveDrawers) setLayerCollapseSeq((n) => n + 1)
        }}
        entrySlot={messagesEntrySlot}
        t={t}
      />
      {webglLost && (
        <div
          role="alert"
          style={{
            position: 'absolute',
            top: 'calc(var(--dm-map-top-inset, 0px) + 14px)',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 80,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '8px 14px',
            borderRadius: 6,
            background: 'var(--dm-panel-bg-strong)',
            border: '1px solid var(--dm-border-strong)',
            color: 'var(--dm-text)',
            fontSize: 12.5,
            boxShadow: 'var(--dm-shadow)',
          }}
        >
          <span>{t('workbench.webglLost')}</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              padding: '3px 10px',
              borderRadius: 4,
              border: '1px solid var(--dm-border-strong)',
              background: 'var(--dm-surface-subtle)',
              color: 'var(--dm-text-strong)',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            {t('workbench.webglRestore')}
          </button>
          {surface?.canPopout && surface.popoutUrl && (
            <button
              type="button"
              onClick={() => window.open(surface.popoutUrl!, '_blank', 'noopener,noreferrer')}
              style={{
                padding: '3px 10px',
                borderRadius: 4,
                border: 'none',
                background: 'var(--dm-accent-bg)',
                color: 'var(--dm-on-accent, #ffffff)',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              ↗ {t('workbench.openInBrowser')}
            </button>
          )}
        </div>
      )}
      {ExportDialogComp && (
        <ExportDialogComp
          open={exportOpen}
          onClose={() => closeExport()}
          layers={layers}
          mapRef={mapRef}
          t={t}
          prefill={exportPrefill}
          onExported={(dataUrl, width, height, title) => postExportImage(dataUrl, width, height, title)}
          onSentToAgent={() => {
            // 手动「发给 Agent」：上传成功后关窗并给出明确反馈，避免看起来像按钮没反应。 / Manual "send to Agent": after a successful upload, close the dialog with clear feedback so the button does not appear unresponsive.
            setExportOpen(false)
            showFileEntryToast(
              'ok',
              exportWasWaitingRef.current ? t('export.sentToAgentWaiting') : t('export.sentToAgent'),
              4000,
            )
          }}
          setExportHiddenLayers={(ids) => {
            deckRef.current?.setExportHidden(ids)
            tile3dRef.current?.setExportHidden(ids)
          }}
          onToast={(kind, msg, dur) => showFileEntryToast(kind, msg, dur ?? 3200)}
        />
      )}
      {(sqlStudioMode === 'minimized' || (!hasIframeDock && hasIframePanel) || (rightDrawer?.minimized === true && activeDrawerLayer !== null) || (extensionPanel?.minimized === true && activeExtensionPanel !== null)) && (
        <div
          className={`${styles.collapsedPillsStack}${
            !hasIframeDock && hasIframePanel && iframeSnap.dock === 'bottom'
              ? ` ${styles.collapsedPillsStackBottom}`
              : ''
          }`}
        >
          {sqlStudioMode === 'minimized' && (
            <button
              type="button"
              className={`${styles.iframeCollapsedPill} ${styles.collapsedPillItem}`}
              onClick={restoreSqlStudio}
              title={t('studio.expandTip')}
              data-studio-restore-pill=""
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <ellipse cx="12" cy="5.5" rx="8" ry="3" />
                <path d="M4 5.5v6.5c0 1.66 3.58 3 8 3s8-1.34 8-3V5.5" />
                <path d="M4 12v6.5c0 1.66 3.58 3 8 3s8-1.34 8-3V12" />
              </svg>
              <span>{t('studio.title')}</span>
            </button>
          )}
          {rightDrawer?.minimized === true && activeDrawerLayer && (
            <button
              type="button"
              className={`${styles.iframeCollapsedPill} ${styles.collapsedPillItem}`}
              onClick={restoreStyleDrawer}
              title={t('style.expandTip')}
              data-style-restore-pill=""
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 14.5 8.5 5l4.5 6 7-8" />
                <circle cx="8.5" cy="5" r="1.5" fill="currentColor" stroke="none" />
                <circle cx="20" cy="3" r="1.5" fill="currentColor" stroke="none" />
              </svg>
              <span>{t('style.drawerTitle')}</span>
            </button>
          )}
          {extensionPanel?.minimized === true && activeExtensionPanel && (
            <button
              type="button"
              className={`${styles.iframeCollapsedPill} ${styles.collapsedPillItem}`}
              onClick={() => setExtensionPanel((prev) => (prev ? { ...prev, minimized: false } : prev))}
              title={t('plugins.expandPanelTip', { name: extensionPanelLabel })}
              data-extension-restore-pill={extensionPanel.id}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="3" width="7" height="7" rx="1.5" />
                <rect x="14" y="3" width="7" height="7" rx="1.5" />
                <rect x="3" y="14" width="7" height="7" rx="1.5" />
                <rect x="14" y="14" width="7" height="7" rx="1.5" />
              </svg>
              <span>{extensionPanelLabel}</span>
            </button>
          )}
          {!hasIframeDock && hasIframePanel && (
            <IframePanesDock sessionId={sessionId} sessionCwd={sessionCwd} t={t} inlinePill />
          )}
        </div>
      )}
      <QuickStartTutor
        sessionId={sessionId}
        sessionCwd={sessionCwd}
        layers={layers}
        mapWidth={mapSize.w}
        t={t}
        onOpenSqlStudio={(opts) => openSqlStudio(opts?.sql ? { sql: opts.sql } : undefined)}
        onRefreshState={() => {
          pollFpRef.current = ''
          void pollNowRef.current?.()
        }}
        onFitBbox={(bbox) => {
          const m = mapRef.current
          if (!m) return
          const [w, s] = isGcj02Ref.current ? wgs84ToGcj02(bbox[0], bbox[1]) : [bbox[0], bbox[1]]
          const [e, n] = isGcj02Ref.current ? wgs84ToGcj02(bbox[2], bbox[3]) : [bbox[2], bbox[3]]
          try {
            m.fitBounds([[w, s], [e, n]], { padding: 64, duration: 650 })
          } catch { /* ignore */ }
        }}
      />
      <SurfaceOverlays t={t} />
      </div>
      {styleDrawerExpanded && activeDrawerLayer && (
        <StyleDrawer
          layer={activeDrawerLayer}
          sessionId={sessionId}
          t={t}
          onClose={() => setRightDrawer(null)}
          onMinimize={() => setRightDrawer((prev) => (prev ? { ...prev, minimized: true } : prev))}
          onOptimisticMode={handleOptimisticMode}
          onOptimisticStyle={handleOptimisticStyle}
          onOptimisticThematic={handleOptimisticThematic}
          onOptimisticChart={handleOptimisticChart}
          onOptimisticCluster={handleOptimisticCluster}
        />
      )}
      {hasIframeDock && (
        <IframePanesDock sessionId={sessionId} sessionCwd={sessionCwd} t={t} />
      )}
      </div>
      {sqlStudioMode !== 'closed' && (
        SqlStudioComp ? (
          <SqlStudioComp
            sessionId={sessionId}
            t={t}
            mode={sqlStudioMode === 'full' ? 'full' : sqlStudioMode === 'half' ? 'half' : sqlStudioLastModeRef.current}
            hidden={sqlStudioMode === 'minimized'}
            bridge={sqlStudioBridge}
            heightPx={sqlStudioHeight}
            onHeightChange={(px) => {
              const total = (mapSize.h || 0) + sqlStudioHeight
              const max = Math.max(220, total - 150)
              setSqlStudioHeight(Math.max(200, Math.min(px, max)))
            }}
            onToggleFull={() => setSqlStudioMode((m) => {
              const next = m === 'full' ? 'half' : 'full'
              sqlStudioLastModeRef.current = next
              return next
            })}
            onMinimize={minimizeSqlStudio}
            onClose={closeSqlStudio}
            initialQuery={sqlStudioInitialQuery}
            focusSqlName={sqlStudioFocus}
            openDocRequest={openDocRequest}
            sessionCwd={sessionCwd}
          />
        ) : sqlStudioMode !== 'minimized' ? (
          <div
            className={styles.sqlStudioLoading ?? ''}
            style={sqlStudioMode === 'full' ? undefined : { height: sqlStudioHeight }}
          >
            {t('studio.loading')}
          </div>
        ) : null
      )}
    </div>
  )
}
