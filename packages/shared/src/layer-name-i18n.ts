/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 派生 GIS 图层操作前缀的单一词表与双向本地化纯函数（零 Node / 零 DOM / 零宿主依赖）。
 * - 供 `@duckmap/core`（创建期本地化 + 工具结果/错误兜底）与 `@duckmap/web-ui`（展示期随语言实时切换）共享；
 * - 仅递归翻译由 ` - ` 分隔的已知开头操作前缀，绝不改动尾部数据集名、字段值或用户自定义图层名。
 */
import type { DuckMapLocale } from './locale.js'

/** 已知 GIS 派生操作标签：中文 → 英文（唯一事实源）。 */
export const GEO_OP_LABEL_EN: Readonly<Record<string, string>> = {
  '创建点': 'Create point',
  '创建线': 'Create line',
  '创建面': 'Create polygon',
  '缓冲': 'Buffer',
  '缓冲区': 'Buffer',
  '质心': 'Centroids',
  '凸包': 'Convex hull',
  '外接矩形': 'Bounding box',
  '溶解': 'Dissolve',
  '简化': 'Simplify',
  '拆分': 'Explode',
  '平滑': 'Smooth',
  '重投影': 'Reproject',
  '规则格网': 'Regular grid',
  '泰森多边形': 'Voronoi',
  '属性连接': 'Attribute join',
  '位置筛选': 'Location filter',
  '筛选': 'Filter',
  '空间筛选': 'Spatial filter',
  '空间连接': 'Spatial join',
  '空间聚合': 'Spatial aggregation',
  '核密度': 'Kernel density',
  '平均最近邻': 'Average nearest neighbor',
  'Gi*热点': 'Gi* Hotspot',
  '热点分析': 'Hotspot analysis',
  '裁剪': 'Clip',
  '求交': 'Intersect',
  '差集': 'Difference',
  '并集': 'Union',
  '叠加': 'Overlay',
  '编辑字段': 'Edit field',
  'OD 矩阵': 'OD matrix',
  '聚类': 'Clusters',
  '热力图': 'Heatmap',
  '等值线': 'Contours',
  '按属性筛选': 'Filter',
  '按位置筛选': 'Location filter',
  'SQL': 'SQL',
  'LISA': 'LISA',
}

/** 反向映射：英文（小写）→ 中文（跳过同义别名，保留规范中文词）。 */
const GEO_OP_EN_TO_ZH: Readonly<Record<string, string>> = {
  'create point': '创建点',
  'create line': '创建线',
  'create polygon': '创建面',
  'buffer': '缓冲',
  'centroids': '质心',
  'convex hull': '凸包',
  'bounding box': '外接矩形',
  'dissolve': '溶解',
  'simplify': '简化',
  'explode': '拆分',
  'smooth': '平滑',
  'reproject': '重投影',
  'regular grid': '规则格网',
  'voronoi': '泰森多边形',
  'attribute join': '属性连接',
  'location filter': '位置筛选',
  'filter': '筛选',
  'spatial filter': '空间筛选',
  'spatial join': '空间连接',
  'spatial aggregation': '空间聚合',
  'kernel density': '核密度',
  'average nearest neighbor': '平均最近邻',
  'gi* hotspot': 'Gi*热点',
  'hotspot analysis': '热点分析',
  'clip': '裁剪',
  'intersect': '求交',
  'difference': '差集',
  'union': '并集',
  'overlay': '叠加',
  'edit field': '编辑字段',
  'od matrix': 'OD 矩阵',
  'clusters': '聚类',
  'heatmap': '热力图',
  'contours': '等值线',
  'sql': 'SQL',
  'lisa': 'LISA',
}

const DERIVED_SEP = ' - '
const ATTR_JOIN_ZH_PREFIX = '属性连接（'
const ATTR_JOIN_EN_RE = /^attribute join \((.+)\)$/i

/** Translate a single GIS operation label into English (returns input unchanged if unknown). */
export function opLabelToEn(op: string): string {
  if (op.startsWith(ATTR_JOIN_ZH_PREFIX) && op.endsWith('）')) {
    return `Attribute join (${op.slice(ATTR_JOIN_ZH_PREFIX.length, -1)})`
  }
  return GEO_OP_LABEL_EN[op] ?? op
}

/** Translate a single GIS operation label into Chinese (returns input unchanged if unknown). */
export function opLabelToZh(op: string): string {
  const m = ATTR_JOIN_EN_RE.exec(op)
  if (m) return `属性连接（${m[1]}）`
  return GEO_OP_EN_TO_ZH[op.toLowerCase()] ?? op
}

function translateOpSegment(segment: string, locale: DuckMapLocale): string | null {
  const trimmed = segment.trim()
  if (!trimmed) return null
  if (locale === 'en') {
    const en = opLabelToEn(trimmed)
    return en !== trimmed ? en : null
  }
  const zh = opLabelToZh(trimmed)
  return zh !== trimmed ? zh : null
}

/**
 * 双向本地化派生图层名的链式操作前缀（以 ` - ` 分隔）。
 * 示例：
 * - `localizeDerivedLayerName('位置筛选 - 筛选 - New York Sample Stores', 'en')`
 *   → `'Location filter - Filter - New York Sample Stores'`
 * - `localizeDerivedLayerName('Difference - Convex hull - My Stores', 'zh')`
 *   → `'差集 - 凸包 - My Stores'`
 * - `localizeDerivedLayerName('用户自定义名称', 'en')` → `'用户自定义名称'`（原样保留）
 */
export function localizeDerivedLayerName(name: string, locale: DuckMapLocale): string {
  if (!name || !name.includes(DERIVED_SEP)) return name
  const parts = name.split(DERIVED_SEP)
  let changed = false
  // 仅从左向右连续转换已知操作前缀；遇到第一个非操作词立即停止，避免误伤数据集名/用户命名。
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i] ?? ''
    const mapped = translateOpSegment(seg, locale)
    if (mapped === null) {
      // 如果已经是目标语言中的已知操作词（如 `Buffer - 筛选 - Foo` 混合态），继续向后扫下一段
      const segTrim = seg.trim()
      const alreadyTarget = locale === 'en'
        ? (ATTR_JOIN_EN_RE.test(segTrim) || Object.prototype.hasOwnProperty.call(GEO_OP_EN_TO_ZH, segTrim.toLowerCase()))
        : ((segTrim.startsWith(ATTR_JOIN_ZH_PREFIX) && segTrim.endsWith('）')) || Object.prototype.hasOwnProperty.call(GEO_OP_LABEL_EN, segTrim))
      if (alreadyTarget) continue
      break
    }
    parts[i] = mapped
    changed = true
  }
  return changed ? parts.join(DERIVED_SEP) : name
}
