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
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zipSync, strToU8 } from 'fflate'
import { handleLoadLocal, handleLoadMapLocal } from '../dist/routes-layers.js'
import { emptyWebgisState } from '../dist/session-state.js'
import { SessionMessageStore } from '../dist/messages/index.js'
import { mapNameOfProjectFile } from '../dist/rgis-project.js'
import { serializeDmapProject } from '../dist/dmap-project.js'
import { makeResultLayer } from '../dist/geo-processing.js'

function mockReq(bodyObj) {
  const ee = new EventEmitter()
  ee.headers = { 'content-type': 'application/json' }
  ee.destroy = () => {}
  queueMicrotask(() => {
    ee.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'))
    ee.emit('end')
  })
  return ee
}

function mockRes() {
  let resolveDone
  const done = new Promise((r) => { resolveDone = r })
  return {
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
}

function makeApi(messages) {
  return {
    seqs: { importSeq: 0, navigateSeq: 0, basemapSeq: 0, referenceSeq: 0 },
    dropLayerResources: () => {},
    bumpActivateGis: () => {},
    effectiveAmap: () => ({ key: '' }),
    messages,
  }
}

function makeRgisDoc() {
  return {
    format: 2,
    requires: ['project-crs'],
    name: 'h3_like',
    metadata: {
      dsh: {
        basemap: {
          id: 'openfreemap-liberty',
          name: 'OSM Liberty',
          kind: 'style',
          url: 'https://tiles.openfreemap.org/styles/liberty',
          crs: 'WGS84',
        },
        layerGroups: [{ id: 'G1', name: 'G1', collapsed: false, layerNames: ['poly'] }],
      },
    },
    coordinate_system: 'LonLat',
    active_map: 0,
    maps: [{
      name: 'Map',
      layers: [{
        id: 1,
        name: 'poly',
        visible: true,
        dataset: {
          name: 'poly',
          geometry_type: 'Polygon',
          fields: [{ name: 'id', ty: 'Integer', alias: null }],
          features: [{
            id: 1,
            geometry: {
              Polygon: [[
                [{ x: 121.4, y: 31.2 }, { x: 121.5, y: 31.2 }, { x: 121.5, y: 31.3 }, { x: 121.4, y: 31.2 }],
              ]],
            },
            attrs: [{ Int: 7 }],
          }],
        },
        renderer: { Single: { fill: [249, 115, 22, 180], stroke: [162, 75, 14, 255], stroke_width: 1, size: 0, marker: 'Circle' } },
      }],
    }],
  }
}

function makeStyleDoc() {
  return {
    version: 8,
    name: 'Local Style',
    sources: {
      pts: {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [116.3, 39.9] },
            properties: { name: 'A' },
          }],
        },
      },
    },
    layers: [{ id: 'pts-circle', type: 'circle', source: 'pts', paint: { 'circle-color': '#ef4444' } }],
  }
}

