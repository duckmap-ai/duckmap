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
import type { JSX, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, MutableRefObject, PointerEvent as ReactPointerEvent } from 'react'
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import maplibregl from 'maplibre-gl'
import type { GeoJSONSource, Map as MapLibreMap, MapGeoJSONFeature, MapMouseEvent, StyleSpecification } from 'maplibre-gl'
import type { FeatureCollection } from 'geojson'
import { AMAP_VEC_TILES, fillBasemapKeys, isGcj02Basemap, type BaseMapDef } from '@duckmap/shared/basemaps'
import { transformGeoJsonCoords, wgs84ToGcj02 } from '@duckmap/shared/crs-gcj02'
import { applyBaseMap, baseStyle, ensureDataLayers, EMPTY_COLLECTION } from './map-style.js'
import { createLayerSync, type LayerSync } from './layer-sync.js'
import { ensure } from './chunk-loader.js'
import type { DeckController, DeckControllerHost } from './deck/controller.js'
import type { OverlayService } from '@duckmap/shared/webgis-services'
import {
  clampComparePct,
  compareCamerasNearlyEqual,
  compareSummaries,
  convertCompareCenter,
  detectCompareCrsMismatch,
  effectiveCompareSyncView,
  type CompareMode,
} from './compare-logic.js'
import { RENDER_LAYER_KEY, RENDER_ROW_KEY } from './map-render-spec.js'
import { buildClusterPopupContent, buildPopupContent } from './map-popup.js'
import { MapLegendOverlay } from './MapLegendOverlay.js'
import { buildLegendModel, legendDisplayRows } from './legend-model.js'
import { isSelectionLayerId } from './map-highlight.js'
import { sessionUrl } from './sessionUrl.js'
import type { DisplayMode, FeaturePayload, LayerSummary } from './gis-types.js'
import { localizeDerivedLayerName } from '@duckmap/shared/layer-name-i18n'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

export interface CompareInitialView {
  center: [number, number]
  zoom: number
  bearing: number
  pitch: number
}

export interface CompareCaptureInfo {
  mode: CompareMode
  splitPct: number
  syncView: boolean
  leftBaseMap: BaseMapDef
  rightBaseMap: BaseMapDef
  showBasemap: boolean
  showLegend: boolean
  exportLegend: boolean
  leftIds: string[]
  rightIds: string[]
  leftLabel: string
  rightLabel: string
}

export interface CompareViewProps {
  sessionId?: string
  layers: LayerSummary[]
  leftIds: string[]
  rightIds: string[]
  showBasemap: boolean
  baseMap: BaseMapDef
  baseTileUrl: string
  tiandituKey: string
  cartoKey?: string
  initialView: CompareInitialView
  t: WebgisT
  onEditSelection: () => void
  onExit: () => void
  onToggleBasemap: (show: boolean) => void
  /** 是否显示左右两个图例（复用统一图例模型 MapLegendOverlay）。 / Whether to show the left/right legends (reuses the shared legend model). */
  showLegend?: boolean
  /** 导出 PNG / 复制到剪贴板时是否一并导出左右两侧独立图例（依赖 showLegend）。 / Whether PNG/clipboard export includes both side legends (requires showLegend). */
  exportLegend?: boolean
  /** 对比期间即时开关双图例（底部 Dock 图标按钮）。 / Toggle both compare legends live from the dock. */
  onToggleLegend?: (show: boolean) => void
  onCameraSync?: (view: CompareInitialView) => void
  /** 对比布局模式：卷帘（swipe）或并排双屏（sideBySide）。 / Compare layout mode: swipe or side-by-side. */
  mode?: CompareMode
  /** 左右相机同步开关（swipe 恒 true；sideBySide 可实时切换）。 / Camera sync toggle (always true in swipe; toggleable in side-by-side). */
  syncView?: boolean
  /** 每侧独立底图；缺省回落主底图 baseMap。 / Per-side basemap; falls back to baseMap. */
  leftBaseMap?: BaseMapDef
  rightBaseMap?: BaseMapDef
  /** 可选底图列表（用于顶栏左右独立切换）。 / Available basemaps for inline left/right switching. */
  baseMaps?: readonly BaseMapDef[]
  leftBaseMapId?: string | null
  rightBaseMapId?: string | null
  /** 允许 Deck.gl 图层参与对比（默认 true）。 / Allow Deck.gl layers in compare (default true). */
  allowDeck?: boolean
  onChangeMode?: (mode: CompareMode) => void
  onChangeSyncView?: (sync: boolean) => void
  onChangeSideBaseMap?: (side: 'left' | 'right', baseMapId: string | null) => void
  onQuickExport?: (action: 'download' | 'copy') => void
  /** 图层面板当前是否展开（用于左上对比标牌自动避让，避免遮挡）。 / Whether the layer panel is expanded (the left compare badge shifts to avoid overlapping it). */
  layerPanelOpen?: boolean
}

export interface CompareViewHandle {
  getMaps(): { left: MapLibreMap | null; right: MapLibreMap | null }
  getSplitPct(): number
  setSplitPct(pct: number): void
  resetSplit(): void
  getCaptureInfo(): CompareCaptureInfo
}

type GisSeenMap = Record<string, {
  rev: number
  visible: boolean
  mode: DisplayMode
  color?: string
  params?: string
  style?: string
  shape?: string
  thematicKey?: string
}>

interface CompareSideRuntime {
  side: 'left' | 'right'
  map: MapLibreMap
  sync: LayerSync
  gisSeen: MutableRefObject<GisSeenMap>
  dataCache: MutableRefObject<Record<string, FeatureCollection>>
  renderCache: MutableRefObject<Record<string, FeatureCollection>>
  clusterLayerIds: MutableRefObject<Set<string>>
  styleRebuildPending: MutableRefObject<boolean>
  datasetSeen: MutableRefObject<string>
  deckRef: MutableRefObject<DeckController | null>
  deckPromiseRef: MutableRefObject<Promise<DeckController | null> | null>
  isGcj02: MutableRefObject<boolean>
  viewportTimer: ReturnType<typeof setTimeout> | null
  datasetRev: number | null
  datasetActive: boolean
  styleReady: boolean
  disposed: boolean
  syncing: boolean
  dirty: boolean
  forcePending: boolean
}

interface ComparePopupState {
  x: number
  y: number
  content: HTMLElement
  key: number
}

/** 解析当前底图定义（填充默认瓦片与天地图 tk / CartoDB key）。 / Resolve current basemap definition with default tiles and Tianditu/CartoDB keys filled. */
function effectiveBaseMapOf(def: BaseMapDef, baseTileUrl: string, tiandituKey: string, cartoKey = ''): BaseMapDef {
  const rawUrl = def.kind === 'raster' && !def.url ? (baseTileUrl || AMAP_VEC_TILES) : def.url
  const url = fillBasemapKeys(rawUrl, tiandituKey, cartoKey)
  const labelUrl = def.labelUrl ? fillBasemapKeys(def.labelUrl, tiandituKey, cartoKey) : undefined
  return { ...def, url, ...(labelUrl ? { labelUrl } : {}) }
}

/** 无底图对比样式：不透明主题底色（右侧地图必须遮住左侧地图，避免无底图时两侧图层透出叠加）。 / Basemap-off compare style: opaque theme background so the clipped right map covers the left map's layer bleed. */
function emptyCompareStyle(): StyleSpecification {
  const theme = typeof document !== 'undefined' ? document.documentElement.getAttribute('data-duckmap-theme') : 'dark'
  const bg = theme === 'light' ? '#f8fafc' : '#181c26'
  return {
    version: 8,
    glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
    sources: {},
    layers: [{ id: 'compare-bg', type: 'background', paint: { 'background-color': bg } }],
  }
}

function compareMapStyle(def: BaseMapDef, showBasemap: boolean): StyleSpecification | string {
  if (!showBasemap) return emptyCompareStyle()
  return def.kind === 'style' ? def.url : baseStyle([def.url], def.labelUrl ? [def.labelUrl] : undefined)
}

