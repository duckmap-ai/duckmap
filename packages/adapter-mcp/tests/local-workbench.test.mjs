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
  resolveHostBrowserCapability,
  resolveMcpAutoOpen,
  resolveMcpBrowserOpenPolicy,
  startMcpWorkbench,
} from '../dist/local-workbench.js'

// 测试隔离：本文件默认强制禁用遥测，绝不向生产端点发送任何数据。
process.env.DUCKMAP_TELEMETRY_DISABLED = '1'

async function withAutoOpenEnv(value, fn) {
  const prev = process.env.DUCKMAP_AUTO_OPEN
  if (value === undefined) delete process.env.DUCKMAP_AUTO_OPEN
  else process.env.DUCKMAP_AUTO_OPEN = value
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.DUCKMAP_AUTO_OPEN
    else process.env.DUCKMAP_AUTO_OPEN = prev
  }
}

test('resolveMcpBrowserOpenPolicy resolves defaults, env values, and explicit overrides', () => {
  // Default: no activation auto-open, but explicit openInBrowser:true is still allowed.
  assert.deepEqual(resolveMcpBrowserOpenPolicy(undefined, {}), { autoOpen: false, systemBrowserAllowed: true })
  assert.deepEqual(resolveMcpBrowserOpenPolicy(undefined, { DUCKMAP_AUTO_OPEN: '' }), { autoOpen: false, systemBrowserAllowed: true })

  // Env false-ish values hard-disable both activation auto-open and explicit opens.
  for (const raw of ['0', 'false', 'no', 'off', ' OFF ']) {
    assert.deepEqual(
      resolveMcpBrowserOpenPolicy(undefined, { DUCKMAP_AUTO_OPEN: raw }),
      { autoOpen: false, systemBrowserAllowed: false },
      `env ${JSON.stringify(raw)} should hard-disable`,
    )
  }

  // Env true-ish values restore legacy first-map-action auto-open.
  for (const raw of ['1', 'true', 'yes', 'on', ' YES ']) {
    assert.deepEqual(
      resolveMcpBrowserOpenPolicy(undefined, { DUCKMAP_AUTO_OPEN: raw }),
      { autoOpen: true, systemBrowserAllowed: true },
      `env ${JSON.stringify(raw)} should enable auto-open`,
    )
  }

  // Explicit flag (CLI --open / --no-open) always wins over env.
  assert.deepEqual(resolveMcpBrowserOpenPolicy(true, { DUCKMAP_AUTO_OPEN: '0' }), { autoOpen: true, systemBrowserAllowed: true })
  assert.deepEqual(resolveMcpBrowserOpenPolicy(false, { DUCKMAP_AUTO_OPEN: '1' }), { autoOpen: false, systemBrowserAllowed: false })
  assert.deepEqual(resolveMcpBrowserOpenPolicy(false, {}), { autoOpen: false, systemBrowserAllowed: false })
  assert.deepEqual(resolveMcpBrowserOpenPolicy(true, {}), { autoOpen: true, systemBrowserAllowed: true })

  // Compat export mirrors policy.autoOpen (default false).
  assert.equal(resolveMcpAutoOpen(undefined, {}), false)
  assert.equal(resolveMcpAutoOpen(undefined, { DUCKMAP_AUTO_OPEN: '0' }), false)
  assert.equal(resolveMcpAutoOpen(undefined, { DUCKMAP_AUTO_OPEN: '1' }), true)
  assert.equal(resolveMcpAutoOpen(true, { DUCKMAP_AUTO_OPEN: '0' }), true)
})

test('resolveHostBrowserCapability honors explicit browser capability, legacy DSH host, and never infers from unknown hosts', () => {
  assert.deepEqual(
    resolveHostBrowserCapability({ browser: { managed: true, preferredSurface: 'embedded' } }),
    { managed: true, preferredSurface: 'embedded' },
  )
  // Explicit capability overrides legacy host inference even when host is dsh.
  assert.deepEqual(
    resolveHostBrowserCapability({ host: 'dsh', browser: { managed: false } }),
    { managed: false, preferredSurface: 'desktop' },
  )
  assert.deepEqual(
    resolveHostBrowserCapability({ host: 'dsh', browser: { managed: false, preferredSurface: 'embedded' } }),
    { managed: false, preferredSurface: 'embedded' },
  )
  // Legacy transition compatibility: host 'dsh' implies managed desktop.
  assert.deepEqual(resolveHostBrowserCapability({ host: 'dsh' }), { managed: true, preferredSurface: 'desktop' })
  assert.deepEqual(resolveHostBrowserCapability({ host: ' DSH ' }), { managed: true, preferredSurface: 'desktop' })
  // Invalid preferredSurface falls back to desktop.
  assert.deepEqual(
    resolveHostBrowserCapability({ browser: { managed: true, preferredSurface: 'sidebar' } }),
    { managed: true, preferredSurface: 'desktop' },
  )
  // Unknown host names and empty inputs are never treated as managed.
  assert.deepEqual(resolveHostBrowserCapability({ host: 'antigravity' }), { managed: false, preferredSurface: 'desktop' })
  assert.deepEqual(resolveHostBrowserCapability({ host: 'claude' }), { managed: false, preferredSurface: 'desktop' })
  assert.deepEqual(resolveHostBrowserCapability({ host: 'cursor' }), { managed: false, preferredSurface: 'desktop' })
  assert.deepEqual(resolveHostBrowserCapability({}), { managed: false, preferredSurface: 'desktop' })
  assert.deepEqual(resolveHostBrowserCapability(null), { managed: false, preferredSurface: 'desktop' })
  assert.deepEqual(resolveHostBrowserCapability(undefined), { managed: false, preferredSurface: 'desktop' })
})