test('Load map from local opens non-package RustGIS Format 2 content (.rgis / .rgisx / mislabeled .dmap) in read-only migration mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-load-map-'))
  try {
    const file = join(dir, 'h3_like.rgis')
    const rawDoc = JSON.stringify(makeRgisDoc())
    await writeFile(file, rawDoc, 'utf8')
    assert.equal(mapNameOfProjectFile(file), 'h3_like')

    const state = emptyWebgisState()
    const res = mockRes()
    await handleLoadMapLocal(
      mockReq({ path: file }),
      res,
      new URL('http://localhost/webgis/load-map-local'),
      '/webgis/load-map-local',
      'sess-map',
      state,
      makeApi(new SessionMessageStore()),
    )
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.projectFormat, 'rgis')
    assert.equal(body.readOnlyMigration, true)
    assert.equal(state.layers.length, 1)
    assert.equal(state.projectPath, null)
    assert.equal(state.projectFormat, null)
    assert.ok(Array.isArray(body.notices) && body.notices.some((n) => /\.dmap/.test(String(n))))
    // Original .rgis file must never be overwritten
    assert.equal(await readFile(file, 'utf8'), rawDoc)

    // .rgisx extension is also accepted read-only
    const rgisxFile = join(dir, 'legacy_compat.rgisx')
    await writeFile(rgisxFile, rawDoc, 'utf8')
    const stateX = emptyWebgisState()
    const resX = mockRes()
    await handleLoadMapLocal(
      mockReq({ path: rgisxFile }),
      resX,
      new URL('http://localhost/webgis/load-map-local'),
      '/webgis/load-map-local',
      'sess-map-x',
      stateX,
      makeApi(new SessionMessageStore()),
    )
    const bodyX = await resX.json()
    assert.equal(resX.status, 200)
    assert.equal(bodyX.ok, true)
    assert.equal(bodyX.projectFormat, 'rgis')
    assert.equal(stateX.layers.length, 1)
    assert.equal(stateX.projectPath, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Load map from local opens MapLibre Style v8 .dmap, binds path, and rejects non-map data files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-load-style-'))
  try {
    const styleFile = join(dir, 'local-style.dmap')
    await writeFile(styleFile, JSON.stringify(makeStyleDoc()), 'utf8')
    const state = emptyWebgisState()
    const res = mockRes()
    await handleLoadMapLocal(
      mockReq({ path: styleFile }),
      res,
      new URL('http://localhost/webgis/load-map-local'),
      '/webgis/load-map-local',
      'sess-style',
      state,
      makeApi(new SessionMessageStore()),
    )
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.projectFormat, 'dmap')
    assert.equal(state.layers.length, 1)
    assert.equal(state.layers[0].featureCount, 1)
    assert.equal(state.projectPath, styleFile)
    assert.equal(state.projectFormat, 'dmap')

    // load-local also detects a MapLibre .dmap by content
    const state2 = emptyWebgisState()
    const res2 = mockRes()
    await handleLoadLocal(
      mockReq({ path: styleFile }),
      res2,
      new URL('http://localhost/webgis/load-local'),
      '/webgis/load-local',
      'sess-style-2',
      state2,
      makeApi(new SessionMessageStore()),
    )
    const body2 = await res2.json()
    assert.equal(res2.status, 200)
    assert.equal(body2.projectFormat, 'dmap')
    assert.equal(state2.projectFormat, 'dmap')
    assert.equal(state2.projectPath, styleFile)

    const dataFile = join(dir, 'rows.geojson')
    await writeFile(dataFile, JSON.stringify({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: {} }],
    }), 'utf8')
    const badRes = mockRes()
    await handleLoadMapLocal(
      mockReq({ path: dataFile }),
      badRes,
      new URL('http://localhost/webgis/load-map-local'),
      '/webgis/load-map-local',
      'sess-bad',
      emptyWebgisState(),
      makeApi(new SessionMessageStore()),
    )
    const badBody = await badRes.json()
    assert.equal(badRes.status, 400)
    assert.match(badBody.message, /无法识别地图工程格式/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('load-local opens RustGIS .rgis / mislabeled .dmap and .rgispkg packages read-only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-load-local-'))
  try {
    const file = join(dir, 'mislabeled.dmap')
    await writeFile(file, JSON.stringify(makeRgisDoc()), 'utf8')
    const state = emptyWebgisState()
    const res = mockRes()
    await handleLoadLocal(
      mockReq({ path: file }),
      res,
      new URL('http://localhost/webgis/load-local'),
      '/webgis/load-local',
      'sess-local',
      state,
      makeApi(new SessionMessageStore()),
    )
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.projectFormat, 'rgis')
    assert.equal(body.readOnlyMigration, true)
    assert.equal(state.layers.length, 1)
    assert.equal(state.projectPath, null)

    // .rgispkg remains supported for open (read-only: does not bind projectPath to the package)
    const pkgFile = join(dir, 'compat.rgispkg')
    await writeFile(pkgFile, zipSync({ 'compat.rgis': strToU8(JSON.stringify(makeRgisDoc())) }))
    const statePkg = emptyWebgisState()
    const resPkg = mockRes()
    await handleLoadLocal(
      mockReq({ path: pkgFile }),
      resPkg,
      new URL('http://localhost/webgis/load-local'),
      '/webgis/load-local',
      'sess-rgispkg',
      statePkg,
      makeApi(new SessionMessageStore()),
    )
    const bodyPkg = await resPkg.json()
    assert.equal(resPkg.status, 200)
    assert.equal(bodyPkg.ok, true)
    assert.equal(bodyPkg.projectFormat, 'rgispkg')
    assert.equal(statePkg.layers.length, 1)
    assert.equal(statePkg.projectPath, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('load-map-local opens .dmapkg from path and restores embedded .dmap.logs messages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-load-dmapkg-'))
  try {
    const srcState = emptyWebgisState()
    srcState.layers.push(makeResultLayer({
      id: 'l1',
      name: '点位',
      geojson: {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [120, 30] }, properties: { n: 1 } }],
      },
      source: 'test',
    }))
    const sidecar = JSON.stringify({
      schema: 'duckmap.messages.v1',
      savedAt: new Date().toISOString(),
      projectName: '便携地图',
      entries: [{
        seq: 1,
        ts: Date.now(),
        category: 'info',
        title: '既有日志',
        detail: 'detail',
        source: 'test',
        sourceKind: 'system',
        count: 1,
      }],
      commands: [],
    })
    const out = await serializeDmapProject(srcState, {
      projectName: '便携地图',
      mode: 'dmapkg',
      messagesSidecarText: sidecar,
    })
    const pkgFile = join(dir, '便携地图.dmapkg')
    await writeFile(pkgFile, out.pkgBytes)
    const state = emptyWebgisState()
    const res = mockRes()
    await handleLoadMapLocal(
      mockReq({ path: pkgFile }),
      res,
      new URL('http://localhost/webgis/load-map-local'),
      '/webgis/load-map-local',
      'sess-pkg',
      state,
      makeApi(new SessionMessageStore()),
    )
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.projectFormat, 'dmapkg')
    // .dmapkg is read-only on open: never bind projectPath to the original archive
    assert.equal(state.projectPath, null)
    assert.equal(state.projectFormat, null)
    assert.equal(state.mapName, '便携地图')
    assert.equal(state.layers.length, 1)
    assert.equal(state.layers[0].geojson.features.length, 1)
    assert.equal(body.restoredMessages.status, 'ok')
    assert.equal(body.restoredMessages.entries, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacy .duckmap / .duckmap.zip are rejected with a clear unsupported error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-load-legacy-'))
  try {
    const legacyDmap = join(dir, 'old.duckmap')
    await writeFile(legacyDmap, JSON.stringify(makeStyleDoc()), 'utf8')
    const legacyZip = join(dir, 'old.duckmap.zip')
    await writeFile(legacyZip, zipSync({ 'old.duckmap': strToU8(JSON.stringify(makeStyleDoc())) }))
    const mislabeledZip = join(dir, 'bundle.zip')
    await writeFile(mislabeledZip, zipSync({ 'old.duckmap': strToU8(JSON.stringify(makeStyleDoc())) }))

    for (const [route, handler, path] of [
      ['/webgis/load-map-local', handleLoadMapLocal, legacyDmap],
      ['/webgis/load-map-local', handleLoadMapLocal, legacyZip],
      ['/webgis/load-map-local', handleLoadMapLocal, mislabeledZip],
      ['/webgis/load-local', handleLoadLocal, legacyDmap],
      ['/webgis/load-local', handleLoadLocal, legacyZip],
    ]) {
      const res = mockRes()
      await handler(
        mockReq({ path }),
        res,
        new URL(`http://localhost${route}`),
        route,
        'sess-legacy',
        emptyWebgisState(),
        makeApi(new SessionMessageStore()),
      )
      const body = await res.json()
      assert.equal(res.status, 400, `${route} ${path} should reject legacy format`)
      assert.equal(body.code, 'LEGACY_FORMAT_UNSUPPORTED')
      assert.match(body.message, /\.duckmap/)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('load-map-local rejects .dmap files above the 32 MiB hard cap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-load-32m-'))
  try {
    const file = join(dir, 'huge.dmap')
    await writeFile(file, '{}', 'utf8')
    await truncate(file, 33 * 1024 * 1024)
    const res = mockRes()
    await handleLoadMapLocal(
      mockReq({ path: file }),
      res,
      new URL('http://localhost/webgis/load-map-local'),
      '/webgis/load-map-local',
      'sess-huge',
      emptyWebgisState(),
      makeApi(new SessionMessageStore()),
    )
    const body = await res.json()
    assert.equal(res.status, 400)
    assert.equal(body.code, 'DMAP_FILE_TOO_LARGE')
    assert.match(body.message, /32 MiB/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
