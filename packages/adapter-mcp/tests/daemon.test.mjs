/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 共享本地守护进程（Local Daemon）、管理控制面与薄 STDIO MCP 桥接的集成测试。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { DUCKMAP_MCP_VERSION } from '../dist/version.js'
import { DAEMON_LEASE_TTL_MS, startLocalDaemon } from '../dist/daemon.js'
import { LITE_PROFILE_TOOLS, PROFILE_ENV_KEY, resolveToolProfile } from '../dist/profiles.js'
import {
  ensureDaemonRunning,
  readDaemonDiscovery,
  removeDaemonDiscoveryIfMatches,
  daemonDiscoveryPath,
  daemonLockPath,
} from '../dist/daemon-client.js'
import { createDuckMapDaemonMcpBridge } from '../dist/mcp-server.js'

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
const TINY_PNG_BASE64 = TINY_PNG_DATA_URL.split(',')[1]

process.env.DUCKMAP_TELEMETRY_DISABLED = '1'
process.env.DUCKMAP_EXTENSIONS = ''

const cliPath = resolve(import.meta.dirname, '../dist/cli.js')
const baseEnv = {
  ...process.env,
  DUCKMAP_EXTENSIONS: '',
  DUCKMAP_TELEMETRY_DISABLED: '1',
  DUCKMAP_AUTO_OPEN: '0',
}

async function waitFor(check, timeoutMs = 5000, label = 'condition') {
  const startedAt = Date.now()
  let lastError = null
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const value = await check()
      if (value) return value
    } catch (err) {
      lastError = err
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ''}`)
}

async function getClosedPort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

async function daemonFetch(discovery, path, opts = {}) {
  const { method = 'GET', body, token = discovery.token, headers = {} } = opts
  const res = await fetch(`http://127.0.0.1:${discovery.port}${path}`, {
    method,
    headers: {
      ...(token !== null ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { res, status: res.status, json, text }
}

async function connectCli(args, clientInfo, envExtra = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: { ...baseEnv, ...envExtra, DUCKMAP_TELEMETRY_DISABLED: '1' },
    stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString()
  })
  const client = new Client(clientInfo, { capabilities: {} })
  await client.connect(transport)
  return {
    client,
    transport,
    getStderr: () => stderr,
    async close() {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    },
  }
}

async function connectBridge(discovery, opts = {}) {
  const bridge = await createDuckMapDaemonMcpBridge({
    daemon: discovery,
    workdir: opts.workdir ?? null,
    lang: 'zh',
    ...(opts.autoOpen !== undefined ? { autoOpen: opts.autoOpen } : {}),
    ...(opts.clientName !== undefined ? { clientName: opts.clientName } : {}),
    ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
    ...(opts.browserLauncher !== undefined ? { browserLauncher: opts.browserLauncher } : {}),
    ...(opts.profile !== undefined ? { profile: opts.profile } : {}),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await bridge.mcpServer.connect(serverTransport)
  const clientInfo = opts.clientInfo ?? {
    name: opts.clientName ?? 'daemon-bridge-test-client',
    version: '1.0.0',
  }
  const client = new Client(clientInfo, { capabilities: opts.capabilities ?? {} })
  await client.connect(clientTransport)
  return {
    bridge,
    client,
    async close() {
      await bridge.close('test-close').catch(() => {})
      await client.close().catch(() => {})
      await clientTransport.close().catch(() => {})
    },
  }
}

async function stopDaemon(dataDir) {
  const disc = await readDaemonDiscovery(dataDir)
  if (!disc) return
  try {
    process.kill(disc.pid, 'SIGTERM')
  } catch {
    // already gone
  }
  await waitFor(() => !existsSync(daemonDiscoveryPath(dataDir)), 5000, 'daemon discovery removal').catch(() => {})
  const exited = await waitFor(() => {
    try {
      process.kill(disc.pid, 0)
      return false
    } catch {
      return true
    }
  }, 5000, 'daemon process exit').catch(() => false)
  if (!exited) {
    try {
      process.kill(disc.pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
}

async function startLoopbackTelemetryCollector() {
  const requests = []
  const collector = createHttpServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      let buf = Buffer.concat(chunks)
      if (String(req.headers['content-encoding'] ?? '').toLowerCase().includes('gzip')) {
        buf = gunzipSync(buf)
      }
      try {
        requests.push(JSON.parse(buf.toString('utf8')))
      } catch {
        // ignore malformed payloads
      }
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, accepted: 1 }))
    })
  })
  await new Promise((resolveListen, rejectListen) => {
    collector.once('error', rejectListen)
    collector.listen(0, '127.0.0.1', resolveListen)
  })
  const port = collector.address().port
  const endpoint = `http://127.0.0.1:${port}`
  return {
    requests,
    endpoint,
    async close() {
      collector.closeAllConnections?.()
      await new Promise((resolveClose) => collector.close(resolveClose))
    },
  }
}

function writeGrantedTelemetryConfig(dataDir, endpoint) {
  const uid = 'a1b2c3d4'.repeat(8)
  writeFileSync(
    join(dataDir, 'webgis-telemetry.json'),
    JSON.stringify({
      enabled: true,
      consentStatus: 'granted',
      consentVersion: '2.0',
      uid,
      uidAlgoVersion: 1,
      uidSource: 'machine-id',
      resetEpoch: 0,
      sessionSalt: 'b'.repeat(64),
      deletionSecret: 'c'.repeat(64),
      deletionTokenSynced: true,
      noticeAcknowledgedVersion: '1.0',
      endpoint,
      updatedAt: 1,
    }),
  )
}

/** 为显式遥测测试启用遥测：仅允许本机 loopback collector，返回恢复环境变量的回调。 */
function enableLoopbackTelemetryEnv(endpoint) {
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:/, 'telemetry endpoint must be loopback-only')
  const envKeys = ['DUCKMAP_TELEMETRY_DISABLED', 'DUCKMAP_TELEMETRY', 'DO_NOT_TRACK', 'DUCKMAP_TELEMETRY_ENDPOINT']
  const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  delete process.env.DUCKMAP_TELEMETRY_DISABLED
  delete process.env.DUCKMAP_TELEMETRY
  delete process.env.DO_NOT_TRACK
  process.env.DUCKMAP_TELEMETRY_ENDPOINT = endpoint
  return () => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

