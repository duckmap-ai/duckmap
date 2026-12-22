/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 出图弹窗的临时图层过滤：按图层 id 精确隐藏未勾选的可见图层（MapLibre 层 + Deck/3D Tiles 叠加层），
 * 结束（无论成功/失败/取消）时在 finally 中完整恢复；不改 React 状态、不写工程文件。
 *
 * Temporary export layer filter: hides unselected visible layers (MapLibre + Deck/3D Tiles overlays) and
 * restores everything in `finally`; never touches React state or project files.
 */
import type { Map as MapLibreMap } from 'maplibre-gl'
import { ALL_RENDER_SUFFIXES } from './map-render-spec.js'
import { waitMapIdle } from './map-export.js'

/** 纯函数：判断某个 MapLibre 样式层是否属于指定图层 id（精确匹配后缀，避免 id 前缀碰撞）。 / Whether a MapLibre style layer belongs to a layer id (exact suffix match to avoid prefix collisions). */
export function isMapLibreLayerOf(styleLayerId: string, layerId: string): boolean {
  if (layerId === 'dataset' && styleLayerId === 'data-points') return true
  if (styleLayerId === `gis-${layerId}-raster`) return true
  if (styleLayerId === `gis-${layerId}-tile-raster`) return true
  if (styleLayerId.startsWith(`gis-${layerId}-vt-`)) return true
  return ALL_RENDER_SUFFIXES.some((suffix) => styleLayerId === `gis-${layerId}-${suffix}`)
}

/** 纯函数：从当前样式层 id 列表筛出属于被隐藏图层的样式层 id。 / Filter style layer ids belonging to hidden layer ids. */
export function mapLibreLayerIdsToHide(styleLayerIds: readonly string[], hiddenLayerIds: readonly string[]): string[] {
  if (hiddenLayerIds.length === 0) return []
  return styleLayerIds.filter((lid) => hiddenLayerIds.some((id) => isMapLibreLayerOf(lid, id)))
}

export interface TemporaryLayerFilterOptions {
  map: MapLibreMap
  hiddenLayerIds: readonly string[]
  /** Deck / 3D Tiles 的临时隐藏出口；null 表示恢复 / Temporary hide hook for Deck / 3D Tiles; null restores */
  setOverlayHidden?: (ids: string[] | null) => void
  waitReady?: () => Promise<void>
}

/**
 * 临时隐藏指定图层并等待重绘就绪，执行 fn 后在 finally 中恢复现场。
 * Temporarily hides the given layers, waits for readiness, runs `fn`, and restores state in `finally`.
 */
export async function withTemporaryLayerFilter<T>(
  opts: TemporaryLayerFilterOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const { map } = opts
  let styleIds: string[] = []
  try {
    const style = map.getStyle()
    styleIds = (style?.layers ?? []).map((l) => l.id)
  } catch {
    styleIds = []
  }
  const toHide = mapLibreLayerIdsToHide(styleIds, opts.hiddenLayerIds)
  const prev = new Map<string, unknown>()
  for (const id of toHide) {
    try {
      const v = map.getLayoutProperty(id, 'visibility')
      prev.set(id, v)
      map.setLayoutProperty(id, 'visibility', 'none')
    } catch { /* 图层可能刚被轮询移除 / layer may have just been removed by polling */ }
  }
  opts.setOverlayHidden?.(opts.hiddenLayerIds.length > 0 ? [...opts.hiddenLayerIds] : null)
  try {
    map.triggerRepaint()
    await (opts.waitReady ?? (() => waitMapIdle(map)))()
    return await fn()
  } finally {
    for (const [id, v] of prev) {
      try {
        map.setLayoutProperty(id, 'visibility', v == null ? 'visible' : v)
      } catch { /* ignore */ }
    }
    opts.setOverlayHidden?.(null)
    map.triggerRepaint()
  }
}