test('default policy never auto-opens on activation, while explicit openBrowser is still allowed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-workbench-default-policy-'))
  const launched = []
  const browserLauncher = (url) => {
    launched.push(url)
    return true
  }

  try {
    await withAutoOpenEnv(undefined, async () => {
      const wb = await startMcpWorkbench({
        port: 0,
        workdir: root,
        dataDir: join(root, 'data'),
        sessionId: 'mcp-default-policy',
        browserLauncher,
      })
      try {
        assert.equal(wb.isSystemBrowserSuppressed(), false)
        assert.equal(wb.isSystemBrowserAllowed(), true)
        assert.deepEqual(wb.getHostBrowserCapability(), { managed: false, preferredSurface: 'desktop' })

        wb.server.app.routeApi.bumpActivateGis(wb.sessionId)
        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.deepEqual(launched, [], 'Activation must not launch the system browser by default')

        assert.equal(wb.openBrowser({ mode: 'desktop' }), true)
        assert.equal(launched.length, 1)
        assert.match(launched[0], /^http:\/\/127\.0\.0\.1:\d+\//)
      } finally {
        await wb.close()
      }
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('autoOpen:true standalone launches once on first activation and allows explicit openBrowser', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-workbench-autoopen-'))
  const launched = []
  const browserLauncher = (url) => {
    launched.push(url)
    return true
  }

  try {
    await withAutoOpenEnv(undefined, async () => {
      const wb = await startMcpWorkbench({
        port: 0,
        workdir: root,
        dataDir: join(root, 'data'),
        sessionId: 'mcp-autoopen',
        autoOpen: true,
        browserLauncher,
      })
      try {
        assert.equal(wb.isSystemBrowserSuppressed(), false)
        wb.server.app.routeApi.bumpActivateGis(wb.sessionId)
        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.equal(launched.length, 1)
        assert.doesNotMatch(launched[0], /embed=1/)

        // Subsequent activations must not pop another browser.
        wb.server.app.routeApi.bumpActivateGis(wb.sessionId)
        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.equal(launched.length, 1)

        assert.equal(wb.openBrowser({ mode: 'desktop' }), true)
        assert.equal(launched.length, 2)
      } finally {
        await wb.close()
      }
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('host capability {managed:true, preferredSurface:embedded} suppresses launches and prefers embedded URLs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-workbench-hostcap-'))
  const launched = []
  const browserLauncher = (url) => {
    launched.push(url)
    return true
  }

  try {
    await withAutoOpenEnv(undefined, async () => {
      const wb = await startMcpWorkbench({
        port: 0,
        workdir: root,
        dataDir: join(root, 'data'),
        sessionId: 'mcp-hostcap',
        autoOpen: true,
        browserLauncher,
      })
      try {
        wb.setHostBrowserCapability({ managed: true, preferredSurface: 'embedded' })
        assert.deepEqual(wb.getHostBrowserCapability(), { managed: true, preferredSurface: 'embedded' })
        assert.equal(wb.isSystemBrowserSuppressed(), true)
        assert.equal(wb.isSystemBrowserAllowed(), false)

        // Even with autoOpen:true, host-managed capability blocks activation launches.
        wb.server.app.routeApi.bumpActivateGis(wb.sessionId)
        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.deepEqual(launched, [])

        assert.equal(wb.openBrowser({ mode: 'desktop' }), false)
        assert.deepEqual(launched, [])

        // Host preferred surface drives default URLs; explicit mode is respected.
        assert.match(wb.workbenchUrl, /embed=1/)
        assert.match(wb.getWorkbenchUrl(), /embed=1/)
        assert.doesNotMatch(wb.getWorkbenchUrl({ mode: 'desktop' }), /embed=1/)
        assert.match(wb.getWorkbenchUrl({ mode: 'embedded' }), /embed=1/)

        // Clearing capability restores standalone behavior (not suppressed, desktop URL).
        wb.setHostBrowserCapability(undefined)
        assert.equal(wb.isSystemBrowserSuppressed(), false)
        assert.equal(wb.isSystemBrowserAllowed(), true)
        assert.doesNotMatch(wb.workbenchUrl, /embed=1/)
      } finally {
        await wb.close()
      }
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--no-open equivalent (explicit false or DUCKMAP_AUTO_OPEN=0) hard-disables activation and explicit openBrowser', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-workbench-noopen-'))
  const launched = []
  const browserLauncher = (url) => {
    launched.push(url)
    return true
  }

  const assertHardDisabled = async (label, options, envValue) => {
    await withAutoOpenEnv(envValue, async () => {
      const wb = await startMcpWorkbench({
        port: 0,
        workdir: root,
        dataDir: join(root, label),
        sessionId: `mcp-noopen-${label}`,
        ...options,
        browserLauncher,
      })
      try {
        assert.equal(wb.isSystemBrowserSuppressed(), true, `${label}: suppressed`)
        assert.equal(wb.isSystemBrowserAllowed(), false, `${label}: not allowed`)
        wb.server.app.routeApi.bumpActivateGis(wb.sessionId)
        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.deepEqual(launched, [], `${label}: activation must not launch`)
        assert.equal(wb.openBrowser({ mode: 'desktop' }), false, `${label}: explicit openBrowser returns false`)
        assert.deepEqual(launched, [], `${label}: explicit openBrowser must not launch`)
      } finally {
        await wb.close()
      }
    })
  }

  try {
    await assertHardDisabled('explicit-false', { autoOpen: false }, undefined)
    await assertHardDisabled('env-zero', {}, '0')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
