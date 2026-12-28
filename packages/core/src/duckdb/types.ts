/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DuckDB 领域类型：驱动/连接的行类型、引擎配置、列与几何句柄、Arrow 视口形态。
 * 拆分自 src/duckdb.ts（原文件已变为 barrel 兼容层，既有 import 路径不变）。
 * 纯类型模块：无运行时依赖，可被任意层引用。
 *
 * DuckDB domain types: driver/connection row types, engine configuration, column and geometry handles, and Arrow viewport shapes.
 * Split out of src/duckdb.ts (which is now a barrel compatibility layer, so existing import paths are unchanged).
 * Pure type module: no runtime dependencies, usable from any layer.
 */
export interface DuckDbRow {
  [column: string]: unknown
}
export interface DuckDbOptions {
  /** 小文件「常规加载」行数阈值：count ≤ 此值的 CSV 不保留内存表，全部物化上图。默认 50000。 / Row-count threshold for "regular loading" of small files: CSVs with count <= this value keep no in-memory table and are fully materialized for display. Default 50000. */
  papaparseThreshold?: number
  /** DuckDB 内存表总行数上限：超出自动 DROP 最久未用的表（LRU）。默认 2000 万。 / Upper bound on total rows across DuckDB in-memory tables: beyond it, the least-recently-used tables are dropped (LRU). Default 20 million. */
  maxTotalRows?: number
  /** DuckDB 进程级内存上限（SET memory_limit）。默认 '2GB'。 / Process-wide DuckDB memory limit (SET memory_limit). Default '2GB'. */
  memoryLimit?: string
  /** 内存水位 LRU 驱逐触发比例（0..1，默认 0.75；设为 0 关闭内存水位驱逐）。 / Memory high-watermark ratio (0..1, default 0.75; 0 disables memory-based LRU). */
  memoryHighWatermarkRatio?: number
  /** 内存水位 LRU 驱逐目标比例（0..1，默认 0.60）。 / Target memory ratio after memory-based LRU eviction (0..1, default 0.60). */
  memoryTargetRatio?: number
  /** 单条查询超时（毫秒）。默认 30s。 / Timeout for a single query (milliseconds). Default 30s. */
  timeoutMs?: number
  /** DuckDB 扩展目录（离线分发：指向预置 spatial.duckdb_extension 的目录）。 / DuckDB extension directory (offline distribution: directory holding a pre-placed spatial extension). */
  extensionDirectory?: string
  /** spatial 扩展文件的显式本地路径（优先 LOAD 'path'）。 / Explicit local path to the spatial extension file (tried first with LOAD 'path'). */
  spatialExtensionPath?: string
  /** DuckDB spill 临时目录（默认按进程 PID 隔离，避免多进程踩踏）。 / DuckDB spill temp directory (isolated per process PID by default to avoid multi-process contention). */
  tempDirectory?: string
}
/** CSV 行 → GeoJSON 的经纬度列探测结果。 / Lng/lat column detection result for CSV rows -> GeoJSON. */
export interface CoordColumns {
  lon: string | null
  lat: string | null
}
/** DESCRIBE 得到的列定义。 / Column definition returned by DESCRIBE. */
export interface DuckColumn {
  name: string
  type: string
}

export type DuckGeomFormat = 'geometry' | 'wkb' | 'wkt'

/** 检测出的几何列句柄。 / Detected geometry-column handle. */
export interface DuckGeomSpec {
  column: string
  format: DuckGeomFormat
  /** 显式 sourceCrs 或 ST_SRID 自动检出；null = 按 WGS84 处理。 / Detected from explicit sourceCrs or ST_SRID; null = treat as WGS84. */
  sourceCrs: string | null
}

/** createTableFromVector 的产出：本地矢量 ST_Read 建表后信息。 / Output of createTableFromVector: info after building a table from a local vector file via ST_Read. */
export interface VectorTableInfo {
  count: number
  columns: string[]
  /** 几何列名（GEOMETRY/WKB/WKT，detectGeomColumn 检出）；无几何列返回 null。 / Geometry column name (GEOMETRY/WKB/WKT, detected by detectGeomColumn); null when there is no geometry column. */
  geomCol: string | null
  /** 几何列格式（与 geomCol 配对；无几何列返回 null）。 / Geometry column format (paired with geomCol; null when there is no geometry column). */
  geomFormat: DuckGeomFormat | null
}

/** ST_Read_Meta 枚举出的单个图层信息。 / Single layer entry enumerated from ST_Read_Meta. */
export interface VectorMetaLayer {
  name: string
  featureCount?: number
  geometryType?: string
  fields?: string[]
  crs?: string
}

/** ST_Read_Meta 返回的数据源图层清单。 / Layer list returned by ST_Read_Meta. */
export interface VectorMetaInfo {
  driver: string
  layers: VectorMetaLayer[]
}
/** Arrow 视口裁剪的图层几何形态：duckCoords（经纬度点表）或 duckGeom（几何列表）。 / Layer geometry shape for Arrow viewport culling: duckCoords (lng/lat point table) or duckGeom (geometry list). */
export type ArrowViewportShape =
  | { coords: { lon: string; lat: string } }
  | { geom: { column: string; format: DuckGeomFormat; sourceCrs: string | null } }

/** Arrow 视口 bbox（经度/纬度区间；west≤east、south≤north）。 / Arrow viewport bbox (longitude/latitude ranges; west <= east, south <= north). */
export interface ArrowBbox {
  west: number
  south: number
  east: number
  north: number
}
/** 图层「内存表几何源」的两种形态：经纬度点列（duckCoords）或几何列（duckGeom）。 / The two forms of a layer's "in-memory table geometry source": lng/lat point columns (duckCoords) or a geometry column (duckGeom). */
export interface DuckGeomSource {
  coords?: { lon: string; lat: string }
  geom?: DuckGeomSpec
}

/** DuckDB 内存水位快照。 / Snapshot of DuckDB memory usage and limit. */
export interface DuckMemoryStats {
  usageBytes: number
  limitBytes: number
  ratio: number
  usageText?: string
  limitText?: string
}

/** 孤儿表回收器参数。 / Options for orphan table sweeping. */
export interface OrphanSweepOptions {
  /** 当前活跃会话图层与扩展仍在引用的表/视图名集合。 / Active table/view names referenced by live sessions or extensions. */
  activeTables: ReadonlySet<string>
  /** 宽限窗口（毫秒）：新建或刚活跃的表在窗口内不会被回收，默认 30000ms。 / Grace period (ms) protecting newly created/used tables, default 30000ms. */
  graceMs?: number
  /** 仅探测不实际 DROP。 / Inspect only without dropping. */
  dryRun?: boolean
}

/** 孤儿表回收结果统计。 / Summary returned by an orphan table sweep. */
export interface OrphanSweepResult {
  scanned: number
  swept: string[]
  skippedActive: number
  skippedPinned: number
  skippedGrace: number
  skippedUnmanaged: number
}
