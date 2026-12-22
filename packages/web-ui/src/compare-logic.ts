/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 图层卷帘对比纯逻辑：可对比图层过滤、左右分组与「点 > 线 > 面」叠加排序、滑块比例钳制。
 * Pure compare logic: eligibility filter, left/right grouping, point > line > polygon stacking order, slider clamping.
 */
import { DECK_MODES } from './map-render-spec.js'
import type { LayerSummary } from './gis-types.js'
import type { ExportLayoutStyle, ExportOrientation, ExportPaperId } from './export-layout.js'
import type { LegendDisplayRow } from './legend-model.js'
import type { BaseMapDef } from '@duckmap/shared/basemaps'

export type CompareSide = 'left' | 'right'

/** 对比布局模式：P0 仅启用卷帘；并排双屏为 P1 预留。 / Compare layout mode: swipe is active in P0; side-by-side is reserved for P1. */
export type CompareMode = 'swipe' | 'sideBySide'

export interface CompareViewConfig {
  mode: CompareMode
  /** 左右相机同步（swipe 恒为 true；sideBySide 可关）。 / Left/right camera sync (always true for swipe; optional for side-by-side). */
  syncView: boolean
  /** P1：每侧独立底图 id；null = 跟随当前主底图。 / P1: per-side basemap id; null follows the main basemap. */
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
  /** P1：允许 Deck.gl 图层（arc/trips/wall/radial 与 renderer==='deck' 的普通几何）进入对比。 / P1: allow Deck.gl layers in compare. */
  allowDeck?: boolean
}

/** 是否可作为对比图层（默认排除 deck 特效/大数据与 3D Tiles，行为与 P0 一致）。 / Whether a layer can join compare (deck/tile3d excluded by default, matching P0). */
export function isCompareEligibleLayer(layer: LayerSummary, opts: CompareEligibilityOpts = {}): boolean {
  const mode: string = layer.mode
  if (mode === 'tile3d' || mode === 'tile') return false
  if (mode === 'raster') return Boolean(layer.raster?.url)
  const isDeck = DECK_MODES.has(layer.mode) || layer.renderer === 'deck'
  if (isDeck) return Boolean(opts.allowDeck)
  return true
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

/** 按 id 列表取出某侧摘要并按「栅格→面→线→点」自下而上排序（同 rank 保持原图层列表顺序）。 / Filter side layers and sort bottom-to-top. */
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

/* ---------------- P1 并排双屏导出接口预留（本批只落类型，不启用 UI） / P1 side-by-side compare export interfaces (types only) ---------------- */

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
