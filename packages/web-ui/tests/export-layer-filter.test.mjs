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
  isMapLibreLayerOf,
  mapLibreLayerIdsToHide,
  withTemporaryLayerFilter,
} from '../dist/export-layer-filter.js'
import { ALL_RENDER_SUFFIXES } from '../dist/map-render-spec.js'

test('isMapLibreLayerOf matches exact render suffixes, tile layers and dataset layers', () => {
  for (const suffix of ALL_RENDER_SUFFIXES) {
    assert.equal(isMapLibreLayerOf(`gis-L-${suffix}`, 'L'), true, `suffix ${suffix}`)
    assert.equal(isMapLibreLayerOf(`gis-L-${suffix}`, 'other'), false, `suffix ${suffix} wrong layer`)
  }
  assert.equal(isMapLibreLayerOf('gis-L-raster', 'L'), true)
  assert.equal(isMapLibreLayerOf('gis-L-tile-raster', 'L'), true)
  assert.equal(isMapLibreLayerOf('gis-L-vt-roads-fill', 'L'), true)
  assert.equal(isMapLibreLayerOf('gis-L-vt-x', 'L'), true)

  // dataset special case
  assert.equal(isMapLibreLayerOf('data-points', 'dataset'), true)
  assert.equal(isMapLibreLayerOf('gis-dataset-fill', 'dataset'), true)
  assert.equal(isMapLibreLayerOf('gis-dataset-raster', 'dataset'), true)
  assert.equal(isMapLibreLayerOf('data-points', 'other'), false)
  assert.equal(isMapLibreLayerOf('gis-other-fill', 'dataset'), false)
})

test('isMapLibreLayerOf avoids id prefix-collision false positives', () => {
  assert.equal(isMapLibreLayerOf('gis-a-b-fill', 'a'), false)
  assert.equal(isMapLibreLayerOf('gis-a-b-fill', 'a-b'), true)
  assert.equal(isMapLibreLayerOf('gis-a-extra', 'a'), false)
  assert.equal(isMapLibreLayerOf('gis-a', 'a'), false)
  assert.equal(isMapLibreLayerOf('gis-a-fill-extra', 'a'), false)
  assert.equal(isMapLibreLayerOf('gis-a-tile', 'a'), false)
  assert.equal(isMapLibreLayerOf('gis-a-vt-x', 'a-v'), false)
  assert.equal(isMapLibreLayerOf('GIS-a-fill', 'a'), false)
  assert.equal(isMapLibreLayerOf('osm-bg', 'osm'), false)
  assert.equal(isMapLibreLayerOf('gis-sel-polygon', 'sel'), false)
  assert.equal(isMapLibreLayerOf('gis-a-line', 'a-b'), false)
})

test('mapLibreLayerIdsToHide preserves style order and handles empty hidden list', () => {
  const styleIds = [
    'osm-bg',
    'gis-a-fill',
    'gis-a-b-fill',
    'gis-a-line',
    'data-points',
    'gis-dataset-fill',
    'gis-b-fill',
    'gis-a-vt-roads',
    'gis-a-raster',
    'gis-a-heat',
  ]
  assert.deepEqual(mapLibreLayerIdsToHide(styleIds, ['a', 'dataset']), [
    'gis-a-fill',
    'gis-a-line',
    'data-points',
    'gis-dataset-fill',
    'gis-a-vt-roads',
    'gis-a-raster',
    'gis-a-heat',
  ])
  assert.deepEqual(mapLibreLayerIdsToHide(styleIds, ['a-b']), ['gis-a-b-fill'])
  assert.deepEqual(mapLibreLayerIdsToHide(styleIds, []), [])
  assert.deepEqual(mapLibreLayerIdsToHide([], ['a']), [])
  assert.deepEqual(mapLibreLayerIdsToHide(styleIds, ['missing']), [])
  // Duplicate hidden ids do not duplicate matches; order still follows the style layers.
  assert.deepEqual(mapLibreLayerIdsToHide(styleIds, ['b', 'a']), [
    'gis-a-fill',
    'gis-a-line',
    'gis-b-fill',
    'gis-a-vt-roads',
    'gis-a-raster',
    'gis-a-heat',
  ])
})

