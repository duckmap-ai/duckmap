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
import {
  enterMapMaximize,
  exitMapMaximize,
  hideHostRightbar,
  isHostRightbarCollapsed,
  isHostSidebarCollapsed,
  resetGisLayout,
  setChatMinimized,
  showHostRightbar,
  toggleChatInMaximize,
  toggleMapMaximize,
  useChatMinimized,
  useHostSidebarCollapsed,
  useMapMaximized,
} from '../dist/gis-layout-store.js'

const RECT = { width: 24, height: 24, right: 24, bottom: 24, left: 0, top: 0 }

function createMockEnv() {
  const rootAttrs = new Map()
  const root = {
    style: { removeProperty() {}, setProperty() {} },
    setAttribute(k, v) { rootAttrs.set(k, String(v)) },
    removeAttribute(k) { rootAttrs.delete(k) },
    hasAttribute(k) { return rootAttrs.has(k) },
    getAttribute(k) { return rootAttrs.get(k) ?? null },
  }
  const frameAttrs = new Set()
  const frame = {
    hasAttribute(k) { return frameAttrs.has(k) },
    setAttribute(k) { frameAttrs.add(k) },
    removeAttribute(k) { frameAttrs.delete(k) },
  }
  const overlay = { parentElement: frame }
  const rb = {
    width: 0,
    getBoundingClientRect() {
      return { ...RECT, width: rb.width }
    },
  }
  const clicks = {
    sidebarToggle: 0,
    sidebarOpener: 0,
    rightToggle: 0,
    rightExpand: 0,
  }
  const buttonDefs = {
    '[data-sidebar-toggle]': {
      visible: true,
      click() {
        clicks.sidebarToggle++
        frameAttrs.add('data-sidebar-collapsed')
      },
    },
    '[data-sidebar-opener]': {
      visible: true,
      click() {
        clicks.sidebarOpener++
        frameAttrs.delete('data-sidebar-collapsed')
      },
    },
    '[data-sidebar-right-toggle]': {
      visible: true,
      click() {
        clicks.rightToggle++
        frameAttrs.add('data-rightbar-collapsed')
        rb.width = 0
      },
    },
    '[data-sidebar-right-expand]': {
      visible: true,
      click() {
        clicks.rightExpand++
        frameAttrs.delete('data-rightbar-collapsed')
        rb.width = 320
      },
    },
  }
  let observerCallback = null
  class FakeMutationObserver {
    constructor(cb) {
      observerCallback = cb
    }
    observe() {}
    disconnect() {}
  }
  const doc = {
    documentElement: root,
    querySelector(selector) {
      if (selector === '[data-shell-overlay]') return overlay
      if (selector === '[data-rightbar-col]') return rb
      return null
    },
    querySelectorAll(selector) {
      const def = buttonDefs[selector]
      if (!def || !def.visible) return []
      return [{
        getBoundingClientRect: () => (def.visible ? RECT : { ...RECT, width: 0, height: 0 }),
        click: () => def.click(),
      }]
    },
  }
  return {
    root,
    frame,
    frameAttrs,
    rb,
    clicks,
    buttonDefs,
    doc,
    FakeMutationObserver,
    triggerObserver() {
      observerCallback?.()
    },
  }
}

function installEnv() {
  const env = createMockEnv()
  const prevDoc = globalThis.document
  const prevMO = globalThis.MutationObserver
  const prevStore = globalThis.__webgisGisLayoutStore
  if (prevStore?.observer?.disconnect) prevStore.observer.disconnect()
  delete globalThis.__webgisGisLayoutStore
  globalThis.document = env.doc
  globalThis.MutationObserver = env.FakeMutationObserver
  const cleanup = () => {
    globalThis.__webgisGisLayoutStore?.observer?.disconnect?.()
    delete globalThis.__webgisGisLayoutStore
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevMO === undefined) delete globalThis.MutationObserver
    else globalThis.MutationObserver = prevMO
    if (prevStore !== undefined) globalThis.__webgisGisLayoutStore = prevStore
  }
  return { env, cleanup }
}

