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
import { waitMapIdle } from '../dist/map-export.js'

const SRC = new URL('../src/', import.meta.url)
const read = (rel) => readFileSync(resolve(SRC.pathname, rel), 'utf8')

const dialog = read('ExportMapDialog.tsx')
const mapExport = read('map-export.ts')
const mapView = read('MapView.tsx')
const layerPanel = read('LayerPanel.tsx')
const compareView = read('CompareView.tsx')
const compareLogic = read('compare-logic.ts')
const deckCtrl = read('deck/controller.ts')
const tile3dCtrl = read('deck/tile3d-controller.ts')
const css = read('webgis.module.css')
const dict = read('i18n/dictionary.ts')

test('ExportMapDialog: temporary layer filter, visible-only layers and stable initialization', () => {
  assert.match(dialog, /withTemporaryLayerFilter\s*\(/)
  assert.match(dialog, /setOverlayHidden:\s*props\.setExportHiddenLayers/)
  assert.match(dialog, /l\.visible !== false && !selected\.has\(l\.id\)/)
  assert.match(dialog, /const noLayers = selected\.size === 0 \|\| visibleCount === 0/)
  assert.match(dialog, /disabled=\{busy \|\| noLayers\}/)
  assert.match(dialog, /export\.noLayersSelected/)
  assert.match(dialog, /selected\.size === 0/)

  // Initialization effect depends on open + prefill.seq only (polling refreshes must not reset the form).
  assert.match(dialog, /\},\s*\[props\.open,\s*props\.prefill\?\.seq\]\)/)
  assert.doesNotMatch(dialog, /\[\s*props\.open\s*,\s*props\.layers/)
  assert.doesNotMatch(dialog, /\[\s*props\.open\s*,\s*props\.prefill\s*\]/)
  assert.match(dialog, /initializedWithLayersRef/)
  assert.match(dialog, /visibleIdsKey/)

  // Preview hides only when there is nothing to preview; no stale hidden={items.length === 0}.
  assert.doesNotMatch(dialog, /hidden=\{items\.length === 0\}/)
  assert.match(dialog, /previewHidden = noLayers/)
  assert.match(dialog, /hidden=\{previewHidden\}/)

  // Esc/close/re-entrancy guards.
  assert.match(dialog, /e\.key !== 'Escape'/)
  assert.match(dialog, /requestCloseRef\.current\(\)/)
  assert.match(dialog, /const requestClose = \(\): void =>/)
  assert.match(dialog, /actionSeqRef/)
  assert.match(dialog, /busyRef/)
  assert.match(dialog, /window\.addEventListener\('keydown', onKey\)/)
  assert.match(dialog, /window\.removeEventListener\('keydown', onKey\)/)
})