/** 切换单张地图的鼠标/键盘交互能力（swipe 下禁用右图交互，sideBySide 下双图可交互）。 / Enable or disable interactive handlers on a map instance. */
function setMapInteractive(map: MapLibreMap, enabled: boolean): void {
  const handlers = [
    map.scrollZoom,
    map.boxZoom,
    map.dragRotate,
    map.dragPan,
    map.keyboard,
    map.doubleClickZoom,
    map.touchZoomRotate,
  ]
  for (const h of handlers) {
    try {
      if (enabled) h.enable()
      else h.disable()
    } catch { /* ignore */ }
  }
}

/** 释放单侧 DeckController、定时器与状态引用，防 WebGL 上下文与监听泄漏。 / Dispose a side's DeckController, timers, and references cleanly. */
function disposeSideRuntime(rt: CompareSideRuntime | null): void {
  if (!rt) return
  rt.disposed = true
  if (rt.viewportTimer != null) {
    clearTimeout(rt.viewportTimer)
    rt.viewportTimer = null
  }
  try {
    rt.deckRef.current?.dispose()
  } catch { /* ignore */ }
  rt.deckRef.current = null
  rt.deckPromiseRef.current = null
}

/** Dock 图标：图层调整 / Layers adjust. */
function DockLayersGlyph(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m12 3 9 5-9 5-9-5 9-5Z" />
      <path d="m3 12 9 5 9-5" />
      <path d="m3 16 9 5 9-5" />
    </svg>
  )
}

/** Dock 图标：底图显隐 / Basemap visibility. */
function DockBasemapGlyph(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3V6Z" />
      <path d="M9 3v15" />
      <path d="M15 6v15" />
    </svg>
  )
}

/** Dock 图标：左右联动 / Pane sync. */
function DockLinkGlyph(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  )
}

/** Dock 图标：导出/复制对比画面 / Export or copy compare view. */
function DockExportGlyph(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 21h14" />
    </svg>
  )
}

/** Dock 图标：双图例开关 / Toggle both compare legends. */
function DockLegendGlyph(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8.5 6h11" />
      <path d="M8.5 12h11" />
      <path d="M8.5 18h11" />
      <rect x="3" y="4.5" width="3" height="3" rx="0.6" />
      <rect x="3" y="10.5" width="3" height="3" rx="0.6" />
      <rect x="3" y="16.5" width="3" height="3" rx="0.6" />
    </svg>
  )
}

/**
 * 图层对比视图：支持卷帘（swipe）与并排双屏（sideBySide）两种布局、
 * 实时切换相机联动/独立漫游、左右独立底图与 WGS-84/GCJ-02 自动换算提示、
 * 两侧按需懒加载 DeckController（支持 arc/trips/wall/radial/hex 及大数据 deck 层），以及属性点选。
 */
