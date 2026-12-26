/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 图层对比纯逻辑：可对比图层过滤（含 Deck.gl 解锁与 3D Tiles/离线瓦片排除）、左右分组与叠加排序、
 * 卷帘/并排模式与同步视图规约、WGS-84/GCJ-02 混排判定与坐标转换、滑块比例钳制。
 * Pure compare logic: eligibility filter (with Deck.gl unlock and tile3d/tile exclusion), left/right grouping
 * and stacking order, swipe/side-by-side mode & sync rules, WGS-84/GCJ-02 mismatch detection & conversion,
 * and slider clamping.
 */
import { DECK_MODES } from './map-render-spec.js'
import { gcj02ToWgs84, wgs84ToGcj02 } from '@duckmap/shared/crs-gcj02'
import type { LayerSummary } from './gis-types.js'
import type { ExportLayoutStyle, ExportOrientation, ExportPaperId } from './export-layout.js'
import type { LegendDisplayRow } from './legend-model.js'
import type { BaseMapDef } from '@duckmap/shared/basemaps'

export type CompareSide = 'left' | 'right'

/** 对比布局模式：卷帘（swipe）或并排双屏（sideBySide）。 / Compare layout mode: swipe or side-by-side. */
export type CompareMode = 'swipe' | 'sideBySide'

export interface CompareViewConfig {
  mode: CompareMode
  /** 左右相机同步（swipe 恒为 true；sideBySide 可切换联动/独立漫游）。 / Left/right camera sync (always true for swipe; toggleable for side-by-side). */
  syncView: boolean
  /** 每侧独立底图 id；null = 跟随当前主底图。 / Per-side basemap id; null follows the main basemap. */
  leftBaseMapId: string | null
  rightBaseMapId: string | null
}

export const DEFAULT_COMPARE_CONFIG: CompareViewConfig = {
  mode: 'swipe',
  syncView: true,
  leftBaseMapId: null,
  rightBaseMapId: null,
}

export interface CompareEligibilityOpts {
  /** 允许 Deck.gl 图层（arc/trips/wall/radial 与 renderer==='deck' 的普通几何）进入对比。 / Allow Deck.gl layers in compare. */
  allowDeck?: boolean
}

export const COMPARE_ALLOW_DECK_OPTS: CompareEligibilityOpts = { allowDeck: true }

export type CompareIneligibleReason = 'tile3d' | 'tile' | 'raster-no-url' | 'deck-disabled'

/** 是否需要 Deck.gl 控制器渲染的图层（arc/trips/wall/radial 或 renderer==='deck'；不含 tile3d/tile/raster）。 / Whether a layer requires DeckController rendering. */
export function isDeckCompareLayer(layer: LayerSummary): boolean {
  const mode: string = layer.mode
  if (mode === 'tile3d' || mode === 'tile' || mode === 'raster') return false
  return DECK_MODES.has(layer.mode) || layer.renderer === 'deck'
}

/** 返回图层不可参与对比的原因；可参与时返回 null。 / Return why a layer cannot join compare, or null if eligible. */
export function compareIneligibleReason(
  layer: LayerSummary,
  opts: CompareEligibilityOpts = {},
): CompareIneligibleReason | null {
  const mode: string = layer.mode
  if (mode === 'tile3d') return 'tile3d'
  if (mode === 'tile') return 'tile'
  if (mode === 'raster') return layer.raster?.url ? null : 'raster-no-url'
  if (isDeckCompareLayer(layer)) return opts.allowDeck ? null : 'deck-disabled'
  return null
}

/** 是否可作为对比图层（tile3d 与 tile 始终排除；Deck.gl 图层由 opts.allowDeck 控制）。 / Whether a layer can join compare (tile3d and tile are always excluded; Deck.gl layers are controlled by opts.allowDeck). */
export function isCompareEligibleLayer(layer: LayerSummary, opts: CompareEligibilityOpts = {}): boolean {
  return compareIneligibleReason(layer, opts) === null
}

/**
 * 同侧叠加顺序 rank（数值越大越靠上）：栅格 0 < 面 1 < 线 2 < 点 3；deck 特效置顶为 4。
 * 蜂窝按面渲染归入面；混合几何按最高优先级几何类型归类。
 * Stacking rank (higher = on top): raster 0 < polygon 1 < line 2 < point 3; deck effects rank 4 (top).
 */
export function compareLayerRank(layer: LayerSummary): number {
  if (layer.mode === 'raster') return 0
  if (layer.mode === 'hex') return 1
  if (DECK_MODES.has(layer.mode)) return 4
  const types = layer.geometryTypes ?? []
  if (types.some((t) => t.includes('Point'))) return 3
  if (types.some((t) => t.includes('LineString'))) return 2
  return 1
}

/** 按 id 列表取出某侧摘要并按「栅格→面→线→点→deck 特效」自下而上排序（同 rank 保持原图层列表顺序）。 / Filter side layers and sort bottom-to-top. */
export function compareSummaries(
  layers: readonly LayerSummary[],
  ids: readonly string[],
  opts: CompareEligibilityOpts = {},
): LayerSummary[] {
  const idSet = new Set(ids)
  const eligible = layers
    .map((layer, index) => ({ layer, index }))
    .filter(({ layer }) => idSet.has(layer.id) && isCompareEligibleLayer(layer, opts))
  eligible.sort((a, b) => {
    const rankDiff = compareLayerRank(a.layer) - compareLayerRank(b.layer)
    return rankDiff !== 0 ? rankDiff : a.index - b.index
  })
  return eligible.map(({ layer }) => layer)
}

/** 钳制拉动条百分比到 0–100；非有限值回退 50。 / Clamp slider percentage to 0-100 (invalid -> 50). */
export function clampComparePct(pct: number): number {
  if (!Number.isFinite(pct)) return 50
  return Math.max(0, Math.min(100, pct))
}

