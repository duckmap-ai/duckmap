import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { DaemonClient, readDaemonDiscovery } from '../dist/daemon-client.js'
import {
  formatCliOutput,
  isHttpUrl,
  sanitizeExportStem,
  unwrapToolContent,
} from '../dist/cli-format.js'

const execFileAsync = promisify(execFile)
const CLI_PATH = fileURLToPath(new URL('../dist/duckmap-cli.js', import.meta.url))

async function runCli(args, opts = {}) {
  try {
    const res = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      timeout: 30_000,
    })
    return { code: 0, stdout: res.stdout, stderr: res.stderr }
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : '',
    }
  }
}

async function stopDaemonInDir(dataDir) {
  const disc = await readDaemonDiscovery(dataDir)
  if (!disc) return
  try {
    process.kill(disc.pid, 'SIGTERM')
  } catch {
    return
  }
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    try {
      process.kill(disc.pid, 0)
    } catch {
      return
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  try {
    process.kill(disc.pid, 'SIGKILL')
  } catch {
    // ignore
  }
}

test('cli-format helpers unwrap tool responses and render markdown tables cleanly', () => {
  assert.equal(isHttpUrl('https://example.com/a.geojson'), true)
  assert.equal(isHttpUrl('./data.csv'), false)
  assert.equal(sanitizeExportStem('Layer 1 / Test!'), 'Layer_1_Test')

  const okRes = unwrapToolContent({
    ok: true,
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, layerId: 'l1' }) }],
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.data.layerId, 'l1')

  const errRes = unwrapToolContent({
    ok: true,
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, message: 'bad sql' }) }],
  })
  assert.equal(errRes.ok, false)
  assert.equal(errRes.isError, true)

  const mdLayers = formatCliOutput(
    {
      workbenchUrl: 'http://127.0.0.1:18920/?session=s1',
      layers: [{ id: 'l1', name: 'Points|A', geometryType: 'Point', featureCount: 3, visible: true }],
    },
    'md',
  )
  assert.match(mdLayers, /\| id \| name \|/)
  assert.match(mdLayers, /Points\\\|A/)

  const mdRows = formatCliOutput(
    {
      rowCount: 1,
      columns: ['city', 'c'],
      rows: [{ city: 'Singapore', c: 2 }],
    },
    'md',
  )
  assert.match(mdRows, /rows: 1/)
  assert.match(mdRows, /\| Singapore \| 2 \|/)
})

