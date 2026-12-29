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
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  apply as applyHostPlugin,
  Config,
  createDshVisionProvider,
  DSH_PLUGIN_ID,
  inject as hostInject,
  mountDshDuckMapPlugin,
  name as hostPluginName,
  normalizeDshPluginConfig,
} from '../dist/plugin.js'
import { detectDshVersion } from '../dist/host/dsh-telemetry.js'
import {
  bindDshComposerPrefill,
  createDshComposerPrefillHandler,
} from '../dist/client/dsh-composer-prefill.js'
import {
  extractFileRefFromTarget,
  installDshConversationFileEntry,
} from '../dist/client/dsh-file-entry.js'
import { prefillComposerDraft } from '@duckmap/web-ui/composer-prefill'
import {
  FIXED_ASSET_ALLOWLIST,
  LAZY_CHUNK_NAMES,
  verifyDshBundle,
} from '../scripts/verify-dsh-bundle.mjs'

const PKG_ROOT = fileURLToPath(new URL('../', import.meta.url))

function createMockHttpPair(urlPath, method = 'GET') {
  const req = Object.assign(new EventEmitter(), {
    method,
    url: urlPath,
    headers: { host: 'localhost' },
  })
  const chunks = []
  const headers = new Map()
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headersSent: false,
    setHeader(k, v) {
      headers.set(String(k).toLowerCase(), String(v))
    },
    getHeader(k) {
      return headers.get(String(k).toLowerCase())
    },
    writeHead(code, hdrs = {}) {
      this.statusCode = code
      for (const [k, v] of Object.entries(hdrs)) {
        headers.set(String(k).toLowerCase(), String(v))
      }
      this.headersSent = true
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    },
    end(chunk) {
      if (chunk !== undefined) this.write(chunk)
      this.headersSent = true
      this.emit('finish')
    },
    bodyText() {
      return Buffer.concat(chunks).toString('utf8')
    },
  })
  return { req, res, headers }
}

// ============================================================================
// 1. Host Cordis plugin export contract & vision delegation
// ============================================================================

test('Host Cordis plugin exports DSH 0.3 contract and normalizes config', () => {
  assert.equal(DSH_PLUGIN_ID, 'dsh-duckmap')
  assert.equal(hostPluginName, 'dsh-duckmap')
  assert.equal(typeof applyHostPlugin, 'function')
  assert.equal(typeof Config, 'function')
  assert.deepEqual([...hostInject], [
    'tools',
    'webServer',
    'attachments',
    'llm',
    'credentials',
    'settings',
  ])

  const normalized = normalizeDshPluginConfig()
  assert.equal(normalized.referenceOnImport, true)
  assert.ok(typeof normalized.baseTileUrl === 'string' && normalized.baseTileUrl.length > 0)

  const custom = Config({ baseTileUrl: 'https://tiles.example.com/{z}/{x}/{y}.png', referenceOnImport: false })
  assert.equal(custom.baseTileUrl, 'https://tiles.example.com/{z}/{x}/{y}.png')
  assert.equal(custom.referenceOnImport, false)

  // Blank baseTileUrl falls back to default instead of overwriting with whitespace
  const blankUrl = normalizeDshPluginConfig({ baseTileUrl: '   ' })
  assert.equal(blankUrl.baseTileUrl, normalized.baseTileUrl)

  // Standard Schema v1 contract required by Cordis 4.2.x (DSH 0.3.0-rc.5) & 4.3.x (DSH 0.4.0-rc.1)
  const std = Config['~standard']
  assert.ok(std && typeof std === 'object', 'Config["~standard"] must be defined')
  assert.equal(std.version, 1)
  assert.equal(std.vendor, 'duckmap')
  assert.equal(typeof std.validate, 'function')

  const validDefault = std.validate(undefined)
  assert.equal('issues' in validDefault, false)
  assert.equal(validDefault.value.referenceOnImport, true)
  assert.equal(validDefault.value.baseTileUrl, normalized.baseTileUrl)

  const validCustom = std.validate({ baseTileUrl: 'https://tiles.example.com/{z}/{x}/{y}.png', referenceOnImport: false })
  assert.equal('issues' in validCustom, false)
  assert.equal(validCustom.value.baseTileUrl, 'https://tiles.example.com/{z}/{x}/{y}.png')
  assert.equal(validCustom.value.referenceOnImport, false)

  const invalidScalar = std.validate('invalid')
  assert.ok(Array.isArray(invalidScalar.issues) && invalidScalar.issues.length > 0)
  const invalidArray = std.validate(['invalid'])
  assert.ok(Array.isArray(invalidArray.issues) && invalidArray.issues.length > 0)
})

