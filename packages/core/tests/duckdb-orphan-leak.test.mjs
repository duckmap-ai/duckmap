import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDuckDb, DuckDbEngine, parseMemoryBytes } from '../dist/duckdb.js'
import { ingestBigGeojson } from '../dist/duckdb/ingestion.js'
import { loadStReadVectorLayer } from '../dist/formats/load-vector.js'
import { applyDmapProjectToState, parseDmapProject } from '../dist/dmap-project.js'
import { emptyWebgisState } from '../dist/session-state.js'
import { createStandaloneRuntime, startStandaloneDuckMapServer } from '../dist/index.js'

async function listMemoryUserTables(engine) {
  if (!engine.isRunning()) return []
  const rows = await engine.run(
    "SELECT table_name FROM duckdb_tables() WHERE database_name = 'memory' AND internal = false ORDER BY table_name",
  )
  return rows.map((r) => String(r.table_name))
}

async function createSampleGeoParquet(engine, outPath, rowCount) {
  const spatialOk = await engine.ensureSpatial()
  assert.equal(spatialOk, true, 'DuckDB spatial extension is required for GeoParquet test fixture')
  const lit = `'${outPath.replace(/\\/g, '/').replace(/'/g, "''")}'`
  await engine.exec('SET enable_geoparquet_conversion = true')
  try {
    await engine.execLong(`
      COPY (
        SELECT
          i::BIGINT AS id,
          'pt_' || i::VARCHAR AS name,
          ST_Point(121.4 + (i % 20) * 0.005, 31.2 + ((i / 20) % 20) * 0.005) AS geom
        FROM range(${rowCount}) t(i)
      ) TO ${lit} (FORMAT PARQUET)
    `)
  } finally {
    await engine.exec('SET enable_geoparquet_conversion = false')
  }
}

