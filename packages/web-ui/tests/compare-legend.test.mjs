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

const SRC = new URL('../src/', import.meta.url)
const read = (rel) => readFileSync(resolve(SRC.pathname, rel), 'utf8')

const legendOverlay = read('MapLegendOverlay.tsx')
const compareModal = read('CompareLayersModal.tsx')
const compareView = read('CompareView.tsx')
const mapView = read('MapView.tsx')
const css = read('webgis.module.css')

test('MapLegendOverlay stays backwards compatible with optional title / allowCornerSwitch / className', () => {
  assert.match(legendOverlay, /title\?: string/)
  assert.match(legendOverlay, /allowCornerSwitch\?: boolean/)
  assert.match(legendOverlay, /className\?: string/)
  assert.match(legendOverlay, /allowCornerSwitch = true/)
  assert.match(legendOverlay, /const resolvedTitle = title \?\? t\('legend\.title'\)/)
  assert.match(legendOverlay, /className \?\? '',/)
  assert.match(legendOverlay, /\{allowCornerSwitch && \(/)
  assert.match(legendOverlay, /aria-label=\{resolvedTitle\}/)
  assert.match(legendOverlay, /styles\.legendHeadTitle\}>\{resolvedTitle\}/)
  assert.match(legendOverlay, /styles\.legendPillTitle\}>\{resolvedTitle\}/)
})

test('CompareLayersModal exposes Legend + Legend Export and moves Basemap beside Sync view', () => {
  assert.match(compareModal, /showLegend\?: boolean/)
  assert.match(compareModal, /exportLegend\?: boolean/)
  assert.match(compareModal, /initialShowLegend\?: boolean/)
  assert.match(compareModal, /initialExportLegend\?: boolean/)
  assert.match(compareModal, /initialShowLegend = false/)
  assert.match(compareModal, /initialExportLegend = false/)
  assert.match(compareModal, /const \[showLegend, setShowLegend\] = useState\(initialShowLegend\)/)
  assert.match(compareModal, /const \[exportLegend, setExportLegend\] = useState\(initialExportLegend\)/)
  assert.match(compareModal, /setShowLegend\(initialShowLegend\)/)
  assert.match(compareModal, /setExportLegend\(initialExportLegend\)/)
  assert.match(compareModal, /checked=\{showLegend\}/)
  assert.match(compareModal, /t\?\.\('compare\.legendLabel'\) \?\? \(isEn \? 'Legend' : '图例'\)/)
  // Export Legend disabled + cleared when Legend is unchecked
  assert.match(compareModal, /const next = e\.target\.checked\s*setShowLegend\(next\)\s*if \(!next\) setExportLegend\(false\)/)
  assert.match(compareModal, /checked=\{showLegend && exportLegend\}/)
  assert.match(compareModal, /disabled=\{!showLegend\}/)
  assert.match(compareModal, /setExportLegend\(e\.target\.checked\)/)
  assert.match(compareModal, /compare\.exportLegendTip/)
  assert.match(compareModal, /compare\.exportLegendNeedLegend/)
  assert.match(compareModal, /t\?\.\('compare\.exportLegend'\) \?\? \(isEn \? 'Legend Export' : '导出图例'\)/)
  assert.match(compareModal, /showBasemap,\s*showLegend,\s*exportLegend: showLegend && exportLegend,\s*mode,/)
  assert.match(compareModal, /styles\.compareModalOptionsChecks/)
  assert.match(css, /\.compareModalOptionsChecks \{[^}]*display: flex;[^}]*gap: 14px;[^}]*flex-wrap: wrap;/)

  // Basemap lives in the mode row to the left of Sync view; options row holds Legend + Legend Export.
  const modeRowStart = compareModal.indexOf('styles.compareModalModeRow')
  const columnsStart = compareModal.indexOf('styles.compareModalColumns', modeRowStart)
  const modeRow = compareModal.slice(modeRowStart, columnsStart)
  assert.ok(modeRowStart >= 0 && columnsStart > modeRowStart)
  assert.match(modeRow, /styles\.compareModalModeChecks/)
  assert.match(modeRow, /t\?\.\('compare\.basemapLabel'\) \?\? \(isEn \? 'Basemap' : '底图'\)/)
  assert.match(modeRow, /compare\.syncView/)
  assert.ok(modeRow.indexOf('compare.basemapLabel') < modeRow.indexOf('compare.syncView'), 'Basemap should precede Sync view')

  const optionsChecksStart = compareModal.indexOf('styles.compareModalOptionsChecks')
  const optionsChecksEnd = compareModal.indexOf('compare.swapSides', optionsChecksStart)
  const optionsChecks = compareModal.slice(optionsChecksStart, optionsChecksEnd)
  assert.ok(optionsChecksStart >= 0 && optionsChecksEnd > optionsChecksStart)
  assert.match(optionsChecks, /compare\.legendLabel/)
  assert.match(optionsChecks, /compare\.exportLegend/)
  assert.ok(!optionsChecks.includes('compare.basemapLabel'), 'Basemap should no longer sit in the bottom-left options row')
  assert.match(css, /\.compareModalModeChecks \{[^}]*display: flex;[^}]*align-items: center;[^}]*gap: 14px;[^}]*flex-wrap: wrap;/)
})

