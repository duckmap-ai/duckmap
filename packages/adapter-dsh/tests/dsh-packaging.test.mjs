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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  sha256File,
  syncVendorAssets,
  VENDOR_ASSET_NAMES,
} from '../scripts/copy-assets.mjs'
import {
  FIXED_ASSET_ALLOWLIST,
  LAZY_CHUNK_NAMES,
  VENDOR_ASSET_ALLOWLIST,
  verifyDshBundle,
} from '../scripts/verify-dsh-bundle.mjs'

const PKG_ROOT = fileURLToPath(new URL('../', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

function extractYamlFieldValues(yamlText, key) {
  const re = new RegExp(`^\\s*-?\\s*${key}:\\s*['"]?([^'"\\n#]+?)['"]?\\s*$`, 'gm')
  const values = []
  let m
  while ((m = re.exec(yamlText)) !== null) {
    values.push(m[1].trim())
  }
  return values
}

function makeValidWrappedBundle(id, body = 'module.exports = { ok: true };') {
  return [
    `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, factory: (require) => {`,
    'var module = { exports: {} }; var exports = module.exports;',
    body,
    'return module.exports; } });',
  ].join('\n')
}

function createValidMockOutputDir(baseDir, pluginId = 'dsh-duckmap') {
  const libDir = join(baseDir, 'lib')
  const assetsDir = join(baseDir, 'assets')
  mkdirSync(libDir, { recursive: true })
  mkdirSync(assetsDir, { recursive: true })

  writeFileSync(join(libDir, 'client.js'), makeValidWrappedBundle(pluginId), 'utf8')
  for (const name of LAZY_CHUNK_NAMES) {
    writeFileSync(
      join(assetsDir, `${name}.js`),
      makeValidWrappedBundle(`${pluginId}/${name}`),
      'utf8',
    )
  }
  for (const vendor of VENDOR_ASSET_ALLOWLIST) {
    writeFileSync(join(assetsDir, vendor), `/* vendor ${vendor} */\n`, 'utf8')
  }
  return { libDir, assetsDir }
}

// ============================================================================
// 1. cordis.patch.yml strict isolation from mcp-bundle
// ============================================================================

test('cordis.patch.yml declares dsh-duckmap ID and does not conflict with mcp-bundle', () => {
  const nativePatch = readFileSync(join(PKG_ROOT, 'cordis.patch.yml'), 'utf8')
  const mcpPatch = readFileSync(join(PKG_ROOT, 'mcp-bundle', 'cordis.patch.yml'), 'utf8')

  const nativeIds = extractYamlFieldValues(nativePatch, 'id')
  const nativeNames = extractYamlFieldValues(nativePatch, 'name')
  const mcpIds = extractYamlFieldValues(mcpPatch, 'id')
  const mcpNames = extractYamlFieldValues(mcpPatch, 'name')

  assert.deepEqual(nativeIds, ['dsh-duckmap'])
  assert.deepEqual(nativeNames, ['dsh-duckmap'])
  assert.ok(mcpIds.length > 0, 'mcp-bundle cordis.patch.yml should declare at least one plugin id')

  for (const id of nativeIds) {
    assert.equal(mcpIds.includes(id), false, `Plugin ID collision with mcp-bundle: ${id}`)
  }
  for (const name of nativeNames) {
    assert.equal(mcpNames.includes(name), false, `Plugin name collision with mcp-bundle: ${name}`)
  }
})

// ============================================================================
// 2. scripts/copy-assets.mjs (MapLibre v5 + SHA-256 verification)
// ============================================================================

test('copy-assets.mjs syncs all 5 MapLibre v5 / earcut / Draco vendor assets with SHA-256 verification', () => {
  const tmpOut = mkdtempSync(join(tmpdir(), 'duckmap-copy-assets-'))
  try {
    const summary = syncVendorAssets({ outDir: tmpOut, quiet: true })
    assert.equal(summary.assets.length, VENDOR_ASSET_NAMES.length)
    assert.ok(summary.maplibreVersion?.startsWith('5.'), `Expected MapLibre v5.x, got ${summary.maplibreVersion}`)

    const coreAssetsDir = join(REPO_ROOT, 'packages', 'core', 'assets')
    for (const item of summary.assets) {
      assert.ok(item.bytes > 0)
      assert.equal(item.sha256, sha256File(join(coreAssetsDir, item.name)))
    }

    // --check mode passes when untouched
    const checked = syncVendorAssets({ outDir: tmpOut, checkOnly: true, quiet: true })
    assert.equal(checked.assets.length, 5)

    // --check mode fails on SHA-256 tamper
    writeFileSync(join(tmpOut, 'maplibre-gl.css'), '/* tampered */', 'utf8')
    assert.throws(
      () => syncVendorAssets({ outDir: tmpOut, checkOnly: true, quiet: true }),
      /SHA-256 mismatch/,
    )
  } finally {
    rmSync(tmpOut, { recursive: true, force: true })
  }
})

// ============================================================================
// 3. scripts/verify-dsh-bundle.mjs (positive & negative gatekeeper checks)
// ============================================================================

test('verify-dsh-bundle.mjs passes on valid 8-chunk layout and rejects .cjs, bad allowlist, bad wrapper, and node:* leaks', () => {
  const base = mkdtempSync(join(tmpdir(), 'duckmap-verify-bundle-'))
  try {
    // Positive case
    const valid = createValidMockOutputDir(join(base, 'valid'))
    const okRes = verifyDshBundle(valid)
    assert.equal(okRes.ok, true, `Expected valid bundle to pass, errors: ${okRes.errors.join('; ')}`)
    assert.equal(okRes.checkedBundles.length, 8)
    assert.equal(okRes.checkedAssets.length, FIXED_ASSET_ALLOWLIST.length)

    // Negative 1: forbidden .cjs chunk emitted
    const cjsCase = createValidMockOutputDir(join(base, 'cjs'))
    writeFileSync(join(cjsCase.assetsDir, 'chunk-A1B2C3D4.cjs'), 'module.exports = {}', 'utf8')
    const cjsRes = verifyDshBundle(cjsCase)
    assert.equal(cjsRes.ok, false)
    assert.ok(cjsRes.errors.some((e) => e.includes('.cjs')))

    // Negative 2: hashed .js filename / non-allowlisted file in assets/
    const hashedCase = createValidMockOutputDir(join(base, 'hashed'))
    writeFileSync(join(hashedCase.assetsDir, 'gis-deadbeef.js'), makeValidWrappedBundle('dsh-duckmap/gis'), 'utf8')
    const hashedRes = verifyDshBundle(hashedCase)
    assert.equal(hashedRes.ok, false)
    assert.ok(hashedRes.errors.some((e) => e.includes('hashed chunk') || e.includes('non-allowlisted')))

    // Negative 3: missing allowlisted asset
    const missingCase = createValidMockOutputDir(join(base, 'missing'))
    unlinkSync(join(missingCase.assetsDir, 'draco_decoder.wasm'))
    const missingRes = verifyDshBundle(missingCase)
    assert.equal(missingRes.ok, false)
    assert.ok(missingRes.errors.some((e) => e.includes('draco_decoder.wasm')))

    // Negative 4: missing window.__ModuleLoader__.load wrapper
    const badWrapperCase = createValidMockOutputDir(join(base, 'bad-wrapper'))
    writeFileSync(join(badWrapperCase.assetsDir, 'deck.js'), 'export const x = 1;', 'utf8')
    const badWrapperRes = verifyDshBundle(badWrapperCase)
    assert.equal(badWrapperRes.ok, false)
    assert.ok(badWrapperRes.errors.some((e) => e.includes('__ModuleLoader__.load')))

    // Negative 5: leaked node:* specifier & unshimmed Node built-in require
    const nodeLeakCase = createValidMockOutputDir(join(base, 'node-leak'))
    writeFileSync(
      join(nodeLeakCase.assetsDir, 'sqlstudio.js'),
      makeValidWrappedBundle('dsh-duckmap/sqlstudio', 'const fs = require("node:fs"); module.exports = { fs };'),
      'utf8',
    )
    const nodeLeakRes = verifyDshBundle(nodeLeakCase)
    assert.equal(nodeLeakRes.ok, false)
    assert.ok(nodeLeakRes.errors.some((e) => e.includes('node:')))

    // Negative 6: heavy lazy dependency leaked into shell lib/client.js
    const shellLeakCase = createValidMockOutputDir(join(base, 'shell-leak'))
    writeFileSync(
      join(shellLeakCase.libDir, 'client.js'),
      makeValidWrappedBundle('dsh-duckmap', 'const x = "MapLibreOverlay"; module.exports = { x };'),
      'utf8',
    )
    const shellLeakRes = verifyDshBundle(shellLeakCase)
    assert.equal(shellLeakRes.ok, false)
    assert.ok(shellLeakRes.errors.some((e) => e.includes('MapLibreOverlay')))

    // Negative 7: bare Node built-in ESM import / dynamic import without node: prefix
    const bareImportCase = createValidMockOutputDir(join(base, 'bare-import'))
    writeFileSync(
      join(bareImportCase.assetsDir, 'draw.js'),
      makeValidWrappedBundle('dsh-duckmap/draw', 'async function load() { return import("crypto"); } module.exports = { load };'),
      'utf8',
    )
    const bareImportRes = verifyDshBundle(bareImportCase)
    assert.equal(bareImportRes.ok, false)
    assert.ok(bareImportRes.errors.some((e) => e.includes('crypto')))

    const bareStaticImportCase = createValidMockOutputDir(join(base, 'bare-static-import'))
    writeFileSync(
      join(bareStaticImportCase.assetsDir, 'export.js'),
      makeValidWrappedBundle('dsh-duckmap/export', 'import fs from "fs"; module.exports = { fs };'),
      'utf8',
    )
    const bareStaticImportRes = verifyDshBundle({ ...bareStaticImportCase, runVmSmoke: false })
    assert.equal(bareStaticImportRes.ok, false)
    assert.ok(bareStaticImportRes.errors.some((e) => e.includes('fs')))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
