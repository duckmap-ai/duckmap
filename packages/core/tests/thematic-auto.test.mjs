import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildThematic, inferThematicPreset, rampColors } from '../dist/thematic.js'

const makeFc = (rows) => ({
  type: 'FeatureCollection',
  features: rows.map((properties, i) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [103.8 + i * 0.01, 1.3] },
    properties,
  })),
})

test('inferThematicPreset selects category/set2 for text and gnbu/bluered for numeric fields', () => {
  const textFc = makeFc([
    { district: '东城区' }, { district: '西城区' }, { district: '朝阳区' }, { district: null },
  ])
  assert.deepEqual(inferThematicPreset(textFc, 'district'), {
    method: 'category',
    ramp: 'set2',
    preset: 'categorical',
  })

  const revFc = makeFc([
    { revenue: 10 }, { revenue: 40 }, { revenue: 90 }, { revenue: 150 },
  ])
  assert.deepEqual(inferThematicPreset(revFc, 'revenue'), {
    method: 'jenks',
    ramp: 'gnbu',
    preset: 'sequential',
  })

  const signedFc = makeFc([
    { delta: -12 }, { delta: 0 }, { delta: 8 }, { delta: 24 },
  ])
  assert.deepEqual(inferThematicPreset(signedFc, 'delta'), {
    method: 'jenks',
    ramp: 'bluered',
    preset: 'diverging',
  })

  // Keyword diverging even when values are all positive
  const yoyFc = makeFc([
    { yoy_growth: 2 }, { yoy_growth: 5 }, { yoy_growth: 12 }, { yoy_growth: 20 },
  ])
  assert.deepEqual(inferThematicPreset(yoyFc, 'yoy_growth'), {
    method: 'jenks',
    ramp: 'bluered',
    preset: 'diverging',
  })

  // Small integer ratings/floors must NOT be falsely classified as categorical
  const ratingFc = makeFc([
    { rating: 1 }, { rating: 2 }, { rating: 3 }, { rating: 4 }, { rating: 5 },
  ])
  assert.equal(inferThematicPreset(ratingFc, 'rating').method, 'jenks')
})

test('continuous ramps gnbu and bluered produce distinct smooth colors past 5 classes', () => {
  const gnbu8 = rampColors('gnbu', 8)
  const bluered8 = rampColors('bluered', 8)
  assert.equal(new Set(gnbu8).size, 8)
  assert.equal(new Set(bluered8).size, 8)
})

test('buildThematic respects inferred preset and fails cleanly on all-null field', () => {
  const emptyFc = makeFc([{ x: null }, { x: '' }, { x: undefined }])
  const preset = inferThematicPreset(emptyFc, 'x')
  const res = buildThematic(emptyFc, { field: 'x', method: preset.method, ramp: preset.ramp })
  assert.equal(res.ok, false)
})
