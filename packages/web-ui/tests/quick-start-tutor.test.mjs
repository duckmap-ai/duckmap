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
import { createTranslator } from '../dist/i18n/dictionary.js'

const SRC = new URL('../src/', import.meta.url)
const read = (rel) => readFileSync(resolve(SRC.pathname, rel), 'utf8')

const tutor = read('QuickStartTutor.tsx')
const workbench = read('workbench/DuckMapWorkbench.tsx')
const mapView = read('MapView.tsx')
const configCard = read('WebgisConfigCard.tsx')

test('quick-start tutor implements the 5-step prototype flow with real workbench actions', () => {
  assert.match(tutor, /const TOTAL_STEPS = 5/)
  assert.match(tutor, /duckmap\.quickStart\.v1/)
  assert.match(tutor, /useWorkbenchTutorSlot\(\)/)
  assert.match(tutor, /createPortal\(trigger, tutorSlot\)/)
  assert.match(tutor, /\/webgis\/import/)
  assert.match(tutor, /prefillComposerDraft\(sessionId, prompt\)/)
  assert.match(tutor, /onOpenSqlStudio\?\.\(\{ sql: SAMPLE_SQL \}\)/)
  assert.match(tutor, /postLayerAction\(sessionId, \{ id: targetId, action: 'set-style', visualStyle \}\)/)
  assert.match(tutor, /\/webgis\/workspace-maps/)
  assert.match(tutor, /action: 'flush'/)
  assert.match(tutor, /tutor\.dontAuto/)
  assert.match(tutor, /tutor\.doneTitle/)
})

test('quick-start tutor is mounted in MapView and its trigger is hosted in the workbench topbar', () => {
  assert.match(mapView, /import \{ QuickStartTutor \} from '\.\/QuickStartTutor\.js'/)
  assert.match(mapView, /<QuickStartTutor/)
  assert.match(workbench, /WorkbenchTutorSlotTarget/)
  assert.match(workbench, /data-workbench-tutor-slot/)
})

test('quick-start tutor i18n keys render in both languages', () => {
  const zh = createTranslator('zh')
  const en = createTranslator('en')
  assert.equal(zh('tutor.trigger'), '向导')
  assert.equal(en('tutor.trigger'), 'Tutor')
  assert.equal(zh('tutor.panelTitle'), '5 步快速上手')
  assert.equal(en('tutor.panelTitle'), '5-Step Quick Start')
  assert.equal(zh('tutor.step5.action').includes('保存'), true)
  assert.equal(en('tutor.step5.action').includes('save'), true)
})

test('quick-start tutor hides the topbar trigger when all 5 steps are done and exports open/progress events', () => {
  assert.match(tutor, /export const TUTOR_OPEN_EVENT = 'duckmap:open-quick-start-tutor'/)
  assert.match(tutor, /export const TUTOR_PROGRESS_EVENT = 'duckmap:quick-start-tutor-progress'/)
  assert.match(tutor, /export function readQuickStartTutorSummary\(\): QuickStartTutorSummary/)
  assert.match(tutor, /const showTopbarTrigger = !allDone/)
  assert.match(tutor, /tutorSlot && showTopbarTrigger \? createPortal\(trigger, tutorSlot\) : null/)
  assert.match(tutor, /window\.addEventListener\(TUTOR_OPEN_EVENT, onOpenRequest\)/)
  assert.match(tutor, /window\.dispatchEvent\(new CustomEvent<QuickStartTutorSummary>\(TUTOR_PROGRESS_EVENT/)
})

test('step 4 palette falls back to existing layers or auto-loads the sample layer instead of requiring step 1', () => {
  // 目标选择：示例图层 → 可见矢量图层 → 任意非 tile3d/首个图层 → 空地图自动载入示例 / Target order: sample -> visible vector -> non-tile3d/first -> auto-load sample on empty map
  assert.match(tutor, /function pickPaletteTargetLayer\(list: readonly LayerSummary\[\]\): LayerSummary \| null/)
  assert.match(tutor, /const vectorLayers = list\.filter\(\(layer\) => !isNonStylableBase\(layer\)\)/)
  assert.match(tutor, /const visibleVector = vectorLayers\.find\(\(layer\) => layer\.visible\)/)
  assert.match(tutor, /const nonTile3D = list\.find\(\(layer\) => layer\.mode !== 'tile3d' && !layer\.tile3d\)/)
  assert.match(tutor, /const loadSample = async \(\): Promise<string \| null> => \{/)
  assert.match(tutor, /if \(sampleLayer\) \{[\s\S]*?return sampleLayer\.id/)
  assert.match(tutor, /let targetId: string \| null = sampleLayer\?\.id \?\? null/)
  assert.match(tutor, /if \(layers\.length === 0\) \{\s*targetId = await loadSample\(\)\s*if \(!targetId\) return/)
  assert.match(tutor, /targetId = pickPaletteTargetLayer\(layers\)\?\.id \?\? null/)
  // 不再强绑定第 1 步的样例行 id / No longer bound to the Step 1 sample layer id
  assert.doesNotMatch(tutor, /const targetId = sampleLayer\?\.id \?\? sampleLayerId/)
  // 保持 set-style 契约不变 / Existing set-style contract preserved
  assert.match(tutor, /postLayerAction\(sessionId, \{ id: targetId, action: 'set-style', visualStyle \}\)/)
  // 文案去除硬前置 / Copy no longer demands completing Step 1 first
  const zh = createTranslator('zh')
  const en = createTranslator('en')
  assert.equal(zh('tutor.step4.tip'), '点击上方色带，实时为当前地图图层换色。')
  assert.equal(en('tutor.step4.tip'), 'Click any ramp above to recolor a map layer live.')
  assert.equal(zh('tutor.step4.needData'), '请先在地图中添加至少一个图层，再尝试换色。')
  assert.equal(en('tutor.step4.needData'), 'Add at least one layer to the map to preview palettes.')
  assert.doesNotMatch(zh('tutor.step4.tip') + zh('tutor.step4.needData'), /第 1 步/)
  assert.doesNotMatch(en('tutor.step4.tip') + en('tutor.step4.needData'), /Step 1/)
})

test('workbench settings card exposes the tutor row and reopens the wizard without importing the tutor chunk', () => {
  assert.match(configCard, /data-settings-tutor=""/)
  assert.match(configCard, /styles\.settingsTutorCard/)
  assert.match(configCard, /settings\.tutorTitle/)
  assert.match(configCard, /settings\.tutorDone/)
  assert.match(configCard, /settings\.tutorProgress/)
  assert.match(configCard, /settings\.tutorOpenBtn/)
  assert.match(configCard, /settings\.tutorReopenBtn/)
  assert.match(configCard, /onClose\?\.\(\)\s*window\.dispatchEvent\(new CustomEvent\(TUTOR_OPEN_EVENT\)\)/)
  // 不静态导入 QuickStartTutor，避免 gis chunk 依赖泄漏进 DSH shell / No static import of QuickStartTutor so gis deps never leak into the DSH shell chunk
  assert.doesNotMatch(configCard, /from '\.\/QuickStartTutor\.js'/)
  assert.equal(createTranslator('zh')('settings.tutorTitle'), '5 步快速上手')
  assert.equal(createTranslator('en')('settings.tutorTitle'), '5-Step Quick Start')
  assert.equal(createTranslator('zh')('settings.tutorDone', { done: 5, total: 5 }), '已完成 5/5')
  assert.equal(createTranslator('en')('settings.tutorProgress', { done: 3, total: 5 }), 'Progress 3/5')
})
