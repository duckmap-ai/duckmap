import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createDuckMapApp,
  createStandaloneRuntime,
  deleteSessionMeta,
  getSessionMetaPath,
  loadSessionMeta,
  pruneSessionSnapshots,
  saveSessionMeta,
  saveSessionSnapshot,
  startStandaloneDuckMapServer,
} from '../dist/index.js'

const SAMPLE_POINT_GEOJSON = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [121.4737, 31.2304] },
      properties: { name: 'Shanghai' },
    },
  ],
}

test('SessionMetaV1 round-trip, stem-collision guard, air-gapped guard, and prune cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-meta-unit-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'workspace')
  mkdirSync(workDir, { recursive: true })
  try {
    const saved = await saveSessionMeta(dataDir, {
      sessionId: 'dsh:conv-1',
      workdir: workDir,
      workdirSource: 'host-session-workdir',
      projectPath: join(workDir, 'maps', 'city.dmap'),
      mapName: 'city',
      projectFileMtimeMs: 123456,
      projectFileSize: 789,
    })
    assert.equal(saved, true)
    assert.ok(existsSync(getSessionMetaPath(dataDir, 'dsh:conv-1')))

    const loaded = await loadSessionMeta(dataDir, 'dsh:conv-1')
    assert.equal(loaded?.workdir, workDir)
    assert.equal(loaded?.workdirSource, 'host-session-workdir')
    assert.equal(loaded?.projectPath, join(workDir, 'maps', 'city.dmap'))
    assert.equal(loaded?.projectFileMtimeMs, 123456)
    assert.equal(loaded?.projectFileSize, 789)

    // Stem-collision guard: sanitizes identically ("dsh_conv-1"), but raw sessionId differs -> null
    const collided = await loadSessionMeta(dataDir, 'dsh_conv-1')
    assert.equal(collided, null)

    // Air-gapped guard: refuses to write
    const blocked = await saveSessionMeta(
      dataDir,
      { sessionId: 'air-session', workdir: workDir, workdirSource: 'session-explicit' },
      { airGapped: true },
    )
    assert.equal(blocked, false)
    assert.equal(existsSync(getSessionMetaPath(dataDir, 'air-session')), false)

    // Prune cleans orphan expired meta files
    await pruneSessionSnapshots(dataDir, { maxAgeMs: 1, nowMs: Date.now() + 60_000 })
    assert.equal(existsSync(getSessionMetaPath(dataDir, 'dsh:conv-1')), false)

    await deleteSessionMeta(dataDir, 'dsh:conv-1')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan A: session workdir & projectPath survive restart without no-workspace or -2.dmap duplication', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-plan-a-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'project-a')
  mkdirSync(workDir, { recursive: true })

  // Process 1: bind explicit workdir, create a layer, auto-save, then persist snapshot & exit
  const rt1 = createStandaloneRuntime({ dataDir, workdir: null })
  const app1 = createDuckMapApp({ runtime: rt1, strictSessionId: 'sess-a', autoSaveDebounceMs: 0 })
  try {
    rt1.workspace.setSessionWorkdirWithSource?.('sess-a', workDir, 'session-explicit')
    await app1.persistSessionMeta('sess-a')

    const res = await app1.executor.executeTool('sess-a', 'webgis_create_point', {
      coordinates: [121.47, 31.23],
      name: 'Bund',
    })
    assert.equal(res.result.ok, true)

    const flushed = await app1.flushWorkspaceAutoSave('sess-a')
    assert.equal(flushed.saved, true)
    assert.ok(flushed.projectPath && existsSync(flushed.projectPath))
    const originalProjectPath = flushed.projectPath

    // Verify meta was already persisted before dispose() (survives SIGKILL)
    const metaBeforeDispose = await loadSessionMeta(dataDir, 'sess-a')
    assert.equal(metaBeforeDispose?.workdir, workDir)
    assert.equal(metaBeforeDispose?.projectPath, originalProjectPath)

    // Graceful dispose writes snapshot + meta
    await app1.dispose()

    // Process 2 (fresh runtime with workdir: null): rehydrate should restore workdir, projectPath, autoSave=saved
    const rt2 = createStandaloneRuntime({ dataDir, workdir: null })
    const app2 = createDuckMapApp({ runtime: rt2, strictSessionId: 'sess-a', autoSaveDebounceMs: 0 })
    try {
      const resumed = await app2.rehydrateSession('sess-a')
      assert.equal(resumed.ok, true)
      assert.equal(resumed.restored, true)
      assert.equal(resumed.layerCount, 1)

      const resolvedWd = await rt2.workspace.resolveWorkdirDetailed?.('sess-a')
      assert.equal(resolvedWd?.dir, workDir)
      assert.equal(resolvedWd?.source, 'session-explicit')

      const st2 = app2.routeApi.stateFor('sess-a')
      assert.equal(st2.projectPath, originalProjectPath)
      assert.equal(st2.autoSave?.status, 'saved')

      // Flushing again must overwrite in place, NOT create a -2.dmap duplicate
      const flushedAgain = await app2.flushWorkspaceAutoSave('sess-a')
      assert.equal(flushedAgain.saved, true)
      assert.equal(flushedAgain.projectPath, originalProjectPath)
      const mapFiles = readdirSync(join(workDir, 'maps')).filter((f) => f.endsWith('.dmap'))
      assert.equal(mapFiles.length, 1)
    } finally {
      await app2.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan A: empty-canvas session restores workdir from meta even without a .dmap snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-plan-a-empty-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'empty-ws')
  mkdirSync(workDir, { recursive: true })
  try {
    await saveSessionMeta(dataDir, {
      sessionId: 'empty-sess',
      workdir: workDir,
      workdirSource: 'host-session-workdir',
    })
    const rt = createStandaloneRuntime({ dataDir, workdir: null })
    const app = createDuckMapApp({ runtime: rt, strictSessionId: 'empty-sess', autoSaveDebounceMs: 0 })
    try {
      const res = await app.rehydrateSession('empty-sess')
      assert.equal(res.ok, true)
      assert.equal(res.restored, false)
      const resolved = await rt.workspace.resolveWorkdirDetailed?.('empty-sess')
      assert.equal(resolved?.dir, workDir)
      assert.equal(resolved?.source, 'host-session-workdir')
    } finally {
      await app.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan E: auto-save detects external modification (online & offline) and refuses silent overwrite', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-plan-e-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'ws')
  mkdirSync(workDir, { recursive: true })
  const rt1 = createStandaloneRuntime({ dataDir, workdir: null })
  const app1 = createDuckMapApp({ runtime: rt1, strictSessionId: 'conflict-sess', autoSaveDebounceMs: 0 })
  try {
    rt1.workspace.setSessionWorkdirWithSource?.('conflict-sess', workDir, 'session-explicit')
    await app1.executor.executeTool('conflict-sess', 'webgis_create_point', {
      coordinates: [121.47, 31.23],
      name: 'Origin',
    })
    const first = await app1.flushWorkspaceAutoSave('conflict-sess')
    assert.equal(first.saved, true)
    const targetPath = first.projectPath
    assert.ok(targetPath)

    // Simulate external process editing the .dmap file
    const externalContent = `${readFileSync(targetPath, 'utf8')}\n`
    writeFileSync(targetPath, externalContent, 'utf8')

    // Online flush detects conflict, preserves projectPath, does not overwrite external content
    const second = await app1.flushWorkspaceAutoSave('conflict-sess')
    assert.equal(second.saved, false)
    assert.equal(second.reason, 'conflict')
    assert.equal(second.code, 'PROJECT_FILE_CONFLICT')
    assert.equal(readFileSync(targetPath, 'utf8'), externalContent)
    const st1 = app1.routeApi.stateFor('conflict-sess')
    assert.equal(st1.projectPath, targetPath)
    assert.equal(st1.autoSave?.status, 'error')
    assert.equal(st1.autoSave?.conflict, true)

    // Save snapshot manually with older baseline to simulate offline edit during restart
    const savedSnap = await saveSessionSnapshot(dataDir, 'conflict-sess', st1)
    assert.equal(savedSnap.saved, true)
    await app1.persistSessionMeta('conflict-sess')
    await app1.dispose()

    // Process 2 rehydrates and sees targetPath was changed offline -> marks conflict, does not clobber
    const rt2 = createStandaloneRuntime({ dataDir, workdir: null })
    const app2 = createDuckMapApp({ runtime: rt2, strictSessionId: 'conflict-sess', autoSaveDebounceMs: 0 })
    try {
      const resumed = await app2.rehydrateSession('conflict-sess')
      assert.equal(resumed.ok, true)
      assert.equal(resumed.restored, true)
      const st2 = app2.routeApi.stateFor('conflict-sess')
      assert.equal(st2.autoSave?.status, 'error')
      assert.equal(st2.autoSave?.conflict, true)
      assert.equal(readFileSync(targetPath, 'utf8'), externalContent)

      // Deleting target file allows clean recreation on next flush
      unlinkSync(targetPath)
      const recreated = await app2.flushWorkspaceAutoSave('conflict-sess')
      assert.equal(recreated.saved, true)
      assert.ok(existsSync(targetPath))
    } finally {
      await app2.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan B (core routes): inspect-file and load-local resolve relative paths via x-webgis-cwd header', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-plan-b-routes-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'ws')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(workDir, 'pts.geojsonl'), `${JSON.stringify(SAMPLE_POINT_GEOJSON.features[0])}\n`, 'utf8')
  writeFileSync(join(workDir, 'pts.geojson'), JSON.stringify(SAMPLE_POINT_GEOJSON), 'utf8')

  const runtime = createStandaloneRuntime({ dataDir, workdir: null })
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime,
    strictSessionId: 'route-cwd-sess',
    autoSaveDebounceMs: 0,
  })
  try {
    const inspectRes = await fetch(`${srv.url}/webgis/inspect-file?session=route-cwd-sess`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webgis-cwd': workDir,
      },
      body: JSON.stringify({ path: 'pts.geojsonl', workspaceOnly: true }),
    })
    const inspectJson = await inspectRes.json()
    assert.equal(inspectRes.status, 200)
    assert.equal(inspectJson.ok, true)

    const loadRes = await fetch(`${srv.url}/webgis/load-local?session=route-cwd-sess`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webgis-cwd': workDir,
      },
      body: JSON.stringify({ path: 'pts.geojson', workspaceOnly: true }),
    })
    const loadJson = await loadRes.json()
    assert.equal(loadRes.status, 200)
    assert.equal(loadJson.ok, true)
  } finally {
    await srv.close()
    rmSync(root, { recursive: true, force: true })
  }
})
