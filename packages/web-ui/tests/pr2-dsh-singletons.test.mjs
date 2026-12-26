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
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createTranslator } from '../dist/i18n/dictionary.js'

const SRC = resolve(import.meta.dirname, '../src')
const DIST = resolve(import.meta.dirname, '../dist')

async function importDualInstances(relDistPath) {
  const baseUrl = pathToFileURL(resolve(DIST, relDistPath)).href
  const [instA, instB] = await Promise.all([
    import(`${baseUrl}?bundle=shell-${Date.now()}`),
    import(`${baseUrl}?bundle=gis-${Date.now()}`),
  ])
  assert.notEqual(instA, instB, `Expected two distinct module instances for ${relDistPath}`)
  return [instA, instB]
}

test('all 7 client state modules share globalThis singletons across simulated dual CJS/ESM bundles without window', async () => {
  assert.equal(typeof globalThis.window, 'undefined', 'Test runs in SSR/Node without window')

  // 1. chunk-loader
  {
    const [a, b] = await importDualInstances('chunk-loader.js')
    a.clearChunkLoaderCache()
    let calls = 0
    a.registerChunkLoader(async (name) => {
      calls += 1
      return { from: 'dsh-loader', name }
    })
    const loaded = await b.ensureChunk('deck')
    assert.deepEqual(loaded, { from: 'dsh-loader', name: 'deck' })
    assert.equal(calls, 1)
    assert.strictEqual(a.getLoadedChunk('deck'), b.getLoadedChunk('deck'))
    b.clearChunkLoaderCache()
    a.registerChunkLoader(null)
  }

  // 2. api-client
  {
    const [a, b] = await importDualInstances('api-client.js')
    a.setApiLocale('en')
    assert.equal(b.getApiLocale(), 'en')
    b.setApiSessionCwd('/tmp/workspace-a')
    assert.equal(a.getApiSessionCwd(), '/tmp/workspace-a')
    a.setApiLocale('zh')
    a.setApiSessionCwd(null)
    assert.equal(b.getApiSessionCwd(), null)
  }

  // 3. bridge/context (React Context identity)
  {
    const [a, b] = await importDualInstances('bridge/context.js')
    assert.strictEqual(
      a.getHostBridgeContext(),
      b.getHostBridgeContext(),
      'HostBridgeContext must be identical across separate bundle instances',
    )
  }

  // 4. workbench/topbar-slot (React Context identity)
  {
    const [a, b] = await importDualInstances('workbench/topbar-slot.js')
    assert.strictEqual(
      a.getWorkbenchTopbarSlotContext(),
      b.getWorkbenchTopbarSlotContext(),
      'WorkbenchTopbarSlotContext must be identical across separate bundle instances',
    )
  }

  // 5. webgisMode
  {
    const [a, b] = await importDualInstances('webgisMode.js')
    let notified = 0
    const unsub = b.webgisModeStore.subscribe(() => {
      notified += 1
    })
    a.webgisModeStore.setMode('sess-dual', 'gis')
    assert.equal(b.webgisModeStore.getMode('sess-dual'), 'gis')
    assert.equal(notified, 1)
    b.webgisModeStore.clearMode('sess-dual')
    assert.equal(a.webgisModeStore.getMode('sess-dual'), null)
    unsub()
  }

  // 6. composer-prefill
  {
    const [a, b] = await importDualInstances('composer-prefill.js')
    const seen = []
    a.registerComposerPrefillHandler((sid, text) => {
      seen.push({ sid, text })
      return true
    })
    assert.equal(b.prefillComposerDraft('sess-dual', 'Analyze roads'), true)
    assert.deepEqual(seen, [{ sid: 'sess-dual', text: 'Analyze roads' }])
    b.registerComposerPrefillHandler(null)
    assert.equal(a.prefillComposerDraft('sess-dual', 'After clear'), false)
  }

  // 7. sessionUrl
  {
    const [a, b] = await importDualInstances('sessionUrl.js')
    a.setApiBaseUrl('http://127.0.0.1:43123/')
    assert.equal(b.getApiBaseUrl(), 'http://127.0.0.1:43123')
    assert.equal(b.sessionUrl('s1', '/webgis/state'), 'http://127.0.0.1:43123/webgis/state?session=s1')
    b.setApiBaseUrl('')
    assert.equal(a.getApiBaseUrl(), '')
  }
})