test('P0 dmap-project: repeated parseDmapProject on external large GeoParquet leaks 0 DuckDB orphan tables', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-dmap-leak-'))
  const engine = getDuckDb()
  const origThreshold = engine.threshold
  try {
    const pqPath = join(dir, 'big_points.geoparquet')
    await createSampleGeoParquet(engine, pqPath, 200)

    // 降低阈值使 200 行 GeoParquet 走「大图层留表 + 抽样」路径，精准复现 100 万行场景
    engine.setThreshold(50)

    const beforeTables = await listMemoryUserTables(engine)

    const dmapDoc = {
      version: 8,
      name: 'Leak Repro Map',
      sources: {
        src_1: {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        },
      },
      layers: [],
      metadata: {
        duckmap: {
          schemaVersion: 2,
          projectName: 'Leak Repro Map',
          layers: [
            {
              id: 'layer_1',
              sourceId: 'src_1',
              name: 'Big GeoParquet',
              visible: true,
              color: '#3b82f6',
              mode: 'points',
              styleLayerIds: [],
            },
          ],
          datasets: {
            src_1: {
              kind: 'file',
              path: 'big_points.geoparquet',
              packaged: false,
              featureCount: 200,
              totalCount: 200,
            },
          },
        },
      },
    }
    const dmapBytes = Buffer.from(JSON.stringify(dmapDoc), 'utf8')

    const parsed1 = await parseDmapProject(dmapBytes, { baseDir: dir, fileName: 'repro.dmap' })
    const parsed2 = await parseDmapProject(dmapBytes, { baseDir: dir, fileName: 'repro.dmap' })

    // Plan A: parse 阶段延迟外部 GeoParquet 加载，零 DuckDB 建表、零孤儿表泄漏
    assert.equal(parsed1.layers.length, 1)
    assert.equal(parsed1.layers[0].deferredVectorSource?.absPath, pqPath)
    assert.equal(parsed2.layers.length, 1)
    assert.equal(parsed2.layers[0].deferredVectorSource?.absPath, pqPath)

    const afterParseTables = await listMemoryUserTables(engine)
    assert.deepEqual(
      afterParseTables,
      beforeTables,
      `expected 0 orphan tables leaked across repeated parses, before=${JSON.stringify(beforeTables)}, after=${JSON.stringify(afterParseTables)}`,
    )

    // Plan A: apply 阶段一次性建表并将完整 duckTable 所有权移交图层；二次 replace 打开时旧表自动释放，总表数恒定 +1
    const state = emptyWebgisState()
    const droppedTables = []
    const deps = {
      seqs: { importSeq: 0, navigateSeq: 0, referenceSeq: 0, basemapSeq: 0 },
      dropLayerResources(l) {
        if (l.duckTable) {
          droppedTables.push(l.duckTable)
          void engine.dropTable(l.duckTable).catch(() => {})
        }
      },
      servicesFile: join(dir, 'nonexistent-services.json'),
      bumpActivateGis: () => {},
    }

    await applyDmapProjectToState(parsed1, state, 'sess-plan-a', 'replace', deps)
    assert.equal(state.layers.length, 1)
    const firstLayer = state.layers[0]
    assert.ok(firstLayer.duckTable, 'Plan A apply must hand off duckTable ownership to the layer')
    assert.equal(firstLayer.totalCount, 200, 'Plan A must retain full totalCount instead of sampled count')
    assert.equal(firstLayer.materialized, false)
    assert.equal(firstLayer.dataFormat, 'arrow')
    const firstTable = firstLayer.duckTable
    const countRows = await engine.run(`SELECT COUNT(*)::BIGINT AS c FROM "${firstTable}"`)
    assert.equal(Number(countRows[0].c), 200)

    await applyDmapProjectToState(parsed2, state, 'sess-plan-a', 'replace', deps)
    // 等待 replace 阶段异步 drop 完成
    const dropDeadline = Date.now() + 2000
    while ((await listMemoryUserTables(engine)).includes(firstTable) && Date.now() < dropDeadline) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.ok(droppedTables.includes(firstTable), 're-applying in replace mode must release previous duckTable')
    const secondTable = state.layers[0].duckTable
    assert.ok(secondTable && secondTable !== firstTable)
    const tablesAfterReopen = await listMemoryUserTables(engine)
    assert.equal(
      tablesAfterReopen.length,
      beforeTables.length + 1,
      `expected exactly 1 live table after reopen, before=${JSON.stringify(beforeTables)}, after=${JSON.stringify(tablesAfterReopen)}`,
    )

    // 清理最后一个活跃图层表，确保回归基线
    await engine.dropTable(secondTable)
    assert.deepEqual(await listMemoryUserTables(engine), beforeTables)
  } finally {
    engine.setThreshold(origThreshold)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0 ingestBigGeojson: drops created DuckDB table when post-create metadata step throws', async () => {
  const engine = new DuckDbEngine({ memoryLimit: '256MB', timeoutMs: 30_000 })
  try {
    const fc = {
      type: 'FeatureCollection',
      features: Array.from({ length: 12 }, (_, i) => ({
        type: 'Feature',
        properties: { id: i },
        geometry: { type: 'Point', coordinates: [121.45 + i * 0.001, 31.22 + i * 0.001] },
      })),
    }

    const origDescribe = engine.describe.bind(engine)
    let describeCalls = 0
    engine.describe = async (table) => {
      describeCalls += 1
      // createTableFromGeoJson 内部会调 2 次 describe；第 3 次是 ingestBigGeojson 后续元数据步骤
      if (describeCalls === 3) throw new Error('injected post-create failure')
      return origDescribe(table)
    }

    await assert.rejects(
      () => ingestBigGeojson(fc, engine, 5),
      /injected post-create failure/,
    )

    const remaining = await listMemoryUserTables(engine)
    assert.deepEqual(remaining, [], `expected 0 leaked tables after ingestBigGeojson error, got ${JSON.stringify(remaining)}`)
    assert.deepEqual(engine.tableNames(), [])
  } finally {
    await engine.close()
  }
})

test('P1 DuckDbEngine: createFilterTable rolls back created table on tableInfo failure and dropTable quotes identifiers', async () => {
  const engine = new DuckDbEngine({ memoryLimit: '256MB', timeoutMs: 30_000 })
  try {
    await engine.exec('CREATE TABLE base_src AS SELECT i AS id FROM range(5) t(i)')

    const origTableInfo = engine.tableInfo.bind(engine)
    engine.tableInfo = async () => {
      throw new Error('injected tableInfo failure')
    }
    const target = engine.nextTableName()
    await assert.rejects(
      () => engine.createFilterTable(target, 'base_src', 'WHERE id >= 0'),
      /injected tableInfo failure/,
    )
    engine.tableInfo = origTableInfo

    const tablesAfterFail = await listMemoryUserTables(engine)
    assert.ok(!tablesAfterFail.includes(target), `expected ${target} to be dropped on failure, got ${JSON.stringify(tablesAfterFail)}`)

    // 验证 dropTable 使用 quoteIdent 安全释放含特殊字符的表名
    await engine.exec('CREATE TABLE "special-table 1" AS SELECT 1 AS a')
    await engine.dropTable('special-table 1')
    const tablesAfterSpecialDrop = await listMemoryUserTables(engine)
    assert.ok(!tablesAfterSpecialDrop.includes('special-table 1'))
  } finally {
    await engine.close()
  }
})

