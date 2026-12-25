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
import { createTranslator } from '../dist/i18n/dictionary.js'
import { readCachedSupportId } from '../dist/telemetry/support-id.js'
import {
  MESSAGE_FILTERS,
  MESSAGE_SOURCE_FILTERS,
  analysisActionLabelKey,
  analysisFieldLabel,
  analysisHasSqlPreview,
  analysisHeadline,
  analysisLinkedRows,
  analysisStatusLabelKey,
  analysisSummaryRows,
  analysisSurfaceLabelKey,
  buildDiagnosticsText,
  buildIssueUrl,
  buildSingleEntryText,
  categoryLabelKey,
  countForFilter,
  countForSourceFilter,
  entryMatchesSourceFilter,
  filterLabelKey,
  filterMessageEntries,
  formatAnalysisValue,
  formatMessageDateTime,
  formatMessageDuration,
  hasErrorCategory,
  normalizeIssueTitle,
  pickPrimaryMessageSummary,
  sourceFilterLabelKey,
} from '../dist/messages/messages-utils.js'
import {
  DUCKMAP_ISSUE_URL_MAX,
  DUCKMAP_ISSUES_URL,
  SESSION_MESSAGE_DIAGNOSTICS_MAX,
  emptyMessageCounts,
  summarizePendingProblems,
} from '../../shared/dist/messages.js'

const tZh = createTranslator('zh')
const tEn = createTranslator('en')

function makeEntry(overrides = {}) {
  return {
    seq: 1,
    id: 'm1',
    ts: Date.UTC(2026, 11, 19, 9, 55, 0),
    category: 'error',
    title: 'SQL 执行失败：Binder Error',
    detail: 'Binder Error: Referenced column "pop" not found',
    source: 'webgis_sql_layer',
    sourceKind: 'tool',
    code: 'SQL_ERROR',
    durationMs: 18,
    count: 1,
    ...overrides,
  }
}

function makeMeta(overrides = {}) {
  return {
    version: '0.4.0-dev.0',
    hostKind: 'standalone',
    platform: 'darwin',
    arch: 'arm64',
    nodeVersion: 'v24.15.0',
    generatedAt: Date.UTC(2026, 11, 19, 10, 0, 0),
    sessionId: 'abcd…wxyz',
    mapName: '城市分析',
    projectPath: '/work/城市分析.dmap',
    projectFormat: 'dmap',
    layerCount: 4,
    visibleLayerCount: 3,
    basemapId: 'default',
    commandCount: 2,
    commands: [
      { ts: Date.UTC(2026, 11, 19, 9, 54, 0), tool: 'webgis_get_state', ok: true, durationMs: 12 },
      { ts: Date.UTC(2026, 11, 19, 9, 55, 0), tool: 'webgis_sql_layer', ok: false, durationMs: 18 },
    ],
    sidecarPath: '/work/城市分析.dmap.logs/messages.json',
    ...overrides,
  }
}

test('messages filter keys are complete and filter helpers work', () => {
  assert.deepEqual(MESSAGE_FILTERS, ['all', 'error', 'warning', 'info', 'network', 'data_loss'])
  for (const f of MESSAGE_FILTERS) {
    assert.notEqual(tZh(filterLabelKey(f)), filterLabelKey(f))
  }
  for (const c of ['error', 'warning', 'info', 'network', 'data_loss']) {
    assert.notEqual(tZh(categoryLabelKey(c)), categoryLabelKey(c))
  }
  assert.equal(tZh(filterLabelKey('data_loss')), '数据损失')
  assert.equal(tEn(categoryLabelKey('network')), 'Network')

  const entries = [
    makeEntry({ seq: 3, category: 'error' }),
    makeEntry({ seq: 2, category: 'warning' }),
    makeEntry({ seq: 1, category: 'info' }),
  ]
  const counts = { all: 3, error: 1, warning: 1, info: 1, network: 0, data_loss: 0 }
  assert.equal(countForFilter(counts, 'all'), 3)
  assert.equal(countForFilter(counts, 'warning'), 1)
  assert.equal(filterMessageEntries(entries, 'all').length, 3)
  assert.deepEqual(filterMessageEntries(entries, 'error').map((e) => e.seq), [3])
  assert.deepEqual(filterMessageEntries(entries, 'data_loss'), [])
  assert.equal(hasErrorCategory(counts), true)
  assert.equal(hasErrorCategory({ ...emptyMessageCounts(), info: 5 }), false)
})

