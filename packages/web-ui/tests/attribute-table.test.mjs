/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createTranslator } from '../dist/i18n/dictionary.js'
import { removeLayerSelection } from '../dist/use-map-selection.js'
import {
  attributeLayerFeatureCount,
  attributeTabBadgeCount,
  defaultAttributeTabFilter,
  isAttributeTableLayer,
  resolveAttributeTabs,
} from '../dist/attribute-table-utils.js'

const SRC = resolve(import.meta.dirname, '../src')
const tZh = createTranslator('zh')
const tEn = createTranslator('en')

function makeLayer(overrides = {}) {
  return {
    id: 'layer',
    name: '图层',
    mode: 'points',
    featureCount: 3,
    ...overrides,
  }
}

function makeSelection(byLayer = {}, totalSelected = 0, rev = 1) {
  return { byLayer, totalSelected, rev }
}

test('attribute-table-utils: layer eligibility & visible count', () => {
  assert.equal(isAttributeTableLayer({ mode: 'points' }), true)
  assert.equal(isAttributeTableLayer({ mode: 'plane' }), true)
  assert.equal(isAttributeTableLayer({ mode: 'arc' }), true)
  assert.equal(isAttributeTableLayer({ mode: 'tile' }), false)
  assert.equal(isAttributeTableLayer({ mode: 'raster' }), false)
  assert.equal(isAttributeTableLayer({ mode: 'tile3d' }), false)

  assert.equal(attributeLayerFeatureCount({ featureCount: 3 }), 3)
  assert.equal(attributeLayerFeatureCount({ featureCount: 3, totalCount: 5 }), 5)
  assert.equal(attributeLayerFeatureCount({ featureCount: 3, totalCount: 5, filteredCount: 2 }), 2)
})

test('attribute-table-utils: resolveAttributeTabs selects layers/tabs by source', () => {
  const layers = [
    makeLayer({ id: 'bottom', name: '底层', featureCount: 2 }),
    makeLayer({ id: 'top', name: '顶层', mode: 'plane', featureCount: 5, filteredCount: 4 }),
    makeLayer({ id: 'tile', name: '瓦片', mode: 'tile', featureCount: 0 }),
    makeLayer({ id: 'raster', name: '栅格', mode: 'raster', featureCount: 0 }),
    makeLayer({ id: 'tile3d', name: '三维', mode: 'tile3d', featureCount: 0 }),
  ]
  const topSel = { layerId: 'top', layerName: '顶层', rowIndices: [0, 1], totalCount: 2 }
  const bottomSel = { layerId: 'bottom', layerName: '底层', rowIndices: [1], totalCount: 1 }

  // 图层右键「属性表」：全部支持属性表的矢量图层（按面板顺序顶层在前）
  const all = resolveAttributeTabs(layers, makeSelection({ top: topSel }, 2), 'layer')
  assert.deepEqual(all.map((t) => t.layerId), ['top', 'bottom'])
  assert.equal(all[0].selection?.totalCount, 2)

  // 所选要素：仅含选中要素的图层，对应多个 layer
  const selected = resolveAttributeTabs(layers, makeSelection({ top: topSel, bottom: bottomSel }, 3), 'selection')
  assert.deepEqual(selected.map((t) => t.layerId), ['top', 'bottom'])
  assert.equal(selected[1].selection?.layerId, 'bottom')

  // 只有一个图层有选中 → 单个 Tab
  const one = resolveAttributeTabs(layers, makeSelection({ bottom: bottomSel }, 1), 'selection')
  assert.deepEqual(one.map((t) => t.layerId), ['bottom'])

  // 没有任何选中时回退为全部矢量图层（可继续查看属性）
  const fallback = resolveAttributeTabs(layers, makeSelection({}, 0), 'selection')
  assert.deepEqual(fallback.map((t) => t.layerId), ['top', 'bottom'])
  assert.equal(fallback[0].selection, null)
})

