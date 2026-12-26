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
import {
  COMPARE_ALLOW_DECK_OPTS,
  DEFAULT_COMPARE_CONFIG,
  clampComparePct,
  compareCamerasNearlyEqual,
  compareIneligibleReason,
  compareLayerRank,
  compareSummaries,
  convertCompareCenter,
  detectCompareCrsMismatch,
  effectiveCompareSyncView,
  isCompareEligibleLayer,
  isDeckCompareLayer,
  normalizeCompareConfig,
  pruneCompareIds,
} from '../dist/compare-logic.js'

const SRC = new URL('../src/', import.meta.url)
const readSrc = (rel) => readFileSync(resolve(SRC.pathname, rel), 'utf8')

function mkLayer(overrides) {
  return {
    id: 'l1',
    name: 'Layer 1',
    rev: 1,
    visible: true,
    color: '#3b82f6',
    mode: 'points',
    geometryTypes: ['Point'],
    ...overrides,
  }
}

test('effectiveCompareSyncView & normalizeCompareConfig enforce swipe sync lock and allow sideBySide toggle', () => {
  assert.equal(effectiveCompareSyncView('swipe', true), true)
  assert.equal(effectiveCompareSyncView('swipe', false), true)
  assert.equal(effectiveCompareSyncView('sideBySide', true), true)
  assert.equal(effectiveCompareSyncView('sideBySide', false), false)

  assert.deepEqual(normalizeCompareConfig(), DEFAULT_COMPARE_CONFIG)
  assert.deepEqual(normalizeCompareConfig({ mode: 'swipe', syncView: false }), {
    mode: 'swipe',
    syncView: true,
    leftBaseMapId: null,
    rightBaseMapId: null,
  })
  assert.deepEqual(normalizeCompareConfig({
    mode: 'sideBySide',
    syncView: false,
    leftBaseMapId: 'amap-img',
    rightBaseMapId: 'esri-imagery',
  }), {
    mode: 'sideBySide',
    syncView: false,
    leftBaseMapId: 'amap-img',
    rightBaseMapId: 'esri-imagery',
  })
  assert.deepEqual(normalizeCompareConfig({
    mode: 'sideBySide',
    syncView: true,
    leftBaseMapId: '   ',
    rightBaseMapId: '',
  }), {
    mode: 'sideBySide',
    syncView: true,
    leftBaseMapId: null,
    rightBaseMapId: null,
  })
})

test('isCompareEligibleLayer & compareIneligibleReason unlock Deck.gl with allowDeck while excluding tile3d and tile', () => {
  const vecPoint = mkLayer({ id: 'pt', mode: 'points', geometryTypes: ['Point'] })
  const hexLayer = mkLayer({ id: 'hex', mode: 'hex', geometryTypes: ['Point'] })
  const arcLayer = mkLayer({ id: 'arc', mode: 'arc', geometryTypes: ['LineString'] })
  const tripsLayer = mkLayer({ id: 'trips', mode: 'trips', geometryTypes: ['LineString'] })
  const wallLayer = mkLayer({ id: 'wall', mode: 'wall', geometryTypes: ['Polygon'] })
  const radialLayer = mkLayer({ id: 'rad', mode: 'radial', geometryTypes: ['Point'] })
  const deckRaw = mkLayer({ id: 'raw', mode: 'points', renderer: 'deck', dataFormat: 'arrow' })
  const rasterOk = mkLayer({ id: 'ras', mode: 'raster', raster: { url: 'https://tiles.example.com/{z}/{x}/{y}.png' } })
  const rasterEmpty = mkLayer({ id: 'ras0', mode: 'raster' })
  const tile3d = mkLayer({ id: 't3d', mode: 'tile3d' })
  const offlineTile = mkLayer({ id: 'tile', mode: 'tile' })

  // Standard vector / hex / valid raster are always eligible.
  assert.equal(isCompareEligibleLayer(vecPoint), true)
  assert.equal(isCompareEligibleLayer(hexLayer), true)
  assert.equal(isCompareEligibleLayer(rasterOk), true)
  assert.equal(compareIneligibleReason(rasterEmpty), 'raster-no-url')

  // Deck layers require allowDeck: true.
  for (const dl of [arcLayer, tripsLayer, wallLayer, radialLayer, deckRaw]) {
    assert.equal(isDeckCompareLayer(dl), true)
    assert.equal(isCompareEligibleLayer(dl), false)
    assert.equal(compareIneligibleReason(dl), 'deck-disabled')
    assert.equal(isCompareEligibleLayer(dl, COMPARE_ALLOW_DECK_OPTS), true)
    assert.equal(compareIneligibleReason(dl, COMPARE_ALLOW_DECK_OPTS), null)
  }

  // tile3d and tile are ALWAYS excluded even with allowDeck: true.
  assert.equal(isDeckCompareLayer(tile3d), false)
  assert.equal(isDeckCompareLayer(offlineTile), false)
  assert.equal(isCompareEligibleLayer(tile3d, COMPARE_ALLOW_DECK_OPTS), false)
  assert.equal(compareIneligibleReason(tile3d, COMPARE_ALLOW_DECK_OPTS), 'tile3d')
  assert.equal(isCompareEligibleLayer(offlineTile, COMPARE_ALLOW_DECK_OPTS), false)
  assert.equal(compareIneligibleReason(offlineTile, COMPARE_ALLOW_DECK_OPTS), 'tile')
})

