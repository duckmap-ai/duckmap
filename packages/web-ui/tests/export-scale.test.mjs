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
import {
  EARTH_CIRCUMFERENCE_M,
  MAPLIBRE_TILE_SIZE,
  metersPerCssPixel,
  rasterCoverScale,
  exportMetersPerOutputPixel,
  scalebarBar,
  exportOutputSize,
  layoutPage,
} from '../dist/export-layout.js'
import { exportRasterScale } from '../dist/map-export.js'
import { buildLegendModel, legendDisplayRows } from '../dist/legend-model.js'

const OLD_TILE_FACTOR = 156543.03392
const legacyMetersPerOutputPixel = ({ latDeg, zoom, dpr, mapRectW, mapRectH, rasterW, rasterH }) => {
  const s = rasterCoverScale(mapRectW, mapRectH, rasterW, rasterH)
  return (OLD_TILE_FACTOR * Math.cos((latDeg * Math.PI) / 180) / 2 ** zoom / dpr) * s
}

// §3.5.3 表 A：lat, zoom, dpr, mapRect, raster, s, expected mPerOut, reference legacy mPerOut.
const FIXED_TABLE = [
  { id: 'T1', lat: 0, zoom: 0, dpr: 1, mapW: 512, mapH: 512, rW: 512, rH: 512, s: 1, expected: 78271.516964020, old: 156543.033928041 },
  { id: 'T2', lat: 0, zoom: 0, dpr: 2, mapW: 512, mapH: 512, rW: 1024, rH: 1024, s: 0.5, expected: 78271.516964020, old: 39135.758482010 },
  { id: 'T3', lat: 60, zoom: 10, dpr: 1, mapW: 1000, mapH: 500, rW: 2000, rH: 1000, s: 0.5, expected: 76.437028285, old: 38.218514143 },
  { id: 'T4', lat: 31.23, zoom: 12, dpr: 2, mapW: 1000, mapH: 1000, rW: 1000, rH: 1000, s: 1, expected: 8.170095067, old: 16.340190134 },
  { id: 'T5', lat: 0, zoom: 1, dpr: 1, mapW: 1200, mapH: 800, rW: 600, rH: 400, s: 2, expected: 19567.879241005, old: 156543.033928041 },
  { id: 'T6', lat: 45, zoom: 5, dpr: 1.5, mapW: 1000, mapH: 600, rW: 1000, rH: 1000, s: 1, expected: 1153.048342063, old: 2306.096684126 },
]

test('fixed calibration table T1-T6 matches exportMetersPerOutputPixel within 1e-6', () => {
  assert.equal(EARTH_CIRCUMFERENCE_M, 40075016.68557849)
  assert.equal(MAPLIBRE_TILE_SIZE, 512)
  for (const c of FIXED_TABLE) {
    const args = {
      latDeg: c.lat,
      zoom: c.zoom,
      dpr: c.dpr,
      mapRectW: c.mapW,
      mapRectH: c.mapH,
      rasterW: c.rW,
      rasterH: c.rH,
    }
    assert.ok(Math.abs(rasterCoverScale(c.mapW, c.mapH, c.rW, c.rH) - c.s) < 1e-12, `${c.id} s`)
    const got = exportMetersPerOutputPixel(args)
    assert.ok(Number.isFinite(got) && got > 0, `${c.id} finite positive`)
    assert.ok(Math.abs(got - c.expected) < 1e-6, `${c.id}: got ${got}, expected ${c.expected}`)
  }
})

test('legacy-vs-new ratio equals 2 * s^2 across T1-T6 and legacy reference values match', () => {
  for (const c of FIXED_TABLE) {
    const args = {
      latDeg: c.lat,
      zoom: c.zoom,
      dpr: c.dpr,
      mapRectW: c.mapW,
      mapRectH: c.mapH,
      rasterW: c.rW,
      rasterH: c.rH,
    }
    const got = exportMetersPerOutputPixel(args)
    const legacy = legacyMetersPerOutputPixel(args)
    const s = rasterCoverScale(c.mapW, c.mapH, c.rW, c.rH)
    const expectedRatio = 2 * s * s
    const ratio = legacy / got
    assert.ok(Math.abs(ratio - expectedRatio) / expectedRatio < 1e-9, `${c.id} ratio ${ratio} vs ${expectedRatio}`)
    assert.ok(Math.abs(legacy / got - c.old / c.expected) < 1e-6, `${c.id} table ratio`)
    // Reference old values are rounded to 9 decimals; allow small rounding slack.
    assert.ok(Math.abs(legacy - c.old) < 1e-4, `${c.id}: legacy ${legacy}, spec ${c.old}`)
  }
})

test('metersPerCssPixel uses the 512px MapLibre tile factor', () => {
  assert.equal(metersPerCssPixel(0, 0), EARTH_CIRCUMFERENCE_M / MAPLIBRE_TILE_SIZE)
  assert.ok(Math.abs(metersPerCssPixel(0, 0) - 78271.51696402049) < 1e-9)
  assert.ok(Math.abs(metersPerCssPixel(60, 10) - 78271.51696402049 * 0.5 / 1024) < 1e-12)
  // Web Mercator latitude scaling is cosine.
  assert.ok(Math.abs(metersPerCssPixel(60, 10) / metersPerCssPixel(0, 10) - Math.cos(Math.PI / 3)) < 1e-12)
})

