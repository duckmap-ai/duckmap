/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  compileWhereToDuckSql,
  evaluateWhereExpr,
  parseWhereExpr,
} from '../dist/where-expr.js'
import { getDuckDb } from '../dist/duckdb.js'
import { ingestBigGeojson, makeSessionResolver } from '../dist/duckdb-tools.js'
import { registerLayerFilterTools } from '../dist/duckdb/tools/filter.js'
import { InMemoryCoreToolRegistrar } from '../dist/runtime/core-tool.js'
import { makeResultLayer } from '../dist/geo-processing.js'
import { emptyWebgisState } from '../dist/session-state.js'
import {
  handleGisResult,
  handleLayerAttrs,
  handleLayerRender,
  handleLayerRow,
} from '../dist/routes-state.js'
import { handleExport, handleExportLayer } from '../dist/routes-layers.js'
import { handleSelectAttr } from '../dist/routes-selection.js'

// ---- 模拟 HTTP req/res ----

function mockReq(bodyObj, headers = {}) {
  const ee = new EventEmitter()
  ee.headers = headers
  ee.destroy = () => {}
  const payload = bodyObj === undefined ? '' : (typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj))
  queueMicrotask(() => {
    if (payload) ee.emit('data', Buffer.from(payload, 'utf8'))
    ee.emit('end')
  })
  return ee
}

function mockRes() {
  let resolveDone
  const done = new Promise((r) => { resolveDone = r })
  const res = {
    status: 0,
    headers: {},
    rawBody: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
    },
    end(chunk) {
      if (chunk) this.rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      resolveDone()
    },
    async json() {
      await done
      return JSON.parse(this.rawBody)
    },
    async text() {
      await done
      return this.rawBody
    },
  }
  return res
}

const api = {}

async function callRoute(handler, { body, path, state, sessionId = 'sess-duck-layer' }) {
  const res = mockRes()
  await handler(mockReq(body), res, new URL(`http://localhost${path}`), path.split('?')[0], sessionId, state, api)
  const responseBody = await res.json()
  return { status: res.status, body: responseBody }
}

