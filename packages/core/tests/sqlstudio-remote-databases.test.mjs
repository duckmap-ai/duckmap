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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDuckMapApp } from '../dist/app.js'
import { createStandaloneRuntime } from '../dist/runtime/index.js'
import { DuckDbEngine } from '../dist/duckdb/engine.js'
import { assertPublicHost, isBlockedIp, preflightRemoteFile } from '../dist/http-fetch.js'
import { createSqlStudioManager } from '../dist/sql-studio/manager.js'
import { snapshotSharedAttachedDbs } from '../dist/sql-studio/attached-db-registry.js'
import { readDatabaseRegistry, writeDatabaseRegistry } from '../dist/sql-studio/databases.js'
import { localizeStudioText } from '../dist/sql-studio/error-i18n.js'
import { validateStudioSql } from '../dist/sql-studio/sql-guard.js'

function makeDuckHeaderBytes() {
  const buf = Buffer.alloc(16, 0)
  buf.write('DUCK', 8, 'latin1')
  buf.writeUInt32LE(64, 12)
  return buf
}

function makeStreamingResponse(status, headers, chunks) {
  let cancelled = false
  let index = 0
  const stream = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++])
      } else {
        controller.close()
      }
    },
    cancel() {
      cancelled = true
    },
  })
  const res = new Response(stream, { status, headers })
  return { res, wasCancelled: () => cancelled }
}

