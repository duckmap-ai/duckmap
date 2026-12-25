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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createDuckMapMcpServer, DUCKMAP_MCP_VERSION } from '../dist/mcp-server.js'

// 测试隔离：本文件默认强制禁用遥测，绝不向生产端点发送任何数据。
// 仅下方显式遥测测试会在 finally 中保存/恢复环境并指向本机 127.0.0.1 临时采集器。
process.env.DUCKMAP_TELEMETRY_DISABLED = '1'

// 1x1 transparent PNG data URL for verifying native MCP image return
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

async function waitForCondition(check, timeoutMs = 5000, label = 'condition') {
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

test('duckmap-mcp STDIO server works end-to-end with an official MCP client (tools, resources, prompts, live SPA, native image)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-mcp-e2e-'))
  const cliPath = resolve(import.meta.dirname, '../dist/cli.js')

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, '--no-open', '--port', '0', '--workdir', dir, '--data-dir', dir, '--session', 'mcp-e2e'],
    env: { ...process.env, DUCKMAP_EXTENSIONS: '', DUCKMAP_TELEMETRY_DISABLED: '1' },
    stderr: 'pipe',
  })

  const client = new Client(
    { name: 'duckmap-mcp-test-client', version: '1.0.0' },
    { capabilities: {} },
  )

  try {
    await client.connect(transport)

    // 1. List tools: core tools + MCP orchestration tools (no external extensions configured)
    const { tools } = await client.listTools()
    assert.ok(tools.length >= 68, `Expected >=68 MCP tools, got ${tools.length}`)
    const names = new Set(tools.map((t) => t.name))
    for (const expected of [
      'webgis_open_workbench',
      'webgis_get_state',
      'webgis_navigate',
      'webgis_get_export_image',
      'webgis_create_point',
      'webgis_buffer',
      'webgis_sql_layer',
      'webgis_load_dataset',
      'webgis_list_layers',
    ]) {
      assert.ok(names.has(expected), `Missing expected MCP tool: ${expected}`)
    }

    // 2. Resources: workbench URL & live SPA HTML verification
    const { resources } = await client.listResources()
    assert.ok(resources.some((r) => r.uri === 'duckmap://state'))
    assert.ok(resources.some((r) => r.uri === 'duckmap://workbench/url'))

    const urlRes = await client.readResource({ uri: 'duckmap://workbench/url' })
    const workbenchUrl = urlRes.contents[0]?.text
    assert.ok(typeof workbenchUrl === 'string' && workbenchUrl.startsWith('http://127.0.0.1:'))
    const origin = new URL(workbenchUrl).origin

    const spaResp = await fetch(`${origin}/`)
    assert.equal(spaResp.status, 200)
    assert.match(await spaResp.text(), /DuckMap Workbench/)

    // 3. Prompts: gis-assistant & spatial-analyst-guide
    const { prompts } = await client.listPrompts()
    assert.ok(prompts.some((p) => p.name === 'gis-assistant'))
    const assistantPrompt = await client.getPrompt({ name: 'gis-assistant' })
    assert.ok(assistantPrompt.messages.length >= 1)

    // 4. Live spatial tool chain over STDIO JSON-RPC
    const ptCall = await client.callTool({
      name: 'webgis_create_point',
      arguments: { name: 'Austin Hub', coordinates: [-97.7431, 30.2672] },
    })
    assert.notEqual(ptCall.isError, true)
    const ptPayload = JSON.parse(ptCall.content[0].text)
    assert.equal(ptPayload.ok, true)
    assert.ok(ptPayload.layerId)

    const bufCall = await client.callTool({
      name: 'webgis_buffer',
      arguments: { layer: ptPayload.layerId, distance: 3, unit: 'kilometers' },
    })
    assert.notEqual(bufCall.isError, true)
    const bufPayload = JSON.parse(bufCall.content[0].text)
    assert.equal(bufPayload.ok, true)

    const navCall = await client.callTool({
      name: 'webgis_navigate',
      arguments: { lng: -97.7431, lat: 30.2672, zoom: 12 },
    })
    assert.notEqual(navCall.isError, true)

    // 5. Inspect live state via both tool and resource
    const stateCall = await client.callTool({ name: 'webgis_get_state', arguments: {} })
    const stateJson = JSON.parse(stateCall.content[0].text)
    assert.equal(stateJson.layerCount, 2)
    assert.match(stateJson.layers[0].name, /Austin Hub/)
    assert.match(stateJson.embeddedWorkbenchUrl, /embed=1/)
    assert.doesNotMatch(stateJson.desktopWorkbenchUrl, /embed=1/)
    assert.doesNotMatch(stateJson.workbenchUrl, /embed=1/)

    // 5b. Embedded mode URL generation (openInBrowser defaults to false, and --no-open suppresses launches)
    const embedCall = await client.callTool({
      name: 'webgis_open_workbench',
      arguments: { mode: 'embedded', topbar: false },
    })
    assert.notEqual(embedCall.isError, true)
    const embedJson = JSON.parse(embedCall.content[0].text)
    assert.equal(embedJson.ok, true)
    assert.equal(embedJson.mode, 'embedded')
    assert.equal(embedJson.openedInBrowser, false)
    assert.equal(embedJson.openInBrowserSuppressed, true)
    assert.equal(embedJson.browserSuppressedReason, 'disabled')
    assert.match(embedJson.workbenchUrl, /embed=1/)
    assert.match(embedJson.workbenchUrl, /topbar=0/)
    assert.doesNotMatch(embedJson.desktopUrl, /embed=1/)

    // 5c. Client viewport & selection sync -> visible in webgis_get_state
    const vpResp = await fetch(`${origin}/webgis/viewport?session=mcp-e2e`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        center: [-97.7431, 30.2672],
        zoom: 12.5,
        bbox: [-97.85, 30.18, -97.63, 30.35],
        width: 900,
        height: 640,
        selectionCount: 7,
        surfaceMode: 'embedded',
      }),
    })
    assert.equal(vpResp.status, 200)
    const stateAfterVp = JSON.parse((await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(stateAfterVp.clientConnected, true)
    assert.equal(stateAfterVp.selectionTotal, 7)
    assert.equal(stateAfterVp.viewport?.surfaceMode, 'embedded')
    assert.deepEqual(stateAfterVp.viewport?.bbox, [-97.85, 30.18, -97.63, 30.35])

    const stateRes = await client.readResource({ uri: 'duckmap://state' })
    const resJson = JSON.parse(stateRes.contents[0].text)
    assert.equal(resJson.layerCount, 2)
    assert.equal(resJson.viewport?.zoom, 12.5)

    // 6. Simulate browser export PNG upload -> retrieve via MCP native image content block
    const uploadResp = await fetch(`${origin}/webgis/export-image?session=mcp-e2e`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dataUrl: TINY_PNG_DATA_URL,
        width: 1,
        height: 1,
        title: 'Austin Demo Map',
      }),
    })
    assert.equal(uploadResp.status, 200)

    const imgCall = await client.callTool({ name: 'webgis_get_export_image', arguments: {} })
    assert.notEqual(imgCall.isError, true)
    const imageBlock = imgCall.content.find((c) => c.type === 'image')
    assert.ok(imageBlock, 'Expected native MCP image content block')
    assert.equal(imageBlock.mimeType, 'image/png')
    assert.ok(imageBlock.data.length > 20)
    const imgMeta = JSON.parse(imgCall.content.find((c) => c.type === 'text').text)
    assert.equal(imgMeta.savedPath, join(dir, 'maps', '.exports', 'latest.png'))
    assert.equal(readFileSync(imgMeta.savedPath).toString(), Buffer.from(imageBlock.data, 'base64').toString())
  } finally {
    await client.close().catch(() => {})
    await transport.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('in-process --no-daemon webgis_get_export_image persists savedPath under dataDir for unbound sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-mcp-inproc-savedpath-'))
  const dataDir = join(dir, 'data')
  const cliPath = resolve(import.meta.dirname, '../dist/cli.js')
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, '--no-open', '--no-daemon', '--dynamic-workdir', '--port', '0', '--data-dir', dataDir, '--session', 'inproc-export'],
    env: { ...process.env, DUCKMAP_EXTENSIONS: '', DUCKMAP_TELEMETRY_DISABLED: '1' },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'inproc-savedpath-client', version: '1.0.0' }, { capabilities: {} })
  try {
    await client.connect(transport)
    const urlRes = await client.readResource({ uri: 'duckmap://workbench/url' })
    const origin = new URL(urlRes.contents[0].text).origin

    const uploadResp = await fetch(`${origin}/webgis/export-image?session=inproc-export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dataUrl: TINY_PNG_DATA_URL,
        width: 3,
        height: 4,
        title: 'In-process Export',
      }),
    })
    assert.equal(uploadResp.status, 200)

    const imgCall = await client.callTool({ name: 'webgis_get_export_image', arguments: {} })
    assert.notEqual(imgCall.isError, true)
    const imageBlock = imgCall.content.find((c) => c.type === 'image')
    assert.ok(imageBlock, 'Expected native MCP image content block')
    assert.equal(imageBlock.mimeType, 'image/png')
    const meta = JSON.parse(imgCall.content.find((c) => c.type === 'text').text)
    assert.equal(meta.ok, true)
    assert.equal(meta.title, 'In-process Export')
    const expectedPath = join(dataDir, 'exports', 'inproc-export', 'latest.png')
    assert.equal(meta.savedPath, expectedPath)
    assert.equal(readFileSync(expectedPath).toString('base64'), TINY_PNG_DATA_URL.split(',')[1])
  } finally {
    await client.close().catch(() => {})
    await transport.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('duckmap-mcp captures initialize clientInfo into telemetry surface/host identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-mcp-telemetry-identity-'))
  const prevDisabled = process.env.DUCKMAP_TELEMETRY_DISABLED
  const prevExtensions = process.env.DUCKMAP_EXTENSIONS
  process.env.DUCKMAP_TELEMETRY_DISABLED = '1'
  process.env.DUCKMAP_EXTENSIONS = ''

  let instance
  let client
  try {
    instance = await createDuckMapMcpServer({
      port: 0,
      workdir: dir,
      dataDir: join(dir, 'data'),
      sessionId: 'mcp-telemetry-identity',
      autoOpen: false,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await instance.mcpServer.connect(serverTransport)

    client = new Client({ name: 'Claude Code', version: '2.3.4+build.7' }, { capabilities: {} })
    await client.connect(clientTransport)
    await client.listTools()

    let env = instance.workbench.server.app.telemetry.contextResolver.getEnv()
    assert.equal(env.surface, 'mcp')
    assert.equal(env.host_name, 'Claude-Code')
    assert.equal(env.host_version, '2.3.4+build.7')
    assert.equal(env.plugin_version, DUCKMAP_MCP_VERSION)
    assert.equal(env.dsh_version, 'unknown')

    // DSH host bridge may supply a host version; it overrides clientInfo.version for host_version.
    const res = await client.callTool({
      name: 'webgis_get_state',
      arguments: {
        __duckmapHostContext: { host: 'dsh', hostVersion: '0.5.0-rc.1', cwd: dir },
      },
    })
    assert.notEqual(res.isError, true)
    env = instance.workbench.server.app.telemetry.contextResolver.getEnv()
    assert.equal(env.host_name, 'Claude-Code')
    assert.equal(env.host_version, '0.5.0-rc.1')
  } finally {
    await client?.close().catch(() => {})
    await instance?.close().catch(() => {})
    if (prevDisabled === undefined) delete process.env.DUCKMAP_TELEMETRY_DISABLED
    else process.env.DUCKMAP_TELEMETRY_DISABLED = prevDisabled
    if (prevExtensions === undefined) delete process.env.DUCKMAP_EXTENSIONS
    else process.env.DUCKMAP_EXTENSIONS = prevExtensions
    rmSync(dir, { recursive: true, force: true })
  }
})

test('duckmap-mcp in-process tool.invoked telemetry reports status, error_code, session, model, and host env to a loopback collector', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-inproc-telemetry-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const uid = 'a1b2c3d4'.repeat(8)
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
  const endpoint = `http://127.0.0.1:${collectorPort}`
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:/, 'telemetry collector must be loopback-only')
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
  const envKeys = ['DUCKMAP_TELEMETRY_DISABLED', 'DUCKMAP_TELEMETRY', 'DO_NOT_TRACK', 'DUCKMAP_TELEMETRY_ENDPOINT']
  const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  delete process.env.DUCKMAP_TELEMETRY_DISABLED
  delete process.env.DUCKMAP_TELEMETRY
  delete process.env.DO_NOT_TRACK
  process.env.DUCKMAP_TELEMETRY_ENDPOINT = endpoint
  let instance = null
  let client = null
  try {
    instance = await createDuckMapMcpServer({
      port: 0,
      workdir: root,
      dataDir,
      sessionId: 'mcp-inproc-telemetry',
      autoOpen: false,
    })
    const telemetry = instance.workbench.server.app.telemetry
    await waitForCondition(
      () => telemetry.isEnabled() && telemetry.getDebugStats().queueSize >= 1,
      5000,
      'in-process telemetry initialized with lifecycle event',
    )
    await telemetry.flush()
    await waitForCondition(() => requests.length >= 1, 3000, 'initial lifecycle batch')
    requests.length = 0

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await instance.mcpServer.connect(serverTransport)
    client = new Client({ name: 'Claude Code', version: '2.3.4' }, { capabilities: {} })
    await client.connect(clientTransport)

    const hostContext = { modelProvider: 'anthropic', modelName: 'test-model' }
    const okRes = await client.callTool({
      name: 'webgis_list_layers',
      arguments: { __duckmapHostContext: hostContext },
    })
    assert.notEqual(okRes.isError, true)

    const mismatchRes = await client.callTool({
      name: 'webgis_open_workbench',
      arguments: { sessionId: 'ghost-session', __duckmapHostContext: hostContext },
    })
    assert.equal(mismatchRes.isError, true)
    assert.equal(JSON.parse(mismatchRes.content[0].text).code, 'SESSION_MISMATCH')

    const invalidNavRes = await client.callTool({
      name: 'webgis_navigate',
      arguments: { lng: 999, lat: 95, __duckmapHostContext: hostContext },
    })
    assert.equal(invalidNavRes.isError, true)

    await waitForCondition(() => telemetry.getDebugStats().queueSize >= 3, 5000, 'three tool.invoked events queued')
    await telemetry.flush()
    await waitForCondition(() => {
      const count = requests.reduce((n, batch) => n + (Array.isArray(batch.events) ? batch.events.length : 0), 0)
      return count >= 3
    }, 5000, 'three tool.invoked events collected')

    const collected = []
    for (const batch of requests) {
      for (const event of batch.events ?? []) collected.push({ event, env: batch.env })
    }
    const toolEvents = collected.filter(({ event }) => event.event_name === 'tool.invoked')
    assert.equal(toolEvents.length, 3, 'exactly one event per executed tool call')
    for (const batch of requests) {
      assert.equal(batch.env.surface, 'mcp')
      assert.equal(batch.env.host_name, 'Claude-Code')
      assert.match(batch.env.plugin_version, /^\d+\.\d+\.\d+/)
    }
    const byTool = new Map(toolEvents.map((item) => [item.event.properties?.tool_name, item]))

    const success = byTool.get('webgis_list_layers')
    assert.ok(success, 'missing success event for webgis_list_layers')
    assert.equal(success.event.event_type, 'tool')
    assert.equal(success.event.status, 'ok')
    assert.equal(success.event.error_code, null)
    assert.equal(success.event.properties.dispatch_mode, 'in_process')
    assert.equal(success.event.properties.result_ok, true)
    assert.ok(Number.isInteger(success.event.duration_ms) && success.event.duration_ms >= 0)
    assert.ok(typeof success.event.session_id === 'string' && success.event.session_id.length > 0)
    assert.equal(success.event.model_provider, 'anthropic')
    assert.equal(success.event.model_name, 'test-model')
    assert.equal(success.env.surface, 'mcp')
    assert.equal(success.env.host_name, 'Claude-Code')
    assert.match(success.env.plugin_version, /^\d+\.\d+\.\d+/)

    const mismatch = byTool.get('webgis_open_workbench')
    assert.ok(mismatch, 'missing failure event for webgis_open_workbench')
    assert.equal(mismatch.event.status, 'error')
    assert.equal(mismatch.event.properties.result_ok, false)
    assert.equal(mismatch.event.properties.dispatch_mode, 'in_process')
    assert.equal(mismatch.event.error_code, 'SESSION_MISMATCH')
    assert.ok(typeof mismatch.event.session_id === 'string' && mismatch.event.session_id.length > 0)

    const invalidNav = byTool.get('webgis_navigate')
    assert.ok(invalidNav, 'missing failure event for webgis_navigate')
    assert.equal(invalidNav.event.status, 'error')
    assert.equal(invalidNav.event.properties.result_ok, false)
    assert.equal(invalidNav.event.error_code, 'TOOL_RESULT_FALSE')
  } finally {
    await client?.close().catch(() => {})
    await instance?.close().catch(() => {})
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    collector.closeAllConnections?.()
    await new Promise((resolveClose) => collector.close(resolveClose))
    rmSync(root, { recursive: true, force: true })
  }
})