test('attribute-table-utils: per-tab default filters & badge counts', () => {
  const layer = makeLayer({ id: 'roads', name: '道路', featureCount: 10, filteredCount: 8 })
  const sel = { layerId: 'roads', layerName: '道路', rowIndices: [0, 1, 2], totalCount: 3 }
  const tab = { layer, layerId: 'roads', layerName: '道路', selection: sel }

  const selectionDefault = defaultAttributeTabFilter('selection', sel)
  assert.deepEqual(selectionDefault, { onlySelected: true, search: '', page: 0 })
  assert.equal(attributeTabBadgeCount(tab, selectionDefault), 3)

  const layerDefault = defaultAttributeTabFilter('layer', sel)
  assert.deepEqual(layerDefault, { onlySelected: false, search: '', page: 0 })
  assert.equal(attributeTabBadgeCount(tab, layerDefault), 8)

  // 无选中要素时即使来源是 selection 也不默认「仅所选」，避免空表
  const fallbackDefault = defaultAttributeTabFilter('selection', null)
  assert.equal(fallbackDefault.onlySelected, false)
  assert.equal(attributeTabBadgeCount({ ...tab, selection: null }, fallbackDefault), 8)

  // 仅所选且无选中：角标 0
  assert.equal(attributeTabBadgeCount({ ...tab, selection: null }, selectionDefault), 0)
})

test('SelectionToolbar removes the selected-features flyout and attribute-table toggle', () => {
  const toolbar = readFileSync(resolve(SRC, 'SelectionToolbar.tsx'), 'utf8')
  for (const forbidden of [
    'toolbar.selectedFeaturesTip',
    'selectedFlyoutOpen',
    'onToggleBottomDrawer',
    'onExportSelected',
    'SelectedFeaturesIcon',
    'TableDrawerIcon',
    'TableDrawer',
  ]) {
    assert.ok(!toolbar.includes(forbidden), `SelectionToolbar should no longer contain ${forbidden}`)
  }
  assert.match(toolbar, /onZoomToSelection/)
  assert.match(toolbar, /onZoomToSelection\(\)/)
})

