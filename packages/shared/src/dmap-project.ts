/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * `.dmap` / `.dmapkg` 空间地图文件协议（MapLibre Style Specification v8 + `metadata.duckmap` 扩展层）。
 * Pure zero-Node/zero-DOM types and constants for `.dmap` (MapLibre Style JSON v8) and `.dmapkg` (ZIP package).
 *
 * 设计原则：
 * 1. 顶层严格符合 MapLibre Style Spec v8（version: 8, sources, layers, center, zoom, metadata），
 *    第三方 MapLibre 应用可直接加载渲染；
 * 2. 所有几何与视野坐标统一存 WGS-84，底图 CRS 写在 `metadata.duckmap.basemap.crs`；
 * 3. `.dmap` 仅内联 ≤2000 要素且 ≤4 MiB 的图层（总内联 ≤16 MiB，文件硬上限 32 MiB）；
 *    超过阈值或未物化的图层不内联数据，只保存数据库关联 / 本地路径引用 / 瓦片路径；
 * 4. `.dmapkg` 为 ZIP 容器（不限制整包大小），按用户选择打包数据库大图层、外部数据文件与瓦片包，
 *    默认单层 >128 MiB 推荐不打包但允许用户主动勾选打包；
 * 5. `metadata.duckmap` 同时保留 DuckMap 专题符号、分组、业务状态绑定（state / bindings / ui）。
 */
import type { BBox, FeatureCollection } from 'geojson'
import type { BaseMapCrs } from './basemaps.js'
import type { ChartSymbolSpec, LayerVisualStyle } from './map-style-presets.js'
import type { OverlayService } from './webgis-services.js'
import type { DisplayMode } from './wire-types.js'
import { pickLocalized, type DuckMapLocale } from './locale.js'

/** 当前写入的 `.dmap` 扩展协议版本号。 */
export const DMAP_SCHEMA_VERSION = 2 as const
/** 当前支持读取的最高 `.dmap` 扩展协议版本号。 */
export const DMAP_READ_SCHEMA_VERSION = 2 as const
/** 单图层内联要素数上限（`.dmap`，与 RustGIS `.rgis` 的 2,000 阈值一致）。 */
export const DMAP_INLINE_MAX_FEATURES = 2_000
/** 单图层内联 GeoJSON 字节上限（4 MiB）。 */
export const DMAP_INLINE_MAX_BYTES = 4 * 1024 * 1024
/** 整个 `.dmap` 内联数据总字节上限（16 MiB）。 */
export const DMAP_INLINE_TOTAL_MAX_BYTES = 16 * 1024 * 1024
/** `.dmap` 单文件硬上限（32 MiB）。 */
export const DMAP_FILE_MAX_BYTES = 32 * 1024 * 1024
/** `.dmapkg` 单层数据文件默认推荐打包上限（128 MiB）；超过不禁止打包，仅默认推荐不打包。 */
export const DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES = 128 * 1024 * 1024

/** 识别 `.dmap` 后缀。 */
export const DMAP_EXT_RE = /\.dmap$/i
/** 识别 `.dmapkg` 后缀。 */
export const DMAPKG_EXT_RE = /\.dmapkg$/i

