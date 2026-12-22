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

const SRC = new URL('../src/', import.meta.url)
const read = (rel) => readFileSync(resolve(SRC.pathname, rel), 'utf8')

const workbench = read('workbench/DuckMapWorkbench.tsx')
const layerPanel = read('LayerPanel.tsx')
const mapView = read('MapView.tsx')
const configCard = read('WebgisConfigCard.tsx')
const surfaceProfile = read('bridge/surface-profile.ts')

test('workbench topbar hosts the map-level menu slot and removes new-canvas / language / theme buttons', () => {
  assert.match(workbench, /WorkbenchTopbarSlotTarget/)
  assert.match(workbench, /data-workbench-map-menu-slot/)
  assert.doesNotMatch(workbench, /newBlankCanvas|handleCreateBlankCanvas|creatingBlank/)
  assert.doesNotMatch(mapView, /sessionMismatchNewBlank|newBlankCanvas/)
  assert.doesNotMatch(workbench, /workbench\.switchLang|workbench\.themeLight|workbench\.themeDark/)
})

test('LayerPanel portals map-level controls into the workbench topbar and keeps layer head compact', () => {
  assert.match(layerPanel, /import \{ createPortal \} from 'react-dom'/)
  assert.match(layerPanel, /useWorkbenchTopbarSlot\(\)/)
  assert.match(layerPanel, /createPortal\(mapMenuControls, topbarMenuSlot\)/)
  assert.match(layerPanel, /styles\.layerPanelHeadTitle/)
  assert.match(layerPanel, /styles\.mapMenuFallbackCard/)
})

test('language and appearance switches live in the workbench settings card', () => {
  assert.match(configCard, /onLocaleChange\?:/)
  assert.match(configCard, /onThemeChange\?:/)
  assert.match(configCard, /settings\.languageLabel/)
  assert.match(configCard, /settings\.appearanceLabel/)
  assert.match(workbench, /onLocaleChange=\{handleLocalePreference\}/)
  assert.match(workbench, /onThemeChange=\{handleThemePreference\}/)
})

test('DSH host-plugin surfaces show the workbench topbar by default', () => {
  assert.match(surfaceProfile, /const showTopBar = topbarParam !== null[\s\S]*?: true/)
  assert.match(workbench, /useSurfaceProfile\(hostKind, hostKind === 'dsh' \? true : showTopBar\)/)
  assert.match(workbench, /const renderTopBar = \(hostKind === 'dsh' \|\| showTopBar\) && surface\.showTopBar/)
})

test('topbar connection pill only appears for reconnecting / disconnected states', () => {
  assert.match(workbench, /const showConnStatus = connectionState !== 'connected'/)
  assert.match(workbench, /\{showConnStatus && \(/)
  assert.match(workbench, /data-connection-state=\{connectionState\}/)
})
