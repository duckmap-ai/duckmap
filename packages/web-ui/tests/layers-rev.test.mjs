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
import {
  clearKnownLayersRev,
  getKnownLayersRev,
  postLayerAction,
  registerRevConflictHandler,
  setKnownLayersRev,
} from '../dist/layers-rev.js'

test('postLayerAction attaches x-webgis-expected-rev on structural actions, omits on rapid patches, updates rev, and triggers 409 resync', async () => {
  const origFetch = globalThis.fetch
  const seenHeaders = []
  let nextStatus = 200
  let nextPayload = { ok: true, layersRev: 6 }

  globalThis.fetch = async (_url, init) => {
    seenHeaders.push(new Headers(init?.headers ?? {}))
    return new Response(JSON.stringify(nextPayload), {
      status: nextStatus,
      headers: { 'content-type': 'application/json' },
    })
  }

  const conflicts = []
  const unsub = registerRevConflictHandler('s-ui', (info) => conflicts.push(info))

  try {
    setKnownLayersRev('s-ui', 5)

    // 1. Structural action ('remove') attaches x-webgis-expected-rev: '5' and updates known rev to 6
    const res1 = await postLayerAction('s-ui', { id: 'l1', action: 'remove' })
    assert.equal(res1.status, 200)
    assert.equal(seenHeaders[0].get('x-webgis-expected-rev'), '5')
    assert.equal(getKnownLayersRev('s-ui'), 6)

    // 2. Rapid property patch ('set-visible') omits x-webgis-expected-rev by default and still updates rev -> 7
    nextPayload = { ok: true, layersRev: 7 }
    const res2 = await postLayerAction('s-ui', { id: 'l2', action: 'set-visible', visible: false })
    assert.equal(res2.status, 200)
    assert.equal(seenHeaders[1].get('x-webgis-expected-rev'), null)
    assert.equal(getKnownLayersRev('s-ui'), 7)

    // 3. 409 REV_CONFLICT updates known rev to server currentRev (10) and notifies MapView conflict listener
    nextStatus = 409
    nextPayload = { ok: false, code: 'REV_CONFLICT', details: { expectedRev: 7, currentRev: 10 } }
    const res3 = await postLayerAction('s-ui', { id: 'l2', action: 'move', toIndex: 0 })
    assert.equal(res3.status, 409)
    assert.equal(seenHeaders[2].get('x-webgis-expected-rev'), '7')
    assert.equal(getKnownLayersRev('s-ui'), 10)
    assert.deepEqual(conflicts, [{ currentRev: 10 }])
  } finally {
    unsub()
    clearKnownLayersRev('s-ui')
    globalThis.fetch = origFetch
  }
})
