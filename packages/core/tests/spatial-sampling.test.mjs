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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildSpatialSampleQuery,
  DuckDbEngine,
  fastGeometryAnchor,
  getDuckDb,
  StreamingSpatialSampler,
} from '../dist/duckdb.js'
import { loadJsVectorLayer } from '../dist/formats/load-vector.js'
import { createStandaloneRuntime, startStandaloneDuckMapServer } from '../dist/index.js'
import { arrowCountForZoom, normalizeRenderConfig, pickRenderer } from '@duckmap/shared/render-policy'

test('StreamingSpatialSampler eliminates half-blank maps on north-to-south sorted 80k stream', () => {
  // 复现宁夏南北排序大文件场景：前 60,000 条全集中在银川-吴忠（37.5°~39.2°N），后 20,000 条分布在固原-平凉（35.2°~37.4°N）
  const cap = 5_000
  const sampler = new StreamingSpatialSampler(cap)

  for (let i = 0; i < 60_000; i++) {
    const lon = 105.5 + ((i * 7919) % 1500) / 1000
    const lat = 37.5 + ((i * 6271) % 1700) / 1000
    sampler.add({ id: i, region: 'north', lon, lat }, [lon, lat])
  }
  for (let i = 60_000; i < 80_000; i++) {
    const lon = 105.2 + ((i * 7919) % 1600) / 1000
    const lat = 35.2 + ((i * 6271) % 2200) / 1000
    sampler.add({ id: i, region: 'south', lon, lat }, [lon, lat])
  }

  const out = sampler.toArray()
  assert.equal(out.length, cap)

  // 验证南半部不再空白，且 35.2°~39.2° 全域 8 个纬度带均有充足覆盖
  const southCount = out.filter((x) => x.region === 'south').length
  assert.ok(southCount >= 1_500, `Expected strong southern coverage (>=1500), got ${southCount}`)

  const bands = new Set(out.map((x) => Math.floor((x.lat - 35.2) / 0.5)))
  assert.ok(bands.size >= 8, `Expected all 8 latitude bands covered, got ${bands.size}`)
})

test('DuckDB buildSpatialSampleQuery guarantees 100% coverage of sparse rural outposts and is deterministic', async () => {
  const engine = new DuckDbEngine({ memoryLimit: '512MB', timeoutMs: 30_000 })
  try {
    // 构造极端密度偏斜数据：99,990 个点集中在北边银川主城 + 10 个偏远孤立村镇点分布在南部固原各处
    await engine.execLong(`
      CREATE TABLE ningxia_skew AS
      SELECT i::BIGINT AS __rid, 'urban' AS kind,
        (106.10 + ((i * 7919) % 400) / 1000.0)::DOUBLE AS lon,
        (38.30 + ((i * 6271) % 400) / 1000.0)::DOUBLE AS lat
      FROM range(99990) t(i)
      UNION ALL
      SELECT (100000 + j)::BIGINT AS __rid, 'rural_outpost' AS kind,
        (105.30 + j * 0.14)::DOUBLE AS lon,
        (35.40 + j * 0.18)::DOUBLE AS lat
      FROM range(10) t(j)
    `)

    const sql = buildSpatialSampleQuery({
      fromSql: 'ningxia_skew',
      selectCols: '__rid, kind, lon, lat',
      cap: 2_000,
      spatial: { kind: 'coords', lon: 'lon', lat: 'lat' },
      ridExpr: '__rid',
    })

    const r1 = await engine.run(sql)
    const r2 = await engine.run(sql)

    assert.equal(r1.length, 2_000)
    // 10 个偏远孤立村镇点因处于独立空间网格，第 1 轮轮询必须 10/10 全部保留（朴素 USING SAMPLE 会丢掉几乎全部！）
    const outposts = r1.filter((r) => r.kind === 'rural_outpost')
    assert.equal(outposts.length, 10, `Expected all 10 isolated rural outposts retained, got ${outposts.length}`)

    // 确定性：两次执行返回完全一致的要素集合（地图刷新/平移不闪烁）
    assert.deepEqual(
      r1.map((r) => Number(r.__rid)),
      r2.map((r) => Number(r.__rid)),
    )
  } finally {
    await engine.close()
  }
})

test('DuckDB buildSpatialSampleQuery sizePriority retains large prominent polygons before tiny clutter', async () => {
  const engine = new DuckDbEngine({ memoryLimit: '512MB', timeoutMs: 30_000 })
  try {
    const ok = await engine.ensureSpatial()
    if (!ok) return
    await engine.execLong(`
      CREATE TABLE poly_cells AS
      SELECT 0::BIGINT AS __rid, 'lake_landmark' AS label,
        ST_MakeEnvelope(106.0, 38.0, 106.08, 38.08) AS geom
      UNION ALL
      SELECT (i + 1)::BIGINT AS __rid, 'tiny_shed' AS label,
        ST_MakeEnvelope(106.03 + (i % 5) * 0.0001, 38.03, 106.03005 + (i % 5) * 0.0001, 38.03005) AS geom
      FROM range(50) t(i)
    `)

    const sql = buildSpatialSampleQuery({
      fromSql: 'poly_cells',
      selectCols: '__rid, label',
      cap: 5,
      spatial: { kind: 'geom', geomExpr: 'geom', sizePriority: true },
      ridExpr: '__rid',
      gridSize: 4,
    })

    const rows = await engine.run(sql)
    assert.equal(rows.length, 5)
    assert.ok(
      rows.some((r) => r.label === 'lake_landmark'),
      'Expected large landmark polygon to be prioritized over tiny sheds in the same spatial cell',
    )
  } finally {
    await engine.close()
  }
})

