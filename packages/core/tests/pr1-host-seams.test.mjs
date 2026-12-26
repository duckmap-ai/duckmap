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
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createDuckMapApp,
  createStandaloneRuntime,
  MemoryCredentialStore,
  resolveAllowlistedAssetPath,
  startStandaloneDuckMapServer,
} from '../dist/index.js'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('enablePixelTools defaults to false and registers webgis_project/webgis_unproject only when explicitly enabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-pr1-pixel-'))
  try {
    const defaultApp = createDuckMapApp({
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
    })
    assert.equal(defaultApp.tools.has('webgis_project'), false)
    assert.equal(defaultApp.tools.has('webgis_unproject'), false)
    assert.equal(defaultApp.tools.has('webgis_navigate'), true)
    assert.equal(defaultApp.tools.has('webgis_get_pick'), true)
    assert.equal(defaultApp.tools.has('webgis_export_map'), true)
    assert.equal(defaultApp.tools.has('webgis_get_export_map'), true)
    await defaultApp.dispose()

    const enabledApp = createDuckMapApp({
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
      enablePixelTools: true,
    })
    assert.equal(enabledApp.tools.has('webgis_project'), true)
    assert.equal(enabledApp.tools.has('webgis_unproject'), true)
    await enabledApp.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('4 cross-host interaction tools (navigate, get_pick, export_map, get_export_map) and HostRuntime.vision delegation work end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-pr1-tools-'))
  let visionCalls = 0
  let supportsImages = false
  const runtime = createStandaloneRuntime({
    dataDir: dir,
    workdir: dir,
    vision: {
      async hostSupportsToolImages(_sessionId, exec) {
        return supportsImages || exec?.agent?.options?.model === 'vision-model'
      },
      async analyzeImageWithProvider(provider, model, ref, prompt) {
        visionCalls += 1
        assert.equal(provider, 'dsh-native')
        assert.equal(model, 'qwen-vl')
        assert.ok(ref.attachmentId)
        assert.ok(prompt.length > 0)
        return 'Delegated native vision analysis: Shanghai Bund'
      },
    },
  })
  const app = createDuckMapApp({
    runtime,
    config: {
      vision: { provider: 'dsh-native', model: 'qwen-vl' },
    },
  })

  try {
    const sid = 'sess-interact'
    // 1. webgis_navigate supports both longitude/latitude and lng/lat
    const nav1 = await app.tools.invoke(
      'webgis_navigate',
      { longitude: 121.49, latitude: 31.24, zoom: 13 },
      { agent: { id: sid } },
    )
    assert.equal(nav1.ok, true)
    assert.equal(nav1.longitude, 121.49)
    assert.equal(nav1.latitude, 31.24)
    assert.equal(nav1.zoom, 13)

    const nav2 = await app.tools.invoke(
      'webgis_navigate',
      { lng: 116.4, lat: 39.9, zoom: 10 },
      { agent: { id: sid } },
    )
    assert.equal(nav2.ok, true)
    assert.equal(nav2.longitude, 116.4)
    assert.equal(nav2.latitude, 39.9)

    const badNav = await app.tools.invoke(
      'webgis_navigate',
      { longitude: 999, latitude: 0 },
      { agent: { id: sid } },
    )
    assert.equal(badNav.ok, false)

    // 2. Seed a pick with screenshot -> webgis_get_pick delegates to vision when main model is text-only
    const st = app.routeApi.stateFor(sid)
    const delivered = await runtime.workspace.deliverExportImage(
      sid,
      Buffer.from(TINY_PNG_BASE64, 'base64'),
      { width: 800, height: 600, mimeType: 'image/png', title: 'pick-shot' },
    )
    st.pick = {
      id: 7,
      lng: 121.49,
      lat: 31.24,
      features: [{ name: 'The Bund' }],
      screenshot: {
        ref: delivered.ref,
        scale: 1,
        pin: { x: 400, y: 300 },
        pinned: true,
        viewport: { width: 800, height: 600, zoom: 13, bearing: 0, pitch: 0, centerLng: 121.49, centerLat: 31.24 },
      },
    }

    const pickTextModel = await app.tools.invoke('webgis_get_pick', {}, { agent: { id: sid } })
    assert.equal(pickTextModel.ok, true)
    assert.equal(pickTextModel.attachImage, false)
    assert.equal(visionCalls, 1)
    assert.match(pickTextModel.vision, /Shanghai Bund/)

    // When async hostSupportsToolImages returns true via exec.agent.options.model -> attachImage: true and render outputs image block
    const pickVisionModel = await app.tools.invoke(
      'webgis_get_pick',
      {},
      { agent: { id: sid, options: { model: 'vision-model' } } },
    )
    assert.equal(pickVisionModel.ok, true)
    assert.equal(pickVisionModel.attachImage, true)
    const renderedPick = app.tools.get('webgis_get_pick').output.render({}, pickVisionModel)
    assert.ok(Array.isArray(renderedPick))
    assert.equal(renderedPick[0].type, 'image')
    assert.equal(renderedPick[0].source.attachmentId, delivered.ref.attachmentId)

    // 3. webgis_get_export_map before export -> error
    const emptyExp = await app.tools.invoke('webgis_get_export_map', {}, { agent: { id: sid } })
    assert.equal(emptyExp.ok, false)

    // 4. webgis_export_map waits for exportImage completion and webgis_get_export_map retrieves it
    supportsImages = true
    const exportPromise = app.tools.invoke(
      'webgis_export_map',
      { title: 'Shanghai Overview', paper: 'A4', dpi: 150 },
      { agent: { id: sid } },
    )
    // Simulate client completing export for the requested seq
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(st.exportRequest, 'exportRequest should be populated for client')
    const reqSeq = st.exportRequest.seq
    st.exportImage = {
      id: reqSeq,
      ref: delivered.ref,
      width: 1200,
      height: 800,
      title: 'Shanghai Overview',
    }
    const expRes = await exportPromise
    assert.equal(expRes.ok, true)
    assert.equal(expRes.width, 1200)
    assert.equal(expRes.attachImage, true)
    const renderedExp = app.tools.get('webgis_export_map').output.render({}, expRes)
    assert.equal(renderedExp[0].type, 'image')

    const latestExp = await app.tools.invoke('webgis_get_export_map', {}, { agent: { id: sid } })
    assert.equal(latestExp.ok, true)
    assert.equal(latestExp.title, 'Shanghai Overview')
    assert.equal(latestExp.attachImage, true)
  } finally {
    await app.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('assetDirs searches custom dirs before core/assets and blocks path traversal & symlink escape', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-pr1-assets-'))
  const customAssets = join(dir, 'custom-assets')
  const outsideFile = join(dir, 'secret.txt')
  try {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(customAssets, { recursive: true })
    await writeFile(outsideFile, 'TOP_SECRET', 'utf8')
    await writeFile(join(customAssets, 'gis.js'), '// custom gis chunk\n', 'utf8')
    await symlink(outsideFile, join(customAssets, 'deck.js'))

    // Path traversal rejected
    const trav = await resolveAllowlistedAssetPath('../secret.txt', [customAssets])
    assert.equal(trav.status, 'forbidden')

    // Symlink escape rejected
    const escape = await resolveAllowlistedAssetPath('deck.js', [customAssets])
    assert.equal(escape.status, 'forbidden')

    // Custom asset served via HTTP, core fallback asset served, symlink escape returns 403
    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
      assetDirs: [customAssets],
    })
    try {
      const gisRes = await fetch(`${srv.url}/webgis/gis.js`)
      assert.equal(gisRes.status, 200)
      assert.equal(await gisRes.text(), '// custom gis chunk\n')
      const etag = gisRes.headers.get('etag')
      assert.ok(etag)
      const notMod = await fetch(`${srv.url}/webgis/gis.js`, { headers: { 'if-none-match': etag } })
      assert.equal(notMod.status, 304)

      // Core fallback still serves maplibre-gl.css
      const cssRes = await fetch(`${srv.url}/webgis/maplibre-gl.css`)
      assert.equal(cssRes.status, 200)

      // Symlink escape returns 403 and never leaks outside content
      const deckRes = await fetch(`${srv.url}/webgis/deck.js`)
      assert.equal(deckRes.status, 403)
      assert.doesNotMatch(await deckRes.text(), /TOP_SECRET/)
    } finally {
      await srv.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('startup hydratePersistedConfigs migrates legacy plaintext keys to CredentialStore without breaking health/plugins', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-pr1-hydrate-'))
  try {
    await writeFile(join(dir, 'webgis-amap.json'), JSON.stringify({ key: 'amap-legacy-secret-1234' }), 'utf8')
    await writeFile(
      join(dir, 'webgis-tianditu.json'),
      JSON.stringify({ key: 'tdt-legacy-secret-5678', vector: true, imagery: false }),
      'utf8',
    )
    await writeFile(join(dir, 'webgis-carto.json'), JSON.stringify({ key: 'carto-legacy-9999' }), 'utf8')
    await writeFile(
      join(dir, 'webgis-postgis.json'),
      JSON.stringify({ host: '127.0.0.1', port: 5432, database: 'gis', user: 'postgres', password: 'pg-legacy-password' }),
      'utf8',
    )
    await writeFile(
      join(dir, 'webgis-vision.json'),
      JSON.stringify({ provider: 'openai', model: 'gpt-4o-mini' }),
      'utf8',
    )

    const credentials = new MemoryCredentialStore()
    await credentials.set('WEBGIS_CESIUM_ION_TOKEN', 'cesium-token-from-store')
    await writeFile(
      join(dir, 'webgis-tile3d.json'),
      JSON.stringify({ cesiumIonTokenRef: 'WEBGIS_CESIUM_ION_TOKEN' }),
      'utf8',
    )

    const app = createDuckMapApp({
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir, credentials }),
    })
    try {
      // Health workerId & plugins fingerprint available immediately before awaiting configReady
      const health = app.getHealth()
      assert.equal(health.workerId, app.instanceId)
      assert.equal(typeof app.plugins.fingerprint(), 'string')

      await app.configReady

      assert.equal(app.routeApi.effectiveAmap().key, 'amap-legacy-secret-1234')
      assert.equal(app.routeApi.effectiveTianditu().key, 'tdt-legacy-secret-5678')
      assert.equal(app.routeApi.effectiveTianditu().imagery, false)
      assert.equal(app.routeApi.effectiveCarto().key, 'carto-legacy-9999')
      assert.equal(app.routeApi.effectiveTile3D().cesiumIonToken, 'cesium-token-from-store')
      assert.equal(app.routeApi.effectivePostgis().password, 'pg-legacy-password')
      assert.equal(app.routeApi.effectiveVision()?.model, 'gpt-4o-mini')

      // Credentials stored & plaintext scrubbed from disk
      assert.equal(await credentials.get('WEBGIS_AMAP_KEY'), 'amap-legacy-secret-1234')
      assert.equal(await credentials.get('WEBGIS_TIANDITU_KEY'), 'tdt-legacy-secret-5678')
      assert.equal(await credentials.get('WEBGIS_CARTO_KEY'), 'carto-legacy-9999')
      assert.equal(await credentials.get('WEBGIS_POSTGIS_PASSWORD'), 'pg-legacy-password')

      const amapDisk = JSON.parse(await readFile(join(dir, 'webgis-amap.json'), 'utf8'))
      assert.equal(amapDisk.key, undefined)
      assert.equal(amapDisk.keyRef, 'WEBGIS_AMAP_KEY')

      const pgDisk = JSON.parse(await readFile(join(dir, 'webgis-postgis.json'), 'utf8'))
      assert.equal(pgDisk.password, undefined)
      assert.equal(pgDisk.passwordRef, 'WEBGIS_POSTGIS_PASSWORD')
    } finally {
      await app.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('POST /webgis/import accepts .rgis/.rgisx read-only with migration notice while rejecting .duckmap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-pr1-rgis-import-'))
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
  })
  try {
    const rgisDoc = {
      format: 2,
      name: 'Uploaded Rgis',
      requires: [],
      active_map: 0,
      maps: [{
        id: 'm1',
        name: 'Uploaded Map',
        layers: [{
          id: 'l1',
          name: 'Upload Point',
          source_type: 'geojson',
          visible: true,
          data: {
            type: 'FeatureCollection',
            features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [120, 30] }, properties: { k: 1 } }],
          },
        }],
      }],
    }
    const b64 = Buffer.from(JSON.stringify(rgisDoc), 'utf8').toString('base64')
    const okRes = await fetch(`${srv.url}/webgis/import?session=s-rgis`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'old-project.rgisx', data: b64, mode: 'replace' }),
    })
    assert.equal(okRes.status, 200)
    const okBody = await okRes.json()
    assert.equal(okBody.ok, true)
    assert.equal(okBody.projectFormat, 'rgis')
    assert.equal(okBody.readOnlyMigration, true)
    assert.ok(Array.isArray(okBody.notices) && okBody.notices.some((n) => /\.dmap/.test(String(n))))

    // Legacy .duckmap remains rejected
    const badRes = await fetch(`${srv.url}/webgis/import?session=s-rgis`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'old-project.duckmap', data: Buffer.from('{}').toString('base64') }),
    })
    assert.equal(badRes.status, 400)
    const badBody = await badRes.json()
    assert.equal(badBody.code, 'LEGACY_FORMAT_UNSUPPORTED')
  } finally {
    await srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})