test('T2 (2x dpr, 2x raster) equals T1 (1x) at the same view', () => {
  const t1 = exportMetersPerOutputPixel({ latDeg: 0, zoom: 0, dpr: 1, mapRectW: 512, mapRectH: 512, rasterW: 512, rasterH: 512 })
  const t2 = exportMetersPerOutputPixel({ latDeg: 0, zoom: 0, dpr: 2, mapRectW: 512, mapRectH: 512, rasterW: 1024, rasterH: 1024 })
  assert.ok(Math.abs(t1 - t2) < 1e-9)
  // General equivalence: doubling both dpr and raster dimensions keeps mPerOut unchanged.
  const base = exportMetersPerOutputPixel({ latDeg: 31.23, zoom: 12, dpr: 1, mapRectW: 1000, mapRectH: 600, rasterW: 800, rasterH: 600 })
  const doubled = exportMetersPerOutputPixel({ latDeg: 31.23, zoom: 12, dpr: 2, mapRectW: 1000, mapRectH: 600, rasterW: 1600, rasterH: 1200 })
  assert.ok(Math.abs(base - doubled) < 1e-9)
})

test('non-uniform mapRect uses max cover and zero/negative raster or dpr do not yield NaN/Infinity', () => {
  // cover scale takes the larger of width/height ratios.
  assert.equal(rasterCoverScale(1000, 600, 500, 1000), 2)
  assert.equal(rasterCoverScale(1000, 600, 1000, 1000), 1)
  assert.equal(rasterCoverScale(1000, 600, 2000, 200), 3)
  const m = exportMetersPerOutputPixel({ latDeg: 0, zoom: 0, dpr: 1, mapRectW: 1000, mapRectH: 600, rasterW: 500, rasterH: 1000 })
  const mCss = metersPerCssPixel(0, 0)
  assert.ok(Math.abs(m - mCss / 2) < 1e-9)

  for (const bad of [
    { rasterW: 0, rasterH: 0 },
    { rasterW: -100, rasterH: -5 },
    { rasterW: 0, rasterH: 100 },
  ]) {
    const v = exportMetersPerOutputPixel({ latDeg: 45, zoom: 5, dpr: 1.5, mapRectW: 1000, mapRectH: 600, ...bad })
    assert.ok(Number.isFinite(v) && v > 0, `bad raster ${JSON.stringify(bad)} -> ${v}`)
  }
  for (const dpr of [0, -2, Number.NaN]) {
    const v = exportMetersPerOutputPixel({ latDeg: 0, zoom: 0, dpr, mapRectW: 512, mapRectH: 512, rasterW: 512, rasterH: 512 })
    assert.ok(Math.abs(v - FIXED_TABLE[0].expected) < 1e-6, `dpr ${dpr} should fall back to 1`)
  }
  const zeroMap = exportMetersPerOutputPixel({ latDeg: 0, zoom: 0, dpr: 1, mapRectW: 0, mapRectH: 0, rasterW: 512, rasterH: 512 })
  assert.ok(Number.isFinite(zeroMap) && zeroMap > 0)

  // exportRasterScale mirrors rasterCoverScale and guards non-positive raster sizes.
  const layoutStub = { map: { x: 0, y: 0, w: 100, h: 60 } }
  assert.equal(exportRasterScale(layoutStub, { width: 50, height: 100 }), 2)
  assert.equal(exportRasterScale(layoutStub, { width: 200, height: 60 }), 1)
  assert.equal(exportRasterScale(layoutStub, { width: 0, height: 100 }), 1)
  assert.equal(exportRasterScale(layoutStub, { width: 100, height: -3 }), 1)
})

// §3.5.3 表 B：端到端版式场景表。
// window CSS is 1200x800; 'window' paper uses scale2 to get 5688x3200 output via capture result.
const SCENARIOS = [
  { id: 'A', lat: 0, zoom: 0, dpr: 1, paper: 'A4', ori: 'portrait', dpi: 150, scale: 1, out: [1240, 1754], map: [1166, 1516], raster: [1200, 1560], newM: 80543.25, oldM: 152127.72, barNew: ['5000 km', 62.1], barOld: ['5000 km', 32.9] },
  { id: 'B', lat: 60, zoom: 10, dpr: 1, paper: 'A4', ori: 'landscape', dpi: 150, scale: 1, out: [1754, 1240], map: [1680, 1002], raster: [1341, 800], newM: 30.5066, oldM: 95.76, barNew: ['5 km', 163.9], barOld: ['5 km', 52.2] },
  { id: 'C', lat: 31.23, zoom: 12, dpr: 2, paper: 'A4', ori: 'landscape', dpi: 300, scale: 1, out: [3508, 2480], map: [3360, 2007], raster: [2678, 1600], newM: 6.5118, oldM: 20.5015, barNew: ['500 m', 76.8], barOld: ['5 km', 243.9] },
  { id: 'D', lat: 39.9, zoom: 8, dpr: 2, paper: 'fhd', ori: 'landscape', dpi: 96, scale: 1, out: [1920, 1080], map: [1856, 873], raster: [3402, 1600], newM: 214.9455, oldM: 127.9814, barNew: ['20 km', 93.0], barOld: ['5 km', 39.1] },
  { id: 'E', lat: 22.54, zoom: 14, dpr: 2, paper: 'window', ori: 'landscape', dpi: 96, scale: 2, out: [5688, 3200], map: [5496, 2592], raster: [5688, 3200], newM: 2.2833, oldM: 4.2634, barNew: ['500 m', 219.0], barOld: ['500 m', 117.3] },
  { id: 'F', lat: 31.23, zoom: 11, dpr: 1, paper: 'A3', ori: 'portrait', dpi: 300, scale: 2, out: [3508, 4961], map: [3298, 4296], raster: [2400, 3126], newM: 23.78, oldM: 89.824, barNew: ['5 km', 210.3], barOld: ['20 km', 222.7] },
]