function uniq(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

// =========================================================================
// 1. 带列类型的 WHERE 编译：跨类型比较（如 VARCHAR/UUID 列 <> 0）不抛 Conversion Error
// =========================================================================

test('compileWhereToDuckSql：带列类型时 VARCHAR/UUID 与数字比较语义与内存求值一致且不抛 Conversion Error', async () => {
  const engine = getDuckDb()
  const table = uniq('where_types')
  await engine.exec(`CREATE TABLE ${table} (idx INTEGER, id VARCHAR, uid UUID, pop INTEGER, flag BOOLEAN)`)
  await engine.exec(`INSERT INTO ${table} VALUES
    (0, '0', '31158906-6e3d-4410-8a2d-563f35e70b25', 10, TRUE),
    (1, '31158906-6e3d-4410-8a2d-563f35e70b25', '11111111-1111-1111-1111-111111111111', 20, FALSE),
    (2, 'abc', '00000000-0000-0000-0000-000000000000', 30, TRUE),
    (3, '2', '22222222-2222-2222-2222-222222222222', 0, FALSE),
    (4, NULL, NULL, NULL, NULL)`)
  try {
    const desc = await engine.describe(table)
    const types = new Map(desc.map((c) => [c.name, c.type]))
    assert.equal(types.get('uid'), 'UUID', 'uid 应为 UUID 类型')
    assert.equal(types.get('id'), 'VARCHAR')
    const allowed = new Set(desc.map((c) => c.name))
    const rows = await engine.run(
      `SELECT idx, id, CAST(uid AS VARCHAR) AS uid, pop, flag FROM ${table} ORDER BY idx`,
    )
    const evalRows = rows.map((r) => ({
      idx: Number(r.idx),
      id: r.id == null ? null : String(r.id),
      uid: r.uid == null ? null : String(r.uid),
      pop: r.pop == null ? null : Number(r.pop),
      flag: r.flag == null ? null : Boolean(r.flag),
    }))
    const exprs = [
      'id <> 0', 'id = 0', '0 <> id', "id <> '0'", "id = 'abc'",
      "id IN (0, 2, 'abc')", "id NOT IN (0, 2, 'abc')",
      'id IN (0, 2)', 'id NOT IN (0, 2)',
      'id BETWEEN 0 AND 2', 'id NOT BETWEEN 0 AND 2',
      'uid <> 0', 'uid = 0', "uid <> '31158906-6e3d-4410-8a2d-563f35e70b25'",
      "pop > '25'", "pop <= '10'", 'pop = 20', 'flag = TRUE',
      'id <> 0 AND pop >= 20', 'NOT (id = 0)', '(id = 0 OR pop = 20)',
    ]
    for (const expr of exprs) {
      const ast = parseWhereExpr(expr)
      const sql = compileWhereToDuckSql(ast, allowed, types)
      const got = (await engine.run(`SELECT idx FROM ${table} WHERE ${sql} ORDER BY idx`))
        .map((r) => Number(r.idx))
      const want = evalRows
        .filter((r) => evaluateWhereExpr(ast, { id: r.id, uid: r.uid, pop: r.pop, flag: r.flag }))
        .map((r) => r.idx)
      assert.deepEqual(got, want, `表达式 ${expr} 的 DuckDB 结果应与内存求值一致：${sql}`)
    }

    // 典型报错用例：id 列为 VARCHAR/UUID 时 "id" <> 0 不再直接隐式转换
    const safeSql = compileWhereToDuckSql(parseWhereExpr('id <> 0'), allowed, types)
    assert.match(safeSql, /TRY_CAST/)
    assert.ok(!/\("id" <> 0\)/.test(safeSql), '带类型时不应再生成裸比较')

    // 不传列类型时保持历史输出不变（兼容既有调用方）
    assert.equal(compileWhereToDuckSql(parseWhereExpr('id <> 0'), allowed), '("id" <> 0)')
  } finally {
    await engine.dropTable(table)
  }
})

// =========================================================================
// 2. 未物化 DuckDB 图层：完整读取（渲染 / 属性分页 / 单行 / 选中 / 导出）
// =========================================================================

/** mockRes 专用：读取任意响应（JSON 或二进制下载文本）。 */
async function callRaw(handler, { body, path, state, sessionId = 'sess-duck-export' }) {
  const res = mockRes()
  await handler(mockReq(body), res, new URL(`http://localhost${path}`), path.split('?')[0], sessionId, state, api)
  await res.text()
  return res
}

test('未物化 DuckDB 图层（全量在 duckTable）：渲染、属性分页、选中集分页、单行回查与导出都返回完整数据而非预览抽样', async () => {
  const engine = getDuckDb()
  const table = uniq('layer_full')
  await engine.exec(
    `CREATE TABLE ${table} (__rid BIGINT, id VARCHAR, name VARCHAR, pop INTEGER, lon DOUBLE, lat DOUBLE)`,
  )
  await engine.exec(`INSERT INTO ${table} VALUES
    (0, '0', 'p0', 10, 113.00, 23.00),
    (1, '31158906-6e3d-4410-8a2d-563f35e70b25', 'p1', 20, 113.10, 23.10),
    (2, 'abc', 'p2', 30, 113.20, 23.20),
    (3, '2', 'p3', 40, 113.30, 23.30),
    (4, NULL, 'p4', 50, 113.40, 23.40),
    (5, '0', 'p5', 60, 113.50, 23.50),
    (6, '6', 'p6', 0, 113.60, 23.60),
    (7, '7', 'p7', 70, 113.70, 23.70),
    (8, '8', 'p8', 80, 113.80, 23.80),
    (9, '9', 'p9', 90, 113.90, 23.90)`)
  const state = emptyWebgisState()
  const layer = makeResultLayer({
    id: 'strlayer',
    name: '字符串 ID 图层',
    // 仅保留 2 行预览抽样，模拟未物化 DuckDB 图层的真实形态（totalCount=10）
    geojson: {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [113.0, 23.0] }, properties: { id: '0', name: 'p0', pop: 10, lon: 113, lat: 23 } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [113.1, 23.1] }, properties: { id: '31158906-6e3d-4410-8a2d-563f35e70b25', name: 'p1', pop: 20, lon: 113.1, lat: 23.1 } },
      ],
    },
    source: 'geoparquet-zero-copy',
    duckTable: table,
    duckCoords: { lon: 'lon', lat: 'lat' },
    totalCount: 10,
    materialized: false,
  })
  layer.featureCount = 10
  state.layers = [layer]
  try {
    // ---- 渲染轻量层：全量 10 行（而非 2 行抽样），__i = __rid，投影字段 + __layer ----
    const render = await callRoute(handleLayerRender, {
      path: '/webgis/layer-render?id=strlayer&labelField=name&fields=pop', state,
    })
    assert.equal(render.status, 200)
    assert.equal(render.body.features.length, 10, '地图渲染应读取 DuckDB 全量 10 行')
    assert.deepEqual(
      render.body.features.map((f) => f.properties.__i).sort((a, b) => a - b),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    )
    const r7 = render.body.features.find((f) => f.properties.__i === 7)
    assert.equal(r7.properties.__layer, 'strlayer')
    assert.equal(r7.properties.name, 'p7')
    assert.equal(r7.properties.pop, 70)
    assert.ok(!('__rid' in r7.properties), '渲染要素不应泄漏内部 __rid 字段')
    assert.ok(Math.abs(r7.geometry.coordinates[0] - 113.7) < 1e-6)
    assert.ok(Math.abs(r7.geometry.coordinates[1] - 23.7) < 1e-6)

    // ---- gis-result：全量 10 行 + __i / __layer ----
    const gis = await callRoute(handleGisResult, { path: '/webgis/gis-result?id=strlayer', state })
    assert.equal(gis.status, 200)
    assert.equal(gis.body.features.length, 10, 'gis-result 应读取 DuckDB 全量 10 行')
    const g7 = gis.body.features.find((f) => f.properties.__i === 7)
    assert.equal(g7.properties.__layer, 'strlayer')
    assert.equal(g7.properties.name, 'p7')
    assert.equal(g7.properties.id, '7')
    assert.ok(!('__rid' in g7.properties))

    // ---- 定义查询使用跨类型比较（VARCHAR id <> 0）：不报 Conversion Error，且只返回匹配行 ----
    layer.where = 'id <> 0'
    assert.doesNotThrow(() => compileWhereToDuckSql(parseWhereExpr('id <> 0'), new Set(['id', 'name', 'pop', 'lon', 'lat'])))
    const expectedRids = [1, 2, 3, 6, 7, 8, 9] // 排除 id='0'（0/5）与 id=NULL（4）
    const renderFiltered = await callRoute(handleLayerRender, { path: '/webgis/layer-render?id=strlayer&fields=name,pop', state })
    assert.equal(renderFiltered.status, 200)
    assert.deepEqual(renderFiltered.body.features.map((f) => f.properties.__i), expectedRids)
    const gisFiltered = await callRoute(handleGisResult, { path: '/webgis/gis-result?id=strlayer', state })
    assert.equal(gisFiltered.status, 200)
    assert.deepEqual(gisFiltered.body.features.map((f) => f.properties.__i), expectedRids)
    layer.where = undefined

    // ---- 属性表分页：total 为全量 10，keys 不含 __rid，行带 __rid 便于回查 ----
    const page = await callRoute(handleLayerAttrs, { path: '/webgis/layer-attrs?id=strlayer&offset=4&limit=3', state })
    assert.equal(page.status, 200)
    assert.equal(page.body.total, 10)
    assert.equal(page.body.offset, 4)
    assert.equal(page.body.limit, 3)
    assert.equal(page.body.rows.length, 3)
    assert.deepEqual(page.body.rows.map((r) => r.__rid), [4, 5, 6])
    assert.deepEqual(page.body.rows.map((r) => r.name), ['p4', 'p5', 'p6'])
    assert.ok(page.body.keys.includes('name'))
    assert.ok(page.body.keys.includes('pop'))
    assert.ok(!page.body.keys.includes('__rid'))
    const clamped = await callRoute(handleLayerAttrs, { path: '/webgis/layer-attrs?id=strlayer&offset=0&limit=99999', state })
    assert.equal(clamped.status, 200)
    assert.equal(clamped.body.limit, 500, '单页上限应钳制为 500')
    assert.equal(clamped.body.rows.length, 10)

    // 定义查询过滤后的属性表总数（id <> 0 → 7 行）
    layer.where = 'id <> 0'
    const pageFiltered = await callRoute(handleLayerAttrs, { path: '/webgis/layer-attrs?id=strlayer&offset=0&limit=200', state })
    assert.equal(pageFiltered.status, 200)
    assert.equal(pageFiltered.body.total, 7)
    assert.deepEqual(pageFiltered.body.rows.map((r) => r.__rid), expectedRids)
    layer.where = undefined

    // rows= 按 __rid 取行（聚合气泡 / 行回查）
    const byRids = await callRoute(handleLayerAttrs, { path: '/webgis/layer-attrs?id=strlayer&rows=9,2,2,99', state })
    assert.equal(byRids.status, 200)
    assert.equal(byRids.body.total, 4)
    assert.deepEqual(byRids.body.rows.map((r) => r.__rid), [2, 9])
    assert.deepEqual(byRids.body.rows.map((r) => r.name), ['p2', 'p9'])

    // 单行回查 /webgis/layer-row：row 为 __rid
    const row = await callRoute(handleLayerRow, { path: '/webgis/layer-row?id=strlayer&row=7', state })
    assert.equal(row.status, 200)
    assert.equal(row.body.attrs.name, 'p7')
    assert.equal(row.body.attrs.pop, 70)
    const missingRow = await callRoute(handleLayerRow, { path: '/webgis/layer-row?id=strlayer&row=999', state })
    assert.equal(missingRow.status, 400)

    // ---- 按属性选择 id <> 0：不报错，命中 7 行并登记服务端选中令牌 ----
    const sel = await callRoute(handleSelectAttr, {
      body: { layerId: 'strlayer', where: 'id <> 0', selectionType: 'new' },
      path: '/webgis/select-attr', state,
    })
    assert.equal(sel.status, 200, JSON.stringify(sel.body))
    assert.deepEqual(sel.body.rids, expectedRids)
    assert.equal(sel.body.totalCount, 7)
    assert.equal(sel.body.previewFeatures.length, 7)
    assert.ok(typeof sel.body.serverSelectionId === 'string' && sel.body.serverSelectionId.length > 0)

    // 选中集按 selectionId 分页读取（支持 2 万+ 全量翻页）
    const selPage = await callRoute(handleLayerAttrs, {
      path: `/webgis/layer-attrs?id=strlayer&selectionId=${encodeURIComponent(sel.body.serverSelectionId)}&offset=2&limit=2`, state,
    })
    assert.equal(selPage.status, 200)
    assert.equal(selPage.body.total, 7)
    assert.deepEqual(selPage.body.rows.map((r) => r.__rid), [3, 6])
    const otherLayer = makeResultLayer({
      id: 'other', name: '另一图层', geojson: { type: 'FeatureCollection', features: [] },
      source: 'import', duckTable: table, duckCoords: { lon: 'lon', lat: 'lat' }, totalCount: 10, materialized: false,
    })
    state.layers.push(otherLayer)
    const selWrongLayer = await callRoute(handleLayerAttrs, {
      path: `/webgis/layer-attrs?id=other&selectionId=${encodeURIComponent(sel.body.serverSelectionId)}`, state,
    })
    assert.equal(selWrongLayer.status, 404, '跨图层的选中令牌应被拒绝')

    // ---- 图层导出（POST /webgis/export-layer）：全量 10 行（而非 2 行抽样） ----
    const expAll = await callRoute(handleExportLayer, {
      body: { id: 'strlayer', format: 'geojson' }, path: '/webgis/export-layer', state,
    })
    assert.equal(expAll.status, 200)
    assert.equal(expAll.body.featureCount, 10)
    const expAllFc = JSON.parse(Buffer.from(expAll.body.base64, 'base64').toString('utf8'))
    assert.equal(expAllFc.features.length, 10)
    assert.deepEqual(expAllFc.features.map((f) => f.properties.name), ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'])
    assert.ok(!('__rid' in expAllFc.features[0].properties), '导出要素不应包含内部 __rid')

    // 仅导出选中：rids
    const expRids = await callRoute(handleExportLayer, {
      body: { id: 'strlayer', format: 'geojson', onlySelected: true, rids: [9, 2] },
      path: '/webgis/export-layer', state,
    })
    assert.equal(expRids.status, 200)
    assert.equal(expRids.body.featureCount, 2)
    const expRidsFc = JSON.parse(Buffer.from(expRids.body.base64, 'base64').toString('utf8'))
    assert.deepEqual(expRidsFc.features.map((f) => f.properties.name), ['p2', 'p9'])

    // 仅导出选中：服务端选择令牌
    const expToken = await callRoute(handleExportLayer, {
      body: { id: 'strlayer', format: 'csv', onlySelected: true, serverSelectionId: sel.body.serverSelectionId },
      path: '/webgis/export-layer', state,
    })
    assert.equal(expToken.status, 200)
    assert.equal(expToken.body.featureCount, 7)
    const csvLines = Buffer.from(expToken.body.base64, 'base64').toString('utf8').trim().split('\n')
    assert.equal(csvLines.length, 8, 'CSV 应含表头 + 7 行选中要素')
    assert.match(csvLines[0], /name/)
    assert.ok(!csvLines[0].includes('__rid'), 'CSV 表头不应包含内部 __rid')

    // 仅导出选中 + 定义查询：只导出同时满足定义查询的选中要素
    layer.where = 'pop >= 70'
    const expFilteredSel = await callRoute(handleExportLayer, {
      body: { id: 'strlayer', format: 'geojson', onlySelected: true, rids: [7, 8, 9, 2] },
      path: '/webgis/export-layer', state,
    })
    assert.equal(expFilteredSel.status, 200)
    assert.equal(expFilteredSel.body.featureCount, 3)
    const expFilteredFc = JSON.parse(Buffer.from(expFilteredSel.body.base64, 'base64').toString('utf8'))
    assert.deepEqual(expFilteredFc.features.map((f) => f.properties.name), ['p7', 'p8', 'p9'])
    layer.where = undefined

    // ---- GET /webgis/export：全量 + 定义查询 ----
    const getAll = await callRaw(handleExport, { path: '/webgis/export?id=strlayer&format=geojson', state })
    assert.equal(getAll.status, 200)
    const getFc = JSON.parse(getAll.rawBody)
    assert.equal(getFc.features.length, 10)
    const getCsv = await callRaw(handleExport, { path: '/webgis/export?id=strlayer&format=csv', state })
    assert.equal(getCsv.status, 200)
    assert.equal(getCsv.rawBody.trim().split('\n').length, 11)
    layer.where = 'pop >= 70'
    const getFiltered = await callRaw(handleExport, { path: '/webgis/export?id=strlayer&format=geojson', state })
    assert.equal(getFiltered.status, 200)
    assert.equal(JSON.parse(getFiltered.rawBody).features.length, 3)
    layer.where = undefined
  } finally {
    await engine.dropTable(table)
  }
})

