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
import { createTranslator } from '../dist/i18n/dictionary.js'
import {
  buildLegendModel,
  legendDisplayRows,
  legendOverflowRow,
  thematicClassLabels,
  thematicClassRanges,
  isContinuousThematic,
  hasVisibleTile3D,
  legendCornerLabel,
  LEGEND_CORNERS,
} from '../dist/legend-model.js'
import { NO_DATA_COLOR } from '../dist/gis-types.js'
import { formatGraduatedRange } from '@duckmap/shared/map-style-presets'
import { colorForSublayerId } from '@duckmap/shared/tile-style'

const tZh = createTranslator('zh')
const tEn = createTranslator('en')

const one = (layers, opts) => buildLegendModel(layers, opts).groups[0]

test('plain polygon/line/point symbols follow field priority and showBorder semantics', () => {
  const poly = one([{
    id: 'poly',
    name: 'Poly',
    geometryTypes: ['MultiPolygon'],
    color: '#333333',
    fillColor: '#222222',
    visualStyle: { fillColor: '#111111', strokeColor: '#444444', showBorder: true, strokeWidth: 3 },
  }])
  const sym = poly.entries[0].symbol
  assert.equal(sym.kind, 'fill')
  assert.equal(sym.fill, '#111111')
  assert.equal(sym.stroke, '#444444')
  assert.equal(sym.strokeWidth, 3)
  assert.equal(poly.showTitle, false)
  assert.equal(poly.entries[0].label, 'Poly')

  // fillColor > color > default
  assert.equal(one([{ id: 'a', name: 'A', geometryTypes: ['Polygon'], color: '#c', fillColor: '#f' }]).entries[0].symbol.fill, '#f')
  assert.equal(one([{ id: 'b', name: 'B', geometryTypes: ['Polygon'], color: '#c' }]).entries[0].symbol.fill, '#c')
  assert.equal(one([{ id: 'c', name: 'C', geometryTypes: ['Polygon'] }]).entries[0].symbol.fill, '#f97316')

  // showBorder:false -> stroke equals fill
  const noBorder = one([{ id: 'nb', name: 'NB', geometryTypes: ['Polygon'], visualStyle: { fillColor: '#123456', strokeColor: '#ffffff', showBorder: false } }]).entries[0].symbol
  assert.equal(noBorder.kind, 'fill')
  assert.equal(noBorder.stroke, '#123456')

  // point radius / stroke width
  const pt = one([{
    id: 'pt',
    name: 'Pt',
    geometryTypes: ['Point'],
    pointRadius: 6,
    pointStrokeWidth: 2.5,
    color: '#00aaff',
  }]).entries[0].symbol
  assert.equal(pt.kind, 'circle')
  assert.equal(pt.radiusPx, 6)
  assert.equal(pt.strokeWidth, 2.5)
  assert.equal(pt.fill, '#00aaff')

  // line style (dashed/dotted, default solid)
  assert.equal(one([{ id: 'l1', name: 'L1', geometryTypes: ['LineString'], lineStyle: 'dashed', color: '#ff0000' }]).entries[0].symbol.lineStyle, 'dashed')
  assert.equal(one([{ id: 'l2', name: 'L2', geometryTypes: ['LineString'], lineStyle: 'dotted', color: '#ff0000' }]).entries[0].symbol.lineStyle, 'dotted')
  assert.equal(one([{ id: 'l3', name: 'L3', geometryTypes: ['LineString'], color: '#ff0000' }]).entries[0].symbol.lineStyle, 'solid')
})

test('sampling note appears only when materialized is false and totalCount > featureCount', () => {
  const sampled = { id: 's', name: 'Sampled', geometryTypes: ['Polygon'], materialized: false, totalCount: 100, featureCount: 40 }
  assert.equal(one([sampled]).entries[0].note, '（共 100，抽样 40）')
  assert.equal(one([sampled], { t: tZh }).entries[0].note, tZh('legend.sampled', { total: 100, count: 40 }))
  assert.equal(one([sampled], { t: tEn }).entries[0].note, tEn('legend.sampled', { total: 100, count: 40 }))

  assert.equal(one([{ ...sampled, materialized: true }]).entries[0].note, undefined)
  assert.equal(one([{ ...sampled, totalCount: 40 }]).entries[0].note, undefined)
  assert.equal(one([{ id: 'm', name: 'M', geometryTypes: ['Polygon'] }]).entries[0].note, undefined)
})

