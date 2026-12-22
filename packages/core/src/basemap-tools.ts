/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 底图矢量要素导出工具（webgis_export_basemap）。
 *
 * 用户说「把当前范围的地图数据导出来 / 导出地图上的河流」→ 本工具从**底图矢量瓦片**里
 * 取出真实要素，落成一个可分析、可链式操作的结果图层。
 *
 * 分工（与插件其他能力一致）：
 * - 模型：把用户的说法映射到 source-layer（"河流"→waterway），以及可选的名字/类目过滤。
 * - 程序：提取、去重、按名字归组、产出图层。几何全部来自瓦片数据，模型不"估"任何坐标。
 *
 * 边界（"我们不是爬虫"）：只覆盖**当前视窗、当前 zoom 已加载的瓦片**，不主动多取、不跨级取。
 * 因此它是"把你在图上看到的变成图层"，不是批量导出；要全量数据请走文件导入
 * （Geofabrik 的 OSM 提取 / Overpass API → webgis_load_dataset）。
 *
 * Basemap vector feature export tool (webgis_export_basemap).
 * When the user says "export the map data in the current extent / export the rivers on the map", this tool pulls real features from the **basemap vector tiles** into a result layer that can be analyzed and chained further.
 * Division of labor (consistent with other plugin capabilities):
 * - Model: maps the user's wording to a source-layer ("river" -> waterway) plus optional name/category filters.
 * - Program: extracts, deduplicates, groups by name, and produces layers. All geometry comes from tile data; the model never "guesses" coordinates.
 * Boundary ("we are not a scraper"): only covers tiles already loaded for the **current viewport and current zoom**; it does not fetch extra tiles or cross zoom levels.
 * So it turns "what you see on the map" into a layer, not a bulk export; for full datasets use file import (Geofabrik OSM extracts / Overpass API -> webgis_load_dataset).
 */
import type { CoreToolHost as Context } from './runtime/core-tool.js'
import { defineCoreTool as defineTool } from './runtime/core-tool.js'
import type { JsonValue } from './runtime/tool-def.js'
import type { FeatureCollection } from 'geojson'
import { BASEMAP_LAYERS, basemapLayerCatalog, resolveBasemapLayer } from '@duckmap/shared/basemap-layers'
import type { GeoToolRuntime } from './geo-tools-runtime.js'
import { REMINDER_EN } from './geo-tools-runtime.js'
import { pickLocalized } from '@duckmap/shared/locale'

