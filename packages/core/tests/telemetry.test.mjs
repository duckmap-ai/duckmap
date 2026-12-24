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
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createDefaultTelemetryContextResolver,
  DUCKMAP_CORE_VERSION,
  MAX_LOCALE_LEN,
  sanitizeLocale,
  TelemetryEngine,
} from '../dist/index.js'

const LOCALE_RE = /^[a-zA-Z0-9_-]{1,16}$/

function makeTestEngine(dir, configFile, overrides = {}) {
  const probeState = { calls: 0 }
  const provider = {
    platform: () => 'linux',
    arch: () => 'x64',
    homedir: () => '/home/telemetry-test',
    totalmem: () => 16 * 1024 ** 3,
    cpus: () => [{ model: 'Telemetry Test CPU' }],
    networkInterfaces: () => ({}),
    probeMachineId: async () => {
      probeState.calls += 1
      return 'machine-id-for-telemetry-test'
    },
    randomHex: (bytes) => 'ab'.repeat(bytes),
  }
  const engine = new TelemetryEngine({
    configFile,
    walFile: join(dir, 'telemetry-queue.jsonl'),
    feedbackWalFile: join(dir, 'feedback-queue.jsonl'),
    env: {},
    identityEnvProvider: provider,
    fetchImpl: async () => {
      throw new Error('network disabled in telemetry tests')
    },
    now: () => 1_700_000_000_000,
    ...overrides,
  })
  return { engine, probeState }
}

function makeStoredConfig(overrides = {}) {
  return {
    enabled: false,
    consentStatus: 'declined',
    consentVersion: '2.0',
    uid: null,
    uidAlgoVersion: 1,
    uidSource: null,
    resetEpoch: 0,
    sessionSalt: null,
    deletionSecret: null,
    deletionTokenSynced: false,
    noticeAcknowledgedVersion: null,
    updatedAt: 123,
    ...overrides,
  }
}