test('compareLayerRank, compareSummaries and pruneCompareIds order raster < poly/hex < line < point < deck effects', () => {
  const layers = [
    mkLayer({ id: 'arc', mode: 'arc', geometryTypes: ['LineString'] }),
    mkLayer({ id: 'pt', mode: 'points', geometryTypes: ['Point'] }),
    mkLayer({ id: 'line', mode: 'points', geometryTypes: ['LineString'] }),
    mkLayer({ id: 'poly', mode: 'points', geometryTypes: ['Polygon'] }),
    mkLayer({ id: 'hex', mode: 'hex', geometryTypes: ['Point'] }),
    mkLayer({ id: 'ras', mode: 'raster', raster: { url: 'https://example.com/{z}/{x}/{y}.png' } }),
    mkLayer({ id: 't3d', mode: 'tile3d' }),
    mkLayer({ id: 'tile', mode: 'tile' }),
  ]

  assert.equal(compareLayerRank(layers[5]), 0)
  assert.equal(compareLayerRank(layers[3]), 1)
  assert.equal(compareLayerRank(layers[4]), 1)
  assert.equal(compareLayerRank(layers[2]), 2)
  assert.equal(compareLayerRank(layers[1]), 3)
  assert.equal(compareLayerRank(layers[0]), 4)

  const ordered = compareSummaries(layers, layers.map((l) => l.id), COMPARE_ALLOW_DECK_OPTS)
  assert.deepEqual(ordered.map((l) => l.id), ['ras', 'poly', 'hex', 'line', 'pt', 'arc'])

  const pruned = pruneCompareIds(layers, ['arc', 't3d', 'tile', 'missing', 'hex'], COMPARE_ALLOW_DECK_OPTS)
  assert.deepEqual(pruned, ['arc', 'hex'])
})

test('clampComparePct clamps out-of-range and non-finite inputs', () => {
  assert.equal(clampComparePct(-12), 0)
  assert.equal(clampComparePct(0), 0)
  assert.equal(clampComparePct(37.5), 37.5)
  assert.equal(clampComparePct(140), 100)
  assert.equal(clampComparePct(Number.NaN), 50)
  assert.equal(clampComparePct(Number.POSITIVE_INFINITY), 50)
})

test('detectCompareCrsMismatch & convertCompareCenter handle mixed WGS-84 / GCJ-02 without silent offset', () => {
  assert.deepEqual(detectCompareCrsMismatch(true, true, 'swipe', true), {
    mixed: false,
    leftCrs: 'GCJ02',
    rightCrs: 'GCJ02',
    swipeDistortionWarning: false,
  })
  assert.deepEqual(detectCompareCrsMismatch(true, false, 'swipe', true), {
    mixed: true,
    leftCrs: 'GCJ02',
    rightCrs: 'WGS84',
    swipeDistortionWarning: true,
  })
  assert.deepEqual(detectCompareCrsMismatch(false, true, 'sideBySide', true), {
    mixed: true,
    leftCrs: 'WGS84',
    rightCrs: 'GCJ02',
    swipeDistortionWarning: false,
  })
  assert.deepEqual(detectCompareCrsMismatch(true, false, 'swipe', false), {
    mixed: false,
    leftCrs: 'WGS84',
    rightCrs: 'WGS84',
    swipeDistortionWarning: false,
  })

  // Same CRS returns exact coordinates.
  assert.deepEqual(convertCompareCenter([116.391, 39.907], false, false), [116.391, 39.907])
  assert.deepEqual(convertCompareCenter([116.391, 39.907], true, true), [116.391, 39.907])

  // WGS-84 -> GCJ-02 -> WGS-84 in Beijing shifts noticeably on forward transform and round-trips cleanly.
  const gcj = convertCompareCenter([116.3912, 39.9075], false, true)
  assert.ok(Math.abs(gcj[0] - 116.3912) > 0.001, 'expected GCJ-02 longitude offset in China')
  const back = convertCompareCenter(gcj, true, false)
  assert.ok(Math.abs(back[0] - 116.3912) < 1e-4)
  assert.ok(Math.abs(back[1] - 39.9075) < 1e-4)
})

