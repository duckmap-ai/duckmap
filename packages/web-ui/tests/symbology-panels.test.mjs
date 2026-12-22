/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * 符号系统展示方式快捷切换 + 面板右侧停靠 / 互斥最小化 接线测试。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const SRC = resolve(import.meta.dirname, '../src')
const read = (name) => readFileSync(resolve(SRC, name), 'utf8')

test('符号系统：按几何类型过滤展示方式，支持 3D 参数、最小化与关闭', () => {
  const styleDrawer = read('StyleDrawer.tsx')
  assert.match(styleDrawer, /availableDisplayModes\(layer\.geometryTypes\)/)
  assert.match(styleDrawer, /data-style-display-mode=/)
  assert.match(styleDrawer, /data-mode-params=/)
  assert.match(styleDrawer, /action: 'set-mode'/)
  assert.match(styleDrawer, /onOptimisticModeRef\.current\(/)
  assert.match(styleDrawer, /trackStylePersist\(task\)/)
  assert.match(styleDrawer, /flushPendingMode\(\)/)
  assert.match(styleDrawer, /data-style-minimize=/)
  assert.match(styleDrawer, /data-style-close=/)
  assert.match(styleDrawer, /styles\.panelHeader/)
  assert.match(styleDrawer, /styles\.panelBrand/)
})

test('面板 chrome：符号系统与看板/网页面板复用 SQL Console 风格头部', () => {
  const iframeDock = read('IframePanesDock.tsx')
  assert.match(iframeDock, /styles\.panelHeader/)
  assert.match(iframeDock, /styles\.panelBrand/)
  assert.match(iframeDock, /styles\.panelChip/)
  assert.match(iframeDock, /styles\.panelHeaderBtn/)
  const css = read('webgis.module.css')
  assert.match(css, /\.panelHeader\s*\{[\s\S]*?height:\s*40px/)
  assert.match(css, /\.panelBrand\s*\{[\s\S]*?background:\s*var\(--dm-brand-gold\)/)
  // 右侧停靠：符号系统改为 flex 兄弟列，不再使用 absolute 浮层 / Right dock: symbology is a flex sibling, no longer an absolute overlay
  assert.match(css, /\.styleDrawer\s*\{[\s\S]*?position:\s*relative/)
  assert.match(css, /\.styleDrawer\s*\{[\s\S]*?border-left:\s*1px solid var\(--dm-border\)/)
  assert.match(css, /\.mapWorkspace\s*\{[\s\S]*?display:\s*flex/)
})

test('互斥停靠：打开符号系统收起看板；看板展开自动最小化符号系统；支持胶囊恢复', () => {
  const mapView = read('MapView.tsx')
  assert.match(mapView, /collapseIframeForStyle/)
  assert.match(mapView, /restoreStyleDrawer/)
  assert.match(mapView, /data-style-restore-pill=/)
  assert.match(mapView, /iframePanesStore\.setCollapsed\(true\)/)
  assert.match(mapView, /minimized: true/)
  assert.match(mapView, /styleDrawerExpanded/)
  assert.match(mapView, /onOptimisticMode=\{handleOptimisticMode\}/)
  assert.match(mapView, /onMinimize=\{/)
})
