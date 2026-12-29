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
import {
  DEFAULT_ISLANDS_TOP_INSET_PX,
  MAP_TOP_INSET_VAR,
  computeTopOverlayInsetPx,
  readMapTopInsetPx,
} from '../dist/map-top-inset.js'

const SRC = new URL('../src/', import.meta.url)
const read = (rel) => readFileSync(resolve(SRC.pathname, rel), 'utf8')

const css = read('webgis.module.css')
const messagesCss = read('messages/messages.module.css')
const tutorCss = read('QuickStartTutor.module.css')
const compareView = read('CompareView.tsx')
const layerPanel = read('LayerPanel.tsx')
const mapView = read('MapView.tsx')
const workbench = read('workbench/DuckMapWorkbench.tsx')
const dshWorkbench = read('workbench/DshGisWorkbench.tsx')

test('map-top-inset helpers compute safe top inset accurately and stay SSR-safe', () => {
  assert.equal(MAP_TOP_INSET_VAR, '--dm-map-top-inset')
  assert.equal(DEFAULT_ISLANDS_TOP_INSET_PX, 48)

  // Normal flow header (no overlay): inset is 0px (no extra whitespace).
  assert.equal(computeTopOverlayInsetPx({ top: 0 }, null), 0)
  assert.equal(computeTopOverlayInsetPx({ top: 0 }, undefined), 0)
  assert.equal(computeTopOverlayInsetPx({ top: 0 }, { bottom: 48, height: 0 }), 0)

  // Floating islands row at top: 10px, height: 38px -> bottom 48px inside root at top 0.
  assert.equal(computeTopOverlayInsetPx({ top: 0 }, { bottom: 48, height: 38 }), 48)
  // Fractional sub-pixel bottom rounds up to avoid 1px overlap.
  assert.equal(computeTopOverlayInsetPx({ top: 10 }, { bottom: 58.2, height: 38.2 }), 49)
  // Overlay above container returns 0.
  assert.equal(computeTopOverlayInsetPx({ top: 100 }, { bottom: 48, height: 38 }), 0)
  // Non-DOM / Node environment returns 0 safely.
  assert.equal(readMapTopInsetPx(null), 0)
})

test('CSS single source of truth: --dm-map-top-inset defaults to 0px and shifts to 48px for floating islands chrome', () => {
  assert.match(css, /:global\(:root\) \{[^}]*--dm-map-top-inset:\s*0px;/)
  assert.match(css, /\.workbenchRoot\[data-desktop-chrome="islands"\] \{[^}]*--dm-map-top-inset:\s*48px;/)
})

test('MapLibre top-left and top-right control rails respect --dm-map-top-inset outranking maplibre-gl.css', () => {
  assert.match(css, /:global\(\.maplibregl-map \.maplibregl-ctrl-top-left\) \{[^}]*top:\s*var\(--dm-map-top-inset, 0px\);/)
  assert.match(css, /:global\(\.maplibregl-map \.maplibregl-ctrl-top-right\) \{[^}]*top:\s*var\(--dm-map-top-inset, 0px\);/)
  assert.match(css, /\.compareRoot \.compareMapLeft :global\(\.maplibregl-ctrl-top-right\) \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 52px\);/)
  assert.match(css, /\.compareSideBySide \.compareMapRight :global\(\.maplibregl-ctrl-top-right\) \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 52px\);/)
})