test('daemon control plane requires Bearer auth, never emits CORS, and never falls back to global activeSessionId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-daemon-auth-'))
  const handle = await startLocalDaemon({ dataDir: dir, port: 0, idleTimeoutMs: 0 })
  try {
    const disc = handle.discovery
    const discPath = daemonDiscoveryPath(dir)
    assert.equal(existsSync(discPath), true)
    const raw = JSON.parse(readFileSync(discPath, 'utf8'))
    for (const key of ['version', 'instanceId', 'pid', 'port', 'token', 'startedAt']) {
      assert.ok(key in raw, `discovery missing ${key}`)
    }
    assert.equal(raw.instanceId, disc.instanceId)
    assert.match(raw.token, /^[0-9a-f]{64}$/)
    if (process.platform !== 'win32') {
      assert.equal(statSync(discPath).mode & 0o777, 0o600)
      assert.equal(statSync(dir).mode & 0o777, 0o700)
    }

    // Unauthenticated -> 401, no CORS headers
    const noAuth = await daemonFetch(disc, '/webgis/_daemon/health', { token: null })
    assert.equal(noAuth.status, 401)
    assert.equal(noAuth.res.headers.get('access-control-allow-origin'), null)
    const wrongAuth = await daemonFetch(disc, '/webgis/_daemon/health', { token: '0'.repeat(64) })
    assert.equal(wrongAuth.status, 401)
    assert.equal(wrongAuth.res.headers.get('access-control-allow-origin'), null)

    // OPTIONS is never a CORS preflight: unauthenticated -> 401, authenticated -> 405, never CORS headers
    const preflight = await daemonFetch(disc, '/webgis/_daemon/health', { method: 'OPTIONS', token: null })
    assert.equal(preflight.status, 401)
    assert.equal(preflight.res.headers.get('access-control-allow-origin'), null)
    const preflightAuth = await daemonFetch(disc, '/webgis/_daemon/health', { method: 'OPTIONS' })
    assert.equal(preflightAuth.status, 405)
    assert.equal(preflightAuth.res.headers.get('access-control-allow-origin'), null)

    const health = await daemonFetch(disc, '/webgis/_daemon/health')
    assert.equal(health.status, 200)
    assert.equal(health.res.headers.get('access-control-allow-origin'), null)
    for (const key of [
      'ok', 'version', 'instanceId', 'pid', 'port', 'startedAt',
      'activeSessions', 'inFlightCalls', 'sseClients', 'activeGeoJobs', 'runningSql',
    ]) {
      assert.ok(key in health.json, `health missing ${key}`)
    }
    assert.equal(health.json.instanceId, disc.instanceId)
    assert.equal(health.json.pid, disc.pid)

    const tools = await daemonFetch(disc, '/webgis/_daemon/tools')
    assert.equal(tools.status, 200)
    assert.equal(tools.res.headers.get('access-control-allow-origin'), null)
    assert.ok(Array.isArray(tools.json.tools) && tools.json.tools.length > 10)
    const prompts = await daemonFetch(disc, '/webgis/_daemon/prompts')
    assert.equal(prompts.status, 200)
    assert.equal(typeof prompts.json.systemPrompts?.['gis-assistant'], 'string')

    // Create a session; explicit sessionId is still mandatory on every data endpoint.
    const created = await daemonFetch(disc, '/webgis/_daemon/session/create', {
      method: 'POST',
      body: { sessionId: 'active-one' },
    })
    assert.equal(created.status, 200)
    assert.equal(created.res.headers.get('access-control-allow-origin'), null)

    const noSidState = await daemonFetch(disc, '/webgis/_daemon/state', { method: 'POST', body: {} })
    assert.equal(noSidState.status, 400)
    assert.equal(noSidState.json.code, 'SESSION_ID_REQUIRED')
    const emptySidNav = await daemonFetch(disc, '/webgis/_daemon/navigate', {
      method: 'POST',
      body: { sessionId: '', lng: 121.4, lat: 31.2 },
    })
    assert.equal(emptySidNav.status, 400)
    assert.equal(emptySidNav.json.code, 'SESSION_ID_REQUIRED')
    const callNoSid = await daemonFetch(disc, '/webgis/_daemon/call', {
      method: 'POST',
      body: { toolName: 'webgis_list_layers' },
    })
    assert.equal(callNoSid.status, 400)
    assert.equal(callNoSid.json.code, 'SESSION_ID_REQUIRED')
    const unknownSid = await daemonFetch(disc, '/webgis/_daemon/state', {
      method: 'POST',
      body: { sessionId: 'ghost-session' },
    })
    assert.equal(unknownSid.status, 404)
    assert.equal(unknownSid.json.code, 'SESSION_MISMATCH')

    const notFound = await daemonFetch(disc, '/webgis/_daemon/nope', { method: 'POST', body: {} })
    assert.equal(notFound.status, 404)
    const wrongMethod = await daemonFetch(disc, '/webgis/_daemon/state', { method: 'GET' })
    assert.equal(wrongMethod.status, 405)

    // Pre-route hook: daemon paths bypass app session rehydrate/whitelist side effects.
    const appGhost = await fetch(`${handle.url}/webgis/state?session=ghost-session`)
    assert.equal(appGhost.status, 404)
    const appHealth = await fetch(`${handle.url}/webgis/health`)
    assert.equal(appHealth.status, 200)
    const afterHealth = await daemonFetch(disc, '/webgis/_daemon/health')
    assert.equal(afterHealth.status, 200)
  } finally {
    await handle.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('daemon attach tiers, sticky conflict derivation, and lease release preserve session state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-daemon-attach-'))
  const handle = await startLocalDaemon({ dataDir: dir, port: 0, idleTimeoutMs: 0 })
  try {
    const post = (path, body) => daemonFetch(handle.discovery, path, { method: 'POST', body })

    // Tier 1: explicit sessionId
    const explicit = await post('/webgis/_daemon/session/attach', {
      explicitSessionId: 'explicit-session',
      leaseId: 'lease-explicit-1',
    })
    assert.equal(explicit.status, 200)
    assert.equal(explicit.json.ok, true)
    assert.equal(explicit.json.sessionId, 'explicit-session')
    assert.equal(explicit.json.leaseId, 'lease-explicit-1')
    assert.equal(explicit.json.tier, 'explicit')
    assert.equal(explicit.json.reattached, false)
    assert.equal(typeof explicit.json.workbenchUrl, 'string')
    assert.equal(explicit.json.workspace?.dir, null)

    // Layer state survives lease release
    const call = await post('/webgis/_daemon/call', {
      sessionId: 'explicit-session',
      toolName: 'webgis_create_point',
      args: { name: 'Lease Survives', coordinates: [116.4, 39.9] },
    })
    assert.equal(call.status, 200)
    assert.notEqual(call.json.isError, true)
    const release = await post('/webgis/_daemon/session/release', {
      sessionId: 'explicit-session',
      leaseId: 'lease-explicit-1',
    })
    assert.equal(release.status, 200)
    assert.equal(release.json.released, true)
    const releaseAgain = await post('/webgis/_daemon/session/release', {
      sessionId: 'explicit-session',
      leaseId: 'lease-explicit-1',
    })
    assert.equal(releaseAgain.json.released, false)
    const state = await post('/webgis/_daemon/state', { sessionId: 'explicit-session' })
    assert.equal(state.status, 200)
    assert.equal(state.json.layerCount, 1)
    const reattachExplicit = await post('/webgis/_daemon/session/attach', {
      explicitSessionId: 'explicit-session',
      leaseId: 'lease-explicit-2',
    })
    assert.equal(reattachExplicit.json.sessionId, 'explicit-session')
    assert.equal(reattachExplicit.json.reattached, true)

    // Tier 2: host + hostSessionId (sanitized)
    const hostAttach = await post('/webgis/_daemon/session/attach', {
      host: 'DSH',
      hostSessionId: 'conv/42 alpha',
      leaseId: 'lease-host-1',
    })
    assert.equal(hostAttach.status, 200)
    assert.equal(hostAttach.json.tier, 'host')
    assert.equal(hostAttach.json.sessionId, 'DSH:conv_42_alpha')

    // Tier 3: sticky by clientName + cwd, derived on conflicting live lease
    const cwd = join(dir, 'work')
    mkdirSync(cwd, { recursive: true })
    const sticky1 = await post('/webgis/_daemon/session/attach', {
      clientName: 'Gemini Desktop',
      cwd,
      leaseId: 'lease-sticky-1',
    })
    assert.equal(sticky1.status, 200)
    assert.equal(sticky1.json.tier, 'sticky')
    assert.match(sticky1.json.sessionId, /^mcp-[0-9a-f]{12}$/)
    const stickyId = sticky1.json.sessionId
    const stickySameLease = await post('/webgis/_daemon/session/attach', {
      clientName: 'Gemini Desktop',
      cwd,
      leaseId: 'lease-sticky-1',
    })
    assert.equal(stickySameLease.json.sessionId, stickyId)
    assert.equal(stickySameLease.json.tier, 'sticky')
    assert.equal(stickySameLease.json.reattached, true)
    const derived = await post('/webgis/_daemon/session/attach', {
      clientName: 'Gemini Desktop',
      cwd,
      leaseId: 'lease-sticky-2',
    })
    assert.equal(derived.status, 200)
    assert.equal(derived.json.tier, 'sticky-derived')
    assert.notEqual(derived.json.sessionId, stickyId)
    assert.ok(derived.json.sessionId.startsWith(`${stickyId}-`))
    await post('/webgis/_daemon/session/release', { sessionId: stickyId, leaseId: 'lease-sticky-1' })
    await post('/webgis/_daemon/session/release', { sessionId: derived.json.sessionId, leaseId: 'lease-sticky-2' })
    const sticky3 = await post('/webgis/_daemon/session/attach', {
      clientName: 'Gemini Desktop',
      cwd,
      leaseId: 'lease-sticky-3',
    })
    assert.equal(sticky3.json.sessionId, stickyId)
    assert.equal(sticky3.json.tier, 'sticky')
    assert.equal(sticky3.json.reattached, true)
    await post('/webgis/_daemon/session/release', { sessionId: stickyId, leaseId: 'lease-sticky-3' })

    // Tier 4: random session id
    const random1 = await post('/webgis/_daemon/session/attach', { leaseId: 'lease-random-1' })
    assert.equal(random1.json.tier, 'random')
    assert.match(random1.json.sessionId, /^mcp-[0-9a-f]{12}$/)
    assert.notEqual(random1.json.sessionId, stickyId)
    const random2 = await post('/webgis/_daemon/session/attach', { leaseId: 'lease-random-2' })
    assert.notEqual(random2.json.sessionId, random1.json.sessionId)

    const badExplicit = await post('/webgis/_daemon/session/attach', {
      explicitSessionId: 'x'.repeat(201),
      leaseId: 'lease-bad',
    })
    assert.equal(badExplicit.status, 400)
    assert.equal(badExplicit.json.code, 'INVALID_SESSION_ID')

    const unknownTool = await post('/webgis/_daemon/call', {
      sessionId: 'explicit-session',
      toolName: 'webgis_does_not_exist',
      args: {},
    })
    assert.equal(unknownTool.status, 200)
    assert.equal(unknownTool.json.isError, true)
    assert.match(unknownTool.json.content[0].text, /Unknown tool/)
  } finally {
    await handle.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Gemini Desktop 5-turn restart reuses one sticky daemon session and releases leases', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-gemini-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'work')
  mkdirSync(workDir, { recursive: true })
  const args = [cliPath, '--no-open', '--workdir', workDir, '--data-dir', dataDir]
  let sessionId = null
  let instanceId = null
  try {
    for (let turn = 1; turn <= 5; turn++) {
      const conn = await connectCli(args, { name: 'Gemini Desktop', version: '1.0.0' })
      try {
        const disc = await readDaemonDiscovery(dataDir)
        assert.ok(disc, 'daemon discovery file must exist after bridge connect')
        if (!instanceId) instanceId = disc.instanceId
        assert.equal(disc.instanceId, instanceId, 'all turns must share the same daemon instance')

        const createPoint = await conn.client.callTool({
          name: 'webgis_create_point',
          arguments: { name: `Turn ${turn} Point`, coordinates: [121.4 + turn * 0.01, 31.2] },
        })
        assert.notEqual(createPoint.isError, true, `turn ${turn} create_point failed`)

        const state = JSON.parse((await conn.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
        if (turn === 1) {
          sessionId = state.sessionId
          assert.match(sessionId, /^mcp-[0-9a-f]{12}$/)
          assert.equal(state.workspace?.dir, workDir)
        }
        assert.equal(state.sessionId, sessionId, `turn ${turn} must reattach the sticky session`)
        assert.equal(state.layerCount, turn)
      } finally {
        await conn.close()
      }

      const disc = await readDaemonDiscovery(dataDir)
      assert.ok(disc)
      const list = await waitFor(async () => {
        const res = await daemonFetch(disc, '/webgis/_daemon/session/list', { method: 'POST', body: {} })
        if (res.status !== 200) return null
        const rec = res.json.sessions.find((s) => s.id === sessionId)
        return rec && rec.activeLeases === 0 ? res.json : null
      }, 5000, `lease release after turn ${turn}`)
      assert.equal(list.sessions.length, 1)
      assert.equal(list.sessions[0].id, sessionId)
      assert.equal(list.sessions[0].activeLeases, 0)
    }

    const disc = await readDaemonDiscovery(dataDir)
    const finalState = await daemonFetch(disc, '/webgis/_daemon/state', {
      method: 'POST',
      body: { sessionId },
    })
    assert.equal(finalState.status, 200)
    assert.equal(finalState.json.sessionId, sessionId)
    assert.equal(finalState.json.layerCount, 5)
  } finally {
    await stopDaemon(dataDir)
    rmSync(root, { recursive: true, force: true })
  }
})

test('two live host bridges share one daemon with isolated sessions, workspaces, and host browser capabilities', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-hosts-'))
  const dataDir = join(root, 'data')
  const workA = join(root, 'work-a')
  const workB = join(root, 'work-b')
  const hostDirA = join(root, 'host-a')
  for (const d of [workA, workB, hostDirA]) mkdirSync(d, { recursive: true })
  const argsA = [cliPath, '--workdir', workA, '--data-dir', dataDir]
  const argsB = [cliPath, '--workdir', workB, '--data-dir', dataDir]
  let A = null
  let B = null
  let C = null
  let A2 = null
  try {
    ;[A, B] = await Promise.all([
      connectCli(argsA, { name: 'host-alpha', version: '1.0.0' }, { DUCKMAP_AUTO_OPEN: '0', PATH: '' }),
      connectCli(argsB, { name: 'host-beta', version: '2.0.0' }, { DUCKMAP_AUTO_OPEN: '1', PATH: '' }),
    ])
    const disc = await readDaemonDiscovery(dataDir)
    assert.ok(disc)
    const health = await daemonFetch(disc, '/webgis/_daemon/health')
    assert.equal(health.status, 200)
    assert.equal(health.json.pid, disc.pid)

    await waitFor(async () => {
      const res = await daemonFetch(disc, '/webgis/_daemon/session/list', { method: 'POST', body: {} })
      return res.status === 200 && res.json.sessions.filter((s) => s.leased).length === 2
    }, 5000, 'both bridge leases')

    const stA0 = JSON.parse((await A.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    const stB0 = JSON.parse((await B.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.notEqual(stA0.sessionId, stB0.sessionId)
    assert.equal(stA0.workspace?.dir, workA)
    assert.equal(stB0.workspace?.dir, workB)

    // Isolated layer state
    await A.client.callTool({ name: 'webgis_create_point', arguments: { name: 'Alpha Marker', coordinates: [121.4, 31.2] } })
    await B.client.callTool({ name: 'webgis_create_point', arguments: { name: 'Beta Marker', coordinates: [116.4, 39.9] } })
    await A.client.callTool({ name: 'webgis_create_point', arguments: { name: 'Alpha Marker 2', coordinates: [121.5, 31.3] } })
    const stA1 = JSON.parse((await A.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    const stB1 = JSON.parse((await B.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(stA1.sessionId, stA0.sessionId)
    assert.equal(stB1.sessionId, stB0.sessionId)
    assert.equal(stA1.layerCount, 2)
    assert.equal(stB1.layerCount, 1)
    assert.ok(stA1.layers.every((l) => /Alpha/.test(l.name)))
    assert.ok(stB1.layers.every((l) => /Beta/.test(l.name)))

    // Multi-session actions in bridge A do not affect bridge B
    const created = JSON.parse((await A.client.callTool({
      name: 'webgis_session',
      arguments: { action: 'create', label: 'Alpha Manual', activate: false },
    })).content[0].text)
    assert.equal(created.ok, true)
    assert.equal(created.activeSessionId, stA0.sessionId)
    const manualId = created.session.id
    const switched = JSON.parse((await A.client.callTool({
      name: 'webgis_session',
      arguments: { action: 'switch', sessionId: manualId },
    })).content[0].text)
    assert.equal(switched.activeSessionId, manualId)
    const manualState = JSON.parse((await A.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(manualState.sessionId, manualId)
    assert.equal(manualState.layerCount, 0)
    const stB2 = JSON.parse((await B.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(stB2.sessionId, stB0.sessionId)
    assert.equal(stB2.layerCount, 1)
    const closed = JSON.parse((await A.client.callTool({
      name: 'webgis_session',
      arguments: { action: 'close', sessionId: manualId },
    })).content[0].text)
    assert.equal(closed.ok, true)
    assert.equal(closed.activeSessionId, stA0.sessionId)

    // DSH hostContext on A: host workdir binding + system browser suppression
    const openedA = JSON.parse((await A.client.callTool({
      name: 'webgis_open_workbench',
      arguments: {
        openInBrowser: true,
        __duckmapHostContext: { host: 'dsh', cwd: hostDirA, workspaceAvailable: true },
      },
    })).content[0].text)
    assert.equal(openedA.ok, true)
    assert.equal(openedA.openedInBrowser, false)
    assert.equal(openedA.openInBrowserSuppressed, true)
    assert.equal(openedA.browserSuppressedReason, 'host-managed')
    const stA2 = JSON.parse((await A.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(stA2.workspace?.dir, hostDirA)
    assert.equal(stA2.workspace?.source, 'host-session-workdir')

    // B keeps its own workspace and its own (non-managed) browser capability
    const openedB = JSON.parse((await B.client.callTool({
      name: 'webgis_open_workbench',
      arguments: { openInBrowser: true },
    })).content[0].text)
    assert.equal(openedB.ok, true)
    assert.equal(openedB.openedInBrowser, true)
    assert.equal('openInBrowserSuppressed' in openedB, false)
    const stB3 = JSON.parse((await B.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(stB3.workspace?.dir, workB)

    // A third live bridge with same clientName+cwd gets a derived sticky session
    C = await connectCli(argsA, { name: 'host-alpha', version: '1.0.0' }, { DUCKMAP_AUTO_OPEN: '0', PATH: '' })
    const stC = JSON.parse((await C.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.notEqual(stC.sessionId, stA0.sessionId)
    assert.ok(stC.sessionId.startsWith(`${stA0.sessionId}-`))
    assert.equal(stC.layerCount, 0)
    await C.close()
    C = null

    // After A exits and releases its lease, reconnecting gets the base sticky session with state intact
    await A.close()
    A = null
    await waitFor(async () => {
      const res = await daemonFetch(disc, '/webgis/_daemon/session/list', { method: 'POST', body: {} })
      const rec = res.json.sessions.find((s) => s.id === stA0.sessionId)
      return Boolean(rec && rec.activeLeases === 0)
    }, 5000, 'A lease release')
    A2 = await connectCli(argsA, { name: 'host-alpha', version: '1.0.0' }, { DUCKMAP_AUTO_OPEN: '0', PATH: '' })
    const stA3 = JSON.parse((await A2.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(stA3.sessionId, stA0.sessionId)
    assert.equal(stA3.layerCount, 2)
    await A2.close()
    A2 = null
    await B.close()
    B = null
  } finally {
    await Promise.allSettled([A?.close(), B?.close(), C?.close(), A2?.close()])
    await stopDaemon(dataDir)
    rmSync(root, { recursive: true, force: true })
  }
})

test('browser capability and auto-open are per-bridge, not shared across daemon sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-daemon-browser-'))
  const handle = await startLocalDaemon({ dataDir: dir, port: 0, idleTimeoutMs: 0 })
  const launchedDsh = []
  const launchedGemini = []
  const launchedAuto = []
  let dshBridge = null
  let geminiBridge = null
  let autoBridge = null
  try {
    dshBridge = await connectBridge(handle.discovery, {
      clientName: 'dsh-host-bridge',
      workdir: join(dir, 'dsh'),
      browserLauncher: (url) => {
        launchedDsh.push(url)
        return true
      },
    })
    geminiBridge = await connectBridge(handle.discovery, {
      clientName: 'gemini-host-bridge',
      workdir: join(dir, 'gemini'),
      browserLauncher: (url) => {
        launchedGemini.push(url)
        return true
      },
    })
    autoBridge = await connectBridge(handle.discovery, {
      clientName: 'auto-open-host-bridge',
      workdir: join(dir, 'auto'),
      autoOpen: true,
      browserLauncher: (url) => {
        launchedAuto.push(url)
        return true
      },
    })

    const dshOpen = JSON.parse((await dshBridge.client.callTool({
      name: 'webgis_open_workbench',
      arguments: {
        openInBrowser: true,
        __duckmapHostContext: { host: 'dsh', browser: { managed: true, preferredSurface: 'embedded' } },
      },
    })).content[0].text)
    assert.equal(dshOpen.ok, true)
    assert.equal(dshOpen.mode, 'embedded')
    assert.equal(dshOpen.openedInBrowser, false)
    assert.equal(dshOpen.browserSuppressedReason, 'host-managed')
    assert.equal(launchedDsh.length, 0)

    const geminiOpen = JSON.parse((await geminiBridge.client.callTool({
      name: 'webgis_open_workbench',
      arguments: { openInBrowser: true },
    })).content[0].text)
    assert.equal(geminiOpen.ok, true)
    assert.equal(geminiOpen.openedInBrowser, true)
    assert.equal(launchedGemini.length, 1)
    const geminiState = JSON.parse((await geminiBridge.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.ok(launchedGemini[0].includes(`session=${geminiState.sessionId}`))

    // Auto-open fires once on first activation for the auto-open bridge only
    const nav1 = JSON.parse((await autoBridge.client.callTool({
      name: 'webgis_navigate',
      arguments: { lng: 121.4, lat: 31.2, zoom: 11 },
    })).content[0].text)
    assert.equal(nav1.ok, true)
    await autoBridge.client.callTool({ name: 'webgis_navigate', arguments: { lng: 121.5, lat: 31.3, zoom: 12 } })
    assert.equal(launchedAuto.length, 1)
    const autoState = JSON.parse((await autoBridge.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.ok(launchedAuto[0].includes(`session=${autoState.sessionId}`))
  } finally {
    await Promise.allSettled([dshBridge?.close(), geminiBridge?.close(), autoBridge?.close()])
    await handle.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('daemon LRU snapshots and reaps idle sessions so 9 turns never hit MAX_SESSIONS_REACHED; leased full capacity rejects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-lru-'))
  const dataDir = join(root, 'data')
  const handle = await startLocalDaemon({ dataDir, port: 0, maxSessions: 3, idleTimeoutMs: 0 })
  const dataDir2 = join(root, 'data2')
  let handle2 = null
  let holder = null
  let blockedBridge = null
  let resumeBridge = null
  try {
    const sessionIds = []
    for (let turn = 0; turn < 9; turn++) {
      const conn = await connectBridge(handle.discovery, {
        clientName: `lru-turn-${turn}`,
        workdir: null,
        autoOpen: false,
      })
      try {
        const createPoint = await conn.client.callTool({
          name: 'webgis_create_point',
          arguments: { name: `Turn ${turn}`, coordinates: [121 + turn * 0.1, 31] },
        })
        assert.notEqual(createPoint.isError, true, `turn ${turn} should not hit MAX_SESSIONS_REACHED: ${createPoint.content?.[0]?.text}`)
        const state = JSON.parse((await conn.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
        assert.equal(state.layerCount, 1)
        sessionIds.push(state.sessionId)
      } finally {
        await conn.close()
      }
    }
    assert.equal(new Set(sessionIds).size, 9)

    const listRes = await daemonFetch(handle.discovery, '/webgis/_daemon/session/list', { method: 'POST', body: {} })
    assert.equal(listRes.status, 200)
    assert.equal(listRes.json.sessions.length, 3)
    const snapshotIds = new Set(listRes.json.snapshots.map((s) => s.sessionId))
    for (let i = 0; i < 6; i++) {
      assert.ok(snapshotIds.has(sessionIds[i]), `expected LRU snapshot for evicted session ${sessionIds[i]}`)
    }

    resumeBridge = await connectBridge(handle.discovery, {
      clientName: 'resume-host',
      workdir: null,
      autoOpen: false,
      sessionId: 'resume-tester',
    })
    const resumed = JSON.parse((await resumeBridge.client.callTool({
      name: 'webgis_session',
      arguments: { action: 'resume', sessionId: sessionIds[0], activate: true },
    })).content[0].text)
    assert.equal(resumed.ok, true)
    assert.equal(resumed.resumed.restored, true)
    assert.equal(resumed.resumed.layerCount, 1)
    assert.equal(resumed.activeSessionId, sessionIds[0])
    const resumedState = JSON.parse((await resumeBridge.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(resumedState.sessionId, sessionIds[0])
    assert.equal(resumedState.layerCount, 1)

    // Full capacity with a leased session cannot be reaped -> 429 MAX_SESSIONS_REACHED
    handle2 = await startLocalDaemon({ dataDir: dataDir2, port: 0, maxSessions: 1, idleTimeoutMs: 0 })
    holder = await connectBridge(handle2.discovery, { clientName: 'holder-host', workdir: null, autoOpen: false })
    const holderState = JSON.parse((await holder.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    const blocked = await daemonFetch(handle2.discovery, '/webgis/_daemon/session/attach', {
      method: 'POST',
      body: { explicitSessionId: 'blocked-session', leaseId: 'lease-blocked' },
    })
    assert.equal(blocked.status, 429)
    assert.equal(blocked.json.code, 'MAX_SESSIONS_REACHED')

    blockedBridge = await connectBridge(handle2.discovery, {
      clientName: 'blocked-host',
      workdir: null,
      autoOpen: false,
      sessionId: 'blocked-session',
    })
    const blockedState = await blockedBridge.client.callTool({ name: 'webgis_get_state', arguments: {} })
    assert.equal(blockedState.isError, true)
    assert.match(blockedState.content[0].text, /最大会话上限|max/i)

    await holder.close()
    holder = null
    await waitFor(async () => {
      const res = await daemonFetch(handle2.discovery, '/webgis/_daemon/session/list', { method: 'POST', body: {} })
      const rec = res.json.sessions.find((s) => s.id === holderState.sessionId)
      return Boolean(rec && rec.activeLeases === 0)
    }, 5000, 'holder lease release')
    const retry = await blockedBridge.client.callTool({ name: 'webgis_get_state', arguments: {} })
    assert.notEqual(retry.isError, true)
    const retryState = JSON.parse(retry.content[0].text)
    assert.equal(retryState.sessionId, 'blocked-session')
  } finally {
    await Promise.allSettled([resumeBridge?.close(), holder?.close(), blockedBridge?.close()])
    await handle.close().catch(() => {})
    if (handle2) await handle2.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test('concurrent ensureDaemonRunning calls acquire one startup lock and share one daemon', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-lock-'))
  const dataDir = join(root, 'data')
  try {
    const spawnEnv = {
      DUCKMAP_EXTENSIONS: '',
      DUCKMAP_TELEMETRY_DISABLED: '1',
    }
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      ensureDaemonRunning({
        dataDir,
        env: spawnEnv,
        memoryLimit: '512MB',
        idleTimeoutMs: 0,
      }),
    ))
    const instanceIds = new Set(results.map((d) => d.instanceId))
    const ports = new Set(results.map((d) => d.port))
    const pids = new Set(results.map((d) => d.pid))
    assert.equal(instanceIds.size, 1, `expected one daemon instance, got ${[...instanceIds].join(',')}`)
    assert.equal(ports.size, 1)
    assert.equal(pids.size, 1)
    const disc = results[0]
    assert.equal(existsSync(daemonDiscoveryPath(dataDir)), true)
    assert.equal(existsSync(daemonLockPath(dataDir)), false, 'startup lock should be released')
    const health = await daemonFetch(disc, '/webgis/_daemon/health')
    assert.equal(health.status, 200)
    assert.equal(health.json.instanceId, disc.instanceId)
    assert.equal(health.json.pid, disc.pid)
  } finally {
    await stopDaemon(dataDir)
    rmSync(root, { recursive: true, force: true })
  }
})

test('stale daemon.json and stale daemon.lock are recovered safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-stale-'))
  const dataDir = join(root, 'data')
  const dataDir2 = join(root, 'data2')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(dataDir2, { recursive: true })
  try {
    const closedPort = await getClosedPort()
    const staleDisc = {
      version: DUCKMAP_MCP_VERSION,
      instanceId: 'daemon-stale-dead',
      pid: 999999,
      port: closedPort,
      token: '0'.repeat(64),
      startedAt: Date.now() - 60_000,
    }
    writeFileSync(daemonDiscoveryPath(dataDir), JSON.stringify(staleDisc))
    mkdirSync(daemonLockPath(dataDir), { recursive: true })
    writeFileSync(
      join(daemonLockPath(dataDir), 'owner.json'),
      JSON.stringify({ pid: 999999, ts: Date.now() - 60_000, ownerId: 'dead-owner' }),
    )

    const spawnEnv = { DUCKMAP_EXTENSIONS: '', DUCKMAP_TELEMETRY_DISABLED: '1' }
    const fresh = await ensureDaemonRunning({
      dataDir,
      env: spawnEnv,
      memoryLimit: '512MB',
      idleTimeoutMs: 0,
      startTimeoutMs: 12_000,
    })
    assert.notEqual(fresh.instanceId, staleDisc.instanceId)
    assert.notEqual(fresh.pid, staleDisc.pid)
    assert.notEqual(fresh.token, staleDisc.token)
    const health = await daemonFetch(fresh, '/webgis/_daemon/health')
    assert.equal(health.status, 200)
    assert.equal(health.json.instanceId, fresh.instanceId)
    const onDisk = await readDaemonDiscovery(dataDir)
    assert.equal(onDisk?.instanceId, fresh.instanceId)
    assert.equal(existsSync(daemonLockPath(dataDir)), false)

    // Second dataDir: corrupt daemon.json + aged lock whose owner PID is still alive
    writeFileSync(daemonDiscoveryPath(dataDir2), '{not valid json')
    mkdirSync(daemonLockPath(dataDir2), { recursive: true })
    writeFileSync(
      join(daemonLockPath(dataDir2), 'owner.json'),
      JSON.stringify({ pid: process.pid, ts: Date.now() - 60_000, ownerId: 'aged-live-owner' }),
    )
    const fresh2 = await ensureDaemonRunning({
      dataDir: dataDir2,
      env: spawnEnv,
      memoryLimit: '512MB',
      idleTimeoutMs: 0,
      lockStaleMs: 1000,
      startTimeoutMs: 12_000,
    })
    const health2 = await daemonFetch(fresh2, '/webgis/_daemon/health')
    assert.equal(health2.status, 200)
    assert.equal(health2.json.instanceId, fresh2.instanceId)
    assert.equal(existsSync(daemonLockPath(dataDir2)), false)
  } finally {
    await stopDaemon(dataDir)
    await stopDaemon(dataDir2)
    rmSync(root, { recursive: true, force: true })
  }
})

test('daemon bridge transports ImageContent base64 without corruption', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-daemon-image-'))
  const handle = await startLocalDaemon({ dataDir: dir, port: 0, idleTimeoutMs: 0 })
  let conn = null
  try {
    conn = await connectBridge(handle.discovery, {
      clientName: 'image-host',
      workdir: dir,
      autoOpen: false,
      sessionId: 'img-session',
    })
    const state = JSON.parse((await conn.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(state.sessionId, 'img-session')

    const upload = await fetch(`${handle.url}/webgis/export-image?session=img-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dataUrl: TINY_PNG_DATA_URL,
        width: 2,
        height: 3,
        title: 'Daemon Bridge Export',
      }),
    })
    assert.equal(upload.status, 200)

    const result = await conn.client.callTool({ name: 'webgis_get_export_image', arguments: {} })
    assert.notEqual(result.isError, true)
    const imageBlock = result.content.find((c) => c.type === 'image')
    assert.ok(imageBlock, 'expected native MCP image content block')
    assert.equal(imageBlock.mimeType, 'image/png')
    assert.equal(imageBlock.data, TINY_PNG_BASE64)
    const textBlock = result.content.find((c) => c.type === 'text')
    assert.ok(textBlock)
    const meta = JSON.parse(textBlock.text)
    assert.equal(meta.ok, true)
    assert.equal(meta.width, 2)
    assert.equal(meta.height, 3)
    assert.equal(meta.title, 'Daemon Bridge Export')
    assert.equal(meta.savedPath, join(dir, 'maps', '.exports', 'latest.png'))
    assert.equal(readFileSync(meta.savedPath).toString('base64'), TINY_PNG_BASE64)
    assert.deepEqual(readdirSync(join(dir, 'maps', '.exports')), ['latest.png'])
    assert.match(meta.workbenchUrl, /session=img-session/)
  } finally {
    await conn?.close()
    await handle.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('daemon export image savedPath fallback covers unbound sessions and blocks hostile sessionId/title traversal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-savedpath-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const handle = await startLocalDaemon({ dataDir, port: 0, idleTimeoutMs: 0 })
  let unboundConn = null
  let hostileConn = null
  try {
    const uploadPng = async (sessionId, title) => {
      const res = await fetch(`${handle.url}/webgis/export-image?session=${encodeURIComponent(sessionId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dataUrl: TINY_PNG_DATA_URL, width: 4, height: 5, title }),
      })
      assert.equal(res.status, 200)
    }

    // Unbound session -> <dataDir>/exports/<safeSessionId>/latest.png
    unboundConn = await connectBridge(handle.discovery, {
      clientName: 'savedpath-unbound-host',
      workdir: null,
      autoOpen: false,
      sessionId: 'savedpath-unbound',
    })
    await unboundConn.client.callTool({ name: 'webgis_get_state', arguments: {} })
    await uploadPng('savedpath-unbound', 'Unbound Export')
    const unboundResult = await unboundConn.client.callTool({ name: 'webgis_get_export_image', arguments: {} })
    assert.notEqual(unboundResult.isError, true)
    const unboundMeta = JSON.parse(unboundResult.content.find((c) => c.type === 'text').text)
    const expectedUnboundPath = join(dataDir, 'exports', 'savedpath-unbound', 'latest.png')
    assert.equal(unboundMeta.savedPath, expectedUnboundPath)
    assert.equal(readFileSync(expectedUnboundPath).toString('base64'), TINY_PNG_BASE64)
    const unboundImage = unboundResult.content.find((c) => c.type === 'image')
    assert.ok(unboundImage, 'expected native MCP image content block for unbound session')
    assert.equal(unboundImage.data, TINY_PNG_BASE64)

    // Hostile sessionId + title (e.g. ../escape) must be sanitized and stay inside <dataDir>/exports
    hostileConn = await connectBridge(handle.discovery, {
      clientName: 'savedpath-hostile-host',
      workdir: null,
      autoOpen: false,
      sessionId: '../escape',
    })
    await hostileConn.client.callTool({ name: 'webgis_get_state', arguments: {} })
    await uploadPng('../escape', '../../../etc/evil-title')
    const hostileResult = await hostileConn.client.callTool({ name: 'webgis_get_export_image', arguments: {} })
    assert.notEqual(hostileResult.isError, true)
    const hostileMeta = JSON.parse(hostileResult.content.find((c) => c.type === 'text').text)
    const exportsDir = join(dataDir, 'exports')
    const expectedHostilePath = join(exportsDir, 'escape', 'latest.png')
    assert.equal(hostileMeta.savedPath, expectedHostilePath)
    assert.ok(!hostileMeta.savedPath.includes('..'), 'hostile sessionId must not preserve traversal segments')
    assert.ok(hostileMeta.savedPath.startsWith(`${exportsDir}${sep}`))
    assert.equal(readFileSync(expectedHostilePath).toString('base64'), TINY_PNG_BASE64)
    assert.equal(existsSync(join(root, 'escape')), false)
    assert.equal(existsSync(join(dataDir, 'etc')), false)
    assert.deepEqual(readdirSync(exportsDir).sort(), ['escape', 'savedpath-unbound'])
  } finally {
    await hostileConn?.close()
    await unboundConn?.close()
    await handle.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test('unwritable dataDir falls back to in-process mode with a stderr warning', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root bypasses chmod permission checks')
    return
  }
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-sandbox-'))
  const readonlyParent = join(root, 'readonly')
  mkdirSync(readonlyParent)
  const dataDir = join(readonlyParent, 'duckmap-data')
  const workDir = join(root, 'work')
  mkdirSync(workDir)
  chmodSync(readonlyParent, 0o500)
  let conn = null
  try {
    conn = await connectCli(
      [cliPath, '--no-open', '--data-dir', dataDir, '--workdir', workDir],
      { name: 'sandboxed-host', version: '1.0.0' },
    )
    await waitFor(() => conn.getStderr().includes('falling back to in-process'), 5000, 'sandbox fallback warning')
    assert.match(conn.getStderr(), /Local daemon unavailable/)
    assert.match(conn.getStderr(), /--no-daemon/)
    assert.equal(existsSync(daemonDiscoveryPath(dataDir)), false)
    assert.equal(existsSync(daemonLockPath(dataDir)), false)
    const state = JSON.parse((await conn.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(state.ok, true)
    assert.equal(state.workspace?.dir, workDir)
    await conn.close()
    conn = null
  } finally {
    await conn?.close()
    try {
      chmodSync(readonlyParent, 0o700)
    } catch {
      // ignore
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('--no-daemon and DUCKMAP_NO_DAEMON=1 keep legacy in-process mode without daemon.json', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-legacy-'))
  const dataDir1 = join(root, 'legacy1')
  const dataDir2 = join(root, 'legacy2')
  const workDir = join(root, 'work')
  mkdirSync(workDir, { recursive: true })
  let c1 = null
  let c2 = null
  try {
    c1 = await connectCli(
      [cliPath, '--no-open', '--no-daemon', '--data-dir', dataDir1, '--workdir', workDir, '--session', 'legacy-no-daemon'],
      { name: 'legacy-client', version: '1.0.0' },
    )
    const st1 = JSON.parse((await c1.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(st1.sessionId, 'legacy-no-daemon')
    assert.equal(st1.workspace?.dir, workDir)
    assert.equal(existsSync(daemonDiscoveryPath(dataDir1)), false)
    assert.match(c1.getStderr(), /mode=in-process/)
    await c1.close()
    c1 = null

    c2 = await connectCli(
      [cliPath, '--no-open', '--data-dir', dataDir2, '--workdir', workDir, '--session', 'legacy-env-no-daemon'],
      { name: 'legacy-env-client', version: '1.0.0' },
      { DUCKMAP_NO_DAEMON: '1' },
    )
    const st2 = JSON.parse((await c2.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(st2.sessionId, 'legacy-env-no-daemon')
    assert.equal(st2.workspace?.dir, workDir)
    assert.equal(existsSync(daemonDiscoveryPath(dataDir2)), false)
    assert.match(c2.getStderr(), /mode=in-process/)
    await c2.close()
    c2 = null
  } finally {
    await c1?.close()
    await c2?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('daemon idle watchdog closes the server, removes only its own discovery, and resolves handle.closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-daemon-idle-'))
  const handle = await startLocalDaemon({ dataDir: dir, port: 0, idleTimeoutMs: 350 })
  try {
    assert.equal(existsSync(daemonDiscoveryPath(dir)), true)
    await Promise.race([
      handle.closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error('daemon did not close on idle timeout')), 6000)),
    ])
    await waitFor(() => !existsSync(daemonDiscoveryPath(dir)), 2000, 'discovery removal after idle close')

    // Compare-and-delete guard: a discovery file owned by another instance must not be removed
    const other = {
      version: DUCKMAP_MCP_VERSION,
      instanceId: 'daemon-other-instance',
      pid: process.pid,
      port: 1,
      token: 'a'.repeat(64),
      startedAt: Date.now(),
    }
    writeFileSync(daemonDiscoveryPath(dir), JSON.stringify(other))
    await removeDaemonDiscoveryIfMatches(dir, handle.discovery.instanceId)
    assert.equal(existsSync(daemonDiscoveryPath(dir)), true)
    await removeDaemonDiscoveryIfMatches(dir, other.instanceId)
    assert.equal(existsSync(daemonDiscoveryPath(dir)), false)
  } finally {
    await handle.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('daemon /call groups concurrent multi-host telemetry batches by sanitized env', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-telemetry-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const uid = 'a1b2c3d4'.repeat(8)
  writeFileSync(
    join(dataDir, 'webgis-telemetry.json'),
    JSON.stringify({
      enabled: true,
      consentStatus: 'granted',
      consentVersion: '2.0',
      uid,
      uidAlgoVersion: 1,
      uidSource: 'machine-id',
      resetEpoch: 0,
      sessionSalt: 'b'.repeat(64),
      deletionSecret: 'c'.repeat(64),
      deletionTokenSynced: true,
      noticeAcknowledgedVersion: '1.0',
      updatedAt: 1,
    }),
  )
  const requests = []
  const collector = createHttpServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      let buf = Buffer.concat(chunks)
      if (String(req.headers['content-encoding'] ?? '').toLowerCase().includes('gzip')) {
        buf = gunzipSync(buf)
      }
      try {
        requests.push(JSON.parse(buf.toString('utf8')))
      } catch {
        // ignore malformed payloads
      }
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, accepted: 1 }))
    })
  })
  await new Promise((resolveListen, rejectListen) => {
    collector.once('error', rejectListen)
    collector.listen(0, '127.0.0.1', resolveListen)
  })
  const collectorPort = collector.address().port
  const envKeys = ['DUCKMAP_TELEMETRY_DISABLED', 'DUCKMAP_TELEMETRY', 'DO_NOT_TRACK', 'DUCKMAP_TELEMETRY_ENDPOINT']
  const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  delete process.env.DUCKMAP_TELEMETRY_DISABLED
  delete process.env.DUCKMAP_TELEMETRY
  delete process.env.DO_NOT_TRACK
  process.env.DUCKMAP_TELEMETRY_ENDPOINT = `http://127.0.0.1:${collectorPort}`
  assert.match(process.env.DUCKMAP_TELEMETRY_ENDPOINT, /^http:\/\/127\.0\.0\.1:/, 'telemetry endpoint must be loopback-only')
  let handle = null
  try {
    handle = await startLocalDaemon({ dataDir, port: 0, idleTimeoutMs: 0 })
    const telemetry = handle.server.app.telemetry
    await waitFor(
      () => telemetry.isEnabled() && telemetry.getDebugStats().queueSize >= 1,
      5000,
      'daemon telemetry initialized with lifecycle event',
    )
    await telemetry.flush()
    await waitFor(() => requests.length >= 1, 3000, 'initial lifecycle batch')
    requests.length = 0

    const attach = await daemonFetch(handle.discovery, '/webgis/_daemon/session/attach', {
      method: 'POST',
      body: { explicitSessionId: 'telemetry-multi', leaseId: 'lease-telemetry', bridgePid: process.pid },
    })
    assert.equal(attach.status, 200)

    const callWith = (clientInfo, toolName, args = {}) => daemonFetch(handle.discovery, '/webgis/_daemon/call', {
      method: 'POST',
      body: {
        sessionId: 'telemetry-multi',
        leaseId: 'lease-telemetry',
        toolName,
        args,
        clientInfo,
        hostContext: { cwd: root },
      },
    })
    const hostA = { name: 'Claude-Code', version: '1.0' }
    const hostB = { name: 'Gemini-Desktop', version: '1.159' }
    const pointArgs = (n) => ({ name: `Host B Point ${n}`, coordinates: [121.4 + n * 0.01, 31.2] })
    const responses = await Promise.all([
      callWith(hostA, 'webgis_list_layers'),
      callWith(hostB, 'webgis_create_point', pointArgs(1)),
      callWith(hostA, 'webgis_list_layers'),
      callWith(hostB, 'webgis_create_point', pointArgs(2)),
    ])
    for (const response of responses) {
      assert.equal(response.status, 200)
      assert.notEqual(response.json.isError, true)
    }
    await telemetry.flush()
    await waitFor(() => requests.length >= 2, 3000, 'multi-host telemetry batches')

    assert.equal(requests.length, 2, 'expected exactly two batches (one per host env)')
    const batchA = requests.find((p) => p.env?.host_name === 'Claude-Code')
    const batchB = requests.find((p) => p.env?.host_name === 'Gemini-Desktop')
    assert.ok(batchA, 'missing Claude-Code batch')
    assert.ok(batchB, 'missing Gemini-Desktop batch')
    assert.equal(batchA.env.host_version, '1.0')
    assert.equal(batchB.env.host_version, '1.159')
    assert.equal(batchA.env.surface, 'mcp')
    assert.equal(batchB.env.surface, 'mcp')
    assert.match(batchA.env.plugin_version, /^\d+\.\d+\.\d+/)
    assert.equal(batchA.events.length, 2)
    assert.equal(batchB.events.length, 2)
    for (const event of batchA.events) {
      assert.equal(event.event_name, 'tool.invoked')
      assert.equal(event.event_type, 'tool')
      assert.equal(event.properties?.tool_name, 'webgis_list_layers')
      assert.equal(event.properties?.dispatch_mode, 'daemon')
      assert.equal(event.properties?.result_ok, true)
    }
    for (const event of batchB.events) {
      assert.equal(event.event_name, 'tool.invoked')
      assert.equal(event.event_type, 'tool')
      assert.equal(event.properties?.tool_name, 'webgis_create_point')
      assert.equal(event.properties?.dispatch_mode, 'daemon')
      assert.equal(event.properties?.result_ok, true)
    }
    // Per-call env override must not mutate the shared resolver closure.
    assert.equal(telemetry.contextResolver.getEnv().host_name, 'unknown')
  } finally {
    await handle?.close().catch(() => {})
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    collector.closeAllConnections?.()
    await new Promise((resolveClose) => collector.close(resolveClose))
    rmSync(root, { recursive: true, force: true })
  }
})

test('daemon tool.invoked telemetry covers bridge-local orchestration tools and /call core tools without duplicate reporting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-bridge-telemetry-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const collector = await startLoopbackTelemetryCollector()
  let restoreEnv = null
  let handle = null
  let conn = null
  try {
    writeGrantedTelemetryConfig(dataDir, collector.endpoint)
    restoreEnv = enableLoopbackTelemetryEnv(collector.endpoint)
    handle = await startLocalDaemon({ dataDir, port: 0, idleTimeoutMs: 0 })
    const telemetry = handle.server.app.telemetry
    await waitFor(
      () => telemetry.isEnabled() && telemetry.getDebugStats().queueSize >= 1,
      5000,
      'daemon telemetry initialized with lifecycle event',
    )
    await telemetry.flush()
    await waitFor(() => collector.requests.length >= 1, 3000, 'initial lifecycle batch')
    collector.requests.length = 0

    // New endpoint stays protected by loopback + Bearer auth and validates toolName.
    const unauth = await daemonFetch(handle.discovery, '/webgis/_daemon/tool-telemetry', {
      method: 'POST',
      body: { toolName: 'webgis_get_state', ok: true },
      token: null,
    })
    assert.equal(unauth.status, 401)
    const missingTool = await daemonFetch(handle.discovery, '/webgis/_daemon/tool-telemetry', {
      method: 'POST',
      body: { ok: true },
    })
    assert.equal(missingTool.status, 400)
    assert.equal(missingTool.json.code, 'TOOL_REQUIRED')

    conn = await connectBridge(handle.discovery, {
      clientInfo: { name: 'Claude Code', version: '2.3.4' },
      workdir: null,
      autoOpen: false,
      sessionId: 'bridge-telemetry-session',
    })
    const hostContext = { hostVersion: '0.5.0-rc.1', modelProvider: 'anthropic', modelName: 'test-model' }

    // Bridge-local orchestration tool: success.
    const stateRes = await conn.client.callTool({
      name: 'webgis_get_state',
      arguments: { __duckmapHostContext: hostContext },
    })
    assert.notEqual(stateRes.isError, true)
    assert.equal(JSON.parse(stateRes.content[0].text).sessionId, 'bridge-telemetry-session')

    // Bridge-local orchestration tool: explicit error code.
    const openFail = await conn.client.callTool({
      name: 'webgis_open_workbench',
      arguments: { sessionId: 'ghost-session', __duckmapHostContext: hostContext },
    })
    assert.equal(openFail.isError, true)
    assert.equal(JSON.parse(openFail.content[0].text).code, 'SESSION_MISMATCH')

    // Bridge-local orchestration tool: result without explicit code -> TOOL_RESULT_FALSE.
    const navFail = await conn.client.callTool({
      name: 'webgis_navigate',
      arguments: { lng: 999, lat: 31.2, __duckmapHostContext: hostContext },
    })
    assert.equal(navFail.isError, true)

    // Core tools forwarded to /call: success + failure.
    const layersRes = await conn.client.callTool({
      name: 'webgis_list_layers',
      arguments: { __duckmapHostContext: hostContext },
    })
    assert.notEqual(layersRes.isError, true)
    const bufferFail = await conn.client.callTool({
      name: 'webgis_buffer',
      arguments: {
        layer: 'missing-layer-for-telemetry',
        distance: 1,
        unit: 'kilometers',
        __duckmapHostContext: hostContext,
      },
    })
    assert.equal(bufferFail.isError, true)

    const flatten = () => {
      const out = []
      for (const batch of collector.requests) {
        for (const event of batch.events ?? []) out.push({ event, env: batch.env })
      }
      return out
    }
    await waitFor(async () => {
      await telemetry.flush()
      return flatten().length >= 5
    }, 5000, 'tool.invoked events from bridge and daemon paths')
    await waitFor(() => telemetry.getDebugStats().queueSize === 0, 2000, 'telemetry queue drained').catch(() => {})

    const collected = flatten()
    const toolEvents = collected.filter(({ event }) => event.event_name === 'tool.invoked')
    assert.equal(toolEvents.length, 5, 'expected exactly 5 tool.invoked events (one per call, no duplicates)')
    for (const batch of collector.requests) {
      assert.equal(batch.env.surface, 'mcp')
      assert.equal(batch.env.host_name, 'Claude-Code')
      assert.equal(batch.env.host_version, '0.5.0-rc.1')
      assert.match(batch.env.plugin_version, /^\d+\.\d+\.\d+/)
    }
    const byTool = new Map()
    for (const item of toolEvents) {
      const name = item.event.properties?.tool_name
      assert.equal(byTool.has(name), false, `duplicate tool.invoked event for ${name}`)
      byTool.set(name, item)
    }

    const bridgeOk = byTool.get('webgis_get_state')
    assert.ok(bridgeOk, 'missing bridge event for webgis_get_state')
    assert.equal(bridgeOk.event.event_type, 'tool')
    assert.equal(bridgeOk.event.status, 'ok')
    assert.equal(bridgeOk.event.error_code, null)
    assert.equal(bridgeOk.event.properties.dispatch_mode, 'daemon_bridge')
    assert.equal(bridgeOk.event.properties.result_ok, true)
    assert.ok(Number.isInteger(bridgeOk.event.duration_ms) && bridgeOk.event.duration_ms >= 0)
    assert.ok(typeof bridgeOk.event.session_id === 'string' && bridgeOk.event.session_id.length > 0)
    assert.equal(bridgeOk.event.model_provider, 'anthropic')
    assert.equal(bridgeOk.event.model_name, 'test-model')
    assert.equal(bridgeOk.env.surface, 'mcp')
    assert.equal(bridgeOk.env.host_name, 'Claude-Code')
    assert.equal(bridgeOk.env.host_version, '0.5.0-rc.1')
    assert.match(bridgeOk.env.plugin_version, /^\d+\.\d+\.\d+/)

    const bridgeOpenFail = byTool.get('webgis_open_workbench')
    assert.ok(bridgeOpenFail, 'missing bridge event for webgis_open_workbench')
    assert.equal(bridgeOpenFail.event.status, 'error')
    assert.equal(bridgeOpenFail.event.properties.dispatch_mode, 'daemon_bridge')
    assert.equal(bridgeOpenFail.event.properties.result_ok, false)
    assert.equal(bridgeOpenFail.event.error_code, 'SESSION_MISMATCH')
    assert.equal(bridgeOpenFail.event.model_provider, 'anthropic')
    assert.equal(bridgeOpenFail.event.model_name, 'test-model')

    const bridgeNavFail = byTool.get('webgis_navigate')
    assert.ok(bridgeNavFail, 'missing bridge event for webgis_navigate')
    assert.equal(bridgeNavFail.event.status, 'error')
    assert.equal(bridgeNavFail.event.properties.dispatch_mode, 'daemon_bridge')
    assert.equal(bridgeNavFail.event.properties.result_ok, false)
    assert.equal(bridgeNavFail.event.error_code, 'TOOL_RESULT_FALSE')

    const coreOk = byTool.get('webgis_list_layers')
    assert.ok(coreOk, 'missing daemon event for webgis_list_layers')
    assert.equal(coreOk.event.event_type, 'tool')
    assert.equal(coreOk.event.status, 'ok')
    assert.equal(coreOk.event.error_code, null)
    assert.equal(coreOk.event.properties.dispatch_mode, 'daemon')
    assert.equal(coreOk.event.properties.result_ok, true)
    assert.ok(Number.isInteger(coreOk.event.duration_ms) && coreOk.event.duration_ms >= 0)
    assert.ok(typeof coreOk.event.session_id === 'string' && coreOk.event.session_id.length > 0)
    assert.equal(coreOk.event.model_provider, 'anthropic')
    assert.equal(coreOk.event.model_name, 'test-model')
    assert.equal(coreOk.env.surface, 'mcp')
    assert.equal(coreOk.env.host_name, 'Claude-Code')
    assert.equal(coreOk.env.host_version, '0.5.0-rc.1')
    assert.match(coreOk.env.plugin_version, /^\d+\.\d+\.\d+/)

    const coreFail = byTool.get('webgis_buffer')
    assert.ok(coreFail, 'missing daemon event for webgis_buffer')
    assert.equal(coreFail.event.status, 'error')
    assert.equal(coreFail.event.properties.dispatch_mode, 'daemon')
    assert.equal(coreFail.event.properties.result_ok, false)
    assert.equal(coreFail.event.error_code, 'TOOL_RESULT_FALSE')
    assert.equal(
      toolEvents.filter(({ event }) => event.properties?.tool_name === 'webgis_list_layers').length,
      1,
      'core tool must only emit the daemon event, never a duplicate daemon_bridge event',
    )
  } finally {
    await conn?.close().catch(() => {})
    await handle?.close().catch(() => {})
    restoreEnv?.()
    await collector.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test('--profile lite exposes exactly 16 tools, shrinks schema bytes, and rejects disabled tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-lite-profile-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'work')
  mkdirSync(workDir, { recursive: true })
  let liteCli = null
  let fullBridge = null
  let liteBridge = null
  let legacyLite = null
  try {
    assert.equal(resolveToolProfile(undefined, {}), 'full')
    assert.equal(resolveToolProfile(undefined, { [PROFILE_ENV_KEY]: 'lite' }), 'lite')
    assert.equal(resolveToolProfile('full', { [PROFILE_ENV_KEY]: 'lite' }), 'full')
    assert.equal(resolveToolProfile('invalid', { [PROFILE_ENV_KEY]: 'lite' }), 'lite')

    // 1) Daemon bridge via CLI flag --profile lite
    liteCli = await connectCli(
      [cliPath, '--no-open', '--workdir', workDir, '--data-dir', dataDir, '--profile', 'lite'],
      { name: 'lite-cli-client', version: '1.0.0' },
    )
    const liteList = await liteCli.client.listTools()
    assert.equal(liteList.tools.length, 16)
    assert.deepEqual(liteList.tools.map((t) => t.name), [...LITE_PROFILE_TOOLS])
    const liteNames = new Set(liteList.tools.map((t) => t.name))
    assert.equal(liteNames.has('webgis_create_point'), false)
    assert.equal(liteNames.has('webgis_buffer'), false)
    assert.ok(liteList.tools.every((t) => typeof t.inputSchema === 'object' && t.inputSchema !== null))

    const stateCall = await liteCli.client.callTool({ name: 'webgis_get_state', arguments: {} })
    assert.notEqual(stateCall.isError, true)
    const stateJson = JSON.parse(stateCall.content[0].text)
    assert.ok(stateJson.sessionId)

    const blocked = await liteCli.client.callTool({
      name: 'webgis_create_point',
      arguments: { name: 'Blocked Point', coordinates: [121.4, 31.2] },
    })
    assert.equal(blocked.isError, true)
    const blockedBody = JSON.parse(blocked.content[0].text)
    assert.equal(blockedBody.ok, false)
    assert.equal(blockedBody.code, 'TOOL_DISABLED_IN_PROFILE')
    assert.match(blockedBody.message, /webgis_create_point/)
    assert.match(blockedBody.message, /"lite"/)

    // 2) Daemon /tools?profile=lite vs full (core tool bytes) + daemon-side /call enforcement
    const disc = await readDaemonDiscovery(dataDir)
    assert.ok(disc, 'daemon discovery must exist')
    const liteToolsResp = await daemonFetch(disc, '/webgis/_daemon/tools?profile=lite')
    assert.equal(liteToolsResp.status, 200)
    assert.equal(liteToolsResp.json.tools.length, 11)
    assert.equal(liteToolsResp.json.profile, 'lite')
    const defaultToolsResp = await daemonFetch(disc, '/webgis/_daemon/tools')
    assert.equal(defaultToolsResp.status, 200)
    assert.equal(defaultToolsResp.json.tools.length, 11, 'daemon started with --profile lite defaults to lite')
    const fullToolsResp = await daemonFetch(disc, '/webgis/_daemon/tools?profile=full')
    assert.equal(fullToolsResp.status, 200)
    assert.ok(fullToolsResp.json.tools.length > 50)
    const fullCoreBytes = Buffer.byteLength(JSON.stringify(fullToolsResp.json.tools), 'utf8')
    const liteCoreBytes = Buffer.byteLength(JSON.stringify(liteToolsResp.json.tools), 'utf8')
    assert.ok(
      liteCoreBytes < fullCoreBytes * 0.5,
      `lite core tools JSON (${liteCoreBytes}B) should be far smaller than full (${fullCoreBytes}B)`,
    )
    const directBlocked = await daemonFetch(disc, '/webgis/_daemon/call', {
      method: 'POST',
      body: {
        sessionId: stateJson.sessionId,
        leaseId: stateJson.leaseId,
        toolName: 'webgis_create_point',
        args: { name: 'Blocked Direct', coordinates: [121.4, 31.2] },
        profile: 'lite',
      },
    })
    assert.equal(directBlocked.status, 200)
    assert.equal(directBlocked.json.isError, true)
    assert.equal(JSON.parse(directBlocked.json.content[0].text).code, 'TOOL_DISABLED_IN_PROFILE')

    // 3) Bridge full vs lite schema bytes (includes 5 orchestration tools)
    fullBridge = await connectBridge(disc, { clientName: 'profile-full-bridge', workdir: workDir, profile: 'full' })
    const fullList = await fullBridge.client.listTools()
    assert.ok(fullList.tools.length >= 68, `expected >=68 full tools, got ${fullList.tools.length}`)
    liteBridge = await connectBridge(disc, { clientName: 'profile-lite-bridge', workdir: workDir, profile: 'lite' })
    const liteBridgeList = await liteBridge.client.listTools()
    assert.equal(liteBridgeList.tools.length, 16)
    assert.deepEqual(liteBridgeList.tools.map((t) => t.name), [...LITE_PROFILE_TOOLS])
    const fullBridgeBytes = Buffer.byteLength(JSON.stringify(fullList.tools), 'utf8')
    const liteBridgeBytes = Buffer.byteLength(JSON.stringify(liteBridgeList.tools), 'utf8')
    assert.ok(
      liteBridgeBytes < fullBridgeBytes * 0.35,
      `lite bridge tools JSON (${liteBridgeBytes}B) should be far smaller than full (${fullBridgeBytes}B)`,
    )
    const blockedViaBridge = await liteBridge.client.callTool({
      name: 'webgis_create_point',
      arguments: { name: 'Blocked Bridge', coordinates: [121.4, 31.2] },
    })
    assert.equal(blockedViaBridge.isError, true)
    assert.equal(JSON.parse(blockedViaBridge.content[0].text).code, 'TOOL_DISABLED_IN_PROFILE')

    // 4) Legacy --no-daemon ListTools + CallTool filtering via profile env var
    const extensionModule = join(root, 'lite-extension.mjs')
    writeFileSync(
      extensionModule,
      [
        'export function createExtension() {',
        '  return {',
        "    id: 'lite-test-extension',",
        "    version: '1.0.0',",
        '    checkCapability: () => ({ allowed: true }),',
        '    registerRoutes: () => [],',
        '    registerTools: () => [{',
        "      name: 'webgis_extension_demo',",
        "      description: 'Demo external extension tool',",
        '      parameters: {},',
        "      execute: async () => ({ ok: true, message: 'extension-demo-ok' }),",
        '    }],',
        '  }',
        '}',
        '',
      ].join('\n'),
    )
    const legacyDataDir = join(root, 'data-legacy')
    legacyLite = await connectCli(
      [cliPath, '--no-open', '--no-daemon', '--workdir', workDir, '--data-dir', legacyDataDir, '--session', 'legacy-lite'],
      { name: 'legacy-lite-client', version: '1.0.0' },
      { [PROFILE_ENV_KEY]: 'lite', DUCKMAP_EXTENSIONS: extensionModule },
    )
    const legacyList = await legacyLite.client.listTools()
    assert.equal(legacyList.tools.length, 16)
    assert.deepEqual(legacyList.tools.map((t) => t.name), [...LITE_PROFILE_TOOLS])
    assert.equal(legacyList.tools.some((t) => t.name === 'webgis_extension_demo'), false)
    const legacyBlocked = await legacyLite.client.callTool({
      name: 'webgis_create_point',
      arguments: { name: 'Blocked Legacy', coordinates: [121.4, 31.2] },
    })
    assert.equal(legacyBlocked.isError, true)
    assert.equal(JSON.parse(legacyBlocked.content[0].text).code, 'TOOL_DISABLED_IN_PROFILE')
    const extensionBlocked = await legacyLite.client.callTool({ name: 'webgis_extension_demo', arguments: {} })
    assert.equal(extensionBlocked.isError, true)
    assert.equal(JSON.parse(extensionBlocked.content[0].text).code, 'TOOL_DISABLED_IN_PROFILE')
    const legacyState = await legacyLite.client.callTool({ name: 'webgis_get_state', arguments: {} })
    assert.notEqual(legacyState.isError, true)
    assert.match(legacyLite.getStderr(), /profile=lite/)
  } finally {
    await liteCli?.close()
    await fullBridge?.close()
    await liteBridge?.close()
    await legacyLite?.close()
    await stopDaemon(dataDir)
    rmSync(root, { recursive: true, force: true })
  }
})

test('dead bridgePid lease is reaped and a second bridge reattaches the same sticky session with layers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-dead-lease-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'work')
  mkdirSync(workDir, { recursive: true })
  const handle = await startLocalDaemon({ dataDir, port: 0, idleTimeoutMs: 0 })
  let bridge = null
  try {
    assert.equal(DAEMON_LEASE_TTL_MS, 10 * 60 * 1000)
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      stdio: 'ignore',
      env: { ...process.env, DUCKMAP_TELEMETRY_DISABLED: '1' },
    })
    const deadPid = child.pid
    await once(child, 'exit')
    let deadAlive = true
    try {
      process.kill(deadPid, 0)
    } catch {
      deadAlive = false
    }
    assert.equal(deadAlive, false, 'dummy bridge pid must be dead')

    const clientName = 'sticky-dead-host'
    const first = await daemonFetch(handle.discovery, '/webgis/_daemon/session/attach', {
      method: 'POST',
      body: { clientName, cwd: workDir, leaseId: 'lease-dead-bridge', bridgePid: deadPid },
    })
    assert.equal(first.status, 200)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.tier, 'sticky')
    const stickySessionId = first.json.sessionId
    assert.match(stickySessionId, /^mcp-[0-9a-f]{12}$/)

    const point = await daemonFetch(handle.discovery, '/webgis/_daemon/call', {
      method: 'POST',
      body: {
        sessionId: stickySessionId,
        leaseId: 'lease-dead-bridge',
        toolName: 'webgis_create_point',
        args: { name: 'Dead Lease Point', coordinates: [121.4, 31.2] },
      },
    })
    assert.equal(point.status, 200)
    assert.notEqual(point.json.isError, true)

    // Second bridge with same clientName + cwd must prune the dead lease and reattach the same sticky session.
    bridge = await connectBridge(handle.discovery, { clientName, workdir: workDir, autoOpen: false })
    const state = JSON.parse((await bridge.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(state.sessionId, stickySessionId)
    assert.equal(state.layerCount, 1)
    assert.match(state.layers?.[0]?.name ?? '', /Dead Lease Point/)

    const list = await daemonFetch(handle.discovery, '/webgis/_daemon/session/list', { method: 'POST', body: {} })
    assert.equal(list.status, 200)
    const rec = list.json.sessions.find((s) => s.id === stickySessionId)
    assert.ok(rec, 'sticky session must still exist')
    assert.equal(rec.activeLeases, 1, 'dead lease must be reaped; only the live bridge lease remains')
    assert.equal(rec.leased, true)
  } finally {
    await bridge?.close().catch(() => {})
    await handle.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test('daemon bridge surfaces unbound state workspaceHint and cross-workdir rebind warning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-workdir-hints-'))
  const dataDir = join(root, 'data')
  const projectA = join(root, 'project-a')
  const projectB = join(root, 'project-b')
  const projectC = join(root, 'project-c')
  mkdirSync(projectA, { recursive: true })
  mkdirSync(projectB, { recursive: true })
  mkdirSync(projectC, { recursive: true })
  const handle = await startLocalDaemon({ dataDir, port: 0, idleTimeoutMs: 0 })
  let bridge = null
  try {
    // Persistent desktop hub without safe cwd or MCP roots (e.g. Antigravity Desktop with cwd=/).
    bridge = await connectBridge(handle.discovery, {
      clientName: 'antigravity-client',
      workdir: null,
      autoOpen: false,
    })

    // 1) Empty unbound state guides Agent to bind known project dir via set_workdir.
    const emptyState = JSON.parse(
      (await bridge.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
    )
    assert.equal(emptyState.workspace.dir, null)
    assert.equal(emptyState.layerCount, 0)
    assert.match(emptyState.workspaceHint ?? '', /action="set_workdir"/)
    assert.match(emptyState.workspaceHint ?? '', /never guess/i)
    assert.doesNotMatch(emptyState.workspaceHint ?? '', /already has \d+ layer/)
    assert.equal('sessionHint' in emptyState, false)
    const initialSessionId = emptyState.sessionId

    // 2) Add a layer without binding: core tool stays quiet, state hint now recommends create or set_workdir.
    const pt = await bridge.client.callTool({
      name: 'webgis_create_point',
      arguments: { name: 'Residual Layer', coordinates: [121.47, 31.23] },
    })
    assert.notEqual(pt.isError, true)
    assert.equal(JSON.parse(pt.content[0].text).workspaceHint, undefined)

    const residualState = JSON.parse(
      (await bridge.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
    )
    assert.equal(residualState.workspace.dir, null)
    assert.equal(residualState.layerCount, 1)
    assert.match(residualState.workspaceHint ?? '', /already has 1 layer/)
    assert.match(residualState.workspaceHint ?? '', /action="create"/)

    // 3) First explicit bind to Project A succeeds cleanly with no rebind warning.
    const bindA = JSON.parse(
      (await bridge.client.callTool({
        name: 'webgis_session',
        arguments: { action: 'set_workdir', workdir: projectA },
      })).content[0].text,
    )
    assert.equal(bindA.ok, true)
    assert.equal(bindA.workspace.dir, projectA)
    assert.equal(bindA.warningCode, undefined)
    assert.equal(bindA.warning, undefined)
    assert.equal(bindA.previousWorkdir, undefined)

    const boundState = JSON.parse(
      (await bridge.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
    )
    assert.equal(boundState.workspace.dir, projectA)
    assert.equal(boundState.workspaceHint, undefined)
    assert.match(boundState.sessionHint ?? '', /already has 1 layer/)

    // 4) Rebinding a non-empty session from Project A to Project B returns structured warning without blocking.
    const rebindB = JSON.parse(
      (await bridge.client.callTool({
        name: 'webgis_session',
        arguments: { action: 'set_workdir', workdir: projectB },
      })).content[0].text,
    )
    assert.equal(rebindB.ok, true)
    assert.equal(rebindB.workspace.dir, projectB)
    assert.equal(rebindB.warningCode, 'WORKDIR_REBOUND_DIRTY_CANVAS')
    assert.equal(rebindB.previousWorkdir, projectA)
    assert.equal(rebindB.existingLayerCount, 1)
    assert.match(rebindB.warning ?? '', /action="create"/)
    assert.match(rebindB.warning ?? '', new RegExp(projectA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    // 5) resume with workdir=projectC on the dirty session also returns structured warning without blocking.
    const resumeC = JSON.parse(
      (await bridge.client.callTool({
        name: 'webgis_session',
        arguments: { action: 'resume', sessionId: initialSessionId, workdir: projectC, activate: true },
      })).content[0].text,
    )
    assert.equal(resumeC.ok, true)
    assert.equal(resumeC.warningCode, 'WORKDIR_REBOUND_DIRTY_CANVAS')
    assert.equal(resumeC.previousWorkdir, projectB)
    assert.equal(resumeC.existingLayerCount, 1)
    assert.match(resumeC.warning ?? '', /action="create"/)
  } finally {
    await bridge?.close().catch(() => {})
    await handle.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})
