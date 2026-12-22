/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * GeoJSON → DuckDB Spatial `ST_Read` 写入前清洗与写入后 `OGC_FID` 清理工具。
 *
 * 背景：DuckDB Spatial 的 `ST_Read(geojson)`（基于 GDAL GeoJSON 驱动）会无条件自动注入
 * 合成列 `OGC_FID` 和几何列 `geom`（并将 `wkb_geometry` 也绑定到 `geom`），且 DuckDB 列名
 * 大小写不敏感。只要输入 GeoJSON 的 `properties` 中包含：
 *   1. `OGC_FID` / `ogc_fid`（任意大小写，常见于 QGIS/GDAL/SQL Console 二次导出的图层）
 *   2. `geom` / `wkb_geometry`（任意大小写）
 *   3. 仅大小写不同的重复属性键（如 `Name` 与 `name`，跨要素亦然）
 *   4. 调用方额外保留列（如 `engine.createTableFromGeoJson` 注入的 `__rid`）
 * `ST_Read` 便会在绑定阶段直接抛出 `Binder Error: table "st_read" has duplicate column name ...`。
 *
 * 本模块提供：
 * - `sanitizeGeoJsonForStRead`：零拷贝快路径（无冲突直接返回原对象）；有冲突时将原始
 *   `OGC_FID` 暂存为占位列，其余冲突列无损重命名，保证 `ST_Read` 永不因列名冲突崩溃；
 * - `cleanupStReadOgcFid`：建表后统一剔除 GDAL 合成的 `OGC_FID`（防止向导出文件与下游
 *   图层泄漏），若原数据确实携带了用户侧 `OGC_FID`/`ogc_fid` 属性则原名无损还原。
 */
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import { quoteIdent } from './geometry.js'

/** 暂存用户原始 OGC_FID 属性的内部占位列名（建表剔除 GDAL 合成 OGC_FID 后还原）。 */
export const ST_READ_OGC_FID_PLACEHOLDER = '__dm_stread_ogc_fid__'

const ST_READ_GEOM_RESERVED = new Set(['geom', 'wkb_geometry'])

export interface SanitizeGeoJsonOptions {
  /** 调用方 SELECT 中额外引入的保留列名（如 `__rid`），避免与属性列重名。 */
  extraReserved?: readonly string[]
}

export type NullableGeomFeatureCollection = FeatureCollection<Geometry | null>

export interface SanitizeGeoJsonResult<T extends NullableGeomFeatureCollection = NullableGeomFeatureCollection> {
  /** 可安全写入临时 .geojson 并交由 `ST_Read` 读取的 FeatureCollection（无冲突时为原引用）。 */
  fc: T
  /** 若输入属性中存在 `OGC_FID`/`ogc_fid`，记录其首个原始拼写以便建表后还原。 */
  ogcFidOriginalName: string | null
  /** 实际发生改名的属性映射（原名 -> 新名，不含暂存后还原的 OGC_FID）。 */
  renamedColumns: Record<string, string>
}

function allocateUniqueName(
  base: string,
  suffixStyle: 'prop' | 'num',
  takenLower: Set<string>,
): string {
  if (suffixStyle === 'prop') {
    const first = `${base}_prop`
    if (!takenLower.has(first.toLowerCase())) {
      takenLower.add(first.toLowerCase())
      return first
    }
    let idx = 2
    while (takenLower.has(`${base}_prop_${idx}`.toLowerCase())) idx++
    const candidate = `${base}_prop_${idx}`
    takenLower.add(candidate.toLowerCase())
    return candidate
  }
  let idx = 2
  while (takenLower.has(`${base}_${idx}`.toLowerCase())) idx++
  const candidate = `${base}_${idx}`
  takenLower.add(candidate.toLowerCase())
  return candidate
}

/**
 * 清洗即将交给 DuckDB `ST_Read` 的 GeoJSON FeatureCollection，消除所有已知列名绑定冲突。
 */
