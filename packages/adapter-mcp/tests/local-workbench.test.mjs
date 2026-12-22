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
import { isHostManagedBrowserHost, startMcpWorkbench } from '../dist/local-workbench.js'

test('isHostManagedBrowserHost recognizes DSH hosts only', () => {
  assert.equal(isHostManagedBrowserHost('dsh'), true)
  assert.equal(isHostManagedBrowserHost(' DSH '), true)
  assert.equal(isHostManagedBrowserHost('mcp'), false)
  assert.equal(isHostManagedBrowserHost(undefined), false)
  assert.equal(isHostManagedBrowserHost(null), false)
})

test('DSH host suppresses explicit and activation auto-open launches; standalone desktop behavior is unchanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-workbench-browser-policy-'))
  const launched = []
  const browserLauncher = (url) => {
    launched.push(url)
    return true
  }

  try {
    const dsh = await startMcpWorkbench({
      port: 0,
      workdir: root,
      dataDir: join(root, 'dsh-data'),
      sessionId: 'mcp-dsh-policy',
      autoOpen: true,
      browserLauncher,
    })
    try {
      dsh.setHostKind('dsh')
      assert.equal(dsh.isSystemBrowserSuppressed(), true)
      assert.equal(dsh.openBrowser({ mode: 'desktop' }), false)
      dsh.server.app.routeApi.bumpActivateGis(dsh.sessionId)
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.deepEqual(launched, [])

      dsh.setHostKind(undefined)
      assert.equal(dsh.isSystemBrowserSuppressed(), false)
    } finally {
      await dsh.close()
    }

    const standalone = await startMcpWorkbench({
      port: 0,
      workdir: root,
      dataDir: join(root, 'standalone-data'),
      sessionId: 'mcp-standalone-policy',
      autoOpen: true,
      browserLauncher,
    })
    try {
      assert.equal(standalone.isSystemBrowserSuppressed(), false)
      standalone.server.app.routeApi.bumpActivateGis(standalone.sessionId)
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.equal(launched.length, 1)
      assert.match(launched[0], /^http:\/\/127\.0\.0\.1:\d+\//)

      assert.equal(standalone.openBrowser({ mode: 'desktop' }), true)
      assert.equal(launched.length, 2)

      // Once the first activation auto-open fired, later activations must not pop another browser.
      standalone.server.app.routeApi.bumpActivateGis(standalone.sessionId)
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.equal(launched.length, 2)
    } finally {
      await standalone.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
