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

const SRC = resolve(import.meta.dirname, '../src')
const layerPanel = readFileSync(resolve(SRC, 'LayerPanel.tsx'), 'utf8')
const fileEntry = readFileSync(resolve(SRC, 'file-entry.ts'), 'utf8')

test('Unified Add menu and Workspace Map Switcher share auto-detecting local path loader', () => {
  assert.match(layerPanel, /props\.t\('layer\.addDataFile'\)/)
  assert.match(layerPanel, /props\.t\('project\.loadFromLocalPath'\)/)
  assert.match(layerPanel, /props\.t\('project\.switcherOpenExternal'\)/)
  assert.match(layerPanel, /const loadDataFromLocalPath = async/)
  assert.match(layerPanel, /postLocalPath\('\/webgis\/load-local'/)
  assert.match(layerPanel, /submitLocalPath/)
  assert.match(layerPanel, /props\.onRefreshState\?\.\(\)/)
  // Legacy File menu and split Load map from local / Save Map entries are dissolved in v0.4
  assert.doesNotMatch(layerPanel, /const loadMapFromLocalPath/)
  assert.doesNotMatch(layerPanel, /setLocalPathMode/)
})

test('oversized browser uploads report an info entry to the message center with local-load guidance', () => {
  assert.match(fileEntry, /reportClientMessage/)
  assert.match(fileEntry, /category: 'info'/)
  assert.match(fileEntry, /code: 'FILE_TOO_LARGE'/)
  assert.match(fileEntry, /reportOversizedUpload\(sessionId, name, file\.size, text\)/)
  assert.match(fileEntry, /reportOversizedUpload\(sessionId, display, lenHeader, guide\)/)
  assert.match(fileEntry, /reportOversizedUpload\(sessionId, display, blob\.size, guide\)/)
  assert.match(fileEntry, /reportOversizedUpload\(sessionId, file\.name, file\.size, guide\)/)
})

test('Unified local path labels and oversized guidance exist in zh/en', () => {
  const tZh = createTranslator('zh')
  const tEn = createTranslator('en')
  assert.equal(tZh('project.loadFromLocalPath'), '从本地路径加载…')
  assert.equal(tEn('project.loadFromLocalPath'), 'Load from local path…')
  assert.match(tZh('project.loadFromLocalPathDesc'), /\.dmapkg/)
  assert.match(tZh('project.loadFromLocalPathDesc'), /\.dmap /)
  assert.match(tZh('project.loadFromLocalPathDesc'), /\.rgispkg/)
  assert.match(tZh('project.loadFromLocalPathDesc'), /\.rgis \/ \.rgisx 以只读迁移兼容模式导入/)
  assert.match(tZh('project.loadFromLocalPathDesc'), /旧 \.duckmap 不支持/)
  assert.match(tEn('project.loadFromLocalPathDesc'), /32MB/)
  assert.match(tEn('project.loadFromLocalPathDesc'), /read-only migration mode/)
  assert.match(tEn('project.loadFromLocalPathDesc'), /Legacy \.duckmap is unsupported/)
  assert.ok(tZh('entry.tooLarge').length > 0)
  assert.ok(tEn('entry.tooLarge').length > 0)
})