test('DshGisWorkbench does not import DuckMapWorkbench or registerStandaloneChunkImporters', () => {
  const stripComments = (code) =>
    code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const src = stripComments(readFileSync(resolve(SRC, 'workbench/DshGisWorkbench.tsx'), 'utf8'))
  const dist = stripComments(readFileSync(resolve(DIST, 'workbench/DshGisWorkbench.js'), 'utf8'))
  for (const text of [src, dist]) {
    assert.doesNotMatch(text, /registerStandaloneChunkImporters/)
    assert.doesNotMatch(text, /registerChunkImporter/)
    assert.doesNotMatch(text, /DuckMapWorkbench/)
    assert.doesNotMatch(text, /chunks\/(?:gis|deck|tile3d|draw|export|sqlstudio|dash)/)
    assert.doesNotMatch(text, /i18n\/dictionary/)
  }
  assert.match(src, /HostBridgeProvider/)
  assert.match(src, /WorkbenchTopbarSlotProvider/)
  assert.match(src, /MapView/)
})

test('MessagesPanelContent is cleanly extracted without MapLibre/Deck dependencies and reused by MessagesDrawer', () => {
  const panelSrc = readFileSync(resolve(SRC, 'messages/MessagesPanelContent.tsx'), 'utf8')
  const drawerSrc = readFileSync(resolve(SRC, 'messages/MessagesDrawer.tsx'), 'utf8')
  assert.match(panelSrc, /export function MessagesPanelContent/)
  assert.doesNotMatch(panelSrc, /maplibre-gl|@deck\.gl|MapView/)
  assert.match(drawerSrc, /MessagesPanelContent/)
})

test('plugins/runtime-loader degrades safely for hostKind === dsh with bilingual notices', async () => {
  const loader = await import(pathToFileURL(resolve(DIST, 'plugins/runtime-loader.js')).href)
  assert.equal(loader.isDshPluginUiDegraded('dsh'), true)
  assert.equal(loader.isDshPluginUiDegraded('standalone'), false)
  assert.equal(loader.isDshPluginUiDegraded('mcp'), false)

  const support = loader.getPluginUiRuntimeSupport('dsh')
  assert.equal(support.supported, false)
  assert.equal(support.reason, 'dsh-csp-cjs')
  assert.equal(support.messageKey, 'plugins.dshUiDegradedNotice')

  // Even when a plugin declares frontendEntryUrl and is enabled, DSH host returns [] without invoking dynamic import
  const exts = await loader.loadFrontendPluginExtensions(
    'http://127.0.0.1:9999',
    {
      id: 'sample-plugin',
      version: '1.0.0',
      name: 'Sample',
      accessMode: 'free',
      permissions: [],
      source: 'installed',
      enabled: true,
      status: 'ready',
      menuEntries: [],
      frontendEntryUrl: '/webgis/ext-ui/sample-plugin/index.mjs',
      needsRestart: false,
    },
    { hostKind: 'dsh' },
  )
  assert.deepEqual(exts, [])

  const tZh = createTranslator('zh')
  const tEn = createTranslator('en')
  const zhNotice = tZh('plugins.dshUiDegradedNotice')
  const enNotice = tEn('plugins.dshUiDegradedNotice')
  assert.match(zhNotice, /\.tgz/)
  assert.match(zhNotice, /核心地图/)
  assert.match(enNotice, /\.tgz/)
  assert.match(enNotice, /core map/i)
  assert.equal(loader.getDshPluginUiDegradedNotice('zh'), zhNotice)
  assert.equal(loader.getDshPluginUiDegradedNotice('en'), enNotice)
})
