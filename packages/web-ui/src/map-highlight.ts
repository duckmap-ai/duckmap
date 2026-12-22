/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 地图要素高亮（支持单要素与跨图层多要素混合高亮）：
 *  - 持久选中高亮：`gis-sel` 源 + 深蓝系面填充 / 粗描边 / 光晕 / 点圆点四层（多选 / 框选 / 套索 / 按属性选择）；
 *  - 亮蓝点选高亮：`gis-sel-bright` 源 + 亮蓝系边框四层（仅用于 Pan 左键单击要素与属性表逐行点选）。
 * 两套源/层相互独立，样式重建后被清则下次使用时重建。自 MapView.tsx 拆分。
 *
 * 配色：持久选中统一深蓝系；点选/行点选为亮蓝色高亮边框，避免与持久选中混淆。
 *
 * 可见性要点（踩过的坑）：
 * - 每次更新高亮都把对应层 `moveLayer` 到最顶：高亮层创建得早、之后新增数据层/切底图重建都会盖在它上面，
 *   不置顶就会出现「面点选看不出高亮」。
 * - 描边用「半透明粗光晕 + 主线」双层：单层细线压在道路/边界上对比不足，看着很淡。
 * - 圆点层必须按几何类型过滤（只画 Point/MultiPoint）。否则 maplibre 会在面（质心）上也画圆点，
 *   点选面/线时满屏顶点小圆点 —— 这是之前出现过的回归。
 *
 * Map feature highlighting (single feature or mixed multi-feature across layers):
 *  - persistent selection: `gis-sel` source + dark-blue fill / halo / line / dot layers;
 *  - bright outline: `gis-sel-bright` source + bright-blue layers, used only for Pan-mode left-click picks
 *    and row-by-row clicks in the attribute table.
 * The two sources are independent; layers are recreated on next use if a style rebuild clears them.
 */
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl'
import { EMPTY_COLLECTION } from './map-style.js'
import { bringSqlStudioHighlightToTop, isSqlStudioHighlightLayerId } from './sql-studio-highlight.js'

export const SEL_SRC = 'gis-sel'
/** 亮蓝点选高亮源：仅用于 Pan 状态左键点选与属性表逐行点选，与持久选中高亮隔离。 / Bright-blue focus highlight source: Pan-mode left-click picks and attribute-table row clicks only. */
export const BRIGHT_SEL_SRC = 'gis-sel-bright'

interface HighlightLayerDef {
  id: string
  type: 'fill' | 'line' | 'circle'
  paint: Record<string, unknown>
  filter?: unknown
}

interface HighlightPreset {
  src: string
  layers: HighlightLayerDef[]
}

interface HighlightPalette {
  line: string
  fill: string
  dot: string
  fillOpacity: number
  haloOpacity: number
  haloWidth: number
  lineWidth: number
  dotOpacity: number
  dotStroke: string
}

/** 生成一套高亮源的四层（自下而上：填充 → 光晕描边 → 主线 → 点圆点）。 / Build one source's four layers (bottom-up: fill -> halo -> main line -> point dot). */
function makeHighlightPreset(src: string, palette: HighlightPalette): HighlightPreset {
  const layers: HighlightLayerDef[] = [
    {
      id: `${src}-fill`,
      type: 'fill',
      paint: { 'fill-color': palette.fill, 'fill-opacity': palette.fillOpacity },
      // 只对面填充（MapLibre 中 ['==', ['geometry-type'], 'Polygon'] 同时匹配 Polygon / MultiPolygon） / Fill polygons only (in MapLibre, ['==', ['geometry-type'], 'Polygon'] also matches MultiPolygon)
      filter: ['==', ['geometry-type'], 'Polygon'],
    },
    {
      id: `${src}-halo`,
      type: 'line',
      paint: { 'line-color': palette.line, 'line-width': palette.haloWidth, 'line-opacity': palette.haloOpacity },
    },
    { id: `${src}-line`, type: 'line', paint: { 'line-color': palette.line, 'line-width': palette.lineWidth } },
    {
      id: `${src}-dot`,
      type: 'circle',
      paint: {
        'circle-color': palette.dot,
        'circle-radius': 7,
        'circle-opacity': palette.dotOpacity,
        'circle-stroke-width': 2.5,
        'circle-stroke-color': palette.dotStroke,
      },
      // 关键：只对点几何生效（同时匹配 Point / MultiPoint），线/面选中不出现顶点小圆点 / Key: applies to point geometries only (matches Point / MultiPoint), so selecting lines/polygons shows no vertex dots
      filter: ['==', ['geometry-type'], 'Point'],
    },
  ]
  return { src, layers }
}

/** 持久选中配色：深蓝主线 + 蓝色填充（与底图对比强，且不会被误认成数据本身的配色）。 / Persistent selection colors: dark-blue main line + blue fill. */
const SEL_PRESET = makeHighlightPreset(SEL_SRC, {
  line: '#1e3a8a',
  fill: '#3b82f6',
  dot: '#2563eb',
  fillOpacity: 0.5,
  haloOpacity: 0.3,
  haloWidth: 7,
  lineWidth: 3.5,
  dotOpacity: 0.85,
  dotStroke: '#1e3a8a',
})

