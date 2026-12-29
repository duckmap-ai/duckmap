/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Daemon 与进程内模式的 `GET /webgis/agents/status` 端到端集成测试：
 * - 模拟 Claude Code + Codex 并发连接与工具调用；
 * - 免 Bearer Token、免 ?session= 同源读取；
 * - 断连后 activeLeases 归零但历史调用统计保留；
 * - 向后兼容旧版 attach（无 clientVersion / transport）与 CLI 传输统计；
 * - `--no-daemon` 进程内模式同样注入轻量 `getAgentsStatus`。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { startLocalDaemon } from '../dist/daemon.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { createDuckMapDaemonMcpBridge, createDuckMapMcpServer } from '../dist/mcp-server.js'

process.env.DUCKMAP_TELEMETRY_DISABLED = '1'
process.env.DUCKMAP_EXTENSIONS = ''

async function waitFor(check, timeoutMs = 4000, label = 'condition') {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function connectBridgeClient(discovery, clientInfo) {
  const bridge = await createDuckMapDaemonMcpBridge({
    daemon: discovery,
    workdir: null,
    lang: 'zh',
    autoOpen: false,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await bridge.mcpServer.connect(serverTransport)
  const client = new Client(clientInfo, { capabilities: {} })
  await client.connect(clientTransport)
  return {
    bridge,
    client,
    async close() {
      await bridge.close('test-disconnect').catch(() => {})
      await client.close().catch(() => {})
      await clientTransport.close().catch(() => {})
    },
  }
}

test('Daemon aggregates concurrent Claude Code + Codex activity, serves /webgis/agents/status without Bearer token, and preserves history after disconnect', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-daemon-agents-'))
  const dataDir = join(root, 'data')
  const fakeHome = join(root, 'home')
  const fakeApps = join(root, 'Applications')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(join(fakeHome, '.cursor'), { recursive: true })
  mkdirSync(fakeApps, { recursive: true })
  // 静态预置 Cursor 已配置 duckmap，验证静态与实时合并
  writeFileSync(
    join(fakeHome, '.cursor', 'mcp.json'),
    JSON.stringify({ mcpServers: { duckmap: { command: 'duckmap', args: ['mcp'] } } }),
  )

  const daemon = await startLocalDaemon({
    dataDir,
    port: 0,
    idleTimeoutMs: 0,
    agentDetectorOptions: {
      platform: 'darwin',
      homeDir: fakeHome,
      applicationsDir: fakeApps,
      env: { PATH: '' },
    },
  })

  let claudeConn = null
  let codexConn = null
  try {
    // 1. 零会话、免 Bearer Token、免 ?session= 可直接查询
    const initialRes = await fetch(`${daemon.url}/webgis/agents/status`)
    assert.equal(initialRes.status, 200)
    const initialBody = await initialRes.json()
    assert.equal(initialBody.ok, true)
    assert.equal(initialBody.supported, true)
    assert.equal(initialBody.summary.onlineCount, 0)
    assert.equal(initialBody.summary.connectedCount, 1) // cursor configured
    assert.equal(initialBody.agents.find((a) => a.id === 'cursor')?.state, 'configured')

    // 2. 并发连接 Claude Code 与 Codex CLI
    ;[claudeConn, codexConn] = await Promise.all([
      connectBridgeClient(daemon.discovery, { name: 'claude-code', version: '1.0.32' }),
      connectBridgeClient(daemon.discovery, { name: 'codex-cli', version: '0.9.1' }),
    ])

    // 3. 并发执行核心工具与编排工具
    await Promise.all([
      (async () => {
        await claudeConn.client.callTool({ name: 'webgis_list_layers', arguments: {} })
        await claudeConn.client.callTool({
          name: 'webgis_create_point',
          arguments: { name: 'Pudong', coordinates: [121.5, 31.23] },
        })
      })(),
      (async () => {
        await codexConn.client.callTool({ name: 'webgis_list_layers', arguments: {} })
        await codexConn.client.callTool({ name: 'webgis_get_state', arguments: {} })
      })(),
    ])

    // 等待异步 fire-and-forget 的编排工具遥测上报落到 Daemon
    await waitFor(async () => {
      const r = await fetch(`${daemon.url}/webgis/agents/status`)
      const b = await r.json()
      const codex = b.agents.find((a) => a.id === 'codex')
      return Boolean(codex && codex.runtime.callCount >= 2)
    }, 3000, 'codex orchestration telemetry')

    // 4. 校验实时聚合结果（免 Bearer Token 同源读取）
    const liveRes = await fetch(`${daemon.url}/webgis/agents/status`)
    assert.equal(liveRes.status, 200)
    const liveBody = await liveRes.json()
    const byId = new Map(liveBody.agents.map((a) => [a.id, a]))

    const claude = byId.get('claude-code')
    assert.ok(claude)
    assert.equal(claude.state, 'online')
    assert.equal(claude.runtime.activeLeases, 1)
    assert.equal(claude.runtime.callCount, 2)
    assert.equal(claude.runtime.clientVersion, '1.0.32')
    assert.equal(claude.runtime.transport, 'mcp')
    assert.equal(claude.runtime.lastToolName, 'webgis_create_point')
    assert.equal(claude.runtime.sessionIds.length, 1)
    assert.ok(typeof claude.runtime.firstSeenAt === 'number' && claude.runtime.firstSeenAt > 0)
    assert.ok(typeof claude.runtime.lastSeenAt === 'number' && claude.runtime.lastSeenAt >= claude.runtime.firstSeenAt)

    const codex = byId.get('codex')
    assert.ok(codex)
    assert.equal(codex.state, 'online')
    assert.equal(codex.runtime.activeLeases, 1)
    assert.equal(codex.runtime.callCount, 2)
    assert.equal(codex.runtime.clientVersion, '0.9.1')
    assert.equal(codex.runtime.transport, 'mcp')
    assert.equal(codex.runtime.lastToolName, 'webgis_get_state')
    assert.equal(codex.runtime.sessionIds.length, 1)

    assert.equal(liveBody.summary.onlineCount, 2)
    assert.equal(liveBody.summary.connectedCount, 3) // claude-code + codex + cursor(configured)
    assert.equal(liveBody.summary.totalCalls, 4)

    // 5. Claude Code 断连：activeLeases 立即归零，但历史调用计数与 lastToolName 必须保留
    await claudeConn.close()
    claudeConn = null

    const afterDisconnectRes = await fetch(`${daemon.url}/webgis/agents/status`)
    assert.equal(afterDisconnectRes.status, 200)
    const afterDisconnectBody = await afterDisconnectRes.json()
    const claudeAfter = afterDisconnectBody.agents.find((a) => a.id === 'claude-code')
    const codexAfter = afterDisconnectBody.agents.find((a) => a.id === 'codex')

    assert.equal(claudeAfter.runtime.activeLeases, 0)
    assert.equal(claudeAfter.runtime.callCount, 2)
    assert.equal(claudeAfter.runtime.lastToolName, 'webgis_create_point')
    assert.equal(claudeAfter.runtime.clientVersion, '1.0.32')
    assert.equal(codexAfter.runtime.activeLeases, 1)

    // 6. 验证 CLI 传输通道 + 自定义未知 Agent + 旧版无 clientVersion/transport 的 attach 向后兼容
    const dClient = new DaemonClient(daemon.discovery)
    const cliAttach = await dClient.attach({
      host: 'cli',
      clientName: 'duckmap-cli',
      clientVersion: '0.4.1',
      transport: 'cli',
      bridgePid: process.pid,
    })
    assert.equal(cliAttach.status, 200)
    await dClient.call({
      sessionId: cliAttach.body.sessionId,
      leaseId: cliAttach.body.leaseId,
      toolName: 'webgis_list_layers',
      args: {},
      clientInfo: { name: 'duckmap-cli', version: '0.4.1' },
      hostContext: { host: 'cli' },
    })
    await dClient.release(cliAttach.body.sessionId, cliAttach.body.leaseId)

    // 旧版 attach（不传 clientVersion / transport）
    const legacyAttach = await dClient.attach({
      clientName: 'CustomGeoBot',
      bridgePid: process.pid,
    })
    assert.equal(legacyAttach.status, 200)
    assert.equal(legacyAttach.body.ok, true)

    // 新增 ~/.claude.json 并通过 ?refresh=1 强制刷新探测缓存
    writeFileSync(
      join(fakeHome, '.claude.json'),
      JSON.stringify({ mcpServers: { duckmap: { command: 'duckmap' } } }),
    )
    const refreshedRes = await fetch(`${daemon.url}/webgis/agents/status?refresh=1`)
    assert.equal(refreshedRes.status, 200)
    const refreshedBody = await refreshedRes.json()
    const cliEntry = refreshedBody.agents.find((a) => a.id === 'duckmap-cli')
    assert.equal(cliEntry.state, 'online')
    assert.equal(cliEntry.runtime.activeLeases, 0)
    assert.equal(cliEntry.runtime.callCount, 1)
    assert.equal(cliEntry.runtime.transport, 'cli')
    assert.equal(cliEntry.runtime.lastToolName, 'webgis_list_layers')

    const customEntry = refreshedBody.agents.find((a) => a.id === 'other:customgeobot')
    assert.ok(customEntry, 'Custom connected agent should be included dynamically')
    assert.equal(customEntry.state, 'online')
    assert.equal(customEntry.runtime.activeLeases, 1)
    assert.equal(customEntry.runtime.transport, 'mcp')

    assert.equal(refreshedBody.agents.find((a) => a.id === 'claude-code')?.configuredMcp, true)
    await dClient.release(legacyAttach.body.sessionId, legacyAttach.body.leaseId)
  } finally {
    if (claudeConn) await claudeConn.close()
    if (codexConn) await codexConn.close()
    await daemon.close('test-end')
    rmSync(root, { recursive: true, force: true })
  }
})

test('In-process (--no-daemon) local workbench injects lightweight getAgentsStatus and tracks MCP calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-nodaemon-agents-'))
  const dataDir = join(root, 'data')
  const fakeHome = join(root, 'home')
  const fakeApps = join(root, 'Applications')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(fakeApps, { recursive: true })

  const mcp = await createDuckMapMcpServer({
    port: 0,
    dataDir,
    workdir: null,
    autoOpen: false,
    agentDetectorOptions: {
      platform: 'darwin',
      homeDir: fakeHome,
      applicationsDir: fakeApps,
      env: { PATH: '' },
    },
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await mcp.mcpServer.connect(serverTransport)
  const client = new Client({ name: 'Cursor', version: '0.49.0' }, { capabilities: {} })
  await client.connect(clientTransport)

  try {
    await client.callTool({ name: 'webgis_list_layers', arguments: {} })

    const res = await fetch(`${mcp.workbench.server.url}/webgis/agents/status`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.supported, true)
    const cursor = body.agents.find((a) => a.id === 'cursor')
    assert.ok(cursor)
    assert.equal(cursor.state, 'online')
    assert.equal(cursor.runtime.activeLeases, 1)
    assert.equal(cursor.runtime.callCount, 1)
    assert.equal(cursor.runtime.clientVersion, '0.49.0')
    assert.equal(cursor.runtime.transport, 'mcp')
    assert.equal(cursor.runtime.lastToolName, 'webgis_list_layers')
  } finally {
    await client.close().catch(() => {})
    await clientTransport.close().catch(() => {})
    await mcp.close()
    rmSync(root, { recursive: true, force: true })
  }
})
