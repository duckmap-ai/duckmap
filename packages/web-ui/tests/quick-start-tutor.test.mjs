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