function makeFakeMap(styleIds, initialVisibility = {}) {
  const visibility = new Map()
  for (const [id, v] of Object.entries(initialVisibility)) visibility.set(id, v)
  const events = []
  const repaintCount = { n: 0 }
  const hiddenAtWait = []
  const overlayCalls = []
  const map = {
    getStyle() {
      return { layers: styleIds.map((id) => ({ id })) }
    },
    getLayoutProperty(id, prop) {
      assert.equal(prop, 'visibility')
      return visibility.has(id) ? visibility.get(id) : undefined
    },
    setLayoutProperty(id, prop, value) {
      assert.equal(prop, 'visibility')
      events.push(['set', id, value])
      visibility.set(id, value)
    },
    triggerRepaint() {
      repaintCount.n += 1
      events.push(['repaint'])
    },
  }
  return { map, visibility, events, repaintCount, hiddenAtWait, overlayCalls }
}

test('withTemporaryLayerFilter hides selected MapLibre layers and overlays, awaits ready, returns fn value, and restores in finally', async () => {
  const styleIds = ['osm-bg', 'gis-a-fill', 'gis-a-line', 'gis-a-heat', 'gis-b-fill', 'data-points']
  const initialVisibility = {
    'gis-a-line': 'visible',
    'gis-a-heat': 'none',
    'gis-b-fill': 'visible',
  }
  const fake = makeFakeMap(styleIds, initialVisibility)
  const hiddenSnapshot = []
  const overlaySnapshots = []
  let fnCalls = 0

  const result = await withTemporaryLayerFilter(
    {
      map: fake.map,
      hiddenLayerIds: ['a'],
      setOverlayHidden: (ids) => {
        fake.overlayCalls.push(ids === null ? null : [...ids])
        overlaySnapshots.push({
          fill: fake.visibility.get('gis-a-fill'),
          line: fake.visibility.get('gis-a-line'),
          heat: fake.visibility.get('gis-a-heat'),
          b: fake.visibility.get('gis-b-fill'),
          bg: fake.visibility.get('osm-bg'),
        })
      },
      waitReady: async () => {
        hiddenSnapshot.push({
          fill: fake.visibility.get('gis-a-fill'),
          line: fake.visibility.get('gis-a-line'),
          heat: fake.visibility.get('gis-a-heat'),
          b: fake.visibility.get('gis-b-fill'),
          bg: fake.visibility.get('osm-bg'),
          eventsLen: fake.events.length,
        })
      },
    },
    async () => {
      fnCalls += 1
      assert.equal(fake.visibility.get('gis-a-fill'), 'none')
      assert.equal(fake.visibility.get('gis-a-line'), 'none')
      assert.equal(fake.visibility.get('gis-a-heat'), 'none')
      assert.equal(fake.visibility.get('gis-b-fill'), 'visible')
      return 'RESULT'
    },
  )

  assert.equal(result, 'RESULT')
  assert.equal(fnCalls, 1)
  // Hidden before waitReady, and overlays are told to hide before waiting as well.
  assert.deepEqual(hiddenSnapshot, [{ fill: 'none', line: 'none', heat: 'none', b: 'visible', bg: undefined, eventsLen: 4 }])
  assert.deepEqual(overlaySnapshots[0], { fill: 'none', line: 'none', heat: 'none', b: 'visible', bg: undefined })
  assert.deepEqual(fake.overlayCalls, [['a'], null])
  // Restored: undefined becomes 'visible', original values kept, unrelated layers untouched.
  assert.equal(fake.visibility.get('gis-a-fill'), 'visible')
  assert.equal(fake.visibility.get('gis-a-line'), 'visible')
  assert.equal(fake.visibility.get('gis-a-heat'), 'none')
  assert.equal(fake.visibility.get('gis-b-fill'), 'visible')
  assert.equal(fake.visibility.has('osm-bg'), false)
  assert.equal(fake.repaintCount.n, 2)
  // No data-points layer mutates when only layer 'a' is hidden.
  assert.equal(fake.events.some(([kind, id]) => kind === 'set' && id === 'data-points'), false)
})

