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
import { readdirSync, readFileSync } from 'node:fs'
import { zh, en, createTranslator, formatWebgisMessage } from '../dist/i18n/dictionary.js'
import { apiUrl, getApiBaseUrl, sessionUrl, setApiBaseUrl } from '../dist/sessionUrl.js'
import {
  clearChunkLoaderCache,
  ensureChunk,
  registerChunkImporter,
  registerChunkLoader,
} from '../dist/chunk-loader.js'

test('zh and en dictionaries have strict 1:1 key parity', () => {
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.ok(zhKeys.length > 1000, `Expected >1000 i18n keys, got ${zhKeys.length}`)
  assert.deepEqual(enKeys, zhKeys)
})

test('i18n/keys.js compiled output has zero runtime import of dictionary.js', () => {
  const compiledKeys = readFileSync(new URL('../dist/i18n/keys.js', import.meta.url), 'utf8')
  assert.doesNotMatch(compiledKeys, /dictionary/)
})

test('createTranslator formats matched placeholders and preserves literal {z}/{x}/{y}', () => {
  const tZh = createTranslator('zh')
  const tEn = createTranslator('en')

  assert.equal(tZh('layer.panelToggle', { n: 7 }), '图层（7）')
  assert.equal(tEn('layer.panelToggle', { n: 7 }), 'Layers (7)')
  assert.equal(
    formatWebgisMessage('https://tile.example.com/{z}/{x}/{y}.png?key={key}', { key: 'abc' }),
    'https://tile.example.com/{z}/{x}/{y}.png?key=abc',
  )
})

test('sessionUrl supports both DSH same-origin and standalone cross-origin base URLs', () => {
  setApiBaseUrl('')
  assert.equal(getApiBaseUrl(), '')
  assert.equal(sessionUrl('s 1', '/webgis/state'), '/webgis/state?session=s%201')
  assert.equal(sessionUrl('s1', '/webgis/state?v=2'), '/webgis/state?v=2&session=s1')

  setApiBaseUrl('http://127.0.0.1:4321/')
  assert.equal(getApiBaseUrl(), 'http://127.0.0.1:4321')
  assert.equal(apiUrl('/webgis/status'), 'http://127.0.0.1:4321/webgis/status')
  assert.equal(sessionUrl('s1', '/webgis/state'), 'http://127.0.0.1:4321/webgis/state?session=s1')

  // Reset
  setApiBaseUrl('')
})

test('chunk-loader supports native ESM importers, concurrency dedupe, retry, and custom strategy override', async () => {
  clearChunkLoaderCache()
  registerChunkLoader(null)

  let calls = 0
  registerChunkImporter('gis', async () => {
    calls++
    return { MapView: 'esm-map-view' }
  })

  const [a, b] = await Promise.all([ensureChunk('gis'), ensureChunk('gis')])
  assert.equal(calls, 1)
  assert.equal(a.MapView, 'esm-map-view')
  assert.equal(b.MapView, 'esm-map-view')

  // Failure clears inflight cache and allows retry
  let deckAttempts = 0
  registerChunkImporter('deck', async () => {
    deckAttempts++
    if (deckAttempts === 1) throw new Error('network blip')
    return { DeckController: true }
  })
  await assert.rejects(() => ensureChunk('deck'), /network blip/)
  const recovered = await ensureChunk('deck')
  assert.equal(recovered.DeckController, true)
  assert.equal(deckAttempts, 2)

  // Custom strategy (DSH adapter mode)
  clearChunkLoaderCache()
  registerChunkLoader(async (name) => ({ fromDshLoader: name }))
  const dshChunk = await ensureChunk('sqlstudio')
  assert.equal(dshChunk.fromDshLoader, 'sqlstudio')

  // Clean up
  registerChunkLoader(null)
  clearChunkLoaderCache()
})

test('Vite SPA lazy chunks do not duplicate the 2300-line i18n dictionary', () => {
  const assetsDir = new URL('../dist-spa/assets/', import.meta.url)
  const files = readdirSync(assetsDir).filter((f) => f.endsWith('.js'))
  const lazyPrefixes = ['dash-', 'deck-', 'draw-', 'export-', 'gis-', 'sqlstudio-', 'tile3d-']
  const lazyFiles = files.filter((f) => lazyPrefixes.some((p) => f.startsWith(p)))
  assert.ok(lazyFiles.length >= 6, `Expected >=6 lazy JS chunks in dist-spa/assets, got ${lazyFiles.join(', ')}`)
  for (const f of lazyFiles) {
    const content = readFileSync(new URL(f, assetsDir), 'utf8')
    assert.doesNotMatch(
      content,
      /Web地图模式下，DuckMap 地图将填满对话页面/,
      `Lazy chunk ${f} should not bundle the i18n dictionary`,
    )
  }
})
