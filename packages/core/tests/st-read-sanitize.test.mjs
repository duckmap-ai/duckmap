/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DuckDbEngine } from '../dist/duckdb/engine.js'
import { sanitizeGeoJsonForStRead, ST_READ_OGC_FID_PLACEHOLDER } from '../dist/duckdb/st-read-sanitize.js'
import { createSqlStudioManager } from '../dist/sql-studio/manager.js'

let baseDir
let tmpRoot
let engine
let spatialAvailable = false

before(async () => {
  baseDir = mkdtempSync(join(tmpdir(), 'st-read-sanitize-test-'))
  tmpRoot = join(baseDir, 'tmp')
  mkdirSync(tmpRoot, { recursive: true })
  engine = new DuckDbEngine({ maxTotalRows: 10000 })
  spatialAvailable = await engine.ensureSpatial().catch(() => false)
})

after(async () => {
  await engine.close()
  rmSync(baseDir, { recursive: true, force: true })
})

test('sanitizeGeoJsonForStRead: fast path returns identical reference when no collisions exist', () => {
  const fc = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', geometry: { type: 'Point', coordinates: [116.4, 39.9] }, properties: { h3_id: '882a100801fffff', cnt: 12 } },
    ],
  }
  const res = sanitizeGeoJsonForStRead(fc)
  assert.equal(res.fc, fc)
  assert.equal(res.ogcFidOriginalName, null)
  assert.deepEqual(res.renamedColumns, {})
})

test('sanitizeGeoJsonForStRead: handles OGC_FID, geom, wkb_geometry, extraReserved, and case-insensitive duplicates', () => {
  const fc = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [106.2, 38.4] },
        properties: { OGC_FID: 7, geom: 'g1', wkb_geometry: 'w1', __rid: 99, Name: 'Yinchuan' },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [106.3, 38.5] },
        properties: { ogc_fid: 8, name: 'Wuzhong' },
      },
    ],
  }
  const res = sanitizeGeoJsonForStRead(fc, { extraReserved: ['__rid'] })
  assert.equal(res.ogcFidOriginalName, 'OGC_FID')
  assert.equal(res.fc.features[0].properties[ST_READ_OGC_FID_PLACEHOLDER], 7)
  assert.equal(res.fc.features[0].properties.geom_prop, 'g1')
  assert.equal(res.fc.features[0].properties.wkb_geometry_prop, 'w1')
  assert.equal(res.fc.features[0].properties.__rid_prop, 99)
  assert.equal(res.fc.features[0].properties.Name, 'Yinchuan')
  assert.equal(res.fc.features[1].properties.ogc_fid_2, 8)
  assert.equal(res.fc.features[1].properties.name_2, 'Wuzhong')
})

test('createTableFromGeoJson: drops synthetic OGC_FID on clean GeoJSON and preserves user OGC_FID without Binder Error', async (t) => {
  if (!spatialAvailable) {
    t.skip('DuckDB spatial extension unavailable')
    return
  }

  // 1. Clean GeoJSON must NOT leak GDAL synthetic OGC_FID into DuckDB table
  const cleanFc = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', geometry: { type: 'Point', coordinates: [116.4, 39.9] }, properties: { h3_id: 'abc', count: 5 } },
    ],
  }
  const t1 = engine.nextTableName()
  const info1 = await engine.createTableFromGeoJson(t1, cleanFc)
  assert.equal(info1.count, 1)
  assert.equal(info1.columns.some((c) => c.toLowerCase() === 'ogc_fid'), false, `Unexpected OGC_FID leak: ${info1.columns.join(', ')}`)
  await engine.dropTable(t1)

  // 2. GeoJSON with colliding OGC_FID / geom / __rid / case-duplicate keys must ingest cleanly
  const dirtyFc = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [106.2, 38.4] },
        properties: { OGC_FID: 42, geom: 'meta', __rid: 999, Label: 'North' },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [106.2, 35.5] },
        properties: { OGC_FID: 43, label: 'South' },
      },
    ],
  }
  const t2 = engine.nextTableName()
  const info2 = await engine.createTableFromGeoJson(t2, dirtyFc)
  assert.equal(info2.count, 2)
  assert.ok(info2.columns.includes('OGC_FID'), `Expected preserved OGC_FID column, got ${info2.columns.join(', ')}`)
  assert.ok(info2.columns.includes('geom_prop'))
  assert.ok(info2.columns.includes('__rid_prop'))
  const rows = await engine.run(`SELECT "OGC_FID", "geom_prop", "Label", "label_2" FROM ${t2} ORDER BY "OGC_FID"`)
  assert.equal(Number(rows[0].OGC_FID), 42)
  assert.equal(rows[0].geom_prop, 'meta')
  assert.equal(rows[0].Label, 'North')
  assert.equal(Number(rows[1].OGC_FID), 43)
  assert.equal(rows[1].label_2, 'South')
  await engine.dropTable(t2)
})

test('SQL Console catalog: materializing GeoJSON layer with OGC_FID (h3_r8_export) succeeds and clean layer omits synthetic OGC_FID', async (t) => {
  if (!spatialAvailable) {
    t.skip('DuckDB spatial extension unavailable')
    return
  }

  const state = {
    layers: [
      {
        id: 'layer-h3-export',
        name: 'h3_r8_export',
        kind: 'vector',
        visible: true,
        rev: 1,
        featureCount: 2,
        geojson: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: {
                type: 'Polygon',
                coordinates: [[[106.0, 38.0], [106.1, 38.0], [106.1, 38.1], [106.0, 38.1], [106.0, 38.0]]],
              },
              properties: { OGC_FID: 10, h3_index: '882a100801fffff', cnt: 120 },
            },
            {
              type: 'Feature',
              geometry: {
                type: 'Polygon',
                coordinates: [[[106.2, 38.0], [106.3, 38.0], [106.3, 38.1], [106.2, 38.1], [106.2, 38.0]]],
              },
              properties: { OGC_FID: 11, h3_index: '882a100803fffff', cnt: 85 },
            },
          ],
        },
      },
      {
        id: 'layer-clean',
        name: 'clean_pts',
        kind: 'vector',
        visible: true,
        rev: 1,
        featureCount: 1,
        geojson: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [116.4, 39.9] },
              properties: { city: 'Beijing' },
            },
          ],
        },
      },
    ],
  }

  const manager = createSqlStudioManager({
    engine,
    stateFor: () => state,
    sessionWorkDir: async () => ({ dir: baseDir, source: 'default-directory' }),
    tmpRoot,
  })

  try {
    // 1. Reproduces the exact user error: querying h3_r8_export with OGC_FID in properties
    const r1 = await manager.query('sess-ogc', {
      sql: 'SELECT "OGC_FID", h3_index, cnt FROM "h3_r8_export" ORDER BY "OGC_FID"',
    })
    assert.equal(r1.rows.length, 2)
    assert.equal(Number(r1.rows[0][0]), 10)
    assert.equal(r1.rows[0][1], '882a100801fffff')
    assert.equal(Number(r1.rows[0][2]), 120)
    assert.equal(Number(r1.rows[1][0]), 11)

    // 2. Clean GeoJSON layer must NOT contain synthetic OGC_FID in SQL Console table
    const r2 = await manager.query('sess-ogc', {
      sql: 'SELECT * FROM "clean_pts"',
    })
    const colNames2 = r2.columns.map((c) => c.name.toLowerCase())
    assert.equal(colNames2.includes('ogc_fid'), false, `Clean SQL Console layer leaked OGC_FID: ${colNames2.join(', ')}`)
    assert.ok(colNames2.includes('city'))
  } finally {
    await manager.disposeAll()
  }
})