export function sanitizeGeoJsonForStRead<T extends NullableGeomFeatureCollection>(
  fc: T,
  opts: SanitizeGeoJsonOptions = {},
): SanitizeGeoJsonResult<T> {
  const features = Array.isArray(fc?.features) ? fc.features : []
  if (features.length === 0) {
    return { fc, ogcFidOriginalName: null, renamedColumns: {} }
  }

  const extraReservedLower = new Set<string>(
    (opts.extraReserved ?? []).map((k) => k.toLowerCase()),
  )
  const placeholderLower = ST_READ_OGC_FID_PLACEHOLDER.toLowerCase()

  // Pass 1：收集全部真实出现（值 !== undefined）的属性键，保持首次出现顺序
  const exactKeys: string[] = []
  const seenExact = new Set<string>()
  const allExistingLower = new Set<string>()

  for (const f of features) {
    const props = f?.properties
    if (!props || typeof props !== 'object') continue
    for (const k of Object.keys(props)) {
      if ((props as Record<string, unknown>)[k] === undefined) continue
      if (!seenExact.has(k)) {
        seenExact.add(k)
        exactKeys.push(k)
        allExistingLower.add(k.toLowerCase())
      }
    }
  }

  // 检测并构建改名映射
  const takenLower = new Set<string>([
    'ogc_fid',
    ...ST_READ_GEOM_RESERVED,
    ...extraReservedLower,
    placeholderLower,
    ...allExistingLower,
  ])
  const claimedLower = new Set<string>()
  const keyMap = new Map<string, string>()
  const renamedColumns: Record<string, string> = {}
  let ogcFidOriginalName: string | null = null
  let hasAnyRename = false

  for (const key of exactKeys) {
    const lower = key.toLowerCase()

    // 1. OGC_FID（大小写不敏感）：首个暂存为占位列以供无损还原，其余（极端重名）追加数字后缀
    if (lower === 'ogc_fid') {
      hasAnyRename = true
      if (ogcFidOriginalName === null) {
        ogcFidOriginalName = key
        keyMap.set(key, ST_READ_OGC_FID_PLACEHOLDER)
      } else {
        const next = allocateUniqueName(key, 'num', takenLower)
        keyMap.set(key, next)
        renamedColumns[key] = next
      }
      continue
    }

    // 2. 与 ST_Read 几何保留列 / 调用方额外保留列 / 内部占位列冲突
    if (
      ST_READ_GEOM_RESERVED.has(lower) ||
      extraReservedLower.has(lower) ||
      lower === placeholderLower
    ) {
      hasAnyRename = true
      const next = allocateUniqueName(key, 'prop', takenLower)
      keyMap.set(key, next)
      renamedColumns[key] = next
      continue
    }

    // 3. 与此前某个仅大小写不同的属性键冲突（如 Name 与 name）
    if (claimedLower.has(lower)) {
      hasAnyRename = true
      const next = allocateUniqueName(key, 'num', takenLower)
      keyMap.set(key, next)
      renamedColumns[key] = next
      continue
    }

    claimedLower.add(lower)
    keyMap.set(key, key)
  }

  // 快路径：无任何冲突，零拷贝返回原对象
  if (!hasAnyRename) {
    return { fc, ogcFidOriginalName: null, renamedColumns: {} }
  }

  // Pass 2：按映射重写受影响要素的 properties
  const sanitizedFeatures: Feature<Geometry | null>[] = features.map((f) => {
    const props = f?.properties
    if (!props || typeof props !== 'object') return f
    let dirty = false
    for (const k of Object.keys(props)) {
      const mapped = keyMap.get(k)
      if (mapped !== undefined && mapped !== k) {
        dirty = true
        break
      }
    }
    if (!dirty) return f

    const nextProps: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined) continue
      const mapped = keyMap.get(k) ?? k
      nextProps[mapped] = v
    }
    return { ...f, properties: nextProps }
  })

  return {
    fc: { ...fc, features: sanitizedFeatures } as T,
    ogcFidOriginalName,
    renamedColumns,
  }
}

/**
 * 在 `CREATE [TEMP] TABLE <tbl> AS SELECT ... FROM ST_Read(...)` 之后调用：
 * 1. 始终剔除 GDAL 合成的 `OGC_FID` 列（杜绝下游导出污染）；
 * 2. 若输入 GeoJSON 本身携带用户侧 `OGC_FID`/`ogc_fid` 属性，则把占位列无损还原回原名。
 */
export async function cleanupStReadOgcFid(
  execSql: (sql: string) => Promise<void>,
  quotedTableName: string,
  ogcFidOriginalName: string | null,
  existingColumnNames?: readonly string[],
): Promise<void> {
  await execSql(`ALTER TABLE ${quotedTableName} DROP COLUMN IF EXISTS "OGC_FID"`)
  if (!ogcFidOriginalName) return
  const hasPlaceholder =
    existingColumnNames === undefined
      ? true
      : existingColumnNames.some(
          (c) => c.toLowerCase() === ST_READ_OGC_FID_PLACEHOLDER.toLowerCase(),
        )
  if (!hasPlaceholder) return
  await execSql(
    `ALTER TABLE ${quotedTableName} RENAME COLUMN ${quoteIdent(ST_READ_OGC_FID_PLACEHOLDER)} TO ${quoteIdent(ogcFidOriginalName)}`,
  )
}