test('MapView carries showLegend + exportLegend in CompareState and clears exportLegend when legend is hidden', () => {
  assert.match(mapView, /interface CompareState \{[^}]*showLegend: boolean/)
  assert.match(mapView, /interface CompareState \{[^}]*exportLegend: boolean/)
  assert.match(mapView, /showLegend: value\.showLegend \?\? false/)
  assert.match(mapView, /exportLegend: value\.exportLegend \?\? false/)
  assert.match(mapView, /showLegend: value\.showLegend \?\? compareState\.showLegend/)
  assert.match(mapView, /exportLegend: value\.exportLegend \?\? compareState\.exportLegend/)
  assert.match(mapView, /initialShowLegend=\{compareState\?\.showLegend \?\? false\}/)
  assert.match(mapView, /initialExportLegend=\{compareState\?\.exportLegend \?\? false\}/)
  assert.match(mapView, /showLegend=\{compareState\.showLegend\}/)
  assert.match(mapView, /exportLegend=\{Boolean\(compareState\.showLegend && compareState\.exportLegend\)\}/)
  assert.match(mapView, /onToggleLegend=\{\(next\) => setCompareState\(\(prev\) => \(prev \? \{ \.\.\.prev, showLegend: next, exportLegend: next \? prev\.exportLegend : false \} : prev\)\)\}/)
  // 主图既有图例不受影响 / Main-map legend remains untouched
  assert.match(mapView, /!compareState && \(\s*<MapLegendOverlay/)
})

test('CompareView reuses MapLegendOverlay + unified legend model for independent left/right legends and dock toggle', () => {
  assert.match(compareView, /import \{ MapLegendOverlay \} from '\.\/MapLegendOverlay\.js'/)
  assert.match(compareView, /import \{ buildLegendModel, legendDisplayRows \} from '\.\/legend-model\.js'/)
  assert.match(compareView, /showLegend\?: boolean/)
  assert.match(compareView, /exportLegend\?: boolean/)
  assert.match(compareView, /onToggleLegend\?: \(show: boolean\) => void/)
  assert.match(compareView, /showLegend = false/)
  assert.match(compareView, /exportLegend = false/)
  assert.match(compareView, /interface CompareCaptureInfo \{[^}]*showLegend: boolean/)
  assert.match(compareView, /interface CompareCaptureInfo \{[^}]*exportLegend: boolean/)
  assert.match(compareView, /showLegend,\s*exportLegend: Boolean\(showLegend && exportLegend\),/)
  assert.match(compareView, /legendDisplayRows\(buildLegendModel\(layers, \{ ids: leftIds, includeHidden: true, t \}\)\)/)
  assert.match(compareView, /legendDisplayRows\(buildLegendModel\(layers, \{ ids: rightIds, includeHidden: true, t \}\)\)/)
  assert.match(compareView, /const \[leftLegendCollapsed, setLeftLegendCollapsed\] = useState\(false\)/)
  assert.match(compareView, /const \[rightLegendCollapsed, setRightLegendCollapsed\] = useState\(false\)/)
  assert.match(compareView, /styles\.compareLegendPaneLeft/)
  assert.match(compareView, /styles\.compareLegendPaneRight/)
  assert.equal((compareView.match(/<MapLegendOverlay/g) ?? []).length, 2)
  assert.match(compareView, /corner="bottom-left"/)
  assert.match(compareView, /allowCornerSwitch=\{false\}/)
  assert.match(compareView, /title=\{t\('compare\.leftLegendTitle'\)\}/)
  assert.match(compareView, /title=\{t\('compare\.rightLegendTitle'\)\}/)
  assert.match(compareView, /className=\{styles\.compareLegendOverlay\}/)
  assert.match(compareView, /data-compare-dock-action="legend"/)
  assert.match(compareView, /aria-pressed=\{showLegend\}/)
  assert.match(compareView, /onToggleLegend\?\.\(!showLegend\)/)
  // 左右半屏定位容器与 Dock 上方定位 / Per-half panes and above-dock positioning
  const paneLeft = /\.compareLegendPaneLeft \{([^}]*)\}/.exec(css)?.[1] ?? ''
  const paneRight = /\.compareLegendPaneRight \{([^}]*)\}/.exec(css)?.[1] ?? ''
  for (const pane of [paneLeft, paneRight]) {
    assert.match(pane, /position: absolute;/)
    assert.match(pane, /top: 0;/)
    assert.match(pane, /bottom: 0;/)
    assert.match(pane, /width: 50%;/)
    assert.match(pane, /pointer-events: none;/)
    assert.match(pane, /z-index: 26;/)
  }
  assert.match(paneLeft, /left: 0;/)
  assert.match(paneRight, /left: 50%;/)
  assert.match(css, /\.mapLegendOverlay\.compareLegendOverlay\[data-legend-corner="bottom-left"\] \{[^}]*bottom: 68px;[^}]*left: 12px;[^}]*max-width: min\(260px, calc\(100% - 24px\)\);/)
  assert.match(css, /\.compareLegendOverlay \.legendPanel \{[^}]*max-height: min\(280px, calc\(100vh - 220px\)\);/)
})

