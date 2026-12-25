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
  clearNominatimCache,
  fetchPolygonWithNominatim,
  geocodeWithNominatim,
  hasCjkText,
  reverseGeocodeWithNominatim,
} from '../dist/nominatim-geocode.js'
import {
  detectAddressAndRegionColumns,
  resolveRowsToGeoFeatures,
} from '../dist/amap-geocode.js'

function mockResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return data
    },
  }
}

test('nominatim-geocode: point geocoding, caching, User-Agent header, polygon boundary, and reverse geocoding', async () => {
  clearNominatimCache()
  let calls = 0
  let lastUserAgent = ''

  const fetchImpl = async (url, init) => {
    calls++
    lastUserAgent = init?.headers?.['User-Agent'] ?? ''
    if (url.includes('/reverse?')) {
      return mockResponse({
        display_name: 'Congress Avenue, Austin, Travis County, Texas, USA',
        address: { country: 'United States', country_code: 'us', state: 'Texas', city: 'Austin', road: 'Congress Avenue' },
      })
    }
    if (url.includes('polygon_geojson=1')) {
      return mockResponse([
        {
          lat: '30.2672',
          lon: '-97.7431',
          display_name: 'Austin, Travis County, Texas, USA',
          category: 'boundary',
          type: 'administrative',
          geojson: {
            type: 'Polygon',
            coordinates: [[[-97.8, 30.2], [-97.7, 30.2], [-97.7, 30.3], [-97.8, 30.3], [-97.8, 30.2]]],
          },
        },
      ])
    }
    return mockResponse([
      {
        lat: '40.7484',
        lon: '-73.9857',
        display_name: 'Empire State Building, 350 Fifth Avenue, New York, NY',
        category: 'tourism',
        type: 'attraction',
        importance: 0.91,
      },
    ])
  }

  const opts = { fetchImpl, minIntervalMs: 0, baseUrl: 'https://mock.nominatim.local' }

  // 1. Point geocode + cache deduplication
  const p1 = await geocodeWithNominatim('350 Fifth Ave, New York, NY', opts)
  const p2 = await geocodeWithNominatim('350 fifth ave, new york, ny', opts)
  assert.ok(p1)
  assert.equal(p1.lng, -73.9857)
  assert.equal(p1.lat, 40.7484)
  assert.deepEqual(p2, p1)
  assert.equal(calls, 1, 'Second identical query must hit process LRU cache')
  assert.match(lastUserAgent, /DuckMap\//)
  assert.match(lastUserAgent, /https:\/\/github\.com\/duckmap-ai\/duckmap/)

  // 2. Polygon boundary geocode
  const poly = await fetchPolygonWithNominatim('Austin, Texas', opts)
  assert.ok(poly)
  assert.equal(poly.geom.type, 'Polygon')

  // 3. Reverse geocode
  const rev = await reverseGeocodeWithNominatim(-97.7431, 30.2672, opts)
  assert.equal(rev?.city, 'Austin')
  assert.equal(rev?.state, 'Texas')
})

test('dual-mode geocoding: detects English address/region columns and auto-routes international rows to Nominatim while keeping China offline', async () => {
  clearNominatimCache()
  assert.equal(hasCjkText('上海市浦东新区'), true)
  assert.equal(hasCjkText('Austin, Texas'), false)

  const cols = detectAddressAndRegionColumns(['store_name', 'street_address', 'city', 'state', 'country', 'revenue'])
  assert.equal(cols.addressCol, 'street_address')
  assert.deepEqual(cols.regionCols, ['country', 'state', 'city'])

  const requestedQueries = []
  const fetchImpl = async (url) => {
    const q = new URL(url).searchParams.get('q') ?? ''
    requestedQueries.push(q)
    if (url.includes('polygon_geojson=1')) {
      return mockResponse([
        {
          display_name: q,
          geojson: {
            type: 'Polygon',
            coordinates: [[[-97.8, 30.2], [-97.7, 30.2], [-97.7, 30.3], [-97.8, 30.3], [-97.8, 30.2]]],
          },
        },
      ])
    }
    return mockResponse([
      {
        lat: '30.2672',
        lon: '-97.7431',
        display_name: `Matched: ${q}`,
        type: 'house',
      },
    ])
  }

  // Mixed China + Overseas spreadsheet in auto mode
  const mixedRows = [
    { name: 'Austin HQ', street_address: '100 Congress Ave', city: 'Austin', state: 'TX' },
    { name: '浦东中心', street_address: '', city: '上海市', state: '' },
  ]
  const ptRes = await resolveRowsToGeoFeatures(
    mixedRows,
    ['name', 'street_address', 'city', 'state'],
    {
      geometryMode: 'point',
      geocodeProvider: 'auto',
      nominatimOptions: { fetchImpl, minIntervalMs: 0, baseUrl: 'https://mock.nominatim.local' },
    },
  )
  assert.equal(ptRes.matchedCount, 2)
  assert.equal(ptRes.usedNominatimApi, true)
  assert.equal(ptRes.usedOfflineFallback, true)
  assert.equal(ptRes.geojson.features[0].properties.__geo_source, 'nominatim-geocode')
  assert.equal(ptRes.geojson.features[1].properties.__geo_source, 'offline-admin')
  assert.equal(requestedQueries.length, 1, 'Chinese row must NOT hit Nominatim in auto mode')

  // International regional summary -> auto polygon mode via Nominatim
  const regionRows = [
    { state: 'Texas', city: 'Austin', stores: 42 },
    { state: 'California', city: 'San Francisco', stores: 68 },
  ]
  const polyRes = await resolveRowsToGeoFeatures(
    regionRows,
    ['state', 'city', 'stores'],
    {
      geometryMode: 'auto',
      geocodeProvider: 'auto',
      nominatimOptions: { fetchImpl, minIntervalMs: 0, baseUrl: 'https://mock.nominatim.local' },
    },
  )
  assert.equal(polyRes.resolvedMode, 'polygon')
  assert.equal(polyRes.matchedCount, 2)
  assert.equal(polyRes.usedNominatimApi, true)
  assert.equal(polyRes.geojson.features[0].geometry.type, 'Polygon')
})
