/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  autoSaveWorkspaceMap,
  createStandaloneRuntime,
  listWorkspaceMaps,
  renameWorkspaceMap,
  resolveWorkspaceMapsDir,
  startStandaloneDuckMapServer,
} from '../dist/index.js'
import { emptyWebgisState } from '../dist/session-state.js'
import { makeResultLayer } from '../dist/geo-processing.js'
import { parseDmapProjectFromPath, serializeDmapProject, writeDmapProjectFile } from '../dist/dmap-project.js'
import { messagesSidecarPath, SessionMessageStore } from '../dist/messages/index.js'

function makePointsFc(n) {
  return {
    type: 'FeatureCollection',
    features: Array.from({ length: n }, (_, i) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [121.4 + (i % 100) * 0.001, 31.2 + Math.floor(i / 100) * 0.001] },
      properties: { id: i + 1, label: `Pt-${i + 1}` },
    })),
  }
}

describe('v0.4 Agent workspace auto-save (<workdir>/maps/, 1 map = 1 .dmap, Strategy A)', () => {
  it('enforces strict lazy creation: blank canvas and basemap-only switch create NO file; first layer creates <workdir>/maps/<name>.dmap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-autosave-lazy-'))
    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: join(dir, '.data-dir'), workdir: dir }),
      autoSaveDebounceMs: 40,
    })
    try {
      const mapsDir = resolveWorkspaceMapsDir(dir)
      assert.equal(existsSync(mapsDir), false, 'fresh server must not create maps/ on startup')

      // Switching basemap on an empty canvas MUST NOT trigger lazy creation
      const bmRes = await fetch(`${srv.url}/webgis/basemap?session=s1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'openfreemap-liberty', name: 'OSM Liberty', kind: 'style', crs: 'wgs84' }),
      })
      assert.equal(bmRes.status, 200)
      await new Promise((r) => setTimeout(r, 120))
      const flushEmpty = await srv.app.flushWorkspaceAutoSave('s1')
      assert.equal(flushEmpty.saved, false)
      assert.equal(flushEmpty.reason, 'no-layers')
      assert.equal(existsSync(mapsDir), false, 'basemap-only change must NOT create any .dmap file')

      // Adding the first layer triggers automatic creation in <workdir>/maps/
      const created = await srv.app.tools.invoke(
        'webgis_create_point',
        { name: '上海枢纽', coordinates: [121.47, 31.23] },
        { agent: { id: 's1' } },
      )
      assert.equal(created.ok, true)

      // Wait for debounced auto-save to reach 'saved'
      let stBody = null
      for (let i = 0; i < 40; i++) {
        stBody = await (await fetch(`${srv.url}/webgis/state?session=s1`)).json()
        if (stBody.autoSave?.status === 'saved') break
        await new Promise((r) => setTimeout(r, 30))
      }
      assert.equal(existsSync(mapsDir), true)
      const allEntries = await readdir(mapsDir)
      const visibleEntries = allEntries.filter((e) => !e.startsWith('.'))
      assert.equal(visibleEntries.length, 1, `1 map = 1 visible .dmap file, got ${JSON.stringify(visibleEntries)}`)
      assert.match(visibleEntries[0], /上海枢纽_\d{8}\.dmap$/)

      // Hidden log sidecar exists under maps/.logs/<stem>.messages.json
      const dmapPath = join(mapsDir, visibleEntries[0])
      const sidecar = messagesSidecarPath(dmapPath)
      assert.ok(sidecar && sidecar.includes(`${join('maps', '.logs')}`))
      assert.equal(existsSync(sidecar), true)

      // /webgis/state exposes projectPath and autoSave saved status
      assert.equal(stBody.projectPath, dmapPath)
      assert.equal(stBody.autoSave?.status, 'saved')
      assert.equal(stBody.autoSave?.relativePath, `maps/${visibleEntries[0]}`)
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Strategy A: auto-materializes unbacked memory big layer (>2,000 features) to maps/.data/<name>/ and reopens losslessly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-autosave-strat-a-'))
    try {
      const state = emptyWebgisState()
      const messages = new SessionMessageStore()
      const bigLayer = makeResultLayer({
        id: 'sql_big_1',
        name: 'OD热点派生',
        geojson: makePointsFc(2500),
        source: 'sql',
        color: '#2ed3c6',
      })
      state.layers.push(bigLayer)

      const res = await autoSaveWorkspaceMap(state, {
        workDir: dir,
        sessionId: 'sess-a',
        messages,
        now: new Date('2026-12-22T02:56:00Z'),
      })
      assert.equal(res.saved, true)
      assert.ok(res.projectPath && existsSync(res.projectPath))

      // Verify 1 map = 1 visible .dmap file (hidden .data and .logs are dot-prefixed)
      const mapsDir = resolveWorkspaceMapsDir(dir)
      const visible = (await readdir(mapsDir)).filter((e) => !e.startsWith('.'))
      assert.deepEqual(visible, [`${res.mapName}.dmap`])

      // Verify .dmap references ./.data/<mapName>/...geojson rather than memory-placeholder
      const rawDoc = JSON.parse(await readFile(res.projectPath, 'utf8'))
      const ds = Object.values(rawDoc.metadata.duckmap.datasets)[0]
      assert.equal(ds.kind, 'file')
      assert.match(ds.path, /^\.\/\.data\//)
      assert.equal(ds.totalCount, 2500)

      // Reopen from disk: all 2,500 features are restored losslessly
      const parsed = await parseDmapProjectFromPath(res.projectPath)
      assert.equal(parsed.layers.length, 1)
      assert.equal(parsed.layers[0].geojson.features.length, 2500)

      // Rename map atomically migrates .dmap, .logs, and .data relative links
      const renamed = await renameWorkspaceMap(state, dir, '上海OD全景', { sessionId: 'sess-a', messages })
      assert.equal(renamed.ok, true)
      assert.equal(renamed.mapName, '上海OD全景')
      assert.equal(existsSync(renamed.projectPath), true)
      assert.equal(existsSync(res.projectPath), false)
      assert.equal(existsSync(messagesSidecarPath(renamed.projectPath)), true)

      const parsedAfterRename = await parseDmapProjectFromPath(renamed.projectPath)
      assert.equal(parsedAfterRename.layers.length, 1)
      assert.equal(parsedAfterRename.layers[0].geojson.features.length, 2500)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rebinds auto-save into the current workspace when projectPath belongs to another workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'duckmap-autosave-rebind-'))
    const wsA = join(root, 'workspace-a')
    const wsB = join(root, 'workspace-b')
    try {
      const { mkdir } = await import('node:fs/promises')
      await mkdir(wsA, { recursive: true })
      await mkdir(wsB, { recursive: true })
      const state = emptyWebgisState()
      state.layers.push(makeResultLayer({ id: 'p1', name: '共享点', geojson: makePointsFc(2), source: 'test' }))

      const savedA = await autoSaveWorkspaceMap(state, {
        workDir: wsA,
        sessionId: 'sess-rebind',
        now: new Date('2026-12-22T03:00:00Z'),
      })
      assert.equal(savedA.saved, true)
      assert.ok(state.projectPath?.startsWith(wsA))

      // DSH workspace switch: the same DuckMap session now auto-saves into the new workspace
      const savedB = await autoSaveWorkspaceMap(state, {
        workDir: wsB,
        sessionId: 'sess-rebind',
        now: new Date('2026-12-22T03:01:00Z'),
      })
      assert.equal(savedB.saved, true)
      assert.ok(state.projectPath?.startsWith(wsB), `expected projectPath under wsB, got ${state.projectPath}`)
      assert.equal(existsSync(savedB.projectPath), true)
      assert.equal(state.autoSave?.relativePath?.startsWith('maps/'), true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('HTTP /webgis/workspace-maps supports list, open, rename, new, and read-only .dmapkg import without overwriting package', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-ws-routes-'))
    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: join(dir, '.data-dir'), workdir: dir }),
      autoSaveDebounceMs: 0,
    })
    try {
      // Create map 1 and flush
      await srv.app.tools.invoke('webgis_create_point', { name: 'Alpha', coordinates: [120, 30] }, { agent: { id: 's-ws' } })
      const flush1 = await (await fetch(`${srv.url}/webgis/workspace-maps?session=s-ws`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'flush' }),
      })).json()
      assert.equal(flush1.ok, true)
      assert.equal(flush1.saved, true)
      const map1File = flush1.maps[0].fileName

      // Rename map 1
      const renamed = await (await fetch(`${srv.url}/webgis/workspace-maps?session=s-ws`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'rename', name: '地图一' }),
      })).json()
      assert.equal(renamed.ok, true)
      assert.equal(renamed.mapName, '地图一')
      assert.notEqual(renamed.maps[0].fileName, map1File)

      // New blank canvas creates NO second file until a layer is added
      const blank = await (await fetch(`${srv.url}/webgis/workspace-maps?session=s-ws`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'new' }),
      })).json()
      assert.equal(blank.ok, true)
      assert.equal((await listWorkspaceMaps(dir)).length, 1)

      // Open external .dmapkg -> original archive stays untouched while flush creates workspace .dmap
      const extState = emptyWebgisState()
      extState.layers.push(makeResultLayer({ id: 'e1', name: '外部点', geojson: makePointsFc(3), source: 'test' }))
      const pkg = await serializeDmapProject(extState, { projectName: '同事交付包', mode: 'dmapkg' })
      const pkgPath = join(dir, '同事交付包.dmapkg')
      await writeFile(pkgPath, pkg.pkgBytes)
      const origSize = pkg.pkgBytes.byteLength

      const impRes = await srv.app.tools.invoke('webgis_import_project', { path: pkgPath, mode: 'replace' }, { agent: { id: 's-ws' } })
      assert.equal(impRes.ok, true)
      const flushPkg = await srv.app.flushWorkspaceAutoSave('s-ws')
      assert.equal(flushPkg.saved, true)
      assert.notEqual(flushPkg.projectPath, pkgPath, 'auto-save must NEVER overwrite imported .dmapkg')
      assert.match(flushPkg.relativePath, /^maps\/同事交付包\.dmap$/)
      assert.equal((await readFile(pkgPath)).byteLength, origSize)

      // Open plain .rgis via webgis_import_project in read-only migration mode (never overwrites original .rgis)
      const rgisPath = join(dir, 'legacy.rgis')
      const rgisRaw = JSON.stringify({
        format: 2,
        name: 'Legacy Rgis',
        requires: [],
        active_map: 0,
        maps: [{
          id: 'm1',
          name: 'Legacy Map',
          layers: [{
            id: 'rl1',
            name: '遗留点',
            source_type: 'geojson',
            visible: true,
            data: makePointsFc(2),
          }],
        }],
      })
      await writeFile(rgisPath, rgisRaw, 'utf8')
      const impRgis = await srv.app.tools.invoke('webgis_import_project', { path: rgisPath }, { agent: { id: 's-ws' } })
      assert.equal(impRgis.ok, true)
      assert.ok(Array.isArray(impRgis.notices) && impRgis.notices.some((n) => /\.dmap/.test(String(n))))
      assert.equal(await readFile(rgisPath, 'utf8'), rgisRaw)

      // Legacy .duckmap remains strictly rejected
      const duckmapPath = join(dir, 'legacy.duckmap')
      await writeFile(duckmapPath, '{}', 'utf8')
      const rejDuckmap = await srv.app.tools.invoke('webgis_import_project', { path: duckmapPath }, { agent: { id: 's-ws' } })
      assert.equal(rejDuckmap.ok, false)
      assert.match(rejDuckmap.message, /\.duckmap/)
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('external .dmap opens copy into workspace maps/ without touching original; export keeps binding; rename only workspace maps', async () => {
    const root = await mkdtemp(join(tmpdir(), 'duckmap-ws-external-'))
    const workspace = join(root, 'workspace')
    const externalDir = join(root, 'external')
    await mkdir(workspace, { recursive: true })
    await mkdir(externalDir, { recursive: true })
    const seed = emptyWebgisState()
    seed.layers.push(makeResultLayer({ id: 'x1', name: '外部点', geojson: makePointsFc(4), source: 'test' }))
    const extFile = join(externalDir, 'external-map.dmap')
    await writeDmapProjectFile(seed, extFile, { projectName: '外部地图' })
    const origBytes = await readFile(extFile)

    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: join(root, '.data-ws'), workdir: workspace }),
      autoSaveDebounceMs: 0,
    })
    try {
      const res = await fetch(`${srv.url}/webgis/load-map-local?session=s-ext`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webgis-cwd': workspace },
        body: JSON.stringify({ path: extFile }),
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, true)
      assert.equal(body.workspace?.saved, true)
      assert.equal(body.workspace?.reason, 'saved')
      assert.equal(body.autoSave?.status, 'saved')
      assert.match(body.autoSave?.relativePath, /^maps\/.+\.dmap$/)
      assert.ok(body.projectPath?.startsWith(join(workspace, 'maps')))
      assert.equal(existsSync(body.projectPath), true)
      assert.equal(body.projectPath === extFile, false)
      // Original external file is untouched
      assert.equal((await readFile(extFile)).equals(origBytes), true)

      const listed = await (await fetch(`${srv.url}/webgis/workspace-maps?session=s-ext`, {
        headers: { 'x-webgis-cwd': workspace },
      })).json()
      assert.equal(listed.workDir, workspace)
      assert.equal(listed.maps.length, 1)
      assert.equal(listed.maps[0].active, true)
      assert.equal(listed.maps[0].path, body.projectPath)

      // Exporting a portable copy must NOT break the workspace binding
      const exported = await srv.app.tools.invoke(
        'webgis_export_project',
        { path: join(externalDir, 'portable-copy.dmap'), name: 'portable-copy', format: 'dmap' },
        { agent: { id: 's-ext' } },
      )
      assert.equal(exported.ok, true)
      const afterExport = await (await fetch(`${srv.url}/webgis/state?session=s-ext`)).json()
      assert.equal(afterExport.projectPath, body.projectPath)
      assert.equal(afterExport.autoSave?.status, 'saved')
      assert.equal(afterExport.autoSave?.relativePath, body.autoSave.relativePath)

      // Renaming only renames the workspace copy; original external file stays untouched
      const renamed = await (await fetch(`${srv.url}/webgis/workspace-maps?session=s-ext`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webgis-cwd': workspace },
        body: JSON.stringify({ action: 'rename', name: '工作区副本' }),
      })).json()
      assert.equal(renamed.ok, true)
      assert.equal(renamed.autoSave?.status, 'saved')
      assert.equal(existsSync(extFile), true)
      assert.equal((await readFile(extFile)).equals(origBytes), true)
      assert.equal(existsSync(join(workspace, 'maps', '工作区副本.dmap')), true)
      assert.equal(existsSync(body.projectPath), false)
    } finally {
      await srv.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('no workspace: opening external .dmap stays in memory with no-workspace status and HTTP 200 structured routes (no raw HTTP 400)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'duckmap-ws-none-'))
    const externalDir = join(root, 'external')
    await mkdir(externalDir, { recursive: true })
    const seed = emptyWebgisState()
    seed.layers.push(makeResultLayer({ id: 'n1', name: '无工作区点', geojson: makePointsFc(2), source: 'test' }))
    const extFile = join(externalDir, 'no-ws.dmap')
    await writeDmapProjectFile(seed, extFile, { projectName: '无工作区地图' })
    const origBytes = await readFile(extFile)

    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: join(root, '.data-none'), workdir: null }),
      autoSaveDebounceMs: 0,
    })
    try {
      const loaded = await fetch(`${srv.url}/webgis/load-map-local?session=s-none`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: extFile }),
      })
      assert.equal(loaded.status, 200)
      const body = await loaded.json()
      assert.equal(body.ok, true)
      assert.equal(body.projectPath, null)
      assert.equal(body.autoSave?.status, 'no-workspace')
      assert.equal(body.autoSave?.externalPath, extFile)
      assert.equal(body.workspace?.saved, false)
      assert.equal(body.workspace?.reason, 'no-workspace')

      const st = await (await fetch(`${srv.url}/webgis/state?session=s-none`)).json()
      assert.equal(st.projectPath, null)
      assert.equal(st.autoSave?.status, 'no-workspace')
      assert.equal(st.autoSave?.externalPath, extFile)

      // Flush returns HTTP 200 structured no-workspace (the frontend shows an info toast, not an error)
      const flushRes = await fetch(`${srv.url}/webgis/workspace-maps?session=s-none`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'flush' }),
      })
      assert.equal(flushRes.status, 200)
      const flush = await flushRes.json()
      assert.equal(flush.ok, true)
      assert.equal(flush.saved, false)
      assert.equal(flush.reason, 'no-workspace')
      assert.equal(flush.workDir, null)
      assert.equal(flush.mapsDir, null)
      assert.deepEqual(flush.maps, [])
      assert.equal(flush.autoSave?.status, 'no-workspace')

      const renameRes = await fetch(`${srv.url}/webgis/workspace-maps?session=s-none`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'rename', name: '无法重命名' }),
      })
      assert.equal(renameRes.status, 200)
      const rename = await renameRes.json()
      assert.equal(rename.ok, false)
      assert.equal(rename.code, 'NO_WORKSPACE')

      const openRes = await fetch(`${srv.url}/webgis/workspace-maps?session=s-none`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'open', path: 'no-ws.dmap' }),
      })
      assert.equal(openRes.status, 200)
      assert.equal((await openRes.json()).code, 'NO_WORKSPACE')

      const deleteRes = await fetch(`${srv.url}/webgis/workspace-maps?session=s-none`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'delete' }),
      })
      assert.equal(deleteRes.status, 200)
      const deleteBody = await deleteRes.json()
      assert.equal(deleteBody.ok, false)
      assert.equal(deleteBody.code, 'NO_WORKSPACE')
      assert.equal(deleteBody.workspaceAvailable, false)

      // Browser import without workspace is also truthful
      const impRes = await fetch(`${srv.url}/webgis/import?session=s-import-none`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'no-ws.dmap', data: origBytes.toString('base64') }),
      })
      assert.equal(impRes.status, 200)
      const imp = await impRes.json()
      assert.equal(imp.ok, true)
      assert.equal(imp.autoSave?.status, 'no-workspace')
      assert.equal(imp.projectPath, null)

      // New map still works and clears memory state in an HTTP 200 response
      const newRes = await fetch(`${srv.url}/webgis/workspace-maps?session=s-none`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'new' }),
      })
      assert.equal(newRes.status, 200)
      const fresh = await newRes.json()
      assert.equal(fresh.ok, true)
      assert.deepEqual(fresh.maps, [])
      assert.equal(existsSync(join(externalDir, '..', 'maps')), false)

      // Original file never modified
      assert.equal((await readFile(extFile)).equals(origBytes), true)
    } finally {
      await srv.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('HTTP /webgis/workspace-maps action=delete removes current workspace .dmap + sidecars, resets canvas, blocks other sessions, and never deletes external originals', async () => {
    const root = await mkdtemp(join(tmpdir(), 'duckmap-ws-delete-'))
    const workspace = join(root, 'workspace')
    const externalDir = join(root, 'external')
    await mkdir(workspace, { recursive: true })
    await mkdir(externalDir, { recursive: true })
    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: join(root, '.data-delete'), workdir: workspace }),
      autoSaveDebounceMs: 60,
    })
    const postWorkspace = (session, action, extra = {}) => fetch(`${srv.url}/webgis/workspace-maps?session=${session}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webgis-cwd': workspace },
      body: JSON.stringify({ action, ...extra }),
    })
    try {
      const mapsDir = resolveWorkspaceMapsDir(workspace)

      // 1) Create + auto-save a map, then plant hidden artifacts (.data, legacy .dmap.logs)
      const created = await srv.app.tools.invoke(
        'webgis_create_point',
        { name: 'Delete Alpha', coordinates: [121.5, 31.2] },
        { agent: { id: 's-del' } },
      )
      assert.equal(created.ok, true)
      let stateA = null
      for (let i = 0; i < 60; i++) {
        stateA = await (await fetch(`${srv.url}/webgis/state?session=s-del`)).json()
        if (stateA.autoSave?.status === 'saved') break
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(stateA.autoSave?.status, 'saved')
      const mapPath = stateA.projectPath
      assert.ok(mapPath && existsSync(mapPath))
      const stem = basename(mapPath).replace(/\.dmap$/i, '')
      const sidecar = messagesSidecarPath(mapPath)
      assert.ok(sidecar && existsSync(sidecar))
      const dataDir = join(mapsDir, '.data', stem)
      await mkdir(dataDir, { recursive: true })
      await writeFile(join(dataDir, 'layer.geojson'), '{}', 'utf8')
      const legacyDir = `${mapPath}.logs`
      await mkdir(legacyDir, { recursive: true })
      await writeFile(join(legacyDir, 'messages.json'), '{}', 'utf8')

      // 2) Another session opens the same workspace map -> delete is blocked with MAP_IN_USE
      const opened = await postWorkspace('s-other', 'open', { path: basename(mapPath) })
      assert.equal(opened.status, 200)
      const openedBody = await opened.json()
      assert.equal(openedBody.ok, true)
      const blockedRes = await postWorkspace('s-del', 'delete')
      assert.equal(blockedRes.status, 200)
      const blocked = await blockedRes.json()
      assert.equal(blocked.ok, false)
      assert.equal(blocked.code, 'MAP_IN_USE')
      assert.equal(existsSync(mapPath), true)
      assert.equal(existsSync(sidecar), true)
      assert.equal(existsSync(dataDir), true)

      // 3) Release the other session, then add a layer (schedules debounce) and immediately delete:
      //    pending auto-save must be cancelled / awaited so the file is not recreated afterwards.
      const released = await postWorkspace('s-other', 'new')
      assert.equal((await released.json()).ok, true)
      await srv.app.tools.invoke(
        'webgis_create_point',
        { name: 'Pending AutoSave', coordinates: [121.6, 31.3] },
        { agent: { id: 's-del' } },
      )
      const delRes = await postWorkspace('s-del', 'delete')
      assert.equal(delRes.status, 200)
      const del = await delRes.json()
      assert.equal(del.ok, true)
      assert.equal(del.action, 'delete')
      assert.equal(del.deleted, true)
      assert.equal(del.deletedPath, mapPath)
      assert.equal(del.deletedMapName, stem)
      assert.match(del.deletedRelativePath, /^maps\/.+\.dmap$/)
      assert.equal(del.projectPath, null)
      assert.equal(del.mapName, null)
      assert.equal(del.autoSave, null)
      assert.equal(del.maps.some((m) => m.path === mapPath), false)
      assert.equal(existsSync(mapPath), false)
      assert.equal(existsSync(sidecar), false)
      assert.equal(existsSync(dataDir), false)
      assert.equal(existsSync(legacyDir), false)
      assert.equal(existsSync(join(mapsDir, '.data')), false)
      assert.equal(existsSync(join(mapsDir, '.logs')), false)

      const stateAfter = await (await fetch(`${srv.url}/webgis/state?session=s-del`)).json()
      assert.equal(stateAfter.layers.length, 0)
      assert.equal(stateAfter.projectPath, null)
      assert.equal(stateAfter.autoSave, null)

      // Wait past the debounce window: deleted map must NEVER be recreated by a stray timer
      await new Promise((r) => setTimeout(r, 160))
      assert.equal(existsSync(mapPath), false)
      assert.equal(existsSync(mapsDir) ? (await readdir(mapsDir)).filter((e) => !e.startsWith('.')).length : 0, 0)

      // 4) Blank canvas has no workspace file -> NO_DELETABLE_FILE
      const noFileRes = await postWorkspace('s-del', 'delete')
      assert.equal(noFileRes.status, 200)
      const noFile = await noFileRes.json()
      assert.equal(noFile.ok, false)
      assert.equal(noFile.code, 'NO_DELETABLE_FILE')
      assert.equal(noFile.projectPath, null)

      // 5) Externally removed workspace file -> idempotent delete still clears the canvas
      await srv.app.tools.invoke(
        'webgis_create_point',
        { name: 'Missing File', coordinates: [120.1, 30.1] },
        { agent: { id: 's-miss' } },
      )
      const missFlush = await (await postWorkspace('s-miss', 'flush')).json()
      assert.equal(missFlush.ok, true)
      assert.equal(missFlush.saved, true)
      const missPath = missFlush.projectPath
      assert.ok(missPath && existsSync(missPath))
      await rm(missPath, { force: true })
      const missDelRes = await postWorkspace('s-miss', 'delete')
      assert.equal(missDelRes.status, 200)
      const missDel = await missDelRes.json()
      assert.equal(missDel.ok, true)
      assert.equal(missDel.deleted, false)
      assert.equal(missDel.projectPath, null)
      assert.equal(missDel.autoSave, null)
      const missState = await (await fetch(`${srv.url}/webgis/state?session=s-miss`)).json()
      assert.equal(missState.layers.length, 0)
      assert.equal(missState.projectPath, null)

      // 6) External original .dmap: open copies into workspace; delete removes ONLY the workspace copy
      const seed = emptyWebgisState()
      seed.layers.push(makeResultLayer({ id: 'ext1', name: '外部保留点', geojson: makePointsFc(2), source: 'test' }))
      const extFile = join(externalDir, 'external-keep.dmap')
      await writeDmapProjectFile(seed, extFile, { projectName: '外部保留' })
      const origBytes = await readFile(extFile)
      const loadedRes = await fetch(`${srv.url}/webgis/load-map-local?session=s-ext-del`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webgis-cwd': workspace },
        body: JSON.stringify({ path: extFile }),
      })
      assert.equal(loadedRes.status, 200)
      const loaded = await loadedRes.json()
      assert.equal(loaded.ok, true)
      assert.ok(loaded.projectPath?.startsWith(join(workspace, 'maps')))
      assert.notEqual(loaded.projectPath, extFile)
      const delExtRes = await postWorkspace('s-ext-del', 'delete')
      assert.equal(delExtRes.status, 200)
      const delExt = await delExtRes.json()
      assert.equal(delExt.ok, true)
      assert.equal(delExt.deleted, true)
      assert.equal(existsSync(loaded.projectPath), false)
      assert.equal(existsSync(extFile), true)
      assert.equal((await readFile(extFile)).equals(origBytes), true)
    } finally {
      await srv.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})
