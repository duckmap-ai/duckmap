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
  BRIGHT_SEL_SRC,
  SEL_SRC,
  bringMapSelectionToTop,
  clearMapBrightSelection,
  clearMapSelection,
  ensureBrightSelLayers,
  ensureSelLayers,
  isSelectionLayerId,
  setMapBrightSelection,
  setMapSelection,
  setMapSelectionCollection,
} from '../dist/map-highlight.js'
import { makeSelectionLayers } from '../dist/deck-selection.js'

const SRC = resolve(import.meta.dirname, '../src')
const BRIGHT_LINE = '#38bdf8'

function makeFakeMap() {
  const sources = new Map()
  const layers = new Map()
  const order = []
  return {
    sources,
    layers,
    order,
    addSource(id, spec) {
      const source = { ...spec, data: spec.data, setData(next) { this.data = next } }
      sources.set(id, source)
    },
    getSource(id) { return sources.get(id) },
    addLayer(layer) {
      layers.set(layer.id, { ...layer, paint: { ...(layer.paint ?? {}) } })
      order.push(layer.id)
    },
    getLayer(id) { return layers.get(id) },
    setPaintProperty(id, key, value) {
      const layer = layers.get(id)
      if (layer) layer.paint[key] = value
    },
    setFilter(id, filter) {
      const layer = layers.get(id)
      if (layer) layer.filter = filter
    },
    moveLayer(id) {
      const index = order.indexOf(id)
      if (index < 0) return
      order.splice(index, 1)
      order.push(id)
    },
  }
}

const polygon = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }
const point = { type: 'Point', coordinates: [0, 0] }
const line = { type: 'LineString', coordinates: [[0, 0], [1, 1]] }

test('map-highlight: bright-blue focus style is a separate source with bright outline layers', () => {
  const map = makeFakeMap()
  setMapBrightSelection(map, polygon)

  const brightSource = map.getSource(BRIGHT_SEL_SRC)
  assert.ok(brightSource, 'bright source should be created')
  assert.equal(brightSource.data.features.length, 1)
  assert.equal(map.getSource(SEL_SRC), undefined, 'persistent selection source stays untouched')

  for (const suffix of ['fill', 'halo', 'line', 'dot']) {
    assert.ok(map.getLayer(`${BRIGHT_SEL_SRC}-${suffix}`), `missing bright layer ${suffix}`)
    assert.equal(isSelectionLayerId(`${BRIGHT_SEL_SRC}-${suffix}`), true)
  }
  assert.equal(map.getLayer(`${BRIGHT_SEL_SRC}-line`).paint['line-color'], BRIGHT_LINE)
  assert.equal(map.getLayer(`${BRIGHT_SEL_SRC}-halo`).paint['line-color'], BRIGHT_LINE)
  assert.equal(map.getLayer(`${BRIGHT_SEL_SRC}-dot`).paint['circle-color'], BRIGHT_LINE)
  assert.equal(map.getLayer(`${BRIGHT_SEL_SRC}-fill`).paint['fill-color'], BRIGHT_LINE)
  assert.equal(isSelectionLayerId(SEL_SRC), true)
  assert.equal(isSelectionLayerId('gis-roads-circle'), false)
})