/** Pan 点选 / 属性表行点选配色：亮蓝色粗边框（与深蓝持久选中明显区分）。 / Pan pick / table-row click colors: bright-blue outline, clearly distinct from dark-blue persistent selection. */
const BRIGHT_PRESET = makeHighlightPreset(BRIGHT_SEL_SRC, {
  line: '#38bdf8',
  fill: '#38bdf8',
  dot: '#38bdf8',
  fillOpacity: 0.25,
  haloOpacity: 0.35,
  haloWidth: 8,
  lineWidth: 3.5,
  dotOpacity: 0.95,
  dotStroke: '#ffffff',
})

const PRESETS: readonly HighlightPreset[] = [SEL_PRESET, BRIGHT_PRESET]
/** 置顶顺序：持久选中在下、亮蓝点选在上（两者都低于 SQL Console 高亮）。 / Raise order: persistent selection below bright focus (both below SQL Console highlight). */
const ALL_LAYERS: readonly HighlightLayerDef[] = PRESETS.flatMap((p) => p.layers)

/**
 * 是否为「选中高亮自身」的图层。
 *
 * ⚠️ 高亮层是**参与渲染但不该被拾取**的：它们被主动置顶（否则会被数据层盖住），
 * 而 `queryRenderedFeatures` 返回的第一条就是最上层 —— 于是上一次选中的高亮图形
 * 会抢走下一次点击的 `topPayload`。它的 properties 是空的（只是个几何壳），
 * 结果就是「同一个图斑点第二次显示无属性字段」。
 * 所有拾取入口都要用它过滤。
 *
 * Whether a layer is one of the selection-highlight layers themselves.
 *
 * Warning: highlight layers are **rendered but must not be picked**. They are deliberately moved to the top
 * (otherwise data layers cover them), and `queryRenderedFeatures` returns the topmost hit first - so the previous
 * selection's highlight shape steals the next click's `topPayload`. Its properties are empty (just a geometry shell),
 * which surfaces as "the same feature spot shows no attribute fields on the second click". Every pick entry point
 * must filter with this.
 */
export function isSelectionLayerId(id: string | undefined): boolean {
  return typeof id === 'string' && (id === SEL_SRC || id.startsWith(`${SEL_SRC}-`) || isSqlStudioHighlightLayerId(id))
}

/** 确保给定高亮 preset 的源/层存在（缺哪层补哪层），并把 paint 同步成当前配色（便于热更新/旧图层复用）。 / Ensure a preset's source/layers exist and sync paint/filters so stale styles do not linger. */
function ensurePresetLayers(map: MapLibreMap, preset: HighlightPreset): void {
  if (!map.getSource(preset.src)) map.addSource(preset.src, { type: 'geojson', data: EMPTY_COLLECTION as never })
  for (const l of preset.layers) {
    if (map.getLayer(l.id)) {
      // 已存在（热重载 / 本次选中新要素）：把配色和过滤刷成最新，避免留着旧样式 / Already exists (hot reload / newly selected features): refresh paint and filters so stale styles do not linger
      for (const [k, v] of Object.entries(l.paint)) {
        try { map.setPaintProperty(l.id, k, v as never) } catch { /* 属性不存在于该 map 版本：忽略 / Property absent in this map version: ignore */ }
      }
      try { map.setFilter(l.id, (l.filter ?? null) as never) } catch { /* 忽略 / ignore */ }
      continue
    }
    map.addLayer({
      id: l.id,
      type: l.type,
      source: preset.src,
      ...(l.filter ? { filter: l.filter } : {}),
      paint: l.paint,
    } as never)
  }
}

/** 确保持久选中高亮源/层存在（缺哪层补哪层），并把 paint 同步成当前配色。 / Ensure the persistent-selection highlight source/layers exist and sync paint. */
export function ensureSelLayers(map: MapLibreMap): void {
  ensurePresetLayers(map, SEL_PRESET)
}

/** 确保亮蓝点选高亮源/层存在（缺哪层补哪层），并把 paint 同步成当前配色。 / Ensure the bright focus highlight source/layers exist and sync paint. */
export function ensureBrightSelLayers(map: MapLibreMap): void {
  ensurePresetLayers(map, BRIGHT_PRESET)
}

/** 把两套高亮层整体置顶（新增数据层 / 切底图重建后会盖住它们）。供图层同步流程复用。 / Raise all highlight layers back to the top (new data layers or basemap rebuilds cover them). Reused by the layer sync flow. */
export function bringMapSelectionToTop(map: MapLibreMap): void {
  for (const l of ALL_LAYERS) {
    if (map.getLayer(l.id)) {
      try { map.moveLayer(l.id) } catch { /* 样式未就绪：忽略 / Style not ready: ignore */ }
    }
  }
  bringSqlStudioHighlightToTop(map)
}

