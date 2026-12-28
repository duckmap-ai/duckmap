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
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createStandaloneRuntime,
  loadSessionMeta,
  startStandaloneDuckMapServer,
} from '../dist/index.js'

async function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('SESSION_MISMATCH reports requestedSessionId and resumableSnapshot; resume(activate:false) restores snapshot without hijacking active session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-recover-'))
  const dataDir = join(root, 'data')
  const oldWorkDir = join(root, 'old-workspace')
  mkdirSync(oldWorkDir, { recursive: true })
  try {
    // Process 1: create a layer in the old session, bind a workspace, then shut down to persist snapshot + meta.
    const rt1 = createStandaloneRuntime({ dataDir, workdir: null })
    const srv1 = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: rt1,
      strictSessionId: 'old-snap-sess',
      autoSaveDebounceMs: 0,
      sessionDehydrateMs: 0,
    })
    const created = await srv1.app.tools.get('webgis_create_point').execute(
      { name: 'Old Snapshot Point', coordinates: [121.4737, 31.2304] },
      { agent: { id: 'old-snap-sess' } },
    )
    assert.equal(created.ok, true)
    const bindResp = await postJson(`${srv1.url}/webgis/workspace-maps?session=old-snap-sess`, {
      action: 'bind_workdir',
      dir: oldWorkDir,
    })
    assert.equal(bindResp.status, 200)
    await srv1.close()

    // Process 2: a different active session is running.
    const rt2 = createStandaloneRuntime({ dataDir, workdir: null })
    const srv2 = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: rt2,
      strictSessionId: 'active-sess',
      autoSaveDebounceMs: 0,
      sessionDehydrateMs: 0,
    })
    try {
      // 1) Mismatch with snapshot on disk -> resumableSnapshot true + requestedSessionId
      const stale = await fetch(`${srv2.url}/webgis/state?session=old-snap-sess`)
      assert.equal(stale.status, 404)
      const staleBody = await stale.json()
      assert.equal(staleBody.ok, false)
      assert.equal(staleBody.code, 'SESSION_MISMATCH')
      assert.equal(staleBody.activeSessionId, 'active-sess')
      assert.equal(staleBody.instanceId, srv2.app.instanceId)
      assert.equal(staleBody.requestedSessionId, 'old-snap-sess')
      assert.equal(staleBody.resumableSnapshot, true)

      // 2) Mismatch with no snapshot on disk -> resumableSnapshot false
      const missing = await fetch(`${srv2.url}/webgis/state?session=no-such-sess`)
      assert.equal(missing.status, 404)
      const missingBody = await missing.json()
      assert.equal(missingBody.code, 'SESSION_MISMATCH')
      assert.equal(missingBody.requestedSessionId, 'no-such-sess')
      assert.equal(missingBody.resumableSnapshot, false)

      const anon = await fetch(`${srv2.url}/webgis/state?session=anon`)
      assert.equal(anon.status, 404)
      const anonBody = await anon.json()
      assert.equal(anonBody.code, 'SESSION_MISMATCH')
      assert.equal(anonBody.requestedSessionId, 'anon')
      assert.equal(anonBody.resumableSnapshot, false)

      // 3) Resume with activate:false restores snapshot + meta, without hijacking active session
      const resumeRes = await postJson(`${srv2.url}/webgis/sessions`, {
        action: 'resume',
        sessionId: 'old-snap-sess',
        activate: false,
      })
      assert.equal(resumeRes.status, 200)
      const resumeBody = await resumeRes.json()
      assert.equal(resumeBody.ok, true)
      assert.equal(resumeBody.resumed?.ok, true)
      assert.equal(resumeBody.resumed?.restored, true)
      assert.equal(resumeBody.resumed?.layerCount, 1)
      assert.equal(resumeBody.activeSessionId, 'active-sess')
      assert.equal(srv2.app.sessionRegistry.activeSessionId, 'active-sess')
      assert.equal(resumeBody.session?.role, 'manual')

      const resolvedWd = await rt2.workspace.resolveWorkdirDetailed?.('old-snap-sess')
      assert.equal(resolvedWd?.dir, oldWorkDir)
      assert.equal(resolvedWd?.source, 'session-explicit')

      const stateRes = await fetch(`${srv2.url}/webgis/state?session=old-snap-sess`)
      assert.equal(stateRes.status, 200)
      const stateBody = await stateRes.json()
      assert.equal(stateBody.layers.length, 1)
      assert.match(stateBody.layers[0].name, /Old Snapshot Point/)
    } finally {
      await srv2.close()
    }

    // 4) With no other active session (whitelist mode), activate:false auto-becomes active per create() semantics
    const rt3 = createStandaloneRuntime({ dataDir, workdir: null })
    const srv3 = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: rt3,
      sessionWhitelist: true,
      autoSaveDebounceMs: 0,
      sessionDehydrateMs: 0,
    })
    try {
      const resumeRes = await postJson(`${srv3.url}/webgis/sessions`, {
        action: 'resume',
        sessionId: 'old-snap-sess',
        activate: false,
      })
      assert.equal(resumeRes.status, 200)
      const resumeBody = await resumeRes.json()
      assert.equal(resumeBody.resumed?.ok, true)
      assert.equal(resumeBody.activeSessionId, 'old-snap-sess')
      assert.equal(srv3.app.sessionRegistry.activeSessionId, 'old-snap-sess')
    } finally {
      await srv3.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-maps bind_workdir: validates paths, persists .meta.json, flushes layers, and rejects unsafe targets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-bind-workdir-'))
  const dataDir = join(root, 'data')
  const safeDir = join(root, 'project-safe')
  const symlinkEscape = join(root, 'link-to-home')
  mkdirSync(safeDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(root, 'a-file.txt'), 'not a directory', 'utf8')
  symlinkSync(homedir(), symlinkEscape)
  const runtime = createStandaloneRuntime({ dataDir, workdir: null })
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime,
    strictSessionId: 'bind-sess',
    autoSaveDebounceMs: 0,
    sessionDehydrateMs: 0,
  })
  try {
    // GET exposes canBindWorkdir
    const getRes = await fetch(`${srv.url}/webgis/workspace-maps?session=bind-sess`)
    assert.equal(getRes.status, 200)
    const getBody = await getRes.json()
    assert.equal(getBody.ok, true)
    assert.equal(getBody.canBindWorkdir, true)
    assert.equal(getBody.workDir, null)
    assert.equal(getBody.workspaceAvailable, false)

    // Reject invalid directories before binding succeeds
    const badCases = [
      { dir: '' },
      { dir: 'relative/dir' },
      { dir: join(root, 'does-not-exist') },
      { dir: join(root, 'a-file.txt') },
      { dir: '/' },
      { dir: tmpdir() },
      { dir: homedir() },
      { dir: join(homedir(), '.duckmap') },
      { dir: symlinkEscape },
    ]
    for (const payload of badCases) {
      const res = await postJson(`${srv.url}/webgis/workspace-maps?session=bind-sess`, {
        action: 'bind_workdir',
        ...payload,
      })
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`)
      const body = await res.json()
      assert.equal(body.code, 'INVALID_WORKDIR', `expected INVALID_WORKDIR for ${JSON.stringify(payload)}`)
    }
    assert.equal((await runtime.workspace.resolveWorkdirDetailed('bind-sess')), null)
    assert.equal(await loadSessionMeta(dataDir, 'bind-sess'), null)

    // Add a layer and simulate no-workspace autosave state + stale external project binding
    await srv.app.tools.get('webgis_create_point').execute(
      { name: 'Bind Point', coordinates: [121.47, 31.23] },
      { agent: { id: 'bind-sess' } },
    )
    const preFlush = await srv.app.flushWorkspaceAutoSave('bind-sess')
    assert.equal(preFlush.saved, false)
    assert.equal(preFlush.reason, 'no-workspace')
    const st = srv.app.routeApi.stateFor('bind-sess')
    assert.equal(st.autoSave?.status, 'no-workspace')
    st.mapName = 'MyMap'
    st.projectPath = join(root, 'elsewhere', 'maps', 'stale.dmap')
    st.projectFileMtimeMs = 1
    st.projectFileSize = 1

    // Bind a valid absolute directory
    const bindRes = await postJson(`${srv.url}/webgis/workspace-maps?session=bind-sess`, {
      action: 'bind_workdir',
      dir: safeDir,
    })
    assert.equal(bindRes.status, 200)
    const bindBody = await bindRes.json()
    assert.equal(bindBody.ok, true)
    assert.equal(bindBody.action, 'bind_workdir')
    assert.equal(bindBody.workDir, safeDir)
    assert.equal(bindBody.mapsDir, join(safeDir, 'maps'))
    assert.equal(bindBody.workspaceAvailable, true)
    assert.equal(bindBody.canBindWorkdir, true)
    assert.equal(bindBody.mapName, 'MyMap')
    assert.ok(bindBody.projectPath && bindBody.projectPath.startsWith(join(safeDir, 'maps')))
    assert.notEqual(bindBody.projectPath, join(root, 'elsewhere', 'maps', 'stale.dmap'))
    assert.ok(existsSync(bindBody.projectPath), 'layer should be flushed to <dir>/maps/ on bind')
    assert.equal(bindBody.autoSave?.status, 'saved')
    assert.equal(bindBody.maps.length, 1)
    assert.equal(bindBody.maps[0].active, true)

    // Runtime binding + sidecar .meta.json persisted
    const resolved = await runtime.workspace.resolveWorkdirDetailed('bind-sess')
    assert.equal(resolved?.dir, safeDir)
    assert.equal(resolved?.source, 'session-explicit')
    const meta = await loadSessionMeta(dataDir, 'bind-sess')
    assert.equal(meta?.workdir, safeDir)
    assert.equal(meta?.workdirSource, 'session-explicit')
    assert.equal(meta?.mapName, 'MyMap')
    assert.equal(meta?.projectPath, bindBody.projectPath)

    // Empty canvas binding succeeds without creating files, and updates workspace meta
    await postJson(`${srv.url}/webgis/workspace-maps?session=bind-sess`, { action: 'new' })
    const emptyDir = join(root, 'project-empty')
    mkdirSync(emptyDir, { recursive: true })
    const emptyBind = await postJson(`${srv.url}/webgis/workspace-maps?session=bind-sess`, {
      action: 'bind_workdir',
      dir: emptyDir,
    })
    assert.equal(emptyBind.status, 200)
    const emptyBody = await emptyBind.json()
    assert.equal(emptyBody.ok, true)
    assert.equal(emptyBody.workDir, emptyDir)
    assert.equal(emptyBody.autoSave, null)
    assert.equal(existsSync(join(emptyDir, 'maps')), false)
    // projectPath from previous workspace was unbound because it is not inside the new workspace
    assert.equal(emptyBody.projectPath, null)
    assert.equal(emptyBody.maps.length, 0)
  } finally {
    await srv.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace-maps bind_workdir is hidden/unsupported when runtime workspace has no setter', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-bind-unsupported-'))
  const dataDir = join(root, 'data')
  const safeDir = join(root, 'some-dir')
  mkdirSync(safeDir, { recursive: true })
  const runtime = createStandaloneRuntime({ dataDir, workdir: null })
  runtime.workspace.setSessionWorkdir = undefined
  runtime.workspace.setSessionWorkdirWithSource = undefined
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime,
    strictSessionId: 'no-setter-sess',
    autoSaveDebounceMs: 0,
    sessionDehydrateMs: 0,
  })
  try {
    const getRes = await fetch(`${srv.url}/webgis/workspace-maps?session=no-setter-sess`)
    assert.equal(getRes.status, 200)
    const getBody = await getRes.json()
    assert.equal(getBody.canBindWorkdir, false)

    const bindRes = await postJson(`${srv.url}/webgis/workspace-maps?session=no-setter-sess`, {
      action: 'bind_workdir',
      dir: safeDir,
    })
    assert.equal(bindRes.status, 400)
    const bindBody = await bindRes.json()
    assert.equal(bindBody.code, 'WORKDIR_BIND_UNSUPPORTED')
  } finally {
    await srv.close()
    rmSync(root, { recursive: true, force: true })
  }
})