test('map-highlight: bright focus coexists with and renders above persistent selection', () => {
  const map = makeFakeMap()
  setMapBrightSelection(map, polygon)
  setMapSelection(map, point)

  assert.equal(map.getSource(BRIGHT_SEL_SRC).data.features.length, 1)
  assert.equal(map.getSource(SEL_SRC).data.features.length, 1)
  assert.equal(map.getLayer(`${SEL_SRC}-line`).paint['line-color'], '#1e3a8a')
  assert.ok(
    map.order.indexOf(`${BRIGHT_SEL_SRC}-line`) > map.order.indexOf(`${SEL_SRC}-line`),
    'bright focus layers should be above persistent selection layers',
  )

  // Newly added data layers cover highlights -> bringMapSelectionToTop raises both sets (bright above dark).
  map.addLayer({ id: 'gis-new-layer', type: 'circle', source: 'gis-new', paint: {} })
  map.order.push('gis-new-layer')
  bringMapSelectionToTop(map)
  assert.ok(map.order.indexOf(`${BRIGHT_SEL_SRC}-line`) > map.order.indexOf('gis-new-layer'))
  assert.ok(map.order.indexOf(`${BRIGHT_SEL_SRC}-line`) > map.order.indexOf(`${SEL_SRC}-line`))

  // Clearing one highlight keeps the other.
  clearMapBrightSelection(map)
  assert.equal(map.getSource(BRIGHT_SEL_SRC).data.features.length, 0)
  assert.equal(map.getSource(SEL_SRC).data.features.length, 1)
  clearMapSelection(map)
  assert.equal(map.getSource(SEL_SRC).data.features.length, 0)
})

test('map-highlight: collection setter & null clearing stay scoped to persistent selection', () => {
  const map = makeFakeMap()
  ensureSelLayers(map)
  ensureBrightSelLayers(map)
  setMapBrightSelection(map, line)
  setMapSelectionCollection(map, {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: {}, geometry: line }],
  })
  assert.equal(map.getSource(SEL_SRC).data.features.length, 1)
  assert.equal(map.getSource(BRIGHT_SEL_SRC).data.features.length, 1)
  setMapSelectionCollection(map, { type: 'FeatureCollection', features: [] })
  assert.equal(map.getSource(SEL_SRC).data.features.length, 0)
  assert.equal(map.getSource(BRIGHT_SEL_SRC).data.features.length, 1, 'clearing persistent selection must not clear bright focus')
  setMapBrightSelection(map, null)
  assert.equal(map.getSource(BRIGHT_SEL_SRC).data.features.length, 0)
})

test('deck-selection: bright tone uses independent layer ids and bright-blue palette', () => {
  const fc = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: {}, geometry: polygon },
      { type: 'Feature', properties: {}, geometry: line },
      { type: 'Feature', properties: {}, geometry: point },
    ],
  }
  const dark = makeSelectionLayers(fc)
  const bright = makeSelectionLayers(fc, 'bright')
  assert.deepEqual(dark.map((l) => l.id), ['gis-sel-polygon', 'gis-sel-line', 'gis-sel-point'])
  assert.deepEqual(bright.map((l) => l.id), ['gis-sel-bright-polygon', 'gis-sel-bright-line', 'gis-sel-bright-point'])
  assert.deepEqual(bright[0].props.getLineColor, [56, 189, 248, 255])
  assert.deepEqual(bright[1].props.getColor, [56, 189, 248, 255])
  assert.deepEqual(bright[2].props.getFillColor, [56, 189, 248, 242])
})

