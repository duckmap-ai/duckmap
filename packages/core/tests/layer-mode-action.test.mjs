/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * 图层面板「展示方式」HTTP action（set-mode）回归测试。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { makeResultLayer } from '../dist/geo-processing.js'
import { handleLayerAction } from '../dist/routes-layers.js'
import { emptyWebgisState } from '../dist/session-state.js'

function mockReq(bodyObj) {
  const ee = new EventEmitter()
  ee.headers = {}
  ee.destroy = () => {}
  const payload = bodyObj === undefined ? '' : JSON.stringify(bodyObj)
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
  }
  return res
}

const api = () => ({
  ctx: { get: () => undefined, logger: { info: () => {}, warn: () => {} } },
  seqs: { pickSeq: 0, importSeq: 0, exportSeq: 0, navigateSeq: 0, basemapSeq: 0, referenceSeq: 0 },
  bumpActivateGis: () => {},
})

async function callAction(body, state) {
  const res = mockRes()
  const path = '/webgis/layer-action'
  await handleLayerAction(
    mockReq(body),
    res,
    new URL(`http://localhost${path}`),
    path,
    'sess-mode',
    state,
    api(),
  )
  const responseBody = await res.json()
  return { status: res.status, body: responseBody }
}

const pt = (lon, lat) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [lon, lat] },
  properties: {},
})
const line = {
  type: 'Feature',
  geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] },
  properties: { o: 'a', d: 'b' },
}
const poly = {
  type: 'Feature',
  geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
  properties: {},
}

function makeState() {
  const state = emptyWebgisState()
  state.layers = [
    makeResultLayer({ id: 'pts', name: '点', source: 'import', geojson: { type: 'FeatureCollection', features: [pt(0, 0)] } }),
    makeResultLayer({ id: 'lines', name: '线', source: 'import', geojson: { type: 'FeatureCollection', features: [line] } }),
    makeResultLayer({ id: 'polys', name: '面', source: 'import', geojson: { type: 'FeatureCollection', features: [poly] } }),
  ]
  return state
}

test('set-mode：点/线/面按几何类型切换，返回 mode 与 modeParams', async () => {
  const state = makeState()

  const pointRes = await callAction({ id: 'pts', action: 'set-mode', mode: 'hex' }, state)
  assert.equal(pointRes.status, 200)
  assert.equal(pointRes.body.ok, true)
  assert.equal(pointRes.body.mode, 'hex')
  assert.equal(state.layers.find((l) => l.id === 'pts').mode, 'hex')

  // 线 → OD 弧线（一键出弧线场景） / Line -> OD arc (one-click arc workflow)
  const arcRes = await callAction(
    { id: 'lines', action: 'set-mode', mode: 'arc', modeParams: { width: 4, greatCircle: 1, flow: true } },
    state,
  )
  assert.equal(arcRes.status, 200)
  assert.equal(state.layers.find((l) => l.id === 'lines').mode, 'arc')
  assert.deepEqual(state.layers.find((l) => l.id === 'lines').modeParams, {
    width: 4,
    greatCircle: 1,
    flow: 1,
  })

  const wallRes = await callAction({ id: 'polys', action: 'set-mode', mode: 'wall' }, state)
  assert.equal(wallRes.status, 200)
  assert.equal(state.layers.find((l) => l.id === 'polys').mode, 'wall')
})

test('set-mode：参数白名单过滤 + 范围钳制；未知参数忽略', async () => {
  const state = makeState()
  const res = await callAction({
    id: 'lines',
    action: 'set-mode',
    mode: 'trips',
    modeParams: {
      width: 999,
      speed: -5,
      trail: '2500',
      fadeTrail: false,
      basePath: true,
      radius: 100,
      unknown: 42,
    },
  }, state)
  assert.equal(res.status, 200)
  const params = state.layers.find((l) => l.id === 'lines').modeParams
  assert.deepEqual(params, {
    width: 50,
    speed: 0.001,
    trail: 2500,
    fadeTrail: 0,
    basePath: 1,
  })
})

test('set-mode：传入 modeParams 时整体替换；省略时保留原参数；空对象清除参数', async () => {
  const state = makeState()
  const layer = state.layers.find((l) => l.id === 'lines')

  await callAction({ id: 'lines', action: 'set-mode', mode: 'arc', modeParams: { width: 3, flow: 1 } }, state)
  assert.deepEqual(layer.modeParams, { width: 3, flow: 1 })

  await callAction({ id: 'lines', action: 'set-mode', mode: 'arc', modeParams: { width: 5 } }, state)
  assert.deepEqual(layer.modeParams, { width: 5 })

  // 省略 modeParams：保留既有参数 / Omitting modeParams keeps existing params
  await callAction({ id: 'lines', action: 'set-mode', mode: 'trips' }, state)
  assert.equal(layer.mode, 'trips')
  assert.deepEqual(layer.modeParams, { width: 5 })

  await callAction({ id: 'lines', action: 'set-mode', mode: 'trips', modeParams: {} }, state)
  assert.equal(layer.modeParams, undefined)
  assert.equal('modeParams' in layer, false)
})

test('set-mode：几何不匹配返回 400 且不改动图层；非法 mode / 参数 / 瓦片图层返回 400', async () => {
  const state = makeState()
  const pointLayer = state.layers.find((l) => l.id === 'pts')

  const mismatch = await callAction({ id: 'pts', action: 'set-mode', mode: 'arc' }, state)
  assert.equal(mismatch.status, 400)
  assert.equal(pointLayer.mode, 'points')
  assert.equal(pointLayer.modeParams, undefined)

  const badMode = await callAction({ id: 'pts', action: 'set-mode', mode: 'tile3d' }, state)
  assert.equal(badMode.status, 400)

  const badParams = await callAction(
    { id: 'pts', action: 'set-mode', mode: 'radial', modeParams: { radius: 'abc' } },
    state,
  )
  assert.equal(badParams.status, 400)
  assert.equal(pointLayer.mode, 'points')

  const notObject = await callAction(
    { id: 'pts', action: 'set-mode', mode: 'radial', modeParams: [1, 2] },
    state,
  )
  assert.equal(notObject.status, 400)

  pointLayer.mode = 'tile3d'
  const tileReject = await callAction({ id: 'pts', action: 'set-mode', mode: 'points' }, state)
  assert.equal(tileReject.status, 400)
  assert.equal(pointLayer.mode, 'tile3d')
})
