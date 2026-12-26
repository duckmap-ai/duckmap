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
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createDuckMapMcpServer } from '../dist/mcp-server.js'
import { startMcpWorkbench } from '../dist/local-workbench.js'

// 测试隔离：本文件默认强制禁用遥测，绝不向生产端点发送任何数据。
process.env.DUCKMAP_TELEMETRY_DISABLED = '1'

async function waitFor(check, timeoutMs = 4000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for condition')
}

async function withTelemetryDisabled(fn) {
  const prevDisabled = process.env.DUCKMAP_TELEMETRY_DISABLED
  const prevExtensions = process.env.DUCKMAP_EXTENSIONS
  process.env.DUCKMAP_TELEMETRY_DISABLED = '1'
  process.env.DUCKMAP_EXTENSIONS = ''
  try {
    return await fn()
  } finally {
    if (prevDisabled === undefined) delete process.env.DUCKMAP_TELEMETRY_DISABLED
    else process.env.DUCKMAP_TELEMETRY_DISABLED = prevDisabled
    if (prevExtensions === undefined) delete process.env.DUCKMAP_EXTENSIONS
    else process.env.DUCKMAP_EXTENSIONS = prevExtensions
  }
}

async function connectInstance(opts, clientCapabilities = {}) {
  const instance = await createDuckMapMcpServer({ port: 0, autoOpen: false, ...opts })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await instance.mcpServer.connect(serverTransport)
  const client = new Client(
    { name: 'duckmap-mcp-workspace-test', version: '1.0.0' },
    { capabilities: clientCapabilities },
  )
  await client.connect(clientTransport)
  return { instance, client }
}

