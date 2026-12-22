/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { unzipSync } from 'fflate'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  SessionMessageStore,
  classifyHttpFailure,
  classifyToolOutcome,
  sanitizeMessageText,
  messagesSidecarPath,
  parsePersistedMessages,
  createStandaloneRuntime,
  startStandaloneDuckMapServer,
  SESSION_MESSAGE_CAP,
  SESSION_MESSAGE_SIDECAR_SCHEMA,
  DUCKMAP_CORE_VERSION,
} from '../dist/index.js'
import { emptyWebgisState } from '../dist/session-state.js'

describe('messages sanitize & store', () => {
  it('redacts credentials and truncates fields', () => {
    const res = sanitizeMessageText(
      'GET https://user:pass@example.com/wms?key=abc123&x=1 Authorization: Bearer abcdefghijklmnop api_key=sk-1234567890abcdef',
      400,
    )
    assert.match(res.text, /https:\/\/<redacted>@example\.com/)
    assert.match(res.text, /key=<redacted>/)
    assert.match(res.text, /Bearer <redacted>/)
    assert.match(res.text, /sk-|<redacted>/)
    assert.ok(res.redactions >= 4, `expected >=4 redactions, got ${res.redactions}: ${res.text}`)
    assert.doesNotMatch(res.text, /pass@|abc123|abcdefghijklmnop|sk-1234567890abcdef/)

    const long = sanitizeMessageText('a'.repeat(300), 50)
    assert.equal(long.text.length, 50)
    assert.ok(long.text.endsWith('…'))
  })

  it('merges duplicates within 2s, enforces ring cap, and keeps commands', () => {
    let now = 1_000_000
    const store = new SessionMessageStore({ now: () => now })
    const first = store.record('s1', {
      category: 'error', title: 'SQL 执行失败', detail: 'Binder Error', source: 'webgis_sql_layer', sourceKind: 'tool', code: 'SQL_ERROR',
    })
    now += 1000
    const merged = store.record('s1', {
      category: 'error', title: 'SQL 执行失败', detail: 'Binder Error: longer detail', source: 'webgis_sql_layer', sourceKind: 'tool', code: 'SQL_ERROR',
    })
    assert.equal(merged.seq, first.seq)
    assert.equal(merged.count, 2)
    assert.equal(merged.detail, 'Binder Error: longer detail')
    assert.equal(store.view('s1').total, 1)
    assert.equal(store.view('s1').counts.error, 1)

    // Separate after dedupe window
    now += 3000
    const second = store.record('s1', {
      category: 'error', title: 'SQL 执行失败', detail: 'again', source: 'webgis_sql_layer', sourceKind: 'tool', code: 'SQL_ERROR',
    })
    assert.equal(second.seq, first.seq + 1)
    assert.equal(store.view('s1').total, 2)

    // Ring cap drops oldest
    const small = new SessionMessageStore({ cap: 3, now: () => now })
    for (let i = 0; i < 5; i++) {
      now += 5000
      small.record('s2', { category: 'info', title: `msg ${i}`, source: 'test', sourceKind: 'tool' })
    }
    const view = small.view('s2')
    assert.equal(view.total, 3)
    assert.equal(view.dropped, 2)
    assert.deepEqual(view.entries.map((e) => e.title), ['msg 4', 'msg 3', 'msg 2'])

    // Commands are recorded even without an entry; clear wipes both
    small.recordCommand('s2', { ts: now, tool: 'webgis_get_state', ok: true, durationMs: 5 })
    assert.equal(small.commands('s2').length, 1)
    small.clear('s2')
    assert.equal(small.view('s2').total, 0)
    assert.equal(small.commands('s2').length, 0)

    // Session isolation
    assert.equal(store.view('other').total, 0)
    assert.equal(store.view('s1').total, 2)
    assert.ok(SESSION_MESSAGE_CAP >= 500)
  })

  it('classifies tool outcomes into error/network/warning/info and records commands', () => {
    const err = classifyToolOutcome('webgis_sql_layer', { ok: false, message: 'SQL 执行失败：Binder Error', code: 'SQL_ERROR' }, undefined, 18)
    assert.equal(err.entry.category, 'error')
    assert.equal(err.entry.code, 'SQL_ERROR')
    assert.equal(err.command.ok, false)

    const net = classifyToolOutcome('webgis_geocode', undefined, new Error('fetch failed: ETIMEDOUT'), 3210)
    assert.equal(net.entry.category, 'network')
    assert.equal(net.command.category, 'network')

    const loss = classifyToolOutcome('webgis_export_project', { ok: false, message: '部分写入失败：2 个图层未写入', code: 'PARTIAL_WRITE' }, undefined, 400)
    assert.equal(loss.entry.category, 'data_loss')

    const warn = classifyToolOutcome('webgis_sql_layer', { ok: true, message: '已创建 SQL 图层', truncated: true, truncatedReason: '结果达到 50,000 行上限', truncatedCount: 50000 }, undefined, 186)
    assert.equal(warn.entry.category, 'warning')
    assert.match(warn.entry.title, /50,000/)

    const noisy = classifyToolOutcome('webgis_list_layers', { ok: true, layers: [{ id: 'a' }] }, undefined, 3)
    assert.equal(noisy.entry, null)
    assert.equal(noisy.command.ok, true)

    const info = classifyToolOutcome('webgis_load_dataset', { ok: true, message: '已加载图层「监测站点.csv」（36 个要素）', layerCount: 1 }, undefined, 124)
    assert.equal(info.entry.category, 'info')
    assert.equal(info.entry.title, '已加载图层「监测站点.csv」（36 个要素）')

    // Oversized-file guidance is informational, not an error
    const tooLarge = classifyToolOutcome(
      'webgis_import_project',
      { ok: false, message: '文件 50MB 超过浏览器上传上限 32MB。请使用 File 菜单的「Load map from local」', code: 'FILE_TOO_LARGE' },
      undefined,
      12,
    )
    assert.equal(tooLarge.entry.category, 'info')
    assert.equal(tooLarge.entry.code, 'FILE_TOO_LARGE')
    const tooLargeHttp = classifyHttpFailure({
      method: 'POST',
      pathname: '/webgis/import',
      status: 400,
      bodyText: JSON.stringify({ ok: false, code: 'FILE_TOO_LARGE', message: '文件 50MB 超过上限，请使用 Load map from local' }),
      durationMs: 8,
    })
    assert.equal(tooLargeHttp.category, 'info')
    assert.match(tooLargeHttp.title, /Load map from local/)
  })

  it('acknowledges messages and excludes them from pending problems while keeping total count', () => {
    let now = 2_000_000
    const store = new SessionMessageStore({ now: () => now })
    const error = store.record('ack-s', { category: 'error', title: '渲染失败', source: 'ui', sourceKind: 'client' })
    now += 5000
    const warning = store.record('ack-s', { category: 'warning', title: '抽样提示', source: 'ui', sourceKind: 'client' })
    now += 5000
    const info = store.record('ack-s', { category: 'info', title: '图层已加载', source: 'ui', sourceKind: 'client' })

    let summary = store.summary('ack-s')
    assert.equal(summary.total, 3)
    assert.equal(summary.pendingProblems, 2)
    assert.equal(summary.pendingProblemCategory, 'error')

    let view = store.acknowledge('ack-s', [error.seq])
    assert.equal(view.entries.find((e) => e.seq === error.seq).acknowledged, true)
    summary = store.summary('ack-s')
    assert.equal(summary.total, 3)
    assert.equal(summary.pendingProblems, 1)
    assert.equal(summary.pendingProblemCategory, 'warning')

    // 确认 info 不改变待处理问题数；确认 warning 后归零。 / Confirming info does not change pending count; confirming warning clears it.
    view = store.acknowledge('ack-s', [info.seq, warning.seq])
    assert.equal(view.entries.filter((e) => e.acknowledged).length, 3)
    summary = store.summary('ack-s')
    assert.equal(summary.total, 3)
    assert.equal(summary.pendingProblems, 0)
    assert.equal(summary.pendingProblemCategory, undefined)
    assert.equal(store.view('ack-s').entries.find((e) => e.seq === info.seq).acknowledged, true)

    // 确认状态经快照 / sidecar 解析 / restore 保留。 / Acknowledgement survives snapshot, sidecar parsing, and restore.
    const snapshot = store.snapshot('ack-s')
    assert.ok(snapshot.entries.every((e) => e.acknowledged === true))
    const parsed = parsePersistedMessages(JSON.stringify({
      schema: SESSION_MESSAGE_SIDECAR_SCHEMA,
      savedAt: new Date().toISOString(),
      entries: snapshot.entries,
    }))
    assert.ok(parsed && parsed.entries.every((e) => e.acknowledged === true))
    const restored = new SessionMessageStore({ now: () => now })
    restored.restore('restored', { entries: parsed.entries })
    assert.equal(restored.summary('restored').total, 3)
    assert.equal(restored.summary('restored').pendingProblems, 0)
    assert.ok(restored.view('restored').entries.every((e) => e.acknowledged === true))
  })
})

