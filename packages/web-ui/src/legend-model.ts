/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 统一图例模型（纯逻辑，无 DOM / React / MapLibre 运行时）：同源驱动画布图例浮层、快速导出与排版出图。
 * 支持普通矢量单符号、专题（分类/分级/连续色带/缺值）、瓦片子层（含栅格瓦片）、图表符号与抽样注记。
 *
 * Unified legend model (pure logic, no DOM / React / MapLibre runtime): feeds the on-canvas legend overlay,
 * quick export, and layout export from a single source. Covers regular vector symbols, thematic maps
 * (categorical / graduated / continuous ramp / missing values), tile sublayers (including raster tiles),
 * chart symbols, and sampling notes.
 */
import type { WebgisT } from './webgis-i18n.js'
import { NO_DATA_COLOR, type ThematicSpec } from './gis-types.js'
import {
  formatGraduatedRange,
  sampleContinuousRamp,
  type ChartSymbolSpec,
  type LayerVisualStyle,
} from '@duckmap/shared/map-style-presets'
import { colorForSublayerId } from '@duckmap/shared/tile-style'

export type LegendCorner = 'top-right' | 'bottom-right' | 'bottom-left' | 'top-left'

export const LEGEND_CORNERS: readonly LegendCorner[] = ['top-right', 'bottom-right', 'bottom-left', 'top-left']
export const LEGEND_CORNER_STORAGE_KEY = 'duckmap.legend.corner'
export const LEGEND_COLLAPSED_STORAGE_KEY = 'duckmap.legend.collapsed'

/** 结构兼容 LayerSummary（只有 id/name 必填），便于测试使用最小 fixture。 / Structurally compatible with LayerSummary (only id/name required), so tests can use minimal fixtures. */
export interface LegendSource {
  id: string
  name: string
  visible?: boolean
  showLegend?: boolean
  color?: string
  fillColor?: string
  pointRadius?: number
  pointStrokeWidth?: number
  visualStyle?: LayerVisualStyle
  geometryTypes?: string[]
  materialized?: boolean
  featureCount?: number
  totalCount?: number
  thematic?: ThematicSpecLike
  chartSymbol?: ChartSymbolSpec
  tile?: {
    provider: string
    tileKind: string
    minzoom?: number
    maxzoom?: number
    sublayers?: Array<{ id: string; label?: string; visible?: boolean; color?: string; geometryType?: string }>
  }
  /** 预留：可选线型（当前 LayerSummary 无此字段）。 / Reserved: optional line style (not present on LayerSummary yet). */
  lineStyle?: 'solid' | 'dashed' | 'dotted'
  /** 预留：可选点图标（未加载时用 fallback 色块表现）。 / Reserved: optional point icon (falls back to a color chip until loaded). */
  icon?: string
}

export type ThematicSpecLike = Omit<ThematicSpec, 'method'> & {
  method: ThematicSpec['method'] | 'continuous'
  continuous?: boolean
}

export type LegendSymbolKind = 'fill' | 'line' | 'circle' | 'gradient' | 'chart' | 'icon'
export type LegendLineStyle = 'solid' | 'dashed' | 'dotted'

export interface LegendChartSymbol {
  type: 'pie' | 'bar'
  series: Array<{ field: string; color: string }>
  backgroundColor?: string
  outlineColor?: string
  outlineWidth?: number
}

export type LegendSymbol =
  | { kind: 'fill'; fill: string; stroke?: string; strokeWidth?: number; lineStyle?: LegendLineStyle }
  | { kind: 'line'; stroke: string; strokeWidth?: number; lineStyle?: LegendLineStyle }
  | { kind: 'circle'; fill: string; stroke?: string; strokeWidth?: number; radiusPx?: number }
  | { kind: 'gradient'; colors: string[]; min: number | null; max: number | null; stroke?: string }
  | { kind: 'chart'; chart: LegendChartSymbol; fields: string[] }
  | { kind: 'icon'; icon?: string; fallbackFill: string; fallbackStroke?: string }

export type LegendEntryRole = 'single' | 'class' | 'gradient' | 'missing' | 'sublayer' | 'chart' | 'icon'