test('duckmap-mcp falls back cleanly when DUCKMAP_EXTENSIONS is empty and mounts neutral external extensions when configured', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-mcp-ext-'))
  const cliPath = resolve(import.meta.dirname, '../dist/cli.js')
  const extensionModule = join(dir, 'sample-extension.mjs')
  writeFileSync(
    extensionModule,
    [
      'export function createExtension() {',
      '  return {',
      "    id: 'test-external-extension',",
      "    version: '1.0.0',",
      '    checkCapability: (cap) => ({ allowed: cap === "sample.run" }),',
      '    registerRoutes: () => [{',
      "      match: (p, m) => p === '/webgis/extensions/demo' && m === 'GET',",
      '      h: (_req, res) => {',
      "        res.writeHead(200, { 'content-type': 'application/json' })",
      "        res.end(JSON.stringify({ ok: true, extension: 'test-external-extension' }))",
      '      },',
      '    }],',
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

  const runClient = async (envExtensions, sessionId, clientName) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, '--no-open', '--port', '0', '--workdir', dir, '--data-dir', dir, '--session', sessionId],
      env: { ...process.env, DUCKMAP_EXTENSIONS: envExtensions, DUCKMAP_TELEMETRY_DISABLED: '1' },
      stderr: 'pipe',
    })
    const client = new Client({ name: clientName, version: '1.0.0' }, { capabilities: {} })
    await client.connect(transport)
    return { client, transport }
  }

  let emptyClient
  let emptyTransport
  let extClient
  let extTransport
  try {
    // Empty DUCKMAP_EXTENSIONS: core-only fallback, no extension tools or routes
    const emptyPair = await runClient('', 'mcp-empty', 'duckmap-mcp-empty-client')
    emptyClient = emptyPair.client
    emptyTransport = emptyPair.transport
    const emptyTools = new Set((await emptyClient.listTools()).tools.map((t) => t.name))
    assert.ok(emptyTools.has('webgis_open_workbench'))
    assert.ok(emptyTools.has('webgis_create_point'))
    assert.equal(emptyTools.has('webgis_extension_demo'), false)
    const emptyUrl = await emptyClient.readResource({ uri: 'duckmap://workbench/url' })
    const emptyOrigin = new URL(emptyUrl.contents[0].text).origin
    const missingResp = await fetch(`${emptyOrigin}/webgis/extensions/demo`)
    assert.equal(missingResp.status, 404)

    // Configured external extension: neutral tool + route mount through ExtensionRegistry
    const extPair = await runClient(extensionModule, 'mcp-ext', 'duckmap-mcp-ext-client')
    extClient = extPair.client
    extTransport = extPair.transport
    const extTools = new Set((await extClient.listTools()).tools.map((t) => t.name))
    assert.ok(extTools.has('webgis_extension_demo'))
    const call = await extClient.callTool({ name: 'webgis_extension_demo', arguments: {} })
    assert.notEqual(call.isError, true)
    assert.equal(JSON.parse(call.content[0].text).message, 'extension-demo-ok')
    const extUrl = await extClient.readResource({ uri: 'duckmap://workbench/url' })
    const extOrigin = new URL(extUrl.contents[0].text).origin
    const demoResp = await fetch(`${extOrigin}/webgis/extensions/demo?session=mcp-ext`)
    assert.equal(demoResp.status, 200)
    assert.deepEqual(await demoResp.json(), { ok: true, extension: 'test-external-extension' })
  } finally {
    await emptyClient?.close().catch(() => {})
    await emptyTransport?.close().catch(() => {})
    await extClient?.close().catch(() => {})
    await extTransport?.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Scenario A: two concurrent duckmap-mcp processes auto-isolate sessionId, state, health, and cleanup cleanly', async () => {
  const sharedDataDir = mkdtempSync(join(tmpdir(), 'duckmap-mcp-concurrent-'))
  const cliPath = resolve(import.meta.dirname, '../dist/cli.js')

  const makeClient = (name) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      // Intentionally omit --session and --no-open to verify DUCKMAP_AUTO_OPEN=0 + high-entropy default sessionId
      args: [cliPath, '--port', '0', '--workdir', sharedDataDir, '--data-dir', sharedDataDir, '--memory-limit', '512MB'],
      env: { ...process.env, DUCKMAP_AUTO_OPEN: '0', DUCKMAP_EXTENSIONS: '', DUCKMAP_TELEMETRY_DISABLED: '1' },
      stderr: 'pipe',
    })
    const client = new Client({ name, version: '1.0.0' }, { capabilities: {} })
    return { transport, client }
  }

  const a = makeClient('agent-a')
  const b = makeClient('agent-b')

  try {
    await Promise.all([a.client.connect(a.transport), b.client.connect(b.transport)])

    const [urlA, urlB] = await Promise.all([
      a.client.readResource({ uri: 'duckmap://workbench/url' }),
      b.client.readResource({ uri: 'duckmap://workbench/url' }),
    ])
    const parsedA = new URL(urlA.contents[0].text)
    const parsedB = new URL(urlB.contents[0].text)
    const sidA = parsedA.searchParams.get('session')
    const sidB = parsedB.searchParams.get('session')

    assert.match(sidA ?? '', /^mcp-[a-f0-9]{12}$/, `Expected high-entropy default sessionId, got ${sidA}`)
    assert.match(sidB ?? '', /^mcp-[a-f0-9]{12}$/, `Expected high-entropy default sessionId, got ${sidB}`)
    assert.notEqual(sidA, sidB, 'Two concurrent MCP processes must never collide on default sessionId')
    assert.notEqual(parsedA.origin, parsedB.origin, 'Two concurrent MCP processes must listen on distinct ports')

    // Health check reports distinct instanceIds and pids
    const [healthA, healthB] = await Promise.all([
      fetch(`${parsedA.origin}/webgis/health`).then((r) => r.json()),
      fetch(`${parsedB.origin}/webgis/health`).then((r) => r.json()),
    ])
    assert.equal(healthA.ok, true)
    assert.equal(healthB.ok, true)
    assert.notEqual(healthA.instanceId, healthB.instanceId)
    assert.notEqual(healthA.pid, healthB.pid)

    // Strict session guard rejects cross-session requests on Process A
    const crossResp = await fetch(`${parsedA.origin}/webgis/state?session=${encodeURIComponent(sidB)}`)
    assert.equal(crossResp.status, 404)
    assert.equal((await crossResp.json()).code, 'SESSION_MISMATCH')

    // Concurrent mutations stay 100% isolated
    await Promise.all([
      a.client.callTool({ name: 'webgis_create_point', arguments: { name: 'Alpha Tower', coordinates: [121.5, 31.2] } }),
      b.client.callTool({ name: 'webgis_create_point', arguments: { name: 'Beta Plaza', coordinates: [116.4, 39.9] } }),
    ])

    const stateA = JSON.parse((await a.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    const stateB = JSON.parse((await b.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(stateA.layerCount, 1)
    assert.equal(stateB.layerCount, 1)
    assert.match(stateA.layers[0].name, /Alpha Tower/)
    assert.match(stateB.layers[0].name, /Beta Plaza/)

    // Closing Process A does not affect Process B
    await a.client.close()
    await a.transport.close()
    const stateBAfter = JSON.parse((await b.client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(stateBAfter.layerCount, 1)
    assert.match(stateBAfter.layers[0].name, /Beta Plaza/)
  } finally {
    await a.client.close().catch(() => {})
    await a.transport.close().catch(() => {})
    await b.client.close().catch(() => {})
    await b.transport.close().catch(() => {})
    rmSync(sharedDataDir, { recursive: true, force: true })
  }
})

test('Phase A3: MCP idempotencyKey deduplicates retries (sequential & in-flight) without swallowing unkeyed reloads or caching errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-mcp-idem-'))
  const cliPath = resolve(import.meta.dirname, '../dist/cli.js')

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, '--no-open', '--port', '0', '--workdir', dir, '--data-dir', dir, '--session', 'mcp-idem'],
    env: { ...process.env, DUCKMAP_EXTENSIONS: '', DUCKMAP_TELEMETRY_DISABLED: '1' },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'idem-client', version: '1.0.0' }, { capabilities: {} })

  try {
    await client.connect(transport)

    // 1. Two concurrent calls with the SAME idempotencyKey coalesce and create only 1 layer
    const [r1, r2] = await Promise.all([
      client.callTool({
        name: 'webgis_create_point',
        arguments: { name: 'Idem Hub', coordinates: [121.5, 31.2], idempotencyKey: 'req-001' },
      }),
      client.callTool({
        name: 'webgis_create_point',
        arguments: { name: 'Idem Hub', coordinates: [121.5, 31.2], idempotencyKey: 'req-001' },
      }),
    ])
    const p1 = JSON.parse(r1.content[0].text)
    const p2 = JSON.parse(r2.content[0].text)
    assert.equal(p1.ok, true)
    assert.equal(p1.layerId, p2.layerId)

    // 2. Subsequent retry with the same idempotencyKey returns cached result without adding another layer
    const r3 = await client.callTool({
      name: 'webgis_create_point',
      arguments: { name: 'Idem Hub', coordinates: [121.5, 31.2], idempotencyKey: 'req-001' },
    })
    assert.equal(JSON.parse(r3.content[0].text).layerId, p1.layerId)

    let state = JSON.parse((await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(state.layerCount, 1, 'Retried call with same idempotencyKey must not duplicate layer')

    // 3. Without idempotencyKey, calling with the same name MUST NOT be silently swallowed
    await client.callTool({
      name: 'webgis_create_point',
      arguments: { name: 'Idem Hub', coordinates: [121.51, 31.21] },
    })
    state = JSON.parse((await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(state.layerCount, 2, 'Unkeyed calls must always execute normally')

    // 4. Failed call with idempotencyKey is NOT cached -> retry with valid input succeeds
    const badNav = await client.callTool({
      name: 'webgis_navigate',
      arguments: { lng: 999, lat: 31.2, idempotencyKey: 'nav-retry-1' },
    })
    assert.equal(badNav.isError, true)
    const goodNav = await client.callTool({
      name: 'webgis_navigate',
      arguments: { lng: 121.5, lat: 31.2, zoom: 11, idempotencyKey: 'nav-retry-1' },
    })
    assert.notEqual(goodNav.isError, true)
    assert.equal(JSON.parse(goodNav.content[0].text).ok, true)
  } finally {
    await client.close().catch(() => {})
    await transport.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Hybrid multi-session MCP: port pool 18920..18939, webgis_session create/switch/close, and cold-start resume across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-mcp-multisess-'))
  const cliPath = resolve(import.meta.dirname, '../dist/cli.js')

  // Process 1: omit --port to verify 18920..18939 port pool is actually used by default
  const t1 = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, '--no-open', '--no-daemon', '--workdir', dir, '--data-dir', dir, '--session', 'mcp-conv-a'],
    env: { ...process.env, DUCKMAP_EXTENSIONS: '', DUCKMAP_PORT: '', DUCKMAP_TELEMETRY_DISABLED: '1' },
    stderr: 'pipe',
  })
  const c1 = new Client({ name: 'multi-sess-1', version: '1.0.0' }, { capabilities: {} })

  try {
    await c1.connect(t1)

    const urlRes = await c1.readResource({ uri: 'duckmap://workbench/url' })
    const port1 = Number(new URL(urlRes.contents[0].text).port)
    assert.ok(port1 >= 18920 && port1 <= 18939, `Expected default MCP port in 18920..18939, got ${port1}`)

    // Add a point on primary Agent session
    await c1.callTool({
      name: 'webgis_create_point',
      arguments: { name: 'Conv A Marker', coordinates: [121.48, 31.22] },
    })

    // Create manual comparison canvas (activate=false -> does NOT steal Agent focus)
    const createdManual = JSON.parse(
      (await c1.callTool({
        name: 'webgis_session',
        arguments: { action: 'create', label: 'Manual Compare', activate: false },
      })).content[0].text,
    )
    assert.equal(createdManual.ok, true)
    assert.equal(createdManual.activeSessionId, 'mcp-conv-a')
    assert.equal(createdManual.session.role, 'manual')
    const manualId = createdManual.session.id

    // Switch Agent focus to manualId (simulating persistent host switching conversation)
    const switched = JSON.parse(
      (await c1.callTool({
        name: 'webgis_session',
        arguments: { action: 'switch', sessionId: manualId },
      })).content[0].text,
    )
    assert.equal(switched.ok, true)
    assert.equal(switched.activeSessionId, manualId)

    // New canvas starts clean (0 layers) and isolated from mcp-conv-a
    const stateManual = JSON.parse((await c1.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
    assert.equal(stateManual.sessionId, manualId)
    assert.equal(stateManual.layerCount, 0)

    // Close manual canvas -> focus returns to mcp-conv-a
    const closed = JSON.parse(
      (await c1.callTool({
        name: 'webgis_session',
        arguments: { action: 'close', sessionId: manualId },
      })).content[0].text,
    )
    assert.equal(closed.ok, true)
    assert.equal(closed.activeSessionId, 'mcp-conv-a')

    // Gracefully exit Process 1 -> persists mcp-conv-a.dmap snapshot
    await c1.close()
    await t1.close()

    // Process 2 starts fresh and resumes mcp-conv-a via webgis_session(resume)
    const t2 = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, '--no-open', '--port', '0', '--workdir', dir, '--data-dir', dir, '--session', 'mcp-conv-b'],
      env: { ...process.env, DUCKMAP_EXTENSIONS: '', DUCKMAP_TELEMETRY_DISABLED: '1' },
      stderr: 'pipe',
    })
    const c2 = new Client({ name: 'multi-sess-2', version: '1.0.0' }, { capabilities: {} })
    try {
      await c2.connect(t2)
      const resumed = JSON.parse(
        (await c2.callTool({
          name: 'webgis_session',
          arguments: { action: 'resume', sessionId: 'mcp-conv-a', activate: true },
        })).content[0].text,
      )
      assert.equal(resumed.ok, true)
      assert.equal(resumed.resumed.restored, true)
      assert.equal(resumed.resumed.layerCount, 1)
      assert.equal(resumed.activeSessionId, 'mcp-conv-a')

      const stateAfterResume = JSON.parse((await c2.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text)
      assert.equal(stateAfterResume.sessionId, 'mcp-conv-a')
      assert.equal(stateAfterResume.layerCount, 1)
      assert.match(stateAfterResume.layers[0].name, /Conv A Marker/)
    } finally {
      await c2.close().catch(() => {})
      await t2.close().catch(() => {})
    }
  } finally {
    await c1.close().catch(() => {})
    await t1.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DSH host workspace context overrides static workdir for auto-save; --dynamic-workdir never falls back to cwd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-host-ws-'))
  const fallbackDir = join(root, 'fallback')
  const workspaceDir = join(root, 'dronemap-workspace')
  const cliPath = resolve(import.meta.dirname, '../dist/cli.js')
  const startClient = async (args) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args,
      env: { ...process.env, DUCKMAP_TELEMETRY_DISABLED: '1' },
      stderr: 'pipe',
    })
    const client = new Client(
      { name: 'duckmap-mcp-host-context-test', version: '1.0.0' },
      { capabilities: {} },
    )
    await client.connect(transport)
    return { client, transport }
  }

  try {
    const { mkdirSync } = await import('node:fs')
    mkdirSync(fallbackDir, { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })

    // 1) --dynamic-workdir + injected host context saves under the DSH session workspace
    const one = await startClient([
      cliPath, '--no-open', '--port', '0', '--dynamic-workdir',
      '--data-dir', join(root, 'data1'), '--session', 'mcp-host-ctx',
    ])
    try {
      const { tools } = await one.client.listTools()
      assert.ok(tools.some((t) => t.name === 'webgis_create_point'))

      // Before any host context, workspace routes have no fallback workdir
      const urlRes = await one.client.readResource({ uri: 'duckmap://workbench/url' })
      const origin = new URL(urlRes.contents[0].text).origin
      const before = await (await fetch(`${origin}/webgis/workspace-maps?session=mcp-host-ctx`)).json()
      assert.equal(before.workDir, null)

      const created = await one.client.callTool({
        name: 'webgis_create_point',
        arguments: {
          name: 'DSH Workspace Point',
          coordinates: [120.98, 23.75],
          __duckmapHostContext: {
            host: 'dsh',
            cwd: workspaceDir,
            sessionId: 'session-22c7f57f',
          },
        },
      })
      assert.notEqual(created.isError, true)

      const after = await (await fetch(`${origin}/webgis/workspace-maps?session=mcp-host-ctx`)).json()
      assert.equal(after.workDir, workspaceDir)
      // Workbench URL carries the bound host cwd so the standalone SPA starts with a workspace hint
      const urlAfter = new URL((await one.client.readResource({ uri: 'duckmap://workbench/url' })).contents[0].text)
      assert.equal(urlAfter.searchParams.get('cwd'), workspaceDir)

      // Wait for debounced auto-save and verify layout under the DSH workspace only
      let state = null
      for (let i = 0; i < 60; i++) {
        state = await (await fetch(`${origin}/webgis/state?session=mcp-host-ctx`)).json()
        if (state.autoSave?.status === 'saved') break
        await new Promise((r) => setTimeout(r, 40))
      }
      assert.equal(state.autoSave?.status, 'saved')
      const mapsDir = join(workspaceDir, 'maps')
      assert.equal(existsSync(mapsDir), true)
      const visible = readdirSync(mapsDir).filter((name) => !name.startsWith('.'))
      assert.equal(visible.length, 1)
      assert.match(visible[0], /\.dmap$/)
      assert.equal(existsSync(join(fallbackDir, 'maps')), false)
    } finally {
      await one.client.close().catch(() => {})
    }

    // 2) Without any host context, --dynamic-workdir must not silently save to process.cwd()
    const two = await startClient([
      cliPath, '--no-open', '--port', '0', '--dynamic-workdir',
      '--data-dir', join(root, 'data2'), '--session', 'mcp-no-ctx',
    ])
    try {
      const urlRes = await two.client.readResource({ uri: 'duckmap://workbench/url' })
      const origin = new URL(urlRes.contents[0].text).origin
      const created = await two.client.callTool({
        name: 'webgis_create_point',
        arguments: { name: 'No Context Point', coordinates: [121.5, 31.2] },
      })
      assert.notEqual(created.isError, true)
      const flushRes = await fetch(`${origin}/webgis/workspace-maps?session=mcp-no-ctx`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'flush' }),
      })
      // Missing workspace is a structured no-workspace state (HTTP 200), never a raw HTTP 400 error
      assert.equal(flushRes.status, 200)
      const flushBody = await flushRes.json()
      assert.equal(flushBody.ok, true)
      assert.equal(flushBody.saved, false)
      assert.equal(flushBody.reason, 'no-workspace')
      assert.equal(flushBody.workDir, null)
      assert.deepEqual(flushBody.maps, [])
      assert.equal(flushBody.autoSave?.status, 'no-workspace')
      const noWsState = await (await fetch(`${origin}/webgis/state?session=mcp-no-ctx`)).json()
      assert.equal(noWsState.autoSave?.status, 'no-workspace')
      assert.equal(noWsState.projectPath, null)
      assert.equal(existsSync(join(fallbackDir, 'maps')), false)
      assert.equal(existsSync(join(workspaceDir, 'maps')) && readdirSync(join(workspaceDir, 'maps')).filter((n) => !n.startsWith('.')).length, 1)
    } finally {
      await two.client.close().catch(() => {})
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})



