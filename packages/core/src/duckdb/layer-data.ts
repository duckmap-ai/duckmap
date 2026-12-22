/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DuckDB 图层全量数据访问辅助：把「未在 layer.geojson 中物化 / 只带抽样预览」的图层数据
 * 统一从 DuckDB 表（duckTable）按需读取，供渲染、属性表分页、单行查询与导出共用。
 *
 * 典型触发场景：未物化挂载的 GeoParquet 图层（totalCount=9365、geojson 只是 2000 行抽样预览，
 * materialized=false，全量数据在 duckTable 视图中）。过去 layer-render / layer-attrs / export-layer 等
 * 路由直接读 layer.geojson，导致地图、属性表、导出都只能看到 2000 行；这里用统一的 DuckDB 读取替换。
 *
 * DuckDB layer full-data helpers: read layers whose full data lives in DuckDB (`duckTable`) — e.g.
 * unmaterialized GeoParquet layers where `layer.geojson` is only a sample preview (`materialized=false`) —
 * for rendering, attribute paging, single-row lookup, and export.
 */
import type { Feature, FeatureCollection } from 'geojson'
import type { GisLayer } from '../geo-processing.js'
import type { DuckColumn, DuckDbRow, DuckGeomFormat } from './types.js'
import type { DuckDbEngine } from './engine.js'
import {
  buildGeomSelect, DUCK_RID, normalizeValue, quoteIdent, validGeometry,
} from './geometry.js'
import { compileWhereToDuckSql, parseLayerWhere, parseWhereExpr } from '../where-expr.js'

/** DuckDB 分批 IN (...) 查询块大小。 / Batch size for chunked DuckDB `IN (...)` queries. */
const DUCK_RID_BATCH_SIZE = 2000

export interface DuckLayerDataContext {
  engine: DuckDbEngine
  table: string
  desc: DuckColumn[]
  geom: { column: string; format: DuckGeomFormat; sourceCrs: string | null } | null
  coords: { lon: string; lat: string } | null
  /** 非内部属性列（排除 __rid 与几何列）。 / Attribute columns excluding `__rid` and the geometry column. */
  attrs: string[]
  /** 图层定义查询编译后的 SQL（无定义查询或编译失败为 null）。 / Compiled layer definition-query SQL (null when absent or failed). */
  whereSql: string | null
  whereError?: string
}

/** 图层是否为未全量物化的 DuckDB 图层（geojson 只是预览/抽样，全量在 duckTable）。 / Whether the layer is an unmaterialized DuckDB layer (`geojson` is only a preview/sample; full data lives in `duckTable`). */
export function isUnmaterializedDuckLayer(layer: GisLayer): boolean {
  if (!layer.duckTable) return false
  if (layer.materialized === false) return true
  return layer.totalCount !== undefined && layer.totalCount > (layer.geojson?.features?.length ?? 0)
}

/** 图层是否有可查询的 DuckDB 空间表（几何列或经纬度列）。 / Whether the layer has a queryable DuckDB spatial table (geometry or lon/lat columns). */
export function hasDuckQueryableTable(layer: GisLayer): boolean {
  return Boolean(layer.duckTable && (layer.duckGeom || layer.duckCoords))
}

/**
 * 解析图层定义查询并编译为 DuckDB SQL（带列类型，跨类型比较安全）。
 * 与渲染/属性表的历史降级策略一致：无定义查询、语法错误或编译失败时返回 null（不做过滤）并附 whereError。
 */
export function compileLayerWhereSql(
  where: string | undefined,
  desc: readonly DuckColumn[],
): { sql: string | null; error?: string } {
  const ast = parseLayerWhere(where)
  if (ast === undefined) return { sql: null }
  if (ast === null) {
    let msg = '条件表达式语法错误'
    try { parseWhereExpr(where ?? '') } catch (err) { msg = err instanceof Error ? err.message : String(err) }
    return { sql: null, error: msg }
  }
  const allowed = new Set(desc.map((c) => c.name).filter((n) => n !== DUCK_RID))
  const types = new Map(desc.map((c) => [c.name, c.type] as const))
  try {
    return { sql: compileWhereToDuckSql(ast, allowed, types) }
  } catch (err) {
    return { sql: null, error: err instanceof Error ? err.message : String(err) }
  }
}