test('Extension lifecycle: host notifies registered extensions via onSessionDisposed on disposeSession and dehydrateSession', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-ext-session-dispose-'))
  const disposedSessions = []
  const ext = {
    id: 'test-session-cleanup-ext',
    version: '1.0.0',
    onSessionDisposed(sessionId) {
      disposedSessions.push(sessionId)
    },
  }
  const runtime = createStandaloneRuntime({ hostKind: 'standalone', dataDir: dir, workdir: dir })
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime,
    extensions: [ext],
  })
  try {
    await srv.app.dehydrateSession('sess-dehydrate')
    assert.ok(disposedSessions.includes('sess-dehydrate'), 'dehydrateSession must notify extension onSessionDisposed')

    srv.app.disposeSession('sess-dispose')
    // disposeSession 触发异步清理钩子，轮询等待避免固定 sleep 偶发抖动
    const deadline = Date.now() + 2000
    while (!disposedSessions.includes('sess-dispose') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.ok(disposedSessions.includes('sess-dispose'), 'disposeSession must notify extension onSessionDisposed')
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Batch 2A loadStReadVectorLayer: preserves detected duckGeom.format (geometry) instead of forcing wkb', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-stread-fmt-'))
  const engine = new DuckDbEngine({ memoryLimit: '256MB', timeoutMs: 30_000, papaparseThreshold: 10 })
  try {
    const gjPath = join(dir, 'pts.geojson')
    const fc = {
      type: 'FeatureCollection',
      features: Array.from({ length: 25 }, (_, i) => ({
        type: 'Feature',
        properties: { id: i },
        geometry: { type: 'Point', coordinates: [121.4 + i * 0.001, 31.2 + i * 0.001] },
      })),
    }
    writeFileSync(gjPath, JSON.stringify(fc), 'utf8')
    const loaded = await loadStReadVectorLayer(engine, gjPath)
    assert.ok(loaded.duckTable, 'expected duckTable when count > threshold')
    assert.equal(loaded.duckGeom?.format, 'geometry', 'ST_Read GEOMETRY column must keep format=geometry')
    await engine.dropTable(loaded.duckTable)
  } finally {
    await engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Batch 2A Memory-Watermark LRU: evicts oldest unpinned table past high watermark while protecting pinned and newly created tables', async () => {
  assert.equal(parseMemoryBytes('0 bytes'), 0)
  assert.equal(parseMemoryBytes('42.0 MiB'), Math.round(42 * 1024 * 1024))
  assert.equal(parseMemoryBytes('2GB'), 2_000_000_000)
  assert.equal(parseMemoryBytes('not-a-size'), null)

  const dir = mkdtempSync(join(tmpdir(), 'duckmap-mem-lru-'))
  // 设高 maxTotalRows 确保行数上限不触发，仅由真实内存水位触发 LRU 驱逐
  const engine = new DuckDbEngine({
    memoryLimit: '128MB',
    maxTotalRows: 100_000_000,
    memoryHighWatermarkRatio: 0.25,
    memoryTargetRatio: 0.15,
    timeoutMs: 30_000,
  })
  try {
    const pqPath = join(dir, 'wide.parquet')
    const lit = `'${pqPath.replace(/\\/g, '/').replace(/'/g, "''")}'`
    // 每张表约 18-22 MiB（128MB ≈ 122 MiB，25% ≈ 30.5 MiB）
    await engine.execLong(`
      COPY (
        SELECT i::BIGINT AS id, repeat('a', 300) AS pad
        FROM range(60000) t(i)
      ) TO ${lit} (FORMAT PARQUET)
    `)

    const t1 = engine.nextTableName()
    await engine.createTableFromParquet(t1, pqPath)
    engine.pinTable(t1, 'sql-studio-test')
    await new Promise((r) => setTimeout(r, 15))

    const t2 = engine.nextTableName()
    await engine.createTableFromParquet(t2, pqPath)
    await new Promise((r) => setTimeout(r, 15))

    // t3 创建后总内存远超 25% 水位：应驱逐最久未用且未 pin 的 t2，保留已 pin 的 t1 与刚建好的 t3
    const t3 = engine.nextTableName()
    await engine.createTableFromParquet(t3, pqPath)

    const live = await listMemoryUserTables(engine)
    assert.ok(live.includes(t1), 'pinned table t1 must be protected from memory-watermark LRU')
    assert.ok(live.includes(t3), 'newly created table t3 must never be evicted by its own evictLru call')
    assert.ok(!live.includes(t2), `oldest unpinned table t2 should be evicted past memory high watermark, live=${JSON.stringify(live)}`)
  } finally {
    await engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Batch 2A Orphan Table GC: sweeps aged unreferenced engine tables while protecting active layers, pinned tables, extension tables, grace window and user tables', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-orphan-gc-'))
  const extOwnedTable = 'duckdb_9904'
  const ext = {
    id: 'test-active-table-ext',
    version: '1.0.0',
    getActiveTableNames() {
      return [extOwnedTable]
    },
  }
  const runtime = createStandaloneRuntime({ hostKind: 'standalone', dataDir: dir, workdir: dir })
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime,
    extensions: [ext],
  })
  const engine = getDuckDb()
  const orphanTable = 'duckdb_9901'
  const sessionLayerTable = 'duckdb_9902'
  const pinnedTable = 'duckdb_9903'
  const userCustomTable = 'user_custom_analysis_9905'
  try {
    await engine.exec(`CREATE OR REPLACE TABLE ${orphanTable} AS SELECT 1 AS a`)
    await engine.exec(`CREATE OR REPLACE TABLE ${sessionLayerTable} AS SELECT 1 AS a`)
    await engine.exec(`CREATE OR REPLACE TABLE ${pinnedTable} AS SELECT 1 AS a`)
    await engine.exec(`CREATE OR REPLACE TABLE ${extOwnedTable} AS SELECT 1 AS a`)
    await engine.exec(`CREATE OR REPLACE TABLE ${userCustomTable} AS SELECT 1 AS a`)

    engine.pinTable(pinnedTable, 'gc-test-pin')
    const st = srv.app.routeApi.stateFor('gc-sess')
    st.layers.push({
      id: 'layer_gc_active',
      name: 'Active Layer',
      source: 'test',
      color: '#3b82f6',
      visible: true,
      mode: 'points',
      geojson: { type: 'FeatureCollection', features: [] },
      duckTable: sessionLayerTable,
    })

    // 1. 宽限期内（60s）不得回收刚发现的未登记表
    const graceRes = await srv.app.sweepOrphanTables({ graceMs: 60_000 })
    assert.ok(!graceRes.swept.includes(orphanTable), 'table within grace window must not be swept')
    assert.ok(graceRes.skippedGrace >= 1)

    // 2. graceMs=0 立即扫描：仅回收真正孤儿表 duckdb_9901，其余 4 类全部保留
    const sweepRes = await srv.app.sweepOrphanTables({ graceMs: 0 })
    assert.ok(sweepRes.swept.includes(orphanTable), `expected ${orphanTable} to be swept, got ${JSON.stringify(sweepRes)}`)

    const live = await listMemoryUserTables(engine)
    assert.ok(!live.includes(orphanTable), 'orphan table must be dropped')
    assert.ok(live.includes(sessionLayerTable), 'session active layer duckTable must survive GC')
    assert.ok(live.includes(pinnedTable), 'pinned table must survive GC')
    assert.ok(live.includes(extOwnedTable), 'extension active table must survive GC')
    assert.ok(live.includes(userCustomTable), 'user-created custom table must survive GC')
  } finally {
    engine.unpinOwner('gc-test-pin')
    await engine.dropTable(sessionLayerTable).catch(() => {})
    await engine.dropTable(pinnedTable).catch(() => {})
    await engine.dropTable(extOwnedTable).catch(() => {})
    await engine.dropTable(userCustomTable).catch(() => {})
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
