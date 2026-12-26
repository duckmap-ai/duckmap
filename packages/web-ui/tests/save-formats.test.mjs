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
import { isLegacyDuckmapFileName, isPlainRgisFileName, isUnsupportedRgisFileName } from '../../shared/dist/dmap-project.js'

const SRC = resolve(import.meta.dirname, '../src')
const layerPanel = readFileSync(resolve(SRC, 'LayerPanel.tsx'), 'utf8')
const fileEntry = readFileSync(resolve(SRC, 'file-entry.ts'), 'utf8')
const dictionary = readFileSync(resolve(SRC, 'i18n/dictionary.ts'), 'utf8')
const mapView = readFileSync(resolve(SRC, 'MapView.tsx'), 'utf8')

test('v0.4 Export/Package dialog offers ONLY the 2 portable package formats (.dmapkg & .rgispkg)', () => {
  const block = layerPanel.match(/const SAVE_AS_FORMAT_OPTIONS[^=]*= \[[\s\S]*?\]/)?.[0] ?? ''
  assert.match(block, /value: 'dmapkg'/)
  assert.match(block, /value: 'rgispkg'/)
  assert.doesNotMatch(block, /value: 'dmap'/)
  assert.doesNotMatch(block, /value: 'rgis'/)
  assert.match(layerPanel, /role="radiogroup"/)
  assert.match(layerPanel, /setSaveAsFormat\(opt\.value\)/)
  assert.match(layerPanel, /openPackageDialog\('dmapkg'/)
  assert.match(layerPanel, /project\.saveAsDialogTitle/)
  assert.doesNotMatch(layerPanel, /formatDuckmapTitle|confirmPackage|saveWorkspaceBtn|packageDialogTitle/)
})

test('.dmapkg packaging options group db / external / tile / forced memory with estimates', () => {
  assert.match(layerPanel, /const PACK_CATEGORY_OPTIONS[^=]*= \[[\s\S]*?category: 'db'[\s\S]*?category: 'external'[\s\S]*?category: 'tile'/)
  assert.match(layerPanel, /category === 'memory'/)
  assert.match(layerPanel, /item\.forced === true/)
  assert.match(layerPanel, /item\.defaultSelected/)
  assert.match(layerPanel, /item\.over128MB/)
  assert.match(layerPanel, /packSelection\[item\.id\]/)
  assert.match(layerPanel, /\.map\(\(item\) => item\.id\)/)
  assert.match(layerPanel, /item\.estimatedMB/)
  assert.match(layerPanel, /project\.packCategoryDb/)
  assert.match(layerPanel, /project\.packCategoryExternal/)
  assert.match(layerPanel, /project\.packCategoryTile/)
  assert.match(layerPanel, /project\.packForced/)
  assert.match(layerPanel, /project\.packNotSelectedRecommended/)
})

test('Workspace auto-save switcher, status pill, Cmd/Ctrl+S flush, and package export endpoints are wired', () => {
  assert.match(layerPanel, /\/webgis\/workspace-maps/)
  assert.match(layerPanel, /action: 'flush'/)
  assert.match(layerPanel, /action: 'open'/)
  assert.match(layerPanel, /action: 'rename'/)
  assert.match(layerPanel, /action: 'new'/)
  assert.match(layerPanel, /action: 'delete'/)
  assert.match(layerPanel, /styles\.autoSavePill/)
  assert.match(layerPanel, /styles\.layerMapSwitcherBtn/)
  assert.match(layerPanel, /\/webgis\/project-export-options/)
  assert.match(layerPanel, /\/webgis\/project-export'/)
  assert.match(layerPanel, /payload\.selectedPackLayers = selectedIds/)
  assert.match(layerPanel, /onRefreshState\?\.\(\)/)
  assert.match(mapView, /projectPath/)
  assert.match(mapView, /autoSave/)
  assert.match(mapView, /st\.autoSave/)
})

test('legacy .duckmap remains rejected while .rgis/.rgisx are accepted for read-only migration compatibility', () => {
  assert.match(fileEntry, /legacyDuckmapUnsupportedText/)
  assert.match(fileEntry, /isLegacyDuckmapFileName\(cleanName\)/)
  assert.match(fileEntry, /isLegacyDuckmapZipBytes\(bytes\)/)
  assert.doesNotMatch(fileEntry, /if \(isUnsupportedRgisFileName\(cleanName\)\)/)
  assert.match(fileEntry, /export const GIS_FILE_EXT_RE = .*dmap\|dmapkg\|rgispkg\|rgis\|rgisx/)
  assert.match(fileEntry, /export const RGIS_FILE_EXT_RE = \/\\\.\(dmap\|dmapkg\|rgispkg\|rgis\|rgisx\)\$\/i/)
  assert.doesNotMatch(fileEntry.match(/export const GIS_FILE_EXT_RE = [^\n]*/)?.[0] ?? '', /duckmap/)
  assert.doesNotMatch(fileEntry.match(/export const RGIS_FILE_EXT_RE = [^\n]*/)?.[0] ?? '', /duckmap/)
  assert.equal(isLegacyDuckmapFileName('a.duckmap'), true)
  assert.equal(isLegacyDuckmapFileName('a.duckmap.zip'), true)
  assert.equal(isPlainRgisFileName('a.rgis'), true)
  assert.equal(isPlainRgisFileName('a.rgisx'), true)
  assert.equal(isPlainRgisFileName('a.rgispkg'), false)
  assert.equal(isUnsupportedRgisFileName('a.rgis'), false)
  assert.equal(isLegacyDuckmapFileName('a.dmap'), false)
  assert.equal(isLegacyDuckmapFileName('a.dmapkg'), false)
  assert.match(dictionary, /旧 \.duckmap 不支持/)
})

test('zh/en i18n covers auto-save switcher, 2 pkg format cards, packaging options, and hidden logs note', () => {
  const zh = createTranslator('zh')
  const en = createTranslator('en')
  for (const key of [
    'project.formatDmapkgTitle',
    'project.formatDmapkgHint',
    'project.formatRgispkgTitle',
    'project.formatRgispkgHint',
    'project.packOptionsTitle',
    'project.packOptionsHint',
    'project.packCategoryDb',
    'project.packCategoryExternal',
    'project.packCategoryTile',
    'project.packCategoryMemory',
    'project.packForced',
    'project.packNotSelectedRecommended',
    'project.packOver128Hint',
    'project.sidecarDmapNote',
    'project.sidecarDmapkgNote',
    'project.sidecarEmbedded',
    'project.autoSaved',
    'project.autoSaving',
    'project.autoSaveError',
    'project.switcherTitle',
    'project.switcherRename',
    'project.switcherNew',
    'project.copyDmapPath',
  ]) {
    assert.notEqual(zh(key), key, `${key} missing in zh`)
    assert.notEqual(en(key), key, `${key} missing in en`)
  }
  assert.match(zh('project.formatDmapkgHint'), /不限制整包大小/)
  assert.match(zh('project.formatDmapkgHint'), /128 MB/)
  assert.match(zh('project.sidecarDmapNote'), /maps\/\.logs\//)
  assert.match(en('project.sidecarDmapkgNote'), /\.dmap\.logs\/messages\.json/)
  assert.match(en('project.formatDmapkgHint'), /no whole-package size cap/)
  for (const stale of [
    "'project.formatDuckmapTitle'",
    "'project.formatDuckmapHint'",
    "'project.packageDialogTitle'",
    "'project.confirmPackage'",
  ]) {
    assert.equal(dictionary.includes(stale), false, `stale key ${stale} should be removed`)
  }
})

test('自动保存冲刷与便携包导出前均冲刷样式持久化队列（防抖编辑 + 在途样式请求）', async () => {
  const styleDrawer = readFileSync(resolve(SRC, 'StyleDrawer.tsx'), 'utf8')
  const stylePersist = readFileSync(resolve(SRC, 'style-persist.ts'), 'utf8')
  assert.match(styleDrawer, /registerStyleFlush\(/)
  assert.match(styleDrawer, /trackStylePersist\(/)
  assert.match(styleDrawer, /persistLayerAction\(\{ id: layer\.id, action: 'set-thematic', thematic: null \}\)/)
  assert.match(styleDrawer, /registerStyleFlush\(\(\) => \{ flushPendingRef\.current\(\) \}\)/)
  assert.match(layerPanel, /import \{ flushStylePersistence, trackStylePersist \} from '\.\/style-persist\.js'/)
  // 冲刷自动保存、删除地图与导出便携包都必须先 await 冲刷再发请求
  // Note: apiFetch injects locale header; both use the same sessionUrl('/webgis/workspace-maps') endpoint.
  assert.match(layerPanel, /await flushStylePersistence\(\)\s*\n\s*const res = await apiFetch\(sessionUrl\(props\.sessionId, '\/webgis\/workspace-maps'\)/)
  assert.match(layerPanel, /await flushStylePersistence\(\)\s*\n\s*const payload = buildProjectPayload\(safeName, exportFormat\)/)
  assert.match(layerPanel, /trackStylePersist\(req\)/)
  assert.match(stylePersist, /export async function flushStylePersistence/)
  assert.match(stylePersist, /export function registerStyleFlush/)
  assert.match(stylePersist, /export function trackStylePersist/)
})

test('Delete Map replaces Clear Map: deletes current workspace .dmap, confirms with path, and disables without a bound workspace file', () => {
  assert.match(layerPanel, /const deleteCurrentMap = async/)
  assert.match(layerPanel, /const deleteCurrentMap = async[\s\S]*?await flushStylePersistence\(\)[\s\S]*?action: 'delete'/)
  assert.match(layerPanel, /const \[deleteConfirmOpen, setDeleteConfirmOpen\] = useState\(false\)/)
  assert.match(layerPanel, /props\.t\('layer\.deleteBtn'\)/)
  assert.match(layerPanel, /props\.t\('layer\.deleteConfirmTitle'\)/)
  assert.match(layerPanel, /props\.t\('layer\.deleteConfirmDesc', \{ path:/)
  assert.match(layerPanel, /deleteDisabled = busy \|\| !currentMapIsWorkspaceDmap/)
  assert.match(layerPanel, /props\.t\('layer\.deleteNoFileTitle'\)/)
  assert.match(layerPanel, /props\.t\('layer\.deleteNoWorkspaceTitle'\)/)
  assert.match(layerPanel, /props\.t\('project\.confirmBtn'\)/)
  // No Clear Map semantics remain in the workbench menu
  assert.doesNotMatch(layerPanel, /layer\.clear|clearConfirmOpen|setClearConfirmOpen/)
  // zh/en delete copy keys must exist and remain human + GEO readable
  const zh = createTranslator('zh')
  const en = createTranslator('en')
  for (const key of [
    'layer.deleteTitle',
    'layer.deleteBtn',
    'layer.deleteConfirmTitle',
    'layer.deleteConfirmDesc',
    'layer.deleteConfirmBtn',
    'layer.deleteCancelBtn',
    'layer.deleteNoFileTitle',
    'layer.deleteNoWorkspaceTitle',
    'layer.deleteDisabledTitle',
    'layer.deleteDone',
    'layer.deleteMissing',
    'layer.deleteFailed',
    'project.confirmBtn',
  ]) {
    assert.notEqual(zh(key), key, `${key} missing in zh`)
    assert.notEqual(en(key), key, `${key} missing in en`)
  }
  assert.equal(zh('layer.deleteBtn'), '删除地图')
  assert.equal(en('layer.deleteBtn'), 'Delete Map')
  assert.match(zh('layer.deleteConfirmDesc'), /\{path\}/)
  assert.match(zh('layer.deleteConfirmDesc'), /不可恢复/)
  assert.match(en('layer.deleteConfirmDesc'), /\{path\}/)
  assert.match(en('layer.deleteConfirmDesc'), /cannot be undone/)
  for (const stale of [
    "'layer.clearTitle'",
    "'layer.clearBtn'",
    "'layer.clearConfirmTitle'",
    "'layer.clearConfirmDesc'",
    "'layer.clearConfirmBtn'",
    "'layer.clearCancelBtn'",
  ]) {
    assert.equal(dictionary.includes(stale), false, `stale key ${stale} should be removed`)
  }
})

test('style-persist 屏障：冲刷防抖回调并等待在途写请求（失败不阻塞）', async () => {
  const { flushStylePersistence, registerStyleFlush, trackStylePersist } = await import('../dist/style-persist.js')
  let flushed = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const unregister = registerStyleFlush(() => {
    flushed += 1
    trackStylePersist(gate)
    trackStylePersist(Promise.reject(new Error('模拟写入失败')))
  })
  let done = false
  const task = flushStylePersistence().then(() => { done = true })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(flushed, 1)
  assert.equal(done, false, '应等待在途样式写请求完成 / must wait for in-flight style writes')
  release()
  await task
  assert.equal(done, true)
  unregister()
  // 注销后不再调用 / Unregistered flush is not called
  await flushStylePersistence()
  assert.equal(flushed, 1)
})