test('loadJsVectorLayer uses StreamingSpatialSampler above threshold so southern half is never blank', async () => {
  const engine = new DuckDbEngine({ papaparseThreshold: 400, memoryLimit: '512MB' })
  try {
    const res = await loadJsVectorLayer({
      engine,
      sourcePath: 'ningxia-north-to-south.fgb',
      layerName: 'Ningxia Parcels',
      iterate: async (onRow) => {
        // 2,000 条严格按纬度从北（39.0°）到南（35.0°）排序的要素，阈值 400
        for (let i = 0; i < 2_000; i++) {
          const lat = 39.0 - (i / 2_000) * 4.0
          const lon = 105.5 + ((i * 131) % 100) / 100
          await onRow({
            geometry: { type: 'Point', coordinates: [lon, lat] },
            properties: { idx: i },
          })
        }
        return {}
      },
    })

    assert.equal(res.totalCount, 2_000)
    assert.equal(res.materialized, false)
    assert.ok(res.duckTable)
    assert.equal(res.geojson.features.length, 400)

    const lats = res.geojson.features.map((f) => fastGeometryAnchor(f.geometry)[1])
    const minLat = Math.min(...lats)
    const maxLat = Math.max(...lats)
    // 过去仅保留前 400 条，minLat 会卡在 38.2°N，35.0°~38.2°N 整片空白；现在应完整覆盖到 35.1°N！
    assert.ok(minLat < 35.3, `Expected full southern coverage (minLat < 35.3), got ${minLat}`)
    assert.ok(maxLat > 38.8, `Expected full northern coverage (maxLat > 38.8), got ${maxLat}`)
  } finally {
    await engine.close()
  }
})

test('render-config HTTP routes persist thresholds, update live DuckDbEngine & state, and support reset', async () => {
  // 纯函数归一化与动态阈值路由验证
  const norm = normalizeRenderConfig({ sampleThreshold: 120_000, deckThreshold: 80_000, samplingStrategy: 'uniform' })
  assert.equal(norm.sampleThreshold, 120_000)
  assert.equal(norm.deckThreshold, 120_000) // 自动保证 deckThreshold >= sampleThreshold
  assert.equal(norm.samplingStrategy, 'uniform')
  assert.equal(arrowCountForZoom(10, 500_000, 120_000), 120_000)
  assert.equal(
    pickRenderer(
      { mode: 'points', actualCount: 80_000, materialized: true, dataFormat: 'geojson' },
      { choiceFrom: 120_000, deckFrom: 200_000 },
    ),
    'maplibre',
  )

  const dir = mkdtempSync(join(tmpdir(), 'duckmap-render-cfg-'))
  const runtime = createStandaloneRuntime({ hostKind: 'standalone', dataDir: dir, workdir: dir })
  const srv = await startStandaloneDuckMapServer({ host: '127.0.0.1', port: 0, runtime })
  try {
    const get0 = await (await fetch(`${srv.url}/webgis/render-config`)).json()
    assert.equal(get0.sampleThreshold, 50_000)
    assert.equal(get0.deckThreshold, 100_000)
    assert.equal(get0.samplingStrategy, 'spatial-grid')

    const post1 = await fetch(`${srv.url}/webgis/render-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sampleThreshold: 120_000, deckThreshold: 240_000, samplingStrategy: 'spatial-grid' }),
    })
    assert.equal(post1.status, 200)
    const body1 = await post1.json()
    assert.equal(body1.ok, true)
    assert.equal(body1.sampleThreshold, 120_000)
    assert.equal(body1.deckThreshold, 240_000)

    // 实时联动 DuckDbEngine 与 /webgis/state 及磁盘持久化
    assert.equal(getDuckDb().threshold, 120_000)
    const persisted = JSON.parse(readFileSync(join(dir, 'webgis-render.json'), 'utf8'))
    assert.equal(persisted.sampleThreshold, 120_000)

    const st = await (await fetch(`${srv.url}/webgis/state`)).json()
    assert.equal(st.renderConfig.sampleThreshold, 120_000)
    assert.equal(st.renderConfig.deckThreshold, 240_000)

    // 恢复默认（不影响后续单测全局状态）
    const resetRes = await fetch(`${srv.url}/webgis/render-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    })
    assert.equal(resetRes.status, 200)
    assert.equal(getDuckDb().threshold, 50_000)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
