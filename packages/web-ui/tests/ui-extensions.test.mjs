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
import { listUiExtensions } from '../dist/bridge/types.js'

test('listUiExtensions returns generic slot entries sorted by order then id without mutating source', () => {
  const PanelB = () => null
  const PanelA = () => null
  const Menu = () => null
  const bridge = {
    uiExtensions: [
      { id: 'z-panel', slot: 'map-panel', title: 'Z', order: 20, component: PanelB },
      { id: 'a-panel', slot: 'map-panel', title: 'A', order: 20, component: PanelA },
      { id: 'first-panel', slot: 'map-panel', title: 'First', order: 1, component: PanelA },
      { id: 'layer-menu', slot: 'layer-panel-menu', title: 'Layer Menu', component: Menu },
    ],
  }
  const mapPanels = listUiExtensions(bridge, 'map-panel')
  assert.deepEqual(mapPanels.map((e) => e.id), ['first-panel', 'a-panel', 'z-panel'])
  assert.equal(bridge.uiExtensions[0].id, 'z-panel', 'source array must not be reordered in place')
  assert.deepEqual(listUiExtensions(bridge, 'layer-panel-menu').map((e) => e.id), ['layer-menu'])
  assert.deepEqual(listUiExtensions(bridge, 'settings-section'), [])
  assert.deepEqual(listUiExtensions(null, 'map-panel'), [])
  assert.deepEqual(listUiExtensions(undefined, 'map-panel'), [])
})
