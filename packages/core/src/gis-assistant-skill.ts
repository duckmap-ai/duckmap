/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * GIS小助手（GIS-Assistant）DSH 工具薄包装层（将纯函数封装为 defineTool 注册项）。
 */
import type { CoreToolHost as Context } from './runtime/core-tool.js'
import { defineCoreTool as defineTool } from './runtime/core-tool.js'
import type { JsonValue } from './runtime/tool-def.js'
import { text } from './wait-utils.js'
import type { WebgisState } from './session-state.js'
import {
  geocodeItemsToLayer,
  inspectFileForGis,
  registerGisAssistantSkill,
} from './gis-assistant.js'

export {
  GIS_ASSISTANT_DESCRIPTION,
  GIS_ASSISTANT_DISPLAY_NAME,
  GIS_ASSISTANT_NAME,
  GIS_ASSISTANT_SKILL_CONTENT,
  GIS_ASSISTANT_WHEN_TO_USE,
  geocodeItemsToLayer,
  inspectFileForGis,
  registerGisAssistantSkill,
} from './gis-assistant.js'

export function registerGisAssistantTools(
  ctx: Context,
  deps: {
    stateFor: (sessionId?: string) => WebgisState
    getAmapKey: () => string
    bumpActivateGis: (sessionId?: string) => void
  },
): void {
  ctx.tools.register(defineTool({
    name: 'webgis_inspect_file',
    description:
      '【只读预检空间/表格文件结构】在不修改地图状态的前提下，毫秒级探查本地 Excel(.xlsx)、CSV 或 GeoJSON 文件的工作表清单、真实表头列名、总行数、是否含经纬度列或省市区/详细地址列、可用数值指标列及前 3 行样本。'
      + '供 GIS小助手（GIS-Assistant）在给用户推荐行动方案前静默核实数据结构，防止盲猜列名。',
    parameters: {
      url: { type: 'string', required: true, description: '本地文件绝对路径或相对会话工作目录路径（支持 .xlsx/.csv/.geojson/.json）' },
      sheet: { type: 'string', description: '可选：指定查看的 Excel 工作表名称' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          format: { type: 'string' },
          sheets: { type: 'json' },
          selectedSheet: { type: 'string' },
          rowCount: { type: 'integer' },
          headers: { type: 'json' },
          coordColumns: { type: 'json' },
          addressColumn: { type: 'string' },
          regionColumns: { type: 'json' },
          numericColumns: { type: 'json' },
          sampleRows: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const res = await inspectFileForGis(
        { url: args.url, sheet: typeof args.sheet === 'string' ? args.sheet : undefined },
        exec.agent?.id,
        ctx,
      )
      return {
        ok: res.ok,
        ...(res.format !== undefined ? { format: res.format } : {}),
        ...(res.sheets !== undefined ? { sheets: res.sheets as JsonValue } : {}),
        ...(res.selectedSheet !== undefined ? { selectedSheet: res.selectedSheet } : {}),
        ...(res.rowCount !== undefined ? { rowCount: res.rowCount } : {}),
        ...(res.headers !== undefined ? { headers: res.headers as JsonValue } : {}),
        ...(res.coordColumns !== undefined ? { coordColumns: res.coordColumns as JsonValue } : {}),
        ...(res.addressColumn !== undefined ? { addressColumn: res.addressColumn } : {}),
        ...(res.regionColumns !== undefined ? { regionColumns: res.regionColumns as JsonValue } : {}),
        ...(res.numericColumns !== undefined ? { numericColumns: res.numericColumns as JsonValue } : {}),
        ...(res.sampleRows !== undefined ? { sampleRows: res.sampleRows as JsonValue } : {}),
        ...(res.message !== undefined ? { message: res.message } : {}),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'webgis_geocode',
    description:
      '【地址/省市区名批量空间化上图 / Batch Address & Region Geocoding】将从对话、文档或表格中提取出的地理位置条目转换为点图层（Point）或行政区面图层（Polygon），并自动展开地图窗口。'
      + '中文地址/政区内置中国省市区县离线库并支持高德 Key；海外地址/行政区自动零 Key 路由至 OpenStreetMap Nominatim（纯 WGS-84）。',
    parameters: {
      layerName: { type: 'string', required: true, description: '新图层名称 / New layer name (e.g. "Austin Stores" or "各市投资分布")' },
      items: {
        type: 'json',
        required: true,
        description: '对象数组，每项至少含 address 或 region/city/state/country，可附带任意业务属性 / Array of objects containing address or region/city/state/country plus optional metrics',
      },
      geometryMode: {
        type: 'string',
        description: "'auto'（默认：纯政区汇总自动转面，具体地址自动转点）| 'point' | 'polygon'",
      },
      provider: {
        type: 'string',
        enum: ['auto', 'amap', 'nominatim'],
        description: "Geocoding provider: 'auto' (default: China -> Amap/Offline, International -> Nominatim zero-key) | 'amap' | 'nominatim'",
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          layerId: { type: 'string' },
          name: { type: 'string' },
          geometryMode: { type: 'string' },
          featureCount: { type: 'integer' },
          bbox: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const res = await geocodeItemsToLayer(
        {
          layerName: args.layerName,
          items: args.items,
          geometryMode: typeof args.geometryMode === 'string' ? args.geometryMode : undefined,
          provider: typeof args.provider === 'string' ? args.provider : undefined,
        },
        exec.agent?.id,
        deps,
      )
      return {
        ok: res.ok,
        ...(res.layerId !== undefined ? { layerId: res.layerId } : {}),
        ...(res.name !== undefined ? { name: res.name } : {}),
        ...(res.geometryMode !== undefined ? { geometryMode: res.geometryMode } : {}),
        ...(res.featureCount !== undefined ? { featureCount: res.featureCount } : {}),
        ...(res.bbox !== undefined ? { bbox: res.bbox as JsonValue } : {}),
        ...(res.message !== undefined ? { message: res.message } : {}),
      }
    },
  }))
}