test('categorical thematic maps categories/colors and appends missing entry only when missing > 0', () => {
  const group = one([{
    id: 'cat',
    name: 'Land use',
    geometryTypes: ['Polygon'],
    thematic: {
      field: 'kind',
      method: 'category',
      categories: ['Forest', 'Water'],
      colors: ['#1b9e77', '#386cb0'],
      missing: 3,
    },
  }], { t: tZh })
  assert.equal(group.showTitle, true)
  assert.equal(group.entries.length, 3)
  assert.equal(group.entries[0].role, 'class')
  assert.equal(group.entries[0].label, 'Forest')
  assert.equal(group.entries[0].value, 'Forest')
  assert.equal(group.entries[0].symbol.fill, '#1b9e77')
  assert.equal(group.entries[1].label, 'Water')
  assert.equal(group.entries[1].value, 'Water')
  assert.equal(group.entries[1].symbol.fill, '#386cb0')
  const missing = group.entries[2]
  assert.equal(missing.role, 'missing')
  assert.equal(missing.label, '无数据（3）')
  assert.equal(missing.value, '__missing__')
  assert.equal(missing.id, 'cat:missing:2')
  assert.equal(missing.symbol.fill, NO_DATA_COLOR)
  assert.equal(NO_DATA_COLOR, '#9ca3af')
  assert.match(group.note, /字段：kind/)

  const noMissing = one([{
    id: 'cat2',
    name: 'Cat2',
    geometryTypes: ['Polygon'],
    thematic: { field: 'kind', method: 'category', categories: ['A'], colors: ['#abcdef'], missing: 0 },
  }])
  assert.equal(noMissing.entries.length, 1)
  assert.equal(noMissing.entries.some((e) => e.role === 'missing'), false)
})

test('graduated thematic shares labels and ranges with formatGraduatedRange and preserves color order', () => {
  const spec = { field: 'pop', method: 'jenks', breaks: [10, 20], min: 0, max: 30, colors: ['#aaaaaa', '#bbbbbb', '#cccccc'], sampledFrom: 500 }
  const expected = [formatGraduatedRange(0, 10), formatGraduatedRange(10, 20), formatGraduatedRange(20, 30)]
  assert.deepEqual(thematicClassLabels(spec), expected)
  assert.deepEqual(thematicClassRanges(spec), [[0, 10], [10, 20], [20, 30]])
  const group = one([{ id: 'grad', name: 'Grad', geometryTypes: ['Polygon'], thematic: spec }], { t: tZh })
  assert.deepEqual(group.entries.map((e) => e.label), expected)
  assert.deepEqual(group.entries.map((e) => e.symbol.fill), spec.colors)
  assert.deepEqual(group.entries.map((e) => e.range), [[0, 10], [10, 20], [20, 30]])
  assert.match(group.note, /字段：pop/)
  assert.ok(group.note.includes(tZh('legend.sampledFrom', { count: 500 })))

  const openRanges = thematicClassRanges({ field: 'x', method: 'equal', breaks: [10], colors: ['#1', '#2'] })
  assert.deepEqual(openRanges, [[null, 10], [10, null]])
  assert.deepEqual(thematicClassLabels({ field: 'x', method: 'equal', breaks: [10], colors: ['#1', '#2'] }), [formatGraduatedRange(null, 10), formatGraduatedRange(10, null)])
})

test('continuous thematic detection, gradient symbol, raw colors, domain fallback and missing entry', () => {
  assert.equal(isContinuousThematic({ field: 'v', method: 'continuous', colors: ['#1', '#2'] }), true)
  assert.equal(isContinuousThematic({ field: 'v', method: 'equal', breaks: [], colors: ['#1', '#2', '#3'] }), true)
  assert.equal(isContinuousThematic({ field: 'v', method: 'jenks', breaks: [1, 2], colors: ['#1', '#2', '#3'] }), false)

  const colors = ['#112233', '#445566', '#778899']
  const group = one([{
    id: 'cont',
    name: 'Continuous',
    geometryTypes: ['Polygon'],
    thematic: { field: 'v', method: 'continuous', min: 0, max: 100, colors, reversed: true, missing: 2 },
  }], { t: tZh })
  assert.equal(group.entries.length, 2)
  const grad = group.entries[0]
  assert.equal(grad.role, 'gradient')
  assert.equal(grad.symbol.kind, 'gradient')
  assert.deepEqual(grad.symbol.colors, colors)
  assert.equal(grad.label, formatGraduatedRange(0, 100))
  assert.deepEqual(grad.range, [0, 100])
  assert.equal(group.entries[1].role, 'missing')
  assert.equal(group.entries[1].label, '无数据（2）')

  // equal + empty breaks detected as continuous; domain falls back to breaks when min/max absent
  const viaBreaks = one([{
    id: 'cont2',
    name: 'Continuous 2',
    geometryTypes: ['Polygon'],
    thematic: { field: 'v', method: 'continuous', breaks: [5, 25], colors: ['#000000', '#ffffff'] },
  }]).entries[0]
  assert.equal(viaBreaks.symbol.kind, 'gradient')
  assert.deepEqual(viaBreaks.range, [5, 25])
  assert.deepEqual(viaBreaks.symbol.colors, ['#000000', '#ffffff'])

  const equalEmpty = one([{
    id: 'cont3',
    name: 'Continuous 3',
    geometryTypes: ['Polygon'],
    thematic: { field: 'v', method: 'equal', breaks: [], colors: ['#000000', '#ffffff'] },
  }]).entries[0]
  assert.equal(equalEmpty.symbol.kind, 'gradient')
  assert.deepEqual(equalEmpty.range, [null, null])
})

