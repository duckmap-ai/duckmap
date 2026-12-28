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
import { buildDesktopPopoutUrl, detectSurfaceProfile } from '../dist/bridge/surface-profile.js'
import { resolveSaveTierOrder } from '../dist/save-adapter.js'

test('detectSurfaceProfile: desktop full browser enables picker and side-by-side drawers', () => {
  const p = detectSurfaceProfile({
    hostKind: 'standalone',
    search: '?session=mcp&lang=zh',
    href: 'http://127.0.0.1:18920/?session=mcp&lang=zh',
    isIframe: false,
    viewportWidth: 1440,
    hasSaveFilePicker: true,
    hasClipboard: true,
    userAgent: 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36',
  })
  assert.equal(p.mode, 'desktop')
  assert.equal(p.compact, false)
  assert.equal(p.showTopBar, true)
  assert.equal(p.canFileSystemPicker, true)
  assert.equal(p.canPopout, false)
  assert.equal(p.popoutUrl, null)
  assert.equal(p.exclusiveDrawers, false)
  assert.equal(p.defaultDrawerDock, 'right')
  assert.equal(p.preferCollapsedLayerPanel, false)
})

test('detectSurfaceProfile: ?embed=1&topbar=0 activates embedded compact mode with clean popoutUrl', () => {
  const p = detectSurfaceProfile({
    hostKind: 'mcp',
    search: '?session=s1&lang=en&embed=1&topbar=0&theme=dark',
    href: 'http://127.0.0.1:18920/?session=s1&lang=en&embed=1&topbar=0&theme=dark',
    isIframe: false,
    viewportWidth: 1280,
    hasSaveFilePicker: true,
    hasClipboard: true,
    userAgent: 'Mozilla/5.0 Chrome/131.0.0.0',
  })
  assert.equal(p.mode, 'embedded')
  assert.equal(p.compact, true)
  assert.equal(p.showTopBar, false)
  assert.equal(p.canFileSystemPicker, false)
  assert.equal(p.canPopout, true)
  assert.equal(p.popoutUrl, 'http://127.0.0.1:18920/?session=s1&lang=en&theme=dark')
  assert.equal(p.exclusiveDrawers, true)
  assert.equal(p.defaultDrawerDock, 'bottom')
  assert.equal(p.preferCollapsedLayerPanel, true)
})

test('detectSurfaceProfile: iframe or narrow viewport adapts automatically without query flags', () => {
  const iframeProfile = detectSurfaceProfile({
    isIframe: true,
    viewportWidth: 1200,
    href: 'http://127.0.0.1:18920/?session=abc',
    hasSaveFilePicker: true,
  })
  assert.equal(iframeProfile.mode, 'embedded')
  assert.equal(iframeProfile.canFileSystemPicker, false)
  assert.equal(iframeProfile.canPopout, true)
  assert.equal(iframeProfile.popoutUrl, 'http://127.0.0.1:18920/?session=abc')

  const narrowDesktop = detectSurfaceProfile({
    isIframe: false,
    viewportWidth: 840,
    href: 'http://127.0.0.1:18920/?session=abc',
    hasSaveFilePicker: true,
  })
  assert.equal(narrowDesktop.mode, 'desktop')
  assert.equal(narrowDesktop.compact, true)
  assert.equal(narrowDesktop.exclusiveDrawers, true)
  assert.equal(narrowDesktop.defaultDrawerDock, 'bottom')
  assert.equal(narrowDesktop.preferCollapsedLayerPanel, true)
})

test('detectSurfaceProfile: DSH host-plugin keeps the workbench top bar by default', () => {
  const p = detectSurfaceProfile({
    hostKind: 'dsh',
    viewportWidth: 1400,
  })
  assert.equal(p.mode, 'host-plugin')
  assert.equal(p.showTopBar, true)
  assert.equal(p.canPopout, false)
})

test('detectSurfaceProfile: DSH host-plugin still honors explicit showTopBar=false', () => {
  const p = detectSurfaceProfile({
    hostKind: 'dsh',
    viewportWidth: 1400,
    explicitShowTopBar: false,
  })
  assert.equal(p.mode, 'host-plugin')
  assert.equal(p.showTopBar, false)
})

test('detectSurfaceProfile: desktop hostKind keeps Electron userAgent in desktop mode', () => {
  const electronUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Electron/45.8.2 Safari/537.36'
  const p = detectSurfaceProfile({
    hostKind: 'desktop',
    search: '?session=mcp&lang=zh',
    href: 'http://127.0.0.1:18920/?session=mcp&lang=zh',
    isIframe: false,
    viewportWidth: 1440,
    hasSaveFilePicker: true,
    hasClipboard: true,
    userAgent: electronUA,
  })
  assert.equal(p.mode, 'desktop')
  assert.equal(p.canPopout, false)
  assert.equal(p.popoutUrl, null)
  assert.equal(p.canFileSystemPicker, true)
  assert.equal(p.defaultDrawerDock, 'right')
  assert.equal(p.exclusiveDrawers, false)
  assert.equal(p.preferCollapsedLayerPanel, false)
})

test('detectSurfaceProfile: standalone hostKind on Electron userAgent still detects embedded', () => {
  const electronUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Electron/45.8.2 Safari/537.36'
  const p = detectSurfaceProfile({
    hostKind: 'standalone',
    search: '',
    href: 'http://127.0.0.1:18920/',
    isIframe: false,
    viewportWidth: 1440,
    hasSaveFilePicker: true,
    hasClipboard: true,
    userAgent: electronUA,
  })
  assert.equal(p.mode, 'embedded')
})

test('buildDesktopPopoutUrl strips embed/compact/topbar while keeping session and theme', () => {
  assert.equal(
    buildDesktopPopoutUrl('http://127.0.0.1:18920/?session=demo&embed=1&compact=1&topbar=0&theme=light'),
    'http://127.0.0.1:18920/?session=demo&theme=light',
  )
})

test('resolveSaveTierOrder prioritizes picker on desktop and workspace-save on embedded', () => {
  assert.deepEqual(
    resolveSaveTierOrder({ canFileSystemPicker: true, hasWorkspaceSave: true }),
    ['picker', 'workspace-save', 'blob-download'],
  )
  assert.deepEqual(
    resolveSaveTierOrder({ canFileSystemPicker: false, hasWorkspaceSave: true }),
    ['workspace-save', 'blob-download'],
  )
  assert.deepEqual(
    resolveSaveTierOrder({ canFileSystemPicker: false, hasWorkspaceSave: false }),
    ['blob-download'],
  )
})