/** 清理已删除/不再支持/不存在的对比图层 id。 / Remove ids that no longer exist or are no longer eligible. */
export function pruneCompareIds(
  layers: readonly LayerSummary[],
  ids: readonly string[],
  opts: CompareEligibilityOpts = {},
): string[] {
  const eligible = new Set(layers.filter((l) => isCompareEligibleLayer(l, opts)).map((l) => l.id))
  return ids.filter((id) => eligible.has(id))
}

/** 计算生效的相机同步状态：卷帘模式恒为 true，并排模式尊重用户开关。 / Effective camera sync: always true in swipe mode, user-controlled in side-by-side mode. */
export function effectiveCompareSyncView(mode: CompareMode, syncView: boolean): boolean {
  switch (mode) {
    case 'sideBySide':
      return Boolean(syncView)
    case 'swipe':
    default:
      return true
  }
}

/** 规约对比配置（缺省补默认；swipe 下强制 syncView=true）。 / Normalize compare config (fills defaults; enforces syncView=true for swipe). */
export function normalizeCompareConfig(partial?: Partial<CompareViewConfig> | null): CompareViewConfig {
  const mode: CompareMode = partial?.mode === 'sideBySide' ? 'sideBySide' : 'swipe'
  const syncView = effectiveCompareSyncView(mode, partial?.syncView ?? DEFAULT_COMPARE_CONFIG.syncView)
  const leftBaseMapId = typeof partial?.leftBaseMapId === 'string' && partial.leftBaseMapId.trim() !== ''
    ? partial.leftBaseMapId
    : null
  const rightBaseMapId = typeof partial?.rightBaseMapId === 'string' && partial.rightBaseMapId.trim() !== ''
    ? partial.rightBaseMapId
    : null
  return { mode, syncView, leftBaseMapId, rightBaseMapId }
}

export type CompareCrs = 'WGS84' | 'GCJ02'

export interface CompareCrsMismatchInfo {
  mixed: boolean
  leftCrs: CompareCrs
  rightCrs: CompareCrs
  /** 卷帘模式下混用 WGS-84 与 GCJ-02 时，即使中心已换算对齐，分割线两侧仍可能因非线性偏移产生细微错位。 / In swipe mode, mixed WGS-84/GCJ-02 may still show slight non-linear offset across the split line even after center alignment. */
  swipeDistortionWarning: boolean
}

/** 检测左右底图是否存在 WGS-84 / GCJ-02 坐标系混排。 / Detect mixed WGS-84 and GCJ-02 basemaps across left and right panes. */
export function detectCompareCrsMismatch(
  leftIsGcj02: boolean,
  rightIsGcj02: boolean,
  mode: CompareMode,
  showBasemap: boolean,
): CompareCrsMismatchInfo {
  if (!showBasemap) {
    return { mixed: false, leftCrs: 'WGS84', rightCrs: 'WGS84', swipeDistortionWarning: false }
  }
  const leftCrs: CompareCrs = leftIsGcj02 ? 'GCJ02' : 'WGS84'
  const rightCrs: CompareCrs = rightIsGcj02 ? 'GCJ02' : 'WGS84'
  const mixed = leftCrs !== rightCrs
  return {
    mixed,
    leftCrs,
    rightCrs,
    swipeDistortionWarning: mixed && mode === 'swipe',
  }
}

/** 在左右两侧不同底图坐标系之间转换相机中心，避免同步或退出时出现静默偏移。 / Convert camera center between left and right basemap CRS to prevent silent offset during sync or exit. */
export function convertCompareCenter(
  center: readonly [number, number],
  fromGcj02: boolean,
  toGcj02: boolean,
): [number, number] {
  const lng = Number.isFinite(center[0]) ? center[0] : 0
  const lat = Number.isFinite(center[1]) ? center[1] : 0
  if (fromGcj02 === toGcj02) return [lng, lat]
  return toGcj02 ? wgs84ToGcj02(lng, lat) : gcj02ToWgs84(lng, lat)
}

export interface CompareCameraSnapshot {
  center: readonly [number, number]
  zoom: number
  bearing: number
  pitch: number
}

/** 相机近似相等判定（双屏双向同步防抖与防浮点回弹）。 / Epsilon check for cameras to prevent bidirectional sync oscillation. */
export function compareCamerasNearlyEqual(a: CompareCameraSnapshot, b: CompareCameraSnapshot): boolean {
  const EPS_DEG = 1e-7
  const EPS_VAL = 1e-4
  return (
    Math.abs(a.center[0] - b.center[0]) < EPS_DEG
    && Math.abs(a.center[1] - b.center[1]) < EPS_DEG
    && Math.abs(a.zoom - b.zoom) < EPS_VAL
    && Math.abs(a.bearing - b.bearing) < EPS_VAL
    && Math.abs(a.pitch - b.pitch) < EPS_VAL
  )
}

/* ---------------- 对比图导出接口 / Compare export interfaces ---------------- */

export interface CompareCaptureSide {
  map: import('maplibre-gl').Map
  rows: readonly LegendDisplayRow[]
  baseMap: BaseMapDef
  showBasemap: boolean
}

export interface CompareExportRequest {
  mode: CompareMode
  splitPct: number
  left: CompareCaptureSide
  right: CompareCaptureSide
  layout: ExportLayoutStyle
  paper: ExportPaperId
  orientation: ExportOrientation
  dpi: number
  scale2: boolean
  title?: string
  subtitle?: string
  note?: string
  /** 图例归属；shared 用左右合并去重后的 LegendModel。 / Legend side; shared uses the merged deduped LegendModel. */
  legendSide: 'shared' | 'left' | 'right'
  north?: boolean
  scale?: boolean
}
