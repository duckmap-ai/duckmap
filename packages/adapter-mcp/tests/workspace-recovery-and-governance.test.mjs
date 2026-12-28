import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  compareSemver,
  createDuckMapDaemonMcpBridge,
  createDuckMapMcpServer,
  DaemonClient,
  DaemonUnavailableError,
  ensureDaemonRunning,
  readDaemonDiscovery,
  startLocalDaemon,
  startMcpWorkbench,
  writeDaemonDiscovery,
} from '../dist/index.js'

async function connectInMemoryBridge(discovery, opts = {}) {
  const bridge = await createDuckMapDaemonMcpBridge({
    daemon: discovery,
    autoOpen: false,
    ...opts,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: opts.clientName ?? 'test-host', version: '1.0.0' })
  await Promise.all([
    bridge.mcpServer.connect(serverTransport),
    client.connect(clientTransport),
  ])
  return {
    bridge,
    client,
    async close() {
      await client.close().catch(() => {})
      await bridge.close('test').catch(() => {})
    },
  }
}

test('Plan A+B: daemon restart recovers persisted workdir & projectPath and honors safe clientCwd fallback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-plan-ab-'))
  const dataDir = join(root, 'data')
  const wsA = join(root, 'ws-a')
  const wsFallback = join(root, 'ws-fallback')
  const badLink = join(root, 'link-to-home')
  mkdirSync(wsA, { recursive: true })
  mkdirSync(wsFallback, { recursive: true })
  symlinkSync(homedir(), badLink)

  let daemon1 = null
  let daemon2 = null
  try {
    // 1) Daemon #1: bind host workdir, create point, flush auto-save, then shut down
    daemon1 = await startLocalDaemon({ dataDir, port: 0, idleTimeoutMs: 0 })
    const b1 = await connectInMemoryBridge(daemon1.discovery, {
      clientName: 'restart-client',
      sessionId: 'sticky-restart-1',
    })
    try {
      const created = JSON.parse((await b1.client.callTool({
        name: 'webgis_create_point',
        arguments: {
          coordinates: [121.47, 31.23],
          name: 'Store A',
          __duckmapHostContext: { host: 'dsh', cwd: wsA },
        },
      })).content[0].text)
      assert.equal(created.ok, true)

      const flush1 = await fetch(`${daemon1.url}/webgis/workspace-maps?session=sticky-restart-1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'flush' }),
      })
      const flush1Json = await flush1.json()
      assert.equal(flush1Json.ok, true)
      assert.equal(flush1Json.saved, true)
      assert.equal(flush1Json.workDir, wsA)
    } finally {
      await b1.close()
    }
    await daemon1.close('restart-test')
    daemon1 = null

    // 2) Daemon #2 (fresh process on same dataDir): reattach same session WITHOUT passing hostContext
    daemon2 = await startLocalDaemon({ dataDir, port: 0, idleTimeoutMs: 0 })
    const b2 = await connectInMemoryBridge(daemon2.discovery, {
      clientName: 'restart-client',
      sessionId: 'sticky-restart-1',
    })
    try {
      const state = JSON.parse((await b2.client.callTool({
        name: 'webgis_get_state',
        arguments: {},
      })).content[0].text)
      assert.equal(state.ok, true)
      assert.equal(state.layerCount, 1)
      assert.equal(state.workspace.dir, wsA)
      assert.equal(state.workspace.source, 'host-session-workdir')

      // Clicking save in workbench on recovered session succeeds (no "no-workspace") and keeps single .dmap
      const flush2 = await fetch(`${daemon2.url}/webgis/workspace-maps?session=sticky-restart-1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'flush' }),
      })
      const flush2Json = await flush2.json()
      assert.equal(flush2Json.ok, true)
      assert.equal(flush2Json.saved, true)
      assert.equal(flush2Json.workDir, wsA)
      assert.equal(readdirSync(join(wsA, 'maps')).filter((f) => f.endsWith('.dmap')).length, 1)

      // 3) Plan B: unbound session accepts valid x-webgis-cwd hint, rejects unsafe/symlinked dirs, never overrides bound session
      const dc = new DaemonClient(daemon2.discovery)
      await dc.create({ sessionId: 'unbound-hint-sess', activate: false })
      assert.equal(await daemon2.server.app.runtime.workspace.resolveWorkdir('unbound-hint-sess'), null)
      assert.equal(await daemon2.server.app.runtime.workspace.resolveWorkdir('unbound-hint-sess', '/'), null)
      assert.equal(await daemon2.server.app.runtime.workspace.resolveWorkdir('unbound-hint-sess', badLink), null)
      assert.equal(await daemon2.server.app.runtime.workspace.resolveWorkdir('unbound-hint-sess', join(root, 'missing')), null)

      const hintDetailed = await daemon2.server.app.runtime.workspace.resolveWorkdirDetailed?.('unbound-hint-sess', wsFallback)
      assert.deepEqual(hintDetailed, { dir: wsFallback, source: 'client-cwd-hint' })
      // Hint must NOT be written back to explicit map
      assert.equal(await daemon2.server.app.runtime.workspace.resolveWorkdir('unbound-hint-sess'), null)
      // Bound session must NOT be overridden by clientCwd hint
      assert.equal(await daemon2.server.app.runtime.workspace.resolveWorkdir('sticky-restart-1', wsFallback), wsA)
    } finally {
      await b2.close()
    }
  } finally {
    await daemon1?.close().catch(() => {})
    await daemon2?.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan B (local-workbench): resolveWorkdir honors clientCwd only when unbound and rejects unsafe hints', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-lw-hint-'))
  const dataDir = join(root, 'data')
  const hintDir = join(root, 'hint')
  const boundDir = join(root, 'bound')
  mkdirSync(hintDir, { recursive: true })
  mkdirSync(boundDir, { recursive: true })
  const wb = await startMcpWorkbench({ port: 0, workdir: null, dataDir, autoOpen: false })
  try {
    const sid = wb.sessionId
    assert.equal(await wb.server.app.runtime.workspace.resolveWorkdir(sid), null)
    assert.equal(await wb.server.app.runtime.workspace.resolveWorkdir(sid, homedir()), null)
    assert.deepEqual(
      await wb.server.app.runtime.workspace.resolveWorkdirDetailed?.(sid, hintDir),
      { dir: hintDir, source: 'client-cwd-hint' },
    )
    wb.setExplicitWorkdir(boundDir, sid)
    assert.equal(await wb.server.app.runtime.workspace.resolveWorkdir(sid, hintDir), boundDir)
  } finally {
    await wb.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan C (daemon bridge): DSH single global bridge isolates concurrent host sessions, preserves leases, respects manual switch & close tombstone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-plan-c-'))
  const dataDir = join(root, 'data')
  const ws1 = join(root, 'conv-1-ws')
  const ws2 = join(root, 'conv-2-ws')
  mkdirSync(ws1, { recursive: true })
  mkdirSync(ws2, { recursive: true })

  const daemon = await startLocalDaemon({ dataDir, port: 0, idleTimeoutMs: 0 })
  const conn = await connectInMemoryBridge(daemon.discovery, {
    clientName: 'dsh-global',
    workdir: null,
    dynamicWorkdir: true,
  })
  try {
    // --dynamic-workdir defers initial attach -> zero empty mcp-xxx garbage sessions before first call
    const dc = new DaemonClient(daemon.discovery)
    const beforeList = await dc.list()
    assert.equal(beforeList.body.sessions.length, 0)

    // Interleaved concurrent calls from two DSH conversations
    const [r1, r2] = await Promise.all([
      conn.client.callTool({
        name: 'webgis_create_point',
        arguments: {
          coordinates: [121.47, 31.23],
          name: 'Conv1 Point',
          __duckmapHostContext: { host: 'dsh', sessionId: 'conv-1', cwd: ws1 },
        },
      }),
      conn.client.callTool({
        name: 'webgis_create_point',
        arguments: {
          coordinates: [116.40, 39.90],
          name: 'Conv2 Point',
          __duckmapHostContext: { host: 'dsh', sessionId: 'conv-2', cwd: ws2 },
        },
      }),
    ])
    assert.equal(JSON.parse(r1.content[0].text).ok, true)
    assert.equal(JSON.parse(r2.content[0].text).ok, true)

    const [st1Res, st2Res] = await Promise.all([
      conn.client.callTool({
        name: 'webgis_get_state',
        arguments: { __duckmapHostContext: { host: 'dsh', sessionId: 'conv-1', cwd: ws1 } },
      }),
      conn.client.callTool({
        name: 'webgis_get_state',
        arguments: { __duckmapHostContext: { host: 'dsh', sessionId: 'conv-2', cwd: ws2 } },
      }),
    ])
    const st1 = JSON.parse(st1Res.content[0].text)
    const st2 = JSON.parse(st2Res.content[0].text)
    assert.equal(st1.sessionId, 'dsh:conv-1')
    assert.equal(st2.sessionId, 'dsh:conv-2')
    assert.equal(st1.workspace.dir, ws1)
    assert.equal(st2.workspace.dir, ws2)
    assert.equal(st1.layerCount, 1)
    assert.equal(st2.layerCount, 1)
    assert.equal(st1.layers[0].name, '创建点 - Conv1 Point')
    assert.equal(st2.layers[0].name, '创建点 - Conv2 Point')

    // Both host sessions keep active leases and no garbage mcp-xxx session exists
    const listAfter = await dc.list()
    assert.equal(listAfter.body.sessions.length, 2)
    for (const s of listAfter.body.sessions) {
      assert.equal(s.activeLeases, 1)
    }

    // Manual create(activate=true) inside conv-1 persists mapping across subsequent conv-1 calls without affecting conv-2
    const manualCreated = JSON.parse((await conn.client.callTool({
      name: 'webgis_session',
      arguments: {
        action: 'create',
        activate: true,
        label: 'Conv1 Scratch',
        __duckmapHostContext: { host: 'dsh', sessionId: 'conv-1', cwd: ws1 },
      },
    })).content[0].text)
    assert.equal(manualCreated.ok, true)
    const scratchId = manualCreated.session.id
    const st1AfterSwitch = JSON.parse((await conn.client.callTool({
      name: 'webgis_get_state',
      arguments: { __duckmapHostContext: { host: 'dsh', sessionId: 'conv-1', cwd: ws1 } },
    })).content[0].text)
    assert.equal(st1AfterSwitch.sessionId, scratchId)
    assert.equal(st1AfterSwitch.layerCount, 0)

    // Switch conv-1 back to dsh:conv-1, dehydrate/snapshot it, then close it -> next conv-1 call must NOT resurrect old snapshot
    await conn.client.callTool({
      name: 'webgis_session',
      arguments: {
        action: 'switch',
        sessionId: 'dsh:conv-1',
        __duckmapHostContext: { host: 'dsh', sessionId: 'conv-1', cwd: ws1 },
      },
    })
    await daemon.server.app.dehydrateSession('dsh:conv-1')
    const closed = JSON.parse((await conn.client.callTool({
      name: 'webgis_session',
      arguments: {
        action: 'close',
        sessionId: 'dsh:conv-1',
        __duckmapHostContext: { host: 'dsh', sessionId: 'conv-1', cwd: ws1 },
      },
    })).content[0].text)
    assert.equal(closed.ok, true)

    const st1Fresh = JSON.parse((await conn.client.callTool({
      name: 'webgis_get_state',
      arguments: { __duckmapHostContext: { host: 'dsh', sessionId: 'conv-1', cwd: ws1 } },
    })).content[0].text)
    assert.notEqual(st1Fresh.sessionId, 'dsh:conv-1')
    assert.equal(st1Fresh.layerCount, 0)

    // conv-2 remained untouched throughout
    const st2Still = JSON.parse((await conn.client.callTool({
      name: 'webgis_get_state',
      arguments: { __duckmapHostContext: { host: 'dsh', sessionId: 'conv-2', cwd: ws2 } },
    })).content[0].text)
    assert.equal(st2Still.sessionId, 'dsh:conv-2')
    assert.equal(st2Still.layerCount, 1)

    await conn.close()
    // Closing bridge releases ALL leases
    const listClosed = await dc.list()
    for (const s of listClosed.body.sessions) {
      assert.equal(s.activeLeases, 0)
    }
  } finally {
    await conn.close().catch(() => {})
    await daemon.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan C (in-process): hostSessionId isolates two sessions cleanly under concurrent calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-inproc-plan-c-'))
  const dataDir = join(root, 'data')
  const ws1 = join(root, 'ws1')
  const ws2 = join(root, 'ws2')
  mkdirSync(ws1, { recursive: true })
  mkdirSync(ws2, { recursive: true })
  const inst = await createDuckMapMcpServer({ port: 0, workdir: null, dataDir, autoOpen: false })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'inproc-dsh', version: '1.0.0' })
  await Promise.all([
    inst.mcpServer.connect(serverTransport),
    client.connect(clientTransport),
  ])
  try {
    await Promise.all([
      client.callTool({
        name: 'webgis_create_point',
        arguments: { coordinates: [121.4, 31.2], name: 'P1', __duckmapHostContext: { host: 'dsh', sessionId: 'ip-1', cwd: ws1 } },
      }),
      client.callTool({
        name: 'webgis_create_point',
        arguments: { coordinates: [116.4, 39.9], name: 'P2', __duckmapHostContext: { host: 'dsh', sessionId: 'ip-2', cwd: ws2 } },
      }),
    ])
    const [s1, s2] = await Promise.all([
      client.callTool({ name: 'webgis_get_state', arguments: { __duckmapHostContext: { host: 'dsh', sessionId: 'ip-1', cwd: ws1 } } }),
      client.callTool({ name: 'webgis_get_state', arguments: { __duckmapHostContext: { host: 'dsh', sessionId: 'ip-2', cwd: ws2 } } }),
    ])
    const j1 = JSON.parse(s1.content[0].text)
    const j2 = JSON.parse(s2.content[0].text)
    assert.equal(j1.sessionId, 'dsh:ip-1')
    assert.equal(j2.sessionId, 'dsh:ip-2')
    assert.equal(j1.workspace.dir, ws1)
    assert.equal(j2.workspace.dir, ws2)
    assert.equal(j1.layerCount, 1)
    assert.equal(j2.layerCount, 1)
  } finally {
    await client.close().catch(() => {})
    await inst.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan D: compareSemver table-driven + daemon /shutdown auth/busy/idle + version mismatch takeover & protection', async () => {
  // 1) SemVer comparison
  assert.ok(compareSemver('0.4.0-dev.0', '0.4.0-rc.2') < 0)
  assert.ok(compareSemver('0.4.0-rc.2', '0.4.0-rc.10') < 0)
  assert.ok(compareSemver('0.4.0-rc.10', '0.4.0') < 0)
  assert.ok(compareSemver('0.4.0', '0.4.1') < 0)
  assert.equal(compareSemver('0.4.0-rc.2+build.1', '0.4.0-rc.2+build.2'), 0)

  // 2) /webgis/_daemon/shutdown auth, 405, 409 busy, 200 idle
  const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-plan-d-'))
  const dataDir = join(root, 'data')
  const daemon = await startLocalDaemon({ dataDir, port: 0, idleTimeoutMs: 0 })
  try {
    // Unauthorized -> 401
    const unauth = await fetch(`${daemon.url}/webgis/_daemon/shutdown`, { method: 'POST' })
    assert.equal(unauth.status, 401)
    // GET -> 405
    const wrongMethod = await fetch(`${daemon.url}/webgis/_daemon/shutdown`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${daemon.discovery.token}` },
    })
    assert.equal(wrongMethod.status, 405)

    // With active lease -> 409 DAEMON_BUSY
    const dc = new DaemonClient(daemon.discovery)
    const attached = await dc.attach({ explicitSessionId: 'busy-sess', leaseId: 'lease-busy', bridgePid: process.pid })
    assert.equal(attached.status, 200)
    const busyRes = await dc.shutdown()
    assert.equal(busyRes.status, 409)
    assert.equal(busyRes.body.code, 'DAEMON_BUSY')

    // Release lease -> 200 SHUTTING_DOWN and daemon closes cleanly (inFlightCalls does not self-block)
    await dc.release('busy-sess', 'lease-busy')
    const okRes = await dc.shutdown()
    assert.equal(okRes.status, 200)
    assert.equal(okRes.body.code, 'SHUTTING_DOWN')
    await daemon.closed
    assert.equal(await readDaemonDiscovery(dataDir), null)

    // 3) Older client encountering NEWER running daemon -> throws DAEMON_VERSION_MISMATCH, never overwrites daemon.json
    const newerDaemon = await startLocalDaemon({ dataDir, port: 0, idleTimeoutMs: 0 })
    try {
      const beforeDisc = await readDaemonDiscovery(dataDir)
      await assert.rejects(
        () => ensureDaemonRunning({ dataDir, expectedVersion: '0.4.0-dev.0', startTimeoutMs: 2000 }),
        (err) => err instanceof DaemonUnavailableError && err.code === 'DAEMON_VERSION_MISMATCH',
      )
      const afterDisc = await readDaemonDiscovery(dataDir)
      assert.deepEqual(afterDisc, beforeDisc)
    } finally {
      await newerDaemon.close()
    }

    // 4) Newer client encountering idle OLDER daemon -> gracefully shuts down old daemon and spawns current version
    let oldShutdownRequested = false
    const fakeToken = 'a'.repeat(48)
    const fakeOldId = 'daemon-fake-old'
    const fakeOldServer = createServer((req, res) => {
      if (req.url === '/webgis/_daemon/health' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          version: '0.4.0-dev.0',
          instanceId: fakeOldId,
          workerId: fakeOldId,
          pid: process.pid,
          port: fakeOldPort,
          startedAt: Date.now(),
          activeSessions: 0,
          activeLeases: 0,
          inFlightCalls: 0,
          sseClients: 0,
          activeGeoJobs: 0,
          runningSql: 0,
        }))
        return
      }
      if (req.url === '/webgis/_daemon/shutdown' && req.method === 'POST') {
        oldShutdownRequested = true
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, code: 'SHUTTING_DOWN' }))
        setImmediate(() => fakeOldServer.close())
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => fakeOldServer.listen(0, '127.0.0.1', r))
    const fakeOldPort = fakeOldServer.address().port
    const upgradeDataDir = join(root, 'data-upgrade')
    await writeDaemonDiscovery(upgradeDataDir, {
      version: '0.4.0-dev.0',
      instanceId: fakeOldId,
      pid: process.pid,
      port: fakeOldPort,
      token: fakeToken,
      startedAt: Date.now(),
    })

    const cliPath = resolve(import.meta.dirname, '../dist/cli.js')
    const upgraded = await ensureDaemonRunning({
      dataDir: upgradeDataDir,
      daemonEntry: cliPath,
      port: 0,
      idleTimeoutMs: 5000,
    })
    try {
      assert.equal(oldShutdownRequested, true)
      assert.notEqual(upgraded.instanceId, fakeOldId)
      const curDisc = await readDaemonDiscovery(upgradeDataDir)
      assert.equal(curDisc?.instanceId, upgraded.instanceId)
    } finally {
      const uc = new DaemonClient(upgraded)
      await uc.shutdown().catch(() => {})
    }
  } finally {
    await daemon.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})