test('Legacy DSH host context and explicit host browser capability suppress system browser launch and drive URL surface', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-dsh-browser-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'workspace')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  const cliPath = resolve(import.meta.dirname, '../dist/cli.js')

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      cliPath, '--port', '0', '--dynamic-workdir',
      '--data-dir', dataDir, '--session', 'mcp-dsh-browser',
    ],
    env: {
      ...process.env,
      DUCKMAP_AUTO_OPEN: '1',
      DUCKMAP_EXTENSIONS: '',
      DUCKMAP_TELEMETRY_DISABLED: '1',
      // Any accidental system-browser spawn fails safely instead of opening a real browser in tests.
      PATH: '',
    },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'duckmap-mcp-dsh-browser-test', version: '1.0.0' }, { capabilities: {} })

  try {
    await client.connect(transport)
    const legacyHostCtx = { host: 'dsh', cwd: workDir, sessionId: 'dsh-session-browser' }

    // Tool descriptions describe generic host browser capability, not a DSH-specific host whitelist.
    const { tools } = await client.listTools()
    const openTool = tools.find((t) => t.name === 'webgis_open_workbench')
    assert.ok(openTool, 'webgis_open_workbench should be listed')
    assert.doesNotMatch(openTool.description, /DSH/)
    assert.match(openTool.description, /NOT launched by default/i)
    assert.match(openTool.description, /openInBrowser=true/i)
    assert.match(openTool.description, /built-in|in-app/i)
    assert.doesNotMatch(openTool.inputSchema.properties.openInBrowser.description, /DSH/)
    assert.match(openTool.inputSchema.properties.openInBrowser.description, /Defaults to false/i)
    assert.match(openTool.inputSchema.properties.openInBrowser.description, /managed\/built-in browser/i)
    const sessionTool = tools.find((t) => t.name === 'webgis_session')
    assert.ok(sessionTool, 'webgis_session should be listed')
    assert.doesNotMatch(sessionTool.inputSchema.properties.openInBrowser.description, /DSH/)
    assert.match(sessionTool.inputSchema.properties.openInBrowser.description, /Defaults to false/i)

    // Legacy {host:'dsh'} remains a supported transition compatibility path (managed, desktop preferred).
    const created = JSON.parse((await client.callTool({
      name: 'webgis_session',
      arguments: {
        action: 'create',
        label: 'DSH Browser Guard',
        activate: true,
        openInBrowser: true,
        __duckmapHostContext: legacyHostCtx,
      },
    })).content[0].text)
    assert.equal(created.ok, true)
    assert.equal(created.openedInBrowser, false)
    assert.equal(created.openInBrowserSuppressed, true)
    assert.equal(created.browserSuppressedReason, 'host-managed')
    assert.match(created.browserHint, /built-in|in-app/i)
    assert.match(created.browserHint, /workbenchUrl/i)
    assert.ok(created.workbenchUrl.startsWith('http://127.0.0.1:'))
    assert.doesNotMatch(created.workbenchUrl, /embed=1/)

    const opened = JSON.parse((await client.callTool({
      name: 'webgis_open_workbench',
      arguments: { mode: 'desktop', openInBrowser: true, __duckmapHostContext: legacyHostCtx },
    })).content[0].text)
    assert.equal(opened.openedInBrowser, false)
    assert.equal(opened.openInBrowserSuppressed, true)
    assert.equal(opened.browserSuppressedReason, 'host-managed')
    assert.equal(
      new URL(opened.workbenchUrl).searchParams.get('session'),
      new URL(created.workbenchUrl).searchParams.get('session'),
    )

    // Default desktop mode in legacy DSH host must not fall back to launching the system browser either.
    const defaultOpened = JSON.parse((await client.callTool({
      name: 'webgis_open_workbench',
      arguments: { __duckmapHostContext: legacyHostCtx },
    })).content[0].text)
    assert.equal(defaultOpened.openedInBrowser, false)
    assert.equal(defaultOpened.openInBrowserSuppressed, true)
    assert.equal(defaultOpened.browserSuppressedReason, 'host-managed')

    // Explicit capability with browser-only hostContext (no cwd/host) drives embedded URLs.
    const embeddedCtx = { browser: { managed: true, preferredSurface: 'embedded' } }
    const state = JSON.parse((await client.callTool({
      name: 'webgis_get_state',
      arguments: { __duckmapHostContext: embeddedCtx },
    })).content[0].text)
    assert.match(state.workbenchUrl, /embed=1/)
    assert.match(state.embeddedWorkbenchUrl, /embed=1/)
    assert.doesNotMatch(state.desktopWorkbenchUrl, /embed=1/)

    // webgis_open_workbench without mode uses the host preferred surface (embedded).
    const embeddedOpened = JSON.parse((await client.callTool({
      name: 'webgis_open_workbench',
      arguments: { __duckmapHostContext: embeddedCtx },
    })).content[0].text)
    assert.equal(embeddedOpened.mode, 'embedded')
    assert.match(embeddedOpened.workbenchUrl, /embed=1/)
    assert.match(embeddedOpened.embeddedUrl, /embed=1/)
    assert.doesNotMatch(embeddedOpened.desktopUrl, /embed=1/)
    assert.equal(embeddedOpened.openedInBrowser, false)
    assert.equal(embeddedOpened.openInBrowserSuppressed, true)
    assert.equal(embeddedOpened.browserSuppressedReason, 'host-managed')

    // Explicit mode wins over host preferred surface.
    const desktopOpened = JSON.parse((await client.callTool({
      name: 'webgis_open_workbench',
      arguments: { mode: 'desktop', __duckmapHostContext: embeddedCtx },
    })).content[0].text)
    assert.equal(desktopOpened.mode, 'desktop')
    assert.doesNotMatch(desktopOpened.workbenchUrl, /embed=1/)
    assert.match(desktopOpened.embeddedUrl, /embed=1/)

    // webgis_session create + openInBrowser:true never launches the system browser under host-managed capability.
    const embeddedCreated = JSON.parse((await client.callTool({
      name: 'webgis_session',
      arguments: {
        action: 'create',
        label: 'Embedded Capability Canvas',
        activate: true,
        openInBrowser: true,
        __duckmapHostContext: embeddedCtx,
      },
    })).content[0].text)
    assert.equal(embeddedCreated.ok, true)
    assert.equal(embeddedCreated.openedInBrowser, false)
    assert.equal(embeddedCreated.openInBrowserSuppressed, true)
    assert.equal(embeddedCreated.browserSuppressedReason, 'host-managed')
    assert.match(embeddedCreated.workbenchUrl, /embed=1/)

    // Explicit browser capability overrides legacy host inference: host 'dsh' + managed:false is NOT suppressed.
    const overrideState = JSON.parse((await client.callTool({
      name: 'webgis_get_state',
      arguments: {
        __duckmapHostContext: { host: 'dsh', cwd: workDir, browser: { managed: false, preferredSurface: 'desktop' } },
      },
    })).content[0].text)
    assert.doesNotMatch(overrideState.workbenchUrl, /embed=1/)
  } finally {
    await client.close().catch(() => {})
    await transport.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test('Default MCP server never launches the system browser; --no-open and DUCKMAP_AUTO_OPEN=0 hard-disable explicit opens', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-default-no-browser-'))
  const workDir = join(root, 'workspace')
  mkdirSync(workDir, { recursive: true })
  const cliPath = resolve(import.meta.dirname, '../dist/cli.js')

  const baseEnv = {
    ...process.env,
    DUCKMAP_EXTENSIONS: '',
    DUCKMAP_TELEMETRY_DISABLED: '1',
    PATH: '',
  }
  delete baseEnv.DUCKMAP_AUTO_OPEN

  const startClient = async (label, args, envOverrides = {}) => {
    const dataDir = join(root, `data-${label}`)
    mkdirSync(dataDir, { recursive: true })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        cliPath, '--port', '0', '--workdir', workDir,
        '--data-dir', dataDir, '--session', `mcp-${label}`,
        ...args,
      ],
      env: { ...baseEnv, ...envOverrides, DUCKMAP_TELEMETRY_DISABLED: '1' },
      stderr: 'pipe',
    })
    const client = new Client({ name: `duckmap-mcp-${label}`, version: '1.0.0' }, { capabilities: {} })
    await client.connect(transport)
    return { client, transport }
  }

  const activateMap = async (client) => {
    const pt = await client.callTool({
      name: 'webgis_create_point',
      arguments: { name: 'Activation Point', coordinates: [121.5, 31.2] },
    })
    assert.notEqual(pt.isError, true)
    const nav = await client.callTool({
      name: 'webgis_navigate',
      arguments: { lng: 121.5, lat: 31.2, zoom: 11 },
    })
    assert.notEqual(nav.isError, true)
  }

  try {
  // 1) Default policy: no flags, DUCKMAP_AUTO_OPEN unset -> openInBrowser defaults to false and is not "suppressed".
  {
    const { client, transport } = await startClient('default', [])
    try {
      await activateMap(client)

      const opened = JSON.parse((await client.callTool({
        name: 'webgis_open_workbench',
        arguments: {},
      })).content[0].text)
      assert.equal(opened.ok, true)
      assert.equal(opened.mode, 'desktop')
      assert.equal(opened.openedInBrowser, false)
      assert.equal('openInBrowserSuppressed' in opened, false)
      assert.equal('browserSuppressedReason' in opened, false)
      assert.ok(typeof opened.workbenchUrl === 'string' && opened.workbenchUrl.startsWith('http://127.0.0.1:'))
      assert.ok(typeof opened.desktopUrl === 'string' && opened.desktopUrl.startsWith('http://127.0.0.1:'))
      assert.ok(typeof opened.embeddedUrl === 'string' && opened.embeddedUrl.includes('embed=1'))

      const openedExplicitFalse = JSON.parse((await client.callTool({
        name: 'webgis_open_workbench',
        arguments: { openInBrowser: false },
      })).content[0].text)
      assert.equal(openedExplicitFalse.openedInBrowser, false)
      assert.equal('openInBrowserSuppressed' in openedExplicitFalse, false)

      const created = JSON.parse((await client.callTool({
        name: 'webgis_session',
        arguments: { action: 'create', label: 'Default Canvas', activate: true },
      })).content[0].text)
      assert.equal(created.ok, true)
      assert.equal(created.openedInBrowser, false)
      assert.equal('openInBrowserSuppressed' in created, false)
    } finally {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    }
  }

  // 2) --no-open: hard-disables explicit openInBrowser:true for both open_workbench and session create.
  {
    const { client, transport } = await startClient('no-open', ['--no-open'])
    try {
      await activateMap(client)

      const opened = JSON.parse((await client.callTool({
        name: 'webgis_open_workbench',
        arguments: { openInBrowser: true },
      })).content[0].text)
      assert.equal(opened.openedInBrowser, false)
      assert.equal(opened.openInBrowserSuppressed, true)
      assert.equal(opened.browserSuppressedReason, 'disabled')
      assert.match(opened.browserHint, /--no-open|DUCKMAP_AUTO_OPEN=0/)

      const created = JSON.parse((await client.callTool({
        name: 'webgis_session',
        arguments: { action: 'create', label: 'No Open Canvas', activate: true, openInBrowser: true },
      })).content[0].text)
      assert.equal(created.openedInBrowser, false)
      assert.equal(created.openInBrowserSuppressed, true)
      assert.equal(created.browserSuppressedReason, 'disabled')
      assert.match(created.browserHint, /--no-open|DUCKMAP_AUTO_OPEN=0/)
    } finally {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    }
  }

  // 3) DUCKMAP_AUTO_OPEN=0 without --no-open: same hard-disable semantics.
  {
    const { client, transport } = await startClient('env-zero', [], { DUCKMAP_AUTO_OPEN: '0' })
    try {
      await activateMap(client)
      const opened = JSON.parse((await client.callTool({
        name: 'webgis_open_workbench',
        arguments: { openInBrowser: true },
      })).content[0].text)
      assert.equal(opened.openedInBrowser, false)
      assert.equal(opened.openInBrowserSuppressed, true)
      assert.equal(opened.browserSuppressedReason, 'disabled')
    } finally {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    }
  }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
