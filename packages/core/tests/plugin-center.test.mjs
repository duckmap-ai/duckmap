import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  createStandaloneRuntime,
  parseSafeTarBuffer,
  startStandaloneDuckMapServer,
} from '../dist/index.js'

function packDirToTgz(sourceDir, outTgz) {
  execFileSync('tar', ['-czf', outTgz, '-C', sourceDir, '.'])
  return readFileSync(outTgz)
}

function makeMinimalTarEntry(name, content, typeFlag = '0') {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = typeFlag.charCodeAt(0)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let chksum = 0
  for (let i = 0; i < 512; i++) chksum += header[i]
  header.write(chksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  const paddedLen = Math.ceil(data.length / 512) * 512
  const body = Buffer.alloc(paddedLen, 0)
  data.copy(body)
  return Buffer.concat([header, body, Buffer.alloc(1024, 0)])
}

test('SessionExecutor, computeMode, workerId, and LayerProvenance round-trip through .dmap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-seams-'))
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
    strictSessionId: 'sess-main',
    sessionDehydrateMs: 0,
  })
  try {
    // 1. workerId & executor seams
    const health = await (await fetch(`${srv.url}/webgis/health`)).json()
    assert.equal(health.workerId, srv.app.instanceId)
    assert.equal(srv.app.executor.kind, 'in-process')
    assert.equal(srv.app.executor.resolveWorkerId('sess-main'), srv.app.instanceId)

    // 2. computeMode propagation on POST /webgis/sessions
    const created = await (
      await fetch(`${srv.url}/webgis/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'create', computeMode: 'dedicated', activate: false }),
      })
    ).json()
    assert.equal(created.ok, true)
    assert.equal(created.session.computeMode, 'dedicated')
    assert.equal(created.session.workerId, srv.app.instanceId)

    // 3. LayerProvenance stamped automatically via executor.executeTool & persisted across dehydrate/rehydrate (.dmap)
    const ptRes = await srv.app.executor.executeTool('sess-main', 'webgis_create_point', {
      name: 'Origin Pin',
      coordinates: [121.5, 31.23],
    })
    assert.equal(ptRes.found, true)
    const ptId = ptRes.result.layerId
    const bufRes = await srv.app.executor.executeTool('sess-main', 'webgis_buffer', {
      layer: ptId,
      distance: 1,
      unit: 'kilometers',
    })
    assert.equal(bufRes.found, true)
    const bufId = bufRes.result.layerId

    const stBefore = srv.app.routeApi.stateFor('sess-main')
    const bufLayer = stBefore.layers.find((l) => l.id === bufId)
    assert.ok(bufLayer?.provenance, 'Buffer result layer must carry provenance metadata')
    assert.equal(bufLayer.provenance.toolName, 'webgis_buffer')
    assert.deepEqual(bufLayer.provenance.parentLayerIds, [ptId])

    // Round-trip through .dmap snapshot (dehydrate + rehydrate)
    const snap = await srv.app.dehydrateSession('sess-main')
    assert.equal(snap.saved, true)
    const resumed = await srv.app.rehydrateSession('sess-main')
    assert.equal(resumed.ok, true)
    assert.equal(resumed.restored, true)
    const stAfter = srv.app.routeApi.stateFor('sess-main')
    const restoredBuf = stAfter.layers.find((l) => l.provenance?.toolName === 'webgis_buffer')
    assert.ok(restoredBuf, 'Provenance must survive .dmap save & reload')
    assert.deepEqual(restoredBuf.provenance.parentLayerIds, [ptId])
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PluginManager security guards block path traversal and symlinks in tar archives', () => {
  assert.throws(
    () => parseSafeTarBuffer(makeMinimalTarEntry('../escape.txt', 'evil')),
    /UNSAFE_ARCHIVE_PATH|非法路径穿越/,
  )
  assert.throws(
    () => parseSafeTarBuffer(makeMinimalTarEntry('evil-link', '', '2')),
    /UNSAFE_ARCHIVE_LINK|符号链接/,
  )
})

test('PluginManager end-to-end: .tgz install -> activation_required gate -> public activate hot-unlock -> disable -> upgrade needsRestart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-plugin-e2e-'))
  const stage = join(dir, 'stage-plugin')
  mkdirSync(join(stage, 'backend'), { recursive: true })
  mkdirSync(join(stage, 'frontend'), { recursive: true })

  writeFileSync(
    join(stage, 'duckmap-plugin.json'),
    JSON.stringify(
      {
        manifestVersion: 1,
        id: 'mock-licensed-plugin',
        version: '1.0.0',
        name: { zh: '测试授权插件', en: 'Mock Licensed Plugin' },
        accessMode: 'licensed',
        compatibility: { apiVersion: 1 },
        entries: {
          backend: './backend/index.mjs',
          frontend: './frontend/index.mjs',
        },
        permissions: ['duckdb'],
        ui: {
          menuEntries: [{ id: 'open-mock', slotId: 'mock-panel', label: { zh: '测试面板', en: 'Mock Panel' } }],
          activationSlotId: 'mock-activation',
        },
      },
      null,
      2,
    ),
  )

  writeFileSync(
    join(stage, 'backend/index.mjs'),
    `
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function createExtension() {
  const H = globalThis.__DUCKMAP_CORE_SDK__.extHelpers
  let ctxRef = null
  let flagFile = ''
  return {
    id: 'mock-licensed-plugin',
    version: '1.0.0',
    async init(ctx) {
      ctxRef = ctx
      flagFile = join(ctx.pluginDataDir, 'activated.flag')
      if (existsSync(flagFile)) {
        return {
          status: 'ready',
          badgeText: 'ACTIVE',
          message: { level: 'info', title: 'Mock plugin unlocked' },
        }
      }
      return {
        status: 'activation_required',
        activationSlotId: 'mock-activation',
        message: {
          level: 'warning',
          title: 'Activation key required',
          detail: 'Call POST /webgis/ext/mock/activate with secret=ok',
          actionKind: 'activate',
        },
      }
    },
    registerPublicRoutes() {
      return [
        H.route('POST', '/webgis/ext/mock/activate', (req, res) => {
          return void (async () => {
            const raw = await H.readBody(req, 4096)
            const body = JSON.parse(raw || '{}')
            if (body.secret !== 'ok') {
              return void H.jsonError(res, 400, 'invalid secret', 'BAD_SECRET')
            }
            writeFileSync(flagFile, '1', 'utf8')
            const next = await ctxRef.refreshStatus()
            H.json(res, { ok: true, status: next.status })
          })()
        }),
      ]
    },
    registerRoutes() {
      return [
        H.route('GET', '/webgis/ext/mock/data', (_req, res) => {
          H.json(res, { ok: true, rows: 42 })
        }),
      ]
    },
    registerTools() {
      return [
        H.defineCoreTool({
          name: 'mock_licensed_echo',
          description: 'Echo tool exposed only when activated.',
          parameters: { msg: { type: 'string', required: true } },
          execute: async (args) => ({ ok: true, echoed: args.msg }),
        }),
      ]
    },
  }
}
`,
  )

  writeFileSync(
    join(stage, 'frontend/index.mjs'),
    `export function createUiExtensions() { return [] }\n`,
  )

  const tgzBuf = packDirToTgz(stage, join(dir, 'mock-licensed-1.0.0.tgz'))

  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
    strictSessionId: 'sess-plug',
    sessionDehydrateMs: 0,
  })

  try {
    // 1. Install local .tgz -> immediately initialized as activation_required with passthrough message
    const installResp = await fetch(`${srv.url}/webgis/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-filename': 'mock-licensed-1.0.0.tgz' },
      body: tgzBuf,
    })
    assert.equal(installResp.status, 200)
    const installed = await installResp.json()
    assert.equal(installed.ok, true)
    assert.equal(installed.plugin.status, 'activation_required')
    assert.equal(installed.plugin.message.title, 'Activation key required')
    assert.equal(installed.plugin.accessMode, 'licensed')

    // 2. Business route & MCP tool are strictly blocked before activation
    const blockedRoute = await fetch(`${srv.url}/webgis/ext/mock/data?session=sess-plug`)
    assert.equal(blockedRoute.status, 403)
    const blockedJson = await blockedRoute.json()
    assert.equal(blockedJson.code, 'PLUGIN_ACTIVATION_REQUIRED')
    assert.equal(srv.app.tools.has('mock_licensed_echo'), false)

    // 3. Frontend ESM asset is served safely at /webgis/ext-ui/:id/*
    const uiResp = await fetch(`${srv.url}${installed.plugin.frontendEntryUrl}`)
    assert.equal(uiResp.status, 200)
    assert.match(uiResp.headers.get('content-type') ?? '', /javascript/)
    assert.match(await uiResp.text(), /createUiExtensions/)

    // 4. Plugin self-managed activation via public route hot-unlocks without restart
    const actResp = await fetch(`${srv.url}/webgis/ext/mock/activate?session=sess-plug`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'ok' }),
    })
    assert.equal(actResp.status, 200)
    assert.equal((await actResp.json()).status, 'ready')

    // Business route & tool are immediately active!
    const okRoute = await fetch(`${srv.url}/webgis/ext/mock/data?session=sess-plug`)
    assert.equal(okRoute.status, 200)
    assert.equal((await okRoute.json()).rows, 42)
    assert.equal(srv.app.tools.has('mock_licensed_echo'), true)
    const toolOut = await srv.app.tools.invoke('mock_licensed_echo', { msg: 'hello' }, { agent: { id: 'sess-plug' } })
    assert.equal(toolOut.echoed, 'hello')

    // 5. Disable immediately gates route & removes tool
    const disResp = await fetch(`${srv.url}/webgis/plugins/mock-licensed-plugin/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(disResp.status, 200)
    assert.equal((await fetch(`${srv.url}/webgis/ext/mock/data?session=sess-plug`)).status, 403)
    assert.equal(srv.app.tools.has('mock_licensed_echo'), false)

    // 6. Overwrite-upgrade same loaded ID with v2.0.0 .tgz: disk registry updates to v2 + needsRestart=true,
    //    but the in-process backend is still v1 so served frontend assets MUST stay on v1 until restart (no version tearing).
    const stageV2 = join(dir, 'stage-plugin-v2')
    mkdirSync(join(stageV2, 'backend'), { recursive: true })
    mkdirSync(join(stageV2, 'frontend'), { recursive: true })
    writeFileSync(
      join(stageV2, 'duckmap-plugin.json'),
      JSON.stringify(
        {
          manifestVersion: 1,
          id: 'mock-licensed-plugin',
          version: '2.0.0',
          name: { zh: '测试授权插件', en: 'Mock Licensed Plugin' },
          accessMode: 'licensed',
          compatibility: { apiVersion: 1 },
          entries: {
            backend: './backend/index.mjs',
            frontend: './frontend/index.mjs',
          },
          permissions: ['duckdb'],
          ui: {
            menuEntries: [{ id: 'open-mock', slotId: 'mock-panel', label: { zh: '测试面板', en: 'Mock Panel' } }],
            activationSlotId: 'mock-activation',
          },
        },
        null,
        2,
      ),
    )
    writeFileSync(
      join(stageV2, 'backend/index.mjs'),
      `
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function createExtension() {
  const H = globalThis.__DUCKMAP_CORE_SDK__.extHelpers
  let ctxRef = null
  let flagFile = ''
  return {
    id: 'mock-licensed-plugin',
    version: '2.0.0',
    async init(ctx) {
      ctxRef = ctx
      flagFile = join(ctx.pluginDataDir, 'activated.flag')
      if (existsSync(flagFile)) {
        return { status: 'ready', badgeText: 'ACTIVE', message: { level: 'info', title: 'Mock plugin v2 unlocked' } }
      }
      return {
        status: 'activation_required',
        activationSlotId: 'mock-activation',
        message: { level: 'warning', title: 'Activation key required', actionKind: 'activate' },
      }
    },
    registerPublicRoutes() {
      return [
        H.route('POST', '/webgis/ext/mock/activate', (req, res) => {
          return void (async () => {
            const raw = await H.readBody(req, 4096)
            const body = JSON.parse(raw || '{}')
            if (body.secret !== 'ok') return void H.jsonError(res, 400, 'invalid secret', 'BAD_SECRET')
            writeFileSync(flagFile, '1', 'utf8')
            const next = await ctxRef.refreshStatus()
            H.json(res, { ok: true, status: next.status })
          })()
        }),
      ]
    },
    registerRoutes() {
      return [
        H.route('GET', '/webgis/ext/mock/data', (_req, res) => {
          H.json(res, { ok: true, rows: 42 })
        }),
        H.route('GET', '/webgis/ext/mock/v2-only', (_req, res) => {
          H.json(res, { ok: true, version: '2.0.0' })
        }),
      ]
    },
    registerTools() {
      return []
    },
  }
}
`,
    )
    writeFileSync(
      join(stageV2, 'frontend/index.mjs'),
      `// v2-frontend\nexport function createUiExtensions() { return [{ id: 'mock-v2-ui' }] }\n`,
    )
    const tgzV2Buf = packDirToTgz(stageV2, join(dir, 'mock-licensed-2.0.0.tgz'))

    const upgradeResp = await fetch(`${srv.url}/webgis/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: tgzV2Buf,
    })
    assert.equal(upgradeResp.status, 200)
    const upgraded = await upgradeResp.json()
    assert.equal(upgraded.ok, true)
    assert.equal(upgraded.plugin.needsRestart, true)
    assert.equal(upgraded.plugin.version, '2.0.0')
    assert.equal(upgraded.plugin.frontendEntryUrl, '/webgis/ext-ui/mock-licensed-plugin/frontend/index.mjs')

    // 6b. Before restart: served frontend asset is still v1.0.0 (matches the in-memory v1 backend routes)
    const preRestartUi = await fetch(`${srv.url}/webgis/ext-ui/mock-licensed-plugin/frontend/index.mjs`)
    assert.equal(preRestartUi.status, 200)
    const preRestartUiText = await preRestartUi.text()
    assert.match(preRestartUiText, /createUiExtensions/)
    assert.doesNotMatch(preRestartUiText, /v2-frontend/)

    // 6c. Restart with a fresh server instance on the same dataDir -> v2.0.0 frontend + v2-only backend route are live
    await srv.close().catch(() => {})
    const srv2 = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
      strictSessionId: 'sess-plug',
      sessionDehydrateMs: 0,
    })
    try {
      const postRestartUi = await fetch(`${srv2.url}/webgis/ext-ui/mock-licensed-plugin/frontend/index.mjs`)
      assert.equal(postRestartUi.status, 200)
      const postRestartUiText = await postRestartUi.text()
      assert.match(postRestartUiText, /v2-frontend/)

      const v2OnlyRoute = await fetch(`${srv2.url}/webgis/ext/mock/v2-only?session=sess-plug`)
      assert.equal(v2OnlyRoute.status, 200)
      assert.equal((await v2OnlyRoute.json()).version, '2.0.0')
    } finally {
      await srv2.close().catch(() => {})
    }
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
