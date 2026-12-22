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

const SRC = resolve(import.meta.dirname, '../src')

test('MapView mounts surface overlays inside the map stage so import/save prompts and toasts are rendered', () => {
  const mapView = readFileSync(resolve(SRC, 'MapView.tsx'), 'utf8')
  assert.match(mapView, /import \{ SurfaceOverlays \} from '\.\/SurfaceOverlays\.js'/)
  assert.match(mapView, /<SurfaceOverlays t=\{t\} \/>/)
  assert.match(mapView, /<MapCanvas|<div[^>]*styles\.mapStage/)
  // The overlay must sit before the mapStage closing tag, not in an unreachable branch.
  const overlayIdx = mapView.indexOf('<SurfaceOverlays t={t} />')
  const lastStageClose = mapView.lastIndexOf('</div>\n  )\n}')
  assert.ok(overlayIdx > 0 && lastStageClose > overlayIdx)
})

test('SurfaceOverlays subscribes to pending project import prompt, layer selection, and entry toast stores', () => {
  const overlay = readFileSync(resolve(SRC, 'SurfaceOverlays.tsx'), 'utf8')
  for (const token of [
    'usePendingProjectImport()',
    'resolveProjectImportMode(',
    'usePendingLayerSelection()',
    'resolveLayerSelection()',
    'useFileEntryToast()',
    'MultiLayerSelectDialog',
    "t('project.openTitle')",
    "t('project.openDesc'",
    "t('project.appendBtn')",
    "t('project.replaceBtn')",
    "t('project.cancelBtn')",
  ]) {
    assert.ok(overlay.includes(token), `SurfaceOverlays should include ${token}`)
  }
  assert.doesNotMatch(overlay, /dangerouslySetInnerHTML/)
})

test('no pending project prompt caller is left without a subscriber in the web-ui', () => {
  // Opening a .dmap/.dmapkg/.rgis project via file picker awaits requestProjectImportMode();
  // a missing subscriber causes the open flow to hang silently with no error.
  const src = ['MapView.tsx', 'SurfaceOverlays.tsx'].map((f) => readFileSync(resolve(SRC, f), 'utf8')).join('\n')
  assert.match(src, /usePendingProjectImport\(\)/)
  assert.match(src, /resolveProjectImportMode\('replace'\)/)
})