/** 打开图层的 DuckDB 数据上下文；图层没有可查询的 DuckDB 空间表时返回 null。 / Open the DuckDB data context for a layer; returns null when the layer has no queryable DuckDB spatial table. */
export async function openDuckLayerData(
  layer: GisLayer,
  engine: DuckDbEngine,
): Promise<DuckLayerDataContext | null> {
  if (!hasDuckQueryableTable(layer) || !layer.duckTable) return null
  const table = layer.duckTable
  const desc = await engine.describe(table)
  const geomCol = layer.duckGeom?.column
  const attrs = desc.map((c) => c.name).filter((n) => n !== DUCK_RID && n !== geomCol)
  const where = compileLayerWhereSql(layer.where, desc)
  return {
    engine,
    table,
    desc,
    geom: layer.duckGeom ? { ...layer.duckGeom } : null,
    coords: layer.duckCoords ? { ...layer.duckCoords } : null,
    attrs,
    whereSql: where.sql,
    ...(where.error ? { whereError: where.error } : {}),
  }
}

function normalizeRids(rids: readonly number[] | undefined | null): number[] {
  if (!rids || rids.length === 0) return []
  const set = new Set<number>()
  for (const v of rids) {
    const n = Number(v)
    if (Number.isInteger(n) && n >= 0) set.add(n)
  }
  return [...set].sort((a, b) => a - b)
}

function buildWhereSql(
  ctx: DuckLayerDataContext,
  opts: { whereSql?: string | null; rids?: readonly number[] | null },
): string | null {
  const parts: string[] = []
  const where = opts.whereSql === undefined ? ctx.whereSql : opts.whereSql
  if (where) parts.push(`(${where})`)
  const rids = normalizeRids(opts.rids)
  if (opts.rids && rids.length > 0) {
    parts.push(`${quoteIdent(DUCK_RID)} IN (${rids.join(', ')})`)
  }
  return parts.length > 0 ? parts.join(' AND ') : null
}

function buildPageSql(limit?: number, offset?: number): string {
  let out = ''
  if (limit !== undefined && Number.isFinite(limit) && limit >= 0) {
    out += ` LIMIT ${Math.floor(limit)}`
    if (offset !== undefined && Number.isFinite(offset) && offset > 0) out += ` OFFSET ${Math.floor(offset)}`
  }
  return out
}

/**
 * 统计图层在定义查询（可选）下的总行数。
 * Count the layer rows under the layer definition query (and optional extra rids filter).
 */
export async function countDuckLayerRows(
  ctx: DuckLayerDataContext,
  opts: { whereSql?: string | null } = {},
): Promise<number> {
  const where = buildWhereSql(ctx, { whereSql: opts.whereSql })
  const rows = await ctx.engine.run(
    `SELECT count(*) AS __n FROM ${ctx.table}${where ? ` WHERE ${where}` : ''}`,
  )
  const n = Number(rows[0]?.__n)
  return Number.isFinite(n) ? n : 0
}

export interface FetchDuckLayerFeaturesOptions {
  /** 覆盖定义查询 SQL；传入 null 表示不按定义查询过滤。 / Override definition-query SQL; null disables definition-query filtering. */
  whereSql?: string | null
  rids?: readonly number[] | null
  limit?: number
  offset?: number
  /** 仅输出指定属性列（缺省全部属性列）。 / Restrict output properties to these columns (defaults to all attribute columns). */
  columns?: readonly string[]
  /** 是否在 properties 中附带 `__rid`。 / Whether to include `__rid` in properties. */
  includeRidProperty?: boolean
  /** 是否把 feature.id 设为 `__rid`。 / Whether to set `feature.id` to `__rid`. */
  includeFeatureId?: boolean
}

interface FeatureBuildOptions {
  columns: readonly string[]
  includeRidProperty: boolean
  includeFeatureId: boolean
  coords?: { lon: string; lat: string } | null
}

