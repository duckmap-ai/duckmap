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
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { en, zh } from '../dist/i18n/dictionary.js'
import { shouldIgnoreUndoKeyTarget } from '../dist/messages/history-api.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = resolve(HERE, '../src')

test('shouldIgnoreUndoKeyTarget yields to form controls, contenteditable, and CodeMirror', () => {
  assert.equal(shouldIgnoreUndoKeyTarget(null), false)
  assert.equal(shouldIgnoreUndoKeyTarget({ tagName: 'DIV' }), false)
  assert.equal(shouldIgnoreUndoKeyTarget({ tagName: 'BUTTON' }), false)

  assert.equal(shouldIgnoreUndoKeyTarget({ tagName: 'input' }), true)
  assert.equal(shouldIgnoreUndoKeyTarget({ tagName: 'TEXTAREA' }), true)
  assert.equal(shouldIgnoreUndoKeyTarget({ tagName: 'select' }), true)
  assert.equal(shouldIgnoreUndoKeyTarget({ tagName: 'DIV', isContentEditable: true }), true)
  assert.equal(
    shouldIgnoreUndoKeyTarget({
      tagName: 'DIV',
      getAttribute: (name) => (name === 'contenteditable' ? 'true' : null),
    }),
    true,
  )
  assert.equal(
    shouldIgnoreUndoKeyTarget({
      tagName: 'DIV',
      getAttribute: (name) => (name === 'contenteditable' ? 'false' : null),
    }),
    false,
  )
  assert.equal(
    shouldIgnoreUndoKeyTarget({
      tagName: 'DIV',
      closest: (sel) => (sel === '.cm-editor' ? {} : null),
    }),
    true,
  )
  assert.equal(
    shouldIgnoreUndoKeyTarget({
      tagName: 'SPAN',
      closest: (sel) => (sel === '[contenteditable="true"]' ? {} : null),
    }),
    true,
  )
})

test('history and dual-tab dictionary keys have 1:1 zh/en parity', () => {
  const keys = [
    'messages.tab.history',
    'messages.tab.diagnostics',
    'history.undo',
    'history.redo',
    'history.undoTip',
    'history.redoTip',
    'history.undone',
    'history.redoAction',
    'history.undoneToast',
    'history.empty',
    'history.emptySub',
    'history.nonUndoable',
    'history.viewLog',
    'history.aiBadge',
    'history.userBadge',
    'history.compareBlocked',
    'history.conflict',
    'history.evictedWarn',
    'history.jumpFailed',
    'history.loading',
  ]
  for (const key of keys) {
    assert.ok(typeof zh[key] === 'string' && zh[key].trim().length > 0, `missing zh key: ${key}`)
    assert.ok(typeof en[key] === 'string' && en[key].trim().length > 0, `missing en key: ${key}`)
  }
})

test('MessagesPanelContent keeps historyEnabled default false and wires dual-tab links', () => {
  const panel = readFileSync(resolve(SRC, 'messages/MessagesPanelContent.tsx'), 'utf8')
  const drawer = readFileSync(resolve(SRC, 'messages/MessagesDrawer.tsx'), 'utf8')

  assert.match(panel, /historyEnabled\s*=\s*false/, 'DSH default must keep historyEnabled = false')
  assert.match(panel, /historyEnabled=\{props\.historyEnabled\s*\?\?\s*false\}/)
  assert.match(drawer, /<MessagesPanelContent[\s\S]*?historyEnabled/, 'MessagesDrawer must enable history tab')
  assert.match(panel, /data-messages-tab="history"/)
  assert.match(panel, /data-messages-tab="diagnostics"/)
  assert.match(panel, /data-history-copy-citation=""/)
  assert.match(panel, /data-history-view-log=""/)
  assert.match(panel, /setHighlightedSeq\(seq\)/)
  assert.match(panel, /setActiveTab\('diagnostics'\)/)
  assert.match(panel, /data-message-seq=\{entry\.seq\}/)
})

test('DuckMapWorkbench wires undo/redo buttons, focus guard, compare guard, and toast', () => {
  const workbench = readFileSync(resolve(SRC, 'workbench/DuckMapWorkbench.tsx'), 'utf8')

  assert.match(workbench, /shouldIgnoreUndoKeyTarget\(e\.target\)/)
  assert.match(workbench, /data-compare-dock/)
  assert.match(workbench, /data-workbench-undo=""/)
  assert.match(workbench, /data-workbench-redo=""/)
  assert.match(workbench, /data-history-toast=""/)
})