export interface LegendEntry {
  /** 稳定 id：`${layerId}:${role}:${index}`，供后续点击高亮/筛选定位。 / Stable id for future click highlight/filter hooks. */
  id: string
  layerId: string
  role: LegendEntryRole
  label: string
  note?: string
  symbol: LegendSymbol
  /** 预留：分类值 / 子层 id / 图表字段名。 / Reserved: category value / sublayer id / chart field. */
  value?: string
  /** 预留：分级区间（首尾可为 null，语义同 formatGraduatedRange）。 / Reserved: class interval. */
  range?: [number | null, number | null]
}

export interface LegendGroup {
  id: string
  layerId: string
  title: string
  note?: string
  entries: LegendEntry[]
  /** false = 单符号图层，标题即条目标签，不重复画组标题。 / false = single-symbol layer; its title doubles as the entry label. */
  showTitle: boolean
}

export interface LegendModel {
  groups: LegendGroup[]
  entryCount: number
}

export type LegendDisplayRow =
  | { kind: 'header'; groupId: string; text: string; note?: string }
  | {
      kind: 'entry'
      groupId: string
      entryId: string
      layerId: string
      role: LegendEntryRole
      text: string
      note?: string
      symbol: LegendSymbol
      value?: string
      range?: [number | null, number | null]
    }
  | { kind: 'overflow'; hiddenCount: number; text: string }

export interface BuildLegendOpts {
  ids?: readonly string[]
  t?: WebgisT
  /** 缺省 false：跳过 visible===false 的图层。 / Defaults to false: skip layers with visible===false. */
  includeHidden?: boolean
}

export type GeometryLegendKind = 'fill' | 'line' | 'circle'

/** 图例符号绘制宽度（随字号线性缩放；DOM 基准 12px 对应 1em = 12px）。 / Symbol chip width scales linearly with font size (12px base = 1em). */
export function legendSymbolWidth(fs: number): number {
  return fs
}

/** 符号与文本之间的间距。 / Gap between symbol chip and text. */
export function legendSymbolGap(fs: number): number {
  return Math.round(fs * 0.8)
}

/** 图层几何 → 图例形态：面优先，其次线，最后点。 / Layer geometry -> legend shape: polygon first, then line, finally point. */
export function kindOfGeometry(geometryTypes: string[] | undefined): GeometryLegendKind {
  if (geometryTypes?.some((ty) => ty === 'Polygon' || ty === 'MultiPolygon')) return 'fill'
  if (geometryTypes?.some((ty) => ty === 'LineString' || ty === 'MultiLineString')) return 'line'
  return 'circle'
}

/** 是否连续色带专题。 / Whether the thematic spec describes a continuous color ramp. */
export function isContinuousThematic(spec: ThematicSpecLike): boolean {
  if (spec.method === 'continuous' || spec.continuous === true) return true
  if (spec.method === 'category') return false
  if (spec.categories && spec.categories.length > 0) return false
  const breaks = Array.isArray(spec.breaks) ? spec.breaks : []
  const colors = Array.isArray(spec.colors) ? spec.colors : []
  return breaks.length === 0 && colors.length >= 2
}

function isCategoryThematic(spec: ThematicSpecLike): boolean {
  return spec.method === 'category' || (spec.categories?.length ?? 0) > 0
}

/** 分级区间（数值型）：首级用 min、中间用 breaks、末级用 max。 / Graduated class ranges. */
export function thematicClassRanges(spec: ThematicSpecLike): Array<[number | null, number | null]> {
  const n = Array.isArray(spec.colors) ? spec.colors.length : 0
  const out: Array<[number | null, number | null]> = []
  for (let i = 0; i < n; i++) {
    const lo = i === 0 ? (spec.min ?? null) : (spec.breaks[i - 1] ?? null)
    const hi = i === n - 1 ? (spec.max ?? null) : (spec.breaks[i] ?? null)
    out.push([lo, hi])
  }
  return out
}

/** 计算每一级的可读区间文案（如 `2 – 2.56`）。 / Human-readable labels for each graduated class. */
export function thematicClassLabels(spec: ThematicSpecLike): string[] {
  return thematicClassRanges(spec).map(([lo, hi]) => formatGraduatedRange(lo, hi))
}