test('createDshVisionProvider caches resolveModelInfo and delegates ctx.llm.stream', async () => {
  let resolveCalls = 0
  const streamCalls = []
  const llm = {
    async resolveModelInfo(provider, model) {
      resolveCalls++
      if (provider === 'anthropic' && model === 'claude-vision') {
        return { inputModalities: ['text', 'image'] }
      }
      return { inputModalities: ['text'] }
    },
    async *stream(opts) {
      streamCalls.push(opts)
      yield { type: 'text-delta', text: 'Urban ' }
      yield { type: 'text-delta', text: 'density map' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = {
    get(key) {
      return key === 'llm' ? llm : undefined
    },
  }

  const vision = createDshVisionProvider(ctx)

  // Missing provider/model returns false without calling resolveModelInfo
  assert.equal(await vision.hostSupportsToolImages('s1', {}), false)
  assert.equal(resolveCalls, 0)

  // Vision-capable model resolves true and is cached
  const execVision = { agent: { options: { provider: 'anthropic', model: 'claude-vision' } } }
  assert.equal(await vision.hostSupportsToolImages('s1', execVision), true)
  assert.equal(await vision.hostSupportsToolImages('s1', execVision), true)
  assert.equal(resolveCalls, 1)

  // Text-only model resolves false
  const execText = { agent: { options: { provider: 'deepseek', model: 'deepseek-chat' } } }
  assert.equal(await vision.hostSupportsToolImages('s1', execText), false)
  assert.equal(resolveCalls, 2)

  // Stream delegation passes native { type: 'image', attachment: ref }
  const ref = { id: 'att_1', attachmentId: 'att_1', mimeType: 'image/png', mediaType: 'image/png' }
  const reply = await vision.analyzeImageWithProvider(
    'anthropic',
    'claude-vision',
    ref,
    'Describe this map',
    { maxTokens: 256, system: 'Be concise.' },
  )
  assert.equal(reply, 'Urban density map')
  assert.equal(streamCalls.length, 1)
  assert.equal(streamCalls[0].provider, 'anthropic')
  assert.equal(streamCalls[0].model, 'claude-vision')
  assert.equal(streamCalls[0].maxTokens, 256)
  assert.deepEqual(streamCalls[0].messages[0].content[0], { type: 'image', attachment: ref })
})

// ============================================================================
// 2. Host plugin full mount, assetDirs, enablePixelTools: false & idempotent dispose
// ============================================================================

test('mountDshDuckMapPlugin mounts tools/routes/assets/skills/settings and disposes idempotently', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'duckmap-dsh-plugin-data-'))
  const extraAssetDir = mkdtempSync(join(tmpdir(), 'duckmap-dsh-plugin-assets-'))
  writeFileSync(join(extraAssetDir, 'gis.js'), '/* custom-dsh-gis-chunk */', 'utf8')

  const registeredTools = new Map()
  let toolDisposedCount = 0
  let guardDisposedCount = 0
  let routeHandler = null
  let routeDisposedCount = 0
  let settingsDisposedCount = 0
  const registeredSkills = []
  let skillsDisposedCount = 0
  const eventListeners = new Map()
  let eventDisposedCount = 0

  const services = {
    settings: {
      installSection(_owner, ns) {
        return () => {
          if (ns === 'webgis') settingsDisposedCount++
        }
      },
    },
    skills: {
      register(skill) {
        registeredSkills.push(skill)
        return () => {
          skillsDisposedCount++
        }
      },
    },
  }

  const ctx = {
    get(key) {
      return services[key] ?? ctx[key]
    },
    tools: {
      register(tool) {
        const toolName = tool?.name ?? tool?.spec?.name ?? `t_${registeredTools.size}`
        registeredTools.set(toolName, tool)
        return () => {
          toolDisposedCount++
          registeredTools.delete(toolName)
        }
      },
      guard(_pred) {
        return () => {
          guardDisposedCount++
        }
      },
    },
    webServer: {
      register(opts) {
        routeHandler = opts.handler
        return () => {
          routeDisposedCount++
          routeHandler = null
        }
      },
    },
    on(event, listener) {
      if (!eventListeners.has(event)) eventListeners.set(event, new Set())
      eventListeners.get(event).add(listener)
      return () => {
        eventDisposedCount++
        eventListeners.get(event)?.delete(listener)
      }
    },
    logger: { info() {}, warn() {}, debug() {}, error() {} },
  }

  try {
    const handle = mountDshDuckMapPlugin(
      ctx,
      { locale: 'zh' },
      {
        dataDir,
        assetDirs: [extraAssetDir],
        isPluginEnabled: () => true,
      },
    )

    // 4 interactive cross-host tools present; pixel tools disabled by default
    assert.ok(registeredTools.has('webgis_navigate'))
    assert.ok(registeredTools.has('webgis_get_pick'))
    assert.ok(registeredTools.has('webgis_export_map'))
    assert.ok(registeredTools.has('webgis_get_export_map'))
    assert.equal(registeredTools.has('webgis_read_pixels'), false)
    assert.equal(registeredTools.has('webgis_get_map_image'), false)

    // Skills registered (gis-assistant + GIS小助手) with multi-Agent content
    assert.equal(registeredSkills.length, 2)
    assert.ok(registeredSkills.some((s) => s.name === 'gis-assistant'))
    assert.ok(registeredSkills.some((s) => /Agent|DuckMap/i.test(s.content)))

    // Route serves assetDirs override (/webgis/gis.js) and blocks path traversal
    assert.equal(typeof routeHandler, 'function')
    const okAsset = createMockHttpPair('/webgis/gis.js')
    await routeHandler(okAsset.req, okAsset.res)
    assert.equal(okAsset.res.statusCode, 200)
    assert.equal(okAsset.res.bodyText(), '/* custom-dsh-gis-chunk */')

    const travAsset = createMockHttpPair('/webgis/..%2fpackage.json')
    await routeHandler(travAsset.req, travAsset.res)
    assert.ok(travAsset.res.statusCode === 400 || travAsset.res.statusCode === 403 || travAsset.res.statusCode === 404)

    // Idempotent double dispose tears down tools, guard, route, settings, skills, and listeners exactly once
    const initialToolCount = registeredTools.size
    assert.ok(initialToolCount > 30)
    await handle.dispose()
    await handle.dispose()

    assert.equal(registeredTools.size, 0)
    assert.equal(toolDisposedCount, initialToolCount)
    assert.equal(guardDisposedCount, 1)
    assert.equal(routeDisposedCount, 1)
    assert.equal(settingsDisposedCount, 1)
    assert.equal(skillsDisposedCount, 2)
    assert.ok(eventDisposedCount >= 1)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(extraAssetDir, { recursive: true, force: true })
  }
})

