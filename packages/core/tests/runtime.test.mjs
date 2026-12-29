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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  createInitialSeqs,
  createStandaloneRuntime,
  defineDuckTool,
  dispatchRoute,
  DuckToolRegistry,
  ExtensionRegistry,
  loadExternalExtensions,
  parseExtensionModuleSpecs,
  route,
  routePrefix,
  toolOk,
} from '../dist/runtime/index.js'
import { startStandaloneDuckMapServer } from '../dist/index.js'

test('createStandaloneRuntime manages credentials, file config, and exported images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-core-test-'))
  try {
    const rt = createStandaloneRuntime({ dataDir: dir, workdir: dir })
    assert.equal(rt.hostKind, 'standalone')
    assert.equal(await rt.workspace.resolveWorkdir('s1'), dir)

    assert.equal(await rt.credentials.has('AMAP_KEY'), false)
    await rt.credentials.set('AMAP_KEY', 'secret-123')
    assert.equal(await rt.credentials.get('AMAP_KEY'), 'secret-123')
    await rt.credentials.delete('AMAP_KEY')
    assert.equal(await rt.credentials.get('AMAP_KEY'), null)

    assert.deepEqual(await rt.config.get('basemaps', { active: 'amap' }), { active: 'amap' })
    await rt.config.set('basemaps', { active: 'openfreemap' })
    assert.deepEqual(await rt.config.get('basemaps', { active: 'amap' }), { active: 'openfreemap' })

    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const delivered = await rt.workspace.deliverExportImage('s1', buf, { width: 800, height: 600 })
    assert.equal(delivered.delivered, true)
    assert.ok(delivered.ref?.id)
    const readBack = await rt.workspace.readExportImage?.(delivered.ref)
    assert.deepEqual(readBack, buf)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createStandaloneRuntime binds host session workdir (DSH MCP bridge) over static fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-core-workdir-'))
  const bound = mkdtempSync(join(tmpdir(), 'duckmap-core-bound-'))
  const clientCwd = mkdtempSync(join(tmpdir(), 'duckmap-core-client-'))
  try {
    const rt = createStandaloneRuntime({ dataDir: dir, workdir: dir })
    assert.equal(await rt.workspace.resolveWorkdir('s1'), dir)

    // Host-bound global fallback and per-session override
    rt.workspace.setSessionWorkdir(undefined, bound)
    assert.equal(await rt.workspace.resolveWorkdir('s1'), bound)
    assert.deepEqual(
      await rt.workspace.resolveWorkdirDetailed('s1'),
      { dir: bound, source: 'host-session-workdir' },
    )

    const perSession = mkdtempSync(join(tmpdir(), 'duckmap-core-session-'))
    rt.workspace.setSessionWorkdir('s1', perSession)
    assert.equal(await rt.workspace.resolveWorkdir('s1'), perSession)
    assert.equal(await rt.workspace.resolveWorkdir('s2'), bound)

    // Explicit client cwd still wins over host binding
    assert.equal(await rt.workspace.resolveWorkdir('s1', clientCwd), clientCwd)
    assert.deepEqual(
      await rt.workspace.resolveWorkdirDetailed('s1', clientCwd),
      { dir: clientCwd, source: 'client-cwd-hint' },
    )

    // Internal DSH storage directories are rejected and clearing restores fixed fallback
    rt.workspace.setSessionWorkdir('s1', join(dir, '.dsh', 'sessions', 'x'))
    assert.equal(await rt.workspace.resolveWorkdir('s1'), perSession)
    rt.workspace.setSessionWorkdir('s1', null)
    rt.workspace.setSessionWorkdir(undefined, null)
    assert.equal(await rt.workspace.resolveWorkdir('s1'), dir)
    rmSync(perSession, { recursive: true, force: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(bound, { recursive: true, force: true })
    rmSync(clientCwd, { recursive: true, force: true })
  }
})

test('DuckToolRegistry validates inputs with Zod and prevents duplicate names', async () => {
  const registry = new DuckToolRegistry()
  const echoTool = defineDuckTool({
    name: 'webgis_test_echo',
    category: 'geo',
    description: 'Echo coordinates',
    inputSchema: z.object({
      lon: z.number().min(-180).max(180),
      lat: z.number().min(-90).max(90),
    }),
    async execute(input) {
      return toolOk({ point: [input.lon, input.lat] }, `Point(${input.lon}, ${input.lat})`)
    },
  })

  registry.register(echoTool)
  assert.throws(() => registry.register(echoTool), /Duplicate DuckMap tool/)
  assert.equal(registry.list('geo').length, 1)

  const okRes = await registry.invoke('webgis_test_echo', { lon: 121.47, lat: 31.23 })
  assert.equal(okRes.ok, true)
  assert.deepEqual(okRes.data.point, [121.47, 31.23])

  const badRes = await registry.invoke('webgis_test_echo', { lon: 999, lat: 31.23 })
  assert.equal(badRes.ok, false)
  assert.match(String(badRes.data.message), /Invalid arguments/)
})

test('dispatchRoute matches exact and prefix routes without Cordis ctx', async () => {
  const hits = []
  const routes = [
    route('GET', '/webgis/status', (_req, _res, _url, pathname) => {
      hits.push(`exact:${pathname}`)
    }),
    routePrefix('GET', '/webgis/tiles/', (_req, _res, _url, pathname) => {
      hits.push(`prefix:${pathname}`)
    }),
  ]
  const api = {
    runtime: createStandaloneRuntime(),
    config: {},
    baseTileUrl: '',
    seqs: createInitialSeqs(),
    stateFor: () => ({}),
    activateGisSessions: new Map(),
    bumpActivateGis: () => {},
    customServicesCache: { get: () => [], set: () => {} },
    basemapSchemesCache: { get: () => ({ activeSchemeId: '', customSchemes: [] }), set: () => {} },
    sseClients: new Map(),
    sseStateHash: new Map(),
    stateFingerprint: () => 'fp',
    services: {},
  }

  const fakeReq = { method: 'GET' }
  const fakeRes = {}
  assert.equal(
    await dispatchRoute(routes, fakeReq, fakeRes, new URL('http://localhost/webgis/status'), 's1', api),
    true,
  )
  assert.equal(
    await dispatchRoute(routes, fakeReq, fakeRes, new URL('http://localhost/webgis/tiles/tok/0/0/0.pbf'), 's1', api),
    true,
  )
  assert.equal(
    await dispatchRoute(routes, fakeReq, fakeRes, new URL('http://localhost/webgis/unknown'), 's1', api),
    false,
  )
  assert.deepEqual(hits, ['exact:/webgis/status', 'prefix:/webgis/tiles/tok/0/0/0.pbf'])
})

test('ExtensionRegistry provides neutral capability hooks, UI slots and empty-registry fallback', async () => {
  const reg = new ExtensionRegistry()
  const empty = reg.checkCapability('analytics.aggregate')
  assert.equal(empty.allowed, false)
  assert.match(empty.reason ?? '', /not provided by any registered extension/)
  assert.deepEqual(reg.list(), [])
  assert.deepEqual(reg.listUiSlots(), [])

  let disposed = false
  reg.register({
    id: 'mock-extension',
    version: '1.0.0',
    checkCapability: (capability) => ({
      allowed: capability === 'analytics.aggregate',
      reason: capability === 'analytics.aggregate' ? undefined : 'capability not enabled in this extension',
    }),
    registerUiSlots: () => [{ id: 'mock-panel', slot: 'map-panel', title: 'Mock Panel', order: 10 }],
    dispose() {
      disposed = true
    },
  })

  assert.equal(reg.get('mock-extension')?.version, '1.0.0')
  assert.deepEqual(reg.checkCapability('analytics.aggregate'), { allowed: true, reason: undefined })
  const denied = reg.checkCapability('export.stream')
  assert.equal(denied.allowed, false)
  assert.match(denied.reason ?? '', /not enabled/)
  assert.deepEqual(reg.listUiSlots(), [{ id: 'mock-panel', slot: 'map-panel', title: 'Mock Panel', order: 10 }])

  await reg.disposeAll()
  assert.equal(disposed, true)
  assert.deepEqual(reg.list(), [])
  assert.equal(reg.checkCapability('analytics.aggregate').allowed, false)
})

test('loadExternalExtensions stays empty by default and loads neutral modules from DUCKMAP_EXTENSIONS', async () => {
  assert.deepEqual(parseExtensionModuleSpecs(''), [])
  assert.deepEqual(parseExtensionModuleSpecs(' ./a.js, ./b.js\n./a.js; ./c.js '), ['./a.js', './b.js', './c.js'])
  assert.deepEqual(await loadExternalExtensions({ env: {} }), [])

  const dir = mkdtempSync(join(tmpdir(), 'duckmap-ext-loader-'))
  try {
    const modPath = join(dir, 'sample-extension.mjs')
    writeFileSync(
      modPath,
      [
        'export function createExtension() {',
        '  return {',
        "    id: 'sample-extension',",
        "    version: '0.1.0',",
        '    checkCapability: (cap) => ({ allowed: cap === "sample.run" }),',
        "    registerUiSlots: () => [{ id: 'sample-panel', slot: 'map-panel' }],",
        '  }',
        '}',
        '',
      ].join('\n'),
    )
    const loaded = await loadExternalExtensions({ env: { DUCKMAP_EXTENSIONS: modPath } })
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0].id, 'sample-extension')
    assert.equal(loaded[0].version, '0.1.0')
    assert.equal(loaded[0].checkCapability?.('sample.run').allowed, true)
    assert.deepEqual(loaded[0].registerUiSlots?.(), [{ id: 'sample-panel', slot: 'map-panel' }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createStandaloneRuntime accepts hostKind desktop and GET /webgis/health exposes hostKind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-core-health-hostkind-'))
  const rt = createStandaloneRuntime({ hostKind: 'desktop', dataDir: dir, workdir: dir })
  assert.equal(rt.hostKind, 'desktop')

  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime: rt,
  })
  try {
    assert.equal(srv.app.getHealth().hostKind, 'desktop')
    const res = await fetch(`${srv.url}/webgis/health`)
    assert.equal(res.status, 200)
    const health = await res.json()
    assert.equal(health.ok, true)
    assert.equal(health.hostKind, 'desktop')
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
