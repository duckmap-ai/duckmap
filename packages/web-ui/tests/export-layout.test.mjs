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
import { buildLegendModel, legendDisplayRows } from '../dist/legend-model.js'
import {
  layoutPage,
  rampRepsFromLegendGroups,
  scalebarBar,
  formatMeters,
  exportFilename,
  exportOutputSize,
  estimateTextWidth,
} from '../dist/export-layout.js'

function layersFromNames(names, color = '#e11d48') {
  return names.map((name, i) => ({
    id: `l${i}`,
    name,
    geometryTypes: ['Polygon'],
    color,
  }))
}

function rowsFromLayers(layers) {
  return legendDisplayRows(buildLegendModel(layers, { t: (k) => k }))
}

function rowsForCount(n, prefix = 'Layer ') {
  return rowsFromLayers(layersFromNames(Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`)))
}

function longRows(n) {
  return rowsFromLayers(layersFromNames(
    Array.from({ length: n }, (_, i) => `2026 Regional Land Use Planning District ${i + 1}`),
  ))
}

function intersects(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

function classicZoneRight(box, boundRows, fs, opts) {
  const gap = Math.round(fs * 0.8)
  const pad = Math.round(fs * 0.7)
  const noteW = opts.note ? Math.round(estimateTextWidth(opts.note, Math.round(fs * 0.9))) : 0
  const scaleReserve = opts.scale ? Math.round(fs * 7) : 0
  const metaBudgetRaw = (noteW > 0 ? noteW + gap : 0) + (scaleReserve > 0 ? scaleReserve + gap : 0)
  const metaBudget = Math.min(Math.round(box.w * 0.45), metaBudgetRaw)
  const zoneW = Math.max(Math.round(fs * 8), box.w - pad * 2 - metaBudget)
  return { pad, gap, zoneRight: box.x + pad + zoneW }
}

test('classic layout wraps entries across lines, stays inside the zone, and clears note/scale/map', () => {
  const rows = rowsForCount(20, 'Layer ')
  const w = 1240
  const h = 1754
  const opts = {
    style: 'classic',
    title: 'Bay Area',
    subtitle: '2026',
    legend: true,
    north: true,
    scale: true,
    note: 'Data: DuckDB spatial',
  }
  const layout = layoutPage(w, h, rows, opts)
  assert.ok(layout.legend, 'classic should emit a legend')
  const { box, layouts, rows: shown, hiddenCount, compact, numbered } = layout.legend
  assert.equal(hiddenCount, 0)
  assert.equal(compact, false)
  assert.equal(numbered, false)
  assert.equal(shown.length, rows.length)
  assert.equal(layouts.length, rows.length)

  const ys = layouts.map((l) => l.y)
  assert.ok(new Set(ys).size >= 2, '20 entries must wrap at least once')
  assert.ok(layouts.some((l) => l.kind === 'entry'))
  assert.ok(layouts.every((l) => l.rowIndex >= 0))

  const { pad, gap, zoneRight } = classicZoneRight(box, rows, layout.fontPx, opts)
  for (const l of layouts) {
    assert.ok(l.x >= box.x + pad)
    assert.ok(l.x + l.w <= zoneRight + 1e-6, `row right ${l.x + l.w} exceeds zoneRight ${zoneRight}`)
    assert.ok(l.y >= box.y && l.y + l.h <= box.y + box.h + 1e-6)
    assert.equal(intersects(l, layout.note), false)
    assert.equal(intersects(l, layout.scale), false)
  }
  assert.ok(layout.note && layout.scale)
  assert.equal(intersects(layout.scale, layout.note), false)
  assert.ok(layout.map.h > 0)
  assert.ok(layout.map.y + layout.map.h + gap <= layout.infoBox.y)
  assert.equal(layout.infoBox.y, box.y)
  assert.ok(layout.map.h >= Math.round(h * 0.35))
})

test('classic layout never silently truncates: keeps rows, adds overflow and respects the 42% cap', () => {
  const rows = longRows(80)
  const w = 1240
  const h = 1754
  const opts = {
    style: 'classic',
    title: 'Bay Area',
    legend: true,
    north: true,
    scale: true,
    note: 'Data: DuckDB spatial',
  }
  const layout = layoutPage(w, h, rows, opts)
  const { box, layouts, rows: shown, hiddenCount, compact } = layout.legend
  assert.equal(rows.length, 80)
  assert.ok(hiddenCount > 0)
  assert.equal(shown.at(-1).kind, 'overflow')
  assert.equal(layouts.at(-1).kind, 'overflow')
  assert.equal(layouts.at(-1).rowIndex, -1)
  assert.equal(shown.filter((r) => r.kind !== 'overflow').length + hiddenCount, rows.length)
  assert.equal(compact, true)
  assert.equal(layout.infoBox, box)
  assert.ok(box.h <= Math.round(h * 0.42))
  assert.ok(box.h > 0)
  assert.ok(layout.map.h > 0)
  for (const l of layouts) {
    assert.ok(l.x >= box.x && l.x + l.w <= box.x + box.w + 1e-6)
    assert.ok(l.y >= box.y && l.y + l.h <= box.y + box.h + 1e-6)
    assert.equal(intersects(l, layout.note), false)
    assert.equal(intersects(l, layout.scale), false)
  }
  assert.equal(shown[shown.length - 1].hiddenCount, hiddenCount)
  assert.equal(shown.at(-1).text, `另有 ${hiddenCount} 项未显示`)
})

test('editorial layout compacts then adds an overflow row without crossing scale/note', () => {
  const rows = longRows(60)
  const w = 900
  const h = 700
  const layout = layoutPage(w, h, rows, { style: 'editorial', title: 'Title', legend: true, scale: true, note: 'Note' })
  const { box, layouts, rows: shown, hiddenCount, compact, numbered } = layout.legend
  assert.equal(rows.length, 60)
  assert.equal(shown.at(-1).kind, 'overflow')
  assert.equal(layouts.at(-1).kind, 'overflow')
  assert.equal(layouts.at(-1).rowIndex, -1)
  assert.equal(shown.filter((r) => r.kind !== 'overflow').length + hiddenCount, rows.length)
  assert.ok(hiddenCount > 0)
  assert.equal(compact, true)
  assert.equal(numbered, false)
  assert.ok(box.y + box.h <= layout.scale.y - Math.round(layout.fontPx * 0.8) + 1e-6)
  assert.ok(box.y + box.h <= layout.note.y)
  assert.ok(layout.map.h > 0 && layout.map.w > 0)
  for (const l of layouts) {
    assert.ok(l.x >= box.x && l.x + l.w <= box.x + box.w + 1e-6)
    assert.ok(l.y >= box.y && l.y + l.h <= box.y + box.h + 1e-6)
  }

  const fits = layoutPage(w, h, rowsForCount(10), { style: 'editorial', title: 'Title', legend: true, scale: true, note: 'Note' })
  assert.equal(fits.legend.hiddenCount, 0)
  assert.equal(fits.legend.compact, false)
  assert.equal(fits.legend.rows.length, 10)
  assert.equal(fits.legend.rows.at(-1).kind, 'entry')
})

test('modular layouts use one ramp step per group, middle color for gradient, and numbered panels', () => {
  const layers = [
    { id: 'a', name: 'Plain A', geometryTypes: ['Polygon'], color: '#aa0000' },
    {
      id: 'g',
      name: 'Gradient G',
      geometryTypes: ['Polygon'],
      thematic: { field: 'v', method: 'continuous', min: 0, max: 10, colors: ['#111111', '#222222', '#333333'] },
    },
    { id: 'b', name: 'Plain B', geometryTypes: ['LineString'], color: '#0000aa' },
  ]
  const model = buildLegendModel(layers)
  const rows = legendDisplayRows(model)
  const reps = rampRepsFromLegendGroups(model.groups)
  assert.equal(reps.length, 3)
  assert.equal(reps[1].fill, '#222222')

  for (const style of ['mapRight', 'mapLeft']) {
    const layout = layoutPage(900, 700, rows, { style, title: 'Title', legend: true, scale: true, note: 'Note' })
    assert.ok(layout.legend && layout.ramp)
    assert.equal(layout.legend.numbered, true)
    assert.equal(layout.ramp.steps.length, 3)
    assert.equal(layout.ramp.steps[1].fill, '#222222')
    assert.equal(layout.ramp.steps[1].stroke, '#222222')
    assert.equal(layout.ramp.steps[1].text, 'Gradient G')
    assert.ok(layout.ramp.steps.every((s) => s.x >= 0 && s.x + s.w <= 900 + 1e-6))
    assert.ok(layout.ramp.box.y >= 0 && layout.ramp.box.y + layout.ramp.box.h <= 700)
    assert.ok(layout.legend.box.y + layout.legend.box.h <= layout.ramp.box.y)
    for (const l of layout.legend.layouts) {
      assert.ok(l.x >= layout.legend.box.x && l.x + l.w <= layout.legend.box.x + layout.legend.box.w + 1e-6)
      assert.ok(l.y >= layout.legend.box.y && l.y + l.h <= layout.legend.box.y + layout.legend.box.h + 1e-6)
    }
    assert.ok(layout.map.w > 0 && layout.map.h > 0)
  }
})

test('modular overflow conserves rows and keeps the panel above the ramp (mapRight & mapLeft)', () => {
  const rows = longRows(60)
  for (const style of ['mapRight', 'mapLeft']) {
    const layout = layoutPage(900, 700, rows, { style, title: 'Title', legend: true, scale: true, note: 'Note' })
    const { box, layouts, rows: shown, hiddenCount, compact, numbered } = layout.legend
    assert.equal(rows.length, 60)
    assert.ok(hiddenCount > 0, `${style} must overflow with 60 long rows`)
    assert.equal(shown.at(-1).kind, 'overflow')
    assert.equal(layouts.at(-1).rowIndex, -1)
    assert.equal(shown.filter((r) => r.kind !== 'overflow').length + hiddenCount, rows.length)
    assert.equal(compact, true)
    assert.equal(numbered, true)
    const gap = Math.round(layout.fontPx * 0.8)
    assert.ok(box.y + box.h + gap <= layout.ramp.box.y + 1e-6)
    assert.ok(box.x >= 0 && box.x + box.w <= 900 + 1e-6)
    assert.ok(box.y >= 0)
    for (const l of layouts) {
      assert.ok(l.x >= box.x && l.x + l.w <= box.x + box.w + 1e-6)
      assert.ok(l.y >= box.y && l.y + l.h <= box.y + box.h + 1e-6)
    }
    assert.ok(layout.ramp.box.x >= 0 && layout.ramp.box.x + layout.ramp.box.w <= 900 + 1e-6)
    assert.ok(layout.map.w > 0 && layout.map.h > 0)
  }
})

test('empty rows or legend:false emit no legend/ramp while classic can still reserve infoBox for scale/note', () => {
  const rows = rowsForCount(3)
  const classicEmpty = layoutPage(1240, 1754, [], { style: 'classic', legend: true, scale: true, note: 'Data' })
  assert.equal(classicEmpty.legend, undefined)
  assert.equal(classicEmpty.ramp, undefined)
  assert.ok(classicEmpty.infoBox)
  assert.ok(classicEmpty.scale && classicEmpty.note)
  assert.ok(classicEmpty.map.w > 0 && classicEmpty.map.h > 0)

  const classicOff = layoutPage(1240, 1754, rows, { style: 'classic', legend: false, scale: true, note: 'Data' })
  assert.equal(classicOff.legend, undefined)
  assert.equal(classicOff.ramp, undefined)
  assert.ok(classicOff.infoBox)
  assert.ok(classicOff.map.w > 0 && classicOff.map.h > 0)

  for (const style of ['editorial', 'mapRight', 'mapLeft']) {
    const off = layoutPage(900, 700, rows, { style, legend: false, scale: true, note: 'Note' })
    assert.equal(off.legend, undefined, `${style} legend:false`)
    assert.equal(off.ramp, undefined, `${style} legend:false ramp`)
    assert.ok(off.map.w > 0 && off.map.h > 0)
  }
})

test('scale bar, meter labels, filename and output size helpers', () => {
  const bar = scalebarBar(10, 200)
  assert.equal(bar.meters, 500)
  assert.equal(bar.pixels, 50)
  assert.equal(bar.label, '500 m')
  assert.ok(bar.pixels <= 200 && bar.pixels > 0)
  const tiny = scalebarBar(0.001, 100)
  assert.ok(tiny.meters > 0 && tiny.pixels > 0 && tiny.pixels <= 100 + 1e-9)
  assert.equal(scalebarBar(0.0001, 100).pixels <= 100, true)

  assert.equal(formatMeters(0), '0 m')
  assert.equal(formatMeters(999), '999 m')
  assert.equal(formatMeters(1000), '1 km')
  assert.equal(formatMeters(1500), '1.5 km')
  assert.equal(formatMeters(2000), '2 km')

  const date = new Date('2026-12-23T00:00:00Z')
  assert.equal(exportFilename('  a/b:c?  ', date), 'a_b_c_-2026-12-23.png')
  assert.equal(exportFilename('', date), 'webgis-map-2026-12-23.png')
  assert.equal(exportFilename(undefined, date), 'webgis-map-2026-12-23.png')
  assert.equal(exportFilename('x'.repeat(100), date).length, 60 + '-2026-12-23.png'.length)

  assert.deepEqual(exportOutputSize('A4', 'portrait', 150, { w: 800, h: 600 }), { w: 1240, h: 1754 })
  assert.deepEqual(exportOutputSize('A4', 'landscape', 150, { w: 800, h: 600 }), { w: 1754, h: 1240 })
  assert.deepEqual(exportOutputSize('fhd', 'portrait', 96, { w: 800, h: 600 }), { w: 1920, h: 1080 })
  assert.deepEqual(exportOutputSize('window', 'portrait', 96, { w: 800, h: 600 }), { w: 800, h: 600 })
  const a0 = exportOutputSize('A0', 'portrait', 300, { w: 800, h: 600 })
  assert.ok(Math.max(a0.w, a0.h) <= 8192)
})