test('vector tile sublayers skip hidden entries, fall back to palette colors and map geometries', () => {
  const layer = {
    id: 'vt',
    name: 'Vector tiles',
    tile: {
      provider: 'mbtiles',
      tileKind: 'vector',
      minzoom: 2,
      maxzoom: 14,
      sublayers: [
        { id: 'roads', label: 'Roads', geometryType: 'LineString', color: '#ff0000' },
        { id: 'hidden', label: 'Hidden', geometryType: 'Polygon', visible: false },
        { id: 'buildings', geometryType: 'MultiPolygon' },
        { id: 'points', label: 'POI', geometryType: 'Point' },
      ],
    },
  }
  const group = one([layer], { t: tZh })
  assert.equal(group.showTitle, true)
  assert.equal(group.entries.length, 3)
  assert.deepEqual(group.entries.map((e) => e.role), ['sublayer', 'sublayer', 'sublayer'])
  assert.equal(group.entries[0].symbol.kind, 'line')
  assert.equal(group.entries[0].symbol.stroke, '#ff0000')
  assert.equal(group.entries[1].symbol.kind, 'fill')
  assert.equal(group.entries[1].symbol.fill, colorForSublayerId('buildings'))
  assert.equal(group.entries[2].symbol.kind, 'circle')
  assert.equal(group.entries[2].symbol.fill, colorForSublayerId('points'))
  assert.equal(group.entries[2].value, 'points')
  assert.ok(group.note.includes('MBTiles'))
  assert.ok(group.note.includes('z2') && group.note.includes('z14'))

  const raster = one([{
    id: 'rt',
    name: 'Raster tile',
    fillColor: '#334455',
    tile: { provider: 'pmtiles', tileKind: 'raster', minzoom: 5, maxzoom: 10 },
  }], { t: tZh })
  assert.equal(raster.showTitle, false)
  assert.equal(raster.entries.length, 1)
  assert.equal(raster.entries[0].symbol.kind, 'fill')
  assert.equal(raster.entries[0].symbol.fill, '#334455')
  assert.ok(raster.entries[0].note.includes('PMTiles'))
  assert.ok(raster.entries[0].note.includes('z5') && raster.entries[0].note.includes('z10'))
})

test('chart symbols produce one entry per field with chart type/colors/note and fall back correctly', () => {
  const chartSymbol = {
    enabled: true,
    type: 'pie',
    fields: [{ field: 'a', color: '#e11d48' }, { field: 'b', color: '#2563eb' }],
    backgroundColor: '#ffffff',
    outlineColor: '#0f172a',
    outlineWidth: 1,
  }
  const group = one([{
    id: 'ch',
    name: 'Chart layer',
    geometryTypes: ['Point'],
    materialized: false,
    totalCount: 50,
    featureCount: 20,
    chartSymbol,
  }], { t: tZh })
  assert.equal(group.showTitle, true)
  assert.equal(group.entries.length, 2)
  assert.deepEqual(group.entries.map((e) => e.label), ['a', 'b'])
  assert.deepEqual(group.entries.map((e) => e.value), ['a', 'b'])
  assert.equal(group.entries[0].symbol.kind, 'chart')
  assert.equal(group.entries[0].symbol.chart.type, 'pie')
  assert.deepEqual(group.entries[0].symbol.chart.series, [{ field: 'a', color: '#e11d48' }])
  assert.equal(group.entries[1].symbol.chart.series[0].color, '#2563eb')
  assert.ok(group.note.includes('饼图'))
  assert.ok(group.note.includes('2 个字段'))
  assert.ok(group.note.includes('抽样'))

  const bar = one([{ id: 'bar', name: 'Bar', geometryTypes: ['Point'], chartSymbol: { ...chartSymbol, type: 'bar' } }])
  assert.equal(bar.entries[0].symbol.chart.type, 'bar')
  assert.ok(bar.note.includes('柱状图'))

  // disabled or empty fields fall back to plain symbol
  const disabled = one([{ id: 'd', name: 'Disabled', geometryTypes: ['Point'], chartSymbol: { ...chartSymbol, enabled: false } }])
  assert.equal(disabled.entries.length, 1)
  assert.equal(disabled.entries[0].role, 'single')
  assert.equal(disabled.entries[0].symbol.kind, 'circle')
  const emptyFields = one([{ id: 'e', name: 'Empty', geometryTypes: ['Point'], chartSymbol: { ...chartSymbol, fields: [] } }])
  assert.equal(emptyFields.entries[0].role, 'single')

  // chart outweighs thematic; tile outweighs chart
  const chartOverThematic = one([{
    id: 'ct',
    name: 'CT',
    geometryTypes: ['Point'],
    chartSymbol,
    thematic: { field: 'v', method: 'category', categories: ['X'], colors: ['#123456'] },
  }])
  assert.equal(chartOverThematic.entries[0].role, 'chart')

  const tileOverChart = one([{
    id: 'tc',
    name: 'TC',
    geometryTypes: ['Point'],
    chartSymbol,
    tile: { provider: 'mbtiles', tileKind: 'vector', sublayers: [{ id: 's1', geometryType: 'Polygon' }] },
  }])
  assert.equal(tileOverChart.entries[0].role, 'sublayer')
})