function continuousDomain(spec: ThematicSpecLike): [number | null, number | null] {
  const breaks = Array.isArray(spec.breaks) ? spec.breaks : []
  const min = typeof spec.min === 'number' && Number.isFinite(spec.min)
    ? spec.min
    : (breaks.length > 0 && Number.isFinite(breaks[0]) ? breaks[0]! : null)
  const max = typeof spec.max === 'number' && Number.isFinite(spec.max)
    ? spec.max
    : (breaks.length > 0 && Number.isFinite(breaks[breaks.length - 1]) ? breaks[breaks.length - 1]! : null)
  return [min, max]
}

function sampledNoteOf(layer: LegendSource, t?: WebgisT): string {
  const sampled = layer.materialized === false && layer.totalCount != null && layer.featureCount != null
    && layer.totalCount > layer.featureCount
  if (!sampled) return ''
  return t
    ? t('legend.sampled', { total: layer.totalCount!, count: layer.featureCount! })
    : `（共 ${layer.totalCount}，抽样 ${layer.featureCount}）`
}

function tileProviderLabel(provider: string): string {
  if (provider === 'mbtiles') return 'MBTiles'
  if (provider === 'pmtiles') return 'PMTiles'
  return String(provider ?? '')
}

function tileNoteOf(layer: LegendSource, t?: WebgisT): string {
  const tile = layer.tile!
  const prov = tileProviderLabel(tile.provider)
  const hasZoom = tile.minzoom != null || tile.maxzoom != null
  const zoomSuffix = hasZoom
    ? (t
        ? t('legend.tileZoom', { min: String(tile.minzoom ?? 0), max: String(tile.maxzoom ?? 24) })
        : `（z${tile.minzoom ?? 0}–z${tile.maxzoom ?? 24}）`)
    : ''
  const provLabel = t ? t('legend.tileProvider', { provider: prov }) : `${prov} 瓦片`
  return provLabel + zoomSuffix
}

function fieldNoteOf(field: string, t?: WebgisT): string {
  return t ? t('legend.fieldNote', { field }) : `字段：${field}`
}

function missingLabel(count: number, t?: WebgisT): string {
  return t ? t('legend.missing', { count: String(count) }) : `无数据（${count}）`
}

function chartTypeLabel(type: 'pie' | 'bar', t?: WebgisT): string {
  if (t) return t(type === 'pie' ? 'legend.chartPie' : 'legend.chartBar')
  return type === 'pie' ? '饼图' : '柱状图'
}

function chartNoteOf(spec: ChartSymbolSpec, t?: WebgisT): string {
  const type = chartTypeLabel(spec.type, t)
  const count = spec.fields.length
  return t ? t('legend.chartNote', { type, count: String(count) }) : `${type} · ${count} 个字段`
}

function sampledFromNoteOf(count: number, t?: WebgisT): string {
  return t ? t('legend.sampledFrom', { count: String(count) }) : `（断点基于 ${count} 个抽样值）`
}

function joinNotes(parts: Array<string | undefined>): string | undefined {
  const kept = parts.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
  return kept.length > 0 ? kept.join(' · ') : undefined
}

function symbolForColor(
  geom: GeometryLegendKind,
  color: string,
): LegendSymbol {
  if (geom === 'line') return { kind: 'line', stroke: color, strokeWidth: 2 }
  if (geom === 'fill') return { kind: 'fill', fill: color, stroke: color }
  return { kind: 'circle', fill: color, stroke: color, radiusPx: 4 }
}

function vectorColorOf(layer: LegendSource, geom: GeometryLegendKind): { fill: string; stroke: string; showBorder: boolean } {
  const fill = layer.visualStyle?.fillColor ?? layer.fillColor ?? layer.color ?? '#f97316'
  const showBorder = layer.visualStyle?.showBorder !== false
  const stroke = showBorder ? (layer.visualStyle?.strokeColor ?? layer.color ?? fill) : fill
  if (geom === 'line') return { fill, stroke: layer.visualStyle?.strokeColor ?? layer.color ?? fill, showBorder }
  return { fill, stroke, showBorder }
}