function clearPreset(map: MapLibreMap, preset: HighlightPreset): void {
  const src = map.getSource(preset.src) as GeoJSONSource | undefined
  if (src) src.setData(EMPTY_COLLECTION as never)
}

/** 清除持久选中高亮（空源即可，层留着复用）。 / Clear the persistent selection highlight (emptying the source suffices; layers are kept for reuse). */
export function clearMapSelection(map: MapLibreMap): void {
  clearPreset(map, SEL_PRESET)
}

/** 清除亮蓝点选高亮（不影响持久选中集）。 / Clear the bright focus highlight (does not touch persistent selection). */
export function clearMapBrightSelection(map: MapLibreMap): void {
  clearPreset(map, BRIGHT_PRESET)
}

/** 递归展开 GeometryCollection，避免 MapLibre GeoJSON 源丢弃嵌套几何。 / Recursively flatten GeometryCollection so MapLibre's GeoJSON source does not drop nested geometries. */
function pushGeomFeatures(geom: unknown, out: Feature[]): void {
  if (!geom || typeof geom !== 'object') return
  const g = geom as { type?: unknown; geometries?: unknown[]; coordinates?: unknown }
  if (typeof g.type !== 'string') return
  if (g.type === 'GeometryCollection' && Array.isArray(g.geometries)) {
    for (const child of g.geometries) pushGeomFeatures(child, out)
    return
  }
  if (g.coordinates != null) {
    out.push({ type: 'Feature', properties: {}, geometry: geom as Geometry })
  }
}

function setPresetCollection(map: MapLibreMap, fc: FeatureCollection | null | undefined, preset: HighlightPreset): void {
  const features: Feature[] = []
  if (fc && Array.isArray(fc.features)) {
    for (const f of fc.features) {
      if (f && typeof f === 'object' && f.geometry) {
        pushGeomFeatures(f.geometry, features)
      }
    }
  }
  if (features.length === 0) {
    clearPreset(map, preset)
    return
  }
  ensurePresetLayers(map, preset)
  const src = map.getSource(preset.src) as GeoJSONSource | undefined
  src?.setData({ type: 'FeatureCollection', features } as never)
  bringMapSelectionToTop(map)
}

function setPresetHighlight(map: MapLibreMap, input: unknown, preset: HighlightPreset): void {
  if (!input) {
    clearPreset(map, preset)
    return
  }
  if (Array.isArray(input)) {
    const features: Feature[] = []
    for (const item of input) {
      if (!item || typeof item !== 'object') continue
      const obj = item as { type?: unknown; geometry?: unknown }
      if (obj.type === 'Feature') pushGeomFeatures(obj.geometry, features)
      else pushGeomFeatures(item, features)
    }
    setPresetCollection(map, { type: 'FeatureCollection', features }, preset)
    return
  }
  if (typeof input === 'object') {
    const obj = input as { type?: unknown; features?: unknown; geometry?: unknown }
    if (obj.type === 'FeatureCollection' && Array.isArray(obj.features)) {
      setPresetCollection(map, input as FeatureCollection, preset)
      return
    }
    if (obj.type === 'Feature') {
      const features: Feature[] = []
      pushGeomFeatures(obj.geometry, features)
      setPresetCollection(map, { type: 'FeatureCollection', features }, preset)
      return
    }
    const features: Feature[] = []
    pushGeomFeatures(input, features)
    setPresetCollection(map, { type: 'FeatureCollection', features }, preset)
    return
  }
  clearPreset(map, preset)
}

/**
 * 把多要素集合（支持跨图层点/线/面混合）画成持久选中高亮。
 * 空集合或 null 等同清除高亮；自动把高亮层置顶。
 *
 * Draw a multi-feature collection (mixed points/lines/polygons across layers) as the persistent selection highlight.
 * An empty collection or null clears the highlight; highlight layers are automatically moved to the top.
 */
export function setMapSelectionCollection(
  map: MapLibreMap,
  fc: FeatureCollection | null | undefined,
): void {
  setPresetCollection(map, fc, SEL_PRESET)
}

/**
 * 把单要素几何（兼容旧调用）或 Feature / FeatureCollection / Geometry[] 画成持久选中高亮。
 * 空值等同清除。
 *
 * Draw a single feature geometry (legacy call) or Feature / FeatureCollection / Geometry[] as the persistent highlight.
 * A nullish value clears the highlight.
 */
export function setMapSelection(map: MapLibreMap, input: unknown): void {
  setPresetHighlight(map, input, SEL_PRESET)
}

/**
 * 把单要素几何 / Feature / FeatureCollection / Geometry[] 画成亮蓝色点选高亮（Pan 左键点选与属性表逐行点选专用）。
 * 空值等同清除。
 *
 * Draw the bright-blue focus highlight (Pan-mode left-click picks and attribute-table row clicks only).
 * A nullish value clears it.
 */
export function setMapBrightSelection(map: MapLibreMap, input: unknown): void {
  setPresetHighlight(map, input, BRIGHT_PRESET)
}