// ============================================================================
// 3. dsh-composer-prefill & dsh-file-entry (Node ESM pure-logic checks)
// ============================================================================

test('dsh-composer-prefill bridges drafts via PR-2 globalThis singleton', () => {
  let draftValue = ''
  const ctx = {
    get(key) {
      if (key === 'sessions') {
        return {
          scope: (id) => ({ id }),
        }
      }
      if (key === 'conversation') {
        return {
          input: {
            for: () => ({
              state: { get: () => ({ draft: draftValue }) },
              setDraft: (next) => {
                draftValue = next
              },
            }),
          },
        }
      }
      return undefined
    },
  }

  const direct = createDshComposerPrefillHandler(ctx)
  assert.equal(direct('sess-1', ''), false)

  const dispose = bindDshComposerPrefill(ctx)
  try {
    assert.equal(prefillComposerDraft('sess-1', 'Analyze layer buildings'), true)
    assert.equal(draftValue, 'Analyze layer buildings')

    // Deduplicates identical draft text
    assert.equal(prefillComposerDraft('sess-1', 'Analyze layer buildings'), true)
    assert.equal(draftValue, 'Analyze layer buildings')

    // Appends distinct draft text separated by blank line
    assert.equal(prefillComposerDraft('sess-1', 'Filter by area > 500'), true)
    assert.equal(draftValue, 'Analyze layer buildings\n\nFilter by area > 500')
  } finally {
    dispose()
  }
})