function plainEntryOf(layer: LegendSource, t?: WebgisT): LegendEntry {
  const geom = kindOfGeometry(layer.geometryTypes)
  const { fill, stroke, showBorder } = vectorColorOf(layer, geom)
  const note = sampledNoteOf(layer, t)
  const strokeWidth = geom === 'circle'
    ? (layer.pointStrokeWidth ?? layer.visualStyle?.strokeWidth ?? 1.5)
    : (layer.visualStyle?.strokeWidth ?? 2)
  if (layer.icon) {
    return {
      id: `${layer.id}:icon:0`,
      layerId: layer.id,
      role: 'icon',
      label: layer.name,
      note: note || undefined,
      symbol: { kind: 'icon', icon: layer.icon, fallbackFill: fill, fallbackStroke: stroke },
    }
  }
  if (geom === 'fill') {
    return {
      id: `${layer.id}:single:0`,
      layerId: layer.id,
      role: 'single',
      label: layer.name,
      note: note || undefined,
      symbol: {
        kind: 'fill',
        fill,
        stroke: showBorder ? stroke : fill,
        strokeWidth: layer.visualStyle?.strokeWidth,
        lineStyle: layer.lineStyle,
      },
    }
  }
  if (geom === 'line') {
    return {
      id: `${layer.id}:single:0`,
      layerId: layer.id,
      role: 'single',
      label: layer.name,
      note: note || undefined,
      symbol: {
        kind: 'line',
        stroke,
        strokeWidth: layer.visualStyle?.strokeWidth ?? 2,
        lineStyle: layer.lineStyle ?? 'solid',
      },
    }
  }
  return {
    id: `${layer.id}:single:0`,
    layerId: layer.id,
    role: 'single',
    label: layer.name,
    note: note || undefined,
    symbol: {
      kind: 'circle',
      fill,
      stroke: showBorder ? stroke : fill,
      strokeWidth,
      radiusPx: layer.pointRadius ?? 4,
    },
  }
}

interface BuiltGroup {
  group: LegendGroup
}

function missingEntryOf(layer: LegendSource, geom: GeometryLegendKind, count: number, index: number, t?: WebgisT): LegendEntry {
  return {
    id: `${layer.id}:missing:${index}`,
    layerId: layer.id,
    role: 'missing',
    label: missingLabel(count, t),
    symbol: symbolForColor(geom, NO_DATA_COLOR),
    value: '__missing__',
  }
}

function thematicGroupOf(layer: LegendSource, spec: ThematicSpecLike, t?: WebgisT): BuiltGroup | null {
  const geom = kindOfGeometry(layer.geometryTypes)
  const sampled = sampledNoteOf(layer, t)
  const notes: Array<string | undefined> = [fieldNoteOf(spec.field, t), sampled]
  const entries: LegendEntry[] = []

  if (isContinuousThematic(spec)) {
    let colors = (Array.isArray(spec.colors) ? spec.colors : []).filter((c): c is string => typeof c === 'string' && c.trim() !== '')
    if (colors.length < 2) {
      if (spec.ramp) {
        const sampledRamp = sampleContinuousRamp(spec.ramp, 5, Boolean(spec.reversed))
        if (sampledRamp.length >= 2) colors = sampledRamp
      }
    }
    if (colors.length === 1) colors = [colors[0]!, colors[0]!]
    if (colors.length === 0) colors = ['#e2e8f0', '#1e293b']
    const [min, max] = continuousDomain(spec)
    entries.push({
      id: `${layer.id}:gradient:0`,
      layerId: layer.id,
      role: 'gradient',
      label: formatGraduatedRange(min, max),
      symbol: { kind: 'gradient', colors, min, max, stroke: layer.visualStyle?.strokeColor },
      range: [min, max],
    })
    if (spec.missing > 0) entries.push(missingEntryOf(layer, geom, spec.missing, entries.length, t))
  } else if (isCategoryThematic(spec)) {
    const colors = Array.isArray(spec.colors) ? spec.colors : []
    const categories = spec.categories ?? []
    colors.forEach((color, i) => {
      const cat = categories[i]
      entries.push({
        id: `${layer.id}:class:${i}`,
        layerId: layer.id,
        role: 'class',
        label: cat != null && String(cat) !== '' ? String(cat) : String(i + 1),
        symbol: symbolForColor(geom, color),
        value: cat != null ? String(cat) : '',
      })
    })
    if (colors.length === 0) return null
    if (spec.missing > 0) entries.push(missingEntryOf(layer, geom, spec.missing, entries.length, t))
  } else {
    const colors = Array.isArray(spec.colors) ? spec.colors : []
    const labels = thematicClassLabels(spec)
    const ranges = thematicClassRanges(spec)
    colors.forEach((color, i) => {
      entries.push({
        id: `${layer.id}:class:${i}`,
        layerId: layer.id,
        role: 'class',
        label: labels[i] ?? String(i + 1),
        symbol: symbolForColor(geom, color),
        range: ranges[i] ?? [null, null],
      })
    })
    if (colors.length === 0) return null
    if (spec.missing > 0) entries.push(missingEntryOf(layer, geom, spec.missing, entries.length, t))
  }

  if (typeof spec.sampledFrom === 'number' && Number.isFinite(spec.sampledFrom) && spec.sampledFrom > 0) {
    notes.push(sampledFromNoteOf(spec.sampledFrom, t))
  }
  if (entries.length === 0) return null
  return {
    group: {
      id: layer.id,
      layerId: layer.id,
      title: layer.name,
      note: joinNotes(notes),
      entries,
      showTitle: true,
    },
  }
}