test('workspace bindings are strictly per session: clearing or creating sessions never leaks host workdir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-workspace-isolation-'))
  const dirA = join(root, 'dir-a')
  const dirB = join(root, 'dir-b')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  const workbench = await startMcpWorkbench({
    port: 0,
    workdir: null,
    dataDir: join(root, 'data'),
    sessionId: 'sA',
    autoOpen: false,
  })
  try {
    assert.equal(workbench.bindHostWorkdir(dirA, 'sA'), true)
    assert.equal(workbench.bindHostWorkdir(dirB, 'sB'), true)

    assert.deepEqual(workbench.getWorkspaceInfo('sA'), {
      dir: dirA,
      source: 'host-session-workdir',
      mapsDir: join(dirA, 'maps'),
      roots: [],
      candidateDir: null,
      projectPath: null,
    })
    assert.equal(await workbench.server.app.runtime.workspace.resolveWorkdir('sA'), dirA)
    assert.deepEqual(
      await workbench.server.app.runtime.workspace.resolveWorkdirDetailed('sB'),
      { dir: dirB, source: 'host-session-workdir' },
    )
    // No process-global fallback was written for an unrelated session.
    assert.equal(await workbench.server.app.runtime.workspace.resolveWorkdir('unbound-session'), null)

    // Clearing sA leaves sB untouched.
    workbench.clearHostWorkdir('sA')
    assert.equal(workbench.getWorkspaceInfo('sA').dir, null)
    assert.equal(workbench.getWorkspaceInfo('sA').source, null)
    assert.equal(workbench.getWorkspaceInfo('sB').dir, dirB)
    assert.equal(await workbench.server.app.runtime.workspace.resolveWorkdir('sB'), dirB)

    // A third session never inherits sA/sB workdirs.
    const created = workbench.server.app.sessionRegistry.create({ id: 'sC', activate: false })
    assert.equal(created.id, 'sC')
    assert.equal(workbench.getWorkspaceInfo('sC').dir, null)
    assert.equal(workbench.getWorkspaceInfo('sC').source, null)
    assert.equal(await workbench.server.app.runtime.workspace.resolveWorkdir('sC'), null)

    // Explicit binding outranks host binding for that session only.
    assert.equal(workbench.setExplicitWorkdir(dirA, 'sB'), true)
    assert.equal(workbench.getWorkspaceInfo('sB').dir, dirA)
    assert.equal(workbench.getWorkspaceInfo('sB').source, 'session-explicit')

    // Disposing a session cleans up all of its workdir state only.
    workbench.disposeSessionWorkdir('sB')
    assert.equal(workbench.getWorkspaceInfo('sB').dir, null)
    assert.equal(workbench.getWorkspaceInfo('sB').source, null)
  } finally {
    await workbench.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test('MCP roots/list and notifications/roots/list_changed drive workspace source and unsafe roots are ignored', async () => {
  await withTelemetryDisabled(async () => {
    const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-roots-'))
    const dirA = join(root, 'root-a')
    const dirB = join(root, 'root-b')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    let roots = [
      { uri: pathToFileURL(dirA).href },
      { uri: 'file:///' },
    ]
    let instance
    let client
    try {
      instance = await createDuckMapMcpServer({
        port: 0,
        workdir: null,
        dataDir: join(root, 'data'),
        sessionId: 'mcp-roots',
        autoOpen: false,
      })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await instance.mcpServer.connect(serverTransport)
      client = new Client(
        { name: 'roots-test-client', version: '1.0.0' },
        { capabilities: { roots: { listChanged: true } } },
      )
      client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots }))
      await client.connect(clientTransport)

      await waitFor(() => instance.workbench.getWorkspaceInfo('mcp-roots').source === 'mcp-roots')
      let info = instance.workbench.getWorkspaceInfo('mcp-roots')
      assert.equal(info.dir, dirA)
      assert.equal(info.source, 'mcp-roots')
      assert.deepEqual(info.roots, [dirA], 'unsafe root file:/// must be filtered out')
      assert.equal(info.mapsDir, join(dirA, 'maps'))

      const state = JSON.parse(
        (await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal(state.workspace.dir, dirA)
      assert.equal(state.workspace.source, 'mcp-roots')

      const resource = JSON.parse(
        (await client.readResource({ uri: 'duckmap://state' })).contents[0].text,
      )
      assert.equal(resource.workspace.dir, dirA)
      assert.equal(resource.workspace.source, 'mcp-roots')

      // Client changes roots -> server refreshes on notifications/roots/list_changed.
      roots = [{ uri: pathToFileURL(dirB).href }]
      await client.sendRootsListChanged()
      await waitFor(() => instance.workbench.getWorkspaceInfo('mcp-roots').dir === dirB)
      info = instance.workbench.getWorkspaceInfo('mcp-roots')
      assert.equal(info.dir, dirB)
      assert.equal(info.source, 'mcp-roots')
      assert.deepEqual(info.roots, [dirB])

      // Explicit set_workdir still outranks MCP roots for that session.
      const bound = JSON.parse(
        (await client.callTool({
          name: 'webgis_session',
          arguments: { action: 'set_workdir', workdir: dirA },
        })).content[0].text,
      )
      assert.equal(bound.ok, true)
      assert.equal(bound.workspace.dir, dirA)
      assert.equal(bound.workspace.source, 'session-explicit')
      info = instance.workbench.getWorkspaceInfo('mcp-roots')
      assert.equal(info.dir, dirA)
      assert.equal(info.source, 'session-explicit')
    } finally {
      await client?.close().catch(() => {})
      await instance?.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})

test('Option A: unbound session infers candidateDir, never creates maps/, rejects invalid workdirs, and binds via set_workdir', async () => {
  await withTelemetryDisabled(async () => {
    const root = mkdtempSync(join(tmpdir(), 'duckmap-mcp-option-a-'))
    const projectDir = join(root, 'project')
    const otherDir = join(root, 'other')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(otherDir, { recursive: true })
    const csvPath = join(projectDir, 'orders.csv')
    writeFileSync(csvPath, 'name,lon,lat\nA,121.5,31.2\nB,121.6,31.3\n')
    const otherCsvPath = join(otherDir, 'cities.csv')
    writeFileSync(otherCsvPath, 'name,lon,lat\nC,120.0,30.0\n')
    const mapsDir = join(projectDir, 'maps')
    const expectedHint =
      `No workspace bound for this session. Ask the user to confirm saving maps and intermediate data to ${projectDir}/maps/, `
      + `then call webgis_session(action="set_workdir", workdir="${projectDir}").`

    let instance
    let client
    try {
      const connected = await connectInstance({
        workdir: null,
        dataDir: join(root, 'data'),
        sessionId: 'mcp-option-a',
      })
      instance = connected.instance
      client = connected.client

      // Fully unbound initially: no dir, no candidate, state returns unbound guidance hint.
      let state = JSON.parse(
        (await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal(state.workspace.dir, null)
      assert.equal(state.workspace.source, null)
      assert.equal(state.workspace.candidateDir, null)
      assert.match(state.workspaceHint ?? '', /set_workdir/)
      assert.doesNotMatch(state.workspaceHint ?? '', /already has \d+ layer/)

      // Core tools without local file paths stay quiet (no generic unbound workspaceHint spam).
      const listLayersEmpty = JSON.parse(
        (await client.callTool({ name: 'webgis_list_layers', arguments: {} })).content[0].text,
      )
      assert.equal(listLayersEmpty.workspaceHint, undefined)

      // Loading/inspecting a local file surfaces candidateDir + workspaceHint only.
      const inspected = await client.callTool({
        name: 'webgis_inspect_file',
        arguments: { url: csvPath },
      })
      assert.notEqual(inspected.isError, true)
      const inspectPayload = JSON.parse(inspected.content[0].text)
      assert.equal(inspectPayload.ok, true)
      assert.equal(inspectPayload.workspaceHint, expectedHint)
      assert.equal(existsSync(mapsDir), false, 'candidate inference must never create maps/')

      state = JSON.parse(
        (await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal(state.workspace.dir, null)
      assert.equal(state.workspace.source, null)
      assert.equal(state.workspace.candidateDir, projectDir)
      assert.equal(state.workspace.mapsDir, null)
      assert.equal(state.workspaceHint, expectedHint)
      assert.equal(existsSync(mapsDir), false)

      // Invalid workdir values are rejected with a structured INVALID_WORKDIR error.
      const invalidWorkdirs = [
        undefined,
        'relative/project',
        '/',
        homedir(),
        join(homedir(), '.duckmap'),
        join(root, 'does-not-exist'),
        csvPath,
      ]
      for (const workdir of invalidWorkdirs) {
        const args = workdir === undefined ? { action: 'set_workdir' } : { action: 'set_workdir', workdir }
        const bad = await client.callTool({ name: 'webgis_session', arguments: args })
        assert.equal(bad.isError, true, `Expected invalid workdir to fail: ${String(workdir)}`)
        const payload = JSON.parse(bad.content[0].text)
        assert.equal(payload.ok, false)
        assert.equal(payload.code, 'INVALID_WORKDIR')
        assert.equal(typeof payload.message, 'string')
      }
      assert.equal(instance.workbench.getWorkspaceInfo('mcp-option-a').dir, null)

      // Explicit set_workdir binds strictly to this session and clears the unbound hint.
      const bound = JSON.parse(
        (await client.callTool({
          name: 'webgis_session',
          arguments: { action: 'set_workdir', workdir: projectDir },
        })).content[0].text,
      )
      assert.equal(bound.ok, true)
      assert.equal(bound.action, 'set_workdir')
      assert.equal(bound.sessionId, 'mcp-option-a')
      assert.equal(bound.workspace.dir, projectDir)
      assert.equal(bound.workspace.source, 'session-explicit')
      assert.equal(bound.workspace.mapsDir, mapsDir)
      assert.equal(bound.workspace.candidateDir, null)
      assert.ok(bound.workbenchUrl.startsWith('http://127.0.0.1:'))
      assert.equal(existsSync(mapsDir), false, 'set_workdir must not create maps/ eagerly')

      state = JSON.parse(
        (await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal(state.workspace.dir, projectDir)
      assert.equal(state.workspace.source, 'session-explicit')
      assert.equal(state.workspaceHint, undefined)

      // Candidate inference never overwrites an explicit binding.
      await client.callTool({ name: 'webgis_inspect_file', arguments: { url: otherCsvPath } })
      state = JSON.parse(
        (await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal(state.workspace.dir, projectDir)
      assert.equal(state.workspace.source, 'session-explicit')
      assert.equal(state.workspace.candidateDir, null)

      // A newly created session does not inherit the explicit workdir.
      const created = JSON.parse(
        (await client.callTool({
          name: 'webgis_session',
          arguments: { action: 'create', label: 'Fresh Session', activate: true },
        })).content[0].text,
      )
      assert.equal(created.ok, true)
      const freshId = created.session.id
      assert.notEqual(freshId, 'mcp-option-a')
      const freshState = JSON.parse(
        (await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal(freshState.sessionId, freshId)
      assert.equal(freshState.workspace.dir, null)
      assert.equal(freshState.workspace.source, null)
      assert.match(freshState.workspaceHint ?? '', /set_workdir/)
      assert.equal(instance.workbench.getWorkspaceInfo('mcp-option-a').dir, projectDir)

      // Session list exposes compact workspace info per session.
      const listed = JSON.parse(
        (await client.callTool({ name: 'webgis_session', arguments: { action: 'list' } })).content[0].text,
      )
      const originalEntry = listed.sessions.find((s) => s.id === 'mcp-option-a')
      const freshEntry = listed.sessions.find((s) => s.id === freshId)
      assert.equal(originalEntry.workspaceDir, projectDir)
      assert.equal(originalEntry.workspaceSource, 'session-explicit')
      assert.equal(freshEntry.workspaceDir, null)
      assert.equal(freshEntry.workspaceSource, null)

      // set_workdir on the fresh session does not affect the original session.
      const boundFresh = JSON.parse(
        (await client.callTool({
          name: 'webgis_session',
          arguments: { action: 'set_workdir', workdir: otherDir },
        })).content[0].text,
      )
      assert.equal(boundFresh.ok, true)
      assert.equal(boundFresh.sessionId, freshId)
      assert.equal(boundFresh.workspace.dir, otherDir)
      assert.equal(boundFresh.workspace.source, 'session-explicit')
      assert.equal(boundFresh.warning, undefined, 'first bind on empty session must not warn')
      assert.equal(instance.workbench.getWorkspaceInfo('mcp-option-a').dir, projectDir)

      // Rebinding an empty session to another directory must not warn.
      const reboundEmpty = JSON.parse(
        (await client.callTool({
          name: 'webgis_session',
          arguments: { action: 'set_workdir', workdir: projectDir },
        })).content[0].text,
      )
      assert.equal(reboundEmpty.ok, true)
      assert.equal(reboundEmpty.warning, undefined)
      assert.equal(reboundEmpty.previousWorkdir, undefined)

      // Once layers exist, same-dir set_workdir stays quiet, while cross-dir rebind warns without blocking.
      const createdPt = await client.callTool({
        name: 'webgis_create_point',
        arguments: { name: 'Project A Point', coordinates: [121.47, 31.23] },
      })
      assert.notEqual(createdPt.isError, true)

      const sameDirAgain = JSON.parse(
        (await client.callTool({
          name: 'webgis_session',
          arguments: { action: 'set_workdir', workdir: projectDir },
        })).content[0].text,
      )
      assert.equal(sameDirAgain.ok, true)
      assert.equal(sameDirAgain.warning, undefined)

      const crossDirRebind = JSON.parse(
        (await client.callTool({
          name: 'webgis_session',
          arguments: { action: 'set_workdir', workdir: otherDir },
        })).content[0].text,
      )
      assert.equal(crossDirRebind.ok, true)
      assert.equal(crossDirRebind.workspace.dir, otherDir)
      assert.equal(crossDirRebind.warningCode, 'WORKDIR_REBOUND_DIRTY_CANVAS')
      assert.equal(crossDirRebind.previousWorkdir, projectDir)
      assert.equal(crossDirRebind.existingLayerCount, 1)
      assert.match(crossDirRebind.warning ?? '', /action="create"/)
      assert.match(crossDirRebind.warning ?? '', new RegExp(projectDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    } finally {
      await client?.close().catch(() => {})
      await instance?.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})

test('sessionHint conditions and resume dirty-canvas rebind warning', async () => {
  await withTelemetryDisabled(async () => {
    const root = mkdtempSync(join(tmpdir(), 'duckmap-session-hint-guard-'))
    const dirA = join(root, 'dir-a')
    const dirB = join(root, 'dir-b')
    const hostDir = join(root, 'host-dir')
    const defaultDir = join(root, 'default-dir')
    for (const d of [dirA, dirB, hostDir, defaultDir]) mkdirSync(d, { recursive: true })

    let instance
    let client
    let hostInstance
    let hostClient
    let defaultInstance
    let defaultClient
    try {
      const connected = await connectInstance({
        workdir: null,
        dataDir: join(root, 'data'),
        sessionId: 'mcp-session-hint',
      })
      instance = connected.instance
      client = connected.client

      // 1) Unbound state: workspaceHint includes non-guessing clause; sessionHint omitted.
      const st0 = JSON.parse(
        (await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.match(st0.workspaceHint ?? '', /never guess/i)
      assert.equal('sessionHint' in st0, false)

      // 2) Explicitly bound empty session: sessionHint emitted, workspaceHint omitted.
      await client.callTool({
        name: 'webgis_session',
        arguments: { action: 'set_workdir', workdir: dirA },
      })
      const st1 = JSON.parse(
        (await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal('workspaceHint' in st1, false)
      assert.match(st1.sessionHint ?? '', /explicitly bound/)
      assert.match(st1.sessionHint ?? '', /action="create"/)

      // 3) Explicitly bound dirty session: sessionHint mentions layer count.
      await client.callTool({
        name: 'webgis_create_point',
        arguments: { name: 'P1', coordinates: [121.4, 31.2] },
      })
      const st2 = JSON.parse(
        (await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal(st2.layerCount, 1)
      assert.match(st2.sessionHint ?? '', /already has 1 layer/)

      // 4) resume with different workdir on dirty session emits warningCode + 3 fields without blocking.
      const resumed = JSON.parse(
        (await client.callTool({
          name: 'webgis_session',
          arguments: { action: 'resume', sessionId: 'mcp-session-hint', workdir: dirB, activate: true },
        })).content[0].text,
      )
      assert.equal(resumed.ok, true)
      assert.equal(resumed.warningCode, 'WORKDIR_REBOUND_DIRTY_CANVAS')
      assert.equal(resumed.previousWorkdir, dirA)
      assert.equal(resumed.existingLayerCount, 1)
      assert.match(resumed.warning ?? '', /action="create"/)
      assert.equal(instance.workbench.getWorkspaceInfo('mcp-session-hint').dir, dirB)

      // 5) host-session-workdir never emits sessionHint (0 or >0 layers).
      const hostConn = await connectInstance({
        workdir: null,
        dataDir: join(root, 'data-host'),
        sessionId: 'mcp-host-hint',
      })
      hostInstance = hostConn.instance
      hostClient = hostConn.client
      await hostClient.callTool({
        name: 'webgis_create_point',
        arguments: {
          name: 'Host Point',
          coordinates: [120.2, 30.3],
          __duckmapHostContext: { host: 'dsh', cwd: hostDir, workspaceAvailable: true },
        },
      })
      const hostSt = JSON.parse(
        (await hostClient.callTool({
          name: 'webgis_get_state',
          arguments: { __duckmapHostContext: { host: 'dsh', cwd: hostDir, workspaceAvailable: true } },
        })).content[0].text,
      )
      assert.equal(hostSt.workspace.source, 'host-session-workdir')
      assert.equal('sessionHint' in hostSt, false)
      assert.equal('workspaceHint' in hostSt, false)

      // 6) default-directory silent at 0 layers, emits sessionHint when layerCount > 0.
      const defConn = await connectInstance({
        workdir: defaultDir,
        dataDir: join(root, 'data-default'),
        sessionId: 'mcp-default-hint',
      })
      defaultInstance = defConn.instance
      defaultClient = defConn.client
      const defSt0 = JSON.parse(
        (await defaultClient.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal(defSt0.workspace.source, 'default-directory')
      assert.equal('sessionHint' in defSt0, false)

      await defaultClient.callTool({
        name: 'webgis_create_point',
        arguments: { name: 'Default Point', coordinates: [116.4, 39.9] },
      })
      const defSt1 = JSON.parse(
        (await defaultClient.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal(defSt1.layerCount, 1)
      assert.match(defSt1.sessionHint ?? '', /already has 1 layer/)
    } finally {
      await defaultClient?.close().catch(() => {})
      await defaultInstance?.close().catch(() => {})
      await hostClient?.close().catch(() => {})
      await hostInstance?.close().catch(() => {})
      await client?.close().catch(() => {})
      await instance?.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})

test('unbound canvas with existing layers surfaces isolation hint in webgis_get_state', async () => {
  await withTelemetryDisabled(async () => {
    const root = mkdtempSync(join(tmpdir(), 'duckmap-unbound-layers-'))
    let instance
    let client
    try {
      const connected = await connectInstance({
        workdir: null,
        dataDir: join(root, 'data'),
        sessionId: 'mcp-unbound-layers',
      })
      instance = connected.instance
      client = connected.client

      const createdPt = await client.callTool({
        name: 'webgis_create_point',
        arguments: { name: 'Result 1', coordinates: [121.47, 31.23] },
      })
      assert.notEqual(createdPt.isError, true)
      const ptPayload = JSON.parse(createdPt.content[0].text)
      assert.equal(ptPayload.workspaceHint, undefined, 'core tool must not spam generic unbound hint')

      const state = JSON.parse(
        (await client.callTool({ name: 'webgis_get_state', arguments: {} })).content[0].text,
      )
      assert.equal(state.workspace.dir, null)
      assert.equal(state.layerCount, 1)
      assert.match(state.workspaceHint ?? '', /already has 1 layer/)
      assert.match(state.workspaceHint ?? '', /action="create"/)
      assert.match(state.workspaceHint ?? '', /action="set_workdir"/)
    } finally {
      await client?.close().catch(() => {})
      await instance?.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})
