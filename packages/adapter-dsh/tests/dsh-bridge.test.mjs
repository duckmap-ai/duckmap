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
import { mountDuckMapOnDsh, registerWebgisLocaleToDsh } from '../dist/index.js'

test('mountDuckMapOnDsh mounts 45+ tools, /webgis routes, and session disposal onto a mock DSH host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-dsh-adapter-'))
  const registeredTools = []
  let routeHandler = null
  const listeners = new Map()

  const mockCtx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    tools: {
      register(tool) {
        registeredTools.push(tool)
        return () => {}
      },
    },
    webServer: {
      register(opts) {
        assert.equal(opts.kind, 'prefix')
        assert.equal(opts.path, '/webgis')
        routeHandler = opts.handler
        return () => {}
      },
    },
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
  }

  const app = mountDuckMapOnDsh(mockCtx, {}, { dataDir: dir })
  try {
    assert.ok(registeredTools.length >= 45, `Expected >=45 tools registered on DSH, got ${registeredTools.length}`)
    assert.equal(typeof routeHandler, 'function')
    assert.ok(listeners.has('session/disposed'))

    // Verify client locale registration helper passes single-source zh/en dictionaries
    let capturedNs = null
    let capturedDicts = null
    registerWebgisLocaleToDsh({
      register(ns, dicts) {
        capturedNs = ns
        capturedDicts = dicts
        return () => {}
      },
    })
    assert.equal(capturedNs, 'webgis')
    assert.ok(Object.keys(capturedDicts.zh).length > 1000)
    assert.equal(Object.keys(capturedDicts.zh).length, Object.keys(capturedDicts.en).length)
  } finally {
    await app.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
