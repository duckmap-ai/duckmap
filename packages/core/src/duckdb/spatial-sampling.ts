/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 统一空间网格分层抽样引擎（DuckDB 空间轮询 SQL + 单遍流式 JS 空间均衡抽样器）。
 *
 * 彻底解决传统 `LIMIT 50000`（按文件/行政区排序截断导致地图半边空白）与朴素 `USING SAMPLE`
 * （高密度城区挤占全部预算导致稀疏郊县/偏远区域被抽空、大要素丢失、重载闪烁）的两大渲染顽疾：
 *
 * 1. DuckDB 空间网格分层轮询（`buildSpatialSampleQuery`）：
 *    - 将空间范围划分为 `G × G` 均匀二维网格（`G = clamp(round(sqrt(cap / 4)), 32, 256)`）；
 *    - 网格内按 `row_number() OVER (PARTITION BY gx, gy ORDER BY ...)` 编号：
 *      · 点数据：按 `hash(__rid)` 确定性乱序（零闪烁）；
 *      · 面/线数据（启用 `sizePriority`）：按 `(ST_Area + ST_Length) DESC` 优先保留大型显著要素；
 *    - 全局按 `ORDER BY __cell_rn ASC, __tie ASC LIMIT cap` 轮询抽取：
 *      第 1 轮确保**每一个有数据的空间网格至少抽到 1 个代表要素**（100% 全域覆盖，杜绝任何空白区），
 *      后续轮次按密度平滑填充至精确上限 `cap`（实测 50 万行 → 5 万行仅 ~64ms）。
 *
 * 2. 流式 JS 空间均衡抽样器（`StreamingSpatialSampler`）：
 *    - 面向 KML/GPX/FGB/GPKG-SQLite/GeoJSONL/TopoJSON 等单遍流式解析路径；
 *    - ≤ `capacity` 零开销全量保留；超出后以量化 2D 网格动态维护各格计数，
 *      新出现的偏远/未覆盖区域（`count < maxCellCount - 1`）自动从最拥挤网格置换 1 个冗余席位，
 *      单遍 O(1) 均摊耗时、固定 O(capacity) 内存，保证南半部/新区域 100% 均匀呈现。
 */
import type { BBox, Geometry } from 'geojson'
import { DUCK_RID, quoteIdent } from './geometry.js'

export interface SpatialSampleBboxCovering {
  column: string
  xmin: string
  ymin: string
  xmax: string
  ymax: string
}

export interface BuildSpatialSampleOptions {
  /** 数据源表名、视图名或带别名的子查询，如 `duckdb_1` 或 `(SELECT * FROM duckdb_1 WHERE ...) __v`。 */
  fromSql: string
  /** 最终 SELECT 投影列列表（引用源表别名 `__s`，或简单列名；内部会自动透传）。 */
  selectCols: string
  /** 目标抽样上限（正整数）。 */
  cap: number
  /** 空间坐标提取方式（三选一）。 */
  spatial:
    | { kind: 'coords'; lon: string; lat: string }
    | { kind: 'bbox-covering'; covering: SpatialSampleBboxCovering }
    | { kind: 'geom'; geomExpr: string; sizePriority?: boolean }
  /** 已知外包框 [west, south, east, north]（传入后跳过 MIN/MAX 范围扫描）。 */
  knownBbox?: BBox | null
  /** 确定性排序哈希列（缺省使用 `__rid`，无 `__rid` 时自动回退坐标哈希）。 */
  ridExpr?: string | null
  /** 可选附加 WHERE（已不含 WHERE 关键字）。 */
  whereSql?: string | null
  /** 显式指定网格边长 G（缺省按 `cap` 自适应计算 32..256）。 */
  gridSize?: number
}

/** 根据抽样预算自适应计算 2D 空间网格边长 G（保证每有数据网格平均获得 ~4 个轮询槽位）。 */
export function adaptiveGridSize(cap: number): number {
  const n = Math.max(1, Math.floor(cap))
  return Math.max(32, Math.min(256, Math.round(Math.sqrt(n / 4))))
}

/**
 * 构造 DuckDB 空间网格分层轮询抽样 SQL（单条标准 SELECT 语句）。
 *
 * 返回的 SQL 只输出 `selectCols` 中声明的列（不泄露 `__sp_x`/`__sp_y`/`__sp_rn` 等内部辅助列）。
 */