test('compare legend i18n keys render in both languages', () => {
  const zh = createTranslator('zh')
  const en = createTranslator('en')
  assert.equal(zh('compare.showLegend'), '显示图例')
  assert.equal(en('compare.showLegend'), 'Show legend')
  assert.equal(zh('compare.basemapLabel'), '底图')
  assert.equal(en('compare.basemapLabel'), 'Basemap')
  assert.equal(zh('compare.legendLabel'), '图例')
  assert.equal(en('compare.legendLabel'), 'Legend')
  assert.equal(zh('compare.exportLegend'), '导出图例')
  assert.equal(en('compare.exportLegend'), 'Legend Export')
  assert.equal(zh('compare.exportLegendTip'), '导出 PNG 或复制到剪贴板时一并导出左右两侧图例')
  assert.equal(en('compare.exportLegendTip'), 'Include both compare legends when exporting PNG or copying to clipboard')
  assert.equal(zh('compare.exportLegendNeedLegend'), '请先勾选「图例」后再导出图例')
  assert.equal(en('compare.exportLegendNeedLegend'), 'Enable Legend first to export legends')
  assert.equal(zh('compare.leftLegendTitle'), '左侧图例')
  assert.equal(en('compare.leftLegendTitle'), 'Left Legend')
  assert.equal(zh('compare.rightLegendTitle'), '右侧图例')
  assert.equal(en('compare.rightLegendTitle'), 'Right Legend')
})

test('legend-draw supports optional title and viewportRect while staying backwards compatible', () => {
  const legendDraw = read('legend-draw.ts')
  assert.match(legendDraw, /title\?: string/)
  assert.match(legendDraw, /viewportRect\?: \{ x: number; y: number; w: number; h: number \}/)
  assert.match(legendDraw, /const vr = opts\.viewportRect \?\? \{ x: 0, y: 0, w: canvasW, h: canvasH \}/)
  assert.match(legendDraw, /const title = opts\.title \?\? \(opts\.t \? opts\.t\('legend\.title'\) : '图例'\)/)
  assert.match(legendDraw, /Math\.floor\(vr\.w \* 0\.46\)/)
  assert.match(legendDraw, /Math\.floor\(vr\.h \* 0\.62\)/)
  assert.match(legendDraw, /px = vr\.x \+ vr\.w - margin - panelW; py = vr\.y \+ vr\.h - margin - panelH/)
  assert.match(legendDraw, /px = vr\.x \+ margin; py = vr\.y \+ vr\.h - margin - panelH/)
  assert.match(legendDraw, /fitLegendText\(ctx, title, panelW - pad \* 2\)/)
})