test('CompareView corner badges clear topbar/islands, stay strictly inside each half-pane, and ellipsis + title full names', () => {
  const badgeBlock = /\.compareBadge \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(badgeBlock, /top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 15px\);/)

  // Left and right half-pane width guards prevent left/right mutual collision in both swipe and side-by-side modes.
  assert.match(css, /\.compareBadgeLeft \{[^}]*left:\s*224px;[^}]*max-width:\s*min\(320px, max\(120px, calc\(50% - 236px\)\)\);/)
  assert.match(css, /\.compareBadgeLeft\[data-layer-open="true"\] \{[^}]*left:\s*358px;[^}]*max-width:\s*min\(320px, max\(96px, calc\(50% - 370px\)\)\);/)
  assert.match(css, /\.compareBadgeRight \{[^}]*right:\s*14px;[^}]*max-width:\s*min\(320px, max\(120px, calc\(50% - 26px\)\)\);/)

  // Both layer text and basemap switcher can flex-shrink and ellipsis cleanly without overflowing the capsule.
  assert.match(css, /\.compareBadgeLayersBtn \{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/)
  assert.match(css, /\.compareBadgeLayersText \{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/)
  assert.match(css, /\.compareBadgeBaseWrap \{[^}]*flex:\s*0 1 auto;[^}]*min-width:\s*0;/)
  assert.match(css, /\.compareBadgeBaseBtn > span:first-child \{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/)
  assert.match(css, /\.compareBadgeLeft \.compareBadgeMenu \{[^}]*left:\s*0;[^}]*right:\s*auto;/)

  // Fallback no-topbar mode shifts compare badges and controls below .mapMenuFallbackCardCollapsed.
  assert.match(css, /\.mapStage\[data-fallback-topbar="true"\] \.compareBadge \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 57px\);/)
  assert.match(mapView, /data-fallback-topbar=\{topbarMenuSlot \? undefined : 'true'\}/)

  // Hovering truncated layer name or basemap name exposes full text via title.
  assert.match(compareView, /title=\{\`\$\{sideLabel\}: \$\{names \|\| emptyLabel\} — \$\{t\('compare\.adjust'\)\}\`\}/)
  assert.match(compareView, /title=\{\`\$\{activeBaseMapName\} — \$\{t\('compare\.switchBaseMap'\)\}\`\}/)
})

test('all audited top-anchored map overlays consume --dm-map-top-inset consistently', () => {
  // LayerPanel (collapsed pill, expanded stack, fallback card, and non-hardcoded inline top + drag clamp).
  assert.match(css, /\.layerStack \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 12px\);/)
  assert.match(css, /\.layerPanelPill \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 12px\);/)
  assert.match(css, /\.layerPanelPillWithMenu \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 54px\);/)
  assert.match(css, /\.mapMenuFallbackCardCollapsed \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 12px\);/)
  assert.match(layerPanel, /readMapTopInsetPx/)
  assert.doesNotMatch(layerPanel, /style=\{\{ left: effPos\.x, top: effPos\.y \}\}/)

  // MapLegendOverlay top-left & top-right corners.
  assert.match(css, /\.mapLegendOverlay\[data-legend-corner="top-right"\] \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 12px\);/)
  assert.match(css, /\.mapLegendOverlay\[data-legend-corner="top-left"\] \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 12px\);/)

  // Toast, banners, collapsed restore pills, attribute/messages/tutor/settings drawers, right docked panels.
  assert.match(css, /\.entryToast \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 14px\);/)
  assert.match(css, /\.collapsedPillsStack \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 12px\);/)
  assert.match(css, /\.iframeCollapsedPill \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 12px\);/)
  assert.match(css, /\.attrDrawer \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 56px\);/)
  assert.match(css, /\.styleDrawer \{[^}]*padding-top:\s*var\(--dm-map-top-inset, 0px\);/)
  assert.match(css, /\.iframeDockRight \{[^}]*padding-top:\s*var\(--dm-map-top-inset, 0px\);/)
  assert.match(messagesCss, /\.drawer \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 12px\);/)
  assert.match(tutorCss, /\.panel \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 10px\);/)
  assert.match(tutorCss, /\.chatBubble \{[^}]*top:\s*calc\(var\(--dm-map-top-inset, 0px\) \+ 12px\);/)
  assert.match(mapView, /top:\s*'calc\(var\(--dm-map-top-inset, 0px\) \+ 12px\)'/)
  assert.match(mapView, /top:\s*'calc\(var\(--dm-map-top-inset, 0px\) \+ 14px\)'/)
  assert.match(workbench, /top:\s*'calc\(var\(--dm-map-top-inset, 0px\) \+ 10px\)'/)
  assert.match(workbench, /observeTopOverlayInset/)
})

test('DSH 8-chunk isolation remains clean: DshGisWorkbench never imports DuckMapWorkbench', () => {
  assert.doesNotMatch(dshWorkbench, /import[^;\n]*DuckMapWorkbench/)
  assert.doesNotMatch(dshWorkbench, /import[^;\n]*registerStandaloneChunkImporters/)
})