export function isDmapFileName(nameOrPath: string): boolean {
  const clean = nameOrPath.split(/[?#]/)[0]?.trim() ?? ''
  return DMAP_EXT_RE.test(clean)
}

export function isDmapKgFileName(nameOrPath: string): boolean {
  const clean = nameOrPath.split(/[?#]/)[0]?.trim() ?? ''
  return DMAPKG_EXT_RE.test(clean)
}

/** 是否为已废弃、不再支持的旧格式后缀。 */
export function isLegacyDuckmapFileName(nameOrPath: string): boolean {
  const clean = nameOrPath.split(/[?#]/)[0]?.trim() ?? ''
  return /\.duckmap(?:\.zip)?$/i.test(clean)
}

/** 识别非打包 RustGIS 工程文件后缀（.rgis / .rgisx；支持只读导入兼容，后续保存升级为 .dmap）。 */
export function isPlainRgisFileName(nameOrPath: string): boolean {
  const clean = nameOrPath.split(/[?#]/)[0]?.trim() ?? ''
  return /\.rgisx?$/i.test(clean)
}

/**
 * @deprecated `.rgis` / `.rgisx` 已放开只读导入迁移兼容（不会改写原文件），始终返回 false；
 * 如需识别非打包 RustGIS 工程文件请使用 `isPlainRgisFileName`。
 */
export function isUnsupportedRgisFileName(_nameOrPath: string): boolean {
  return false
}

/** 打开 .rgis / .rgisx 只读迁移提示文案（中文）。 */
export const RGIS_READONLY_MIGRATION_NOTICE_ZH =
  '已兼容导入旧版 .rgis 工程（只读，不改写原文件），后续保存将使用新版 .dmap 格式。'

/** 打开 .rgis / .rgisx 只读迁移提示文案（本地化）。 */
export function rgisReadOnlyMigrationNotice(locale: DuckMapLocale = 'zh'): string {
  return pickLocalized(
    locale,
    RGIS_READONLY_MIGRATION_NOTICE_ZH,
    'Imported legacy .rgis project in read-only compatibility mode (original file is not modified). Future saves will use the .dmap format.',
  )
}

/** @deprecated 历史拒绝文案常量保留用于兼容导出。 */
export const RGIS_OPEN_UNSUPPORTED_MESSAGE =
  '打开暂不支持 .rgis / .rgisx 文件，请使用 .dmap / .dmapkg 或 .rgispkg 地图文件。'

/** 本地化旧版 .duckmap 拒绝文案。 / Localized rejection text for legacy .duckmap files. */
export function legacyDmapUnsupportedMessage(locale: DuckMapLocale = 'zh'): string {
  return pickLocalized(
    locale,
    '旧版 .duckmap / .duckmap.zip 格式已不再支持，请使用新版 .dmap（轻量）或 .dmapkg（便携地图包）',
    'Legacy .duckmap / .duckmap.zip files are no longer supported. Use the new .dmap (lightweight) or .dmapkg (portable package) format.',
  )
}

/** @deprecated 历史拒绝文案函数保留用于兼容导出。 */
export function rgisOpenUnsupportedMessage(locale: DuckMapLocale = 'zh'): string {
  return pickLocalized(
    locale,
    RGIS_OPEN_UNSUPPORTED_MESSAGE,
    'Opening .rgis / .rgisx files is not supported. Use .dmap / .dmapkg or .rgispkg map files instead.',
  )
}

/** 空间项目保存/另存为格式枚举（内部/历史兼容 4 种）。 */
export type ProjectExportFormat = 'dmap' | 'dmapkg' | 'rgis' | 'rgispkg'

/** v0.4 导出/打包弹窗支持的两种便携包格式。 */
export type ProjectPackageFormat = 'dmapkg' | 'rgispkg'

/**
 * 工作空间自动保存状态（驱动前端标题栏状态胶囊）。
 * - `saved`：当前地图已确实绑定并落盘在工作区 `<workdir>/maps/` 下；
 * - `saving`：正在写入工作区；
 * - `error`：写入失败；
 * - `unsaved`：有图层但尚未写入工作区（工作区可用，等待保存/防抖）；
 * - `external`：当前地图来自工作区外部文件，尚未复制到工作区（原文件永不改写）；
 * - `no-workspace`：当前会话没有可用的工作区目录，地图仅保存在内存中。
 */
export type WorkspaceAutoSaveStatus =
  | 'idle'
  | 'saving'
  | 'saved'
  | 'error'
  | 'unsaved'
  | 'external'
  | 'no-workspace'

/** 工作空间自动保存状态快照（状态胶囊 / 工作区地图切换器的唯一事实来源）。 */
export interface WorkspaceAutoSaveState {
  status: WorkspaceAutoSaveStatus
  updatedAt?: number
  /** 已确实写入工作区的相对路径（如 `maps/city.dmap`），仅 `saved` 时提供。 */
  relativePath?: string
  error?: string
  /** 外部来源文件绝对路径（只作为来源说明展示，绝不作为自动保存覆写目标）。 */
  externalPath?: string
  /** 为 true 表示目标 `.dmap` 已被外部进程修改，自动保存已暂停以防静默覆写。 */
  conflict?: boolean
}

/** 工作空间 `<workdir>/maps/` 下的 `.dmap` 地图条目摘要。 */
export interface WorkspaceMapSummary {
  name: string
  fileName: string
  path: string
  relativePath: string
  bytes: number
  updatedAt: number
  active?: boolean
}

/** 扫描 ZIP Central Directory 的明文条目名（不读取/解压正文）；不是有效 ZIP 时返回 null。 */
function listZipEntryNames(u8: Uint8Array): string[] | null {
  if (!u8 || u8.byteLength < 22) return null
  if (u8[0] !== 0x50 || u8[1] !== 0x4b || u8[2] !== 0x03 || u8[3] !== 0x04) return null
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
  const minPos = Math.max(0, u8.byteLength - 65557)
  let eocd = -1
  for (let i = u8.byteLength - 22; i >= minPos; i--) {
    if (u8[i] === 0x50 && u8[i + 1] === 0x4b && u8[i + 2] === 0x05 && u8[i + 3] === 0x06) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return null
  const cdSize = dv.getUint32(eocd + 12, true)
  const cdOffset = dv.getUint32(eocd + 16, true)
  if (cdOffset + cdSize > u8.byteLength) return null
  const TextDecoderCtor = (globalThis as { TextDecoder?: new (label?: string) => { decode(input: Uint8Array): string } }).TextDecoder
  const decoder = typeof TextDecoderCtor === 'function' ? new TextDecoderCtor('utf-8') : null
  const names: string[] = []
  let pos = cdOffset
  const end = cdOffset + cdSize
  while (pos + 46 <= end) {
    if (u8[pos] !== 0x50 || u8[pos + 1] !== 0x4b || u8[pos + 2] !== 0x01 || u8[pos + 3] !== 0x02) break
    const nameLen = dv.getUint16(pos + 28, true)
    const extraLen = dv.getUint16(pos + 30, true)
    const commentLen = dv.getUint16(pos + 32, true)
    const nameStart = pos + 46
    const nameEnd = nameStart + nameLen
    if (nameEnd > end) break
    let name = ''
    if (decoder) {
      name = decoder.decode(u8.subarray(nameStart, nameEnd))
    } else {
      for (let k = nameStart; k < nameEnd; k++) name += String.fromCharCode(u8[k]!)
    }
    names.push(name)
    pos = nameEnd + extraLen + commentLen
  }
  return names
}

/**
 * 零依赖探测 ZIP 字节流是否包含 `.dmap` 工程文件（区分 `.dmapkg` / 含 `.dmap` 的工程 ZIP 与普通数据 ZIP）。
 * 仅扫描 ZIP Central Directory 的明文文件名表，不解压正文；忽略 `__MACOSX/` 与 `.dmap.logs/` sidecar 目录。
 */
export function isDmapZipBytes(u8: Uint8Array): boolean {
  const names = listZipEntryNames(u8)
  if (!names) return false
  return names.some((name) => !name.startsWith('__MACOSX/') && !/\.dmap\.logs\//i.test(name) && /\.dmap$/i.test(name))
}

/** 零依赖探测 ZIP 字节流是否为旧版 `.duckmap` 工程压缩包（已彻底不支持）。 */
export function isLegacyDuckmapZipBytes(u8: Uint8Array): boolean {
  const names = listZipEntryNames(u8)
  if (!names) return false
  return names.some((name) => !name.startsWith('__MACOSX/') && /\.duckmap$/i.test(name))
}

/* ---------------- MapLibre Style Spec v8 兼容类型 ---------------- */

export type MapLibreSourceSpec =
  | {
      type: 'geojson'
      data: FeatureCollection | string
    }
  | {
      type: 'raster'
      tiles: string[]
      tileSize?: number
      bounds?: [number, number, number, number]
      minzoom?: number
      maxzoom?: number
      attribution?: string
    }
  | {
      type: 'vector'
      tiles?: string[]
      url?: string
      bounds?: [number, number, number, number]
      minzoom?: number
      maxzoom?: number
      attribution?: string
    }
  | Record<string, unknown>

export interface MapLibreLayerSpec {
  id: string
  type: 'background' | 'fill' | 'line' | 'circle' | 'symbol' | 'raster' | 'heatmap' | 'fill-extrusion' | 'hillshade'
  source?: string
  'source-layer'?: string
  minzoom?: number
  maxzoom?: number
  filter?: unknown[]
  layout?: Record<string, unknown>
  paint?: Record<string, unknown>
  metadata?: Record<string, unknown>
}

/* ---------------- `metadata.duckmap` 扩展协议 ---------------- */

export interface DuckMapBasemapMeta {
  id: string
  name?: string
  kind?: 'raster' | 'style'
  url?: string
  labelUrl?: string
  crs?: BaseMapCrs
  tileSize?: number
}

export interface DuckMapLayerGroupMeta {
  id: string
  name: string
  collapsed?: boolean
}

export interface DuckMapSessionOriginMeta {
  id: string
  name?: string
}

/** 数据源契约：决定图层数据来自内联、本地路径、便携包 `data/`、数据库链接或在线/离线服务。 */
export type DuckMapDatasetRef =
  | {
      kind: 'inline'
      featureCount: number
      /** 可选保留原始本地路径（小文件内联的同时记住来源路径）。 */
      sourcePath?: string
      sourceGroup?: { id: string; fileName: string; format: string }
    }
  | {
      kind: 'file'
      /** 相对项目文件的 POSIX 路径（如 `./data/parcels.parquet` 或 `../raw.geojson`）或宿主机绝对路径。 */
      path: string
      /** 是否打包在 `.dmapkg` 内部（`data/...`）。 */
      packaged?: boolean
      /** 未勾选打包时的外部依赖标记（仅记录，不阻止打开）。 */
      external?: boolean
      format?: string
      layerName?: string
      totalCount?: number
      sourceGroup?: { id: string; fileName: string; format: string }
    }
  | {
      kind: 'db'
      /** 数据库源编号（仅存 ID，绝不含密码/连接串凭据）。 */
      sourceId: string
      table: string
      geometryColumn?: string
      sridOverride?: number
      totalCount?: number
      /** `.dmapkg` 中已物化打包的 GeoJSON 数据文件（仍保留数据库关联）。 */
      packaged?: boolean
      packagedPath?: string
    }
  | {
      kind: 'memory-placeholder'
      /** 无本地源路径且超出内联/未物化的纯内存派生图层：仅保存元数据占位，不静默抽样。 */
      totalCount: number
      sql?: string
      notice?: string
    }
  | {
      kind: 'tile-archive'
      path?: string
      packaged?: boolean
      /** 未勾选打包时保留为外部依赖路径。 */
      external?: boolean
      provider: string
      tileKind: 'raster' | 'vector'
      format: string
      tileSize?: number
      bounds?: [number, number, number, number]
      minzoom?: number
      maxzoom?: number
      title?: string
      attribution?: string
      description?: string
      opacity?: number
      sublayers?: unknown[]
      sourceGroup?: { id: string; fileName: string; format: string }
    }
  | {
      kind: 'raster-service'
      serviceId?: string
      serviceKind: string
      tiles: string[]
      tileSize?: number
      opacity?: number
      bounds?: [number, number, number, number]
      attribution?: string
      wms?: { url: string; layers: string; styles?: string; format?: string; version?: string }
    }
  | {
      kind: 'tile3d'
      url: string
      sourceType?: string
      opacity?: number
      pointSize?: number
      maximumScreenSpaceError?: number
      ionAssetId?: number
    }

/** 图层血缘溯源元信息（F-04 审计模块最小前置契约，向后兼容可选字段）。 */
export interface LayerProvenance {
  createdBy?: 'tool' | 'sql' | 'import' | 'ui' | 'extension'
  toolName?: string
  parentLayerIds?: string[]
  sqlHash?: string
  createdAt?: number
}

/** DuckMap 图层完整扩展元数据（按底→顶渲染顺序存储，与 `WebgisState.layers` 一致）。 */
export interface DuckMapLayerMeta {
  id: string
  sourceId: string
  name: string
  visible: boolean
  color: string
  fillColor?: string
  pointRadius?: number
  pointStrokeWidth?: number
  opacity?: number
  mode: DisplayMode
  modeParams?: Record<string, unknown>
  renderer?: 'maplibre' | 'deck'
  bbox?: BBox | null
  featureCount?: number
  totalCount?: number
  groupId?: string
  selectable?: boolean
  showLegend?: boolean
  zoomRange?: { min?: number; max?: number }
  where?: string
  /** 聚合显示开关（显式持久化；保存后重新打开按它还原，不再触发创建期重合点自动检测）。 / Cluster-display toggle (persisted explicitly; reopening restores it instead of re-running creation-time coincidence auto-detection). */
  cluster?: boolean
  clusterTolerance?: number
  thematic?: Record<string, unknown>
  visualStyle?: LayerVisualStyle
  chartSymbol?: ChartSymbolSpec
  /** 图层血缘溯源元信息（可选，供结果倒推审计使用）。 */
  provenance?: LayerProvenance
  /** MapLibre 样式层 ID 列表（供第三方/运行时建立 `GisLayer ↔ MapLibre layer` 映射）。 */
  styleLayerIds: string[]
}

/* ---------------- Phase 2 业务状态绑定协议预留（React/Vue 侧边栏、时间轴、图斑筛选） ---------------- */

export interface DuckMapStateBinding {
  id: string
  stateKey: string
  targetLayerIds?: string[]
  targetSourceId?: string
  mode: 'filter' | 'paint' | 'layout' | 'feature-state' | 'visibility'
  execution?: 'auto' | 'client' | 'duckdb'
  field?: string
  op?: 'eq' | 'neq' | 'in' | 'between' | 'gte' | 'lte' | 'contains'
  property?: string
  expression?: unknown
  featureStateKey?: string
}

export interface DuckMapUiFilterControl {
  id: string
  type: 'multi-select' | 'single-select' | 'range-slider' | 'search' | 'toggle'
  label?: string
  field?: string
  bindState: string
  targetLayerIds?: string[]
}

export interface DuckMapUiBindingsConfig {
  sidebar?: {
    dock?: 'left' | 'right'
    width?: number
    collapsed?: boolean
    widgets?: string[]
  }
  timeline?: {
    enabled: boolean
    bindState: string
    field?: string
    min?: number | string
    max?: number | string
    step?: number
    speed?: number
  }
  filters?: DuckMapUiFilterControl[]
}

export type DmapPackageCategory = 'db' | 'external' | 'tile' | 'memory'

/** `.dmapkg` 另存为打包选项菜单中的单个候选条目。 */
export interface DmapPackageCandidate {
  /** 候选唯一 ID（按源文件去重：同一外部文件/瓦片包只显示一次）。 */
  id: string
  /** 首个关联图层 ID（兼容旧选择载荷；共享文件可能对应多个图层）。 */
  layerId: string
  /** 共享同一源文件的全部图层 ID（按源去重展示时使用）。 */
  layerIds?: string[]
  layerName: string
  category: DmapPackageCategory
  label: string
  sourcePath?: string
  /** 单层数据文件预估字节（无法预估时为 null）。 */
  estimatedBytes: number | null
  estimatedMB: number | null
  /** 是否超过 128 MiB 默认推荐阈值。 */
  over128MB: boolean
  /** 默认是否勾选（内存派生图层强制打包，其余仅 ≤128 MiB 默认勾选）。 */
  defaultSelected: boolean
  /** 强制打包（不可取消），目前仅无源内存大图层。 */
  forced?: boolean
  /** 额外说明（如超过 128MB 推荐不打包）。 */
  reason?: string
}

/** `.dmap` 轻量格式下各图层的处理结果（供另存为提示）。 */
export interface DmapDmapLayerImpact {
  layerId: string
  layerName: string
  featureCount: number
  action: 'inline' | 'file-ref' | 'db-link' | 'tile-path' | 'raster-url' | 'tile3d-url' | 'memory-placeholder'
  detail: string
}

/** `.dmap` / `.dmapkg` 导出计划（另存为对话框使用）。 */
export interface DmapExportPlan {
  recommendedFormat: 'dmap' | 'dmapkg'
  /** `.dmapkg` 打包选项菜单候选（按类别分组由前端完成）。 */
  items: DmapPackageCandidate[]
  /** `.dmap` 轻量格式下不会内联数据/未打包的图层说明。 */
  bigLayers: DmapDmapLayerImpact[]
  /** 是否有超限图层导致 `.dmap` 不适合/不可输出。 */
  hasBigLayers: boolean
  /** 无源内存图层的占位影响（`.dmap` 中不会抽样）。 */
  hasNoDataLayers: boolean
  canSaveDmap: boolean
  dmapBlockedReason?: string
  inlineTotalBytes: number
  estimatedDmapBytes: number
  estimatedDmapMB: number
  notices: string[]
}

/** `.dmapkg` 元数据中的外部依赖与打包清单。 */
export interface DmapExternalDependency {
  layerId: string
  layerName: string
  kind: 'db' | 'file' | 'tile-archive' | 'memory-placeholder' | 'raster-service' | 'tile3d'
  path?: string
  reason: string
}

export interface DmapPackageManifest {
  packagedLayerIds: string[]
  packagedFiles: string[]
  externalDependencies: DmapExternalDependency[]
  messagesIncluded?: boolean
}

export interface DuckMapProjectMeta {
  schemaVersion: number
  projectName: string
  savedAt: string
  session?: DuckMapSessionOriginMeta
  basemap?: DuckMapBasemapMeta
  layerGroups?: DuckMapLayerGroupMeta[]
  overlayServices?: OverlayService[]
  datasets: Record<string, DuckMapDatasetRef>
  layers: DuckMapLayerMeta[]
  /** `.dmapkg` 打包清单与外部依赖记录。 */
  package?: DmapPackageManifest
  /** 响应式业务状态快照（时间轴当前值、筛选集合、高亮图斑 ID、侧边栏开关等）。 */
  state?: Record<string, unknown>
  /** 业务状态 ↔ MapLibre / DuckDB 渲染绑定规则列表。 */
  bindings?: DuckMapStateBinding[]
  /** React / Vue 侧边栏、时间轴与筛选器声明式 UI 配置。 */
  ui?: DuckMapUiBindingsConfig
}

/** `.dmap` 文件顶层结构（100% 合法 MapLibre Style Specification v8）。 */
export interface DuckMapStyleDocument {
  version: 8
  name: string
  center?: [number, number]
  zoom?: number
  bearing?: number
  pitch?: number
  sources: Record<string, MapLibreSourceSpec>
  layers: MapLibreLayerSpec[]
  metadata: {
    duckmap: DuckMapProjectMeta
    [key: string]: unknown
  }
}