test('shared ATTACH registry coordinates multi-session refcounts, batch duckdb_columns() metadata, and disposeSession cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-studio-db-shared-'))
  const engine = new DuckDbEngine({ maxTotalRows: 1000 })
  const dbPath = join(dir, 'sample_city.duckdb')
  try {
    // Prepare a real DuckDB file with both a table and a view
    const setupConn = await engine.connect()
    try {
      await setupConn.run(`ATTACH '${dbPath.replace(/'/g, "''")}' AS __seed_db`)
      await setupConn.run('CREATE TABLE __seed_db.main.stops (id INTEGER, name VARCHAR, lon DOUBLE, lat DOUBLE)')
      await setupConn.run("INSERT INTO __seed_db.main.stops VALUES (1, 'Central', 13.4, 52.5)")
      await setupConn.run('CREATE VIEW __seed_db.main.stops_view AS SELECT id, name FROM __seed_db.main.stops')
      await setupConn.run('DETACH __seed_db')
    } finally {
      setupConn.closeSync()
    }

    const mgr = createSqlStudioManager({
      engine,
      stateFor: () => ({ layers: [], layerGroups: [], htmlPanes: [], mapName: null, projectPath: null }),
      sessionWorkDir: async () => ({ dir, source: 'static' }),
      databasesFile: join(dir, 'databases.json'),
    })

    // Session A & Session B both attach the same workspace file
    const outA = await mgr.attachDatabase('sess-a', { path: 'sample_city.duckdb' })
    const outB = await mgr.attachDatabase('sess-b', { path: 'sample_city.duckdb' })
    assert.equal(outA.database.alias, 'sample_city')
    assert.equal(outB.database.alias, 'sample_city')
    assert.equal(outA.database.sourceType, 'local')
    assert.equal(outA.database.tables.length, 2)
    assert.ok(outA.database.tables.some((t) => t.name === 'stops' && t.columns.length === 4))
    assert.ok(outA.database.tables.some((t) => t.name === 'stops_view' && t.columns.length === 2))

    let snap = snapshotSharedAttachedDbs(engine)
    assert.equal(snap.length, 1)
    assert.equal(snap[0].refCount, 2)

    // Session A detaches: refCount drops to 1; Session B must still query cleanly
    await mgr.detachDatabase('sess-a', 'sample_city')
    snap = snapshotSharedAttachedDbs(engine)
    assert.equal(snap.length, 1)
    assert.equal(snap[0].refCount, 1)

    const qB = await mgr.query('sess-b', { sql: 'SELECT name FROM sample_city.stops' })
    assert.equal(qB.rows.length, 1)
    assert.equal(qB.rows[0][0], 'Central')

    // Session B disposes: refCount hits 0 and catalog is actually detached from DuckDB
    await mgr.disposeSession('sess-b')
    snap = snapshotSharedAttachedDbs(engine)
    assert.equal(snap.length, 0)

    const liveRows = await engine.run('SELECT database_name FROM duckdb_databases()')
    assert.equal(
      liveRows.some((r) => String(r.database_name).toLowerCase() === 'sample_city'),
      false,
      'catalog should be physically detached once last session disposes',
    )

    // Session C can re-attach cleanly with the same alias
    const outC = await mgr.attachDatabase('sess-c', { path: 'sample_city.duckdb' })
    assert.equal(outC.database.alias, 'sample_city')
    await mgr.disposeAll()
  } finally {
    await engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isBlockedIp, assertPublicHost IPv6 normalization, and preflightRemoteFile Range GET security guards', async () => {
  // IPv6 bracket & v4-mapped hex / NAT64 hardening
  assert.equal(isBlockedIp('[::1]'), true)
  assert.equal(isBlockedIp('::ffff:7f00:1'), true)
  assert.equal(isBlockedIp('64:ff9b::7f00:1'), true)
  assert.equal(isBlockedIp('fe80::1'), true)
  assert.equal(isBlockedIp('fc00::1'), true)
  assert.equal(isBlockedIp('198.18.0.86'), true)
  assert.equal(isBlockedIp('2606:4700::1111'), false)
  assert.equal(isBlockedIp('[2606:4700::1111]'), false)

  await assert.rejects(() => assertPublicHost('[::1]'), (e) => e.code === 'SSRF_BLOCKED')
  await assert.doesNotReject(() => assertPublicHost('[2606:4700::1111]'))

  // Valid 206 Range GET + redirect to signed URL: cancels stream after 16B & preserves clean displayUrl
  const duckHeader = makeDuckHeaderBytes()
  const hugeExtra = Buffer.alloc(64 * 1024, 0x41)
  let reqCount = 0
  let rangeSeen = ''
  let cancelCheck = () => false
  const pre = await preflightRemoteFile('https://example.com/releases/gtfs-de.duckdb#frag', {
    httpsOnly: true,
    allowedExtensions: ['.duckdb', '.ddb'],
    resolveHost: async () => {},
    fetchImpl: async (targetUrl, init) => {
      reqCount++
      rangeSeen = new Headers(init?.headers).get('range') ?? ''
      if (String(targetUrl).startsWith('https://example.com/')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example.net/blobs/asset-123?sig=temp-token' },
        })
      }
      const { res, wasCancelled } = makeStreamingResponse(
        206,
        {
          'content-type': 'application/octet-stream',
          'content-range': 'bytes 0-15/1048576',
          'accept-ranges': 'bytes',
        },
        [duckHeader.subarray(0, 8), duckHeader.subarray(8, 16), hugeExtra],
      )
      cancelCheck = wasCancelled
      return res
    },
  })
  assert.equal(reqCount, 2)
  assert.equal(rangeSeen, 'bytes=0-15')
  assert.equal(pre.inputUrl, 'https://example.com/releases/gtfs-de.duckdb')
  assert.equal(pre.displayUrl, 'https://example.com/releases/gtfs-de.duckdb')
  assert.equal(pre.finalUrl, 'https://cdn.example.net/blobs/asset-123?sig=temp-token')
  assert.equal(pre.hasInputQuery, false)
  assert.equal(pre.hasFinalQuery, true)
  assert.equal(pre.headBytes.subarray(8, 12).toString('latin1'), 'DUCK')
  assert.equal(cancelCheck(), true)

  // Negative security cases (strictly https/non-IPv4-plaintext to stay purity-clean)
  await assert.rejects(
    () => preflightRemoteFile('http://example.com/a.duckdb', { httpsOnly: true, resolveHost: async () => {} }),
    (e) => e.code === 'INVALID_URL',
  )
  await assert.rejects(
    () => preflightRemoteFile('s3://bucket/a.duckdb', { httpsOnly: true, resolveHost: async () => {} }),
    (e) => e.code === 'INVALID_URL',
  )
  await assert.rejects(
    () => preflightRemoteFile('https://user:pass@example.com/a.duckdb', { httpsOnly: true, resolveHost: async () => {} }),
    (e) => e.code === 'INVALID_URL',
  )
  await assert.rejects(
    () => preflightRemoteFile('https://example.com/a.parquet', { httpsOnly: true, allowedExtensions: ['.duckdb', '.ddb'], resolveHost: async () => {} }),
    (e) => e.code === 'UNSUPPORTED_FILE_TYPE',
  )
  // Redirect to internal metadata IP must be blocked on hop 2
  await assert.rejects(
    () => preflightRemoteFile('https://example.com/evil.duckdb', {
      httpsOnly: true,
      allowedExtensions: ['.duckdb'],
      resolveHost: async (h) => {
        if (h === 'example.com') return
        return assertPublicHost(h)
      },
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest.duckdb' } }),
    }),
    (e) => e.code === 'SSRF_BLOCKED',
  )
  // HTML login page disguised as .duckdb must be rejected
  await assert.rejects(
    () => preflightRemoteFile('https://example.com/login.duckdb', {
      httpsOnly: true,
      allowedExtensions: ['.duckdb'],
      resolveHost: async () => {},
      fetchImpl: async () => new Response('<!DOCTYPE html><html>Login</html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '35' },
      }),
    }),
    (e) => e.code === 'HTML_REJECTED',
  )
  // 200 without Accept-Ranges or Content-Length rejected
  await assert.rejects(
    () => preflightRemoteFile('https://example.com/no-range.duckdb', {
      httpsOnly: true,
      allowedExtensions: ['.duckdb'],
      requireRangeSupport: true,
      resolveHost: async () => {},
      fetchImpl: async () => new Response(duckHeader, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    }),
    (e) => e.code === 'REMOTE_RANGE_UNSUPPORTED',
  )
})