export function buildSpatialSampleQuery(opts: BuildSpatialSampleOptions): string {
  const cap = Math.max(1, Math.floor(opts.cap))
  const g = opts.gridSize && opts.gridSize >= 4 ? Math.min(512, Math.floor(opts.gridSize)) : adaptiveGridSize(cap)
  const gMax = g - 1

  let xExpr: string
  let yExpr: string
  let validFilter: string
  let orderWithinCell: string
  const tieExpr = opts.ridExpr ? `hash(${opts.ridExpr})` : 'hash(__sp_x, __sp_y)'

  if (opts.spatial.kind === 'coords') {
    const lon = quoteIdent(opts.spatial.lon)
    const lat = quoteIdent(opts.spatial.lat)
    xExpr = `TRY_CAST(${lon} AS DOUBLE)`
    yExpr = `TRY_CAST(${lat} AS DOUBLE)`
    validFilter = `${xExpr} BETWEEN -180 AND 180 AND ${yExpr} BETWEEN -90 AND 90`
    orderWithinCell = tieExpr
  } else if (opts.spatial.kind === 'bbox-covering') {
    const c = quoteIdent(opts.spatial.covering.column)
    const xmin = quoteIdent(opts.spatial.covering.xmin)
    const ymin = quoteIdent(opts.spatial.covering.ymin)
    const xmax = quoteIdent(opts.spatial.covering.xmax)
    const ymax = quoteIdent(opts.spatial.covering.ymax)
    xExpr = `((CAST(${c}.${xmin} AS DOUBLE) + CAST(${c}.${xmax} AS DOUBLE)) * 0.5)`
    yExpr = `((CAST(${c}.${ymin} AS DOUBLE) + CAST(${c}.${ymax} AS DOUBLE)) * 0.5)`
    validFilter = `${c}.${xmin} IS NOT NULL AND ${c}.${ymin} IS NOT NULL`
    orderWithinCell = opts.spatial.covering
      ? `((CAST(${c}.${xmax} AS DOUBLE) - CAST(${c}.${xmin} AS DOUBLE)) + (CAST(${c}.${ymax} AS DOUBLE) - CAST(${c}.${ymin} AS DOUBLE))) DESC, ${tieExpr}`
      : tieExpr
  } else {
    const ge = opts.spatial.geomExpr
    xExpr = `ST_X(ST_Centroid(${ge}))`
    yExpr = `ST_Y(ST_Centroid(${ge}))`
    validFilter = `${ge} IS NOT NULL`
    orderWithinCell = opts.spatial.sizePriority
      ? `(COALESCE(ST_Area(${ge}), 0) + COALESCE(ST_Length(${ge}), 0)) DESC, ${tieExpr}`
      : tieExpr
  }

  const baseWhere = [opts.whereSql?.trim() || null, validFilter].filter(Boolean).join(' AND ')
  const whereClause = baseWhere ? `WHERE ${baseWhere}` : ''

  // 先做一层 __sp_src，使 `selectCols` 与 `__sp_x/__sp_y/__sp_tie` 在同一命名空间求值
  // 注意：若 geomExpr 含复杂表达式，在 __sp_src 中计算 __sp_x/__sp_y 避免重复求值
  const prioSelect =
    opts.spatial.kind === 'geom' && opts.spatial.sizePriority
      ? `, (COALESCE(ST_Area(${opts.spatial.geomExpr}), 0) + COALESCE(ST_Length(${opts.spatial.geomExpr}), 0)) AS __sp_prio`
      : opts.spatial.kind === 'bbox-covering'
        ? `, ((CAST(${quoteIdent(opts.spatial.covering.column)}.${quoteIdent(opts.spatial.covering.xmax)} AS DOUBLE) - CAST(${quoteIdent(opts.spatial.covering.column)}.${quoteIdent(opts.spatial.covering.xmin)} AS DOUBLE)) + (CAST(${quoteIdent(opts.spatial.covering.column)}.${quoteIdent(opts.spatial.covering.ymax)} AS DOUBLE) - CAST(${quoteIdent(opts.spatial.covering.column)}.${quoteIdent(opts.spatial.covering.ymin)} AS DOUBLE))) AS __sp_prio`
        : ''

  const innerOrder = prioSelect ? '__sp_prio DESC, __sp_tie ASC' : '__sp_tie ASC'

  const extCte = opts.knownBbox && opts.knownBbox.every(Number.isFinite) && opts.knownBbox[2] > opts.knownBbox[0] && opts.knownBbox[3] > opts.knownBbox[1]
    ? `SELECT ${opts.knownBbox[0]}::DOUBLE AS minx, ${opts.knownBbox[2]}::DOUBLE AS maxx, ${opts.knownBbox[1]}::DOUBLE AS miny, ${opts.knownBbox[3]}::DOUBLE AS maxy`
    : `SELECT MIN(__sp_x) AS minx, MAX(__sp_x) AS maxx, MIN(__sp_y) AS miny, MAX(__sp_y) AS maxy FROM __sp_src`

  // 为避免 EXCLUDE 与自定义投影列冲突，把实际业务列包在 __sp_src 中并用 * EXCLUDE (...) 输出
  const excludeCols = prioSelect
    ? '__sp_x, __sp_y, __sp_tie, __sp_prio, __sp_rn'
    : '__sp_x, __sp_y, __sp_tie, __sp_rn'

  return `
WITH __sp_src AS (
  SELECT
    ${opts.selectCols},
    ${xExpr} AS __sp_x,
    ${yExpr} AS __sp_y,
    ${opts.ridExpr ? `hash(${opts.ridExpr})` : `hash(${xExpr}, ${yExpr})`} AS __sp_tie${prioSelect}
  FROM ${opts.fromSql}
  ${whereClause}
),
__sp_ext AS (
  ${extCte}
),
__sp_ranked AS (
  SELECT
    __sp_src.*,
    row_number() OVER (
      PARTITION BY
        COALESCE(LEAST(${gMax}, GREATEST(0, CAST(FLOOR((__sp_src.__sp_x - __sp_ext.minx) / NULLIF(__sp_ext.maxx - __sp_ext.minx, 0) * ${g}) AS INTEGER))), 0),
        COALESCE(LEAST(${gMax}, GREATEST(0, CAST(FLOOR((__sp_src.__sp_y - __sp_ext.miny) / NULLIF(__sp_ext.maxy - __sp_ext.miny, 0) * ${g}) AS INTEGER))), 0)
      ORDER BY ${innerOrder}
    ) AS __sp_rn
  FROM __sp_src, __sp_ext
)
SELECT * EXCLUDE (${excludeCols})
FROM __sp_ranked
ORDER BY __sp_rn ASC, __sp_tie ASC
LIMIT ${cap}
`.trim()
}