test('duckmap CLI skill and no-daemon status behavior', async () => {
  const skillRes = await runCli(['skill'])
  assert.equal(skillRes.code, 0)
  assert.match(skillRes.stdout, /duckmap --help/)
  assert.match(skillRes.stdout, /duckmap inspect/)
  assert.match(skillRes.stdout, /duckmap export csv\|geojson/)
  assert.doesNotMatch(skillRes.stdout, /parquet/i)

  const tempRoot = mkdtempSync(join(tmpdir(), 'duckmap-cli-nod-'))
  try {
    const statusRes = await runCli(['status', '--data-dir', tempRoot])
    assert.equal(statusRes.code, 1)
    const parsed = JSON.parse(statusRes.stdout)
    assert.equal(parsed.ok, false)
    assert.equal(parsed.code, 'DAEMON_UNAVAILABLE')
    assert.equal(await readDaemonDiscovery(tempRoot), null)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('duckmap CLI end-to-end workflow over unchanged daemon (sticky session, lease release, workspace export)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-cli-e2e-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'project')
  const csvPath = join(workDir, 'sites.csv')
  rmSync(workDir, { recursive: true, force: true })
  const { mkdirSync } = await import('node:fs')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(
    csvPath,
    'name,city,lng,lat\nMarina,Singapore,103.860,1.283\nSentosa,Singapore,103.827,1.249\nOrchard,Singapore,103.831,1.304\n',
    'utf8',
  )

  const env = { DUCKMAP_DATA_DIR: dataDir, DUCKMAP_NO_OPEN: '1', DUCKMAP_AUTO_OPEN: '0' }
  try {
    // 1. open --state auto-starts daemon & returns workbench URL + workspace
    const openRes = await runCli(['open', '--state', '--workdir', workDir], { cwd: workDir, env })
    assert.equal(openRes.code, 0, `open failed: ${openRes.stdout} ${openRes.stderr}`)
    const openJson = JSON.parse(openRes.stdout)
    assert.equal(openJson.ok, true)
    assert.match(openJson.workbenchUrl, /^http:\/\/127\.0\.0\.1:\d+\/\?session=/)
    const sessionId = openJson.sessionId
    assert.ok(sessionId)

    // Lease must already be released after CLI command exits
    const disc = await readDaemonDiscovery(dataDir)
    assert.ok(disc)
    const client = new DaemonClient(disc)
    const listed = await client.list()
    const matchSession = listed.body.sessions.find((s) => s.id === sessionId)
    assert.ok(matchSession)
    assert.equal(matchSession.leased, false)

    // 2. status (now healthy)
    const statusRes = await runCli(['status'], { cwd: workDir, env })
    assert.equal(statusRes.code, 0)
    const statusJson = JSON.parse(statusRes.stdout)
    assert.equal(statusJson.ok, true)
    assert.equal(statusJson.instanceId, disc.instanceId)

    // 3. inspect (JSON & Markdown)
    const inspectRes = await runCli(['inspect', 'sites.csv'], { cwd: workDir, env })
    assert.equal(inspectRes.code, 0, `inspect failed: ${inspectRes.stdout}`)
    const inspectJson = JSON.parse(inspectRes.stdout)
    assert.equal(inspectJson.ok, true)
    assert.equal(inspectJson.rowCount, 3)

    const inspectMd = await runCli(['inspect', 'sites.csv', '--format', 'md'], { cwd: workDir, env })
    assert.equal(inspectMd.code, 0)
    assert.match(inspectMd.stdout, /rows: 3/)

    // 4. load (--limit 2 keeps the full DuckDB table for SQL over all 3 rows) -> layers reuses same sticky session
    const loadRes = await runCli(['load', 'sites.csv', '--limit', '2'], { cwd: workDir, env })
    assert.equal(loadRes.code, 0, `load failed: ${loadRes.stdout}`)
    const loadJson = JSON.parse(loadRes.stdout)
    assert.equal(loadJson.ok, true)
    assert.ok(loadJson.layerId)
    const layerId = loadJson.layerId

    const layersRes = await runCli(['layers'], { cwd: workDir, env })
    assert.equal(layersRes.code, 0)
    const layersJson = JSON.parse(layersRes.stdout)
    assert.equal(layersJson.layers.length, 1)
    assert.equal(layersJson.layers[0].id, layerId)

    // 5. sql aggregation against __layer__
    const sqlRes = await runCli(
      ['sql', 'SELECT city, count(*) AS c FROM __layer__ GROUP BY city', '--layer', layerId, '--format', 'md'],
      { cwd: workDir, env },
    )
    assert.equal(sqlRes.code, 0, `sql failed: ${sqlRes.stdout}`)
    assert.match(sqlRes.stdout, /Singapore/)
    assert.match(sqlRes.stdout, /\| 3 \|/)

    // 6. export csv without --path saves into <workspace>/maps/<layerId>.csv
    const expCsvRes = await runCli(['export', 'csv', '--layer', layerId], { cwd: workDir, env })
    assert.equal(expCsvRes.code, 0, `export csv failed: ${expCsvRes.stdout}`)
    const expCsvJson = JSON.parse(expCsvRes.stdout)
    assert.equal(expCsvJson.ok, true)
    assert.equal(realpathSync(expCsvJson.path).startsWith(realpathSync(join(workDir, 'maps'))), true, `expected maps/ path, got ${expCsvJson.path}`)
    assert.ok(existsSync(expCsvJson.path))
    assert.match(readFileSync(expCsvJson.path, 'utf8'), /Marina/)

    // 7. export dmap project
    const dmapOut = join(workDir, 'maps', 'cli-test.dmap')
    const expDmapRes = await runCli(['export', 'dmap', '--path', dmapOut, '--name', 'CLI Test'], { cwd: workDir, env })
    assert.equal(expDmapRes.code, 0, `export dmap failed: ${expDmapRes.stdout}`)
    assert.ok(existsSync(dmapOut))

    // 8. unsupported export format fails honestly with exit code 1
    const badExpRes = await runCli(['export', 'parquet', '--layer', layerId], { cwd: workDir, env })
    assert.equal(badExpRes.code, 1)
    const badExpJson = JSON.parse(badExpRes.stdout)
    assert.equal(badExpJson.code, 'UNSUPPORTED_EXPORT_FORMAT')

    // 9. tools catalog (daemon lite = 11 core tools, full > 60) & direct call
    const liteToolsRes = await runCli(['tools', '--profile', 'lite'], { cwd: workDir, env })
    assert.equal(liteToolsRes.code, 0)
    assert.equal(JSON.parse(liteToolsRes.stdout).tools.length, 11)

    const fullToolsRes = await runCli(['tools'], { cwd: workDir, env })
    assert.equal(fullToolsRes.code, 0)
    assert.ok(JSON.parse(fullToolsRes.stdout).tools.length > 60)

    const callRes = await runCli(['call', 'webgis_list_layers'], { cwd: workDir, env })
    assert.equal(callRes.code, 0)
    assert.equal(JSON.parse(callRes.stdout).layers.length, 1)
  } finally {
    await stopDaemonInDir(dataDir)
    rmSync(root, { recursive: true, force: true })
  }
})