test('extractFileRefFromTarget recognizes .dmap/.dmapkg/.rgispkg/.rgis/.rgisx and spatial files, ignoring invalid extensions', () => {
  for (const path of [
    '/work/project.dmap',
    '/work/bundle.dmapkg',
    '/work/legacy.rgispkg',
    '/work/legacy.rgis',
    '/work/legacy.rgisx',
    '/work/parcels.geojson',
    '/work/roads.parquet',
    '/work/boundary.gpkg',
    '/work/report.dash',
  ]) {
    const ref = extractFileRefFromTarget({ filePath: path })
    assert.ok(ref, `Expected supported file ref for ${path}`)
    assert.equal(ref.path, path)
  }

  for (const bad of ['/work/old.duckmap', '/work/notes.txt', '/work/readme.md']) {
    assert.equal(extractFileRefFromTarget({ filePath: bad }), null, `Expected null for ${bad}`)
  }
})

// ============================================================================
// 4. Real 8-chunk build artifacts: verify-dsh-bundle + VM factory execution smoke
// ============================================================================

test('Real built 8-chunk artifacts pass verify-dsh-bundle and execute factories cleanly in browser VM', () => {
  const result = verifyDshBundle({ packageRoot: PKG_ROOT })
  assert.equal(result.ok, true, `verifyDshBundle failed:\n${result.errors.join('\n')}`)
  assert.equal(result.checkedBundles.length, 8)
  assert.equal(result.checkedAssets.length, FIXED_ASSET_ALLOWLIST.length)

  const reactMock = {
    Component: class {},
    PureComponent: class {},
    createElement: (...args) => ({ $$t: args }),
    createContext: (d) => ({ Provider: () => null, _d: d }),
    useContext: () => ({}),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
    forwardRef: (fn) => fn,
    memo: (fn) => fn,
    Fragment: Symbol('Fragment'),
  }
  const hostMods = {
    react: reactMock,
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null, Fragment: reactMock.Fragment },
    'react-dom': { createPortal: () => null },
    'react-dom/client': { createRoot: () => ({ render() {}, unmount() {} }) },
    '@deepseek-ai/cordis': {},
    zod: {},
    '@tanstack/react-virtual': {},
    '@deepseek-ai/dsh-client-store': {},
    '@deepseek-ai/dsh-client-ui-slots': {},
    '@deepseek-ai/dsh-client-ui-slots/client': {},
    '@deepseek-ai/dsh-client-ui-primitives': {},
    '@deepseek-ai/dsh-client-ui-primitives/client': {},
    '@deepseek-ai/dsh-client-ui-dockkit': {},
    '@deepseek-ai/dsh-client-ui-dockkit/client': {},
  }
  const hostRequire = (id) => {
    if (!(id in hostMods)) {
      throw new Error(`Unexpected external require in DSH client bundle: ${id}`)
    }
    return hostMods[id]
  }

  const registered = new Map()
  const docAttrs = new Map()
  const docEl = {
    style: {},
    dataset: {},
    lang: 'zh-CN',
    classList: { contains: () => false, add() {}, remove() {} },
    getAttribute: (k) => docAttrs.get(k) ?? null,
    setAttribute: (k, v) => { docAttrs.set(k, String(v)) },
    removeAttribute: (k) => { docAttrs.delete(k) },
  }
  const win = {
    __ModuleLoader__: {
      load(entry) {
        registered.set(entry.id, entry.factory)
      },
    },
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} },
    location: { href: 'http://localhost/', origin: 'http://localhost', pathname: '/', search: '', protocol: 'http:' },
    navigator: { userAgent: 'Mozilla/5.0', hardwareConcurrency: 4, platform: 'MacIntel' },
    document: {
      createElement: () => ({ style: {}, dataset: {}, getContext: () => null, setAttribute() {} }),
      querySelector: () => null,
      head: { appendChild() {} },
      body: docEl,
      documentElement: docEl,
      addEventListener() {},
      removeEventListener() {},
    },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    devicePixelRatio: 1,
  }
  const sandbox = {
    window: win,
    globalThis: win,
    self: win,
    document: win.document,
    navigator: win.navigator,
    location: win.location,
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Blob,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    Promise,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Float32Array,
    Float64Array,
    Int32Array,
    Uint32Array,
    Uint16Array,
    Int16Array,
    Int8Array,
    BigInt64Array,
    BigUint64Array,
    AbortController,
    performance,
  }

  // 1) Shell bundle lib/client.js + real apply(ctx) mounting all 4 DSH slots
  const shellCode = readFileSync(join(PKG_ROOT, 'lib', 'client.js'), 'utf8')
  vm.runInNewContext(shellCode, sandbox, { filename: 'lib/client.js', timeout: 5000 })
  const shellFactory = registered.get('dsh-duckmap')
  assert.equal(typeof shellFactory, 'function')
  const shellExports = shellFactory(hostRequire)
  assert.equal(shellExports.PLUGIN_ID, 'dsh-duckmap')
  assert.equal(typeof shellExports.apply, 'function')
  assert.deepEqual([...shellExports.inject], ['slots', 'locale'])
  assert.equal(typeof shellExports.GisSurface, 'function')
  assert.equal(typeof shellExports.DshConfigCard, 'function')
  assert.equal(typeof shellExports.DshMessagesTab, 'function')
  assert.equal(typeof shellExports.ModeToggle, 'function')

  const injectedSlots = []
  const registeredSlots = []
  let slotDisposeCalls = 0
  const clientCtx = {
    slots: {
      inject(slotName, fn) {
        injectedSlots.push(slotName)
        const off = fn()
        return () => {
          if (typeof off === 'function') off()
        }
      },
      register(spec, component) {
        registeredSlots.push({ spec, component })
        return () => {
          slotDisposeCalls++
        }
      },
    },
    locale: {
      register() {
        throw new Error('duplicate locale namespace')
      },
    },
  }
  const disposeClient = shellExports.apply(clientCtx)
  assert.deepEqual(injectedSlots, [
    'settings.section',
    'shell.overlay',
    'conversation.session.header.actions',
    'conversation.view',
  ])
  assert.equal(registeredSlots.length, 4)
  assert.equal(registeredSlots[0].spec.id, 'dsh-duckmap')
  assert.equal(registeredSlots[1].spec.id, 'dsh-duckmap-surface')
  assert.equal(registeredSlots[2].spec.id, 'webgis-mode-toggle')
  assert.equal(registeredSlots[3].spec.id, 'duckmap-messages')
  for (const item of registeredSlots) {
    assert.equal(typeof item.component, 'function')
  }
  disposeClient()
  disposeClient()
  assert.equal(slotDisposeCalls, 4)

  // 2) All 7 lazy chunks execute factory(hostRequire) and self-register into __dshWebgisAsync._m
  for (const chunkName of LAZY_CHUNK_NAMES) {
    const file = join(PKG_ROOT, 'assets', `${chunkName}.js`)
    const code = readFileSync(file, 'utf8')
    vm.runInNewContext(code, sandbox, { filename: `assets/${chunkName}.js`, timeout: 5000 })
    const factory = registered.get(`dsh-duckmap/${chunkName}`)
    assert.equal(typeof factory, 'function', `Missing factory for dsh-duckmap/${chunkName}`)
    const mod = factory(hostRequire)
    assert.ok(mod && typeof mod === 'object')
    assert.ok(
      win.__dshWebgisAsync?._m?.[chunkName],
      `Expected dsh-duckmap/${chunkName} to register in window.__dshWebgisAsync._m`,
    )
  }
})