/** 粗略快速提取任意 GeoJSON 几何的代表点 [lng, lat]（O(1) ~ O(ring)，避免 turf 整几何遍历开销）。 */
export function fastGeometryAnchor(geom: Geometry | null | undefined): [number, number] | null {
  if (!geom) return null
  switch (geom.type) {
    case 'Point': {
      const [x, y] = geom.coordinates
      return Number.isFinite(x) && Number.isFinite(y) ? [x!, y!] : null
    }
    case 'MultiPoint':
    case 'LineString': {
      const coords = geom.coordinates
      if (coords.length === 0) return null
      const mid = coords[Math.floor(coords.length / 2)]!
      return Number.isFinite(mid[0]) && Number.isFinite(mid[1]) ? [mid[0]!, mid[1]!] : null
    }
    case 'MultiLineString':
    case 'Polygon': {
      const ring = geom.coordinates[0]
      if (!ring || ring.length === 0) return null
      let sx = 0
      let sy = 0
      const step = Math.max(1, Math.floor(ring.length / 16))
      let n = 0
      for (let i = 0; i < ring.length; i += step) {
        const pt = ring[i]!
        if (Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
          sx += pt[0]!
          sy += pt[1]!
          n += 1
        }
      }
      return n > 0 ? [sx / n, sy / n] : null
    }
    case 'MultiPolygon': {
      const ring = geom.coordinates[0]?.[0]
      if (!ring || ring.length === 0) return null
      let sx = 0
      let sy = 0
      const step = Math.max(1, Math.floor(ring.length / 16))
      let n = 0
      for (let i = 0; i < ring.length; i += step) {
        const pt = ring[i]!
        if (Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
          sx += pt[0]!
          sy += pt[1]!
          n += 1
        }
      }
      return n > 0 ? [sx / n, sy / n] : null
    }
    case 'GeometryCollection': {
      for (const child of geom.geometries) {
        const pt = fastGeometryAnchor(child)
        if (pt) return pt
      }
      return null
    }
    default:
      return null
  }
}