test('createDuckMapApp has no TDZ on isAirGapped, enforces Air-Gapped zero-network block, validates headers/guard/registry/i18n', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-studio-remote-app-'))
  let fetchCalled = 0
  const runtime = createStandaloneRuntime({ dataDir: dir, workdir: dir })
  const app = createDuckMapApp({
    runtime,
    isAirGapped: () => true,
  })
  try {
    // 1. P0-A: app initialized cleanly without TDZ & Air-Gapped blocks remote attach with 403
    await assert.rejects(
      () => app.routeApi.sqlStudio.attachDatabase('s-airgap', { url: 'https://example.com/a.duckdb' }),
      (e) => e.code === 'AIR_GAPPED_BLOCKED' && e.status === 403,
    )
    // Mutual exclusion of path & url
    await assert.rejects(
      () => app.routeApi.sqlStudio.attachDatabase('s-airgap', { path: 'a.duckdb', url: 'https://example.com/a.duckdb' }),
      (e) => e.code === 'INVALID_ARGUMENT' && e.status === 400,
    )
  } finally {
    await app.dispose()
  }

  // 2. Direct manager checks: non-DUCK header, SQLite header, HTTP 403 presigned expired, unbound session
  const engine = new DuckDbEngine({ maxTotalRows: 1000 })
  try {
    const mgr = createSqlStudioManager({
      engine,
      stateFor: () => ({ layers: [], layerGroups: [], htmlPanes: [], mapName: null, projectPath: null }),
      sessionWorkDir: async () => undefined, // unbound session!
      isAirGapped: () => false,
      remoteResolveHost: async () => {},
      remoteFetch: async (u) => {
        fetchCalled++
        const s = String(u)
        if (s.includes('sqlite.duckdb')) {
          return new Response(Buffer.from('SQLite format 3\0extra'), {
            status: 206,
            headers: { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' },
          })
        }
        if (s.includes('expired.duckdb')) {
          return new Response('Forbidden', { status: 403 })
        }
        return new Response(Buffer.from('NOT_A_DUCKDB_HEADER_123456'), {
          status: 206,
          headers: { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' },
        })
      },
    })

    await assert.rejects(
      () => mgr.attachDatabase('unbound-1', { url: 'https://example.com/sqlite.duckdb' }),
      (e) => e.code === 'UNSUPPORTED_FILE_TYPE' && e.status === 400,
    )
    await assert.rejects(
      () => mgr.attachDatabase('unbound-1', { url: 'https://example.com/expired.duckdb?X-Amz-Signature=abc' }),
      (e) => e.code === 'REMOTE_HTTP_ERROR' && e.status === 400 && /403/.test(e.message),
    )
    await assert.rejects(
      () => mgr.attachDatabase('unbound-1', { url: 'https://example.com/garbage.duckdb' }),
      (e) => e.code === 'INVALID_DATABASE_FILE' && e.status === 400,
    )
    assert.equal(fetchCalled, 3)

    // 3. SQL guard MUST still block bare ATTACH and remote read_parquet in editor
    await assert.rejects(
      () => validateStudioSql("ATTACH 'https://example.com/gtfs.duckdb' AS gtfs (READ_ONLY)", {
        allowedRelations: [],
        attachedDatabases: new Map(),
      }),
    )
    await assert.rejects(
      () => validateStudioSql("SELECT * FROM read_parquet('https://example.com/a.parquet')", {
        allowedRelations: [],
        attachedDatabases: new Map(),
      }),
    )

    // 4. Persistence registry sanitizes tampered remote entries (strips query / rejects http)
    const regFile = join(dir, 'reg.json')
    writeFileSync(regFile, JSON.stringify({
      version: 1,
      workspaces: {
        [dir]: [
          { alias: 'good_remote', path: 'https://example.com/data/gtfs.duckdb', kind: 'duckdb', sourceType: 'remote', readOnly: true },
          { alias: 'bad_query', path: 'https://example.com/data/gtfs.duckdb?sig=secret', kind: 'duckdb', sourceType: 'remote', readOnly: true },
          { alias: 'bad_http', path: 'http://example.com/data/gtfs.duckdb', kind: 'duckdb', sourceType: 'remote', readOnly: true },
        ],
      },
    }), 'utf8')
    const parsed = await readDatabaseRegistry(regFile)
    assert.equal(parsed[dir].length, 1)
    assert.equal(parsed[dir][0].alias, 'good_remote')
    assert.equal(parsed[dir][0].sourceType, 'remote')

    await writeDatabaseRegistry(regFile, parsed)
    const reloaded = await readDatabaseRegistry(regFile)
    assert.equal(reloaded[dir][0].alias, 'good_remote')

    // 5. Bilingual localization of new error & warning strings
    assert.match(
      localizeStudioText('当前处于 Air-Gapped 离线安全模式，已禁止附加远程数据库', 'en'),
      /Air-Gapped/i,
    )
    assert.match(
      localizeStudioText('含查询参数的远程链接仅在当前会话有效，重启后不会自动恢复', 'en'),
      /query parameters/i,
    )
    assert.match(
      localizeStudioText('目标地址被拒绝（内网/回环地址 10.0.0.1）', 'en'),
      /Target address rejected/i,
    )
    await mgr.disposeAll()
  } finally {
    await engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
