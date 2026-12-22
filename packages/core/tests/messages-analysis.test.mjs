/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  ANALYSIS_INSTRUMENTED_TOOLS,
  AnalysisActionRecorder,
  SESSION_MESSAGE_SIDECAR_SCHEMA,
  SessionMessageStore,
  buildMessagesSidecarText,
  classifyAnalysisError,
  classifyToolOutcome,
  createStandaloneRuntime,
  filterActionSummary,
  parseClientAnalysisReport,
  parsePersistedMessages,
  restoreMessagesFromText,
  startStandaloneDuckMapServer,
} from '../dist/index.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeAnalysis(overrides = {}) {
  return {
    actionId: 'a1',
    domain: 'sql-studio',
    action: 'sql.query',
    surface: 'ui',
    status: 'ok',
    startedAt: 1_000,
    finishedAt: 1_100,
    summary: { rowCount: 1, columnCount: 2, sqlPreview: 'SELECT 1' },
    ...overrides,
  }
}

describe('analysis action recorder & store lifecycle', () => {
  test('summary whitelist keeps only allowed fields and redacts credentials', () => {
    const filtered = filterActionSummary('sql.query', {
      rowCount: 2,
      columnCount: 3,
      bogus: 'drop me',
      sqlPreview: "SELECT 'https://user:secretpass@example.com/a' AS u",
      origin: 'editor:x.sql',
    })
    assert.equal(filtered.rowCount, 2)
    assert.equal(filtered.columnCount, 3)
    assert.equal(filtered.origin, 'editor:x.sql')
    assert.equal('bogus' in filtered, false)
    // filterActionSummary itself is sanitize-only; credential redaction happens in the store.
    const rec = new AnalysisActionRecorder(new SessionMessageStore({ now: () => 1_000 }), () => 1_000)
    const handle = rec.begin('redact', {
      action: 'sql.query',
      surface: 'ui',
      sourceKind: 'route',
      summary: { sqlPreview: filtered.sqlPreview },
    })
    const entry = handle.succeed({ summary: { rowCount: 1 } })
    assert.match(entry.analysis.summary.sqlPreview, /https:\/\/<redacted>@example\.com\/a/)
    assert.doesNotMatch(entry.analysis.summary.sqlPreview, /secretpass/)
    assert.doesNotMatch(entry.detail, /secretpass/)
  })

  test('begin -> succeed updates the same entry in place and merges linked fields', () => {
    let now = 1_000_000
    const store = new SessionMessageStore({ now: () => now })
    const rec = new AnalysisActionRecorder(store, () => now)
    const handle = rec.begin('s1', {
      action: 'sql.query',
      surface: 'ui',
      sourceKind: 'route',
      origin: 'editor:a.sql',
      request: 'POST /webgis/sql-studio/query',
      summary: { sqlPreview: "SELECT 'https://u:p@x.com'", bogus: 1 },
      linked: { clientQueryId: 'cq1' },
    })
    assert.equal(handle.logged, false)
    let view = store.view('s1')
    assert.equal(view.total, 1)
    const running = view.entries[0]
    assert.equal(running.analysis.status, 'running')
    assert.equal(running.analysis.action, 'sql.query')
    assert.equal(running.analysis.domain, 'sql-studio')
    assert.equal(running.analysis.surface, 'ui')
    assert.equal(running.analysis.origin, 'editor:a.sql')
    assert.equal('bogus' in running.analysis.summary, false)
    assert.match(running.analysis.summary.sqlPreview, /<redacted>@x\.com/)
    assert.equal(running.category, 'info')
    assert.deepEqual(store.summary('s1').analysis, {
      total: 1,
      running: 1,
      sqlStudio: 1,
      spatialBigData: 0,
    })

    now += 125
    const done = handle.succeed({
      summary: { rowCount: 3, columnCount: 2, statementKind: 'select' },
      linked: { queryId: 'q_1' },
    })
    assert.equal(handle.logged, true)
    assert.equal(done.seq, running.seq)
    assert.equal(done.category, 'info')
    assert.equal(done.analysis.status, 'ok')
    assert.equal(done.analysis.finishedAt, 1_000_125)
    assert.equal(done.analysis.summary.elapsedMs, 125)
    assert.equal(done.analysis.summary.rowCount, 3)
    assert.equal(done.analysis.summary.statementKind, 'select')
    assert.equal(done.analysis.linked.clientQueryId, 'cq1')
    assert.equal(done.analysis.linked.queryId, 'q_1')
    assert.match(done.title, /SQL 查询成功/)
    assert.match(done.title, /3 行/)
    assert.equal(store.view('s1').total, 1)
    assert.equal(store.summary('s1').analysis.running, 0)

    // Idempotent terminal update: first terminal state wins, no extra entry is added.
    now += 30
    const again = store.finishAnalysis('s1', handle.actionId, {
      status: 'error',
      category: 'error',
      title: '不应覆盖',
      code: 'SHOULD_NOT_APPEAR',
    })
    assert.ok(again)
    assert.equal(again.analysis.status, 'ok')
    assert.equal(again.title, done.title)
    assert.equal(again.code, undefined)
    assert.equal(store.view('s1').total, 1)
  })

  test('repeated analysis actions bypass the 2s dedupe window', () => {
    let now = 5_000
    const store = new SessionMessageStore({ now: () => now })
    const rec = new AnalysisActionRecorder(store, () => now)
    const a = rec.begin('dedupe', { action: 'sql.profile', surface: 'http', sourceKind: 'route', origin: 'api' })
    const b = rec.begin('dedupe', { action: 'sql.profile', surface: 'http', sourceKind: 'route', origin: 'api' })
    a.succeed({ summary: { targetKind: 'sql', columnCount: 1 } })
    b.succeed({ summary: { targetKind: 'sql', columnCount: 1 } })
    assert.equal(store.view('dedupe').total, 2)
    // Generic entries still merge within the same window.
    store.record('dedupe', { category: 'info', title: 'same', source: 'x', sourceKind: 'route', ts: now })
    now += 500
    store.record('dedupe', { category: 'info', title: 'same', source: 'x', sourceKind: 'route', ts: now })
    assert.equal(store.view('dedupe').entries.filter((e) => e.title === 'same').length, 1)
  })

  test('terminal finish re-adds an entry if its running entry was evicted', () => {
    let now = 1_000
    const store = new SessionMessageStore({ cap: 1, now: () => now })
    const rec = new AnalysisActionRecorder(store, () => now)
    const a = rec.begin('cap', { action: 'sql.query', surface: 'ui', sourceKind: 'route' })
    now += 10
    const b = rec.begin('cap', { action: 'sql.mount_result', surface: 'ui', sourceKind: 'route' })
    assert.equal(store.view('cap').entries.length, 1)
    assert.equal(store.view('cap').entries[0].analysis.action, 'sql.mount_result')
    b.succeed({ summary: { layerId: 'L1', featureCount: 1 } })
    now += 20
    const aDone = a.succeed({ summary: { rowCount: 5, columnCount: 2 } })
    assert.ok(aDone, 'terminal result must be re-added even after running entry eviction')
    const entries = store.view('cap').entries
    assert.equal(entries.length, 1)
    assert.equal(entries[0].analysis.action, 'sql.query')
    assert.equal(entries[0].analysis.status, 'ok')
    assert.equal(entries[0].analysis.summary.rowCount, 5)
  })

  test('priority eviction drops oldest successful info analysis before running actions', () => {
    let now = 10_000
    const store = new SessionMessageStore({ cap: 3, now: () => now })
    const rec = new AnalysisActionRecorder(store, () => now)
    const running = rec.begin('evict', { action: 'sql.query', surface: 'ui', sourceKind: 'route' })
    const ok1 = rec.begin('evict', { action: 'sql.profile', surface: 'ui', sourceKind: 'route' })
    ok1.succeed({ summary: { columnCount: 1 } })
    const ok2 = rec.begin('evict', { action: 'sql.mount_result', surface: 'ui', sourceKind: 'route' })
    ok2.succeed({ summary: { featureCount: 1 } })
    const big = rec.begin('evict', { action: 'bigdata.h3_aggregate', surface: 'ui', sourceKind: 'route' })
    const entries = store.view('evict').entries
    assert.equal(entries.length, 3)
    const ids = new Set(entries.map((e) => e.analysis.actionId))
    assert.ok(ids.has(running.actionId))
    assert.ok(ids.has(ok2.actionId))
    assert.ok(ids.has(big.actionId))
    assert.equal(ids.has(ok1.actionId), false)
  })

  test('cancelLatestRunning updates the running query; cancel miss records a warning', () => {
    let now = 20_000
    const store = new SessionMessageStore({ now: () => now })
    const rec = new AnalysisActionRecorder(store, () => now)
    const q = rec.begin('c', {
      action: 'sql.query',
      surface: 'ui',
      sourceKind: 'route',
      linked: { queryId: 'q-9' },
    })
    now += 50
    const cancelled = rec.cancelLatestRunning(
      'c',
      { action: 'sql.query', queryId: 'q-9' },
      { summary: { cancelled: true } },
    )
    assert.ok(cancelled)
    assert.equal(cancelled.seq, store.view('c').entries[0].seq)
    assert.equal(cancelled.analysis.status, 'cancelled')
    assert.equal(cancelled.category, 'info')
    assert.equal(cancelled.code, 'ACTION_CANCELLED')
    assert.equal(cancelled.analysis.summary.cancelled, true)
    assert.equal(cancelled.analysis.summary.elapsedMs, 50)
    assert.equal(q.action, 'sql.query')
    assert.equal(store.summary('c').analysis.running, 0)
    assert.equal(rec.cancelLatestRunning('c', { action: 'sql.query', queryId: 'q-9' }), null)

    const miss = rec.begin('c', {
      action: 'sql.cancel',
      surface: 'ui',
      sourceKind: 'route',
      summary: { targetQueryId: 'q-missing' },
    })
    const missDone = miss.succeed({ summary: { cancelled: false }, category: 'warning', code: 'ACTION_CANCEL_MISS' })
    assert.equal(missDone.category, 'warning')
    assert.equal(missDone.code, 'ACTION_CANCEL_MISS')
    assert.match(missDone.title, /未命中/)
    assert.equal(missDone.analysis.summary.cancelled, false)
  })

  test('error classification maps extension-unavailable, cancellation, timeout and generic failures', () => {
    assert.equal(classifyAnalysisError({ message: 'Extension required for this capability', statusCode: 402 }).code, 'EXTENSION_UNAVAILABLE')
    assert.equal(classifyAnalysisError({ message: 'aborted', name: 'AbortError' }).status, 'cancelled')
    assert.equal(classifyAnalysisError({ message: '查询超时，已自动中断', code: 'QUERY_TIMEOUT' }).status, 'timeout')
    assert.equal(classifyAnalysisError({ message: '查询超时，已自动中断' }).category, 'network')
    assert.equal(classifyAnalysisError({ message: 'Binder Error: no such table', code: 'SQL_ERROR' }).category, 'error')

    let now = 30_000
    const store = new SessionMessageStore({ now: () => now })
    const rec = new AnalysisActionRecorder(store, () => now)
    const ent = rec.begin('e', { action: 'bigdata.parquet_attach', surface: 'agent', sourceKind: 'tool' })
    const entEntry = ent.fail({ message: 'Extension required for this capability', statusCode: 402 })
    assert.equal(entEntry.analysis.status, 'error')
    assert.equal(entEntry.category, 'error')
    assert.equal(entEntry.code, 'EXTENSION_UNAVAILABLE')

    const ab = rec.begin('e', { action: 'sql.query', surface: 'ui', sourceKind: 'route' })
    const abEntry = ab.fail(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    assert.equal(abEntry.analysis.status, 'cancelled')
    assert.equal(abEntry.category, 'info')

    const to = rec.begin('e', { action: 'sql.query', surface: 'ui', sourceKind: 'route' })
    const toEntry = to.fail({ message: '查询超时，已自动中断', code: 'QUERY_TIMEOUT' })
    assert.equal(toEntry.analysis.status, 'timeout')
    assert.equal(toEntry.category, 'network')
  })

  test('instrumented analysis tools keep command history but never emit generic tool entries', () => {
    for (const name of ANALYSIS_INSTRUMENTED_TOOLS) {
      const ok = classifyToolOutcome(name, { ok: true, message: 'done' }, undefined, 10)
      assert.equal(ok.entry, null)
      assert.equal(ok.command.tool, name)
      assert.equal(ok.command.ok, true)

      const fail = classifyToolOutcome(name, { ok: false, message: 'failed', code: 'X' }, undefined, 12)
      assert.equal(fail.entry, null)
      assert.equal(fail.command.ok, false)

      const thrown = classifyToolOutcome(name, undefined, new Error('boom'), 14)
      assert.equal(thrown.entry, null)
      assert.equal(thrown.command.ok, false)
    }
  })

  test('persistence preserves analysis and converts stale running actions to interrupted', () => {
    let now = 40_000
    const store = new SessionMessageStore({ now: () => now })
    const rec = new AnalysisActionRecorder(store, () => now)
    const done = rec.begin('p', {
      action: 'sql.query',
      surface: 'ui',
      sourceKind: 'route',
      origin: 'editor:a.sql',
      linked: { clientQueryId: 'cq1' },
    })
    now += 80
    done.succeed({ summary: { rowCount: 2, columnCount: 1, sqlPreview: 'SELECT 1' }, linked: { queryId: 'q1' } })
    now += 10
    const running = rec.begin('p', {
      action: 'bigdata.h3_aggregate',
      surface: 'ui',
      sourceKind: 'route',
      summary: { sourceKind: 'layer', resolution: 7 },
    })
    const raw = buildMessagesSidecarText(store, 'p', { projectName: 'Persist' })
    const parsed = parsePersistedMessages(raw)
    assert.ok(parsed)
    assert.equal(parsed.entries.filter((e) => e.analysis).length, 2)

    const restored = new SessionMessageStore({ now: () => now })
    const result = restoreMessagesFromText(restored, 'p2', raw, 'mem://messages.json')
    assert.equal(result.status, 'ok')
    const view = restored.view('p2')
    const doneEntry = view.entries.find((e) => e.analysis?.action === 'sql.query')
    assert.equal(doneEntry.analysis.status, 'ok')
    assert.equal(doneEntry.analysis.summary.rowCount, 2)
    assert.equal(doneEntry.analysis.linked.queryId, 'q1')
    const interrupted = view.entries.find((e) => e.analysis?.action === 'bigdata.h3_aggregate')
    assert.equal(interrupted.analysis.status, 'interrupted')
    assert.equal(interrupted.category, 'warning')
    assert.equal(interrupted.code, 'ACTION_INTERRUPTED')
    assert.match(interrupted.title, /会话关闭时未完成/)
    assert.equal(interrupted.analysis.actionId, running.actionId)
    assert.equal(restored.summary('p2').analysis.running, 0)
    assert.equal(store.summary('p').analysis.running, 1)

    // Invalid/unknown analysis payloads are dropped during persistence parsing.
    const badText = JSON.stringify({
      schema: SESSION_MESSAGE_SIDECAR_SCHEMA,
      savedAt: new Date().toISOString(),
      entries: [
        {
          category: 'info',
          title: 'legacy entry',
          source: 'x',
          sourceKind: 'route',
          analysis: { ...makeAnalysis(), action: 'not.a.real.action' },
        },
        {
          category: 'info',
          title: 'valid analysis',
          source: 'sql.query',
          sourceKind: 'route',
          analysis: makeAnalysis({ actionId: 'ok-1' }),
        },
      ],
      commands: [],
      dropped: 0,
    })
    const reparsed = parsePersistedMessages(badText)
    assert.ok(reparsed)
    assert.equal(reparsed.entries.length, 2)
    assert.equal(reparsed.entries[0].analysis, undefined)
    assert.equal(reparsed.entries[1].analysis.action, 'sql.query')
  })

  test('parseClientAnalysisReport enforces client whitelist and terminal status', () => {
    const ok = parseClientAnalysisReport({
      action: 'sql.export_csv',
      summary: { fileName: 'out.csv', rowCount: 3, sqlPreview: 'SELECT secret' },
      startedAt: 1_000,
      finishedAt: 1_050,
    })
    assert.ok(ok.info)
    assert.equal(ok.info.surface, 'client')
    assert.equal(ok.info.domain, 'sql-studio')
    assert.equal(ok.info.status, 'ok')
    assert.equal('sqlPreview' in ok.info.summary, false)
    assert.equal(ok.info.summary.rowCount, 3)
    assert.ok(ok.info.actionId.startsWith('client-'))

    assert.equal(parseClientAnalysisReport({ action: 'sql.query' }).info, null)
    assert.equal(parseClientAnalysisReport({ action: 'sql.export_csv', status: 'running' }).info, null)
    assert.equal(parseClientAnalysisReport({ action: 'sql.export_csv', surface: 'ui' }).info, null)
    assert.equal(parseClientAnalysisReport(null).info, null)
  })
})

describe('analysis actions over HTTP (SQL Console + client reports)', () => {
  test('SQL Console routes push structured analysis entries and client export reports', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-analysis-e2e-'))
    await writeFile(join(dir, 'cities.csv'), 'id,name,lon,lat,score\n1,北京,116.4074,39.9042,98.5\n2,上海,121.4737,31.2304,87\n', 'utf8')
    const srv = await startStandaloneDuckMapServer({
      host: '127.0.0.1',
      port: 0,
      runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
    })
    const post = (path, body) => fetch(`${srv.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const messages = async (session) => (await (await fetch(`${srv.url}/webgis/messages?session=${session}`)).json())
    const analysisEntries = async (session) => (await messages(session)).entries.filter((e) => e.analysis)
    try {
      // 1. Success query with explicit UI context
      const q = await post('/webgis/sql-studio/query?session=qa', {
        sql: 'SELECT 1 AS a, 2 AS b',
        context: { view: 'editor', docPath: 'scripts/demo.sql' },
        clientQueryId: 'cq_test_1',
      })
      assert.equal(q.status, 200)
      const qBody = await q.json()
      assert.ok(typeof qBody.queryId === 'string' && qBody.queryId.length > 0)
      let entries = await analysisEntries('qa')
      assert.equal(entries.length, 1)
      const qe = entries[0]
      assert.equal(qe.source, 'sql.query')
      assert.equal(qe.sourceKind, 'route')
      assert.equal(qe.request, 'POST /webgis/sql-studio/query')
      assert.equal(qe.category, 'info')
      assert.equal(qe.analysis.action, 'sql.query')
      assert.equal(qe.analysis.domain, 'sql-studio')
      assert.equal(qe.analysis.surface, 'ui')
      assert.equal(qe.analysis.status, 'ok')
      assert.equal(qe.analysis.origin, 'editor:demo.sql')
      assert.equal(qe.analysis.summary.statementKind, qBody.statementKind)
      assert.equal(qe.analysis.summary.queryId, qBody.queryId)
      assert.equal(qe.analysis.summary.clientQueryId, 'cq_test_1')
      assert.equal(qe.analysis.summary.rowCount, 1)
      assert.equal(qe.analysis.summary.columnCount, 2)
      assert.equal(qe.analysis.summary.origin, 'editor:demo.sql')
      assert.equal(typeof qe.analysis.summary.elapsedMs, 'number')
      assert.match(qe.analysis.summary.sqlPreview, /SELECT 1 AS a, 2 AS b/)
      assert.equal(qe.analysis.linked.queryId, qBody.queryId)
      assert.equal(qe.analysis.linked.clientQueryId, 'cq_test_1')
      const summaryRes = await fetch(`${srv.url}/webgis/messages?session=qa&summary=1`)
      const summary = await summaryRes.json()
      assert.deepEqual(summary.summary.analysis, { total: 1, running: 0, sqlStudio: 1, spatialBigData: 0 })

      // 2. Default context (no explicit UI context) is recorded as surface=http / origin=api
      const qh = await post('/webgis/sql-studio/query?session=qh', { sql: 'SELECT 42 AS v' })
      assert.equal(qh.status, 200)
      entries = await analysisEntries('qh')
      assert.equal(entries.length, 1)
      assert.equal(entries[0].analysis.surface, 'http')
      assert.equal(entries[0].analysis.origin, 'api')

      // 3. Failing query produces exactly one error analysis entry (no generic route duplicate)
      const qf = await post('/webgis/sql-studio/query?session=qf', {
        sql: 'SELECT * FROM table_that_does_not_exist_xyz',
        context: { view: 'editor' },
      })
      assert.ok(qf.status >= 400)
      await sleep(60)
      const qfView = await messages('qf')
      assert.equal(qfView.entries.length, 1, `unexpected duplicate entries: ${JSON.stringify(qfView.entries)}`)
      const qfe = qfView.entries[0]
      assert.equal(qfe.analysis.action, 'sql.query')
      assert.equal(qfe.analysis.status, 'error')
      assert.equal(qfe.category, 'error')
      assert.equal(qfe.analysis.surface, 'ui')
      assert.equal(qfe.analysis.origin, 'editor')
      assert.ok(typeof qfe.code === 'string' && qfe.code.length > 0)
      assert.equal(qfView.entries.some((e) => e.source === '/webgis/sql-studio/query'), false)

      // 4. SQL preview credentials are redacted and notebook context origin carries cell id
      const qr = await post('/webgis/sql-studio/query?session=qr', {
        sql: "SELECT 'https://user:secretpass@example.com/a' AS u",
        context: { view: 'notebook', docPath: 'nb.ipynb', cellId: 'cell_1' },
      })
      assert.equal(qr.status, 200)
      entries = await analysisEntries('qr')
      assert.equal(entries.length, 1)
      assert.equal(entries[0].analysis.origin, 'notebook:nb.ipynb#cell_1')
      assert.match(entries[0].analysis.summary.sqlPreview, /<redacted>@example\.com\/a/)
      assert.doesNotMatch(entries[0].analysis.summary.sqlPreview, /secretpass/)
      assert.doesNotMatch(entries[0].detail, /secretpass/)

      // 5. Profile
      const pr = await post('/webgis/sql-studio/profile?session=qp', {
        target: { kind: 'sql', sql: 'SELECT 1 AS a UNION ALL SELECT 2' },
        context: { view: 'editor', docPath: 'p.sql' },
      })
      assert.equal(pr.status, 200)
      entries = await analysisEntries('qp')
      assert.equal(entries.length, 1)
      assert.equal(entries[0].analysis.action, 'sql.profile')
      assert.equal(entries[0].analysis.status, 'ok')
      assert.equal(entries[0].analysis.origin, 'editor:p.sql')
      assert.equal(entries[0].analysis.summary.targetKind, 'sql')
      assert.equal(entries[0].analysis.summary.columnCount, 1)
      assert.match(entries[0].analysis.summary.sqlPreview, /SELECT 1 AS a/)

      // 6. Mount result + items geometry on the mounted layer
      const mr = await post('/webgis/sql-studio/mount-result?session=qm', {
        sql: 'SELECT 116.4 AS lon, 39.9 AS lat, 1 AS id',
        name: '点测试',
        context: { view: 'notebook', docPath: 'nb.ipynb', cellId: 'c1' },
      })
      assert.equal(mr.status, 200)
      const mrBody = await mr.json()
      assert.equal(mrBody.ok, true)
      assert.ok(typeof mrBody.layerId === 'string')
      entries = await analysisEntries('qm')
      assert.equal(entries.length, 1)
      const me = entries[0]
      assert.equal(me.analysis.action, 'sql.mount_result')
      assert.equal(me.analysis.status, 'ok')
      assert.equal(me.analysis.origin, 'notebook:nb.ipynb#c1')
      assert.equal(me.analysis.summary.layerId, mrBody.layerId)
      assert.equal(me.analysis.summary.layerName, '点测试')
      assert.equal(me.analysis.summary.featureCount, 1)
      assert.ok(me.analysis.summary.geometrySource)
      assert.equal(me.analysis.summary.truncated, false)
      assert.equal(me.analysis.linked.layerId, mrBody.layerId)

      const ig = await post('/webgis/sql-studio/items/geometry?session=qm', {
        item: { kind: 'layer', id: mrBody.layerId },
        context: { view: 'catalog' },
      })
      assert.equal(ig.status, 200)
      const igBody = await ig.json()
      assert.equal(igBody.featureCollection.features.length, 1)
      entries = await analysisEntries('qm')
      const ige = entries.find((e) => e.analysis.action === 'sql.items_geometry')
      assert.ok(ige)
      assert.equal(ige.analysis.status, 'ok')
      assert.equal(ige.analysis.origin, 'catalog')
      assert.equal(ige.analysis.summary.itemKind, 'layer')
      assert.equal(ige.analysis.summary.itemId, mrBody.layerId)
      assert.equal(ige.analysis.summary.featureCount, 1)
      assert.equal(ige.analysis.linked.layerId, mrBody.layerId)

      // 7. Mount add / refresh + relation profile linkage
      const ma = await post('/webgis/sql-studio/mounts/add?session=qmount', {
        path: 'cities.csv',
        context: { view: 'catalog' },
      })
      assert.equal(ma.status, 200)
      const maBody = await ma.json()
      assert.equal(maBody.ok, true)
      const mount = maBody.mount
      assert.ok(mount && mount.id && mount.sqlName)
      entries = await analysisEntries('qmount')
      assert.equal(entries.length, 1)
      const mae = entries[0]
      assert.equal(mae.analysis.action, 'sql.mount_add')
      assert.equal(mae.analysis.status, 'ok')
      assert.equal(mae.analysis.summary.fileName, 'cities.csv')
      assert.equal(mae.analysis.summary.fileKind, 'csv')
      assert.equal(mae.analysis.summary.mountId, mount.id)
      assert.equal(mae.analysis.summary.sqlName, mount.sqlName)
      assert.equal(mae.analysis.summary.spatial, true)
      assert.equal(mae.analysis.linked.sqlName, mount.sqlName)

      const mr2 = await post('/webgis/sql-studio/mounts/refresh?session=qmount', {
        mountId: mount.id,
        context: { view: 'catalog' },
      })
      assert.equal(mr2.status, 200)
      const mr2Body = await mr2.json()
      entries = await analysisEntries('qmount')
      const mre = entries.find((e) => e.analysis.action === 'sql.mount_refresh')
      assert.ok(mre)
      assert.equal(mre.analysis.status, 'ok')
      assert.equal(mre.analysis.summary.mountId, mr2Body.mount.id)
      assert.equal(mre.analysis.summary.sqlName, mount.sqlName)
      assert.equal(mre.analysis.linked.sqlName, mount.sqlName)

      const rp = await post('/webgis/sql-studio/profile?session=qmount', {
        target: { kind: 'relation', sqlName: mount.sqlName },
        context: { view: 'catalog' },
      })
      assert.equal(rp.status, 200)
      entries = await analysisEntries('qmount')
      const rpe = entries.filter((e) => e.analysis.action === 'sql.profile').at(-1)
      assert.ok(rpe)
      assert.equal(rpe.analysis.summary.targetKind, 'relation')
      assert.equal(rpe.analysis.summary.targetName, mount.sqlName)
      assert.equal(rpe.analysis.summary.columnCount, 5)
      assert.equal(rpe.analysis.linked.sqlName, mount.sqlName)

      // 8. Layer sync missing layer records a single error entry
      const sl = await post('/webgis/sql-studio/layers/sync?session=qs', {
        layerId: 'missing-layer',
        context: { view: 'catalog' },
      })
      assert.equal(sl.status, 404)
      await sleep(60)
      const slView = await messages('qs')
      assert.equal(slView.entries.length, 1, JSON.stringify(slView.entries))
      const sle = slView.entries[0]
      assert.equal(sle.analysis.action, 'sql.sync_layer')
      assert.equal(sle.analysis.status, 'error')
      assert.equal(sle.analysis.summary.layerId, 'missing-layer')
      assert.equal(sle.code, 'LAYER_NOT_FOUND')

      // 9. Cancel miss records a standalone warning with ACTION_CANCEL_MISS
      const ca = await post('/webgis/sql-studio/cancel?session=qc', {
        queryId: 'q_not_running',
        context: { view: 'editor' },
      })
      assert.equal(ca.status, 404)
      await sleep(60)
      const caView = await messages('qc')
      assert.equal(caView.entries.length, 1, JSON.stringify(caView.entries))
      const cae = caView.entries[0]
      assert.equal(cae.analysis.action, 'sql.cancel')
      assert.equal(cae.analysis.status, 'ok')
      assert.equal(cae.category, 'warning')
      assert.equal(cae.code, 'ACTION_CANCEL_MISS')
      assert.equal(cae.analysis.summary.cancelled, false)
      assert.equal(cae.analysis.summary.targetQueryId, 'q_not_running')
      assert.equal(caView.entries.some((e) => e.source === '/webgis/sql-studio/cancel'), false)

      // 10. Service probe invalid URL (with credentials) fails fast with redacted summary
      const sp = await post('/webgis/sql-studio/services/probe?session=qsvc', {
        url: 'https://user:secret123@example.com/wfs',
        kind: 'wfs',
        context: { view: 'catalog' },
      })
      assert.equal(sp.status, 400)
      await sleep(60)
      const spView = await messages('qsvc')
      assert.equal(spView.entries.length, 1, JSON.stringify(spView.entries))
      const spe = spView.entries[0]
      assert.equal(spe.analysis.action, 'sql.service_probe')
      assert.equal(spe.analysis.status, 'error')
      assert.equal(spe.code, 'INVALID_URL')
      assert.match(spe.analysis.summary.url, /<redacted>/)
      assert.doesNotMatch(spe.analysis.summary.url, /secret123/)
      assert.doesNotMatch(spe.detail, /secret123/)

      // 11. Client export reports: no title required, summary whitelist applied, auto title generated
      const cs = 'qclient'
      const now = Date.now()
      const cr = await post(`/webgis/messages/client?session=${cs}`, {
        analysis: {
          action: 'sql.export_csv',
          origin: 'editor:demo.sql',
          startedAt: now - 50,
          finishedAt: now,
          summary: {
            fileName: 'result.csv',
            rowCount: 3,
            columnCount: 2,
            sqlPreview: 'SELECT secret FROM t',
            bogus: 'nope',
          },
          linked: { queryId: 'q1' },
        },
      })
      assert.equal(cr.status, 200)
      const crBody = await cr.json()
      assert.equal(crBody.ok, true)
      assert.ok(crBody.seq > 0)
      entries = await analysisEntries(cs)
      assert.equal(entries.length, 1)
      const ce = entries[0]
      assert.equal(ce.sourceKind, 'client')
      assert.equal(ce.source, 'sql.export_csv')
      assert.equal(ce.category, 'info')
      assert.equal(ce.analysis.domain, 'sql-studio')
      assert.equal(ce.analysis.surface, 'client')
      assert.equal(ce.analysis.status, 'ok')
      assert.equal(ce.analysis.origin, 'editor:demo.sql')
      assert.equal(ce.analysis.summary.fileName, 'result.csv')
      assert.equal(ce.analysis.summary.rowCount, 3)
      assert.equal(ce.analysis.summary.columnCount, 2)
      assert.equal('sqlPreview' in ce.analysis.summary, false)
      assert.equal('bogus' in ce.analysis.summary, false)
      assert.equal(ce.analysis.summary.elapsedMs, 50)
      assert.equal(ce.analysis.linked.queryId, 'q1')
      assert.match(ce.title, /CSV 导出成功/)

      const errReport = await post('/webgis/messages/client?session=qclient-err', {
        analysis: {
          action: 'doc.export_dashboard',
          status: 'error',
          summary: { fileName: 'dash.html', cardCount: 2, missingData: 1 },
          startedAt: now - 10,
          finishedAt: now,
        },
        detail: 'token=supersecret123',
      })
      assert.equal(errReport.status, 200)
      entries = await analysisEntries('qclient-err')
      assert.equal(entries.length, 1)
      assert.equal(entries[0].analysis.action, 'doc.export_dashboard')
      assert.equal(entries[0].analysis.status, 'error')
      assert.equal(entries[0].category, 'error')
      assert.equal(entries[0].analysis.surface, 'client')
      assert.equal(entries[0].analysis.domain, 'sql-studio')
      assert.match(entries[0].detail, /token=<redacted>/)

      for (const bad of [
        { analysis: { action: 'sql.query' } },
        { analysis: { action: 'sql.export_csv', status: 'running' } },
        { analysis: { action: 'sql.export_csv', surface: 'ui' } },
      ]) {
        const res = await post('/webgis/messages/client?session=bad', bad)
        assert.equal(res.status, 400, JSON.stringify(bad))
      }
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
