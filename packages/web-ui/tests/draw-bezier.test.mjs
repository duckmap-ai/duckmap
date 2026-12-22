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
import { toBezierSplineFeature } from '../dist/draw-bezier.js'

const countDecimals = (n) => {
  let scale = 1
  let digits = 0
  while (Math.round(n * scale) / scale !== n) {
    scale *= 10
    digits += 1
    if (!Number.isFinite(scale)) return Infinity
  }
  return digits
}

test('toBezierSplineFeature preserves TerraDraw mode/id and rounds coordinates to 9 decimals', () => {
  const control = {
    id: 'feature-1',
    type: 'Feature',
    properties: { mode: 'linestring', custom: 'keep' },
    geometry: {
      type: 'LineString',
      coordinates: [
        [121.47, 31.23],
        [121.49, 31.25],
        [121.52, 31.24],
        [121.55, 31.27],
      ],
    },
  }
  const curved = toBezierSplineFeature(control)
  assert.ok(curved)
  assert.equal(curved.id, 'feature-1')
  assert.equal(curved.type, 'Feature')
  assert.equal(curved.geometry.type, 'LineString')
  assert.equal(curved.properties.mode, 'linestring')
  assert.equal(curved.properties.custom, 'keep')
  assert.ok(curved.geometry.coordinates.length > control.geometry.coordinates.length)
  assert.deepEqual(curved.geometry.coordinates[0], [121.47, 31.23])
  assert.deepEqual(curved.geometry.coordinates.at(-1), [121.55, 31.27])
  for (const [lng, lat] of curved.geometry.coordinates) {
    assert.ok(countDecimals(lng) <= 9, `lng has excessive precision: ${lng}`)
    assert.ok(countDecimals(lat) <= 9, `lat has excessive precision: ${lat}`)
  }
})

test('toBezierSplineFeature defaults mode when missing and ignores non-LineString input', () => {
  const curved = toBezierSplineFeature({
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'LineString',
      coordinates: [[0, 0], [1, 1], [2, 0]],
    },
  })
  assert.ok(curved)
  assert.equal(curved.properties.mode, 'linestring')
  assert.equal(toBezierSplineFeature({
    type: 'Feature',
    properties: { mode: 'point' },
    geometry: { type: 'Point', coordinates: [0, 0] },
  }), null)
})
