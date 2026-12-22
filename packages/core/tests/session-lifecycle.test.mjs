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
import { existsSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createStandaloneRuntime,
  getSessionSnapshotPath,
  listSessionSnapshots,
  pruneSessionSnapshots,
  saveSessionSnapshot,
  startStandaloneDuckMapServer,
} from '../dist/index.js'

test('Hybrid multi-session registry: whitelist guard, bare URL attach, manual comparison canvas, switch, and maxSessions cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-sessions-'))
  const runtime = createStandaloneRuntime({ dataDir: dir, workdir: dir })
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime,
    strictSessionId: 'mcp-primary',
    maxSessions: 3,
    sessionDehydrateMs: 0,
  })

  try {
    // 1. Unknown sessionId returns 404 SESSION_MISMATCH with activeSessionId & instanceId for recovery bar
    const bad = await fetch(`${srv.url}/webgis/state?session=mcp-stale`)
    assert.equal(bad.status, 404)
    const badBody = await bad.json()
    assert.equal(badBody.code, 'SESSION_MISMATCH')
    assert.equal(badBody.activeSessionId, 'mcp-primary')
    assert.equal(badBody.instanceId, srv.app.instanceId)

    // 2. Bare URL (no ?session=) auto-attaches to current active session
    const bare = await fetch(`${srv.url}/webgis/state`)
    assert.equal(bare.status, 200)
    const bareBody = await bare.json()
    assert.equal(bareBody.sessionId, 'mcp-primary')
    assert.equal(bareBody.isActiveAgentSession, true)

    // 3. Create manual comparison canvas (activate=false does NOT hijack Agent focus)
    const createdResp = await fetch(`${srv.url}/webgis/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'create', activate: false, label: 'Compare Map' }),
    })
    assert.equal(createdResp.status, 200)
    const created = await createdResp.json()
    assert.equal(created.ok, true)
    assert.equal(created.activeSessionId, 'mcp-primary')
    assert.equal(created.session.role, 'manual')
    const manualId = created.session.id

    // Manual canvas is whitelisted and clearly marked non-active Agent session
    const manualState = await (await fetch(`${srv.url}/webgis/state?session=${encodeURIComponent(manualId)}`)).json()
    assert.equal(manualState.sessionId, manualId)
    assert.equal(manualState.isActiveAgentSession, false)

    // 4. Switch Agent focus to manual canvas
    const switched = await (
      await fetch(`${srv.url}/webgis/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'switch', sessionId: manualId }),
      })
    ).json()
    assert.equal(switched.activeSessionId, manualId)

    // 5. Enforce maxSessions cap (3 total -> 4th returns 429 MAX_SESSIONS_REACHED)
    const third = await fetch(`${srv.url}/webgis/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'create', activate: false }),
    })
    assert.equal(third.status, 200)
    const fourth = await fetch(`${srv.url}/webgis/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'create', activate: false }),
    })
    assert.equal(fourth.status, 429)
    assert.equal((await fourth.json()).code, 'MAX_SESSIONS_REACHED')
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Idle dehydration keeps HTTP port alive and transparently rehydrates from .dmap snapshot on next request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-dehydrate-'))
  const runtime = createStandaloneRuntime({ dataDir: dir, workdir: dir })
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime,
    strictSessionId: 'mcp-sleep',
    sessionDehydrateMs: 0,
  })

  try {
    const createPoint = srv.app.tools.get('webgis_create_point')
    const pt = await createPoint.execute(
      { name: 'Pudong Hub', coordinates: [121.5, 31.23] },
      { agent: { id: 'mcp-sleep' } },
    )
    assert.equal(pt.ok, true)

    // Dehydrate frees in-memory state while keeping session registered & HTTP server alive
    const snap = await srv.app.dehydrateSession('mcp-sleep')
    assert.equal(snap.saved, true)
    assert.ok(snap.path && existsSync(snap.path))
    const hDehydrated = srv.app.getHealth()
    assert.equal(hDehydrated.activeSessions, 0)
    assert.equal(hDehydrated.dehydratedSessions, 1)

    // Next HTTP poll transparently lazy-rehydrates the exact layer back into memory
    const resp = await fetch(`${srv.url}/webgis/state?session=mcp-sleep`)
    assert.equal(resp.status, 200)
    const st = await resp.json()
    assert.equal(st.layers.length, 1)
    assert.match(st.layers[0].name, /Pudong Hub/)
    const hAwake = srv.app.getHealth()
    assert.equal(hAwake.activeSessions, 1)
    assert.equal(hAwake.dehydratedSessions, 0)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Cold-start resume restores snapshot after process exit; Air-Gapped blocks snapshots; rolling retention prunes old/excess files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-cold-resume-'))
  try {
    // Process 1 creates a layer and shuts down gracefully -> auto-saves ~/.duckmap/sessions/mcp-cold1.dmap
    const srv1 = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
      strictSessionId: 'mcp-cold1',
      sessionDehydrateMs: 0,
    })
    await srv1.app.tools.get('webgis_create_point').execute(
      { name: 'Lujiazui Pin', coordinates: [121.501, 31.239] },
      { agent: { id: 'mcp-cold1' } },
    )
    await srv1.close()

    const snapPath = getSessionSnapshotPath(dir, 'mcp-cold1')
    assert.equal(existsSync(snapPath), true, 'Graceful shutdown must persist .dmap session snapshot')

    // Process 2 starts fresh and resumes mcp-cold1 from disk snapshot
    const srv2 = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
      strictSessionId: 'mcp-fresh',
      sessionDehydrateMs: 0,
    })
    try {
      const resumed = await srv2.app.resumeSession('mcp-cold1', { activate: true })
      assert.equal(resumed.ok, true)
      assert.equal(resumed.restored, true)
      assert.equal(resumed.layerCount, 1)
      assert.equal(srv2.app.sessionRegistry.activeSessionId, 'mcp-cold1')

      // Air-Gapped blocks snapshot persistence strictly
      const st = srv2.app.routeApi.stateFor('mcp-cold1')
      const airGapSave = await saveSessionSnapshot(dir, 'mcp-secret', st, { airGapped: true })
      assert.equal(airGapSave.saved, false)
      assert.equal(airGapSave.reason, 'air-gapped')
      assert.equal(existsSync(getSessionSnapshotPath(dir, 'mcp-secret')), false)

      // 5MB cap truncation guard (tested with tiny maxBytes=600)
      const tinyCap = await saveSessionSnapshot(dir, 'mcp-capped', st, { maxBytes: 600 })
      assert.equal(tinyCap.saved, true)
      assert.equal(tinyCap.truncated, true)

      // Rolling retention prunes snapshots older than maxAgeMs or beyond maxCount
      await saveSessionSnapshot(dir, 'mcp-keep-newest', st, {})
      const oldPath = getSessionSnapshotPath(dir, 'mcp-cold1')
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
      utimesSync(oldPath, tenDaysAgo, tenDaysAgo)
      const removed = await pruneSessionSnapshots(dir, { maxAgeMs: 7 * 24 * 60 * 60 * 1000, maxCount: 1 })
      assert.ok(removed.includes('mcp-cold1'))
      const remaining = await listSessionSnapshots(dir)
      assert.equal(remaining.length, 1)
    } finally {
      await srv2.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
