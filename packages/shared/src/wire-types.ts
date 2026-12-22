/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主无关的纯前后端共享 Wire 类型定义（零 Node / 零 DOM / 零 DSH 依赖）。
 * 集中收敛原分散在 session-state.ts / postgis.ts / geo-processing.ts / tiles/types.ts 中的纯协议类型，
 * 供 @duckmap/core 与 @duckmap/web-ui 双向共享。
 */

/** 宽松的 GeoJSON 结构（FeatureCollection / Feature / Geometry）。 */
export type GeoJson = { type: string; [key: string]: unknown }

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp'

/** 宿主无关的导出/截图图片引用（替代原 @deepseek-ai/dsh-attachment 的 ImageAttachmentRef，保留字段兼容）。 */
export interface ExportImageRef {
  id?: string
  attachmentId?: string
  mimeType?: ImageMediaType
  mediaType?: ImageMediaType
  width: number
  height: number
  byteLength?: number
  bytes?: number
  name?: string
  localPath?: string
}

/** 数据库大表加载阈值配置（直接加载 / 询问 / 自动聚合 / 拒绝上限）。 */
export interface PostgisClusterConfig {
  askFrom?: number
  autoClusterFrom?: number
  maxLoad?: number
}

export const DEFAULT_CLUSTER = { askFrom: 50000, autoClusterFrom: 100000, maxLoad: 200000 } as const

/** 图层显示模式。 */
export type DisplayMode =
  | 'points'
  | 'plane'
  | 'hex'
  | 'arc'
  | 'trips'
  | 'wall'
  | 'radial'
  | 'tile3d'
  | 'raster'
  | 'tile'

/** 本地离线瓦片归档（MBTiles / PMTiles）纯类型定义。 */
export type TileProvider = 'mbtiles' | 'pmtiles'
export type TileFormat = 'png' | 'jpg' | 'webp' | 'pbf'
export type TileKind = 'raster' | 'vector'
export type VectorTileGeometryKind = 'point' | 'line' | 'polygon' | 'mixed' | 'unknown'

export interface VectorTileSublayer {
  id: string
  label?: string
  geometryType: VectorTileGeometryKind
  fields?: string[]
  visible: boolean
  color?: string
  opacity?: number
  minzoom?: number
  maxzoom?: number
}

export interface TileLayerSpec {
  provider: TileProvider
  tileKind: TileKind
  archiveId: string
  token: string
  urlTemplate: string
  format: TileFormat
  tileSize: number
  bounds?: [number, number, number, number]
  minzoom?: number
  maxzoom?: number
  scheme: 'tms' | 'xyz'
  title?: string
  attribution?: string
  description?: string
  opacity?: number
  sublayers?: VectorTileSublayer[]
  sourcePath?: string
}

export interface TileVectorLayerMeta {
  id: string
  title?: string
  description?: string
  minzoom?: number
  maxzoom?: number
  fields?: string[]
  geometryType?: VectorTileGeometryKind
  featureCount?: number
}

export interface TileMetadata {
  name?: string
  description?: string
  attribution?: string
  version?: string
  format: TileFormat
  tileKind: TileKind
  bounds?: [number, number, number, number]
  minzoom?: number
  maxzoom?: number
  scheme: 'tms' | 'xyz'
  tileSize: number
  vector_layers?: TileVectorLayerMeta[]
}

/** 底图矢量要素提取参数与回传结构。 */
export interface BasemapExportParams {
  sourceLayer?: string
  name?: string
  classes?: string[]
  group?: boolean
}

export interface BasemapExportGroup {
  kind: 'point' | 'line' | 'polygon'
  geojson: GeoJson
  featureCount: number
  sourceLayers: string[]
}

export interface BasemapExportResult {
  id: number
  groups: BasemapExportGroup[]
  source: string
  rawCount: number
}