function featureFromDuckRow(row: DuckDbRow, opts: FeatureBuildOptions): Feature | null {
  if (!row || typeof row !== 'object') return null
  let geometry: Feature['geometry'] | null = null
  if (opts.coords) {
    const lonRaw = row[opts.coords.lon]
    const latRaw = row[opts.coords.lat]
    if (lonRaw == null || latRaw == null) return null
    if (typeof lonRaw === 'string' && lonRaw.trim() === '') return null
    if (typeof latRaw === 'string' && latRaw.trim() === '') return null
    const lon = Number(lonRaw)
    const lat = Number(latRaw)
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) return null
    geometry = { type: 'Point', coordinates: [lon, lat] }
  } else {
    const raw = row.__geometry
    if (raw == null || (typeof raw === 'string' && raw.trim() === '')) return null
    let parsed: unknown
    try {
      parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    } catch {
      return null
    }
    if (!validGeometry(parsed)) return null
    geometry = parsed as Feature['geometry']
  }
  const properties: Record<string, unknown> = {}
  for (const k of opts.columns) {
    if (k in row) properties[k] = normalizeValue(row[k])
  }
  const ridRaw = row[DUCK_RID]
  const rid = ridRaw == null ? NaN : Number(normalizeValue(ridRaw))
  if (opts.includeRidProperty && Number.isFinite(rid)) properties[DUCK_RID] = rid
  const feature: Feature = { type: 'Feature', geometry, properties }
  if (opts.includeFeatureId && Number.isFinite(rid)) feature.id = rid
  return feature
}

/**
 * 从 DuckDB 图层读取完整要素（标准 WGS-84 GeoJSON），支持定义查询、rids 过滤与分页。
 * Fetch full features from the DuckDB layer (WGS-84 GeoJSON) with definition query, rid filter, and paging support.
 */
export async function fetchDuckLayerFeatures(
  ctx: DuckLayerDataContext,
  opts: FetchDuckLayerFeaturesOptions = {},
): Promise<Feature[]> {
  const columns = opts.columns ? opts.columns.filter((c) => ctx.desc.some((d) => d.name === c)) : ctx.attrs
  if (opts.rids) {
    const rids = normalizeRids(opts.rids)
    if (rids.length === 0) return []
    const offset = Math.max(0, Math.floor(opts.offset ?? 0))
    const limit = opts.limit !== undefined ? Math.max(0, Math.floor(opts.limit)) : undefined
    if (limit === 0) return []
    const slice = rids.slice(offset, limit !== undefined ? offset + limit : undefined)
    const out: Feature[] = []
    // 按 rids 批量读取（大列表分块，避免单条 SQL 过长） / Batch by rids (chunk large lists to keep SQL bounded)
    for (let i = 0; i < slice.length; i += DUCK_RID_BATCH_SIZE) {
      const batch = slice.slice(i, i + DUCK_RID_BATCH_SIZE)
      const where = buildWhereSql(ctx, { whereSql: opts.whereSql, rids: batch })
      out.push(...await queryFeatures(ctx, columns, where, undefined, undefined, opts))
    }
    return out
  }
  const where = buildWhereSql(ctx, { whereSql: opts.whereSql })
  return queryFeatures(ctx, columns, where, opts.offset, opts.limit, opts)
}

async function queryFeatures(
  ctx: DuckLayerDataContext,
  columns: readonly string[],
  where: string | null,
  offset: number | undefined,
  limit: number | undefined,
  opts: FetchDuckLayerFeaturesOptions,
): Promise<Feature[]> {
  const engine = ctx.engine
  let selectList: string
  let buildOpts: FeatureBuildOptions
  if (ctx.geom) {
    if (!(await engine.ensureSpatial())) {
      throw new Error('读取几何要素需要 DuckDB spatial 扩展（当前不可用）')
    }
    const g = ctx.geom
    // 几何列始终使用完整表结构；属性投影列可能被 columns 限制 / Geometry uses the geometry column; properties may be projected
    selectList = [
      quoteIdent(DUCK_RID),
      ...columns.map(quoteIdent),
      buildGeomSelect(g.column, g.format, g.sourceCrs),
    ].join(', ')
    // 若 attributes 中没有包含其他列，不影响转换（按 columns 取 properties） / conversion reads properties from `columns`
    buildOpts = {
      columns,
      includeRidProperty: opts.includeRidProperty === true,
      includeFeatureId: opts.includeFeatureId === true,
    }
  } else if (ctx.coords) {
    const needed = new Set<string>([DUCK_RID, ...columns, ctx.coords.lon, ctx.coords.lat])
    selectList = [...needed].map(quoteIdent).join(', ')
    buildOpts = {
      columns,
      includeRidProperty: opts.includeRidProperty === true,
      includeFeatureId: opts.includeFeatureId === true,
      coords: ctx.coords,
    }
  } else {
    return []
  }
  const rows = await engine.run(
    `SELECT ${selectList} FROM ${ctx.table}${where ? ` WHERE ${where}` : ''} ORDER BY ${quoteIdent(DUCK_RID)}${buildPageSql(limit, offset)}`,
  )
  const features: Feature[] = []
  for (const row of rows) {
    const feat = featureFromDuckRow(row, buildOpts)
    if (feat) features.push(feat)
  }
  return features
}