describe('messages HTTP routes, persistence sidecar and capture', () => {
  it('records tool/route events, persists sidecar on project-save, restores on load-local, and captures failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-msg-e2e-'))
    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
    })
    try {
      const session = 'msg-s1'
      const exec = { agent: { id: session } }

      // Tool invocation should be captured
      const pt = await srv.app.tools.invoke('webgis_create_point', { name: 'Msg Point', coordinates: [121.5, 31.23] }, exec)
      assert.equal(pt.ok, true)

      let res = await fetch(`${srv.url}/webgis/messages?session=${session}`)
      assert.equal(res.status, 200)
      let body = await res.json()
      assert.equal(body.ok, true)
      assert.equal(body.meta.version, DUCKMAP_CORE_VERSION)
      assert.equal(body.meta.hostKind, 'standalone')
      assert.equal(body.meta.layerCount, 1)
      assert.ok(body.entries.some((e) => e.source === 'webgis_create_point' && e.category === 'info'))
      assert.ok(Array.isArray(body.meta.commands))
      assert.ok(body.meta.commands.some((c) => c.tool === 'webgis_create_point' && c.ok === true))

      // Project save persists messages alongside the .dmap
      res = await fetch(`${srv.url}/webgis/project-save?session=${session}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '城市分析', format: 'dmap' }),
      })
      assert.equal(res.status, 200)
      const saved = await res.json()
      assert.equal(saved.ok, true)
      assert.equal(saved.messagesSaved, true)
      const projectPath = join(dir, 'maps', '城市分析.dmap')
      const sidecarPath = join(dir, 'maps', '.logs', '城市分析.messages.json')
      assert.equal(saved.projectPath, projectPath)
      assert.equal(saved.messagesPath, sidecarPath)
      assert.equal(messagesSidecarPath(projectPath), sidecarPath)
      assert.equal(existsSync(projectPath), true)
      assert.equal(existsSync(sidecarPath), true)
      assert.equal(saved.autoSave?.status, 'saved')
      assert.equal(saved.autoSave?.relativePath, 'maps/城市分析.dmap')

      const rawSidecar = await readFile(sidecarPath, 'utf8')
      const persisted = JSON.parse(rawSidecar)
      assert.equal(persisted.schema, SESSION_MESSAGE_SIDECAR_SCHEMA)
      assert.ok(persisted.entries.some((e) => e.source === '/webgis/project-save' && e.code === 'PROJECT_SAVED'))
      assert.ok(persisted.commands.some((c) => c.tool === 'webgis_create_point'))
      const parsed = parsePersistedMessages(rawSidecar)
      assert.ok(parsed && parsed.entries.length >= 2)

      res = await fetch(`${srv.url}/webgis/messages?session=${session}`)
      body = await res.json()
      assert.equal(body.persisted.path, sidecarPath)
      assert.ok(body.entries.some((e) => e.title.includes('地图已保存')))
      assert.equal(body.meta.sidecarPath, sidecarPath)

      // Clear in memory only; sidecar remains until next save
      res = await fetch(`${srv.url}/webgis/messages/clear?session=${session}`, { method: 'POST' })
      const cleared = await res.json()
      assert.equal(cleared.ok, true)
      assert.equal(cleared.entries.length, 0)
      res = await fetch(`${srv.url}/webgis/messages?session=${session}&summary=1`)
      const summary = await res.json()
      assert.equal(summary.summary.total, 0)
      assert.equal(existsSync(sidecarPath), true)

      // Opening the saved .dmap restores its sidecar into the session
      res = await fetch(`${srv.url}/webgis/load-local?session=restore-s`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: projectPath }),
      })
      assert.equal(res.status, 200)
      const opened = await res.json()
      assert.equal(opened.ok, true)
      assert.equal(opened.restoredMessages.status, 'ok')
      assert.ok(opened.restoredMessages.entries >= 2)
      assert.equal(opened.autoSave?.status, 'saved')
      assert.equal(opened.autoSave?.relativePath, 'maps/城市分析.dmap')

      res = await fetch(`${srv.url}/webgis/messages?session=restore-s`)
      body = await res.json()
      assert.ok(body.entries.some((e) => e.code === 'PROJECT_SAVED'))
      assert.ok(body.entries.some((e) => e.code === 'PROJECT_OPENED' && e.source === '/webgis/load-local'))
      assert.equal(body.persisted.path, sidecarPath)

      // Failed HTTP route is captured with parsed JSON error message
      res = await fetch(`${srv.url}/webgis/load-local?session=${session}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: join(dir, 'no-such-file.geojson') }),
      })
      assert.ok(res.status >= 400)
      await new Promise((r) => setTimeout(r, 30))
      res = await fetch(`${srv.url}/webgis/messages?session=${session}`)
      body = await res.json()
      const failure = body.entries.find((e) => e.source === '/webgis/load-local' && e.sourceKind === 'route')
      assert.ok(failure, `expected route failure entry, got ${JSON.stringify(body.entries)}`)
      assert.equal(failure.category, 'error')
      assert.equal(failure.request, 'POST /webgis/load-local')
      assert.ok(failure.title.length > 0)
      assert.ok(failure.code === 'HTTP_500' || failure.code === 'HTTP_400' || typeof failure.code === 'string')

      // Client report endpoint records client errors, sanitizes secrets, and rate limits
      res = await fetch(`${srv.url}/webgis/messages/client?session=client-s`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ category: 'error', title: '前端渲染失败', detail: 'token=supersecret123', source: 'MapView' }),
      })
      const reported = await res.json()
      assert.equal(reported.ok, true)
      // 确认客户端错误后从待处理问题中移除 / Acknowledge client error to clear it from pending problems
      res = await fetch(`${srv.url}/webgis/messages?session=client-s&summary=1`)
      const pendingBefore = (await res.json()).summary.pendingProblems
      assert.equal(pendingBefore, 1)
      res = await fetch(`${srv.url}/webgis/messages/ack?session=client-s`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ seq: reported.seq }),
      })
      const acked = await res.json()
      assert.equal(acked.ok, true)
      assert.equal(acked.pendingProblems, 0)
      assert.equal(acked.entries.find((e) => e.seq === reported.seq).acknowledged, true)
      res = await fetch(`${srv.url}/webgis/messages?session=client-s&summary=1`)
      assert.equal((await res.json()).summary.pendingProblems, 0)
      res = await fetch(`${srv.url}/webgis/messages?session=client-s`)
      body = await res.json()
      assert.equal(body.entries.length, 1)
      assert.equal(body.entries[0].title, '前端渲染失败')
      assert.equal(body.entries[0].sourceKind, 'client')
      assert.match(body.entries[0].detail, /token=<redacted>/)

      let lastSkipped = false
      for (let i = 0; i < 30; i++) {
        res = await fetch(`${srv.url}/webgis/messages/client?session=client-s`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: `spam ${i}` }),
        })
        const r = await res.json()
        if (r.skipped) lastSkipped = true
      }
      assert.equal(lastSkipped, true, 'expected client report rate limiting')
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('AI export and import project tools persist and restore sidecar messages', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-msg-tools-'))
    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
    })
    try {
      const exportExec = { agent: { id: 'export-s' } }
      await srv.app.tools.invoke('webgis_create_point', { name: 'AI Point', coordinates: [120, 30] }, exportExec)
      const outPath = join(dir, 'ai-project.dmap')
      const exported = await srv.app.tools.invoke('webgis_export_project', { path: outPath, name: 'ai-project', format: 'dmap' }, exportExec)
      assert.equal(exported.ok, true)
      const sidecarPath = join(dir, '.logs', 'ai-project.messages.json')
      assert.equal(existsSync(outPath), true)
      assert.equal(existsSync(sidecarPath), true)
      const persisted = JSON.parse(await readFile(sidecarPath, 'utf8'))
      assert.ok(persisted.entries.some((e) => e.source === 'webgis_export_project' && e.category === 'info'))

      const importExec = { agent: { id: 'import-s' } }
      const imported = await srv.app.tools.invoke('webgis_import_project', { path: outPath, mode: 'replace' }, importExec)
      assert.equal(imported.ok, true)
      const view = srv.app.messages.view('import-s')
      assert.ok(view.entries.some((e) => e.source === 'webgis_create_point'))
      assert.ok(view.entries.some((e) => e.source === 'webgis_export_project'))
      assert.ok(view.entries.some((e) => e.source === 'webgis_import_project'))
      const importedState = srv.app.routeApi.stateFor('import-s')
      assert.equal(importedState.autoSave?.status, 'saved')
      assert.equal(importedState.projectPath, join(dir, 'maps', 'ai_project.dmap'))
      assert.equal(view.persisted.path, join(dir, 'maps', '.logs', 'ai_project.messages.json'))
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('saves .dmapkg with embedded .dmap.logs/messages.json and restores it on open', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-msg-dmapkg-'))
    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
    })
    try {
      const session = 'pkg-s'
      const exec = { agent: { id: session } }
      await srv.app.tools.invoke('webgis_create_point', { name: 'Pkg Point', coordinates: [118, 32] }, exec)
      const res = await fetch(`${srv.url}/webgis/project-save?session=${session}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '便携地图', format: 'dmapkg' }),
      })
      assert.equal(res.status, 200)
      const saved = await res.json()
      assert.equal(saved.ok, true)
      assert.equal(saved.format, 'dmapkg')
      assert.equal(saved.projectPath, join(dir, '便携地图.dmapkg'))
      assert.equal(saved.messagesSaved, true)
      assert.equal(saved.messagesEmbedded, true)
      assert.equal(existsSync(saved.projectPath), true)
      assert.match(saved.messagesPath, /便携地图\.dmapkg#便携地图\.dmap\.logs\/messages\.json$/)
      const zip = unzipSync(await readFile(saved.projectPath))
      const entries = Object.keys(zip)
      assert.ok(entries.includes('便携地图.dmap'))
      assert.ok(entries.includes('便携地图.dmap.logs/messages.json'))
      const embedded = JSON.parse(new TextDecoder().decode(zip['便携地图.dmap.logs/messages.json']))
      assert.ok(Array.isArray(embedded.entries) && embedded.entries.length > 0)

      const opened = await fetch(`${srv.url}/webgis/load-map-local?session=pkg-open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: saved.projectPath }),
      })
      assert.equal(opened.status, 200)
      const openedBody = await opened.json()
      assert.equal(openedBody.ok, true)
      assert.equal(openedBody.projectFormat, 'dmapkg')
      assert.equal(openedBody.restoredMessages.status, 'ok')
      const view = srv.app.messages.view('pkg-open')
      assert.ok(view.entries.some((e) => e.title === embedded.entries[0].title))
      assert.ok(view.entries.some((e) => e.code === 'PROJECT_OPENED'))
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('overwrite save failure is classified as data_loss and not duplicated by route observer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-msg-fail-'))
    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
    })
    try {
      const session = 'fail-s'
      // Point projectPath at a directory named *.dmap so overwrite writeFile fails (EISDIR).
      const { mkdir } = await import('node:fs/promises')
      const blockedPath = join(dir, 'maps', 'blocked.dmap')
      await mkdir(blockedPath, { recursive: true })
      const state = srv.app.routeApi.stateFor(session)
      state.projectPath = blockedPath
      const orig = state.projectPath
      const exec = { agent: { id: session } }
      await srv.app.tools.invoke('webgis_create_point', { name: 'P', coordinates: [1, 2] }, exec)
      const res = await fetch(`${srv.url}/webgis/project-save?session=${session}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'will-fail', format: 'dmap', overwriteExisting: true }),
      })
      assert.ok(res.status >= 400)
      const stateNew = srv.app.routeApi.stateFor(session)
      // route reads state.projectPath; our assignment above persists because same state object
      assert.equal(stateNew.projectPath, orig)
      await new Promise((r) => setTimeout(r, 30))
      const entries = srv.app.messages.view(session).entries
      const saveFailures = entries.filter((e) => e.source === '/webgis/project-save' && e.category === 'data_loss')
      assert.equal(saveFailures.length, 1, `expected single data_loss entry, got ${JSON.stringify(entries)}`)
      assert.equal(saveFailures[0].code, 'OVERWRITE_SAVE_FAILED')
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('corrupt sidecar on open is reported as warning without breaking project open', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-msg-corrupt-'))
    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
    })
    try {
      const session = 'corrupt-s'
      const exec = { agent: { id: session } }
      await srv.app.tools.invoke('webgis_create_point', { name: 'P', coordinates: [1, 2] }, exec)
      const outPath = join(dir, 'corrupt.dmap')
      const exported = await srv.app.tools.invoke('webgis_export_project', { path: outPath, name: 'corrupt', format: 'dmap' }, exec)
      assert.equal(exported.ok, true)
      const { mkdir, writeFile } = await import('node:fs/promises')
      await mkdir(join(dir, '.logs'), { recursive: true })
      await writeFile(join(dir, '.logs', 'corrupt.messages.json'), '{not-json', 'utf8')
      const res = await fetch(`${srv.url}/webgis/load-local?session=corrupt-open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: outPath }),
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, true)
      assert.equal(body.restoredMessages.status, 'invalid')
      const view = srv.app.messages.view('corrupt-open')
      assert.ok(view.entries.some((e) => e.code === 'MESSAGES_LOG_INVALID' && e.category === 'warning'))
      assert.ok(view.entries.some((e) => e.code === 'PROJECT_OPENED'))
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// Keep a trivial state import exercised for future fixtures
void emptyWebgisState