test('withTemporaryLayerFilter restores everything when fn throws', async () => {
  const fake = makeFakeMap(['gis-a-fill', 'gis-a-line', 'gis-b-fill'], { 'gis-a-line': 'visible', 'gis-b-fill': 'visible' })
  await assert.rejects(
    withTemporaryLayerFilter(
      {
        map: fake.map,
        hiddenLayerIds: ['a'],
        setOverlayHidden: (ids) => fake.overlayCalls.push(ids),
        waitReady: async () => {},
      },
      async () => {
        assert.equal(fake.visibility.get('gis-a-fill'), 'none')
        throw new Error('boom')
      },
    ),
    /boom/,
  )
  assert.equal(fake.visibility.get('gis-a-fill'), 'visible')
  assert.equal(fake.visibility.get('gis-a-line'), 'visible')
  assert.equal(fake.visibility.get('gis-b-fill'), 'visible')
  assert.deepEqual(fake.overlayCalls, [['a'], null])
  assert.equal(fake.repaintCount.n, 2)
})

test('withTemporaryLayerFilter restores everything when waitReady rejects', async () => {
  const fake = makeFakeMap(['gis-a-fill', 'gis-b-fill'], { 'gis-a-fill': 'visible' })
  let fnRan = false
  await assert.rejects(
    withTemporaryLayerFilter(
      {
        map: fake.map,
        hiddenLayerIds: ['a'],
        setOverlayHidden: (ids) => fake.overlayCalls.push(ids),
        waitReady: async () => {
          assert.equal(fake.visibility.get('gis-a-fill'), 'none')
          throw new Error('idle-timeout')
        },
      },
      async () => {
        fnRan = true
        return 1
      },
    ),
    /idle-timeout/,
  )
  assert.equal(fnRan, false)
  assert.equal(fake.visibility.get('gis-a-fill'), 'visible')
  assert.equal(fake.visibility.get('gis-b-fill'), undefined)
  assert.deepEqual(fake.overlayCalls, [['a'], null])
  assert.equal(fake.repaintCount.n, 2)
})

test('withTemporaryLayerFilter with no hidden layers leaves styles untouched and passes null overlays', async () => {
  const fake = makeFakeMap(['gis-a-fill'], { 'gis-a-fill': 'visible' })
  const res = await withTemporaryLayerFilter(
    {
      map: fake.map,
      hiddenLayerIds: [],
      setOverlayHidden: (ids) => fake.overlayCalls.push(ids),
      waitReady: async () => {},
    },
    async () => 'ok',
  )
  assert.equal(res, 'ok')
  assert.equal(fake.events.some(([kind]) => kind === 'set'), false)
  assert.equal(fake.visibility.get('gis-a-fill'), 'visible')
  assert.deepEqual(fake.overlayCalls, [null, null])
  assert.equal(fake.repaintCount.n, 2)
})

test('withTemporaryLayerFilter tolerates getStyle throwing and still runs fn/restores overlays', async () => {
  let repaints = 0
  const overlayCalls = []
  const map = {
    getStyle() {
      throw new Error('style unavailable')
    },
    triggerRepaint() {
      repaints += 1
    },
  }
  const value = await withTemporaryLayerFilter(
    {
      map,
      hiddenLayerIds: ['a'],
      setOverlayHidden: (ids) => overlayCalls.push(ids),
      waitReady: async () => {},
    },
    async () => 42,
  )
  assert.equal(value, 42)
  assert.deepEqual(overlayCalls, [['a'], null])
  assert.equal(repaints, 2)
})