test('compareCamerasNearlyEqual guards bidirectional camera sync against float oscillation', () => {
  const base = { center: [121.4737, 31.2304], zoom: 11, bearing: 0, pitch: 0 }
  assert.equal(compareCamerasNearlyEqual(base, {
    center: [121.4737 + 1e-9, 31.2304 - 1e-9],
    zoom: 11 + 1e-6,
    bearing: 0,
    pitch: 0,
  }), true)
  assert.equal(compareCamerasNearlyEqual(base, {
    center: [121.474, 31.2304],
    zoom: 11,
    bearing: 0,
    pitch: 0,
  }), false)
  assert.equal(compareCamerasNearlyEqual(base, {
    center: [121.4737, 31.2304],
    zoom: 11.2,
    bearing: 0,
    pitch: 0,
  }), false)
})

test('CompareView & CompareLayersModal source locks: lazy DeckController, full disposal, side-by-side sync, export hook', () => {
  const compareView = readSrc('CompareView.tsx')
  const compareModal = readSrc('CompareLayersModal.tsx')
  const mapView = readSrc('MapView.tsx')

  // Deck.gl must stay lazy-loaded (never statically value-imported into initial bundle).
  assert.match(compareView, /ensure\('deck'\)/)
  assert.doesNotMatch(compareView, /import\s+\{[^}]*DeckController[^}]*\}\s+from/)
  assert.doesNotMatch(compareView, /from\s+['"]@deck\.gl\//)

  // Both sides dispose DeckController, listeners, timers, and WebGL maps on exit.
  assert.match(compareView, /function disposeSideRuntime/)
  assert.match(compareView, /rt\.deckRef\.current\?\.dispose\(\)/)
  assert.match(compareView, /disposeSideRuntime\(leftRtRef\.current\)/)
  assert.match(compareView, /disposeSideRuntime\(rightRtRef\.current\)/)
  assert.match(compareView, /left\.off\('move',\s*onLeftMove\)/)
  assert.match(compareView, /right\.off\('move',\s*onRightMove\)/)

  // Side-by-side mode, bidirectional loop-free sync, and per-side CRS conversion.
  assert.match(compareView, /let syncLeader:\s*'left'\s*\|\s*'right'\s*\|\s*null\s*=\s*null/)
  assert.match(compareView, /compareCamerasNearlyEqual/)
  assert.match(compareView, /convertCompareCenter/)
  assert.match(compareView, /detectCompareCrsMismatch/)
  assert.match(compareView, /styles\.compareSideBySide/)
  assert.match(compareView, /styles\.compareSeam/)
  assert.match(compareView, /setMapInteractive/)
  assert.match(compareView, /getCaptureInfo:/)

  // Modal exposes mode switch, sync toggle, per-side basemaps, and explicit tile3d/tile exclusion copy.
  assert.match(compareModal, /compareIneligibleReason/)
  assert.match(compareModal, /compare\.ineligibleTile3d/)
  assert.match(compareModal, /compare\.ineligibleTile/)
  assert.match(compareModal, /compare\.modeSideBySide/)
  assert.match(compareModal, /compare\.syncView/)
  assert.match(compareModal, /compare\.leftBaseMap/)
  assert.match(compareModal, /compare\.rightBaseMap/)

  // MapView wires allowDeck and compare export through lazy export chunk.
  assert.match(mapView, /COMPARE_ALLOW_DECK_OPTS/)
  assert.match(mapView, /runCompareExportAction/)
  assert.match(mapView, /onQuickExport=\{\(action\) => void runQuick\(action\)\}/)
})