test('gis-layout-store exports the maximize, rightbar and layout hooks', () => {
  assert.equal(typeof useMapMaximized, 'function')
  assert.equal(typeof useChatMinimized, 'function')
  assert.equal(typeof useHostSidebarCollapsed, 'function')
  assert.equal(typeof enterMapMaximize, 'function')
  assert.equal(typeof exitMapMaximize, 'function')
  assert.equal(typeof toggleMapMaximize, 'function')
  assert.equal(typeof toggleChatInMaximize, 'function')
  assert.equal(typeof resetGisLayout, 'function')
  assert.equal(typeof isHostRightbarCollapsed, 'function')
  assert.equal(typeof hideHostRightbar, 'function')
  assert.equal(typeof showHostRightbar, 'function')
})

test('enterMapMaximize hides host sidebar and rightbar, sets root marker and minimizes chat', () => {
  const { env, cleanup } = installEnv()
  try {
    env.rb.width = 320 // rightbar expanded
    assert.equal(isHostSidebarCollapsed(), false)
    assert.equal(isHostRightbarCollapsed(), false)

    enterMapMaximize()
    const store = globalThis.__webgisGisLayoutStore
    assert.equal(store.state.mapMaximized, true)
    assert.equal(store.state.chatMinimized, true)
    assert.equal(store.prevSidebarCollapsed, false)
    assert.equal(store.prevRightbarCollapsed, false)
    assert.equal(env.clicks.sidebarToggle, 1)
    assert.equal(env.clicks.rightToggle, 1)
    assert.equal(env.frame.hasAttribute('data-sidebar-collapsed'), true)
    assert.equal(env.frame.hasAttribute('data-rightbar-collapsed'), true)
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), true)

    // Idempotent re-entry does not overwrite the recorded host state
    env.triggerObserver()
    enterMapMaximize()
    assert.equal(env.clicks.sidebarToggle, 1)
    assert.equal(env.clicks.rightToggle, 1)
    assert.equal(store.prevSidebarCollapsed, false)
    assert.equal(env.root.hasAttribute('data-webgis-sidebar-collapsed'), true)
  } finally {
    cleanup()
  }
})

test('toggleChatInMaximize toggles the chat panel while keeping map maximized and left sidebar hidden', () => {
  const { env, cleanup } = installEnv()
  try {
    env.rb.width = 320
    // Not maximized: no-op
    toggleChatInMaximize()
    assert.equal(globalThis.__webgisGisLayoutStore.state.mapMaximized, false)
    assert.equal(globalThis.__webgisGisLayoutStore.state.chatMinimized, false)

    enterMapMaximize()
    env.triggerObserver()
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), true)
    assert.equal(globalThis.__webgisGisLayoutStore.state.chatMinimized, true)

    toggleChatInMaximize()
    assert.equal(globalThis.__webgisGisLayoutStore.state.mapMaximized, true)
    assert.equal(globalThis.__webgisGisLayoutStore.state.chatMinimized, false)
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), false)
    assert.equal(env.root.hasAttribute('data-webgis-sidebar-collapsed'), true)

    toggleChatInMaximize()
    assert.equal(globalThis.__webgisGisLayoutStore.state.mapMaximized, true)
    assert.equal(globalThis.__webgisGisLayoutStore.state.chatMinimized, true)
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), true)
  } finally {
    cleanup()
  }
})

test('exitMapMaximize restores expanded host sidebar/rightbar recorded on entry', () => {
  const { env, cleanup } = installEnv()
  try {
    env.rb.width = 320
    enterMapMaximize()
    env.triggerObserver()
    assert.equal(env.frame.hasAttribute('data-sidebar-collapsed'), true)
    assert.equal(env.frame.hasAttribute('data-rightbar-collapsed'), true)

    exitMapMaximize()
    assert.equal(globalThis.__webgisGisLayoutStore.state.mapMaximized, false)
    assert.equal(globalThis.__webgisGisLayoutStore.state.chatMinimized, false)
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), false)
    assert.equal(env.clicks.sidebarOpener, 1)
    assert.equal(env.clicks.rightExpand, 1)
    assert.equal(env.frame.hasAttribute('data-sidebar-collapsed'), false)
    assert.equal(env.frame.hasAttribute('data-rightbar-collapsed'), false)
  } finally {
    cleanup()
  }
})

