/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 属性表纯函数工具：图层资格判断、多图层标签页解析与默认过滤状态。
 * 不依赖 React / DOM，便于 Node 单测与抽屉组件共用。
 *
 * Attribute-table pure utilities: layer eligibility, multi-layer tab resolution, and default filter state.
 * No React/DOM dependencies so components and Node tests share them.
 */
import type { LayerSummary } from './gis-types.js'
import type { LayerSelection, MapSelectionState } from './use-map-selection.js'

/** 属性表打开来源：`selection`（底部「所选要素」/ 按属性选择结果：仅选中图层 + 仅所选）、`layer`（图层右键属性表：全部矢量图层）。 / Drawer open source: `selection` (bottom "Selected features" / select-by-attributes: selected layers only, selected-only) or `layer` (layer context menu: all vector layers). */
export type AttributeDrawerSource = 'selection' | 'layer'

export interface AttributeTab {
  layer: LayerSummary
  layerId: string
  layerName: string
  selection: LayerSelection | null
}

export interface AttributeTabFilter {
  onlySelected: boolean
  search: string
  page: number
}

/** 是否支持属性表的图层（排除瓦片、栅格、3D Tiles）。 / Whether a layer supports the attribute table (excludes tile, raster, 3D Tiles). */
export function isAttributeTableLayer(layer: Pick<LayerSummary, 'mode'>): boolean {
  return layer.mode !== 'tile' && layer.mode !== 'raster' && layer.mode !== 'tile3d'
}

/** 图层可见要素数（与图层面板一致：查询过滤后数量优先）。 / Visible feature count (consistent with the layer panel: filtered count takes precedence). */
export function attributeLayerFeatureCount(
  layer: Pick<LayerSummary, 'featureCount' | 'filteredCount' | 'totalCount'>,
): number {
  return layer.filteredCount ?? layer.totalCount ?? layer.featureCount ?? 0
}

/**
 * 解析当前应显示的属性表标签页：
 * - `layer`：所有支持属性表的矢量图层（按图层面板顺序：顶层在前）；
 * - `selection`：仅含选中要素的图层；若当前没有任何选中要素则回退为全部矢量图层（仍可查看属性）。
 *
 * Resolve visible attribute-table tabs:
 * - `layer`: all attribute-capable vector layers (panel order: top layer first);
 * - `selection`: only layers with selected features; falls back to all vector layers when nothing is selected.
 */
export function resolveAttributeTabs(
  layers: readonly LayerSummary[],
  selection: MapSelectionState,
  source: AttributeDrawerSource,
): AttributeTab[] {
  const ordered = [...layers].reverse().filter(isAttributeTableLayer)
  const toTab = (layer: LayerSummary): AttributeTab => ({
    layer,
    layerId: layer.id,
    layerName: layer.name,
    selection: selection.byLayer[layer.id] ?? null,
  })

  if (source === 'layer') return ordered.map(toTab)

  const selectedTabs = ordered
    .filter((layer) => (selection.byLayer[layer.id]?.totalCount ?? 0) > 0)
    .map(toTab)
  if (selectedTabs.length > 0) return selectedTabs

  return ordered.map((layer) => ({
    layer,
    layerId: layer.id,
    layerName: layer.name,
    selection: null,
  }))
}

/** 标签页初始过滤状态：从「所选要素」/按属性选择进入默认仅所选；从图层属性表进入默认显示全部。 / Initial tab filter: selected-only for selection-sourced opens; all rows for layer-context opens. */
export function defaultAttributeTabFilter(
  source: AttributeDrawerSource,
  selection: LayerSelection | null,
): AttributeTabFilter {
  return {
    onlySelected: source !== 'layer' && (selection?.totalCount ?? 0) > 0,
    search: '',
    page: 0,
  }
}

/** 标签页角标数量：仅所选模式显示选中数，否则显示图层可见要素数。 / Tab badge count: selected count in selected-only mode, otherwise the layer's visible feature count. */
export function attributeTabBadgeCount(tab: AttributeTab, filter: AttributeTabFilter | undefined): number {
  if (filter?.onlySelected) return tab.selection?.totalCount ?? 0
  return attributeLayerFeatureCount(tab.layer)
}