// ============================================================================
// 5. Dual-baseline DSH 0.3.0-rc.5 & 0.4.0-rc.1 compatibility checks
// ============================================================================

test('Dual-baseline DSH 0.3.0-rc.5 & 0.4.0-rc.1: SettingsForms Fail-Open, detectDshVersion, and /webgis/history routes', async () => {
  // 1) Tier 2 host version detection recognizes both 0.3.0-rc.5 and 0.4.0-rc.1
  assert.equal(
    detectDshVersion({
      env: {},
      argvEntry: undefined,
      resolvePackageVersion: (id) => (id === '@deepseek-ai/dsh-session/package.json' ? '0.3.0-rc.5' : undefined),
    }),
    '0.3.0-rc.5',
  )
  assert.equal(
    detectDshVersion({
      env: {},
      argvEntry: undefined,
      resolvePackageVersion: (id) => (id === '@deepseek-ai/dsh-session/package.json' ? '0.4.0-rc.1' : undefined),
    }),
    '0.4.0-rc.1',
  )

  // 2) Config normalizer has no Schemastery toJSON so DSH SettingsForms safely skips auto-generated form
  assert.equal('toJSON' in Config, false)

  // 3) Mount against SettingsForms (0.3.0-rc.5 / 0.4.0-rc.1 shape without installSection) and verify /webgis/history
  const dataDir = mkdtempSync(join(tmpdir(), 'duckmap-dsh-dual-compat-'))
  let routeHandler = null
  const warnings = []
  const settingsFormsStub = {
    configure() { return () => {} },
    describe() { return [] },
  }
  const ctx = {
    get(key) {
      if (key === 'settings') return settingsFormsStub
      return ctx[key]
    },
    tools: {
      register() { return () => {} },
      guard() { return () => {} },
    },
    webServer: {
      register(opts) {
        routeHandler = opts.handler
        return () => { routeHandler = null }
      },
    },
    on() { return () => {} },
    logger: {
      info() {},
      warn(...args) { warnings.push(args.join(' ')) },
      debug() {},
      error() {},
    },
  }

  try {
    const handle = mountDshDuckMapPlugin(ctx, {}, { dataDir })
    assert.equal(warnings.length, 0, `SettingsForms Fail-Open should not warn, got: ${warnings.join('; ')}`)
    assert.equal(typeof routeHandler, 'function')

    const hist = createMockHttpPair('/webgis/history?session=dual-compat-1')
    await routeHandler(hist.req, hist.res)
    assert.equal(hist.res.statusCode, 200)
    const body = JSON.parse(hist.res.bodyText())
    assert.equal(body.ok, true)
    assert.ok(Array.isArray(body.entries))
    assert.equal(body.canUndo, false)
    assert.equal(body.canRedo, false)

    await handle.dispose()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('dsh-file-entry treats DSH 0.3/0.4 data-files-entry="directory" consistently (allows .gdb, skips non-.gdb dirs)', () => {
  const listeners = new Map()
  class MockHtmlElement {
    constructor(attrs = {}) {
      this.attrs = new Map(Object.entries(attrs))
    }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    hasAttribute(k) { return this.attrs.has(k) }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    removeAttribute(k) { this.attrs.delete(k) }
    closest(sel) {
      if (sel.includes('data-files-entry') && this.attrs.has('data-files-entry')) return this
      return null
    }
  }

  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevHtmlEl = globalThis.HTMLElement
  const prevEl = globalThis.Element
  globalThis.HTMLElement = MockHtmlElement
  globalThis.Element = MockHtmlElement
  globalThis.document = {
    documentElement: { lang: 'zh' },
    body: null,
    addEventListener(ev, fn) { listeners.set(ev, fn) },
    removeEventListener(ev) { listeners.delete(ev) },
  }
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  }

  let dispose
  try {
    dispose = installDshConversationFileEntry({})
    const onPointerDown = listeners.get('pointerdown')
    assert.equal(typeof onPointerDown, 'function')

    // Non-.gdb directory whose name happens to end with .csv must NOT become draggable
    const normalDir = new MockHtmlElement({ 'data-files-entry': 'directory', 'data-files-path': '/ws/archive.csv' })
    onPointerDown({ button: 0, target: normalDir })
    assert.equal(normalDir.hasAttribute('draggable'), false)

    // FileGDB directory (.gdb) with data-files-entry="directory" MUST become draggable
    const gdbDir = new MockHtmlElement({ 'data-files-entry': 'directory', 'data-files-path': '/ws/parcels.gdb' })
    onPointerDown({ button: 0, target: gdbDir })
    assert.equal(gdbDir.getAttribute('draggable'), 'true')

    // Regular GIS file row MUST become draggable
    const fileRow = new MockHtmlElement({ 'data-files-entry': 'file', 'data-files-path': '/ws/roads.geojson' })
    onPointerDown({ button: 0, target: fileRow })
    assert.equal(fileRow.getAttribute('draggable'), 'true')
  } finally {
    dispose?.()
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.HTMLElement = prevHtmlEl
    globalThis.Element = prevEl
  }
})