test('MapView exposes selected-features entry in the bottom status bar and opens the multi-layer table', () => {
  const mapView = readFileSync(resolve(SRC, 'MapView.tsx'), 'utf8')
  const entryHits = mapView.match(/data-mapinfo-selected-features=""/g) ?? []
  assert.equal(entryHits.length, 2, 'bottom status bar entry should exist in both edit and view branches')
  assert.equal((mapView.match(/data-mapinfo-selected-count=""/g) ?? []).length, 2)
  assert.match(mapView, /mapinfo\.selectedFeatures/)
  assert.match(mapView, /const handleOpenSelectionTable = \(\): void => \{/)
  assert.match(mapView, /setBottomSource\('selection'\)/)
  assert.match(mapView, /setBottomSource\('layer'\)/)
  assert.match(mapView, /source=\{bottomSource\}/)
  assert.match(mapView, /getCachedFeatures=\{getCachedFeatures\}/)
  assert.match(mapView, /openRequestSeq=\{bottomOpenSeq\}/)
  // Removed props must not be passed to the left toolbar anymore.
  assert.doesNotMatch(mapView, /onToggleBottomDrawer=/)
  assert.doesNotMatch(mapView, /onExportSelected=\{openExportFeatures\}/)
})

test('SelectionBottomDrawer supports multiple layer tabs, per-tab filters, and header global actions', () => {
  const drawer = readFileSync(resolve(SRC, 'SelectionBottomDrawer.tsx'), 'utf8')
  for (const token of [
    'resolveAttributeTabs',
    'data-attribute-tab=',
    'data-attribute-deselect-all=""',
    'data-attribute-export=""',
    'data-attribute-close=""',
    'bottomTabActions',
    'handleDeselectAll',
    'onDeselectAll',
    'onOpenExportFeatures',
    'tabFilters',
    'updateActiveFilter',
    'source?: AttributeDrawerSource',
  ]) {
    assert.ok(drawer.includes(token), `SelectionBottomDrawer should include ${token}`)
  }
  assert.doesNotMatch(drawer, /initialOnlySelected/)
  assert.match(drawer, /attributeTabBadgeCount/)
  assert.match(drawer, /onlySelected: e\.target\.checked/)

  // Top-right header actions: deselect all, export GeoJSON & add to map, close.
  assert.match(
    drawer,
    /data-attribute-deselect-all=""[\s\S]*data-attribute-export=""[\s\S]*data-attribute-close=""/,
  )
  assert.match(drawer, /data-attribute-export=""[\s\S]*attrTable\.exportAddToMap/)
  assert.match(drawer, /disabled=\{selection\.totalSelected === 0\}/)
  assert.match(drawer, /className=\{`\$\{styles\.bottomHeaderBtn\} \$\{styles\.bottomHeaderPrimaryBtn\}`\}/)

  // Download All and the per-layer toolbar export icon are removed entirely.
  for (const forbidden of [
    'data-attribute-download',
    'attrTable.downloadAll',
    'attrTable.download',
    'downloadAttributeTableExport',
    'buildAttributeExportItems',
    'handleDownload',
    'ExportSmallIcon',
    'showFileEntryToast',
    'styles.bottomDownloadBtn',
    'styles.bottomToolbarIconBtn',
  ]) {
    assert.ok(!drawer.includes(forbidden), `SelectionBottomDrawer should no longer contain ${forbidden}`)
  }
  // Only one export trigger remains (the header button).
  assert.equal((drawer.match(/onClick=\{onOpenExportFeatures\}/g) ?? []).length, 1)
  assert.doesNotMatch(drawer, /className=\{styles\.modalClose\}/)

  const mapView = readFileSync(resolve(SRC, 'MapView.tsx'), 'utf8')
  assert.match(mapView, /const handleDrawerDeselectAll = \(\): void => \{/)
  assert.match(mapView, /onDeselectAll=\{handleDrawerDeselectAll\}/)
  assert.match(mapView, /fromSelection[\s\S]*setBottomSource\('layer'\)[\s\S]*setBottomDrawerOpen\(true\)/)

  // Old download-all frontend helper is deleted.
  assert.throws(() => readFileSync(resolve(SRC, 'attribute-export.ts'), 'utf8'))
})

test('per-layer toolbar Clear Selection removes only the active layer selection', () => {
  const empty = { byLayer: {}, totalSelected: 0, rev: 0 }
  const a = { layerId: 'a', layerName: 'A', rowIndices: [0, 2], totalCount: 2 }
  const b = { layerId: 'b', layerName: 'B', rids: [7], totalCount: 1 }
  const both = { byLayer: { a, b }, totalSelected: 3, rev: 4 }

  const afterA = removeLayerSelection(both, 'a')
  assert.deepEqual(Object.keys(afterA.byLayer), ['b'])
  assert.equal(afterA.byLayer.b, b)
  assert.equal(afterA.totalSelected, 1)
  assert.equal(afterA.rev, 5)
  // Original state is not mutated.
  assert.deepEqual(Object.keys(both.byLayer), ['a', 'b'])
  assert.equal(both.totalSelected, 3)

  const afterB = removeLayerSelection(afterA, 'b')
  assert.deepEqual(afterB.byLayer, {})
  assert.equal(afterB.totalSelected, 0)
  assert.equal(afterB.rev, 6)

  // Missing layer is a no-op.
  assert.equal(removeLayerSelection(empty, 'a'), empty)

  const drawer = readFileSync(resolve(SRC, 'SelectionBottomDrawer.tsx'), 'utf8')
  for (const token of [
    'onClearLayerSelection',
    'data-attribute-clear-layer=""',
    'disabled={!resolvedLayerId || layerSelectedCount === 0}',
    'onClearLayerSelection(resolvedLayerId)',
    'Clear selection in this layer',
    '清除当前图层的选中要素',
  ]) {
    assert.ok(drawer.includes(token), `SelectionBottomDrawer should include ${token}`)
  }
  // Single-layer clear button must not call the all-layers clear handler.
  assert.match(
    drawer,
    /data-attribute-clear-layer=""[\s\S]*onClearLayerSelection\(resolvedLayerId\)[\s\S]*onClearSelection\(\)/,
  )

  const hook = readFileSync(resolve(SRC, 'use-map-selection.ts'), 'utf8')
  assert.match(hook, /export function removeLayerSelection\(/)
  assert.match(hook, /const clearLayerSelection = useCallback\(/)
  assert.match(hook, /const hasOtherSelections = Object\.entries\(current\.byLayer\)\.some\(/)
  assert.match(hook, /if \(resetMode && !hasOtherSelections\) setMode\('pan'\)/)

  const mapView = readFileSync(resolve(SRC, 'MapView.tsx'), 'utf8')
  assert.match(mapView, /const handleClearLayerSelection = \(layerId: string\): void => \{/)
  assert.match(mapView, /mapSel\.clearLayerSelection\(layerId,/)
  assert.match(mapView, /onClearLayerSelection=\{handleClearLayerSelection\}/)
  // Sends only the cleared layer's selection tokens/layerId to the backend.
  assert.match(mapView, /body: JSON\.stringify\(\{ serverSelectionIds, layerIds: \[layerId\] \}\)/)
})

test('attribute table row single-click pans to feature and double-click zooms to feature', () => {
  const drawer = readFileSync(resolve(SRC, 'SelectionBottomDrawer.tsx'), 'utf8')
  for (const token of [
    'onPanToFeature',
    'onZoomToFeature',
    'getRowFeature',
    'row.feature ?? (resolvedLayerId ? getRowFeature?.(resolvedLayerId, row.id) : null)',
    'onDoubleClick={(e) => {',
    'if (e.detail > 1) return',
    'setActiveRowId(row.id)',
    'data-attribute-row-active={active ? \'\' : undefined}',
    'styles.bottomRowActive',
    '单击平移至该要素，双击缩放到该要素',
    'Click to pan to feature; double-click to zoom',
  ]) {
    assert.ok(drawer.includes(token), `SelectionBottomDrawer should include ${token}`)
  }
  // Single-click pans; double-click zooms; active row resets when tab/filter/page changes.
  assert.match(drawer, /onClick=\{\(e\) => \{[\s\S]*?onPanToFeature\(resolvedLayerId, feat, row\.id\)/)
  assert.match(drawer, /onDoubleClick=\{\(e\) => \{[\s\S]*?onZoomToFeature\(resolvedLayerId, feat, row\.id\)/)
  assert.match(drawer, /useEffect\(\(\) => \{\s*setActiveRowId\(null\)\s*onClearRowHighlight\?\.\(\)\s*\}, \[resolvedLayerId, onlySelected, search, page\]\)/)

  const mapView = readFileSync(resolve(SRC, 'MapView.tsx'), 'utf8')
  assert.match(mapView, /const handlePanToFeature = \(layerId: string, feature: Feature\): void => \{/)
  assert.match(mapView, /const bbox = computeSelectionBbox\(displayed\)/)
  assert.match(mapView, /map\.panTo\(\[\(west \+ east\) \/ 2, \(south \+ north\) \/ 2\], \{ duration: 500 \}\)/)
  assert.match(mapView, /const handleZoomToFeature = \(layerId: string, feature: Feature\): void => \{/)
  assert.match(mapView, /fitToGeoJSON\(map, displayed\)/)
  assert.match(mapView, /onPanToFeature=\{handlePanToFeature\}/)
  assert.match(mapView, /onZoomToFeature=\{handleZoomToFeature\}/)
  assert.match(mapView, /const getRowFeature = useCallback\(\(lid: string, rowIndex: number\): Feature \| null => \{/)
  // DuckDB 图层（__rid）与定义查询过滤后的缓存按 __i 查表，无 __i 时回退数组下标。
  assert.match(mapView, /renderCache\.current\[lid\]/)
  assert.match(mapView, /rowLookupOf\(fc\)/)
  assert.match(mapView, /fc\.features\[rowIndex\]/)
  assert.match(mapView, /getRowFeature=\{getRowFeature\}/)

  const css = readFileSync(resolve(SRC, 'selection.module.css'), 'utf8')
  assert.match(css, /\.bottomRowActive \{/)
  assert.match(css, /\.bottomRowActive td:first-child \{/)
})

test('multi-tab header export GeoJSON & add to map opens the export dialog and refreshes the map', () => {
  const drawer = readFileSync(resolve(SRC, 'SelectionBottomDrawer.tsx'), 'utf8')
  assert.match(drawer, /data-attribute-export=""[\s\S]*onClick=\{onOpenExportFeatures\}/)
  assert.match(drawer, /attrTable\.exportAddToMap/)

  const dialog = readFileSync(resolve(SRC, 'ExportFeaturesDialog.tsx'), 'utf8')
  assert.match(dialog, /\/webgis\/export-selected-features/)
  assert.match(dialog, /rowIndices/)
  assert.match(dialog, /onExported\?\.\(files/)
  // Export and "Add to map" are split: optional checkbox in footer left, unchecked by default.
  assert.match(dialog, /const \[addToMap, setAddToMap\] = useState\(false\)/)
  assert.match(dialog, /setAddToMap\(false\)/)
  assert.match(dialog, /data-export-add-to-map=""/)
  assert.match(dialog, /<span>\{isEn \? 'Add to map' : '上图'\}<\/span>/)
  assert.match(dialog, /body: JSON\.stringify\(\{ items, addToMap,/)
  assert.match(dialog, /exportAddToMapOption[\s\S]*btnSecondary[\s\S]*data-export-submit/)
  assert.match(dialog, /isEn \? 'Export GeoJSON' : '导出 GeoJSON'/)
  assert.doesNotMatch(dialog, /Export GeoJSON & Add to Map/)
  assert.doesNotMatch(dialog, /导出 GeoJSON 并上图/)
  assert.doesNotMatch(dialog, /automatically added to the map as a new layer\.'\s*\n\s*: '格式/)
  assert.match(dialog, /addToMap\s*\n\s*\? '格式：GeoJSON/)

  const mapView = readFileSync(resolve(SRC, 'MapView.tsx'), 'utf8')
  assert.match(mapView, /const handleFeaturesExported = \(files: ExportedFeatureFile\[\]\): void => \{/)
  assert.match(mapView, /const addedToMap = files\.some\(\(f\) => Boolean\(f\.newLayerId\)\)/)
  assert.match(mapView, /addedToMap\s*\n\s*\? uiText\(`\$\{msg\}（已作为新图层加载）`, `\$\{msg\} \(loaded as a new layer\)`\)\s*\n\s*: uiText\(`\$\{msg\}（已保存到工作区）`, `\$\{msg\} \(saved to workspace\)`\)/)
  assert.match(mapView, /if \(addedToMap\) \{[\s\S]*pollFpRef\.current = ''\s*\n\s*void pollNowRef\.current\?\.\(\)/)
  assert.match(mapView, /onExported=\{handleFeaturesExported\}/)
})

test('i18n keys for bottom selected-features entry & header export action exist in zh/en', () => {
  assert.equal(tZh('mapinfo.selectedFeatures'), '所选要素')
  assert.equal(tEn('mapinfo.selectedFeatures'), 'Selected')
  assert.match(tZh('mapinfo.selectedFeaturesTip'), /属性表/)
  assert.match(tEn('mapinfo.selectedFeaturesTip'), /attribute table/i)
  assert.equal(tZh('attrTable.deselectAll'), '全部取消')
  assert.equal(tEn('attrTable.deselectAll'), 'Deselect All')
  assert.equal(tZh('attrTable.exportAddToMap'), '导出 GeoJSON')
  assert.equal(tEn('attrTable.exportAddToMap'), 'Export GeoJSON')
  assert.match(tZh('attrTable.exportAddToMapTip'), /GeoJSON/)
  assert.match(tEn('attrTable.exportAddToMapTip'), /GeoJSON/)
  assert.equal(tZh('attrTable.close'), '关闭')
  assert.equal(tEn('attrTable.close'), 'Close')
  assert.match(tZh('attrTable.deselectAllTip'), /属性表/)
  assert.match(tEn('attrTable.deselectAllTip'), /attribute table/i)

  // Old download-all keys are removed from both dictionaries.
  for (const removed of [
    'attrTable.download',
    'attrTable.downloadTip',
    'attrTable.downloading',
    'attrTable.downloadDone',
    'attrTable.downloadFailed',
    'attrTable.downloadAll',
    'attrTable.downloadAllTip',
  ]) {
    assert.equal(tZh(removed), removed, `${removed} should be absent from zh`)
    assert.equal(tEn(removed), removed, `${removed} should be absent from en`)
  }
})

test('大图层完整数据：预览/高亮上限 2 万、属性表全量分页与选中集分页、导出携带 rids/令牌', () => {
  const drawer = readFileSync(resolve(SRC, 'SelectionBottomDrawer.tsx'), 'utf8')
  // 属性表按 200 行分页，且「仅所选」超过本地预览上限时可走服务端选中集令牌分页
  assert.match(drawer, /const PAGE_SIZE = 200/)
  assert.match(drawer, /const needRemoteSelectedRows = open && onlySelected/)
  assert.match(drawer, /&selectionId=\$\{encodeURIComponent\(selId\)\}/)
  assert.ok(drawer.includes("isEn ? 'Prev' : '上一页'"), '属性表应提供上一页按钮')
  assert.ok(drawer.includes("isEn ? 'Next' : '下一页'"), '属性表应提供下一页按钮')
  // 行 id 使用 DuckDB 的 __rid，便于行回查与导出选中
  assert.match(drawer, /id: typeof p\.__rid === 'number' \? p\.__rid : page \* PAGE_SIZE \+ i/)

  // 地图选中预览/高亮上限提高到 2 万，覆盖 9k+ 完整选择集
  const mapView = readFileSync(resolve(SRC, 'MapView.tsx'), 'utf8')
  assert.match(mapView, /const MAX_PER_RENDERER = 20_000/)
  assert.ok(!mapView.includes('const MAX_PER_RENDERER = 5000'), '高亮上限不应停留在 5000')
  const selectionHook = readFileSync(resolve(SRC, 'use-map-selection.ts'), 'utf8')
  assert.match(selectionHook, /cap = 20_000/)
  assert.match(selectionHook, /maxPerRenderer = 20_000/)

  // 图层导出弹窗传递 rids / 服务端选中令牌 / 选中总数
  const modal = readFileSync(resolve(SRC, 'LayerExportModal.tsx'), 'utf8')
  assert.match(modal, /selectedRids\?: number\[\]/)
  assert.match(modal, /serverSelectionId\?: string/)
  assert.match(modal, /selectedCount\?: number/)
  assert.match(modal, /\.\.\.\(selectedRids && selectedRids\.length > 0 \? \{ rids: selectedRids \} : \{\}\)/)
  assert.match(modal, /\.\.\.\(serverSelectionId \? \{ serverSelectionId \} : \{\}\)/)

  const panel = readFileSync(resolve(SRC, 'LayerPanel.tsx'), 'utf8')
  assert.match(panel, /selectedRids=\{exportLayer \? props\.selectionByLayer\?\.\[exportLayer\.id\]\?\.rids : undefined\}/)
  assert.match(panel, /serverSelectionId=\{exportLayer \? props\.selectionByLayer\?\.\[exportLayer\.id\]\?\.serverSelectionId : undefined\}/)
})
