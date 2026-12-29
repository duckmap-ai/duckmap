/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  localizeDerivedLayerName,
  opLabelToEn,
  opLabelToZh,
} from '../dist/layer-name-i18n.js'

test('opLabelToEn / opLabelToZh translate core GIS operations and attribute joins', () => {
  assert.equal(opLabelToEn('位置筛选'), 'Location filter')
  assert.equal(opLabelToEn('差集'), 'Difference')
  assert.equal(opLabelToEn('凸包'), 'Convex hull')
  assert.equal(opLabelToEn('溶解'), 'Dissolve')
  assert.equal(opLabelToEn('缓冲'), 'Buffer')
  assert.equal(opLabelToEn('缓冲区'), 'Buffer')
  assert.equal(opLabelToEn('空间聚合'), 'Spatial aggregation')
  assert.equal(opLabelToEn('Gi*热点'), 'Gi* Hotspot')
  assert.equal(opLabelToEn('属性连接（city）'), 'Attribute join (city)')

  assert.equal(opLabelToZh('Location filter'), '位置筛选')
  assert.equal(opLabelToZh('Convex hull'), '凸包')
  assert.equal(opLabelToZh('Attribute join (city)'), '属性连接（city）')
  assert.equal(opLabelToEn('CustomName'), 'CustomName')
})

test('localizeDerivedLayerName converts chained derived prefixes bidirectionally without mutating dataset names', () => {
  assert.equal(
    localizeDerivedLayerName('位置筛选 - 筛选 - New York Sample Stores', 'en'),
    'Location filter - Filter - New York Sample Stores',
  )
  assert.equal(
    localizeDerivedLayerName('差集 - 凸包 - New York Sample Stores', 'en'),
    'Difference - Convex hull - New York Sample Stores',
  )
  assert.equal(
    localizeDerivedLayerName('溶解 - 缓冲 - 筛选 - New York Sample Stores', 'en'),
    'Dissolve - Buffer - Filter - New York Sample Stores',
  )
  assert.equal(
    localizeDerivedLayerName('SQL - 筛选 - New York Sample Stores', 'en'),
    'SQL - Filter - New York Sample Stores',
  )
  assert.equal(
    localizeDerivedLayerName('Location filter - Filter - New York Sample Stores', 'zh'),
    '位置筛选 - 筛选 - New York Sample Stores',
  )
  assert.equal(
    localizeDerivedLayerName('Buffer - 筛选 - 上海门店', 'en'),
    'Buffer - Filter - 上海门店',
  )
  // User custom names and non-op prefixes remain completely untouched
  assert.equal(localizeDerivedLayerName('上海重点门店', 'en'), '上海重点门店')
  assert.equal(localizeDerivedLayerName('我的项目 - 缓冲 - 测试', 'en'), '我的项目 - 缓冲 - 测试')
  assert.equal(localizeDerivedLayerName('New York Sample Stores', 'zh'), 'New York Sample Stores')
})