test('未物化 DuckDB 几何列图层（GEOMETRY）：全量渲染/属性/选中/导出按定义查询过滤，且支持 9k 级完整读取', async () => {
  const engine = getDuckDb()
  const total = 60
  const fc = {
    type: 'FeatureCollection',
    features: Array.from({ length: total }, (_, i) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [113 + i * 0.005, 23 + i * 0.005] },
      properties: { name: `pt-${i}`, pop: i * 10, kind: i % 2 === 0 ? 'even' : 'odd' },
    })),
  }
  const big = await ingestBigGeojson(fc, engine, 1)
  assert.ok(big?.duckTable && big.duckGeom, '应灌入带 GEOMETRY 列的 DuckDB 表')
  const state = emptyWebgisState()
  const sample = big.geojson.features.slice(0, 5)
  const layer = makeResultLayer({
    id: 'geomlayer',
    name: '几何列大图层',
    geojson: { type: 'FeatureCollection', features: sample },
    source: 'geoparquet-zero-copy',
    duckTable: big.duckTable,
    duckGeom: big.duckGeom,
    totalCount: total,
    materialized: false,
  })
  layer.totalCount = total
  layer.featureCount = total
  state.layers = [layer]
  try {
    // 全量渲染 60 行（不是 5 行抽样），字段投影与 __i/__layer 正确
    const render = await callRoute(handleLayerRender, {
      path: '/webgis/layer-render?id=geomlayer&labelField=name&fields=pop', state,
    })
    assert.equal(render.status, 200)
    assert.equal(render.body.features.length, total)
    const f17 = render.body.features.find((f) => f.properties.__i === 17)
    assert.ok(f17, '应可按 __rid=17 找到全量要素')
    assert.equal(f17.properties.name, 'pt-17')
    assert.equal(f17.properties.pop, 170)
    assert.equal(f17.properties.__layer, 'geomlayer')
    assert.equal(f17.geometry.type, 'Point')

    // gis-result 全量
    const gis = await callRoute(handleGisResult, { path: '/webgis/gis-result?id=geomlayer', state })
    assert.equal(gis.status, 200)
    assert.equal(gis.body.features.length, total)
    assert.ok(gis.body.features.every((f) => typeof f.properties.__i === 'number'))

    // 属性表分页 + keys 排除几何列
    const attrs = await callRoute(handleLayerAttrs, { path: '/webgis/layer-attrs?id=geomlayer&offset=55&limit=10', state })
    assert.equal(attrs.status, 200)
    assert.equal(attrs.body.total, total)
    assert.deepEqual(attrs.body.rows.map((r) => r.__rid), [55, 56, 57, 58, 59])
    assert.ok(attrs.body.keys.includes('name'))
    assert.ok(!attrs.body.keys.includes('geom'))
    assert.ok(!attrs.body.keys.includes('__rid'))

    // 定义查询（数值列与字符串字面量跨类型比较）：pop > '450' → 150? 150? 450? pop= i*10 → i>45 → 46..59 = 14 行
    layer.where = "pop > '450'"
    const filtered = await callRoute(handleLayerRender, { path: '/webgis/layer-render?id=geomlayer', state })
    assert.equal(filtered.status, 200)
    assert.equal(filtered.body.features.length, 14)
    assert.deepEqual(filtered.body.features.map((f) => f.properties.__i), Array.from({ length: 14 }, (_, i) => 46 + i))
    const filteredAttrs = await callRoute(handleLayerAttrs, { path: '/webgis/layer-attrs?id=geomlayer&offset=0&limit=200', state })
    assert.equal(filteredAttrs.status, 200)
    assert.equal(filteredAttrs.body.total, 14)
    const filteredExport = await callRoute(handleExportLayer, {
      body: { id: 'geomlayer', format: 'geojson' }, path: '/webgis/export-layer', state,
    })
    assert.equal(filteredExport.status, 200)
    assert.equal(filteredExport.body.featureCount, 14)
    layer.where = undefined

    // 选区：id 列不存在但 name 字段的跨类型比较（name <> 0 在文本列上按字典序，不抛错）
    const sel = await callRoute(handleSelectAttr, {
      body: { layerId: 'geomlayer', where: "pop >= 550", selectionType: 'new' },
      path: '/webgis/select-attr', state,
    })
    assert.equal(sel.status, 200)
    assert.deepEqual(sel.body.rids, [55, 56, 57, 58, 59])

    // 导出全量 60 行
    const exp = await callRoute(handleExportLayer, {
      body: { id: 'geomlayer', format: 'geojson' }, path: '/webgis/export-layer', state,
    })
    assert.equal(exp.status, 200)
    assert.equal(exp.body.featureCount, total)
    const expFc = JSON.parse(Buffer.from(exp.body.base64, 'base64').toString('utf8'))
    assert.equal(expFc.features.length, total)
    assert.equal(expFc.features[0].geometry.type, 'Point')
    assert.equal(expFc.features[0].properties.name, 'pt-0')

    // 仅导出选中（令牌）
    const expSel = await callRoute(handleExportLayer, {
      body: { id: 'geomlayer', format: 'geojson', onlySelected: true, serverSelectionId: sel.body.serverSelectionId },
      path: '/webgis/export-layer', state,
    })
    assert.equal(expSel.status, 200)
    assert.equal(expSel.body.featureCount, 5)
    const expSelFc = JSON.parse(Buffer.from(expSel.body.base64, 'base64').toString('utf8'))
    assert.deepEqual(expSelFc.features.map((f) => f.properties.name), ['pt-55', 'pt-56', 'pt-57', 'pt-58', 'pt-59'])
  } finally {
    await engine.dropTable(big.duckTable)
  }
})