function chartGroupOf(layer: LegendSource, spec: ChartSymbolSpec, t?: WebgisT): BuiltGroup | null {
  if (!spec.enabled || !Array.isArray(spec.fields) || spec.fields.length === 0) return null
  const sampled = sampledNoteOf(layer, t)
  const entries: LegendEntry[] = spec.fields.map((series, i) => ({
    id: `${layer.id}:chart:${i}`,
    layerId: layer.id,
    role: 'chart',
    label: series.field,
    value: series.field,
    symbol: {
      kind: 'chart',
      fields: [series.field],
      chart: {
        type: spec.type,
        series: [{ field: series.field, color: series.color }],
        backgroundColor: spec.backgroundColor,
        outlineColor: spec.outlineColor,
        outlineWidth: spec.outlineWidth,
      },
    },
  }))
  if (entries.length === 0) return null
  return {
    group: {
      id: layer.id,
      layerId: layer.id,
      title: layer.name,
      note: joinNotes([chartNoteOf(spec, t), sampled]),
      entries,
      showTitle: true,
    },
  }
}

function tileGroupOf(layer: LegendSource, t?: WebgisT): BuiltGroup | null {
  const tile = layer.tile!
  const note = tileNoteOf(layer, t)
  if (tile.tileKind === 'vector') {
    const entries: LegendEntry[] = []
    for (const sl of tile.sublayers ?? []) {
      if (sl.visible === false) continue
      const col = sl.color && /^#[0-9a-fA-F]{3,8}$/.test(sl.color) ? sl.color : colorForSublayerId(sl.id)
      const g = String(sl.geometryType ?? '').toLowerCase()
      const geom: GeometryLegendKind = g.includes('polygon') ? 'fill' : g.includes('line') ? 'line' : 'circle'
      entries.push({
        id: `${layer.id}:sublayer:${entries.length}`,
        layerId: layer.id,
        role: 'sublayer',
        label: sl.label || sl.id,
        symbol: symbolForColor(geom, col),
        value: sl.id,
      })
    }
    if (entries.length === 0) return null
    return {
      group: {
        id: layer.id,
        layerId: layer.id,
        title: layer.name,
        note: note || undefined,
        entries,
        showTitle: true,
      },
    }
  }
  const col = layer.fillColor ?? layer.color ?? '#64748b'
  const stroke = layer.visualStyle?.strokeColor ?? layer.color ?? col
  return {
    group: {
      id: layer.id,
      layerId: layer.id,
      title: layer.name,
      entries: [{
        id: `${layer.id}:single:0`,
        layerId: layer.id,
        role: 'single',
        label: layer.name,
        note: note || undefined,
        symbol: { kind: 'fill', fill: col, stroke },
      }],
      showTitle: false,
    },
  }
}