export function registerBasemapTools(ctx: Context, rt: GeoToolRuntime): void {
  const { COMMON, REMINDER, LAYER_RESULT_SCHEMA, text, hooks } = rt

  ctx.tools.register(defineTool({
    name: 'webgis_export_basemap',
    description: COMMON
      + '【导出当前视野的底图数据 → 新图层】把当前地图视野内的**底图矢量要素**取出为新图层，可继续做分析（算长度/面积、做缓冲、空间叠加等）。'
      + '⚠ 三个「导出」别混：本工具**不产出文件**，是把底图要素变成图层；用户要**数据文件**（CSV/GeoJSON）用 webgis_export_layer；要**图片**用 webgis_export_map。'
      + `内置图层：${basemapLayerCatalog()}。`
      + '**用户没指定具体图层时（如"导出当前范围的地图数据"）不要传 layer** —— 会导出全部内容图层并**按几何分成点/线/面三个结果图层**，这才是该需求的默认语义。'
      + '用户指定了某一类时才传 layer（如"河流""道路""建筑"），会映射到对应的底图图层，只出一个图层。'
      + '可选：name 按名字筛选（如只要"白浪河"，河流/公园/POI 带名字）；classes 按类目筛选（如只要 primary 道路）。默认把同名要素归并成一个要素（同一条河在瓦片里分段存储）。'
      + '⚠️ 前提：当前底图必须是**矢量底图**（OpenFreeMap Liberty）；光栅底图（高德标准/浅色/卫星、天地图、Esri 影像）没有矢量几何可提取。'
      + '⚠️ 范围仅限**当前视野**，不是批量导出。⚠️ 道路图层（transportation）**不带路名**，按名字筛路无效（要路名请点名 transportation_name）。'
      + '⚠️ 底图瓦片按缩放级别裁剪，级别越低图层越少（POI/建筑要到城市级才有）——视野很广时点要素少不是漏导，结果里会列出该级别不存在的图层，请转告用户并建议放大后再导。',
    parameters: {
      layer: { type: 'string', description: '要导出的底图图层（用户说法或图层名，如 河流 / waterway / 道路）。**用户没指定具体类别时省略** → 导出全部并分成点/线/面三个图层' },
      name: { type: 'string', description: '只导出名字包含该串的要素（如 白浪河）。河流/公园/POI 支持；道路不支持' },
      classes: { type: 'json', description: '只导出这些类目，字符串数组（如 ["river","canal"] 或 ["primary","secondary"]）。留空=全部' },
      group: { type: 'boolean', description: '是否把同名要素归并成一个要素，默认 true（同一条河归成 1 个）。false=保留瓦片分段' },
    },
    output: { schema: LAYER_RESULT_SCHEMA, render: (_a, v) => text(JSON.stringify(v)) },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute(args, exec) {
      const { pushResult } = rt.sess(exec)
      const locale = exec.locale ?? 'zh'
      const tr = (zh: string, en: string): string => pickLocalized(locale, zh, en)
      const layerNameOf = (sp: { name: string; sourceLayer: string }): string => (locale === 'en' ? sp.sourceLayer : sp.name)
      const asked = typeof args.layer === 'string' ? args.layer.trim() : ''
      const spec = asked ? resolveBasemapLayer(asked) : null
      if (asked && !spec) {
        return Promise.resolve({
          ok: false,
          message: tr(
            `认不出要导出哪个图层：「${asked}」。可选：${basemapLayerCatalog()}。`
              + '请换成上面其中一个名字；若用户没指定具体类别，省略 layer 参数即可导出全部（分点/线/面三个图层）。',
            `Unrecognized basemap layer: "${asked}". Available: ${BASEMAP_LAYERS.map((l) => `${l.sourceLayer} (${l.name})`).join(', ')}. `
              + 'Use one of these names; if the user did not specify a category, omit the layer parameter to export everything split into point/line/polygon layers.',
          ),
        })
      }
      if (!hooks?.exportBasemapFeatures) {
        return Promise.resolve({ ok: false, message: tr('底图要素导出不可用（插件未接线）', 'Basemap feature export is unavailable (plugin not wired)') })
      }
      if (typeof args.name === 'string' && args.name && spec && !spec.hasName) {
        return Promise.resolve({
          ok: false,
          message: tr(
            `「${spec.name}」图层不带名字属性，无法按 name 筛选。`
              + (spec.sourceLayer === 'transportation' ? '路名在 transportation_name 图层（点名它可导出带路名的道路）。可以用 classes 按道路等级筛选。' : '请去掉 name 参数或换一个带名字的图层。'),
            `The "${spec.sourceLayer}" layer has no name attribute, so it cannot be filtered by name. `
              + (spec.sourceLayer === 'transportation' ? 'Road names live in the transportation_name layer (name it to export roads with names). Use classes to filter by road class.' : 'Remove the name parameter or choose a layer that has names.'),
          ),
        })
      }
      const classes = Array.isArray(args.classes)
        ? args.classes.filter((c: unknown): c is string => typeof c === 'string')
        : undefined
      return hooks.exportBasemapFeatures(exec.agent?.id, {
        ...(spec ? { sourceLayer: spec.sourceLayer } : {}),
        ...(typeof args.name === 'string' && args.name ? { name: args.name } : {}),
        ...(classes && classes.length ? { classes } : {}),
        ...(typeof args.group === 'boolean' ? { group: args.group } : {}),
      }).then((res) => {
        if (!res.ok) return { ok: false, message: res.message }
        const r = res.result
        const KIND_LABEL = { point: '点', line: '线', polygon: '面' } as const
        const KIND_LABEL_EN = { point: 'point', line: 'line', polygon: 'polygon' } as const
        const kindLabel = (k: keyof typeof KIND_LABEL): string => (locale === 'en' ? KIND_LABEL_EN[k] : KIND_LABEL[k])
        // 指定了图层 → 一个结果图层；未指定 → 按几何分成点/线/面（最多三个） / A layer was specified -> one result layer; otherwise split by geometry into point/line/polygon (up to three).
        const outs = r.groups.map((g) => ({
          kind: g.kind,
          out: pushResult(
            spec
              ? tr(`底图-${spec.name}`, `Basemap - ${spec.sourceLayer}`)
              : tr(`底图-${KIND_LABEL[g.kind]}`, `Basemap - ${KIND_LABEL_EN[g.kind]}`),
            g.geojson as unknown as FeatureCollection,
            spec
              ? layerNameOf(spec)
              : tr(`底图${KIND_LABEL[g.kind]}要素`, `Basemap ${KIND_LABEL_EN[g.kind]} features`),
          ),
        }))
        const first = outs[0]
        if (!first) return { ok: false as const, message: tr('底图要素提取结果为空（未生成任何图层）', 'Basemap feature extraction returned no layers') }
        const total = r.groups.reduce((a, g) => a + g.featureCount, 0)
        const sep = tr('、', ', ')
        const segments = r.groups.map((g) => `${kindLabel(g.kind)} ${g.featureCount}`).join(sep)
        const merged = typeof args.group === 'boolean' && !args.group
          ? tr('（未归并）', ' (not merged)')
          : tr('（同名已归并）', ' (same-name merged)')
        const names = r.names.length ? tr(`\n名字：${r.names.join(sep)}${r.names.length >= 40 ? '…' : ''}`, `\nNames: ${r.names.join(sep)}${r.names.length >= 40 ? '…' : ''}`) : ''
        const cls = Object.keys(r.classes).length
          ? tr(
              `\n类目：${Object.entries(r.classes).map(([k, v]) => `${k} ${v}`).join(sep)}`,
              `\nClasses: ${Object.entries(r.classes).map(([k, v]) => `${k} ${v}`).join(sep)}`,
            )
          : ''
        const head = spec
          ? tr(`从底图图层「${spec.sourceLayer}」按当前视野导出：`, `Exported from basemap layer "${spec.sourceLayer}" for the current view: `)
          : tr(
              `按当前视野导出底图全部内容图层（取到 ${r.usedLayers.join(sep)}），按几何分成 ${r.groups.length} 个图层：`,
              `Exported all basemap content layers for the current view (got ${r.usedLayers.join(sep)}), split by geometry into ${r.groups.length} layer(s): `,
            )
        const missing = r.missingLayers.filter((n) => ['poi', 'building', 'housenumber', 'aeroway'].includes(n))
        const zoomHint = !spec && missing.length
          ? tr(
              `\nℹ 当前缩放级别较低，底图瓦片在该级别不含这些图层：${missing.join(sep)}。放大到城市/街区级别再导出，点要素会多很多。`,
              `\nℹ The current zoom level is low, so basemap tiles do not include these layers at this level: ${missing.join(sep)}. Zoom in to city/street level and export again for many more point features.`,
            )
          : ''
        const layerList = outs.map((o) => tr(`${o.out.layerId}（${KIND_LABEL[o.kind]} ${o.out.featureCount}）`, `${o.out.layerId} (${KIND_LABEL_EN[o.kind]} ${o.out.featureCount})`)).join(sep)
        return {
          ...first.out,
          message: tr(
            `${head}原始 ${r.rawCount} 个 → 去重 ${r.dedupedCount} 个 → ${total} 个要素${merged}。`
              + `\n生成图层：${layerList}`
              + (spec ? `（${segments}）` : '')
              + `${names}${cls}${zoomHint}${r.note ? `\n⚠ ${r.note}` : ''}`
              + '\n这是当前视野的底图数据副本，可直接用 webgis_layer_info / 统计工具 / 缓冲等继续分析。'
              + `${REMINDER}`,
            `${head}raw ${r.rawCount} → deduped ${r.dedupedCount} → ${total} feature(s)${merged}.`
              + `\nCreated layers: ${layerList}`
              + (spec ? ` (${segments})` : '')
              + `${names}${cls}${zoomHint}${r.note ? `\n⚠ ${r.note}` : ''}`
              + '\nThis is a copy of the basemap data in the current view; continue analyzing it with webgis_layer_info, statistics tools, buffers, and more.'
              + REMINDER_EN,
          ),
        }
      })
    },
  }))
}