test('Agent 工具 webgis_export_layer：未物化 DuckDB 图层导出全量数据并遵循定义查询', async () => {
  const engine = getDuckDb()
  const table = uniq('layer_tool')
  await engine.exec(`CREATE TABLE ${table} (__rid BIGINT, name VARCHAR, pop INTEGER, lon DOUBLE, lat DOUBLE)`)
  await engine.exec(`INSERT INTO ${table} VALUES
    (0, 'a', 10, 113.0, 23.0), (1, 'b', 20, 113.1, 23.1),
    (2, 'c', 30, 113.2, 23.2), (3, 'd', 40, 113.3, 23.3),
    (4, 'e', 50, 113.4, 23.4), (5, 'f', 60, 113.5, 23.5)`)
  const state = emptyWebgisState()
  const layer = makeResultLayer({
    id: 'tool_layer',
    name: '工具导出图层',
    // 抽样预览只有 2 行，全量 6 行在 DuckDB 表
    geojson: {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [113.0, 23.0] }, properties: { name: 'a', pop: 10 } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [113.1, 23.1] }, properties: { name: 'b', pop: 20 } },
      ],
    },
    source: 'geoparquet-zero-copy',
    duckTable: table,
    duckCoords: { lon: 'lon', lat: 'lat' },
    totalCount: 6,
    materialized: false,
  })
  layer.featureCount = 6
  state.layers = [layer]
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-export-tool-'))
  try {
    const host = { tools: new InMemoryCoreToolRegistrar(), runtime: {} }
    const sess = makeSessionResolver(engine, () => state)
    registerLayerFilterTools(host, { ctx: host, engine, sess })
    const outPath = join(dir, 'full.geojson')
    const res = await host.tools.invoke(
      'webgis_export_layer',
      { layer: 'tool_layer', format: 'geojson', path: outPath },
      { agent: { id: 'sess-tool' } },
    )
    assert.equal(res.ok, true)
    assert.equal(res.featureCount, 6, '工具应导出 DuckDB 全量 6 行而非 2 行抽样')
    const fc = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.deepEqual(fc.features.map((f) => f.properties.name), ['a', 'b', 'c', 'd', 'e', 'f'])

    // 定义查询过滤：pop >= '40'（字符串字面量跨类型比较）→ 3 行
    layer.where = "pop >= '40'"
    const filteredPath = join(dir, 'filtered.geojson')
    const resFiltered = await host.tools.invoke(
      'webgis_export_layer',
      { layer: 'tool_layer', format: 'geojson', path: filteredPath },
      { agent: { id: 'sess-tool' } },
    )
    assert.equal(resFiltered.ok, true)
    assert.equal(resFiltered.featureCount, 3)
    const fcFiltered = JSON.parse(readFileSync(filteredPath, 'utf8'))
    assert.deepEqual(fcFiltered.features.map((f) => f.properties.name), ['d', 'e', 'f'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await engine.dropTable(table)
  }
})
