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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createStandaloneRuntime,
  isProcessAlive,
  parseProcInstancePid,
  startStandaloneDuckMapServer,
  sweepDeadProcTempDirs,
  writeFileAtomic,
} from '../dist/index.js'

test('writeFileAtomic handles 25 concurrent writes without JSON corruption or leftover temp files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-atomic-'))
  const target = join(dir, 'nested', 'config.json')
  try {
    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        writeFileAtomic(target, JSON.stringify({ seq: i, payload: 'x'.repeat(256) })),
      ),
    )
    const raw = readFileSync(target, 'utf8')
    const parsed = JSON.parse(raw)
    assert.equal(typeof parsed.seq, 'number')
    assert.equal(parsed.payload.length, 256)
    const leftovers = readdirSync(join(dir, 'nested')).filter((f) => f.includes('.tmp.'))
    assert.deepEqual(leftovers, [], 'No temp files should remain after atomic writes')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sweepDeadProcTempDirs removes only stale dead-PID proc dirs and preserves alive/recent/unrelated dirs', async () => {
  const base = mkdtempSync(join(tmpdir(), 'duckmap-sweep-'))
  try {
    const deadStale = join(base, 'proc-999991-aabbccdd')
    const deadRecent = join(base, 'proc-999992-eeff0011')
    const aliveStale = join(base, `proc-${process.pid}-11223344`)
    const unrelated = join(base, 'keep-me-forever')
    for (const d of [deadStale, deadRecent, aliveStale, unrelated]) {
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'marker.txt'), 'ok', 'utf8')
    }
    const oldDate = new Date(Date.now() - 20 * 60_000)
    utimesSync(deadStale, oldDate, oldDate)
    utimesSync(aliveStale, oldDate, oldDate)
    utimesSync(unrelated, oldDate, oldDate)

    assert.equal(parseProcInstancePid('proc-999991-aabbccdd'), 999991)
    assert.equal(parseProcInstancePid('keep-me-forever'), null)
    assert.equal(isProcessAlive(process.pid), true)

    const removed = await sweepDeadProcTempDirs(base, {
      graceMs: 5 * 60_000,
      isAlive: (pid) => pid === process.pid,
    })

    assert.deepEqual(removed, ['proc-999991-aabbccdd'])
    assert.equal(existsSync(deadStale), false)
    assert.equal(existsSync(deadRecent), true, 'Recent dead-PID dir within grace window must be kept')
    assert.equal(existsSync(aliveStale), true, 'Alive PID dir must never be deleted')
    assert.equal(existsSync(unrelated), true, 'Unrelated dir must never be deleted')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('strictSessionId guard, /webgis/health, SSE state/session_closed lifecycle, and temp-dir cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-strict-'))
  const runtime = createStandaloneRuntime({ dataDir: dir, workdir: dir })
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime,
    strictSessionId: 'sess-alpha',
  })

  try {
    // 1. /webgis/health is read-only and does not lazily create session buckets
    const health0 = await (await fetch(`${srv.url}/webgis/health`)).json()
    assert.equal(health0.ok, true)
    assert.equal(health0.pid, process.pid)
    assert.equal(health0.instanceId, srv.app.instanceId)
    assert.equal(health0.sessionId, 'sess-alpha')
    assert.equal(health0.activeSessions, 0)

    // 2. Mismatched sessionId is rejected with 404 SESSION_MISMATCH and creates no bucket
    const mismatchResp = await fetch(`${srv.url}/webgis/state?session=sess-intruder`)
    assert.equal(mismatchResp.status, 404)
    const mismatchJson = await mismatchResp.json()
    assert.equal(mismatchJson.code, 'SESSION_MISMATCH')
    const healthAfterMismatch = await (await fetch(`${srv.url}/webgis/health`)).json()
    assert.equal(healthAfterMismatch.activeSessions, 0)

    // 3. Connect SSE for sess-alpha -> receive `event: ready` then `event: state` on tool mutation
    const sseController = new AbortController()
    const sseResp = await fetch(`${srv.url}/webgis/events?session=sess-alpha`, {
      signal: sseController.signal,
    })
    assert.equal(sseResp.status, 200)
    const reader = sseResp.body.getReader()
    const decoder = new TextDecoder()
    let sseBuffer = ''

    const readUntil = async (needle, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs
      while (!sseBuffer.includes(needle)) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for SSE chunk containing "${needle}". Got:\n${sseBuffer}`)
        }
        const { value, done } = await reader.read()
        if (done) break
        if (value) sseBuffer += decoder.decode(value, { stream: true })
      }
      return sseBuffer
    }

    await readUntil('event: ready')
    assert.match(sseBuffer, new RegExp(srv.app.instanceId))

    // Trigger state mutation via tool + bumpActivateGis
    const createPoint = srv.app.tools.get('webgis_create_point')
    const res = await createPoint.execute(
      { name: 'Alpha Point', coordinates: [121.5, 31.2] },
      { agent: { id: 'sess-alpha' } },
    )
    assert.equal(res.ok, true)
    srv.app.routeApi.bumpActivateGis('sess-alpha')

    await readUntil('event: state')
    assert.match(sseBuffer, /"layersRev":\s*1/)

    // 4. /webgis/status only exposes strictSessionId, never leaks foreign sessions
    srv.app.routeApi.activateGisSessions.set('sess-foreign', 99)
    const statusJson = await (await fetch(`${srv.url}/webgis/status?session=sess-alpha`)).json()
    assert.equal(statusJson.enabled, true)
    assert.equal(statusJson.instanceId, srv.app.instanceId)
    assert.ok(statusJson.activateGis['sess-alpha'] >= 1)
    assert.equal(statusJson.activateGis['sess-foreign'], undefined)

    // 5. /webgis/state exposes instanceId and layersRev
    const stateJson = await (await fetch(`${srv.url}/webgis/state?session=sess-alpha`)).json()
    assert.equal(stateJson.instanceId, srv.app.instanceId)
    assert.equal(stateJson.layersRev, 1)

    // 6. Disposing the session emits `event: session_closed` and ends the SSE stream cleanly
    srv.app.disposeSession('sess-alpha')
    await readUntil('event: session_closed')
    assert.match(sseBuffer, /"reason":"disposed"/)
    sseController.abort()
  } finally {
    const procTmp = srv.app.procTempRoot
    await srv.close()
    assert.equal(existsSync(procTmp), false, 'Process temp root must be cleaned on server close')
    rmSync(dir, { recursive: true, force: true })
  }
})
