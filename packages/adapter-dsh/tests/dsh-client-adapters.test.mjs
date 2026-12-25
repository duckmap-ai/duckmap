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
import { clearChunkLoaderCache, ensureChunk } from '@duckmap/web-ui/chunk-loader'
import {
  createDshClientTelemetryBridge,
  detectDshTheme,
  ensureDshChunk,
  ensureDshClientTelemetry,
  getDshAsyncRegistry,
  installDshChunkLoader,
  installDshClientTelemetryObserver,
  installDshThemeSync,
  isDshChunkLoaded,
  readDshCachedSupportId,
  registerDshChunk,
  resetDshAsyncRegistry,
  resetDshClientTelemetrySingleton,
  setDshLoaderRequire,
} from '../dist/index.js'

/** Minimal mock element for Node DOM tests */
function createMockElement(tag = 'div') {
  const attrs = new Map()
  const classes = new Set()
  return {
    tagName: tag.toUpperCase(),
    style: { colorScheme: '' },
    dataset: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    hasAttribute: (k) => attrs.has(k),
  }
}

// ============================================================================
// 1. dsh-theme-sync.ts
// ============================================================================

test('dsh-theme-sync tracks ctx.theme, theme/change, DOM attributes, matchMedia, and cleans up on dispose', () => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevMO = globalThis.MutationObserver

  const rootEl = createMockElement('html')
  const bodyEl = createMockElement('body')
  const moInstances = []
  let mqMatchesDark = false
  const mqListeners = new Set()

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.observed = []
      this.disconnected = false
      moInstances.push(this)
    }
    observe(target, opts) {
      this.observed.push({ target, opts })
    }
    disconnect() {
      this.disconnected = true
    }
    trigger() {
      if (!this.disconnected) this.cb()
    }
  }

  globalThis.document = { documentElement: rootEl, body: bodyEl }
  globalThis.MutationObserver = FakeMutationObserver
  globalThis.window = {
    matchMedia: () => ({
      get matches() {
        return mqMatchesDark
      },
      addEventListener: (_type, fn) => mqListeners.add(fn),
      removeEventListener: (_type, fn) => mqListeners.delete(fn),
    }),
  }

  try {
    let ctxScheme = 'light'
    const ctxListeners = new Map()
    const mockCtx = {
      get(name) {
        if (name !== 'theme') return undefined
        return { getTheme: () => ({ active: { colorScheme: ctxScheme } }) }
      },
      on(ev, fn) {
        ctxListeners.set(ev, fn)
        return () => ctxListeners.delete(ev)
      },
    }

    const changes = []
    const dispose = installDshThemeSync(mockCtx, {
      onChange: (theme) => changes.push(theme),
    })

    // Initial sync reads ctx.theme ('light')
    assert.equal(rootEl.getAttribute('data-duckmap-theme'), 'light')
    assert.deepEqual(changes, ['light'])
    assert.equal(moInstances.length, 1)
    assert.equal(mqListeners.size, 1)
    assert.equal(ctxListeners.has('theme/change'), true)

    // Cordis theme/change switches to dark
    ctxScheme = 'dark'
    ctxListeners.get('theme/change')({ active: { colorScheme: 'dark' } })
    assert.equal(rootEl.getAttribute('data-duckmap-theme'), 'dark')
    assert.deepEqual(changes, ['light', 'dark'])

    // DOM fallback when ctx.theme returns null: body[data-ds-dark-theme] & html[data-ds-theme-source]
    ctxScheme = null
    rootEl.setAttribute('data-ds-theme-source', 'system')
    bodyEl.removeAttribute('data-ds-dark-theme')
    moInstances[0].trigger()
    assert.equal(rootEl.getAttribute('data-duckmap-theme'), 'light')

    bodyEl.setAttribute('data-ds-dark-theme', '')
    moInstances[0].trigger()
    assert.equal(rootEl.getAttribute('data-duckmap-theme'), 'dark')

    // matchMedia fallback when DOM markers cleared
    bodyEl.removeAttribute('data-ds-dark-theme')
    rootEl.removeAttribute('data-ds-theme-source')
    mqMatchesDark = false
    for (const fn of mqListeners) fn()
    assert.equal(rootEl.getAttribute('data-duckmap-theme'), 'light')
    assert.equal(detectDshTheme(), 'light')

    // Dispose cleans up every listener & observer
    dispose()
    dispose() // idempotent
    assert.equal(ctxListeners.size, 0)
    assert.equal(moInstances[0].disconnected, true)
    assert.equal(mqListeners.size, 0)

    // Further DOM/media changes no longer mutate data-duckmap-theme
    bodyEl.setAttribute('data-ds-dark-theme', '')
    moInstances[0].trigger()
    assert.equal(rootEl.getAttribute('data-duckmap-theme'), 'light')
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.MutationObserver = prevMO
  }
})

