/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DuckDB 几何族与抽样（纯/引擎只读）：几何「族」判定（point/line/polygon，Multi* 归并）与
 * 上层抽样（多族分层抽样，保证每族都上图、不静默丢族）。
 * 拆分自 src/duckdb-tools.ts。
 * DuckDB geometry family detection and sampling (read-only): classifies geometry "families" (`point`/`line`/`polygon`, merging `Multi*`)
 * and performs stratified sampling across families so no family is silently omitted from map display.
 * Split from `src/duckdb-tools.ts`.
 */
import type { DuckGeomSpec } from './types.js'
import type { DuckDbEngine } from './engine.js'
import { DUCK_RID, geomExprOfCol, quoteIdent } from './geometry.js'
import { buildSpatialSampleQuery } from './spatial-sampling.js'
import { getRenderConfig } from '../render-config.js'

/** 几何“族”（deck 一族一层 / arrow 只吃单族的划分单位；Multi* 归并到单件族）。 / Geometry "family" (partition unit where deck.gl renders one layer per family and Arrow requires a single family; `Multi*` merges into its base family). */
export type GeomFamily = 'point' | 'line' | 'polygon'

/** 族 → duckdb spatial 的 ST_GeometryType 返回串（大写）。 / Map geometry family -> uppercase `ST_GeometryType` names in DuckDB spatial. */
const FAMILY_GEOM_TYPES: Record<GeomFamily, string[]> = {
  point: ['POINT', 'MULTIPOINT'],
  line: ['LINESTRING', 'MULTILINESTRING'],
  polygon: ['POLYGON', 'MULTIPOLYGON'],
}

/** 行数组（ST_GeometryType 结果）→ 几何族集合（Multi* 归并到单件族）。 / Convert `ST_GeometryType` result rows into distinct geometry families (merging `Multi*` into base families). */
function rowsToFamilies(rows: Array<Record<string, unknown>>): GeomFamily[] {
  const fams = new Set<GeomFamily>()
  for (const r of rows) {
    const t = String(r.t ?? '').toUpperCase()
    for (const [fam, types] of Object.entries(FAMILY_GEOM_TYPES)) {
      if ((types as string[]).includes(t)) fams.add(fam as GeomFamily)
    }
  }
  return [...fams]
}

/** 表里 GEOMETRY 列的几何族集合（空表/出错返回 []；需 spatial 扩展）。 / Detect distinct geometry families in a `GEOMETRY` column (returns `[]` on empty table or error; requires `spatial` extension). */
export async function geomFamiliesOf(engine: DuckDbEngine, table: string, col: string): Promise<GeomFamily[]> {
  try {
    const rows = await engine.run(
      `SELECT DISTINCT ST_GeometryType(${quoteIdent(col)}) AS t FROM ${table} WHERE ${quoteIdent(col)} IS NOT NULL`,
    )
    return rowsToFamilies(rows)
  } catch {
    return []
  }
}

/** duckGeom 层几何族（兼容 WKT/WKB 列：先转几何再 ST_GeometryType；GEOMETRY 列直用）。
 *  空表/出错返回 []。需 spatial 扩展。
 *  Detect geometry families for a `duckGeom` column (supports WKT/WKB by parsing before `ST_GeometryType`, or uses `GEOMETRY` directly).
 *  Returns `[]` on empty table or error; requires `spatial` extension. */
export async function duckGeomFamiliesOf(
  engine: DuckDbEngine,
  table: string,
  spec: DuckGeomSpec,
): Promise<GeomFamily[]> {
  try {
    const inner = geomExprOfCol(spec.column, spec.format) // 只做格式解析，不做 CRS 变换（族与 CRS 无关） / Parse format only without CRS transform (family is CRS-invariant)
    const rows = await engine.run(
      `SELECT DISTINCT ST_GeometryType(${inner}) AS t FROM ${table} WHERE ${quoteIdent(spec.column)} IS NOT NULL`,
    )
    return rowsToFamilies(rows)
  } catch {
    return []
  }
}

/** WKB BLOB 几何列的几何族集合（先 ST_GeomFromWKB 再 ST_GeometryType；空表/出错返回 []；需 spatial）。 / Detect geometry families in a WKB BLOB column (`ST_GeomFromWKB` then `ST_GeometryType`; returns `[]` on empty/error; requires `spatial`). */
export async function geomFamiliesOfWkb(engine: DuckDbEngine, table: string, col: string): Promise<GeomFamily[]> {
  return duckGeomFamiliesOf(engine, table, { column: col, format: 'wkb', sourceCrs: null })
}

function familyWhere(geomSql: string, fam: GeomFamily): string {
  return `ST_GeometryType(${geomSql}) IN (${FAMILY_GEOM_TYPES[fam].map((t) => `'${t}'`).join(', ')})`
}

/**
 * 几何列抽样：
 * - 单族/未知：优先使用 DuckDB 2D 空间网格分层轮询抽样（`buildSpatialSampleQuery`），
 *   100% 覆盖全域所有有数据的空间网格，面/线要素在格内优先保留大尺寸显著要素；失败时安全回退 `USING SAMPLE`。
 * - 多族：各族分别执行空间网格分层抽样再 `UNION ALL`（保证每族都全域覆盖、不静默丢族）。
 */
export async function geometrySampleRows(
  engine: DuckDbEngine,
  table: string,
  selList: string,
  col: string,
  families: GeomFamily[],
  maxRows: number,
  colToGeom?: (col: string) => string,
): Promise<Array<Record<string, unknown>>> {
  const cap = Math.max(1, maxRows)
  const geomSql = colToGeom ? colToGeom(col) : quoteIdent(col)
  const sampleOne = async (targetCap: number, extraWhere?: string | null, sizePriority = true): Promise<Array<Record<string, unknown>>> => {
    if (getRenderConfig().samplingStrategy === 'uniform') {
      const whereClause = extraWhere ? ` WHERE ${extraWhere}` : ''
      return engine.run(`SELECT ${selList} FROM ${table}${whereClause} USING SAMPLE ${targetCap} ROWS`)
    }
    try {
      const sql = buildSpatialSampleQuery({
        fromSql: table,
        selectCols: selList,
        cap: targetCap,
        spatial: { kind: 'geom', geomExpr: geomSql, sizePriority },
        ridExpr: quoteIdent(DUCK_RID),
        whereSql: extraWhere,
      })
      return await engine.run(sql)
    } catch {
      const whereClause = extraWhere ? ` WHERE ${extraWhere}` : ''
      return engine.run(`SELECT ${selList} FROM ${table}${whereClause} USING SAMPLE ${targetCap} ROWS`)
    }
  }

  if (families.length <= 1) {
    const isPointOnly = families.length === 1 && families[0] === 'point'
    return sampleOne(cap, null, !isPointOnly)
  }
  const per = Math.max(1, Math.floor(cap / families.length))
  const results: Array<Record<string, unknown>> = []
  for (const f of families) {
    const part = await sampleOne(per, familyWhere(geomSql, f), f !== 'point')
    results.push(...part)
  }
  return results
}
