import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionHistoryStore, snapshotLayersRef } from '../dist/session-history.js'

const makeLayer = (overrides = {}) => ({
  id: 'l1',
  name: 'Stores',
  geojson: { type: 'FeatureCollection', features: [] },
  featureCount: 1,
  bbox: [103, 1, 104, 2],
  visible: true,
  color: '#38bdf8',
  rev: 1,
  source: 'csv',
  geometryTypes: ['Point'],
  cluster: false,
  mode: 'points',
  materialized: true,
  renderer: 'maplibre',
  dataFormat: 'geojson',
  ...overrides,
})

test('SessionHistoryStore isolates applyStyle in-place mutations via shallow clone and shares geojson ref', () => {
  const history = new SessionHistoryStore({ coalesceMs: 0 })
  const sharedGeo = { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 1] }, properties: {} }] }
  let live = [makeLayer({ geojson: sharedGeo, thematic: { field: 'a', method: 'jenks', breaks: [1, 2], colors: ['#111', '#222', '#333'], missing: 0, ramp: 'gnbu', min: 0, max: 3 } })]

  const before = snapshotLayersRef(live)
  // Simulate applyStyle mutating thematic in place
  live[0].thematic.colors[0] = '#fff'
  live[0].color = '#ff0000'
  const after = snapshotLayersRef(live)

  assert.equal(history.record('s1', { source: 'ai', label: 'Recolor', toolName: 'webgis_set_layer_thematic', before, after }), true)
  const res = history.undo('s1', live, (next) => { live = next })
  assert.equal(res.ok, true)
  assert.equal(live[0].color, '#38bdf8')
  assert.equal(live[0].thematic.colors[0], '#111')
  assert.equal(live[0].geojson, sharedGeo, 'geojson must remain shared by reference')
})

test('SessionHistoryStore detects unrecorded external edits and refuses silent clobbering', () => {
  const history = new SessionHistoryStore({ coalesceMs: 0 })
  const before = [makeLayer({ visible: true })]
  const after = [makeLayer({ visible: false })]
  history.record('s1', { source: 'ai', label: 'Hide layer', before, after })

  // User manually renamed layer outside history
  const drifted = [makeLayer({ visible: false, name: 'Renamed Manually' })]
  const res = history.undo('s1', drifted, () => { throw new Error('must not overwrite') })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'HISTORY_CONFLICT')
})

test('SessionHistoryStore bounds tombstones and degrades gracefully when LRU evicted a duckTable', () => {
  const dropped = []
  const alive = new Set(['t_keep'])
  const history = new SessionHistoryStore({
    maxTombstones: 2,
    coalesceMs: 0,
    hasTable: (t) => alive.has(t),
    dropTable: (t) => { dropped.push(t) },
  })

  // Record 3 layers added and removed so tombstones exceed maxTombstones=2
  const l1 = makeLayer({ id: 'l1', duckTable: 't1' })
  const l2 = makeLayer({ id: 'l2', duckTable: 't2' })
  const l3 = makeLayer({ id: 'l3', duckTable: 't3' })
  history.record('s1', { source: 'ai', label: 'Add 1', before: [], after: [l1] })
  history.record('s1', { source: 'ai', label: 'Add 2', before: [l1], after: [l1, l2] })
  history.record('s1', { source: 'ai', label: 'Add 3', before: [l1, l2], after: [l1, l2, l3] })
  history.record('s1', { source: 'ai', label: 'Clear', before: [l1, l2, l3], after: [] })

  assert.equal(history.deferDropTable('s1', 't1'), true)
  assert.equal(history.deferDropTable('s1', 't2'), true)
  assert.equal(history.deferDropTable('s1', 't3'), true)
  assert.deepEqual(dropped, ['t1'], 'oldest tombstone must be evicted once over bound')

  let live = []
  const undone = history.undo('s1', live, (next) => { live = next })
  assert.equal(undone.ok, true)
  assert.ok(undone.warning, 'must warn when underlying duckTable was evicted')
  assert.equal(live.length, 3)
  assert.equal(live[0].duckTable, undefined, 'dangling duckTable must be cleared')

  history.dispose('s1')
  assert.ok(dropped.includes('t2'))
  assert.ok(dropped.includes('t3'))
})

test('SessionHistoryStore coalesces AI bursts within 3s and respects maxSteps=30', () => {
  let clock = 1000
  const history = new SessionHistoryStore({ maxSteps: 30, coalesceMs: 3000, now: () => clock })
  const s0 = [makeLayer({ color: '#000' })]
  const s1 = [makeLayer({ color: '#111' })]
  const s2 = [makeLayer({ color: '#222' })]

  history.record('s1', { source: 'ai', label: 'Step 1', toolName: 't1', before: s0, after: s1 })
  clock += 1000
  history.record('s1', { source: 'ai', label: 'Step 2', toolName: 't2', before: s1, after: s2 })

  const v = history.view('s1')
  assert.equal(v.entries.length, 1)
  assert.deepEqual(v.entries[0].toolNames, ['t1', 't2'])

  clock += 10_000
  for (let i = 0; i < 35; i++) {
    clock += 10_000
    history.record('s1', {
      source: 'user',
      label: `Edit ${i}`,
      before: [makeLayer({ rev: i })],
      after: [makeLayer({ rev: i + 1 })],
    })
  }
  assert.equal(history.view('s1').entries.length, 30)
})