test('summarizePendingProblems excludes acknowledged and info entries and picks severity', () => {
  const entries = [
    makeEntry({ seq: 1, category: 'error' }),
    makeEntry({ seq: 2, category: 'warning' }),
    makeEntry({ seq: 3, category: 'network' }),
    makeEntry({ seq: 4, category: 'info' }),
    makeEntry({ seq: 5, category: 'data_loss', acknowledged: true }),
  ]
  assert.deepEqual(summarizePendingProblems(entries), {
    pendingProblems: 3,
    pendingProblemCategory: 'error',
  })
  assert.deepEqual(
    summarizePendingProblems(entries.map((entry) => ({ ...entry, acknowledged: true }))),
    { pendingProblems: 0 },
  )
})

test('entry summary picks the highest-severity category with its count', () => {
  assert.equal(pickPrimaryMessageSummary(emptyMessageCounts()), null)
  assert.deepEqual(
    pickPrimaryMessageSummary({ ...emptyMessageCounts(), all: 3, info: 3 }),
    { category: 'info', count: 3 },
  )
  assert.deepEqual(
    pickPrimaryMessageSummary({ ...emptyMessageCounts(), all: 5, warning: 2, error: 1, info: 2 }),
    { category: 'error', count: 1 },
  )
  assert.deepEqual(
    pickPrimaryMessageSummary({ ...emptyMessageCounts(), all: 4, error: 2, network: 1, data_loss: 1 }),
    { category: 'data_loss', count: 1 },
  )
  assert.deepEqual(
    pickPrimaryMessageSummary({ ...emptyMessageCounts(), all: 2, warning: 1, network: 1 }),
    { category: 'network', count: 1 },
  )
})

test('format helpers handle clock, duration, repeat, and single-entry text', () => {
  assert.match(formatMessageDateTime(0), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.equal(formatMessageDuration(18, tZh), '18 ms')
  assert.equal(formatMessageDuration(1200, tZh), '1.2 s')
  assert.equal(formatMessageDuration(2000, tEn), '2 s')
  assert.equal(formatMessageDuration(undefined, tEn), '')

  const entry = makeEntry({ count: 3, lastTs: Date.UTC(2026, 11, 19, 9, 56, 0) })
  const text = buildSingleEntryText(entry, tZh)
  assert.match(text, /\] 错误 · SQL 执行失败/)
  assert.match(text, /code: SQL_ERROR/)
  assert.match(text, /duration: 18 ms/)
  assert.match(text, /count: 3/)
  assert.match(text, /Binder Error/)
})

