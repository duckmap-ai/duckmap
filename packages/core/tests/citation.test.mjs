import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildResultCitation,
  formatCitationMarkdown,
  normalizeResultCitation,
  sanitizeCitationQuery,
  sanitizeCitationSource,
} from '@duckmap/shared/citation'
import { classifyToolOutcome } from '../dist/messages/classify.js'
import { SessionMessageStore } from '../dist/messages/store.js'

test('citation sanitizes host paths and remote credentials without leaking secrets', () => {
  assert.equal(sanitizeCitationSource('/private/var/data/clients/stores_2026.csv'), 'stores_2026.csv')
  assert.equal(sanitizeCitationSource('C:\\Users\\alice\\data\\sites.geojson'), 'sites.geojson')
  assert.equal(
    sanitizeCitationSource('https://alice:secret@geo.example.com/v1/points.geojson?api_key=abc123&layer=1#top'),
    'https://geo.example.com/v1/points.geojson',
  )
  assert.equal(
    sanitizeCitationQuery('SELECT *\nFROM  t WHERE token=xyz Authorization Bearer secretToken123'),
    'SELECT * FROM t WHERE token=xyz Authorization Bearer ***',
  )
})

test('citation formats sampled and truncated results honestly in Markdown', () => {
  const c = buildResultCitation({
    source: '/tmp/secret/stores.csv',
    tool: 'webgis_sql_layer',
    query: 'SELECT city, count(*) FROM __layer__ GROUP BY city',
    rowCount: 1000,
    totalCount: 50000,
    sampled: true,
    truncated: true,
    crs: 'EPSG:4326',
    computedAt: '2026-12-27T07:00:00.000Z',
  })
  const md = formatCitationMarkdown(c)
  assert.match(md, /^> Source: `stores\.csv` · `webgis_sql_layer`/)
  assert.match(md, /1,000 rows \(sample of 50,000, truncated\)/)
  assert.match(md, /EPSG:4326/)
  assert.match(md, /2026-12-27 07:00:00 UTC/)

  assert.equal(normalizeResultCitation({ tool: 'x' }), undefined)
  assert.deepEqual(normalizeResultCitation(c), c)
})

test('classifyToolOutcome and SessionMessageStore preserve citation metadata', () => {
  const citation = buildResultCitation({
    source: '/data/stores.csv',
    tool: 'webgis_load_dataset',
    rowCount: 12,
    totalCount: 12,
    crs: 'EPSG:4326',
    computedAt: '2026-12-27T07:00:00.000Z',
  })
  const out = classifyToolOutcome(
    'webgis_load_dataset',
    { ok: true, layerId: 'ds_1', message: 'loaded', citation },
    null,
    42,
    1_700_000_000_000,
    'en',
  )
  assert.ok(out.entry)
  assert.deepEqual(out.entry.citation, citation)

  const store = new SessionMessageStore()
  const saved = store.record('s1', out.entry)
  assert.deepEqual(saved.citation, citation)
  const listed = store.view('s1').entries[0]
  assert.deepEqual(listed.citation, citation)
})