test('exitMapMaximize keeps already-collapsed host columns untouched', () => {
  const { env, cleanup } = installEnv()
  try {
    env.frameAttrs.add('data-sidebar-collapsed')
    env.frameAttrs.add('data-rightbar-collapsed')
    env.rb.width = 0
    // Sync observer state so sidebarCollapsed starts as true
    isHostSidebarCollapsed()
    enterMapMaximize()
    assert.equal(globalThis.__webgisGisLayoutStore.prevSidebarCollapsed, true)
    assert.equal(globalThis.__webgisGisLayoutStore.prevRightbarCollapsed, true)
    assert.equal(env.clicks.sidebarToggle, 0)
    assert.equal(env.clicks.rightToggle, 0)
    exitMapMaximize()
    assert.equal(env.clicks.sidebarOpener, 0)
    assert.equal(env.clicks.rightExpand, 0)
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), false)
  } finally {
    cleanup()
  }
})

test('toggleMapMaximize toggles between maximize and restore, and resetGisLayout clears stale state', () => {
  const { env, cleanup } = installEnv()
  try {
    env.rb.width = 320
    toggleMapMaximize()
    assert.equal(globalThis.__webgisGisLayoutStore.state.mapMaximized, true)
    env.triggerObserver()
    toggleMapMaximize()
    env.triggerObserver()
    assert.equal(globalThis.__webgisGisLayoutStore.state.mapMaximized, false)
    assert.equal(globalThis.__webgisGisLayoutStore.state.chatMinimized, false)
    assert.equal(globalThis.__webgisGisLayoutStore.state.sidebarCollapsed, false)
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), false)
    assert.equal(env.clicks.sidebarToggle, 1)
    assert.equal(env.clicks.sidebarOpener, 1)
    assert.equal(env.clicks.rightExpand, 1)

    // resetGisLayout exits maximize and restores host chrome so --webgis-chat-width never stays 0px
    enterMapMaximize()
    env.triggerObserver()
    const beforeOpener = env.clicks.sidebarOpener
    resetGisLayout()
    assert.equal(globalThis.__webgisGisLayoutStore.state.mapMaximized, false)
    assert.equal(globalThis.__webgisGisLayoutStore.state.chatMinimized, false)
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), false)
    assert.equal(env.clicks.sidebarOpener, beforeOpener + 1)
    assert.equal(env.clicks.rightExpand, 2)
    resetGisLayout()
    assert.equal(env.clicks.sidebarOpener, beforeOpener + 1, 'repeated reset must be a no-op')

    // setChatMinimized keeps the root marker in sync (only when maximized)
    env.triggerObserver()
    setChatMinimized(true)
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), false)
    enterMapMaximize()
    setChatMinimized(false)
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), false)
    setChatMinimized(true)
    assert.equal(env.root.hasAttribute('data-webgis-maximized'), true)
  } finally {
    cleanup()
  }
})

test('host rightbar helpers tolerate missing DOM and fall back to measured width', () => {
  const prevDoc = globalThis.document
  try {
    delete globalThis.document
    assert.equal(isHostRightbarCollapsed(), true)
    assert.equal(hideHostRightbar(), true)
    assert.equal(showHostRightbar(), false)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }

  const { env, cleanup } = installEnv()
  try {
    // Missing host frame => safe collapsed=true
    env.doc.querySelector = (selector) => (selector === '[data-shell-overlay]' ? null : null)
    assert.equal(isHostRightbarCollapsed(), true)

    // Frame present without the collapsed attr falls back to [data-rightbar-col] width
    env.doc.querySelector = (selector) => {
      if (selector === '[data-shell-overlay]') return { parentElement: env.frame }
      if (selector === '[data-rightbar-col]') return env.rb
      return null
    }
    env.rb.width = 0
    assert.equal(isHostRightbarCollapsed(), true)
    env.rb.width = 280
    assert.equal(isHostRightbarCollapsed(), false)
    // No visible toggle button => false; CSS fallback html[data-webgis-maximized] covers the map
    env.buttonDefs['[data-sidebar-right-toggle]'].visible = false
    assert.equal(hideHostRightbar(), false)
    assert.equal(showHostRightbar(), true)
    env.frameAttrs.add('data-rightbar-collapsed')
    assert.equal(isHostRightbarCollapsed(), true)
    assert.equal(showHostRightbar(), true)
    assert.equal(env.clicks.rightExpand, 1)
  } finally {
    cleanup()
  }
})
