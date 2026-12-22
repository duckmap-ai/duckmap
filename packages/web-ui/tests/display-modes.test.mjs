/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * 符号系统展示方式过滤与 3D 参数草稿纯函数测试。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  availableDisplayModes,
  buildModeParamsFromDraft,
  defaultModeParamFlag,
  filterModeParams,
  formatModeParamDraft,
  isModeParamEnabled,
  isModeParamFlag,
  toSymbolDisplayMode,
} from '../dist/display-modes.js'

test('availableDisplayModes：按几何类型自动过滤（点/线/面）', () => {
  assert.deepEqual(availableDisplayModes(['Point']), ['points', 'plane', 'hex', 'radial'])
  assert.deepEqual(availableDisplayModes(['LineString']), ['points', 'arc', 'trips'])
  assert.deepEqual(availableDisplayModes(['Polygon']), ['points', 'wall'])
  // 混合几何：保留共同可用的基础点 + 各自模式 / Mixed geometry: base points + applicable modes
  assert.deepEqual(availableDisplayModes(['Point', 'LineString']), ['points', 'arc', 'trips'])
  assert.deepEqual(availableDisplayModes(['MultiPolygon', 'MultiLineString']), ['points', 'arc', 'trips', 'wall'])
  // 未知/空几何退化为点 / Unknown or empty geometry falls back to points
  assert.deepEqual(availableDisplayModes([]), ['points'])
  assert.deepEqual(availableDisplayModes(undefined), ['points'])
})

test('toSymbolDisplayMode：非符号系统模式收敛为 points', () => {
  assert.equal(toSymbolDisplayMode('arc'), 'arc')
  assert.equal(toSymbolDisplayMode('wall'), 'wall')
  assert.equal(toSymbolDisplayMode('tile3d'), 'points')
  assert.equal(toSymbolDisplayMode('raster'), 'points')
  assert.equal(toSymbolDisplayMode(undefined), 'points')
})

test('filterModeParams：按模式白名单保留参数', () => {
  assert.deepEqual(filterModeParams('radial', { radius: 500, width: 3 }), { radius: 500 })
  assert.deepEqual(
    filterModeParams('arc', { width: 4, greatCircle: 1, flow: 0, height: 100 }),
    { width: 4, greatCircle: 1, flow: 0 },
  )
  assert.deepEqual(
    filterModeParams('trips', { width: 2, speed: 0.2, fadeTrail: 0, trail: 1000, radius: 1 }),
    { width: 2, speed: 0.2, fadeTrail: 0, trail: 1000 },
  )
  assert.deepEqual(filterModeParams('wall', { height: 120, width: 3, radius: 5 }), { height: 120, width: 3 })
  assert.deepEqual(filterModeParams('plane', { radius: 5, width: 2 }), {})
  assert.deepEqual(filterModeParams('points', null), {})
})

test('formatModeParamDraft / buildModeParamsFromDraft：数值草稿互转、钳制与开关 0/1', () => {
  const draft = formatModeParamDraft({ width: 3.5, flow: 1 })
  assert.deepEqual(draft, { width: '3.5', flow: '1' })

  const built = buildModeParamsFromDraft('arc', {
    width: '999',
    flow: '1',
    // 非当前模式的参数丢弃 / Params for other modes dropped
    radius: '500',
  })
  assert.deepEqual(built, { width: 50, flow: 1 })

  assert.deepEqual(buildModeParamsFromDraft('trips', {
    width: 'abc',
    speed: '-2',
    trail: '2500',
    fadeTrail: '0',
    basePath: '1',
  }), { speed: 0.001, trail: 2500, fadeTrail: 0, basePath: 1 })

  assert.deepEqual(buildModeParamsFromDraft('radial', { radius: '0' }), { radius: 1 })
  assert.deepEqual(buildModeParamsFromDraft('radial', { radius: '' }), {})
})

test('布尔开关：fadeTrail 默认开启，其余默认关闭', () => {
  assert.equal(isModeParamFlag('flow'), true)
  assert.equal(isModeParamFlag('width'), false)
  assert.equal(defaultModeParamFlag('fadeTrail'), true)
  assert.equal(defaultModeParamFlag('basePath'), false)

  assert.equal(isModeParamEnabled('fadeTrail', {}), true)
  assert.equal(isModeParamEnabled('fadeTrail', { fadeTrail: '0' }), false)
  assert.equal(isModeParamEnabled('basePath', {}), false)
  assert.equal(isModeParamEnabled('basePath', { basePath: '1' }), true)
  assert.equal(isModeParamEnabled('flow', { flow: 'true' }), true)
})