const WIN = { w: 1200, h: 800 }
const ONE_LAYER_ROWS = legendDisplayRows(buildLegendModel([
  { id: 'l1', name: 'Layer', geometryTypes: ['Polygon'], color: '#e11d48' },
]))
const LAYOUT_OPTS = { style: 'classic', title: 'Title', legend: true, scale: true, note: 'Note' }

/** Mirrors captureMapRaster's CSS fit + backing store sizing (dpr applied). */
function simulateCapture(win, scale, aspect, dpr) {
  let w = win.w * scale
  let h = win.h * scale
  if (aspect && aspect > 0) {
    if (w / h > aspect) h = w / aspect
    else w = h * aspect
  }
  const cssW = Math.max(1, Math.round(w))
  const cssH = Math.max(1, Math.round(h))
  return { width: cssW * dpr, height: cssH * dpr }
}

test('end-to-end calibration scenarios A-F: output size, mapRect, raster, mPerOut, ratio and scale-bar labels', () => {
  for (const c of SCENARIOS) {
    const preset = exportOutputSize(c.paper, c.ori, c.dpi, WIN)
    const preOut = c.paper === 'window' ? { w: WIN.w * c.scale, h: WIN.h * c.scale } : preset
    const preLayout = layoutPage(preOut.w, preOut.h, ONE_LAYER_ROWS, LAYOUT_OPTS)
    const raster = simulateCapture(WIN, c.scale, preLayout.map.w / Math.max(1, preLayout.map.h), c.dpr)
    const out = c.paper === 'window' ? { w: raster.width, h: raster.height } : preset
    assert.deepEqual([out.w, out.h], c.out, `${c.id} output size`)
    assert.deepEqual([raster.width, raster.height], c.raster, `${c.id} raster`)

    const layout = layoutPage(out.w, out.h, ONE_LAYER_ROWS, LAYOUT_OPTS)
    assert.deepEqual([layout.map.w, layout.map.h], c.map, `${c.id} mapRect`)

    const args = {
      latDeg: c.lat,
      zoom: c.zoom,
      dpr: c.dpr,
      mapRectW: layout.map.w,
      mapRectH: layout.map.h,
      rasterW: raster.width,
      rasterH: raster.height,
    }
    const got = exportMetersPerOutputPixel(args)
    const old = legacyMetersPerOutputPixel(args)
    const s = rasterCoverScale(args.mapRectW, args.mapRectH, args.rasterW, args.rasterH)
    assert.ok(Math.abs(got - c.newM) < 0.01, `${c.id} new mPerOut ${got} vs ${c.newM}`)
    assert.ok(Math.abs(old - c.oldM) < 0.01, `${c.id} old mPerOut ${old} vs ${c.oldM}`)
    const ratio = old / got
    assert.ok(Math.abs(ratio - 2 * s * s) / (2 * s * s) < 1e-9, `${c.id} old/new = 2s^2`)
    assert.equal(exportRasterScale(layout, raster), s)

    // The dialog draws the scale bar inside layout.scale.w; legacy produced visibly wrong labels on C/F/D.
    assert.ok(layout.scale, `${c.id} scale rect`)
    const barNew = scalebarBar(got, layout.scale.w)
    const barOld = scalebarBar(old, layout.scale.w)
    assert.equal(barNew.label, c.barNew[0], `${c.id} new scale label`)
    assert.ok(Math.abs(barNew.pixels - c.barNew[1]) < 0.16, `${c.id} new bar px ${barNew.pixels} vs ${c.barNew[1]}`)
    assert.equal(barOld.label, c.barOld[0], `${c.id} old scale label`)
    assert.ok(Math.abs(barOld.pixels - c.barOld[1]) < 0.16, `${c.id} old bar px ${barOld.pixels} vs ${c.barOld[1]}`)
  }
  // The headline regression: scenario C must show 500 m, not the legacy 5 km.
  const c = SCENARIOS.find((x) => x.id === 'C')
  assert.equal(c.barNew[0], '500 m')
  assert.equal(c.barOld[0], '5 km')
})