test('buildDiagnosticsText includes environment, incidents, commands, failed requests, and redactions', () => {
  const entries = [
    makeEntry({ seq: 3, category: 'error', redactions: 2 }),
    makeEntry({
      seq: 2,
      category: 'network',
      source: 'webgis_geocode',
      title: '地理编码请求超时',
      request: 'GET https://api.example.com/geocode?key=<redacted>',
      code: 'SERVICE_TIMEOUT',
      durationMs: 15000,
    }),
    makeEntry({ seq: 1, category: 'info', title: '已加载图层', source: 'webgis_load_dataset', code: undefined }),
  ]
  const view = {
    entries,
    total: 3,
    counts: { all: 3, error: 1, warning: 0, info: 1, network: 1, data_loss: 0 },
    cap: 500,
    dropped: 2,
    persisted: { path: '/work/城市分析.dmap.logs/messages.json', savedAt: 1, projectName: '城市分析' },
  }
  const text = buildDiagnosticsText({ view, meta: makeMeta(), t: zhPlaceholder() })
  assert.match(text, /^DuckMap diagnostics/)
  assert.match(text, /Version: 0\.4\.0-dev\.0/)
  assert.match(text, /Project: 城市分析 · 4 layers \(3 visible\)/)
  assert.match(text, /Saved log: \/work\/城市分析\.dmap\.logs\/messages\.json/)
  assert.match(text, /Removed content: 2 credentials \(best effort\)/)
  assert.match(text, /## Incidents \(3\)/)
  assert.match(text, /## Last commands \(2 of 2\), as a script/)
  assert.match(text, /webgis_sql_layer/)
  assert.match(text, /## Failed requests \(1\)/)
  assert.match(text, /SERVICE_TIMEOUT \(15000 ms\)/)
  assert.match(text, /## Messages \(3\)/)
  assert.match(text, /Binder Error/)

  // Empty state diagnostics
  const emptyText = buildDiagnosticsText({
    view: { entries: [], total: 0, counts: emptyMessageCounts(), cap: 500, dropped: 0, persisted: null },
    meta: makeMeta({ mapName: null, projectPath: null, sessionId: undefined, commands: [], commandCount: 0 }),
    t: zhPlaceholder(),
  })
  assert.match(emptyText, /None this session\./)
  assert.match(emptyText, /unsaved map/)
  assert.match(emptyText, /Removed content: none detected/)

  // Extremely long diagnostics are capped
  const many = Array.from({ length: 500 }, (_, i) => makeEntry({ seq: i + 1, title: `entry ${i} ${'x'.repeat(150)}`, detail: 'y'.repeat(2000) }))
  const big = buildDiagnosticsText({
    view: { entries: many, total: 500, counts: { ...emptyMessageCounts(), all: 500, error: 500 }, cap: 500, dropped: 0, persisted: null },
    meta: makeMeta(),
    t: zhPlaceholder(),
  })
  assert.ok(big.length <= SESSION_MESSAGE_DIAGNOSTICS_MAX, `diagnostics too long: ${big.length}`)
  assert.match(big, /diagnostics truncated/)
})

function zhPlaceholder() {
  return tZh
}

test('buildDiagnosticsText appends Support ID only when a valid supportId is already loaded', () => {
  const supportId = '0123456789abcdef'.repeat(4)
  const view = {
    entries: [],
    total: 0,
    counts: emptyMessageCounts(),
    cap: 500,
    dropped: 0,
    persisted: null,
  }
  const withIdZh = buildDiagnosticsText({ view, meta: makeMeta(), t: tZh, supportId })
  assert.match(withIdZh, new RegExp(`匿名支持 ID: ${supportId}`))

  const withIdEn = buildDiagnosticsText({ view, meta: makeMeta(), t: tEn, supportId })
  assert.match(withIdEn, new RegExp(`Support ID: ${supportId}`))

  const withoutId = buildDiagnosticsText({ view, meta: makeMeta(), t: tZh })
  assert.doesNotMatch(withoutId, /匿名支持 ID:/)

  const invalid = buildDiagnosticsText({ view, meta: makeMeta(), t: tZh, supportId: 'not-a-valid-support-id' })
  assert.doesNotMatch(invalid, /匿名支持 ID:/)
})

test('readCachedSupportId only reads an already-loaded telemetry singleton config', () => {
  const key = '__dshDuckmapTelemetry'
  const g = globalThis
  const prev = g[key]
  const supportId = 'fedcba9876543210'.repeat(4)
  try {
    delete g[key]
    assert.equal(readCachedSupportId(), null)
    assert.equal(g[key], undefined)

    g[key] = { getConfig: () => ({ supportId }) }
    assert.equal(readCachedSupportId(), supportId)

    g[key] = { getConfig: () => ({ supportId: 'invalid' }) }
    assert.equal(readCachedSupportId(), null)

    g[key] = { getConfig: () => null }
    assert.equal(readCachedSupportId(), null)

    g[key] = {
      getConfig: () => {
        throw new Error('boom')
      },
    }
    assert.equal(readCachedSupportId(), null)
  } finally {
    if (prev === undefined) delete g[key]
    else g[key] = prev
  }
})

test('buildIssueUrl targets duckmap-ai/duckmap and trims overlong issue URLs', () => {
  assert.equal(DUCKMAP_ISSUES_URL, 'https://github.com/duckmap-ai/duckmap/issues/new')
  assert.equal(normalizeIssueTitle('  SQL   失败 \n 测试 ', tZh), '[Bug] SQL 失败 测试')

  const entries = [
    makeEntry({ seq: 2, category: 'info', title: '已保存' }),
    makeEntry({ seq: 1, category: 'error', title: 'SQL 执行失败' }),
  ]
  const counts = { all: 2, error: 1, warning: 0, info: 1, network: 0, data_loss: 0 }
  const diag = 'DuckMap diagnostics\nVersion: 0.4.0-dev.0\n'
  const short = buildIssueUrl({ diagText: diag, entries, counts, total: 2, version: '0.4.0-dev.0', t: tZh })
  assert.equal(short.trimmed, false)
  assert.equal(short.title, '[Bug] SQL 执行失败')
  assert.ok(short.url.startsWith('https://github.com/duckmap-ai/duckmap/issues/new?'))
  const params = new URL(short.url).searchParams
  assert.equal(params.get('title'), '[Bug] SQL 执行失败')
  assert.match(params.get('body'), /### 会话上下文/)
  assert.match(params.get('body'), /DuckMap 版本：0\.4\.0-dev\.0/)
  assert.match(params.get('body'), /~~~text/)
  assert.match(params.get('body'), /DuckMap diagnostics/)

  const longDiag = Array.from({ length: 400 }, (_, i) => `line ${i} ${'z'.repeat(80)}`).join('\n')
  const long = buildIssueUrl({ diagText: longDiag, entries, counts, total: 2, version: '0.4.0-dev.0', t: tEn })
  assert.equal(long.trimmed, true)
  assert.ok(long.url.length <= DUCKMAP_ISSUE_URL_MAX, `URL too long: ${long.url.length}`)
  const body = new URL(long.url).searchParams.get('body') ?? ''
  assert.match(body, /trimmed for the issue URL length limit/)
  assert.doesNotMatch(body, /z{200}/)
})

function makeAnalysis(overrides = {}) {
  return {
    actionId: 'a1',
    domain: 'sql-studio',
    action: 'sql.query',
    surface: 'ui',
    status: 'ok',
    startedAt: Date.UTC(2026, 11, 19, 9, 54, 59),
    finishedAt: Date.UTC(2026, 11, 19, 9, 55, 0),
    origin: 'editor:demo.sql',
    summary: {
      rowCount: 1,
      columnCount: 2,
      statementKind: 'select',
      sqlPreview: 'SELECT 1 AS a, 2 AS b',
      elapsedMs: 42,
    },
    linked: { queryId: 'q1' },
    ...overrides,
  }
}

function makeAnalysisEntry(overrides = {}, analysisOverrides = {}) {
  return makeEntry({
    id: 'm10',
    seq: 10,
    category: 'info',
    title: 'SQL 查询成功 · 1 行 · 2 列 · 42 ms',
    detail: '动作：sql.query\n- sqlPreview: SELECT 1 AS a, 2 AS b',
    source: 'sql.query',
    sourceKind: 'route',
    code: undefined,
    durationMs: 42,
    request: 'POST /webgis/sql-studio/query',
    analysis: makeAnalysis(analysisOverrides),
    ...overrides,
  })
}

test('source filters cover SQL Console, spatial big-data, client exports and combine with category', () => {
  assert.deepEqual(MESSAGE_SOURCE_FILTERS, ['all', 'sql-studio', 'spatial-bigdata', 'client'])
  for (const filter of MESSAGE_SOURCE_FILTERS) {
    assert.notEqual(tZh(sourceFilterLabelKey(filter)), sourceFilterLabelKey(filter))
    assert.notEqual(tEn(sourceFilterLabelKey(filter)), sourceFilterLabelKey(filter))
  }

  const sqlUi = makeAnalysisEntry({ seq: 5, id: 'm5', category: 'info' })
  const sqlHttp = makeAnalysisEntry(
    { seq: 4, id: 'm4', category: 'info' },
    { surface: 'http', origin: 'api' },
  )
  const clientExport = makeAnalysisEntry(
    { seq: 3, id: 'm3', category: 'info', source: 'sql.export_csv', sourceKind: 'client' },
    { action: 'sql.export_csv', surface: 'client', summary: { fileName: 'out.csv', rowCount: 3, columnCount: 2 } },
  )
  const extensionError = makeAnalysisEntry(
    { seq: 2, id: 'm2', category: 'error', source: 'bigdata.h3_aggregate' },
    { action: 'bigdata.h3_aggregate', domain: 'spatial-bigdata', origin: 'extension-panel', summary: { cellCount: 2, totalPoints: 10 } },
  )
  const plainError = makeEntry({ seq: 1, id: 'm1', category: 'error' })
  const entries = [sqlUi, sqlHttp, clientExport, extensionError, plainError]

  assert.equal(countForSourceFilter(entries, 'all'), 4)
  assert.equal(countForSourceFilter(entries, 'sql-studio'), 2)
  assert.equal(countForSourceFilter(entries, 'spatial-bigdata'), 1)
  assert.equal(countForSourceFilter(entries, 'client'), 1)
  assert.equal(entryMatchesSourceFilter(plainError, 'all'), true)
  assert.equal(entryMatchesSourceFilter(plainError, 'sql-studio'), false)
  assert.equal(entryMatchesSourceFilter(clientExport, 'sql-studio'), false)
  assert.equal(entryMatchesSourceFilter(sqlHttp, 'sql-studio'), true)

  assert.equal(filterMessageEntries(entries, 'all', 'sql-studio').length, 2)
  assert.equal(filterMessageEntries(entries, 'info', 'sql-studio').length, 2)
  assert.equal(filterMessageEntries(entries, 'error', 'spatial-bigdata').length, 1)
  assert.equal(filterMessageEntries(entries, 'error', 'sql-studio').length, 0)
  assert.equal(filterMessageEntries(entries, 'all', 'client').length, 1)
  assert.equal(filterMessageEntries(entries, 'all', 'all').length, 5)
})

test('analysis labels exist for every action, status, surface and common field in zh/en', () => {
  const actions = [
    'sql.query', 'sql.cancel', 'sql.profile', 'sql.mount_result', 'sql.sync_layer', 'sql.mount_add',
    'sql.mount_refresh', 'sql.service_probe', 'sql.service_add', 'sql.service_load', 'sql.wms_query',
    'sql.items_geometry', 'bigdata.parquet_inspect', 'bigdata.parquet_attach', 'bigdata.h3_aggregate',
    'bigdata.export_parquet', 'sql.export_csv', 'sql.export_geojson', 'doc.export_notebook', 'doc.export_dashboard',
  ]
  for (const action of actions) {
    const key = analysisActionLabelKey(action)
    assert.notEqual(tZh(key), key, `zh missing label for ${action}`)
    assert.notEqual(tEn(key), key, `en missing label for ${action}`)
    assert.notEqual(tZh(key), tEn(key), `zh/en label should differ for ${action}`)
  }
  for (const status of ['running', 'ok', 'error', 'cancelled', 'timeout', 'interrupted']) {
    const key = analysisStatusLabelKey(status)
    assert.notEqual(tZh(key), key)
    assert.notEqual(tEn(key), key)
  }
  for (const surface of ['ui', 'agent', 'http', 'client']) {
    const key = analysisSurfaceLabelKey(surface)
    assert.notEqual(tZh(key), key)
    assert.notEqual(tEn(key), key)
  }
  assert.equal(analysisFieldLabel('customFieldName', tEn), 'Custom Field Name')
  for (const field of ['rowCount', 'columnCount', 'sqlPreview', 'outputPath', 'totalRows', 'elapsedMs']) {
    assert.notEqual(analysisFieldLabel(field, tZh), field)
    assert.notEqual(analysisFieldLabel(field, tEn), field)
  }
})

test('analysis summary rows, headline, linked rows and value formatting respect privacy and locale', () => {
  const analysis = makeAnalysis()
  const defaultRows = analysisSummaryRows(analysis, tZh)
  assert.deepEqual(defaultRows.map((r) => r.field), ['rowCount', 'columnCount', 'statementKind', 'elapsedMs'])
  assert.equal(defaultRows.some((r) => r.isSql), false)
  assert.equal(analysisHasSqlPreview(analysis), true)
  assert.equal(analysisHasSqlPreview({ ...analysis, summary: { rowCount: 1 } }), false)
  assert.equal(analysisHasSqlPreview(undefined), false)

  const withSql = analysisSummaryRows(analysis, tZh, { includeSql: true })
  const sqlRow = withSql.find((r) => r.field === 'sqlPreview')
  assert.ok(sqlRow)
  assert.equal(sqlRow.isSql, true)
  assert.equal(sqlRow.text, 'SELECT 1 AS a, 2 AS b')
  const skipped = analysisSummaryRows(analysis, tZh, { skipFields: ['rowCount'] })
  assert.deepEqual(skipped.map((r) => r.field), ['columnCount', 'statementKind', 'elapsedMs'])

  const linked = analysisLinkedRows(analysis, tZh)
  assert.equal(linked.length, 1)
  assert.equal(linked[0].field, 'queryId')
  assert.equal(linked[0].text, 'q1')
  assert.ok(linked[0].label.length > 0)

  const headline = analysisHeadline(analysis, tZh)
  assert.ok(headline.includes(`${analysisFieldLabel('rowCount', tZh)} 1`), headline)
  assert.ok(headline.includes(`${analysisFieldLabel('columnCount', tZh)} 2`), headline)
  assert.ok(headline.includes('select'), headline)
  assert.doesNotMatch(headline, /SELECT 1 AS a/)

  const extensionExport = {
    ...analysis,
    action: 'bigdata.export_parquet',
    domain: 'spatial-bigdata',
    origin: 'extension-panel',
    summary: { outputPath: 'exports/a.parquet', rows: 1200, bytes: 2048, format: 'parquet', sqlPreview: 'SELECT secret' },
    linked: { path: 'exports/a.parquet' },
  }
  const extensionHeadline = analysisHeadline(extensionExport, tEn)
  assert.match(extensionHeadline, /exports\/a\.parquet/)
  assert.match(extensionHeadline, /rows/i)
  assert.doesNotMatch(extensionHeadline, /SELECT secret/)
  const inspectHeadline = analysisHeadline(
    { ...extensionExport, action: 'bigdata.parquet_inspect', summary: { totalRows: 10, isRemote: false } },
    tEn,
  )
  assert.match(inspectHeadline, /10/)
  assert.equal(inspectHeadline.includes(analysisFieldLabel('isRemote', tEn)), false)

  assert.equal(formatAnalysisValue('elapsedMs', 1200, tZh), '1.2 s')
  assert.equal(formatAnalysisValue('bytes', 2048, tEn), '2.0 KB')
  assert.equal(formatAnalysisValue('truncated', true, tZh), tZh('messages.analysis.yes'))
  assert.equal(formatAnalysisValue('truncated', false, tZh), tZh('messages.analysis.no'))
  assert.equal(formatAnalysisValue('rowCount', null, tZh), '—')
  assert.equal(formatAnalysisValue('referencedRelations', ['a', 'b'], tZh), 'a、b')
  assert.equal(formatAnalysisValue('referencedRelations', ['a', 'b'], tEn), 'a, b')
  assert.match(formatAnalysisValue('rowCount', 1234, tZh), /1,234/)
})

test('analysis single-entry text and diagnostics exclude SQL by default and include it on opt-in', () => {
  const entry = makeAnalysisEntry()
  const plain = buildSingleEntryText(entry, tZh)
  assert.match(plain, /action: sql\.query/)
  assert.match(plain, /domain: sql-studio/)
  assert.match(plain, /surface: ui/)
  assert.match(plain, /status: ok/)
  assert.match(plain, /origin: editor:demo\.sql/)
  assert.ok(plain.includes(tZh('messages.analysis.summaryHeading')))
  assert.ok(plain.includes(tZh('messages.analysis.linkedHeading')))
  assert.match(plain, /q1/)
  assert.doesNotMatch(plain, /SELECT 1 AS a, 2 AS b/)

  const withSql = buildSingleEntryText(entry, tZh, { includeSql: true })
  assert.match(withSql, /SELECT 1 AS a, 2 AS b/)

  const view = {
    entries: [entry],
    total: 1,
    counts: { all: 1, error: 0, warning: 0, info: 1, network: 0, data_loss: 0 },
    cap: 500,
    dropped: 0,
    persisted: null,
  }
  const diag = buildDiagnosticsText({ view, meta: makeMeta(), t: tZh })
  assert.ok(diag.includes(tZh('messages.diag.analysis', { n: 1 })))
  assert.match(diag, /\[sql-studio\] sql\.query \[ok\]/)
  assert.match(diag, /origin=editor:demo\.sql · surface=ui/)
  assert.match(diag, /linked: queryId=q1/)
  assert.ok(diag.includes(analysisFieldLabel('rowCount', tZh)))
  assert.doesNotMatch(diag, /SELECT 1 AS a, 2 AS b/)
  assert.doesNotMatch(diag, /sqlPreview:/)

  const diagWithSql = buildDiagnosticsText({ view, meta: makeMeta(), t: tZh, includeSql: true })
  assert.match(diagWithSql, /SELECT 1 AS a, 2 AS b/)
})