export interface DuckLayerAttrRow {
  rid: number
  props: Record<string, unknown>
}

function rowToProps(row: DuckDbRow, attrs: readonly string[]): Record<string, unknown> {
  const props: Record<string, unknown> = {}
  for (const k of attrs) props[k] = normalizeValue(row[k])
  return props
}

/** 按 offset/limit 读取属性行（含 `__rid` 便于前端行定位）。 / Read attribute rows by offset/limit (each row carries `__rid` for client row lookup). */
export async function fetchDuckLayerAttrPage(
  ctx: DuckLayerDataContext,
  opts: { offset?: number; limit?: number; whereSql?: string | null } = {},
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where = buildWhereSql(ctx, { whereSql: opts.whereSql })
  const total = await countDuckLayerRows(ctx, { whereSql: opts.whereSql })
  const selectList = [quoteIdent(DUCK_RID), ...ctx.attrs.map(quoteIdent)].join(', ')
  const rows = await ctx.engine.run(
    `SELECT ${selectList} FROM ${ctx.table}${where ? ` WHERE ${where}` : ''} ORDER BY ${quoteIdent(DUCK_RID)}${buildPageSql(opts.limit ?? 200, opts.offset ?? 0)}`,
  )
  return {
    total,
    rows: rows.map((row) => {
      const props = rowToProps(row, ctx.attrs)
      const rid = Number(normalizeValue(row[DUCK_RID]))
      if (Number.isFinite(rid)) props[DUCK_RID] = rid
      return props
    }),
  }
}

/** 按 rids 读取属性行（保持按 __rid 升序；无效/不存在的 rid 跳过）。 / Read attribute rows by rids (ordered by `__rid`; missing rids are skipped). */
export async function fetchDuckLayerAttrRowsByRids(
  ctx: DuckLayerDataContext,
  rids: readonly number[],
): Promise<Array<Record<string, unknown>>> {
  const normalized = normalizeRids(rids).slice(0, 500)
  if (normalized.length === 0) return []
  const where = buildWhereSql(ctx, { whereSql: null, rids: normalized })
  const selectList = [quoteIdent(DUCK_RID), ...ctx.attrs.map(quoteIdent)].join(', ')
  const rows = await ctx.engine.run(
    `SELECT ${selectList} FROM ${ctx.table}${where ? ` WHERE ${where}` : ''} ORDER BY ${quoteIdent(DUCK_RID)}`,
  )
  return rows.map((row) => {
    const props = rowToProps(row, ctx.attrs)
    const rid = Number(normalizeValue(row[DUCK_RID]))
    if (Number.isFinite(rid)) props[DUCK_RID] = rid
    return props
  })
}

/** 按 __rid 读取单行属性；不存在返回 null。 / Read a single attribute row by `__rid`; returns null when absent. */
export async function fetchDuckLayerRowByRid(
  ctx: DuckLayerDataContext,
  rid: number,
): Promise<Record<string, unknown> | null> {
  if (!Number.isInteger(rid) || rid < 0) return null
  const selectList = [quoteIdent(DUCK_RID), ...ctx.attrs.map(quoteIdent)].join(', ')
  const rows = await ctx.engine.run(
    `SELECT ${selectList} FROM ${ctx.table} WHERE ${quoteIdent(DUCK_RID)} = ${rid} LIMIT 1`,
  )
  const row = rows[0]
  if (!row) return null
  return rowToProps(row, ctx.attrs)
}

/** 单次导出/读取 DuckDB 图层要素的上限（防极端百万级全量导出把宿主堆撑爆，与选中要素导出一致）。 / Max features read/exported from a DuckDB layer in one call (guards against OOM on million-row exports, matching selected-feature export). */
export const MAX_DUCK_LAYER_EXPORT_FEATURES = 200_000

/** 图层全量要素转 FeatureCollection（导出/工具用）。 / Full layer features as a FeatureCollection (for export/tools). */
export async function fetchDuckLayerFeatureCollection(
  ctx: DuckLayerDataContext,
  opts: FetchDuckLayerFeaturesOptions = {},
): Promise<FeatureCollection> {
  return { type: 'FeatureCollection', features: await fetchDuckLayerFeatures(ctx, opts) }
}