function groupOfLayer(layer: LegendSource, t?: WebgisT): LegendGroup | null {
  // 优先级：tile > chartSymbol > thematic > 普通单符号 / Priority: tile > chartSymbol > thematic > plain vector.
  if (layer.tile) {
    const built = tileGroupOf(layer, t)
    if (built && built.group.entries.length > 0) return built.group
    return null
  }
  if (layer.chartSymbol?.enabled && layer.chartSymbol.fields?.length > 0) {
    const built = chartGroupOf(layer, layer.chartSymbol, t)
    if (built && built.group.entries.length > 0) return built.group
  }
  if (layer.thematic) {
    const built = thematicGroupOf(layer, layer.thematic, t)
    if (built && built.group.entries.length > 0) return built.group
  }
  const entry = plainEntryOf(layer, t)
  return {
    id: layer.id,
    layerId: layer.id,
    title: layer.name,
    entries: [entry],
    showTitle: false,
  }
}

/** 从图层摘要生成统一图例模型（保持图层顺序）。 / Build the unified legend model from layer summaries (preserving layer order). */
export function buildLegendModel(layers: readonly LegendSource[], opts: BuildLegendOpts = {}): LegendModel {
  const selected = opts.ids ? new Set(opts.ids) : null
  const groups: LegendGroup[] = []
  for (const layer of layers) {
    if (layer.visible === false && !opts.includeHidden) continue
    if (layer.showLegend === false) continue
    if (selected && !selected.has(layer.id)) continue
    const group = groupOfLayer(layer, opts.t)
    if (group && group.entries.length > 0) groups.push(group)
  }
  const entryCount = groups.reduce((sum, g) => sum + g.entries.length, 0)
  return { groups, entryCount }
}

/** 展平为展示行（不截断；截断与 overflow 由布局/画布消费方决定）。 / Flatten to display rows (no truncation; consumers decide). */
export function legendDisplayRows(model: LegendModel): LegendDisplayRow[] {
  const rows: LegendDisplayRow[] = []
  for (const group of model.groups) {
    if (group.showTitle) {
      rows.push({ kind: 'header', groupId: group.id, text: group.title, ...(group.note ? { note: group.note } : {}) })
    }
    for (const entry of group.entries) {
      const note = entry.note ?? (group.showTitle ? undefined : group.note)
      rows.push({
        kind: 'entry',
        groupId: group.id,
        entryId: entry.id,
        layerId: entry.layerId,
        role: entry.role,
        text: entry.label,
        ...(note ? { note } : {}),
        symbol: entry.symbol,
        ...(entry.value !== undefined ? { value: entry.value } : {}),
        ...(entry.range !== undefined ? { range: entry.range } : {}),
      })
    }
  }
  return rows
}

/** 溢出汇总行。 / Overflow summary row. */
export function legendOverflowRow(hiddenCount: number, t?: WebgisT): LegendDisplayRow {
  const count = Math.max(0, Math.round(hiddenCount))
  return {
    kind: 'overflow',
    hiddenCount: count,
    text: t ? t('legend.overflow', { count: String(count) }) : `另有 ${count} 项未显示`,
  }
}

/** 是否存在可见的 3D Tiles 图层。 / Whether any visible 3D Tiles layer exists. */
export function hasVisibleTile3D(layers: readonly { visible?: boolean; mode?: string }[]): boolean {
  return layers.some((l) => l.mode === 'tile3d' && l.visible !== false)
}

const CORNER_KEY: Record<LegendCorner, 'legend.cornerTopRight' | 'legend.cornerBottomRight' | 'legend.cornerBottomLeft' | 'legend.cornerTopLeft'> = {
  'top-right': 'legend.cornerTopRight',
  'bottom-right': 'legend.cornerBottomRight',
  'bottom-left': 'legend.cornerBottomLeft',
  'top-left': 'legend.cornerTopLeft',
}

const CORNER_DEFAULT_ZH: Record<LegendCorner, string> = {
  'top-right': '右上角',
  'bottom-right': '右下角',
  'bottom-left': '左下角',
  'top-left': '左上角',
}

export function legendCornerLabel(corner: LegendCorner, t?: WebgisT): string {
  const key = CORNER_KEY[corner]
  return t ? t(key) : CORNER_DEFAULT_ZH[corner]
}