test('ExportMapDialog: download is not blocked by host upload; canvas extraction handles failures', () => {
  // Pure download path saves the file first, then fires-and-forgets the host report with error toast.
  const fireIdx = dialog.indexOf('void Promise.resolve(props.onExported(dataUrl')
  assert.ok(fireIdx > 0, 'non-blocking onExported call missing')
  const downloadIdx = dialog.lastIndexOf('await downloadCanvasBlob(canvas', fireIdx)
  assert.ok(downloadIdx > 0, 'downloadCanvasBlob must run before fire-and-forget onExported')
  assert.ok(downloadIdx < fireIdx)
  assert.match(dialog, /void Promise\.resolve\(props\.onExported\(dataUrl/)
  assert.ok((dialog.match(/t\('export\.uploadFailed'\)/g) ?? []).length >= 2, 'upload failure toast in both paths')
  assert.match(dialog, /t\('export\.saved'\)/)
  assert.doesNotMatch(dialog, /downloadCanvas\s*\(/) // no local downloadCanvas helper
  assert.doesNotMatch(dialog, /blob === null/)
  assert.doesNotMatch(dialog, /if \(!blob\)\s*return/)
  // canvasToDataUrl can throw SecurityError on tainted canvases; it must be caught and surfaced.
  assert.match(dialog, /try\s*\{\s*dataUrl = canvasToDataUrl\(canvas\)\s*\}\s*catch/)
  assert.match(dialog, /export\.copyTainted/)
  assert.match(dialog, /export\.downloadFailed/)
})

test('ExportMapDialog: precise scale formula and honest 3D Tiles warning', () => {
  assert.match(dialog, /exportMetersPerOutputPixel\s*\(/)
  assert.doesNotMatch(dialog, /156543\.03392/)
  assert.match(dialog, /export\.tile3dNotCaptured/)
  assert.match(dialog, /hasSelectedTile3d/)
  assert.match(dialog, /l\.visible !== false && l\.mode === 'tile3d' && selected\.has\(l\.id\)/)
  assert.match(dialog, /\{hasSelectedTile3d && <div className=\{styles\.exportWarn\}/)
  assert.doesNotMatch(dialog, /导出地图图片 \/ PDF|Export Map Image \/ PDF/)
})

test('map-export: waitMapIdle cleans up listeners, exportRasterScale replaces the misnamed helper', () => {
  assert.match(mapExport, /export function waitMapIdle/)
  assert.match(mapExport, /map\.off\('idle', done\)/)
  assert.match(mapExport, /map\.on\('idle', done\)/)
  assert.doesNotMatch(mapExport, /map\.once\(/)
  assert.match(mapExport, /export function exportRasterScale/)
  assert.doesNotMatch(mapExport, /exportPixelsPerRasterPixel/)
  assert.doesNotMatch(dialog, /exportPixelsPerRasterPixel/)
})

test('waitMapIdle removes its idle listener on idle and on timeout', async () => {
  const makeEmitter = () => {
    const handlers = new Map()
    return {
      map: {
        on(ev, fn) {
          if (!handlers.has(ev)) handlers.set(ev, new Set())
          handlers.get(ev).add(fn)
        },
        off(ev, fn) {
          handlers.get(ev)?.delete(fn)
        },
      },
      emit(ev) {
        for (const fn of [...(handlers.get(ev) ?? [])]) fn()
      },
      count(ev) {
        return handlers.get(ev)?.size ?? 0
      },
    }
  }

  const a = makeEmitter()
  const p = waitMapIdle(a.map, 1000)
  assert.equal(a.count('idle'), 1)
  a.emit('idle')
  await p
  assert.equal(a.count('idle'), 0)

  const b = makeEmitter()
  await waitMapIdle(b.map, 1)
  assert.equal(b.count('idle'), 0)
})

test('MapView: mounts on-canvas legend outside compare, quick-export shortcut and LayerPanel wiring', () => {
  assert.match(mapView, /import \{ MapLegendOverlay, useLegendOverlayPrefs \} from '\.\/MapLegendOverlay\.js'/)
  assert.match(mapView, /\{!compareState && \(\s*<MapLegendOverlay/)
  assert.match(mapView, /rows=\{legendRows\}/)
  assert.match(mapView, /corner=\{legendPrefs\.corner\}/)
  assert.match(mapView, /collapsed=\{legendPrefs\.collapsed\}/)
  assert.match(mapView, /onCornerChange=\{legendPrefs\.setCorner\}/)
  assert.match(mapView, /onCollapsedChange=\{legendPrefs\.setCollapsed\}/)
  assert.match(mapView, /styleDrawerOpen=/)
  assert.match(mapView, /bottomDrawerOpen=/)
  assert.match(mapView, /layerPanelOpen=/)

  // Quick-export shortcut: Cmd/Ctrl+Shift+E with input/contentEditable guards.
  assert.match(mapView, /\(e\.metaKey \|\| e\.ctrlKey\)/)
  assert.match(mapView, /!e\.shiftKey/)
  assert.match(mapView, /e\.key\.toLowerCase\(\) !== 'e'/)
  assert.match(mapView, /e\.repeat \|\| e\.altKey/)
  assert.match(mapView, /el\.tagName === 'INPUT' \|\| el\.tagName === 'TEXTAREA' \|\| el\.tagName === 'SELECT' \|\| el\.isContentEditable/)
  assert.match(mapView, /e\.preventDefault\(\)/)
  assert.match(mapView, /runQuickRef\.current\('download'\)/)
  assert.match(mapView, /window\.addEventListener\('keydown', onKey\)/)
  assert.match(mapView, /window\.removeEventListener\('keydown', onKey\)/)

  // Prefetch of the export lazy chunk.
  assert.match(mapView, /ensure\('export'\)[\s\S]{0,200}prefetchExport|prefetchExport[\s\S]{0,200}ensure\('export'\)/)
  assert.match(mapView, /requestIdleCallback/)
  // Compare mode blocks export/quick export before compare opens.
  assert.ok((mapView.match(/compareActiveRef\.current/g) ?? []).length >= 3)

  assert.match(mapView, /onQuickExport=\{\(\) => void runQuick\('download'\)\}/)
  assert.match(mapView, /onCopyPng=\{\(\) => void runQuick\('copy'\)\}/)
  assert.match(mapView, /compareActive=\{compareState !== null\}/)
  assert.match(mapView, /setExportHiddenLayers=\{\(ids\) => \{[\s\S]{0,160}deckRef\.current\?\.setExportHidden\(ids\)[\s\S]{0,80}tile3dRef\.current\?\.setExportHidden\(ids\)/)
  // Compare entry honors config defaults (mode/syncView/base maps).
  assert.match(mapView, /mode: value\.mode \?\? DEFAULT_COMPARE_CONFIG\.mode/)
  assert.match(mapView, /syncView: value\.syncView \?\? DEFAULT_COMPARE_CONFIG\.syncView/)
  // AI export requests carry seq so the dialog can distinguish new requests from polling refreshes.
  assert.match(mapView, /seq: st\.exportRequest\.seq/)
})

test('LayerPanel: quick export/copy entries, layout export menu, compare banner and localized shortcut', () => {
  assert.match(layerPanel, /styles\.mapMenuIconBtn/)
  assert.match(layerPanel, /aria-label=\{props\.t\('export\.quickDownload'\)\}/)
  assert.match(layerPanel, /export\.quickDownloadTip/)
  assert.match(layerPanel, /export\.quickDownload/)
  assert.match(layerPanel, /export\.copyPng/)
  assert.match(layerPanel, /export\.copyPngTip/)
  assert.match(layerPanel, /export\.layoutExport/)
  assert.match(layerPanel, /props\.onQuickExport\?\./)
  assert.match(layerPanel, /props\.onCopyPng\?\./)
  assert.match(layerPanel, /props\.compareActive/)
  assert.match(layerPanel, /layer\.compareBanner/)
  assert.match(layerPanel, /data-compare-banner/)
  assert.match(layerPanel, /function quickExportShortcutLabel\(\)/)
  assert.match(layerPanel, /⌘⇧E/)
  assert.match(layerPanel, /Ctrl\+Shift\+E/)
  assert.match(layerPanel, /styles\.layerMenuShortcut/)
})

test('CompareView: Esc-friendly controls, reset 50%, NavigationControl, localized separator and P1 handles', () => {
  assert.match(compareView, /forwardRef<CompareViewHandle,\s*CompareViewProps>/)
  assert.match(compareView, /export interface CompareViewHandle/)
  assert.match(compareView, /useImperativeHandle\(ref/)
  assert.match(compareView, /getMaps:/)
  assert.match(compareView, /getSplitPct:/)
  assert.match(compareView, /setSplitPct:/)
  assert.match(compareView, /resetSplit:/)
  assert.match(compareView, /new maplibregl\.NavigationControl\(\{ showZoom: true, showCompass: true, visualizePitch: false \}\)/)
  assert.match(compareView, /left\.addControl\(navControl, 'top-right'\)/)
  assert.match(compareView, /left\.removeControl\(navControl\)/)
  assert.match(compareView, /compare\.resetSplit/)
  assert.match(compareView, /compare\.resetSplitTip/)
  assert.match(compareView, /compare\.nameSeparator/)
  assert.match(compareView, /t\('compare\.exitTip'\)/)
  assert.match(compareView, /disabled=\{splitPct === 50\}/)
  assert.match(compareView, /syncViewRef\.current === false/)
  assert.match(compareView, /data-compare-mode=\{mode\}/)
  assert.match(compareView, /data-compare-sync=\{syncView \? 'true' : 'false'\}/)
  assert.doesNotMatch(compareView, /join\('、'\)/)
  assert.match(compareView, /allowDeck/)
  assert.match(compareView, /leftBaseMap\b/)
  assert.match(compareView, /rightBaseMap\b/)

  assert.match(compareLogic, /export type CompareMode = 'swipe' \| 'sideBySide'/)
  assert.match(compareLogic, /export interface CompareViewConfig/)
  assert.match(compareLogic, /export const DEFAULT_COMPARE_CONFIG/)
  assert.match(compareLogic, /export interface CompareCaptureSide/)
  assert.match(compareLogic, /export interface CompareExportRequest/)
  assert.match(compareLogic, /isCompareEligibleLayer\(layer: LayerSummary, opts: CompareEligibilityOpts = \{\}\)/)
  assert.match(compareLogic, /case 'sideBySide'|sideBySide/)
})

test('controller sources expose temporary export hiding hooks', () => {
  assert.match(deckCtrl, /setExportHidden\(ids: string\[\] \| null\): void/)
  assert.match(deckCtrl, /sameStringSet/)
  assert.match(deckCtrl, /gateExportHidden/)
  assert.match(deckCtrl, /this\.exportHidden\?\.has\(id\)/)
  assert.match(tile3dCtrl, /setExportHidden\(ids: string\[\] \| null\): void/)
  assert.match(tile3dCtrl, /exportHidden\?\.has\(l\.id\)/)
  assert.match(tile3dCtrl, /setExportHidden\(ids\)/)
})

test('CSS: legend corner placement and compare control offsets exist', () => {
  for (const corner of ['top-right', 'bottom-right', 'bottom-left', 'top-left']) {
    assert.ok(css.includes(`.mapLegendOverlay[data-legend-corner="${corner}"]`), `missing legend corner ${corner}`)
  }
  assert.match(css, /\[data-style-drawer="true"\]/)
  assert.match(css, /\[data-bottom-drawer="true"\]/)
  assert.match(css, /\[data-layer-panel="false"\]/)
  assert.match(css, /\.legendPanel\s*\{/)
  assert.match(css, /\.legendPill\s*\{/)
  assert.match(css, /\.compareRoot \.compareMapLeft :global\(\.maplibregl-ctrl-top-right\)\s*\{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 52px\);[^}]*right:\s*auto;[^}]*left:\s*10px;/)
  assert.match(css, /\.layerCompareBanner\s*\{/)
  assert.match(css, /\.compareBarBtn:disabled\s*\{/)
})

test('dictionary: new keys in both locales, corrected copy, no misleading / PDF text', () => {
  const enStart = dict.indexOf('export const en')
  assert.ok(enStart > 0)
  const zhSlice = dict.slice(0, enStart)
  const enSlice = dict.slice(enStart)
  const countKey = (src, key) => {
    const needle = `'${key}':`
    let count = 0
    let idx = 0
    while ((idx = src.indexOf(needle, idx)) !== -1) {
      count += 1
      idx += needle.length
    }
    return count
  }
  const newKeys = [
    'legend.title', 'legend.collapse', 'legend.expand', 'legend.corner', 'legend.cornerLabel',
    'legend.cornerTopRight', 'legend.cornerBottomRight', 'legend.cornerBottomLeft', 'legend.cornerTopLeft',
    'legend.overflow', 'legend.missing', 'legend.fieldNote', 'legend.chartPie', 'legend.chartBar',
    'legend.chartNote', 'legend.sampledFrom',
    'export.quickDownload', 'export.quickDownloadTip', 'export.copyPng', 'export.layoutExport',
    'export.quickDone', 'export.quickFailed', 'export.copyPngTip', 'export.copied', 'export.copyUnsupported',
    'export.copyDenied', 'export.copyTainted', 'export.copyFailed', 'export.saved', 'export.downloadFailed',
    'export.uploadFailed', 'export.noLayersSelected', 'export.tile3dNotCaptured', 'export.tile3dShortHint',
    'compare.nameSeparator', 'compare.resetSplit', 'compare.resetSplitTip', 'compare.exitTip',
    'layer.compareBanner', 'layerProps.showLegendHint',
    'project.exportMap', 'layerProps.showLegend',
  ]
  for (const key of newKeys) {
    assert.equal(countKey(zhSlice, key), 1, `zh missing/duplicate ${key}`)
    assert.equal(countKey(enSlice, key), 1, `en missing/duplicate ${key}`)
  }

  assert.match(dict, /'project\.exportMap': '导出地图图片 \(PNG\)'/)
  assert.match(dict, /'project\.exportMap': 'Export Map Image \(PNG\)'/)
  assert.match(dict, /'layerProps\.showLegend': '显示图例（画布与出图）'/)
  assert.match(dict, /'layerProps\.showLegend': 'Show in legend \(canvas & export\)'/)
  assert.match(dict, /'layer\.compareBanner': '卷帘对比中/)
  assert.match(dict, /'compare\.nameSeparator': ', '/)

  assert.doesNotMatch(dict, /导出地图图片 \/ PDF/)
  assert.doesNotMatch(dict, /Export Map Image \/ PDF/)
  assert.doesNotMatch(dict, /'project\.saveMenuTitle': '[^']*\/ PDF/)
  assert.doesNotMatch(dict, /'layerProps\.showLegend': '显示图例'/)
  assert.doesNotMatch(dict, /'layerProps\.showLegend': 'Show legend'/)
  assert.doesNotMatch(dict, /\/\s*PDF/)
})