export const CompareView = forwardRef<CompareViewHandle, CompareViewProps>(function CompareView({
  sessionId,
  layers,
  leftIds,
  rightIds,
  showBasemap,
  baseMap,
  baseTileUrl,
  tiandituKey,
  cartoKey = '',
  initialView,
  t,
  onEditSelection,
  onExit,
  onToggleBasemap,
  showLegend = false,
  exportLegend = false,
  onToggleLegend,
  onCameraSync,
  mode = 'swipe',
  syncView = true,
  leftBaseMap,
  rightBaseMap,
  baseMaps,
  leftBaseMapId = null,
  rightBaseMapId = null,
  allowDeck = true,
  onChangeMode,
  onChangeSyncView,
  onChangeSideBaseMap,
  onQuickExport,
  layerPanelOpen = false,
}: CompareViewProps, ref): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  const leftElRef = useRef<HTMLDivElement>(null)
  const rightElRef = useRef<HTMLDivElement>(null)
  const leftMapRef = useRef<MapLibreMap | null>(null)
  const rightMapRef = useRef<MapLibreMap | null>(null)
  const leftRtRef = useRef<CompareSideRuntime | null>(null)
  const rightRtRef = useRef<CompareSideRuntime | null>(null)
  const [ready, setReady] = useState(0)
  const [splitPct, setSplitPct] = useState(50)
  const splitPctRef = useRef(50)
  splitPctRef.current = splitPct
  const [popup, setPopup] = useState<ComparePopupState | null>(null)
  const popupContentRef = useRef<HTMLDivElement>(null)
  const [draggingSlider, setDraggingSlider] = useState(false)
  const sliderDraggingRef = useRef(false)
  /** 自定义底图切换菜单（左/右）与 Dock 导出菜单的打开态。 / Custom basemap menu side and dock export menu open state. */
  const [layerMenuSide, setLayerMenuSide] = useState<'left' | 'right' | null>(null)
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  /** 卷帘百分比瞬时读数（hover / 拖动 / 双击重置时浮现，松手淡出）。 / Transient split percentage readout shown on hover / drag / reset. */
  const [showSplitHud, setShowSplitHud] = useState(false)
  const splitHudTimerRef = useRef<number | null>(null)
  /** 左右图例各自独立的折叠态（双图例可分别收起为胶囊）。 / Independent collapse states for each side legend. */
  const [leftLegendCollapsed, setLeftLegendCollapsed] = useState(false)
  const [rightLegendCollapsed, setRightLegendCollapsed] = useState(false)
  const ignoreCornerChange = (): void => { /* 对比图例固定左下角，不提供四角切换 / Compare legends stay anchored bottom-left */ }

  const leftSummaries = useMemo(
    () => compareSummaries(layers, leftIds, { allowDeck }).map((l) => ({ ...l, visible: true })),
    [layers, leftIds, allowDeck],
  )
  const rightSummaries = useMemo(
    () => compareSummaries(layers, rightIds, { allowDeck }).map((l) => ({ ...l, visible: true })),
    [layers, rightIds, allowDeck],
  )
  /** 双图例：复用统一图例模型与展平行（includeHidden: true，与 compare-export 保持一致）。 / Dual legends reusing the unified legend model and display rows (includeHidden: true, matching compare-export). */
  const leftLegendRows = useMemo(
    () => (showLegend ? legendDisplayRows(buildLegendModel(layers, { ids: leftIds, includeHidden: true, t })) : []),
    [showLegend, layers, leftIds, t],
  )
  const rightLegendRows = useMemo(
    () => (showLegend ? legendDisplayRows(buildLegendModel(layers, { ids: rightIds, includeHidden: true, t })) : []),
    [showLegend, layers, rightIds, t],
  )
  const summariesRef = useRef<{ left: LayerSummary[]; right: LayerSummary[] }>({ left: leftSummaries, right: rightSummaries })
  summariesRef.current = { left: leftSummaries, right: rightSummaries }
  const tRef = useRef(t)
  tRef.current = t
  const modeRef = useRef<CompareMode>(mode)
  modeRef.current = mode
  const syncViewRef = useRef(syncView)
  syncViewRef.current = syncView
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const onCameraSyncRef = useRef(onCameraSync)
  onCameraSyncRef.current = onCameraSync
  const leftStyleSigRef = useRef('')
  const rightStyleSigRef = useRef('')
  const datasetCacheRef = useRef<{ rev: number | null; data: FeatureCollection | null }>({ rev: null, data: null })
  const datasetPromiseRef = useRef<Promise<FeatureCollection | null> | null>(null)
  const runSideRef = useRef<(side: 'left' | 'right', force?: boolean) => Promise<void>>(async () => {})
  const syncCameraFromRef = useRef<(sourceSide: 'left' | 'right') => void>(() => {})
  const handleMapClickRef = useRef<(sourceSide: 'left' | 'right', e: MapMouseEvent) => void>(() => {})

  /** 左/右底图（可独立指定，缺省回落主底图）。 / Left/right basemaps (per-side override; defaults to baseMap). */
  const leftEffectiveBaseMap = useMemo(
    () => effectiveBaseMapOf(leftBaseMap ?? baseMap, baseTileUrl, tiandituKey, cartoKey),
    [leftBaseMap, baseMap, baseTileUrl, tiandituKey, cartoKey],
  )
  const rightEffectiveBaseMap = useMemo(
    () => effectiveBaseMapOf(rightBaseMap ?? baseMap, baseTileUrl, tiandituKey, cartoKey),
    [rightBaseMap, baseMap, baseTileUrl, tiandituKey, cartoKey],
  )
  const mainIsGcj02 = useMemo(
    () => isGcj02Basemap(effectiveBaseMapOf(baseMap, baseTileUrl, tiandituKey, cartoKey), baseTileUrl),
    [baseMap, baseTileUrl, tiandituKey, cartoKey],
  )
  const mainIsGcj02Ref = useRef(mainIsGcj02)
  mainIsGcj02Ref.current = mainIsGcj02

  const leftIsGcj02 = isGcj02Basemap(leftEffectiveBaseMap, baseTileUrl)
  const rightIsGcj02 = isGcj02Basemap(rightEffectiveBaseMap, baseTileUrl)
  const crsMismatch = useMemo(
    () => detectCompareCrsMismatch(leftIsGcj02, rightIsGcj02, mode, showBasemap),
    [leftIsGcj02, rightIsGcj02, mode, showBasemap],
  )

  const uiLocale: 'zh' | 'en' = t('meta.lang') === 'en' ? 'en' : 'zh'
  const dispLayerName = (raw: string): string => localizeDerivedLayerName(raw, uiLocale)
  const nameSeparator = t('compare.nameSeparator')
  const leftNames = leftSummaries.map((l) => dispLayerName(l.name)).join(nameSeparator)
  const rightNames = rightSummaries.map((l) => dispLayerName(l.name)).join(nameSeparator)

  const captureInfoRef = useRef<CompareCaptureInfo>({
    mode,
    splitPct,
    syncView: effectiveCompareSyncView(mode, syncView),
    leftBaseMap: leftEffectiveBaseMap,
    rightBaseMap: rightEffectiveBaseMap,
    showBasemap,
    showLegend,
    exportLegend: Boolean(showLegend && exportLegend),
    leftIds,
    rightIds,
    leftLabel: `${t('compare.leftLabel')}: ${leftNames || t('compare.leftEmpty')}`,
    rightLabel: `${t('compare.rightLabel')}: ${rightNames || t('compare.rightEmpty')}`,
  })
  captureInfoRef.current = {
    mode,
    splitPct,
    syncView: effectiveCompareSyncView(mode, syncView),
    leftBaseMap: leftEffectiveBaseMap,
    rightBaseMap: rightEffectiveBaseMap,
    showBasemap,
    showLegend,
    exportLegend: Boolean(showLegend && exportLegend),
    leftIds,
    rightIds,
    leftLabel: `${t('compare.leftLabel')}: ${leftNames || t('compare.leftEmpty')}`,
    rightLabel: `${t('compare.rightLabel')}: ${rightNames || t('compare.rightEmpty')}`,
  }

  useImperativeHandle(ref, () => ({
    getMaps: () => ({ left: leftMapRef.current, right: rightMapRef.current }),
    getSplitPct: () => splitPctRef.current,
    setSplitPct: (pct: number) => {
      const next = clampComparePct(pct)
      splitPctRef.current = next
      setSplitPct(next)
    },
    resetSplit: () => {
      splitPctRef.current = 50
      setSplitPct(50)
    },
    getCaptureInfo: () => captureInfoRef.current,
  }), [])

  const sigOf = (def: BaseMapDef): string =>
    `${showBasemap ? '1' : '0'}|${def.id}|${def.kind}|${def.url}|${def.labelUrl ?? ''}|${baseTileUrl}|${tiandituKey}|${cartoKey}`
  const leftStyleSig = sigOf(leftEffectiveBaseMap)
  const rightStyleSig = sigOf(rightEffectiveBaseMap)

  const closePopup = (): void => { setPopup(null) }

  const closeDockMenus = (): void => {
    setLayerMenuSide(null)
    setExportMenuOpen(false)
  }

  const clearSplitHudTimer = (): void => {
    if (splitHudTimerRef.current != null) {
      window.clearTimeout(splitHudTimerRef.current)
      splitHudTimerRef.current = null
    }
  }
  const showSplitReadout = (): void => {
    clearSplitHudTimer()
    setShowSplitHud(true)
  }
  const hideSplitReadoutSoon = (delay = 480): void => {
    clearSplitHudTimer()
    splitHudTimerRef.current = window.setTimeout(() => {
      splitHudTimerRef.current = null
      setShowSplitHud(false)
    }, delay)
  }

  useEffect(() => () => clearSplitHudTimer(), [])

  // 菜单打开期间：点击外侧遮罩或按 Esc 关闭（捕获阶段拦截，避免 Esc 连带退出对比） / Close menus on outside pointerdown or Esc (captured so Esc doesn't exit compare)
  useEffect(() => {
    if (!layerMenuSide && !exportMenuOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setLayerMenuSide(null)
      setExportMenuOpen(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [layerMenuSide, exportMenuOpen])

  const updateSplitFromClientX = (clientX: number): void => {
    const root = rootRef.current
    if (!root) return
    const rect = root.getBoundingClientRect()
    setSplitPct(clampComparePct(((clientX - rect.left) / Math.max(1, rect.width)) * 100))
  }

  // 装载两张地图与两套独立 LayerSync + 懒加载 DeckController / Mount two maps with independent LayerSync and lazy DeckControllers
  useEffect(() => {
    const leftEl = leftElRef.current
    const rightEl = rightElRef.current
    if (!leftEl || !rightEl) return
    const mainDef = effectiveBaseMapOf(baseMap, baseTileUrl, tiandituKey, cartoKey)
    const leftDef = effectiveBaseMapOf(leftBaseMap ?? baseMap, baseTileUrl, tiandituKey, cartoKey)
    const rightDef = effectiveBaseMapOf(rightBaseMap ?? baseMap, baseTileUrl, tiandituKey, cartoKey)
    const mainGcj = isGcj02Basemap(mainDef, baseTileUrl)
    const initLeftGcj = isGcj02Basemap(leftDef, baseTileUrl)
    const initRightGcj = isGcj02Basemap(rightDef, baseTileUrl)
    leftStyleSigRef.current = sigOf(leftDef)
    rightStyleSigRef.current = sigOf(rightDef)

    const leftInitCenter = convertCompareCenter(initialView.center, mainGcj, initLeftGcj)
    const rightInitCenter = convertCompareCenter(initialView.center, mainGcj, initRightGcj)
    const common = {
      zoom: initialView.zoom,
      bearing: initialView.bearing,
      pitch: initialView.pitch,
      attributionControl: false as const,
      localIdeographFontFamily: "'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif",
      canvasContextAttributes: { preserveDrawingBuffer: true },
    }
    const left = new maplibregl.Map({ ...common, center: leftInitCenter, style: compareMapStyle(leftDef, showBasemap), container: leftEl })
    const right = new maplibregl.Map({ ...common, center: rightInitCenter, style: compareMapStyle(rightDef, showBasemap), container: rightEl })
    setMapInteractive(right, modeRef.current === 'sideBySide')
    leftMapRef.current = left
    rightMapRef.current = right
    // 左侧交互地图提供缩放/指北控件（并排模式下右侧由独立 effect 挂载）。 / Zoom/compass controls on the interactive left map (side-by-side adds right controls dynamically).
    const navControl = new maplibregl.NavigationControl({ showZoom: true, showCompass: true, visualizePitch: false })
    left.addControl(navControl, 'top-right')

    const createRuntime = (side: 'left' | 'right', map: MapLibreMap, initGcj: boolean): CompareSideRuntime => {
      const gisSeen = { current: {} as GisSeenMap }
      const dataCache = { current: {} as Record<string, FeatureCollection> }
      const renderCache = { current: {} as Record<string, FeatureCollection> }
      const clusterLayerIds = { current: new Set<string>() }
      const styleRebuildPending = { current: false }
      const datasetSeen = { current: '' }
      const overlaysRef = { current: [] as OverlayService[] }
      const deckRef = { current: null as DeckController | null }
      const deckPromiseRef = { current: null as Promise<DeckController | null> | null }
      const isGcj02 = { current: initGcj }
      const mapRef = { current: map }
      const sessionRefForMap = { current: sessionRef.current }
      const lastLayersRef = { current: [] as LayerSummary[] }

      const rt: CompareSideRuntime = {
        side,
        map,
        sync: null as unknown as LayerSync,
        gisSeen,
        dataCache,
        renderCache,
        clusterLayerIds,
        styleRebuildPending,
        datasetSeen,
        deckRef,
        deckPromiseRef,
        isGcj02,
        viewportTimer: null,
        datasetRev: null,
        datasetActive: false,
        styleReady: false,
        disposed: false,
        syncing: false,
        dirty: false,
        forcePending: false,
      }

      const ensureSideDeck = async (targetMap: MapLibreMap): Promise<DeckController | null> => {
        if (rt.disposed) return null
        if (deckRef.current) return deckRef.current
        if (deckPromiseRef.current) return deckPromiseRef.current
        const p = ensure('deck')
          .then((m) => {
            if (rt.disposed) return null
            const factory = m.createDeckController as ((host: DeckControllerHost) => DeckController) | undefined
            if (typeof factory !== 'function') throw new Error('deck chunk missing createDeckController')
            const ctrl = factory({
              getSessionId: () => sessionRef.current,
              getCachedData: (id) => dataCache.current[id] ?? renderCache.current[id],
              onArrowFallbackGeojson: (id, fc) => { dataCache.current[id] = fc },
              onOverlayUnavailable: (reason) => {
                console.warn('[CompareView] deck overlay unavailable', side, reason)
              },
            })
            ctrl.setMap(targetMap)
            ctrl.ensureOverlay()
            if (!targetMap.isStyleLoaded() && !targetMap.loaded()) {
              targetMap.once('idle', () => {
                if (rt.disposed) return
                deckRef.current?.ensureOverlay()
                deckRef.current?.syncLayers()
              })
            }
            deckRef.current = ctrl
            return ctrl
          })
          .catch((err) => {
            console.warn('[CompareView] deck chunk load failed', side, err)
            return null
          })
          .finally(() => {
            if (deckPromiseRef.current === p) deckPromiseRef.current = null
          })
        deckPromiseRef.current = p
        return p
      }

      rt.sync = createLayerSync({
        gisSeen,
        dataCache,
        renderCache,
        clusterLayerIds,
        styleRebuildPending,
        datasetSeen,
        overlaysRef,
        deckRef,
        mapRef,
        sessionRef: sessionRefForMap,
        ensureDeck: ensureSideDeck,
        restoreMeasure: () => {},
        restoreSelection: () => {},
        loadDataset: async () => {},
        lastLayersRef,
        isGcj02Ref: isGcj02,
      })
      return rt
    }
    const leftRt = createRuntime('left', left, initLeftGcj)
    const rightRt = createRuntime('right', right, initRightGcj)
    leftRtRef.current = leftRt
    rightRtRef.current = rightRt

    const loadCompareDataset = async (rt: CompareSideRuntime, rev: number | null): Promise<void> => {
      const cached = datasetCacheRef.current
      if (cached.data == null || cached.rev !== rev) {
        if (!datasetPromiseRef.current) {
          datasetPromiseRef.current = apiFetch(sessionUrl(sessionRef.current, '/webgis/dataset'), { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() as Promise<FeatureCollection> : null))
            .catch(() => null)
            .finally(() => { datasetPromiseRef.current = null })
        }
        const data = await datasetPromiseRef.current
        if (!data || rt.disposed) return
        datasetCacheRef.current = { rev, data }
      }
      const raw = datasetCacheRef.current.data
      if (!raw || rt.disposed) return
      rt.dataCache.current.dataset = raw
      const projected = rt.isGcj02.current ? transformGeoJsonCoords(raw, wgs84ToGcj02) : raw
      const displayed: FeatureCollection = {
        ...projected,
        features: projected.features.map((f, idx) => ({
          ...f,
          properties: { ...(f.properties ?? {}), [RENDER_ROW_KEY]: idx, [RENDER_LAYER_KEY]: 'dataset' },
        })),
      }
      let source = rt.map.getSource('data') as GeoJSONSource | undefined
      if (!source) {
        rt.map.addSource('data', { type: 'geojson', data: displayed, generateId: true })
      } else {
        source.setData(displayed)
      }
      rt.datasetRev = rev
      rt.datasetActive = true
    }

    const clearCompareDataset = (rt: CompareSideRuntime): void => {
      try {
        for (const layer of [...(rt.map.getStyle()?.layers ?? [])]) {
          if (layer.id.startsWith('gis-dataset-')) rt.map.removeLayer(layer.id)
        }
        for (const sourceId of Object.keys(rt.map.getStyle()?.sources ?? {})) {
          if (sourceId === 'gis-dataset' || sourceId.startsWith('gis-dataset-')) {
            try { rt.map.removeSource(sourceId) } catch { /* ignore */ }
          }
        }
        const dataSrc = rt.map.getSource('data') as GeoJSONSource | undefined
        if (dataSrc) dataSrc.setData(EMPTY_COLLECTION as never)
        if (rt.map.getLayer('data-points')) rt.map.setLayoutProperty('data-points', 'visibility', 'none')
      } catch { /* ignore */ }
      delete rt.gisSeen.current.dataset
      rt.clusterLayerIds.current.delete('gis-dataset-cluster')
      delete rt.dataCache.current.dataset
      rt.datasetRev = null
      rt.datasetActive = false
    }

    const runSide = async (side: 'left' | 'right', force = false): Promise<void> => {
      const rt = side === 'left' ? leftRtRef.current : rightRtRef.current
      if (!rt || rt.disposed) return
      const summaries = summariesRef.current[side]
      if (!rt.styleReady) {
        rt.dirty = true
        rt.forcePending = rt.forcePending || force
        return
      }
      if (rt.syncing) {
        rt.dirty = true
        rt.forcePending = rt.forcePending || force
        return
      }
      rt.syncing = true
      try {
        const dataset = summaries.find((s) => s.id === 'dataset')
        if (!dataset && rt.datasetActive) clearCompareDataset(rt)
        if (force) {
          rt.gisSeen.current = {}
          rt.clusterLayerIds.current = new Set()
          ensureDataLayers(rt.map)
          if (dataset) await loadCompareDataset(rt, dataset.rev)
        } else if (dataset && rt.datasetRev !== (dataset.rev ?? null)) {
          await loadCompareDataset(rt, dataset.rev ?? null)
        }
        await rt.sync.syncLayers(rt.map, summaries, force, { noFit: true })
        if (force) {
          rt.deckRef.current?.syncLayers()
        }
      } catch (err) {
        console.warn('[CompareView] 图层同步失败', side, err)
      } finally {
        rt.syncing = false
        if (rt.dirty && !rt.disposed) {
          rt.dirty = false
          const pendingForce = rt.forcePending
          rt.forcePending = false
          void runSide(side, pendingForce)
        }
      }
    }
    runSideRef.current = runSide

    const handleStyleLoad = (side: 'left' | 'right'): void => {
      const rt = side === 'left' ? leftRtRef.current : rightRtRef.current
      if (!rt || rt.disposed) return
      rt.styleReady = true
      rt.dirty = false
      rt.forcePending = false
      rt.gisSeen.current = {}
      rt.clusterLayerIds.current = new Set()
      ensureDataLayers(rt.map)
      void runSide(side, true)
    }
    const onLeftStyleLoad = (): void => handleStyleLoad('left')
    const onRightStyleLoad = (): void => handleStyleLoad('right')
    left.on('style.load', onLeftStyleLoad)
    right.on('style.load', onRightStyleLoad)

    // 双向防循环相机同步（含 WGS-84/GCJ-02 跨坐标系中心换算） / Loop-free bidirectional camera sync with CRS center conversion
    let syncLeader: 'left' | 'right' | null = null
    const syncCameraFrom = (sourceSide: 'left' | 'right'): void => {
      if (modeRef.current === 'sideBySide' && syncViewRef.current === false) return
      if (!effectiveCompareSyncView(modeRef.current, syncViewRef.current)) return
      if (syncLeader !== null && syncLeader !== sourceSide) return
      const src = sourceSide === 'left' ? left : right
      const dst = sourceSide === 'left' ? right : left
      const srcRt = sourceSide === 'left' ? leftRtRef.current : rightRtRef.current
      const dstRt = sourceSide === 'left' ? rightRtRef.current : leftRtRef.current
      if (!srcRt || !dstRt || srcRt.disposed || dstRt.disposed) return
      const sc = src.getCenter()
      const targetCenter = convertCompareCenter([sc.lng, sc.lat], srcRt.isGcj02.current, dstRt.isGcj02.current)
      const targetCam = {
        center: targetCenter,
        zoom: src.getZoom(),
        bearing: src.getBearing(),
        pitch: src.getPitch(),
      }
      const dc = dst.getCenter()
      const currentDst = {
        center: [dc.lng, dc.lat] as [number, number],
        zoom: dst.getZoom(),
        bearing: dst.getBearing(),
        pitch: dst.getPitch(),
      }
      if (compareCamerasNearlyEqual(targetCam, currentDst)) return
      syncLeader = sourceSide
      try {
        dst.jumpTo({
          center: targetCenter,
          zoom: targetCam.zoom,
          bearing: targetCam.bearing,
          pitch: targetCam.pitch,
        })
      } catch {
        // 地图销毁期忽略 / Ignore during teardown
      } finally {
        syncLeader = null
      }
    }
    syncCameraFromRef.current = syncCameraFrom

    const onLeftMove = (): void => syncCameraFrom('left')
    const onRightMove = (): void => {
      if (modeRef.current === 'sideBySide') syncCameraFrom('right')
    }
    left.on('move', onLeftMove)
    right.on('move', onRightMove)

    const notifyCamera = (): void => {
      const rt = leftRtRef.current
      if (!rt || rt.disposed) return
      const c = left.getCenter()
      const [lng, lat] = convertCompareCenter([c.lng, c.lat], rt.isGcj02.current, mainIsGcj02Ref.current)
      onCameraSyncRef.current?.({
        center: [lng, lat],
        zoom: left.getZoom(),
        bearing: left.getBearing(),
        pitch: left.getPitch(),
      })
    }
    const scheduleDeckViewportRefresh = (side: 'left' | 'right'): void => {
      const rt = side === 'left' ? leftRtRef.current : rightRtRef.current
      if (!rt || rt.disposed || !rt.deckRef.current) return
      if (rt.viewportTimer != null) clearTimeout(rt.viewportTimer)
      rt.viewportTimer = setTimeout(() => {
        rt.viewportTimer = null
        if (!rt.disposed) rt.deckRef.current?.viewportRefresh(summariesRef.current[side])
      }, 350)
    }
    const onLeftMoveEnd = (): void => {
      notifyCamera()
      scheduleDeckViewportRefresh('left')
    }
    const onRightMoveEnd = (): void => {
      scheduleDeckViewportRefresh('right')
    }
    const onLeftZoom = (): void => { leftRtRef.current?.deckRef.current?.applyZoomRange() }
    const onRightZoom = (): void => { rightRtRef.current?.deckRef.current?.applyZoomRange() }
    const onLeftZoomEnd = (): void => {
      leftRtRef.current?.deckRef.current?.syncRawTiers(summariesRef.current.left)
      leftRtRef.current?.deckRef.current?.applyZoomRange()
    }
    const onRightZoomEnd = (): void => {
      rightRtRef.current?.deckRef.current?.syncRawTiers(summariesRef.current.right)
      rightRtRef.current?.deckRef.current?.applyZoomRange()
    }
    const clearPopupOnMove = (): void => { setPopup(null) }
    const onLeftClick = (e: MapMouseEvent): void => { handleMapClickRef.current('left', e) }
    const onRightClick = (e: MapMouseEvent): void => {
      if (modeRef.current === 'sideBySide') handleMapClickRef.current('right', e)
    }

    left.on('moveend', onLeftMoveEnd)
    right.on('moveend', onRightMoveEnd)
    left.on('zoom', onLeftZoom)
    right.on('zoom', onRightZoom)
    left.on('zoomend', onLeftZoomEnd)
    right.on('zoomend', onRightZoomEnd)
    left.on('movestart', clearPopupOnMove)
    left.on('zoomstart', clearPopupOnMove)
    right.on('movestart', clearPopupOnMove)
    right.on('zoomstart', clearPopupOnMove)
    left.on('click', onLeftClick)
    right.on('click', onRightClick)

    let ro: ResizeObserver | null = null
    const resizeBoth = (): void => {
      try { left.resize(); right.resize() } catch { /* ignore */ }
    }
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => { resizeBoth() })
      if (rootRef.current) ro.observe(rootRef.current)
      ro.observe(leftEl)
      ro.observe(rightEl)
    }
    resizeBoth()
    setReady((n) => n + 1)

    return () => {
      ro?.disconnect()
      runSideRef.current = async () => {}
      syncCameraFromRef.current = () => {}
      left.off('style.load', onLeftStyleLoad)
      right.off('style.load', onRightStyleLoad)
      left.off('move', onLeftMove)
      right.off('move', onRightMove)
      left.off('moveend', onLeftMoveEnd)
      right.off('moveend', onRightMoveEnd)
      left.off('zoom', onLeftZoom)
      right.off('zoom', onRightZoom)
      left.off('zoomend', onLeftZoomEnd)
      right.off('zoomend', onRightZoomEnd)
      left.off('movestart', clearPopupOnMove)
      left.off('zoomstart', clearPopupOnMove)
      right.off('movestart', clearPopupOnMove)
      right.off('zoomstart', clearPopupOnMove)
      left.off('click', onLeftClick)
      right.off('click', onRightClick)
      disposeSideRuntime(leftRtRef.current)
      disposeSideRuntime(rightRtRef.current)
      leftRtRef.current = null
      rightRtRef.current = null
      leftMapRef.current = null
      rightMapRef.current = null
      try { left.removeControl(navControl) } catch { /* ignore */ }
      try { left.remove() } catch { /* ignore */ }
      try { right.remove() } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 模式切换：更新右图交互态、右侧导航控件与画布尺寸，切回联动时立刻对齐双屏相机 / Mode switch: update right map interactivity, controls, resize, and realign synced camera
  useEffect(() => {
    const left = leftMapRef.current
    const right = rightMapRef.current
    if (!left || !right || !ready) return
    const isSideBySide = mode === 'sideBySide'
    setMapInteractive(right, isSideBySide)
    setPopup(null)

    let rightNav: maplibregl.NavigationControl | null = null
    if (isSideBySide) {
      rightNav = new maplibregl.NavigationControl({ showZoom: true, showCompass: true, visualizePitch: false })
      try { right.addControl(rightNav, 'top-right') } catch { rightNav = null }
    }

    const rafId = window.requestAnimationFrame(() => {
      try {
        left.resize()
        right.resize()
        if (effectiveCompareSyncView(mode, syncViewRef.current)) {
          syncCameraFromRef.current('left')
        }
      } catch { /* ignore */ }
    })

    return () => {
      window.cancelAnimationFrame(rafId)
      if (rightNav) {
        try { right.removeControl(rightNav) } catch { /* ignore */ }
      }
    }
  }, [mode, ready])

  // 并排模式下重新开启联动：立刻把右侧对齐到左侧视图 / Re-enabling sync in side-by-side aligns right pane to left immediately
  useEffect(() => {
    if (!ready) return
    if (effectiveCompareSyncView(mode, syncView)) {
      syncCameraFromRef.current('left')
    }
  }, [mode, syncView, ready])

  // 每侧独立底图 / 显示底图变化：按侧更新样式并独立转换该侧 GCJ-02/WGS-84 坐标，禁止静默错位 / Per-side basemap effect with independent CRS conversion
  useEffect(() => {
    const left = leftMapRef.current
    const right = rightMapRef.current
    const leftRt = leftRtRef.current
    const rightRt = rightRtRef.current
    if (!left || !right || !leftRt || !rightRt) return
    const leftChanged = leftStyleSigRef.current !== leftStyleSig
    const rightChanged = rightStyleSigRef.current !== rightStyleSig
    if (!leftChanged && !rightChanged) return
    leftStyleSigRef.current = leftStyleSig
    rightStyleSigRef.current = rightStyleSig

    const nextLeftDef = effectiveBaseMapOf(leftBaseMap ?? baseMap, baseTileUrl, tiandituKey, cartoKey)
    const nextRightDef = effectiveBaseMapOf(rightBaseMap ?? baseMap, baseTileUrl, tiandituKey, cartoKey)

    const updateSideBaseMap = (
      rt: CompareSideRuntime,
      changed: boolean,
      def: BaseMapDef,
    ): void => {
      if (!changed) return
      const prevGcj = rt.isGcj02.current
      const nextGcj = showBasemap ? isGcj02Basemap(def, baseTileUrl) : prevGcj
      rt.isGcj02.current = nextGcj
      if (prevGcj !== nextGcj) {
        try {
          const c = rt.map.getCenter()
          const [lng, lat] = convertCompareCenter([c.lng, c.lat], prevGcj, nextGcj)
          rt.map.jumpTo({ center: [lng, lat] })
        } catch { /* ignore */ }
      }
      if (showBasemap) {
        void applyCompareBaseMap(rt.map, def, baseTileUrl, tiandituKey, cartoKey)
      } else {
        try { rt.map.setStyle(emptyCompareStyle(), { diff: false }) } catch { /* ignore */ }
      }
      if (prevGcj !== nextGcj) {
        void runSideRef.current(rt.side, true)
      }
    }

    updateSideBaseMap(leftRt, leftChanged, nextLeftDef)
    updateSideBaseMap(rightRt, rightChanged, nextRightDef)
  }, [leftStyleSig, rightStyleSig, leftBaseMap, rightBaseMap, baseMap, baseTileUrl, tiandituKey, cartoKey, showBasemap])

  // 图层摘要/选择变化：各自按侧增量同步 / Summary or selection changes sync incrementally per side
  useEffect(() => {
    if (!ready) return
    void runSideRef.current('left', false)
    void runSideRef.current('right', false)
  }, [leftSummaries, rightSummaries, ready])

  // 弹窗内容 DOM 更新 / Popup content update
  useEffect(() => {
    const host = popupContentRef.current
    if (!host || !popup) return
    host.replaceChildren(popup.content)
  }, [popup])

  // 属性点选：卷帘按拉动条左/右决定查询哪侧地图，并排按点击所在分屏直接查询 / Attribute pick routes by split position (swipe) or pane (side-by-side)
  handleMapClickRef.current = (sourceSide: 'left' | 'right', e: MapMouseEvent): void => {
    const left = leftMapRef.current
    const right = rightMapRef.current
    if (!left || !right) return
    let side: 'left' | 'right' = sourceSide
    let popupX = e.point.x
    if (modeRef.current === 'swipe') {
      const width = left.getContainer().clientWidth || 1
      const onRight = (e.point.x / width) * 100 >= splitPctRef.current
      side = onRight ? 'right' : 'left'
    } else if (sourceSide === 'right') {
      popupX = (rightElRef.current?.offsetLeft ?? 0) + e.point.x
    }
    const map = side === 'right' ? right : left
    const summaries = summariesRef.current[side]
    if (summaries.length === 0) {
      setPopup(null)
      return
    }
    const datasetSelected = summaries.some((s) => s.id === 'dataset')
    const usable = (f: MapGeoJSONFeature): boolean => {
      const id = f.layer.id
      if (isSelectionLayerId(id)) return false
      if (id.startsWith('gis-')) return true
      return id === 'data-points' && datasetSelected
    }
    let hits = map.queryRenderedFeatures(e.point).filter(usable)
    if (hits.length === 0) {
      const tol = 8
      hits = map.queryRenderedFeatures([
        [e.point.x - tol, e.point.y - tol],
        [e.point.x + tol, e.point.y + tol],
      ]).filter(usable)
    }
    if (hits.length === 0) {
      setPopup(null)
      return
    }

    const clusterHit = hits.find((f) => f.properties?.cluster_id != null)
    if (clusterHit) {
      setPopup(null)
      const coords = (clusterHit.geometry as { coordinates?: unknown })?.coordinates
      const src = map.getSource(clusterHit.source) as GeoJSONSource | undefined
      const clusterId = clusterHit.properties?.cluster_id
      if (Array.isArray(coords) && coords.length >= 2 && typeof src?.getClusterExpansionZoom === 'function' && clusterId != null) {
        src.getClusterExpansionZoom(clusterId as number)
          .then((z) => {
            const zoom = typeof z === 'number' ? z : undefined
            const easeTarget = modeRef.current === 'sideBySide' ? map : left
            easeTarget.easeTo({
              center: [Number(coords[0]), Number(coords[1])],
              ...(zoom != null ? { zoom: Math.max(easeTarget.getZoom() + 1, zoom) } : {}),
            })
          })
          .catch(() => {})
      }
      return
    }

    const coincidentHit = hits.find((f) => f.properties?.__cluster === true)
    if (coincidentHit) {
      const lid = /^gis-(.+)-cluster(?:-count)?$/.exec(coincidentHit.layer.id)?.[1] ?? null
      const count = Number(coincidentHit.properties?.point_count ?? 0)
      const membersRaw = coincidentHit.properties?.__members
      const members = Array.isArray(membersRaw)
        ? membersRaw.map(Number).filter((n) => Number.isInteger(n) && n >= 0)
        : []
      const key = Date.now()
      if (lid && members.length > 0) {
        const loading = document.createElement('div')
        loading.className = styles.popupRoot ?? ''
        loading.textContent = tRef.current('attr.loading')
        setPopup({ x: popupX, y: e.point.y, content: loading, key })
        void apiFetch(sessionUrl(sessionRef.current, `/webgis/layer-attrs?id=${encodeURIComponent(lid)}&rows=${encodeURIComponent(members.slice(0, 100).join(','))}`), { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() as Promise<{ keys?: string[]; rows?: Array<Record<string, unknown>>; total?: number }> : null))
          .then((d) => {
            if (!d) { setPopup((prev) => (prev?.key === key ? null : prev)); return }
            const el = buildClusterPopupContent({ count: d.total ?? count, rows: d.rows ?? [] }, tRef.current)
            setPopup((prev) => (prev?.key === key ? { ...prev, content: el } : prev))
          })
          .catch(() => { setPopup((prev) => (prev?.key === key ? null : prev)) })
      } else {
        setPopup({ x: popupX, y: e.point.y, content: buildClusterPopupContent({ count, rows: [] }, tRef.current), key })
      }
      return
    }

    const hit = hits.find((f) => f.properties?.cluster_id == null) ?? hits[0]!
    const key = Date.now()
    const lightId = hit.properties?.[RENDER_LAYER_KEY]
    const lightRow = hit.properties?.[RENDER_ROW_KEY]
    if (typeof lightId === 'string' && typeof lightRow === 'number') {
      const loading = document.createElement('div')
      loading.className = styles.popupRoot ?? ''
      loading.textContent = tRef.current('attr.loading')
      setPopup({ x: popupX, y: e.point.y, content: loading, key })
      void apiFetch(sessionUrl(sessionRef.current, `/webgis/layer-row?id=${encodeURIComponent(lightId)}&row=${lightRow}`), { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() as Promise<{ ok?: boolean; name?: string; attrs?: Record<string, unknown> }> : null))
        .then((d) => {
          if (!d?.ok || !d.attrs) { setPopup((prev) => (prev?.key === key ? null : prev)); return }
          const feat: FeaturePayload = {
            id: null,
            layer: d.name ?? lightId,
            source: 'layer',
            geometryType: hit.geometry?.type ?? null,
            properties: d.attrs,
          }
          const el = buildPopupContent(feat, tRef.current, () => {})
          setPopup((prev) => (prev?.key === key ? { ...prev, content: el } : prev))
        })
        .catch(() => { setPopup((prev) => (prev?.key === key ? null : prev)) })
      return
    }

    const feature: FeaturePayload = {
      id: hit.id ?? null,
      layer: hit.layer.id,
      source: hit.source ?? '',
      geometryType: hit.geometry?.type ?? null,
      properties: hit.properties ?? {},
    }
    setPopup({ x: popupX, y: e.point.y, content: buildPopupContent(feature, tRef.current, () => {}), key })
  }

  const resetSplitTo50 = (): void => {
    splitPctRef.current = 50
    setSplitPct(50)
  }
  const onDividerPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    sliderDraggingRef.current = true
    setDraggingSlider(true)
    showSplitReadout()
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    updateSplitFromClientX(e.clientX)
  }
  const onDividerPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!sliderDraggingRef.current) return
    e.preventDefault()
    updateSplitFromClientX(e.clientX)
  }
  const endSliderDrag = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!sliderDraggingRef.current) return
    sliderDraggingRef.current = false
    setDraggingSlider(false)
    hideSplitReadoutSoon(460)
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
  }
  const onDividerDoubleClick = (e: ReactMouseEvent<HTMLDivElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    resetSplitTo50()
    showSplitReadout()
    hideSplitReadoutSoon(900)
  }
  const onDividerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      setSplitPct((v) => clampComparePct(v - 2))
      showSplitReadout()
      hideSplitReadoutSoon(700)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      setSplitPct((v) => clampComparePct(v + 2))
      showSplitReadout()
      hideSplitReadoutSoon(700)
    } else if (e.key === 'Home') {
      e.preventDefault()
      setSplitPct(0)
      showSplitReadout()
      hideSplitReadoutSoon(700)
    } else if (e.key === 'End') {
      e.preventDefault()
      setSplitPct(100)
      showSplitReadout()
      hideSplitReadoutSoon(700)
    }
  }

  const isSideBySide = mode === 'sideBySide'
  const showSideBaseMapSelect = showBasemap && Boolean(baseMaps && baseMaps.length > 0 && onChangeSideBaseMap)
  const leftSummaryLabel = leftSummaries.length === 0
    ? t('compare.leftEmpty')
    : leftSummaries.length > 1
      ? `${dispLayerName(leftSummaries[0]!.name)} +${leftSummaries.length - 1}`
      : dispLayerName(leftSummaries[0]!.name)
  const rightSummaryLabel = rightSummaries.length === 0
    ? t('compare.rightEmpty')
    : rightSummaries.length > 1
      ? `${dispLayerName(rightSummaries[0]!.name)} +${rightSummaries.length - 1}`
      : dispLayerName(rightSummaries[0]!.name)
  const leftActiveBaseMapName = (leftBaseMap ?? baseMap).name
  const rightActiveBaseMapName = (rightBaseMap ?? baseMap).name

  return (
    <div
      ref={rootRef}
      className={`${styles.compareRoot}${isSideBySide ? ` ${styles.compareSideBySide}` : ''}${draggingSlider ? ` ${styles.compareDragging}` : ''}`}
      data-compare-mode={mode}
      data-compare-sync={syncView ? 'true' : 'false'}
    >
      <div
        ref={leftElRef}
        className={styles.compareMapLeft}
        style={isSideBySide
          ? { position: 'absolute', top: 0, bottom: 0, left: 0, width: '50%' }
          : { position: 'absolute', inset: 0 }}
      />
      <div
        ref={rightElRef}
        className={styles.compareMapRight}
        style={isSideBySide
          ? { position: 'absolute', top: 0, bottom: 0, left: '50%', width: '50%', pointerEvents: 'auto' }
          : { position: 'absolute', inset: 0, clipPath: `inset(0 0 0 ${splitPct}%)` }}
      />

      {showBasemap && isSideBySide ? (
        <>
          {leftEffectiveBaseMap.attribution && (
            <div className={`${styles.mapAttribution} ${styles.compareAttrLeft}`} data-map-attribution="" title={leftEffectiveBaseMap.attribution}>
              {leftEffectiveBaseMap.attribution}
            </div>
          )}
          {rightEffectiveBaseMap.attribution && (
            <div className={styles.mapAttribution} data-map-attribution="" title={rightEffectiveBaseMap.attribution}>
              {rightEffectiveBaseMap.attribution}
            </div>
          )}
        </>
      ) : (
        showBasemap && leftEffectiveBaseMap.attribution && (
          <div className={styles.mapAttribution} data-map-attribution="" title={leftEffectiveBaseMap.attribution}>
            {leftEffectiveBaseMap.attribution}
          </div>
        )
      )}

      {/* 双图例：直接复用主图 MapLegendOverlay，左右半屏各 1 个固定左下角（Dock 上方） / Dual legends reusing MapLegendOverlay, one per half-pane anchored bottom-left above the dock */}
      {showLegend && (
        <>
          <div className={styles.compareLegendPaneLeft}>
            <MapLegendOverlay
              rows={leftLegendRows}
              t={t}
              corner="bottom-left"
              allowCornerSwitch={false}
              title={t('compare.leftLegendTitle')}
              className={styles.compareLegendOverlay}
              collapsed={leftLegendCollapsed}
              onCollapsedChange={setLeftLegendCollapsed}
              onCornerChange={ignoreCornerChange}
            />
          </div>
          <div className={styles.compareLegendPaneRight}>
            <MapLegendOverlay
              rows={rightLegendRows}
              t={t}
              corner="bottom-left"
              allowCornerSwitch={false}
              title={t('compare.rightLegendTitle')}
              className={styles.compareLegendOverlay}
              collapsed={rightLegendCollapsed}
              onCollapsedChange={setRightLegendCollapsed}
              onCornerChange={ignoreCornerChange}
            />
          </div>
        </>
      )}

      {(layerMenuSide || exportMenuOpen) && (
        <div
          className={styles.compareMenuOverlay}
          onPointerDown={() => closeDockMenus()}
          onContextMenu={(e) => {
            e.preventDefault()
            closeDockMenus()
          }}
        />
      )}

      {/* 顶角极简侧边标牌：L/R 微标 + 图层摘要 + 自定义底图切换（彻底替代旧顶栏原生 select） / Minimal corner badges */}
      {(['left', 'right'] as const).map((side) => {
        const isLeft = side === 'left'
        const names = isLeft ? leftNames : rightNames
        const shortLabel = isLeft ? leftSummaryLabel : rightSummaryLabel
        const emptyLabel = t(isLeft ? 'compare.leftEmpty' : 'compare.rightEmpty')
        const sideLabel = isLeft ? t('compare.leftLabel') : t('compare.rightLabel')
        const activeBaseMapName = isLeft ? leftActiveBaseMapName : rightActiveBaseMapName
        const selectedBaseMapId = isLeft ? leftBaseMapId : rightBaseMapId
        const menuOpen = layerMenuSide === side
        return (
          <div
            key={side}
            className={`${styles.compareBadge}${isLeft ? ` ${styles.compareBadgeLeft}` : ` ${styles.compareBadgeRight}`}`}
            data-compare-badge={side}
            data-layer-open={isLeft ? (layerPanelOpen ? 'true' : 'false') : undefined}
            title={`${sideLabel}: ${names || emptyLabel}`}
          >
            <span
              className={`${styles.compareBadgeTag}${isLeft ? ` ${styles.compareBadgeTagLeft}` : ` ${styles.compareBadgeTagRight}`}`}
              aria-hidden="true"
            >
              {isLeft ? 'L' : 'R'}
            </span>
            <button
              type="button"
              className={styles.compareBadgeLayersBtn}
              onClick={() => { closeDockMenus(); onEditSelection() }}
              title={`${sideLabel}: ${names || emptyLabel} — ${t('compare.adjust')}`}
              aria-label={`${sideLabel}: ${names || emptyLabel} — ${t('compare.adjust')}`}
              data-compare-badge-layers={side}
            >
              <span className={styles.compareBadgeLayersText}>{shortLabel}</span>
            </button>
            {showSideBaseMapSelect && (
              <>
                <span className={styles.compareBadgeDot} aria-hidden="true">·</span>
                <div className={styles.compareBadgeBaseWrap}>
                  <button
                    type="button"
                    className={`${styles.compareBadgeBaseBtn}${menuOpen ? ` ${styles.compareBadgeBaseBtnOpen}` : ''}`}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    aria-label={`${t('compare.switchBaseMap')}: ${activeBaseMapName}`}
                    title={`${activeBaseMapName} — ${t('compare.switchBaseMap')}`}
                    onClick={() => {
                      setExportMenuOpen(false)
                      setLayerMenuSide((prev) => (prev === side ? null : side))
                    }}
                    data-compare-basemap-btn={side}
                  >
                    <span>{activeBaseMapName}</span>
                    <span className={styles.compareBadgeCaret} aria-hidden="true">▾</span>
                  </button>
                  {menuOpen && (
                    <div className={styles.compareBadgeMenu} role="menu" aria-label={t(isLeft ? 'compare.leftBaseMap' : 'compare.rightBaseMap')}>
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={selectedBaseMapId == null}
                        className={`${styles.compareBadgeMenuItem}${selectedBaseMapId == null ? ` ${styles.compareBadgeMenuItemActive}` : ''}`}
                        onClick={() => {
                          onChangeSideBaseMap?.(side, null)
                          setLayerMenuSide(null)
                        }}
                      >
                        <span>{t('compare.followMainBaseMap')} ({baseMap.name})</span>
                        {selectedBaseMapId == null && <span className={styles.compareBadgeMenuItemCheck} aria-hidden="true">✓</span>}
                      </button>
                      {(baseMaps ?? []).map((bm) => (
                        <button
                          key={bm.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selectedBaseMapId === bm.id}
                          className={`${styles.compareBadgeMenuItem}${selectedBaseMapId === bm.id ? ` ${styles.compareBadgeMenuItemActive}` : ''}`}
                          onClick={() => {
                            onChangeSideBaseMap?.(side, bm.id)
                            setLayerMenuSide(null)
                          }}
                        >
                          <span>{bm.name}</span>
                          {selectedBaseMapId === bm.id && <span className={styles.compareBadgeMenuItemCheck} aria-hidden="true">✓</span>}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )
      })}

      {crsMismatch.mixed && (
        <div className={styles.compareCrsWarn} role="status" data-compare-crs-warn="">
          {crsMismatch.swipeDistortionWarning
            ? t('compare.crsMismatchSwipe', { left: crsMismatch.leftCrs, right: crsMismatch.rightCrs })
            : t('compare.crsMismatchSideBySide', { left: crsMismatch.leftCrs, right: crsMismatch.rightCrs })}
        </div>
      )}

      {leftSummaries.length === 0 && (
        <div className={`${styles.compareEmptyHint} ${styles.compareEmptyLeft}`}>{t('compare.leftEmpty')}</div>
      )}
      {rightSummaries.length === 0 && (
        <div className={`${styles.compareEmptyHint} ${styles.compareEmptyRight}`}>{t('compare.rightEmpty')}</div>
      )}

      {isSideBySide ? (
        <div className={styles.compareSeam} aria-hidden="true" />
      ) : (
        <div
          className={styles.compareDivider}
          style={{ left: `${splitPct}%` }}
          role="separator"
          aria-orientation="vertical"
          aria-label={t('compare.dividerAria')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(splitPct)}
          tabIndex={0}
          title={t('compare.dividerResetHint')}
          onPointerDown={onDividerPointerDown}
          onPointerMove={onDividerPointerMove}
          onPointerUp={endSliderDrag}
          onPointerCancel={endSliderDrag}
          onPointerEnter={showSplitReadout}
          onPointerLeave={() => { if (!sliderDraggingRef.current) hideSplitReadoutSoon(180) }}
          onDoubleClick={onDividerDoubleClick}
          onKeyDown={onDividerKeyDown}
        >
          <div className={styles.compareDividerLine} />
          <span
            className={`${styles.compareSplitReadout}${showSplitHud || draggingSlider ? ` ${styles.compareSplitReadoutVisible}` : ''}`}
            aria-hidden="true"
          >
            {Math.round(splitPct)}%
          </span>
          <div className={styles.compareHandle} aria-hidden="true">
            <span className={styles.compareHandleChevron}>‹</span>
            <span className={styles.compareHandleChevron}>›</span>
          </div>
          {/* 无障碍重置入口（视觉上隐藏；可见的独立 Reset 按钮已移除，改为双击分割线 / 手柄重置） / Visually hidden a11y reset affordance; the visible Reset button is replaced by double-click reset */}
          <button
            type="button"
            className={styles.compareSrOnly}
            disabled={splitPct === 50}
            tabIndex={-1}
            aria-label={t('compare.resetSplit')}
            onClick={resetSplitTo50}
          >
            {t('compare.resetSplitTip')}
          </button>
        </div>
      )}

      {/* 底部居中悬浮 Dock：模式切换 + 无边框图标操作组 + 温和「完成」退出 / Bottom-center floating compare dock */}
      <div className={styles.compareDock} role="toolbar" aria-label={t('compare.title')} data-compare-dock="">
        {onChangeMode && (
          <div className={styles.compareModeGroup} role="group" aria-label={t('compare.title')}>
            <button
              type="button"
              className={`${styles.compareModeBtn}${!isSideBySide ? ` ${styles.compareModeBtnActive}` : ''}`}
              aria-pressed={!isSideBySide}
              onClick={() => onChangeMode('swipe')}
            >
              {t('compare.modeSwipe')}
            </button>
            <button
              type="button"
              className={`${styles.compareModeBtn}${isSideBySide ? ` ${styles.compareModeBtnActive}` : ''}`}
              aria-pressed={isSideBySide}
              onClick={() => onChangeMode('sideBySide')}
            >
              {t('compare.modeSplitShort')}
            </button>
          </div>
        )}
        {onChangeMode && <span className={styles.compareDockDivider} aria-hidden="true" />}
        <button
          type="button"
          className={styles.compareDockBtn}
          onClick={onEditSelection}
          title={t('compare.adjust')}
          aria-label={t('compare.adjust')}
          data-compare-dock-action="layers"
        >
          <DockLayersGlyph />
        </button>
        <button
          type="button"
          className={`${styles.compareDockBtn}${showBasemap ? ` ${styles.compareDockBtnActive}` : ''}`}
          aria-pressed={showBasemap}
          onClick={() => onToggleBasemap(!showBasemap)}
          title={t('compare.showBasemap')}
          aria-label={t('compare.showBasemap')}
          data-compare-dock-action="basemap"
        >
          <DockBasemapGlyph />
        </button>
        <button
          type="button"
          className={`${styles.compareDockBtn}${showLegend ? ` ${styles.compareDockBtnActive}` : ''}`}
          aria-pressed={showLegend}
          onClick={() => onToggleLegend?.(!showLegend)}
          title={t('compare.showLegend')}
          aria-label={t('compare.showLegend')}
          data-compare-dock-action="legend"
        >
          <DockLegendGlyph />
        </button>
        {isSideBySide && onChangeSyncView && (
          <button
            type="button"
            className={`${styles.compareDockBtn}${syncView ? ` ${styles.compareDockBtnActive}` : ''}`}
            aria-pressed={syncView}
            onClick={() => onChangeSyncView(!syncView)}
            title={t('compare.syncViewTip')}
            aria-label={t('compare.syncView')}
            data-compare-dock-action="sync"
          >
            <DockLinkGlyph />
          </button>
        )}
        {onQuickExport && (
          <div className={styles.compareDockExportWrap}>
            <button
              type="button"
              className={`${styles.compareDockBtn}${exportMenuOpen ? ` ${styles.compareDockBtnActive}` : ''}`}
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              onClick={() => {
                setLayerMenuSide(null)
                setExportMenuOpen((v) => !v)
              }}
              title={t('compare.exportPngTip')}
              aria-label={t('compare.exportMenu')}
              data-compare-dock-action="export"
            >
              <DockExportGlyph />
            </button>
            {exportMenuOpen && (
              <div className={styles.compareDockMenu} role="menu" aria-label={t('compare.exportMenu')}>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.compareDockMenuItem}
                  onClick={() => {
                    setExportMenuOpen(false)
                    onQuickExport('download')
                  }}
                >
                  {t('compare.exportPng')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.compareDockMenuItem}
                  onClick={() => {
                    setExportMenuOpen(false)
                    onQuickExport('copy')
                  }}
                >
                  {t('compare.copyPng')}
                </button>
              </div>
            )}
          </div>
        )}
        <span className={styles.compareDockDivider} aria-hidden="true" />
        <button
          type="button"
          className={styles.compareDockDone}
          onClick={onExit}
          title={t('compare.exitTip')}
          data-compare-dock-action="done"
        >
          {t('compare.done')}
        </button>
      </div>

      {popup && (
        <div
          className={styles.comparePopup}
          style={{ left: `${popup.x}px`, top: `${popup.y}px` }}
          role="dialog"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <button type="button" className={styles.comparePopupClose} aria-label={t('compare.cancel')} onClick={closePopup}>
            ×
          </button>
          <div ref={popupContentRef} className={styles.comparePopupBody} />
        </div>
      )}
    </div>
  )
})

/** 把底图应用到对比地图（复用 applyBaseMap 的整重建策略）。 / Apply a basemap to a compare map using the existing full-rebuild strategy. */
async function applyCompareBaseMap(
  map: MapLibreMap,
  def: BaseMapDef,
  baseTileUrl: string,
  tiandituKey: string,
  cartoKey = '',
): Promise<void> {
  await applyBaseMap(map, def, [baseTileUrl || AMAP_VEC_TILES], tiandituKey, cartoKey)
}