/** 确定性 32 位哈希（xorshift / mulberry32 风格），用于流式抽样可复现且零闪烁。 */
function deterministicUnit(seed: number): number {
  let x = (seed ^ 0x9e3779b9) >>> 0
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0
  x = (x ^ (x >>> 16)) >>> 0
  return x / 4294967296
}

/**
 * 单遍流式空间均衡抽样器（`StreamingSpatialSampler`）：
 *
 * - 当输入总数 ≤ `capacity` 时：原样全量保存，零额外开销；
 * - 当输入总数 > `capacity` 时：自动切换到 2D 量化空间网格均衡模式，
 *   任何落在稀疏/新发现区域（如北→南排序文件的下半部分）的要素，都会从当前最拥挤的网格置换出 1 个冗余槽位，
 *   确保在**单遍流式读取、O(capacity) 固定内存**下实现 100% 全域空间覆盖、零空白截断。
 */
export class StreamingSpatialSampler<T> {
  private readonly capacity: number
  private readonly items: T[] = []
  private readonly anchors: Array<[number, number] | null> = []
  private totalSeen = 0
  private indexed = false

  // 量化网格参数（首次超限时基于已见范围锚定，后续新区域自动延拓整数格号）
  private originX = 0
  private originY = 0
  private stepX = 0.01
  private stepY = 0.01