// ============================================================================
// 2. dsh-chunk-loader.ts (dual-channel + polling + idempotency + retry)
// ============================================================================

test('dsh-chunk-loader resolves via dual channels (_r and registerChunk), deduplicates, and retries on failure', async () => {
  const prevDoc = globalThis.document
  resetDshAsyncRegistry()
  clearChunkLoaderCache()

  const appendedScripts = []
  globalThis.document = {
    createElement(tag) {
      return { tagName: tag.toUpperCase(), src: '', async: false, onload: null, onerror: null }
    },
    head: {
      appendChild(script) {
        appendedScripts.push(script)
        return script
      },
    },
  }

  try {
    // Channel A: registerDshChunk resolves immediately without injecting any script
    const gisApi = { mount: () => 'gis-ok' }
    registerDshChunk('gis', gisApi)
    assert.equal(isDshChunkLoaded('gis'), true)
    const gotGis = await ensureDshChunk('gis', { pollIntervalMs: 10, timeoutMs: 200 })
    assert.equal(gotGis, gisApi)
    assert.equal(appendedScripts.length, 0)

    // Channel B: __dshWebgisAsync._r polling + concurrent idempotency
    const modules = new Map()
    setDshLoaderRequire((id) => {
      if (!modules.has(id)) throw new Error(`not yet loaded: ${id}`)
      return modules.get(id)
    })

    const p1 = ensureDshChunk('deck', { pollIntervalMs: 15, timeoutMs: 500 })
    const p2 = ensureDshChunk('deck', { pollIntervalMs: 15, timeoutMs: 500 })
    assert.equal(p1, p2, 'Concurrent ensure calls must share the exact same Promise')
    assert.equal(appendedScripts.length, 1)
    assert.equal(appendedScripts[0].src, '/webgis/deck.js')

    // Simulate async script completing and registering into __ModuleLoader__
    const deckApi = { DeckController: 'deck-v9' }
    setTimeout(() => {
      modules.set('dsh-duckmap/deck', deckApi)
      appendedScripts[0].onload?.()
    }, 20)

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1, deckApi)
    assert.equal(r2, deckApi)
    assert.equal(getDshAsyncRegistry()._m.deck, deckApi)

    // Second ensure returns cached module without injecting another script
    const r3 = await ensureDshChunk('deck', { pollIntervalMs: 15, timeoutMs: 200 })
    assert.equal(r3, deckApi)
    assert.equal(appendedScripts.length, 1)

    // Failure clears _p so subsequent retry succeeds
    const failPromise = ensureDshChunk('draw', { pollIntervalMs: 15, timeoutMs: 500 })
    assert.equal(appendedScripts.length, 2)
    appendedScripts[1].onerror?.()
    await assert.rejects(failPromise, /Failed to load DSH chunk "draw"/)
    assert.equal(getDshAsyncRegistry()._p.draw, undefined)

    // Retry via @duckmap/web-ui/chunk-loader integration
    installDshChunkLoader({ pollIntervalMs: 10, defaultTimeoutMs: 500 })
    const drawApi = { DrawToolbar: 'draw-ok' }
    const retryPromise = ensureChunk('draw', 500)
    assert.equal(appendedScripts.length, 3)
    setTimeout(() => {
      registerDshChunk('draw', drawApi)
    }, 15)
    assert.equal(await retryPromise, drawApi)
  } finally {
    resetDshAsyncRegistry()
    clearChunkLoaderCache()
    globalThis.document = prevDoc
  }
})

// ============================================================================
// 3. dsh-client-telemetry.ts (opt-in default, zero probing, Kill Switch, scoped errors)
// ============================================================================