test('filters preserve order, skip hidden/showLegend-false layers, and omit empty groups', () => {
  const layers = [
    { id: 'a', name: 'A', geometryTypes: ['Polygon'], color: '#111111' },
    { id: 'b', name: 'B', geometryTypes: ['Polygon'], color: '#222222', visible: false },
    { id: 'c', name: 'C', geometryTypes: ['Polygon'], color: '#333333', showLegend: false },
    { id: 'd', name: 'D', geometryTypes: ['Polygon'], color: '#444444' },
    { id: 'empty-tile', name: 'Empty tile', tile: { provider: 'mbtiles', tileKind: 'vector', sublayers: [{ id: 'x', visible: false }] } },
  ]
  const model = buildLegendModel(layers)
  assert.deepEqual(model.groups.map((g) => g.id), ['a', 'd'])
  assert.equal(model.entryCount, 2)

  const selected = buildLegendModel(layers, { ids: ['d', 'a'] })
  assert.deepEqual(selected.groups.map((g) => g.id), ['a', 'd'])

  const included = buildLegendModel(layers, { includeHidden: true })
  assert.deepEqual(included.groups.map((g) => g.id), ['a', 'b', 'd'])
  assert.equal(included.groups.some((g) => g.id === 'empty-tile'), false)
})

test('legendDisplayRows flattens groups, attaches notes, and overflow text follows locale', () => {
  const model = buildLegendModel([
    { id: 'single', name: 'Single', geometryTypes: ['Polygon'], color: '#123456', materialized: false, totalCount: 10, featureCount: 4 },
    {
      id: 'cat',
      name: 'Categories',
      geometryTypes: ['Polygon'],
      thematic: { field: 'k', method: 'category', categories: ['X', 'Y'], colors: ['#aa0000', '#00aa00'] },
    },
  ], { t: tZh })
  const rows = legendDisplayRows(model)
  assert.equal(rows[0].kind, 'entry')
  assert.equal(rows[0].text, 'Single')
  assert.equal(rows[0].note, tZh('legend.sampled', { total: 10, count: 4 }))
  assert.equal(rows[1].kind, 'header')
  assert.equal(rows[1].text, 'Categories')
  assert.equal(rows[1].note, '字段：k')
  assert.equal(rows[2].kind, 'entry')
  assert.equal(rows[2].note, undefined)

  assert.equal(legendOverflowRow(4).text, '另有 4 项未显示')
  assert.equal(legendOverflowRow(4, tZh).text, tZh('legend.overflow', { count: 4 }))
  assert.equal(legendOverflowRow(4, tEn).text, '4 more not shown')
})

test('hasVisibleTile3D and legendCornerLabel helpers', () => {
  assert.equal(hasVisibleTile3D([{ mode: 'tile3d' }, { mode: 'vector', visible: true }]), true)
  assert.equal(hasVisibleTile3D([{ mode: 'tile3d', visible: true }]), true)
  assert.equal(hasVisibleTile3D([{ mode: 'tile3d', visible: false }]), false)
  assert.equal(hasVisibleTile3D([{ mode: 'vector' }]), false)

  assert.equal(legendCornerLabel('top-right', tZh), '右上角')
  assert.equal(legendCornerLabel('bottom-right', tZh), '右下角')
  assert.equal(legendCornerLabel('bottom-left', tZh), '左下角')
  assert.equal(legendCornerLabel('top-left', tZh), '左上角')
  assert.equal(legendCornerLabel('top-right', tEn), 'Top right')
  assert.equal(legendCornerLabel('top-right'), '右上角')
  assert.deepEqual([...LEGEND_CORNERS], ['top-right', 'bottom-right', 'bottom-left', 'top-left'])
})