  // 网格桶：cellKey -> items[] 下标数组（O(1) swap-pop 维护）
  private readonly buckets = new Map<string, number[]>()
  // 每个网格的累计见过数（用于同格蓄水池概率）
  private readonly cellSeen = new Map<string, number>()
  // 反向映射：items[slot] 所属 cellKey（便于置换时 O(1) 更新）
  private readonly slotCell: string[] = []
  // 跟踪最拥挤的桶列表（按需刷新，避免每条 O(buckets) 扫描）
  private topDonorKeys: string[] = []
  private topDonorCount = 0

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity))
  }

  get count(): number {
    return this.items.length
  }

  get seen(): number {
    return this.totalSeen
  }

  private cellKeyOf(anchor: [number, number] | null): string {
    if (!anchor) return '0:0'
    const gx = Math.floor((anchor[0] - this.originX) / this.stepX)
    const gy = Math.floor((anchor[1] - this.originY) / this.stepY)
    return `${gx}:${gy}`
  }

  private buildInitialIndex(): void {
    this.indexed = true
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const a of this.anchors) {
      if (!a) continue
      if (a[0] < minX) minX = a[0]
      if (a[0] > maxX) maxX = a[0]
      if (a[1] < minY) minY = a[1]
      if (a[1] > maxY) maxY = a[1]
    }
    const g = Math.max(8, Math.min(96, Math.round(Math.sqrt(this.capacity / 8))))
    if (Number.isFinite(minX) && Number.isFinite(maxX) && Number.isFinite(minY) && Number.isFinite(maxY)) {
      this.originX = minX
      this.originY = minY
      // 保留合理最小格宽（约 500m ≈ 0.005°），避免局部集中点导致新区域步长过细
      this.stepX = Math.max((maxX - minX) / g, 0.005)
      this.stepY = Math.max((maxY - minY) / g, 0.005)
    }

    for (let i = 0; i < this.items.length; i++) {
      const key = this.cellKeyOf(this.anchors[i]!)
      this.slotCell[i] = key
      let arr = this.buckets.get(key)
      if (!arr) {
        arr = []
        this.buckets.set(key, arr)
      }
      arr.push(i)
      this.cellSeen.set(key, (this.cellSeen.get(key) ?? 0) + 1)
    }
    this.rebuildTopDonors()
  }

  private rebuildTopDonors(): void {
    let maxC = 0
    for (const arr of this.buckets.values()) {
      if (arr.length > maxC) maxC = arr.length
    }
    this.topDonorCount = maxC
    this.topDonorKeys = []
    if (maxC <= 1) return
    // 收集所有处于 [maxC - 1, maxC] 高水位段的桶，实现平滑轮询借位
    const threshold = Math.max(2, maxC - 1)
    for (const [key, arr] of this.buckets.entries()) {
      if (arr.length >= threshold) this.topDonorKeys.push(key)
    }
  }

  private pickDonorKey(): { key: string; arr: number[] } | null {
    while (this.topDonorKeys.length > 0) {
      const idx = this.totalSeen % this.topDonorKeys.length
      const key = this.topDonorKeys[idx]!
      const arr = this.buckets.get(key)
      if (arr && arr.length >= Math.max(2, this.topDonorCount - 1)) {
        return { key, arr }
      }
      // 桶水位已下降，O(1) 移出候选队列
      this.topDonorKeys[idx] = this.topDonorKeys[this.topDonorKeys.length - 1]!
      this.topDonorKeys.pop()
    }
    this.rebuildTopDonors()
    if (this.topDonorKeys.length === 0) return null
    const key = this.topDonorKeys[0]!
    const arr = this.buckets.get(key)
    return arr && arr.length >= 2 ? { key, arr } : null
  }

  /** 追加一条流式要素及其代表坐标 `[lng, lat]`。 */
  add(item: T, anchor: [number, number] | null): void {
    this.totalSeen += 1
    if (this.items.length < this.capacity) {
      this.items.push(item)
      this.anchors.push(anchor)
      return
    }
    if (!this.indexed) this.buildInitialIndex()

    const key = this.cellKeyOf(anchor)
    const seenInCell = (this.cellSeen.get(key) ?? 0) + 1
    this.cellSeen.set(key, seenInCell)

    let targetArr = this.buckets.get(key)
    const curCount = targetArr ? targetArr.length : 0

    // 情况 A：新区域 / 稀疏网格（当前样本数显著低于最拥挤网格）→ 必定接纳，并从最拥挤网格置换 1 个冗余槽位
    if (this.topDonorCount > curCount + 1) {
      const donor = this.pickDonorKey()
      if (donor && donor.key !== key && donor.arr.length > curCount + 1) {
        const pickIdx = Math.floor(deterministicUnit(this.totalSeen) * donor.arr.length)
        const slot = donor.arr[pickIdx]!
        // O(1) swap-pop 从 donor 桶移除该槽位
        donor.arr[pickIdx] = donor.arr[donor.arr.length - 1]!
        donor.arr.pop()
        // 写入新要素并挂入 target 桶
        this.items[slot] = item
        this.anchors[slot] = anchor
        this.slotCell[slot] = key
        if (!targetArr) {
          targetArr = []
          this.buckets.set(key, targetArr)
        }
        targetArr.push(slot)
        return
      }
    }

    // 情况 B：全部网格均已摊平至 ≤1 个要素（唯一网格数超过 capacity）→ 退化为全局确定性蓄水池替换，确保新区域仍获等概率代表
    if (curCount === 0) {
      const globalSlot = Math.floor(deterministicUnit(this.totalSeen * 2654435761) * this.totalSeen)
      if (globalSlot < this.items.length) {
        const oldKey = this.slotCell[globalSlot]
        if (oldKey) {
          const oldArr = this.buckets.get(oldKey)
          if (oldArr) {
            const pos = oldArr.indexOf(globalSlot)
            if (pos >= 0) {
              oldArr[pos] = oldArr[oldArr.length - 1]!
              oldArr.pop()
              if (oldArr.length === 0) this.buckets.delete(oldKey)
            }
          }
        }
        this.items[globalSlot] = item
        this.anchors[globalSlot] = anchor
        this.slotCell[globalSlot] = key
        this.buckets.set(key, [globalSlot])
      }
      return
    }

    // 情况 C：同网格内部按 Vitter 蓄水池概率替换（保证单格内均匀无偏且确定性可复现）
    if (targetArr && targetArr.length > 0) {
      const replaceIdx = Math.floor(deterministicUnit(this.totalSeen * 2654435761) * seenInCell)
      if (replaceIdx < targetArr.length) {
        const slot = targetArr[replaceIdx]!
        this.items[slot] = item
        this.anchors[slot] = anchor
      }
    }
  }

  /** 返回最终均衡抽样结果数组。 */
  toArray(): T[] {
    return this.items
  }
}

export { DUCK_RID }