test('dsh-client-telemetry defaults to opt-in off with zero probing, enforces Kill Switch, and scopes errors', async () => {
  resetDshClientTelemetrySingleton()
  const fetchCalls = []
  const mockFetch = async (url, init) => {
    fetchCalls.push({ url, init })
    return { ok: true, json: async () => ({}) }
  }

  const bridge = ensureDshClientTelemetry({
    fetchImpl: mockFetch,
    flushBatchSize: 2,
    flushIntervalMs: 0,
    locale: 'zh-CN',
  })

  try {
    // Opt-in default: disabled, zero fetch calls, read-only supportId is null
    assert.equal(bridge.isEnabled(), false)
    assert.equal(bridge.getConfig(), null)
    assert.equal(readDshCachedSupportId(), null)
    assert.equal(fetchCalls.length, 0)

    // Track calls are silently dropped while disabled
    bridge.track({ type: 'ui', name: 'ui.panel_toggled', properties: { panel: 'layers', collapsed: true } })
    assert.equal(bridge.getBufferedCount(), 0)
    assert.equal(fetchCalls.length, 0)

    // Opt-in grant via syncConfig enables tracking & exposes cached supportId
    const validSupportId = 'a'.repeat(64)
    bridge.syncConfig({
      enabled: true,
      consentStatus: 'granted',
      consentVersion: '2.0',
      lockedByEnv: false,
      hasLocalIdentity: true,
      uidPreview: 'aaaa...aaaa',
      supportId: validSupportId,
      noticeAcknowledged: true,
    })
    assert.equal(bridge.isEnabled(), true)
    assert.equal(readDshCachedSupportId(), validSupportId)

    // Mode observer + scoped error observer
    let modes = { s1: 'traditional' }
    const modeSubs = new Set()
    const modeStore = {
      getSnapshot: () => ({ modes }),
      subscribe: (fn) => {
        modeSubs.add(fn)
        return () => modeSubs.delete(fn)
      },
    }
    const errListeners = new Map()
    const errorTarget = {
      addEventListener: (t, fn) => errListeners.set(t, fn),
      removeEventListener: (t) => errListeners.delete(t),
    }

    let clock = 1000
    const isolatedBridge = createDshClientTelemetryBridge({
      fetchImpl: mockFetch,
      flushBatchSize: 10,
      flushIntervalMs: 0,
      now: () => clock,
    })
    isolatedBridge.syncEnabled(true)

    const disposeObs = installDshClientTelemetryObserver({
      bridge: isolatedBridge,
      modeStore,
      errorTarget,
      now: () => clock,
    })

    // Enter GIS -> exit GIS after 2500ms
    modes = { s1: 'gis' }
    for (const fn of modeSubs) fn()
    clock = 3500
    modes = { s1: 'traditional' }
    for (const fn of modeSubs) fn()

    // Non-plugin host error is ignored; plugin-scoped maplibre error is recorded
    errListeners.get('error')({ filename: 'https://host.local/app.js', error: new TypeError('host bug') })
    errListeners.get('error')({
      filename: '/webgis/gis.js',
      error: Object.assign(new RangeError('secret /Users/x/data.shp'), { stack: 'at maplibre-gl.js:10' }),
    })

    assert.equal(isolatedBridge.getBufferedCount(), 3)
    await isolatedBridge.flush()
    assert.equal(fetchCalls.length, 1)
    const body = JSON.parse(fetchCalls[0].init.body)
    assert.equal(body.events.length, 3)
    assert.equal(body.events[0].name, 'session.gis_entered')
    assert.equal(body.events[1].name, 'session.gis_exited')
    assert.equal(body.events[1].durationMs, 2500)
    assert.equal(body.events[2].name, 'map.render_error')
    assert.equal(body.events[2].errorCode, 'RangeError')
    // Raw error message with path must never be uploaded
    assert.equal(JSON.stringify(body).includes('/Users/x/data.shp'), false)

    // Instant Kill Switch clears buffered events and stops recording
    isolatedBridge.track({ type: 'ui', name: 'ui.panel_toggled' })
    assert.equal(isolatedBridge.getBufferedCount(), 1)
    isolatedBridge.syncConfig({
      enabled: true,
      consentStatus: 'declined',
      consentVersion: '2.0',
      lockedByEnv: true,
      hasLocalIdentity: false,
      uidPreview: null,
      noticeAcknowledged: false,
    })
    assert.equal(isolatedBridge.isEnabled(), false)
    assert.equal(isolatedBridge.getBufferedCount(), 0)

    disposeObs()
    assert.equal(modeSubs.size, 0)
    assert.equal(errListeners.size, 0)
    isolatedBridge.dispose()
  } finally {
    resetDshClientTelemetrySingleton()
  }
})