test('getConfigView returns supportId null without deriving or persisting an identity on read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-telemetry-test-'))
  try {
    const configFile = join(dir, 'telemetry.json')
    const { engine, probeState } = makeTestEngine(dir, configFile)
    try {
      // No persisted config yet: reading the view must stay null with zero probing and zero writes.
      const view = engine.getConfigView()
      assert.equal(view.supportId, null)
      assert.equal(view.uidPreview, null)
      assert.equal(view.hasLocalIdentity, false)
      assert.equal(probeState.calls, 0)
      assert.equal(engine.getConfigView().supportId, null)
      assert.equal(probeState.calls, 0)
      await assert.rejects(() => readFile(configFile, 'utf8'))
    } finally {
      await engine.dispose()
    }
    // Disposing without ever opting in / deriving identity still must not create or persist a uid.
    assert.equal(probeState.calls, 0)
    await assert.rejects(() => readFile(configFile, 'utf8'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('getConfigView keeps supportId null for disabled config without a uid and performs no disk writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-telemetry-test-'))
  try {
    const configFile = join(dir, 'telemetry.json')
    const original = JSON.stringify(makeStoredConfig(), null, 2)
    await writeFile(configFile, original, 'utf8')
    const { engine, probeState } = makeTestEngine(dir, configFile)
    try {
      await engine.init()
      const view = engine.getConfigView()
      assert.equal(view.supportId, null)
      assert.equal(view.uidPreview, null)
      assert.equal(view.hasLocalIdentity, false)
      assert.equal(probeState.calls, 0)
      const after = await readFile(configFile, 'utf8')
      assert.equal(after, original)
      assert.equal(JSON.parse(after).uid, null)
      assert.equal(probeState.calls, 0)
    } finally {
      await engine.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('getConfigView returns the full persisted 64-hex supportId once a valid uid exists', async () => {
  const uid = 'a1b2c3d4'.repeat(8)
  assert.match(uid, /^[a-f0-9]{64}$/)
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-telemetry-test-'))
  try {
    const configFile = join(dir, 'telemetry.json')
    await writeFile(
      configFile,
      JSON.stringify(
        makeStoredConfig({
          uid,
          uidSource: 'machine-id',
          sessionSalt: 'b'.repeat(64),
          deletionSecret: 'c'.repeat(64),
        }),
      ),
      'utf8',
    )
    const { engine, probeState } = makeTestEngine(dir, configFile)
    try {
      await engine.init()
      const view = engine.getConfigView()
      assert.equal(view.supportId, uid)
      assert.match(view.supportId, /^[a-f0-9]{64}$/)
      assert.equal(view.uidPreview, `${uid.slice(0, 8)}…${uid.slice(-4)}`)
      assert.equal(view.hasLocalIdentity, true)
      assert.equal(probeState.calls, 0)
    } finally {
      await engine.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('supportId appears after opt-in derives an identity and matches the persisted uid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-telemetry-test-'))
  try {
    const configFile = join(dir, 'telemetry.json')
    await writeFile(configFile, JSON.stringify(makeStoredConfig()), 'utf8')
    const { engine, probeState } = makeTestEngine(dir, configFile)
    try {
      await engine.init()
      assert.equal(engine.getConfigView().supportId, null)
      assert.equal(probeState.calls, 0)

      const granted = await engine.setConsent(true, 'granted')
      assert.match(granted.supportId ?? '', /^[a-f0-9]{64}$/)
      assert.equal(granted.supportId, engine.getDebugStats().uid)
      assert.equal(granted.uidPreview, `${granted.supportId.slice(0, 8)}…${granted.supportId.slice(-4)}`)
      const disk = JSON.parse(await readFile(configFile, 'utf8'))
      assert.equal(disk.uid, granted.supportId)
    } finally {
      await engine.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('getConfigView returns supportId null when the persisted uid is not exactly 64 lowercase hex chars', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duckmap-telemetry-test-'))
  try {
    const configFile = join(dir, 'telemetry.json')
    await writeFile(configFile, JSON.stringify(makeStoredConfig({ uid: 'A'.repeat(64) })), 'utf8')
    const { engine } = makeTestEngine(dir, configFile)
    try {
      await engine.init()
      const view = engine.getConfigView()
      assert.equal(view.supportId, null)
      assert.equal(view.uidPreview, null)
      assert.equal(view.hasLocalIdentity, false)
    } finally {
      await engine.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sanitizeLocale keeps normal locales and normalizes header/encoding suffixes', () => {
  assert.equal(MAX_LOCALE_LEN, 16)
  for (const value of ['zh-CN', 'en-US', 'zh', 'en', 'unknown']) {
    assert.equal(sanitizeLocale(value), value)
    assert.match(sanitizeLocale(value), LOCALE_RE)
  }

  assert.equal(sanitizeLocale('zh-CN,zh;q=0.9'), 'zh-CN')
  assert.equal(sanitizeLocale('en-US;q=0.9'), 'en-US')
  assert.equal(sanitizeLocale('en_US.UTF-8'), 'en_US')
  assert.match(sanitizeLocale('zh-CN,zh;q=0.9'), LOCALE_RE)
  assert.match(sanitizeLocale('en-US;q=0.9'), LOCALE_RE)
  assert.match(sanitizeLocale('en_US.UTF-8'), LOCALE_RE)
})

test('sanitizeLocale rejects invalid, wildcard, blank and non-string input', () => {
  for (const value of ['*', '', '   ', null, undefined, '!!!']) {
    assert.equal(sanitizeLocale(value), 'unknown')
    assert.match(sanitizeLocale(value), LOCALE_RE)
  }
  assert.equal(sanitizeLocale('*', 'en'), 'en')
})

test('sanitizeLocale truncates long / BCP-47 extension tags safely', () => {
  const long = sanitizeLocale('en-US-u-ca-gregory')
  assert.equal(long, 'en-US-u-ca-grego')
  assert.ok(long.length <= MAX_LOCALE_LEN)
  assert.match(long, LOCALE_RE)
  assert.ok(!/[-_]$/.test(long))

  // Truncation must not leave a trailing separator.
  const boundary = sanitizeLocale('abcdefghijklmno-pq')
  assert.equal(boundary, 'abcdefghijklmno')
  assert.match(boundary, LOCALE_RE)
  assert.ok(!/[-_]$/.test(boundary))

  // Leading/trailing separators are trimmed.
  assert.equal(sanitizeLocale('__en-US--'), 'en-US')
})

test('telemetry resolver sanitizes locale hints end-to-end via updateClientHint + getEnv', () => {
  const resolver = createDefaultTelemetryContextResolver()
  assert.equal(resolver.getEnv().locale, 'unknown')

  resolver.updateClientHint({ locale: 'zh-CN,zh;q=0.9' })
  assert.equal(resolver.getEnv().locale, 'zh-CN')

  resolver.updateClientHint({ locale: 'en_US.UTF-8' })
  assert.equal(resolver.getEnv().locale, 'en_US')

  resolver.updateClientHint({ locale: 'en-US;q=0.9' })
  assert.equal(resolver.getEnv().locale, 'en-US')

  resolver.updateClientHint({ locale: 'en-US-u-ca-gregory' })
  const envLocale = resolver.getEnv().locale
  assert.match(envLocale, LOCALE_RE)
  assert.ok(envLocale.length <= MAX_LOCALE_LEN)
  assert.ok(!/[-_]$/.test(envLocale))

  // Empty/omitted hints do not wipe the last valid locale; invalid values collapse to unknown.
  resolver.updateClientHint({ locale: '   ' })
  assert.equal(resolver.getEnv().locale, envLocale)
  resolver.updateClientHint({})
  assert.equal(resolver.getEnv().locale, envLocale)

  resolver.updateClientHint({ locale: '*' })
  assert.equal(resolver.getEnv().locale, 'unknown')
  assert.match(resolver.getEnv().locale, LOCALE_RE)
})

test('telemetry resolver defaults to standalone identity and reports core version', () => {
  const resolver = createDefaultTelemetryContextResolver()
  assert.equal(resolver.pluginVersion, DUCKMAP_CORE_VERSION)
  assert.deepEqual(resolver.getEnv(), {
    surface: 'standalone',
    host_name: 'standalone',
    host_version: 'unknown',
    dsh_version: 'unknown',
    plugin_version: DUCKMAP_CORE_VERSION,
    os: resolver.getEnv().os,
    arch: resolver.getEnv().arch,
    runtime: 'node-host',
    locale: 'unknown',
  })
})

test('telemetry resolver accepts MCP surface + clientInfo host identity updates with sanitization', () => {
  const resolver = createDefaultTelemetryContextResolver('0.4.0-test', { surface: 'mcp' })
  let env = resolver.getEnv()
  assert.equal(env.surface, 'mcp')
  assert.equal(env.host_name, 'unknown')
  assert.equal(env.host_version, 'unknown')
  assert.equal(env.plugin_version, '0.4.0-test')
  assert.equal(env.dsh_version, 'unknown')

  resolver.updateClientHint({ hostName: 'Claude Code', hostVersion: '2.3.4+build.7' })
  env = resolver.getEnv()
  assert.equal(env.host_name, 'Claude-Code')
  assert.equal(env.host_version, '2.3.4+build.7')

  // Empty hints must not wipe previously learned identity; unsafe chars are stripped.
  resolver.updateClientHint({ hostName: '   ', hostVersion: '<bad>1.0' })
  env = resolver.getEnv()
  assert.equal(env.host_name, 'Claude-Code')
  assert.equal(env.host_version, 'bad1.0')

  resolver.updateClientHint({ hostVersion: '   ' })
  assert.equal(resolver.getEnv().host_version, 'bad1.0')

  resolver.updateClientHint({ surface: 'dsh', hostName: 'dsh', hostVersion: '0.3.2', dshVersion: '0.3.2' })
  env = resolver.getEnv()
  assert.equal(env.surface, 'dsh')
  assert.equal(env.host_name, 'dsh')
  assert.equal(env.host_version, '0.3.2')
  assert.equal(env.dsh_version, '0.3.2')
})
