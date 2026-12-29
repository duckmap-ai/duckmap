/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * `GET /webgis/agents/status` 路由契约与安全边界测试。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createStandaloneRuntime,
  startStandaloneDuckMapServer,
} from '../dist/index.js'

test('GET /webgis/agents/status returns supported:false when no provider is injected (DSH / zero-leak default)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-agents-route-unsupported-'))
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    sessionWhitelist: true,
    runtime: createStandaloneRuntime({ hostKind: 'dsh', dataDir: dir, workdir: dir }),
  })

  try {
    // 即使启用了 sessionWhitelist 且当前零会话，也必须免 ?session= 返回 supported:false
    assert.equal(srv.app.sessionRegistry.size, 0)
    const res = await fetch(`${srv.url}/webgis/agents/status`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.supported, false)
    assert.deepEqual(body.agents, [])
    assert.equal(body.cli, null)
    assert.equal(typeof body.cachedAt, 'number')
    assert.deepEqual(body.summary, {
      connectedCount: 0,
      onlineCount: 0,
      installedOnlyCount: 0,
      notDetectedCount: 0,
      totalCalls: 0,
    })
    // 绝不懒建任何会话桶
    assert.equal(srv.app.sessionRegistry.size, 0)

    // 非 GET 方法被拒绝（严格只读）
    const postRes = await fetch(`${srv.url}/webgis/agents/status`, { method: 'POST' })
    assert.equal(postRes.status, 405)

    // 不可信跨源请求受本地信任围栏阻断
    const evilRes = await fetch(`${srv.url}/webgis/agents/status`, {
      headers: { Origin: 'https://evil.example' },
    })
    assert.equal(evilRes.status, 403)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GET /webgis/agents/status delegates to injected provider and forwards ?refresh=1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-agents-route-provider-'))
  const calls = []
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    sessionWhitelist: true,
    runtime: createStandaloneRuntime({ hostKind: 'mcp', dataDir: dir, workdir: dir }),
    getAgentsStatus: async ({ refresh }) => {
      calls.push(Boolean(refresh))
      return {
        ok: true,
        supported: true,
        cachedAt: 1700000000000 + calls.length,
        summary: {
          connectedCount: 1,
          onlineCount: 1,
          installedOnlyCount: 0,
          notDetectedCount: 0,
          totalCalls: 3,
        },
        cli: {
          platform: process.platform,
          cliOnPath: true,
          wrapperPath: null,
          wrapperExists: false,
          wrapperInPath: false,
          desktopRuntime: null,
        },
        agents: [
          {
            id: 'claude-code',
            displayName: 'Claude Code',
            category: 'cli-agent',
            state: 'online',
            installed: true,
            configuredMcp: true,
            supportsCliAdd: true,
            detectHint: 'PATH: claude',
            runtime: {
              activeLeases: 1,
              sessionIds: ['mcp-1'],
              callCount: 3,
              firstSeenAt: 1700000000000,
              lastSeenAt: 1700000001000,
              lastToolName: 'webgis_list_layers',
              transport: 'mcp',
              clientVersion: '1.0.32',
            },
          },
        ],
      }
    },
  })

  try {
    const res1 = await fetch(`${srv.url}/webgis/agents/status`)
    assert.equal(res1.status, 200)
    const body1 = await res1.json()
    assert.equal(body1.ok, true)
    assert.equal(body1.supported, true)
    assert.equal(body1.agents.length, 1)
    assert.equal(body1.agents[0].id, 'claude-code')
    assert.deepEqual(calls, [false])

    const res2 = await fetch(`${srv.url}/webgis/agents/status?refresh=1`)
    assert.equal(res2.status, 200)
    const body2 = await res2.json()
    assert.equal(body2.cachedAt, 1700000000002)
    assert.deepEqual(calls, [false, true])

    const res3 = await fetch(`${srv.url}/webgis/agents/status?refresh=true`)
    assert.equal(res3.status, 200)
    assert.deepEqual(calls, [false, true, true])
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
