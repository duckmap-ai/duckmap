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
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CommitQueueError,
  SessionCommitQueue,
  createStandaloneRuntime,
  startStandaloneDuckMapServer,
} from '../dist/index.js'

test('SessionCommitQueue serializes same-session commits, runs cross-session in parallel, and enforces backpressure/timeout/dispose', async () => {
  const queue = new SessionCommitQueue({ maxQueueDepth: 3, queueTimeoutMs: 80 })

  // 1. Same-session serialization: zero lost updates
  let counter = 0
  const order = []
  await Promise.all([
    queue.run('s1', async () => {
      const cur = counter
      await new Promise((r) => setTimeout(r, 15))
      counter = cur + 1
      order.push('a')
    }),
    queue.run('s1', async () => {
      const cur = counter
      await new Promise((r) => setTimeout(r, 5))
      counter = cur + 1
      order.push('b')
    }),
    queue.run('s1', async () => {
      const cur = counter
      counter = cur + 1
      order.push('c')
    }),
  ])
  assert.equal(counter, 3)
  assert.deepEqual(order, ['a', 'b', 'c'])

  // 2. Cross-session parallelism: s2 must not wait for s1
  let releaseS1
  const s1Gate = new Promise((r) => { releaseS1 = r })
  const s1Task = queue.run('s1', () => s1Gate)
  const s2Done = await queue.run('s2', () => 's2-fast')
  assert.equal(s2Done, 's2-fast')

  // 3. Backpressure: maxQueueDepth = 3 (1 running + 2 waiting -> 4th fails immediately with COMMIT_QUEUE_FULL)
  const wait1 = queue.run('s1', () => 'w1', { timeoutMs: 500 })
  const wait2 = queue.run('s1', () => 'w2', { timeoutMs: 500 })
  await assert.rejects(
    () => queue.run('s1', () => 'overflow'),
    (err) => err instanceof CommitQueueError && err.code === 'COMMIT_QUEUE_FULL' && err.status === 503,
  )
  releaseS1()
  assert.deepEqual(await Promise.all([s1Task, wait1, wait2]), [undefined, 'w1', 'w2'])

  // 4. Queue timeout & disposeSession
  let releaseSlow
  const slowGate = new Promise((r) => { releaseSlow = r })
  const slowTask = queue.run('s-timeout', () => slowGate)
  await assert.rejects(
    () => queue.run('s-timeout', () => 'too-late', { timeoutMs: 30 }),
    (err) => err instanceof CommitQueueError && err.code === 'COMMIT_QUEUE_TIMEOUT' && err.status === 503,
  )
  const pendingDispose = queue.run('s-timeout', () => 'cancelled', { timeoutMs: 5000 })
  queue.disposeSession('s-timeout')
  await assert.rejects(
    () => pendingDispose,
    (err) => err instanceof CommitQueueError && err.code === 'COMMIT_QUEUE_DISPOSED' && err.status === 503,
  )
  releaseSlow()
  await slowTask
})

test('HTTP /webgis/layer-action enforces expectedRev 409 REV_CONFLICT while viewport updates never cause false conflicts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-rev-'))
  const runtime = createStandaloneRuntime({ dataDir: dir, workdir: dir })
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime,
    strictSessionId: 'sess-rev',
  })

  try {
    // 1. Create a point layer via tool -> bumps layersRev to 1 automatically via afterExecute observer
    const pt = await srv.app.tools.get('webgis_create_point').execute(
      { name: 'Origin Hub', coordinates: [121.5, 31.2] },
      { agent: { id: 'sess-rev' } },
    )
    assert.equal(pt.ok, true)
    const state1 = await (await fetch(`${srv.url}/webgis/state?session=sess-rev`)).json()
    assert.equal(state1.layersRev, 1)

    // 2. High-frequency /webgis/viewport updates MUST NOT bump layersRev (prevents false 409 while panning)
    for (let i = 0; i < 5; i++) {
      const vpResp = await fetch(`${srv.url}/webgis/viewport?session=sess-rev`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          center: [121.5 + i * 0.01, 31.2],
          zoom: 12 + i * 0.1,
          bbox: [121.4, 31.1, 121.6, 31.3],
        }),
      })
      assert.equal(vpResp.status, 200)
    }
    const stateAfterPan = await (await fetch(`${srv.url}/webgis/state?session=sess-rev`)).json()
    assert.equal(stateAfterPan.layersRev, 1, 'Viewport updates must never increment layersRev')

    // 3. Matching expectedRev header succeeds and increments layersRev -> 2
    const renameOk = await fetch(`${srv.url}/webgis/layer-action?session=sess-rev`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webgis-expected-rev': '1',
      },
      body: JSON.stringify({ id: pt.layerId, action: 'rename', name: 'Renamed Hub' }),
    })
    assert.equal(renameOk.status, 200)
    const renameBody = await renameOk.json()
    assert.equal(renameBody.ok, true)
    assert.equal(renameBody.layersRev, 2)

    // 4. Stale expectedRev (1 vs current 2) returns 409 REV_CONFLICT and does NOT remove the layer
    const staleRemove = await fetch(`${srv.url}/webgis/layer-action?session=sess-rev`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webgis-expected-rev': '1',
      },
      body: JSON.stringify({ id: pt.layerId, action: 'remove' }),
    })
    assert.equal(staleRemove.status, 409)
    const conflictBody = await staleRemove.json()
    assert.equal(conflictBody.ok, false)
    assert.equal(conflictBody.code, 'REV_CONFLICT')
    assert.deepEqual(conflictBody.details, { expectedRev: 1, currentRev: 2 })

    // Verify layer survived the stale remove attempt
    const stateAfterConflict = await (await fetch(`${srv.url}/webgis/state?session=sess-rev`)).json()
    assert.equal(stateAfterConflict.layers.length, 1)
    assert.equal(stateAfterConflict.layers[0].name, 'Renamed Hub')

    // 5. Concurrent mixed browser writes (30 parallel toggles/group creates without expectedRev) serialize cleanly
    const ops = Array.from({ length: 30 }, (_, i) =>
      fetch(`${srv.url}/webgis/layer-action?session=sess-rev`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: pt.layerId, action: 'set-visible', visible: i % 2 === 0 }),
      }).then((r) => r.json()),
    )
    const results = await Promise.all(ops)
    for (const r of results) assert.equal(r.ok, true)
    const revs = results.map((r) => r.layersRev).sort((a, b) => a - b)
    assert.equal(revs[0], 3)
    assert.equal(revs[revs.length - 1], 32)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