test('deck controller keeps a separate bright focus selection rendered above persistent selection', () => {
  const controller = readFileSync(resolve(SRC, 'deck/controller.ts'), 'utf8')
  assert.match(controller, /private focusSelection: unknown = null/)
  assert.match(controller, /const focus = makeSelectionLayers\(this\.focusSelection, 'bright'\)/)
  assert.match(controller, /overlay\.setProps\(\{ layers: \[\.\.\.layers, \.\.\.extensionOverlays, \.\.\.sel, \.\.\.focus\] \}\)/)
  assert.match(controller, /setExtensionOverlayLayers\(sourceId: string, layers: readonly DeckLayer\[\] \| null\): void \{/)
  assert.match(controller, /extensionOverlayLayers\.clear\(\)/)
  assert.match(controller, /setFocusSelection\(geometry: unknown\): void \{/)
  assert.match(controller, /clearFocusSelection\(\): void \{/)
  assert.match(controller, /this\.focusSelection = null/)
})

test('MapView applies bright focus only to Pan clicks and attribute-table row clicks', () => {
  const mapView = readFileSync(resolve(SRC, 'MapView.tsx'), 'utf8')
  assert.match(mapView, /import \{[^}]*clearMapBrightSelection[^}]*setMapBrightSelection[^}]*\} from '\.\/map-highlight\.js'/)
  assert.match(mapView, /const clearFocusHighlight = useCallback\(\(\): void => \{[\s\S]*?clearMapBrightSelection\(m\)[\s\S]*?deckRef\.current\?\.clearFocusSelection\(\)/)
  assert.match(mapView, /const applyFeatureFocusHighlight = \(layerId: string, feature: Feature\): void => \{[\s\S]*?clearFocusHighlight\(\)[\s\S]*?deckRef\.current\?\.setFocusSelection\(geom\)[\s\S]*?setMapBrightSelection\(map, geom\)/)
  assert.match(mapView, /onClearRowHighlight=\{clearFocusHighlight\}/)

  // Pan mode picks: MapLibre paths use the bright source; deck paths use deck focus highlight.
  assert.ok((mapView.match(/setMapBrightSelection\(map, /g) ?? []).length >= 4)
  assert.match(mapView, /setMapBrightSelection\(map, topFeature\.geometry \?\? null\)/)
  assert.match(mapView, /setMapBrightSelection\(map, topGeometry\)/)
  assert.ok((mapView.match(/deckRef\.current\?\.setFocusSelection\(/g) ?? []).length >= 5)
  assert.match(mapView, /deckRef\.current\?\.setFocusSelection\(projectWgsGeometryForHighlight\(f\.geometry\)\)/)

  // Persistent multi-selection (spatial / attribute selections) still uses the dark gis-sel pipeline.
  assert.match(mapView, /setMapSelectionCollection\(map, \{ type: 'FeatureCollection', features: maplibreFeats \}\)/)
  assert.match(mapView, /deckRef\.current\?\.setSelection\(\{ type: 'FeatureCollection', features: deckFeats \}\)/)

  // Select tools clear the bright highlight instead of styling their selections bright blue.
  const pointSelect = mapView.slice(mapView.indexOf('const handlePointSelect = async'), mapView.indexOf('const handlePointSelectRef'))
  assert.match(pointSelect, /clearFocusHighlight\(\)/)
  assert.doesNotMatch(pointSelect, /setMapBrightSelection|setFocusSelection/)
  const attrSelect = mapView.slice(mapView.indexOf('const handleAttrSelectApplied ='), mapView.indexOf('const handleOpenSelectionTable ='))
  assert.match(attrSelect, /clearFocusHighlight\(\)/)
  assert.doesNotMatch(attrSelect, /setMapBrightSelection|setFocusSelection/)
  const spatialSelect = mapView.slice(mapView.indexOf('const handleSpatialDragEnd = async'), mapView.indexOf('const handleModeChange ='))
  assert.match(spatialSelect, /clearFocusHighlight\(\)/)
  assert.doesNotMatch(spatialSelect, /setMapBrightSelection|setFocusSelection/)

  // Table row single-click / double-click apply the bright focus highlight.
  const panFeature = mapView.slice(mapView.indexOf('const handlePanToFeature = (layerId: string'), mapView.indexOf('const handleZoomToFeature = (layerId: string'))
  assert.match(panFeature, /applyFeatureFocusHighlight\(layerId, feature\)/)
  const zoomFeature = mapView.slice(mapView.indexOf('const handleZoomToFeature = (layerId: string'), mapView.indexOf('const handleAttrSelectApplied ='))
  assert.match(zoomFeature, /applyFeatureFocusHighlight\(layerId, feature\)/)
})

test('attribute table row reset clears the bright map highlight', () => {
  const drawer = readFileSync(resolve(SRC, 'SelectionBottomDrawer.tsx'), 'utf8')
  assert.match(drawer, /onClearRowHighlight\?: \(\) => void/)
  assert.match(drawer, /useEffect\(\(\) => \{\s*setActiveRowId\(null\)\s*onClearRowHighlight\?\.\(\)\s*\}, \[resolvedLayerId, onlySelected, search, page\]\)/)
})
