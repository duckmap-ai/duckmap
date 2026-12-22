/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localizeRuntimeList, localizeRuntimeText } from '../dist/runtime-error-i18n.js'
import { localizeStudioText } from '../dist/sql-studio/error-i18n.js'
import { localizeWhereExprMessage } from '../dist/where-expr.js'
import { InMemoryCoreToolRegistrar, defineCoreTool } from '../dist/runtime/core-tool.js'
import { makeResultLayer } from '../dist/geo-processing.js'
import { applyRgisProjectToState, parseRgisProject, serializeRgisProject } from '../dist/rgis-project.js'

const CJK = /[\u4e00-\u9fff]/

function assertEnglish(input, en) {
  assert.ok(CJK.test(input), `source text should contain Chinese: ${input}`)
  assert.ok(!CJK.test(en), `English output should not contain CJK: ${en}`)
}

test('runtime error i18n covers session, network, style, WHERE and export notices', () => {
  const cases = [
    '无效会话 ID',
    '会话「abc」不存在于当前实例',
    '当前会话并发写操作过多（队列上限 64），请稍后重试',
    '目标地址被拒绝（内网/回环地址 127.0.0.1）',
    '重定向超过 5 跳',
    '不支持的响应类型: (空)',
    '核密度 仅支持点要素（Point/MultiPoint），当前图层含 LineString',
    '图层 L1 样式已更新（color=#fff, 点位=6px，描边=2px，填充=#fff）',
    '已导入地图「X」（2 个图层，10 个要素）',
    '混合几何图层「L」已按 RustGIS 规范拆分为 2 个单一几何图层',
    '大图层「L」（100 行）已完整打包至 data/L.geojson',
  ]
  for (const s of cases) assertEnglish(s, localizeRuntimeText(s, 'en'))
  const list = localizeRuntimeList(cases, 'en')
  assert.equal(list.length, cases.length)
  assert.ok(list.every((s) => !CJK.test(s)))
  // zh 原样返回
  assert.equal(localizeRuntimeText(cases[0], 'zh'), cases[0])
})

test('WHERE expression fallback messages are localized', () => {
  assertEnglish('条件表达式语法错误', localizeWhereExprMessage('条件表达式语法错误', 'en'))
  assertEnglish('条件表达式编译失败', localizeWhereExprMessage('条件表达式编译失败', 'en'))
})

test('SQL Studio error i18n covers tokenizer and adapter errors', () => {
  const cases = [
    'SQL 解析失败：块注释未闭合',
    'SQL 解析失败：字符串未闭合',
    'SQL 解析失败：双引号标识符未闭合',
    'SQL 解析失败：美元引号字符串未闭合',
    'SQL 解析失败：无法识别的字符 "x"',
    '服务响应请求失败',
    'OGC items 字段推断不是合法 JSON',
    'WFS 返回异常：ArcGIS 返回错误：未知错误',
    '无法识别的 GML 响应（根节点 空）',
  ]
  for (const s of cases) assertEnglish(s, localizeStudioText(s, 'en'))
})

test('core tool boundary prefers messageEn and localizes notices/notes arrays', async () => {
  const reg = new InMemoryCoreToolRegistrar({ defaultLocale: 'en' })
  reg.register(defineCoreTool({
    name: 'probe',
    description: 'probe',
    parameters: {},
    async execute() {
      return {
        ok: true,
        message: '中文消息',
        messageEn: 'English message',
        notices: ['瓦片图层「T」打开失败：boom', '大图层「L」（100 行）已完整打包至 data/L.geojson'],
        notes: ['已导入地图「X」（2 个图层，10 个要素）'],
      }
    },
  }))
  const en = await reg.invoke('probe', {}, {})
  assert.equal(en.message, 'English message')
  assert.ok(en.notices.every((s) => !CJK.test(s)))
  assert.ok(en.notes.every((s) => !CJK.test(s)))
  const zh = await reg.invoke('probe', {}, { locale: 'zh' })
  assert.equal(zh.message, '中文消息')
  assert.equal(zh.notices[0], '瓦片图层「T」打开失败：boom')
})

test('RGIS export generated names and import message follow locale', async () => {
  const fc = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: 'p' }, geometry: { type: 'Point', coordinates: [0, 0] } },
      { type: 'Feature', properties: { name: 'l' }, geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] } },
      { type: 'Feature', properties: { name: 'a' }, geometry: null },
    ],
  }
  const layer = makeResultLayer({ id: 'l1', name: 'Mixed', geojson: fc, source: 'test' })
  layer.geojson.features.push({ type: 'Feature', properties: { name: 'a2' }, geometry: null })
  const state = { layers: [layer], navigate: null }

  const enOut = await serializeRgisProject(state, { projectName: 'P', format: 'rgis', locale: 'en' })
  const enJson = JSON.parse(enOut.rgisJson)
  const enMap = enJson.maps[enJson.active_map] ?? enJson.maps[0]
  assert.deepEqual(enMap.layers.map((l) => l.name), ['Mixed (Point)', 'Mixed (Line)'])
  assert.deepEqual(enJson.tables.map((t) => t.name), ['Mixed (attribute table)'])

  const zhOut = await serializeRgisProject(state, { projectName: 'P', format: 'rgis', locale: 'zh' })
  const zhJson = JSON.parse(zhOut.rgisJson)
  const zhMap = zhJson.maps[zhJson.active_map] ?? zhJson.maps[0]
  assert.deepEqual(zhMap.layers.map((l) => l.name), ['Mixed（点）', 'Mixed（线）'])
  assert.deepEqual(zhJson.tables.map((t) => t.name), ['Mixed（属性表）'])

  const parsed = await parseRgisProject(Buffer.from(enOut.rgisJson, 'utf8'), {})
  const enApplied = await applyRgisProjectToState(parsed, { layers: [], dataset: null, pick: null, layerGroups: [], navigate: null }, 's1', 'replace', {
    seqs: { importSeq: 0, navigateSeq: 0 },
    dropLayerResources() {},
    locale: 'en',
  })
  assert.ok(!CJK.test(enApplied.message))
  assert.match(enApplied.message, /Project "P" clear and reopen: 2 layer\(s\), 2 feature\(s\)/)
})
