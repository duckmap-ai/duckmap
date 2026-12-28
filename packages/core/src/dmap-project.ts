/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * `.dmap` / `.dmapkg` 地图文件双向编解码器与便携打包器。
 * Bidirectional codec and portable bundler for `.dmap` (MapLibre Style JSON v8 + `metadata.duckmap`)
 * and `.dmapkg` (ZIP container with `<project>.dmap` + `data/*` + `<project>.dmap.logs/messages.json`).
 *
 * 规则（详见 docs/specs/dmap-format-spec.md）：
 * - `.dmap`：纯 UTF-8 MapLibre Style JSON v8；单层 ≤2000 要素且 ≤4 MiB 才内联；
 *   总内联 ≤16 MiB，文件硬上限 32 MiB；超限/未物化图层只保存数据库关联、本地路径引用或元数据占位（不抽样）。
 * - `.dmapkg`：始终为 ZIP，不限制整包大小；另存为时由用户勾选打包数据库大图层、外部数据文件（含 DuckDB）、
 *   瓦片包；单层 >128 MiB 默认推荐不打包但允许主动勾选打包；无源内存大图层强制物化打包。
 * - 旧 `.duckmap` / `.duckmap.zip` 格式彻底不再支持，仅返回明确的“不支持”错误。
 */
import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { tmpdir } from 'node:os'
import { createInflateRaw, inflateRawSync } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { randomBytes } from 'node:crypto'
import { strFromU8, strToU8, unzipSync, zipSync, Zip, ZipDeflate, ZipPassThrough } from 'fflate'
import { bbox as turfBbox } from '@turf/bbox'
import type { BBox, Feature, FeatureCollection } from 'geojson'
import { BASE_MAPS, type BaseMapCrs } from '@duckmap/shared/basemaps'
import {
  DMAP_FILE_MAX_BYTES,
  DMAP_INLINE_MAX_BYTES,
  DMAP_INLINE_MAX_FEATURES,
  DMAP_INLINE_TOTAL_MAX_BYTES,
  DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES,
  DMAP_READ_SCHEMA_VERSION,
  DMAP_SCHEMA_VERSION,
  isDmapFileName,
  isDmapKgFileName,
  isDmapZipBytes,
  isLegacyDuckmapFileName,
  isLegacyDuckmapZipBytes,
  type DmapDmapLayerImpact,
  type DmapExportPlan,
  type DmapExternalDependency,
  type DmapPackageCandidate,
  type DmapPackageManifest,
  type DuckMapBasemapMeta,
  type DuckMapDatasetRef,
  type DuckMapLayerGroupMeta,
  type DuckMapLayerMeta,
  type DuckMapProjectMeta,
  type DuckMapSessionOriginMeta,
  type DuckMapStyleDocument,
  type MapLibreLayerSpec,
  type MapLibreSourceSpec,
  type ProjectExportFormat,
} from '@duckmap/shared/dmap-project'
import { sanitizeChartSymbol, sanitizeVisualStyle } from '@duckmap/shared/map-style-presets'
import { coincidentStatsOf, isPurePointCollection } from '@duckmap/shared/coincident-cluster'
import { colorForSublayerId } from '@duckmap/shared/tile-style'
import { upsertService, type OverlayService } from '@duckmap/shared/webgis-services'
import { appendLayer, makeResultLayer, makeTileLayer, normalizeFC, RESULT_COLORS, type GisLayer, type LayerReloadSource } from './geo-processing.js'
import { buildGeomExpr, DUCK_RID, geometryRowsToGeoJSON, getDuckDb, quoteIdent, rowsToGeoJSON, type DuckGeomSpec } from './duckdb.js'
import type { GeomFamily } from './duckdb/sampling.js'
import { inspectSource, isRegistryExt, isRegistryFormat, loadSelectedLayers } from './formats/registry.js'
import type { FormatId } from './formats/types.js'
import { loadCsvTextAsync, loadDataset, parseShapefileBuffer } from './dataset-load.js'
import { attachTileLayerRef, registerTileArchive, vectorSublayersFromMetadata, type RegisteredTileArchive } from './tiles/archive-manager.js'
import type { TileFormat, TileKind, TileLayerSpec, TileProvider, VectorTileSublayer } from './tiles/types.js'
import { evaluateWhereExpr, normalizeLayerWhere, parseLayerWhere } from './where-expr.js'
import { readServices, writeServices } from './webgis-services-io.js'
import { stripBom } from './text-utils.js'
import { NO_DATA_COLOR, type ThematicSpec } from './thematic.js'
import type { NavigateIntent, SessionBasemapSpec, WebgisState } from './session-state.js'
import {
  buildRgisBasemapMeta,
  buildSessionReferencePrompt,
  resolveSafeExternalPath,
  sanitizeBasemapUrl,
  sanitizeTileUrl,
  type ApplyRgisDeps,
  type ApplyRgisResult,
  type RgisBasemapMeta,
  type RgisImportMode,
} from './rgis-project.js'

export { isDmapFileName, isDmapKgFileName, isLegacyDuckmapFileName }

/** 旧版格式统一错误文案。 */
export const LEGACY_DMAP_UNSUPPORTED_MESSAGE =
  '旧版 .duckmap / .duckmap.zip 格式已不再支持，请使用新版 .dmap（轻量）或 .dmapkg（便携地图包）'

/** 导出/解析错误（带机器可读 code，供路由与 UI 引导）。 */
export class DmapExportError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'DmapExportError'
    this.code = code
  }
}

export interface DmapStateSlice {
  layers: WebgisState['layers']
  navigate: WebgisState['navigate']
  basemap?: SessionBasemapSpec | null
  layerGroups?: WebgisState['layerGroups']
  projectDocState?: WebgisState['projectDocState']
}

function nowIso(): string {
  return new Date().toISOString()
}

function isZipBuffer(u8: Uint8Array): boolean {
  return u8.byteLength >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && (u8[2] === 0x03 || u8[2] === 0x05)
}

function sanitizeFileSegment(raw: string, fallback = 'DuckMap_Project'): string {
  const cleaned = raw
    .trim()
    .replace(/\.(dmapkg|dmap|duckmap\.zip|duckmap|rgispkg|rgisx|rgis|zip)$/i, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\.+$/g, '')
    .trim()
  return cleaned || fallback
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/')
}

function formatMB(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '未知'
  const mb = bytes / (1024 * 1024)
  return mb >= 100 ? `${mb.toFixed(0)} MB` : `${mb.toFixed(1)} MB`
}

function roundMB(bytes: number | null | undefined): number | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return null
  const mb = Math.round((bytes / (1024 * 1024)) * 100) / 100
  return bytes > 0 ? Math.max(mb, 0.01) : 0
}

function isLegacyProjectName(nameOrPath: string): boolean {
  return isLegacyDuckmapFileName(nameOrPath) || /\.duckmap\.zip$/i.test(nameOrPath.split(/[?#]/)[0] ?? '')
}

/** 检测 ZIP 字节流是否包含 `.duckmap` 旧版工程文件。 */
export function isLegacyDuckmapZipBuffer(buf: Uint8Array | Buffer): boolean {
  return isLegacyDuckmapZipBytes(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
}

/** 检测 ZIP 字节流是否包含 `.dmap` 工程文件（`.dmapkg` 或兼容 zip）。 */
export function isDmapKgBuffer(buf: Uint8Array | Buffer): boolean {
  return isDmapZipBytes(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
}

/** 轻量检测字节流是否为 MapLibre Style JSON v8 / `.dmap` 文档（排除 RustGIS Format 2）。 */
function containsAscii(u8: Uint8Array, needle: string): boolean {
  const n = needle.length
  if (n === 0 || u8.length < n) return false
  const first = needle.charCodeAt(0)
  let i = u8.indexOf(first)
  while (i !== -1 && i <= u8.length - n) {
    let ok = true
    for (let j = 1; j < n; j++) {
      if (u8[i + j] !== needle.charCodeAt(j)) { ok = false; break }
    }
    if (ok) return true
    i = i + 1 <= u8.length - n ? u8.indexOf(first, i + 1) : -1
  }
  return false
}

export function isDmapJsonBuffer(buf: Uint8Array | Buffer): boolean {
  const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  if (isZipBuffer(u8) || u8.byteLength < 10) return false
  try {
    const head = new TextDecoder('utf-8', { fatal: false }).decode(u8.subarray(0, Math.min(u8.byteLength, 4096)))
    const trimmed = stripBom(head).trimStart()
    if (!trimmed.startsWith('{')) return false
    if (/"format"\s*:\s*\d+/.test(trimmed) && (/"requires"\s*:/.test(trimmed) || /"maps"\s*:\s*\[/.test(trimmed))) return false
    if (!/"version"\s*:\s*8\b/.test(trimmed)) return false
    // 内联 GeoJSON 可能很大，`layers`（以及 `metadata.duckmap`）可能出现在 4 KiB 之后；跨全缓冲区检测关键字段。
    const hasSources = /"sources"\s*:/.test(trimmed) || containsAscii(u8, '"sources"')
    const hasLayers = /"layers"\s*:/.test(trimmed) || containsAscii(u8, '"layers"')
    return hasSources && hasLayers
  } catch {
    return false
  }
}

/* ---------------- MapLibre Style 表达式与图层构造 ---------------- */

function buildFillColorExpr(layer: GisLayer): unknown {
  const fallback = layer.fillColor || layer.color || '#3b82f6'
  const th = layer.thematic
  if (!th || !th.field || !Array.isArray(th.colors) || th.colors.length === 0) return fallback
  if (Array.isArray(th.categories) && th.categories.length > 0) {
    const expr: unknown[] = ['match', ['to-string', ['coalesce', ['get', th.field], '']]]
    for (let i = 0; i < th.categories.length && i < th.colors.length; i++) {
      expr.push(th.categories[i], th.colors[i])
    }
    expr.push(NO_DATA_COLOR)
    return expr
  }
  const breaks = Array.isArray(th.breaks) ? th.breaks : []
  if (breaks.length > 0) {
    const expr: unknown[] = ['step', ['to-number', ['get', th.field], -1e18], th.colors[0] ?? fallback]
    for (let i = 0; i < breaks.length && i + 1 < th.colors.length; i++) {
      expr.push(breaks[i], th.colors[i + 1])
    }
    return expr
  }
  return fallback
}

function detectGeomKinds(fc: FeatureCollection): { hasPoint: boolean; hasLine: boolean; hasPoly: boolean } {
  let hasPoint = false
  let hasLine = false
  let hasPoly = false
  for (const f of fc.features) {
    const t = f.geometry?.type
    if (t === 'Point' || t === 'MultiPoint') hasPoint = true
    else if (t === 'LineString' || t === 'MultiLineString') hasLine = true
    else if (t === 'Polygon' || t === 'MultiPolygon') hasPoly = true
    if (hasPoint && hasLine && hasPoly) break
  }
  return { hasPoint, hasLine, hasPoly }
}

function buildMapLibreLayersForVector(layer: GisLayer, sourceId: string): MapLibreLayerSpec[] {
  const vis = layer.visible ? 'visible' : 'none'
  const minzoom = typeof layer.zoomRange?.min === 'number' ? layer.zoomRange.min : undefined
  const maxzoom = typeof layer.zoomRange?.max === 'number' ? layer.zoomRange.max : undefined
  const baseRange = {
    ...(minzoom !== undefined ? { minzoom } : {}),
    ...(maxzoom !== undefined ? { maxzoom } : {}),
  }
  const colorExpr = buildFillColorExpr(layer)
  const strokeColor = layer.visualStyle?.strokeColor || layer.color || '#1d4ed8'
  const baseOpacity = typeof layer.opacity === 'number' ? Math.max(0.05, Math.min(1, layer.opacity)) : 1
  const fillOpacity = Number(((layer.visualStyle?.fillOpacity ?? 0.55) * baseOpacity).toFixed(3))
  const strokeWidth = layer.visualStyle?.strokeWidth ?? layer.pointStrokeWidth ?? 1.5
  const radius = layer.pointRadius ?? 5
  const out: MapLibreLayerSpec[] = []

  const kinds = detectGeomKinds(layer.geojson)
  const fallbackAll = !kinds.hasPoint && !kinds.hasLine && !kinds.hasPoly

  if (kinds.hasPoly || fallbackAll) {
    out.push({
      id: `${sourceId}-fill`,
      type: 'fill',
      source: sourceId,
      ...baseRange,
      filter: ['in', ['geometry-type'], ['literal', ['Polygon', 'MultiPolygon']]],
      layout: { visibility: vis },
      paint: {
        'fill-color': colorExpr,
        'fill-opacity': fillOpacity,
      },
    })
    out.push({
      id: `${sourceId}-outline`,
      type: 'line',
      source: sourceId,
      ...baseRange,
      filter: ['in', ['geometry-type'], ['literal', ['Polygon', 'MultiPolygon']]],
      layout: { visibility: vis },
      paint: {
        'line-color': strokeColor,
        'line-width': strokeWidth,
        'line-opacity': baseOpacity,
      },
    })
  }
  if (kinds.hasLine) {
    out.push({
      id: `${sourceId}-line`,
      type: 'line',
      source: sourceId,
      ...baseRange,
      filter: ['in', ['geometry-type'], ['literal', ['LineString', 'MultiLineString']]],
      layout: { visibility: vis },
      paint: {
        'line-color': colorExpr,
        'line-width': Math.max(1, strokeWidth),
        'line-opacity': baseOpacity,
      },
    })
  }
  if (kinds.hasPoint) {
    out.push({
      id: `${sourceId}-circle`,
      type: 'circle',
      source: sourceId,
      ...baseRange,
      filter: ['in', ['geometry-type'], ['literal', ['Point', 'MultiPoint']]],
      layout: { visibility: vis },
      paint: {
        'circle-color': colorExpr,
        'circle-radius': radius,
        'circle-opacity': baseOpacity,
        'circle-stroke-color': strokeColor,
        'circle-stroke-width': layer.pointStrokeWidth ?? 1,
      },
    })
  }
  if (layer.visualStyle?.showLabels && layer.visualStyle.labelField) {
    out.push({
      id: `${sourceId}-label`,
      type: 'symbol',
      source: sourceId,
      ...baseRange,
      layout: {
        visibility: vis,
        'text-field': ['to-string', ['coalesce', ['get', layer.visualStyle.labelField], '']],
        'text-size': 12,
      },
      paint: {
        'text-color': layer.visualStyle.labelColor || '#1e293b',
        'text-halo-color': '#ffffff',
        'text-halo-width': 1.2,
      },
    })
  }
  return out
}

async function readFullFeatureCollectionFromLayer(layer: GisLayer): Promise<FeatureCollection> {
  if (layer.materialized || !layer.duckTable) return layer.geojson
  try {
    const engine = getDuckDb()
    if (layer.duckGeom) {
      const desc = await engine.describe(layer.duckTable)
      const attrCols = desc
        .map((c) => c.name)
        .filter((c) => c !== layer.duckGeom!.column && c !== DUCK_RID)
      const expr = buildGeomExpr(layer.duckGeom.column, layer.duckGeom.format, layer.duckGeom.sourceCrs)
      const selectCols = [...attrCols.map(quoteIdent), `ST_AsGeoJSON(${expr}) AS __geometry`].join(', ')
      const rows = await engine.run(`SELECT ${selectCols} FROM ${layer.duckTable}`)
      return geometryRowsToGeoJSON(rows, attrCols)
    }
    if (layer.duckCoords) {
      const rows = await engine.run(`SELECT * FROM ${layer.duckTable}`)
      return rowsToGeoJSON(rows, layer.duckCoords.lon, layer.duckCoords.lat)
    }
  } catch {
    // 回退已缓存的抽样要素
  }
  return layer.geojson
}

function computeViewportCenterZoom(
  state: Pick<WebgisState, 'layers' | 'navigate'>,
  explicit?: { lng: number; lat: number; zoom?: number; bearing?: number; pitch?: number } | null,
): { center?: [number, number]; zoom?: number; bearing?: number; pitch?: number } {
  if (explicit && Number.isFinite(explicit.lng) && Number.isFinite(explicit.lat)) {
    return {
      center: [Number(explicit.lng.toFixed(6)), Number(explicit.lat.toFixed(6))],
      ...(typeof explicit.zoom === 'number' && Number.isFinite(explicit.zoom) ? { zoom: Number(explicit.zoom.toFixed(2)) } : {}),
      ...(typeof explicit.bearing === 'number' && Number.isFinite(explicit.bearing) ? { bearing: Number(explicit.bearing.toFixed(2)) } : {}),
      ...(typeof explicit.pitch === 'number' && Number.isFinite(explicit.pitch) ? { pitch: Number(explicit.pitch.toFixed(2)) } : {}),
    }
  }
  const nav = state.navigate
  if (nav && Number.isFinite(nav.lng) && Number.isFinite(nav.lat)) {
    return {
      center: [Number(nav.lng.toFixed(6)), Number(nav.lat.toFixed(6))],
      ...(typeof nav.zoom === 'number' && Number.isFinite(nav.zoom) ? { zoom: Number(nav.zoom.toFixed(2)) } : {}),
    }
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const l of state.layers) {
    if (!l.bbox || l.bbox.length < 4) continue
    minX = Math.min(minX, l.bbox[0])
    minY = Math.min(minY, l.bbox[1])
    maxX = Math.max(maxX, l.bbox[2])
    maxY = Math.max(maxY, l.bbox[3])
  }
  if (Number.isFinite(minX) && Number.isFinite(maxX)) {
    return {
      center: [Number(((minX + maxX) / 2).toFixed(6)), Number(((minY + maxY) / 2).toFixed(6))],
      zoom: 10,
    }
  }
  return {}
}

function makeUniqueName(used: Set<string>, base: string, ext: string): string {
  const stem = sanitizeFileSegment(base, 'layer')
  let cand = `${stem}${ext}`
  let n = 2
  while (used.has(cand.toLowerCase())) {
    cand = `${stem}_${n++}${ext}`
  }
  used.add(cand.toLowerCase())
  return cand
}


/* ---------------- 导出计划与层级分类 ---------------- */

export interface DmapExportOptions {
  projectName?: string
  /** 输出格式：`dmap` 轻量单文件 / `dmapkg` 便携 ZIP 包。 */
  mode?: 'dmap' | 'dmapkg'
  /** 保存目标所在目录（用于相对路径引用）。 */
  baseDir?: string
  viewport?: { lng: number; lat: number; zoom?: number; bearing?: number; pitch?: number } | null
  basemap?: SessionBasemapSpec | RgisBasemapMeta | null
  baseTileUrl?: string
  overlayServices?: OverlayService[]
  session?: DuckMapSessionOriginMeta
  /** `.dmapkg` 用户勾选打包的图层 ID；缺省按推荐默认值（≤128 MB 勾选、内存大图层强制）。 */
  selectedPackLayers?: string[]
  /** 随 `.dmapkg` 内嵌写入 `<project>.dmap.logs/messages.json` 的日志 JSON 文本。 */
  messagesSidecarText?: string
  /**
   * 策略 A（工作空间自动保存）：提供隐藏数据目录（如 `<workdir>/maps/.data/<mapName>`）时，
   * 超过内联限制的无源内存大图层自动物化为 `.geojson` 并以相对路径 `./.data/...` 写入 `.dmap`，保证重开不丢数据。
   */
  materializeMemoryDir?: string
}

type DmapFormat = 'dmap' | 'dmapkg'

interface LayerInfo {
  layer: GisLayer
  totalRows: number
  actualBytes: number | null
  estimatedBytes: number | null
  inlineEligible: boolean
  isDb: boolean
  sourcePath?: string
  sourceExists: boolean
}

type LayerDecision =
  | { kind: 'tile'; packaged: boolean; sourcePath?: string; refPath?: string; external: boolean }
  | { kind: 'raster' }
  | { kind: 'tile3d' }
  | { kind: 'inline'; fc: FeatureCollection; bytes: number; sourcePath?: string }
  | { kind: 'db-inline'; fc: FeatureCollection; bytes: number }
  | { kind: 'db'; packaged: boolean; packagedRel?: string; external: boolean }
  | {
      kind: 'file'
      packaged: boolean
      packagedRel?: string
      sourcePath?: string
      refPath: string
      exists: boolean
      external: boolean
      totalRows: number
    }
  | { kind: 'memory-placeholder'; notice: string; totalRows: number }
  | { kind: 'memory-packaged'; packagedRel: string; totalRows: number }

interface ClassificationResult {
  decisions: LayerDecision[]
  infos: LayerInfo[]
  impacts: DmapDmapLayerImpact[]
  notices: string[]
  candidates: DmapPackageCandidate[]
  inlineEligibleTotalBytes: number
  usedInlineBytes: number
}

function measureLayer(layer: GisLayer, totalRows: number, cache: Map<GisLayer, number | null>): number | null {
  if (cache.has(layer)) return cache.get(layer) ?? null
  let out: number | null = null
  if (layer.materialized) {
    try {
      out = Buffer.byteLength(JSON.stringify(layer.geojson), 'utf8')
    } catch {
      out = null
    }
  } else if (layer.geojson.features.length > 0 && totalRows > 0) {
    try {
      const sampleBytes = Buffer.byteLength(JSON.stringify(layer.geojson), 'utf8')
      const sampleCount = layer.geojson.features.length
      out = Math.max(sampleBytes, Math.round((sampleBytes / sampleCount) * totalRows))
    } catch {
      out = null
    }
  }
  cache.set(layer, out)
  return out
}

function fileSizeOrNull(path: string | undefined): number | null {
  if (!path) return null
  try {
    const st = statSync(path)
    return st.isFile() ? st.size : null
  } catch {
    return null
  }
}

function collectPackageCandidates(
  layers: GisLayer[],
  notices: string[],
  measureCache: Map<GisLayer, number | null>,
): { candidates: DmapPackageCandidate[]; infos: LayerInfo[] } {
  const candidates: DmapPackageCandidate[] = []
  const infos: LayerInfo[] = []
  // 共享同一外部文件/瓦片包的多个图层按源去重为一个候选；layerIds 记录共享图层。
  const candidateBySourceKey = new Map<string, DmapPackageCandidate>()
  const sourceKeyOf = (src: string): string => {
    const normalized = isAbsolute(src) ? resolvePath(src) : src
    return normalized
  }

  for (const layer of layers) {
    if (layer.mode === 'tile' && layer.tile) {
      const src = layer.tile.sourcePath
      if (!src) continue
      const bytes = fileSizeOrNull(src)
      if (bytes === null) {
        notices.push(`离线瓦片「${layer.name}」源文件不存在：${src}`)
        continue
      }
      const key = `tile:${sourceKeyOf(src)}`
      const existing = candidateBySourceKey.get(key)
      if (existing) {
        existing.layerIds = [...(existing.layerIds ?? [existing.layerId]), layer.id]
      } else {
        const over = bytes > DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES
        const candidate: DmapPackageCandidate = {
          id: `tile:${layer.id}`,
          layerId: layer.id,
          layerIds: [layer.id],
          layerName: layer.name,
          category: 'tile',
          label: '瓦片包',
          sourcePath: src,
          estimatedBytes: bytes,
          estimatedMB: roundMB(bytes),
          over128MB: over,
          defaultSelected: !over,
          ...(over ? { reason: '单层数据文件超过 128 MB，默认推荐不打包' } : {}),
        }
        candidateBySourceKey.set(key, candidate)
        candidates.push(candidate)
      }
      infos.push({
        layer, totalRows: 0, actualBytes: null, estimatedBytes: null, inlineEligible: false,
        isDb: false, sourcePath: src, sourceExists: true,
      })
      continue
    }
    if (layer.mode === 'raster' || layer.mode === 'tile3d') {
      infos.push({
        layer, totalRows: 0, actualBytes: null, estimatedBytes: null, inlineEligible: false,
        isDb: false, sourceExists: false,
      })
      continue
    }

    const totalRows = layer.totalCount ?? layer.geojson.features.length
    const actualBytes = layer.materialized ? measureLayer(layer, totalRows, measureCache) : null
    const estimatedBytes = measureLayer(layer, totalRows, measureCache)
    const inlineEligible =
      layer.materialized &&
      actualBytes !== null &&
      totalRows <= DMAP_INLINE_MAX_FEATURES &&
      actualBytes <= DMAP_INLINE_MAX_BYTES
    const isDb = layer.reload?.kind === 'db'
    const sourcePath = layer.sourcePath
    const sourceExists = Boolean(sourcePath && existsSync(sourcePath))
    const info: LayerInfo = {
      layer, totalRows, actualBytes, estimatedBytes, inlineEligible, isDb,
      ...(sourcePath ? { sourcePath } : {}),
      sourceExists,
    }
    infos.push(info)

    if (isDb) {
      if (!inlineEligible) {
        const est = actualBytes ?? estimatedBytes
        const over = est !== null && est > DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES
        candidates.push({
          id: `db:${layer.id}`,
          layerId: layer.id,
          layerName: layer.name,
          category: 'db',
          label: '数据库大图层',
          estimatedBytes: est,
          estimatedMB: roundMB(est),
          over128MB: over,
          defaultSelected: !over,
          ...(over
            ? { reason: '单层数据文件超过 128 MB，默认推荐不打包' }
            : est === null
              ? { reason: '无法预估大小，按默认打包' }
              : {}),
        })
      }
      continue
    }

    if (sourcePath) {
      if (!sourceExists) {
        notices.push(`图层「${layer.name}」源文件不存在：${sourcePath}`)
        continue
      }
      if (!inlineEligible) {
        const key = `external:${sourceKeyOf(sourcePath)}`
        const existing = candidateBySourceKey.get(key)
        if (existing) {
          existing.layerIds = [...(existing.layerIds ?? [existing.layerId]), layer.id]
        } else {
          const bytes = fileSizeOrNull(sourcePath)
          const est = bytes ?? estimatedBytes
          const over = est !== null && est > DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES
          const candidate: DmapPackageCandidate = {
            id: `external:${layer.id}`,
            layerId: layer.id,
            layerIds: [layer.id],
            layerName: layer.name,
            category: 'external',
            label: '外部数据文件',
            sourcePath,
            estimatedBytes: est,
            estimatedMB: roundMB(est),
            over128MB: over,
            defaultSelected: !over,
            ...(over ? { reason: '单层数据文件超过 128 MB，默认推荐不打包' } : {}),
          }
          candidateBySourceKey.set(key, candidate)
          candidates.push(candidate)
        }
      }
      continue
    }

    if (!inlineEligible) {
      const est = estimatedBytes
      const over = est !== null && est > DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES
      candidates.push({
        id: `memory:${layer.id}`,
        layerId: layer.id,
        layerName: layer.name,
        category: 'memory',
        label: '内存派生图层',
        estimatedBytes: est,
        estimatedMB: roundMB(est),
        over128MB: over,
        defaultSelected: true,
        forced: true,
        reason: '无本地源路径的内存派生图层，必须物化打包，不可取消',
      })
    }
  }

  return { candidates, infos }
}

interface ClassifyContext {
  format: DmapFormat
  baseDir?: string
  selectedSet?: Set<string>
  candidates: DmapPackageCandidate[]
  notices: string[]
  internalNotices: string[]
  usedDataNames: Set<string>
  packedSourceFiles: Map<string, string>
  externalDependencies: DmapExternalDependency[]
}

function relativeIfInsideBase(baseDir: string | undefined, absPath: string): string {
  if (!baseDir || !isAbsolute(absPath)) return toPosixPath(absPath)
  const rel = relative(baseDir, absPath)
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return `./${toPosixPath(rel)}`
  return toPosixPath(absPath)
}

function classifyLayers(
  layers: GisLayer[],
  ctx: ClassifyContext,
  infos: LayerInfo[],
  candidates: DmapPackageCandidate[],
): ClassificationResult {
  // 先计算所有可内联图层的总字节，用于 `.dmap` 的 16 MiB 总预算判断。
  let inlineEligibleTotalBytes = 0
  for (const info of infos) {
    if (info.inlineEligible && info.actualBytes !== null) inlineEligibleTotalBytes += info.actualBytes
  }

  const candidateByLayer = new Map<string, DmapPackageCandidate>()
  for (const c of candidates) {
    candidateByLayer.set(c.layerId, c)
    for (const id of c.layerIds ?? []) candidateByLayer.set(id, c)
  }

  const isSelected = (layerId: string, fallback: boolean): boolean => {
    const cand = candidateByLayer.get(layerId)
    if (cand?.forced) return true
    if (ctx.selectedSet) {
      return ctx.selectedSet.has(layerId)
        || (cand ? ctx.selectedSet.has(cand.id) || Boolean(cand.layerIds?.some((id) => ctx.selectedSet!.has(id))) : false)
    }
    if (cand) return cand.defaultSelected
    return fallback
  }

  const makeRel = (base: string, ext: string): string => {
    const stem = sanitizeFileSegment(base, 'layer')
    let cand = `${stem}${ext}`
    let n = 2
    while (ctx.usedDataNames.has(cand.toLowerCase())) cand = `${stem}_${n++}${ext}`
    ctx.usedDataNames.add(cand.toLowerCase())
    return `./data/${cand}`
  }

  const packageSourceFile = (absPath: string, base: string): string => {
    const existing = ctx.packedSourceFiles.get(absPath)
    if (existing) return existing
    const ext = extname(absPath) || '.geojson'
    const rel = makeRel(base, ext)
    ctx.packedSourceFiles.set(absPath, rel)
    return rel
  }

  const decisions: LayerDecision[] = []
  const impacts: DmapDmapLayerImpact[] = []
  let usedInlineBytes = 0

  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i]!
    const info = infos[i]!
    const rel = ctx.format === 'dmapkg'

    if (layer.mode === 'tile' && layer.tile) {
      const src = layer.tile.sourcePath
      const cand = candidateByLayer.get(layer.id)
      if (src && existsSync(src)) {
        const selected = rel && isSelected(layer.id, (fileSizeOrNull(src) ?? 0) <= DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES)
        if (selected) {
          const packagedRel = packageSourceFile(src, layer.name || layer.tile.title || layer.id)
          decisions.push({ kind: 'tile', packaged: true, sourcePath: src, refPath: packagedRel, external: false })
        } else {
          const refPath = relativeIfInsideBase(ctx.baseDir, src)
          decisions.push({ kind: 'tile', packaged: false, sourcePath: src, refPath, external: rel })
          if (!rel) {
            impacts.push({
              layerId: layer.id, layerName: layer.name, featureCount: 0, action: 'tile-path',
              detail: '离线瓦片不内联，仅保留路径引用',
            })
          } else {
            const reason = cand?.over128MB ? '超过 128 MB，默认推荐不打包' : '未勾选打包'
            ctx.externalDependencies.push({ layerId: layer.id, layerName: layer.name, kind: 'tile-archive', path: refPath, reason })
            ctx.notices.push(`瓦片「${layer.name}」未打包，保留外部依赖路径：${refPath}`)
          }
        }
      } else {
        const refPath = src ? relativeIfInsideBase(ctx.baseDir, src) : undefined
        decisions.push({ kind: 'tile', packaged: false, sourcePath: src, ...(refPath ? { refPath } : {}), external: rel })
        if (src) {
          ctx.notices.push(`瓦片「${layer.name}」源文件不存在：${src}，已保留元数据占位`)
          if (rel) {
            ctx.externalDependencies.push({ layerId: layer.id, layerName: layer.name, kind: 'tile-archive', path: refPath, reason: '源文件不存在' })
          }
        }
        if (!rel) {
          impacts.push({
            layerId: layer.id, layerName: layer.name, featureCount: 0, action: 'tile-path',
            detail: '离线瓦片不内联，仅保留路径引用',
          })
        }
      }
      continue
    }
    if (layer.mode === 'raster' && layer.raster) {
      decisions.push({ kind: 'raster' })
      continue
    }
    if (layer.mode === 'tile3d' && layer.tile3d) {
      decisions.push({ kind: 'tile3d' })
      continue
    }

    // 矢量图层
    const inlineAllowed =
      info.inlineEligible &&
      info.actualBytes !== null &&
      (ctx.format === 'dmap' ? true : usedInlineBytes + info.actualBytes <= DMAP_INLINE_TOTAL_MAX_BYTES)

    if (info.isDb) {
      if (inlineAllowed) {
        usedInlineBytes += info.actualBytes!
        decisions.push({ kind: 'db-inline', fc: layer.geojson, bytes: info.actualBytes! })
      } else {
        const selected = rel && isSelected(layer.id, false)
        if (selected) {
          const packagedRel = makeRel(layer.name || layer.id, '.geojson')
          decisions.push({ kind: 'db', packaged: true, packagedRel, external: false })
        } else {
          decisions.push({ kind: 'db', packaged: false, external: rel })
          const cand = candidateByLayer.get(layer.id)
          if (!rel) {
            impacts.push({
              layerId: layer.id, layerName: layer.name, featureCount: info.totalRows, action: 'db-link',
              detail: `数据库关联（${info.totalRows.toLocaleString()} 条，不内联数据）`,
            })
          } else if (cand) {
            const reason = cand.over128MB ? '超过 128 MB，默认推荐不打包' : '未勾选打包'
            ctx.externalDependencies.push({
              layerId: layer.id, layerName: layer.name, kind: 'db',
              reason: `数据库关联未打包（源 ${layer.reload?.kind === 'db' ? layer.reload.sourceId : ''} / 表 ${layer.reload?.kind === 'db' ? layer.reload.table : ''}）`,
            })
            ctx.notices.push(`数据库大图层「${layer.name}」未打包（${reason}），保留数据库关联`)
          }
        }
      }
    } else if (inlineAllowed) {
      usedInlineBytes += info.actualBytes!
      decisions.push({
        kind: 'inline',
        fc: layer.geojson,
        bytes: info.actualBytes!,
        ...(layer.sourcePath ? { sourcePath: relativeIfInsideBase(ctx.baseDir, layer.sourcePath) } : {}),
      })
      // DB 以外的内联图层不进入 dmap 影响列表；空源路径的小图层也不需要打包。
    } else if (info.sourcePath) {
      const src = info.sourcePath
      const exists = info.sourceExists
      const fileBytes = fileSizeOrNull(src)
      const fallbackSelected = rel && exists && (fileBytes ?? 0) <= DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES
      const selected = rel && exists && isSelected(layer.id, fallbackSelected)
      const refPath = relativeIfInsideBase(ctx.baseDir, src)
      if (selected) {
        const packagedRel = packageSourceFile(src, layer.name || basename(src, extname(src)))
        decisions.push({
          kind: 'file', packaged: true, packagedRel, sourcePath: src, refPath: packagedRel,
          exists: true, external: false, totalRows: info.totalRows,
        })
      } else {
        decisions.push({
          kind: 'file', packaged: false, sourcePath: src, refPath, exists,
          external: rel, totalRows: info.totalRows,
        })
        if (!rel) {
          impacts.push({
            layerId: layer.id, layerName: layer.name, featureCount: info.totalRows,
            action: 'file-ref',
            detail: `保留本地路径引用（${info.totalRows.toLocaleString()} 条）${exists ? '' : '，源文件缺失'}`,
          })
        } else {
          const cand = candidateByLayer.get(layer.id)
          if (!exists) {
            ctx.externalDependencies.push({ layerId: layer.id, layerName: layer.name, kind: 'file', path: refPath, reason: '源文件不存在' })
            ctx.notices.push(`外部数据文件「${layer.name}」不存在，保留路径引用：${refPath}`)
          } else if (cand) {
            const reason = cand.over128MB ? '超过 128 MB，默认推荐不打包' : '未勾选打包'
            ctx.externalDependencies.push({ layerId: layer.id, layerName: layer.name, kind: 'file', path: refPath, reason })
            ctx.notices.push(`外部数据文件「${layer.name}」未打包（${reason}），保留路径引用：${refPath}`)
          }
        }
      }
      if (!rel && !exists) {
        ctx.notices.push(`图层「${layer.name}」引用的本地文件未找到：${refPath}，已保留图层元数据`)
      }
    } else {
      // 无本地源路径、无数据库关联，且不可内联
      if (rel) {
        const packagedRel = makeRel(layer.name || layer.id, '.geojson')
        decisions.push({ kind: 'memory-packaged', packagedRel, totalRows: info.totalRows })
      } else {
        const msg = `图层「${layer.name}」（共 ${info.totalRows.toLocaleString()} 条）未内联且无本地/数据库来源：轻量 .dmap 仅保存元数据占位，不保存抽样数据；如需完整保存请使用 .dmapkg`
        decisions.push({ kind: 'memory-placeholder', notice: msg, totalRows: info.totalRows })
        impacts.push({
          layerId: layer.id, layerName: layer.name, featureCount: info.totalRows,
          action: 'memory-placeholder', detail: '仅保存元数据占位，不保存数据（不静默抽样）',
        })
        ctx.notices.push(msg)
      }
    }
  }

  return {
    decisions,
    infos,
    impacts,
    notices: ctx.notices,
    candidates,
    inlineEligibleTotalBytes,
    usedInlineBytes,
  }
}

function classifyDmapState(
  state: Pick<WebgisState, 'layers'>,
  opts: { format: DmapFormat; baseDir?: string; selectedPackLayers?: string[] },
): { cls: ClassificationResult; ctx: ClassifyContext; measureCache: Map<GisLayer, number | null> } {
  const measureCache = new Map<GisLayer, number | null>()
  const notices: string[] = []
  const internalNotices: string[] = []
  const { candidates, infos } = collectPackageCandidates(state.layers, notices, measureCache)
  const ctx: ClassifyContext = {
    format: opts.format,
    ...(opts.baseDir ? { baseDir: opts.baseDir } : {}),
    ...(opts.selectedPackLayers ? { selectedSet: new Set(opts.selectedPackLayers) } : {}),
    candidates,
    notices,
    internalNotices,
    usedDataNames: new Set<string>(),
    packedSourceFiles: new Map<string, string>(),
    externalDependencies: [],
  }
  const cls = classifyLayers(state.layers, ctx, infos, candidates)
  return { cls, ctx, measureCache }
}

/* ---------------- 文档组装（`.dmap` 轻量 & `.dmapkg` 内层文档） ---------------- */

interface DmapPackageEntry {
  path: string
  bytes?: Uint8Array
  sourcePath?: string
}

interface BuiltDmapProject {
  format: DmapFormat
  projectName: string
  doc: DuckMapStyleDocument
  dmapJson: string
  entries: DmapPackageEntry[]
  dataFiles: string[]
  layerCount: number
  notices: string[]
  impacts: DmapDmapLayerImpact[]
  packagedLayerIds: string[]
  packagedFiles: string[]
  externalDependencies: DmapExternalDependency[]
  inlineEligibleTotalBytes: number
  inlineTotalBytes: number
}

function buildBasemapMeta(
  raw: SessionBasemapSpec | RgisBasemapMeta | null | undefined,
  baseTileUrl: string | undefined,
): DuckMapBasemapMeta | undefined {
  const bmMetaRaw = buildRgisBasemapMeta(raw, baseTileUrl)
  return bmMetaRaw
    ? {
        id: bmMetaRaw.id,
        ...(bmMetaRaw.name ? { name: bmMetaRaw.name } : {}),
        ...(bmMetaRaw.kind ? { kind: bmMetaRaw.kind } : {}),
        ...(bmMetaRaw.url ? { url: sanitizeBasemapUrl(bmMetaRaw.url) } : {}),
        ...(bmMetaRaw.labelUrl ? { labelUrl: sanitizeBasemapUrl(bmMetaRaw.labelUrl) } : {}),
        ...(bmMetaRaw.crs ? { crs: bmMetaRaw.crs } : {}),
        ...(bmMetaRaw.tileSize ? { tileSize: bmMetaRaw.tileSize } : {}),
      }
    : undefined
}

async function renderDmapDocument(
  state: DmapStateSlice,
  opts: DmapExportOptions,
  projectName: string,
  format: DmapFormat,
  cls: ClassificationResult,
  ctx: ClassifyContext,
): Promise<Omit<BuiltDmapProject, 'format' | 'projectName'>> {
  const notices = [...ctx.notices]
  const sources: Record<string, MapLibreSourceSpec> = {}
  const mlLayers: MapLibreLayerSpec[] = []
  const datasets: Record<string, DuckMapDatasetRef> = {}
  const layerMetas: DuckMapLayerMeta[] = []
  const entries: DmapPackageEntry[] = []
  const entryPaths = new Set<string>()
  const packagedLayerIds: string[] = []
  const externalDependencies = [...ctx.externalDependencies]
  const emptyFc: FeatureCollection = { type: 'FeatureCollection', features: [] }

  const addBytesEntry = (relPath: string, jsonText: string): void => {
    if (entryPaths.has(relPath)) return
    entryPaths.add(relPath)
    entries.push({ path: relPath.replace(/^\.\//, ''), bytes: strToU8(jsonText) })
  }
  const addFileEntry = (relPath: string, sourcePath: string): void => {
    if (entryPaths.has(relPath)) return
    entryPaths.add(relPath)
    entries.push({ path: relPath.replace(/^\.\//, ''), sourcePath })
  }

  const basemapMeta = buildBasemapMeta(opts.basemap ?? state.basemap, opts.baseTileUrl)
  if (basemapMeta?.url && basemapMeta.kind !== 'style') {
    sources['duckmap-basemap'] = {
      type: 'raster',
      tiles: [basemapMeta.url],
      tileSize: basemapMeta.tileSize ?? 256,
    }
    mlLayers.push({ id: 'duckmap-basemap-layer', type: 'raster', source: 'duckmap-basemap' })
  }

  const usedSourceIds = new Set<string>(['duckmap-basemap'])

  for (let idx = 0; idx < state.layers.length; idx++) {
    const layer = state.layers[idx]!
    const decision = cls.decisions[idx]!
    let sourceId = sanitizeFileSegment(layer.id || `layer_${idx + 1}`, `layer_${idx + 1}`).toLowerCase()
    while (usedSourceIds.has(sourceId)) sourceId = `${sourceId}_${idx + 1}`
    usedSourceIds.add(sourceId)
    const styleLayerIds: string[] = []

    if (decision.kind === 'tile' && layer.tile) {
      const t = layer.tile
      const packaged = decision.packaged
      let tilePath = decision.packaged ? decision.refPath : decision.refPath
      if (packaged && decision.sourcePath && decision.refPath) {
        addFileEntry(decision.refPath, decision.sourcePath)
        packagedLayerIds.push(layer.id)
      }
      datasets[sourceId] = {
        kind: 'tile-archive',
        ...(tilePath ? { path: tilePath } : {}),
        ...(packaged ? { packaged: true, external: false } : decision.external ? { external: true } : {}),
        provider: t.provider,
        tileKind: t.tileKind,
        format: t.format,
        ...(t.tileSize ? { tileSize: t.tileSize } : {}),
        ...(t.bounds ? { bounds: t.bounds } : {}),
        ...(t.minzoom !== undefined ? { minzoom: t.minzoom } : {}),
        ...(t.maxzoom !== undefined ? { maxzoom: t.maxzoom } : {}),
        ...(t.title ? { title: t.title } : {}),
        ...(t.attribution ? { attribution: t.attribution } : {}),
        ...(t.description ? { description: t.description } : {}),
        ...(t.opacity !== undefined ? { opacity: t.opacity } : {}),
        ...(t.sublayers ? { sublayers: t.sublayers } : {}),
        ...(layer.sourceGroup ? { sourceGroup: layer.sourceGroup } : {}),
      }
      void tilePath
    } else if (decision.kind === 'raster' && layer.raster) {
      const r = layer.raster
      const cleanUrl = sanitizeTileUrl(r.url)
      sources[sourceId] = { type: 'raster', tiles: [cleanUrl], tileSize: r.tileSize ?? 256 }
      const mlId = `${sourceId}-raster`
      mlLayers.push({
        id: mlId,
        type: 'raster',
        source: sourceId,
        layout: { visibility: layer.visible ? 'visible' : 'none' },
        paint: { 'raster-opacity': r.opacity ?? layer.opacity ?? 1 },
      })
      styleLayerIds.push(mlId)
      datasets[sourceId] = {
        kind: 'raster-service',
        serviceKind: r.kind,
        tiles: [cleanUrl],
        ...(r.tileSize ? { tileSize: r.tileSize } : {}),
        ...(r.opacity !== undefined ? { opacity: r.opacity } : {}),
      }
    } else if (decision.kind === 'tile3d' && layer.tile3d) {
      datasets[sourceId] = {
        kind: 'tile3d',
        url: sanitizeTileUrl(layer.tile3d.url),
        sourceType: layer.tile3d.provider,
        ...(layer.tile3d.opacity !== undefined ? { opacity: layer.tile3d.opacity } : {}),
        ...(layer.tile3d.pointSize !== undefined ? { pointSize: layer.tile3d.pointSize } : {}),
        ...(layer.tile3d.ionAssetId !== undefined ? { ionAssetId: layer.tile3d.ionAssetId } : {}),
      }
    } else if (decision.kind === 'inline' || decision.kind === 'db-inline') {
      sources[sourceId] = { type: 'geojson', data: decision.fc }
      if (decision.kind === 'db-inline' && layer.reload?.kind === 'db') {
        datasets[sourceId] = {
          kind: 'db',
          sourceId: layer.reload.sourceId,
          table: layer.reload.table,
          ...(layer.reload.geometryColumn ? { geometryColumn: layer.reload.geometryColumn } : {}),
          ...(layer.reload.sridOverride !== undefined ? { sridOverride: layer.reload.sridOverride } : {}),
          totalCount: layer.totalCount ?? layer.geojson.features.length,
        }
      } else if (decision.kind === 'inline') {
        datasets[sourceId] = {
          kind: 'inline',
          featureCount: layer.geojson.features.length,
          ...(decision.sourcePath ? { sourcePath: decision.sourcePath } : {}),
          ...(layer.sourceGroup ? { sourceGroup: layer.sourceGroup } : {}),
        }
      }
      const vecLayers = buildMapLibreLayersForVector(layer, sourceId)
      for (const vl of vecLayers) { mlLayers.push(vl); styleLayerIds.push(vl.id) }
    } else if (decision.kind === 'db') {
      if (layer.reload?.kind === 'db') {
        if (decision.packaged && decision.packagedRel) {
          const fullFc = await readFullFeatureCollectionFromLayer(layer)
          addBytesEntry(decision.packagedRel, JSON.stringify(fullFc))
          packagedLayerIds.push(layer.id)
          sources[sourceId] = { type: 'geojson', data: decision.packagedRel }
          datasets[sourceId] = {
            kind: 'db',
            sourceId: layer.reload.sourceId,
            table: layer.reload.table,
            ...(layer.reload.geometryColumn ? { geometryColumn: layer.reload.geometryColumn } : {}),
            ...(layer.reload.sridOverride !== undefined ? { sridOverride: layer.reload.sridOverride } : {}),
            totalCount: layer.totalCount ?? fullFc.features.length,
            packaged: true,
            packagedPath: decision.packagedRel,
          }
        } else {
          sources[sourceId] = { type: 'geojson', data: emptyFc }
          datasets[sourceId] = {
            kind: 'db',
            sourceId: layer.reload.sourceId,
            table: layer.reload.table,
            ...(layer.reload.geometryColumn ? { geometryColumn: layer.reload.geometryColumn } : {}),
            ...(layer.reload.sridOverride !== undefined ? { sridOverride: layer.reload.sridOverride } : {}),
            totalCount: layer.totalCount ?? layer.geojson.features.length,
          }
        }
      }
      const vecLayers = buildMapLibreLayersForVector(layer, sourceId)
      for (const vl of vecLayers) { mlLayers.push(vl); styleLayerIds.push(vl.id) }
    } else if (decision.kind === 'file') {
      const refPath = decision.packaged && decision.packagedRel ? decision.packagedRel : decision.refPath
      if (decision.packaged && decision.packagedRel && decision.sourcePath) {
        addFileEntry(decision.packagedRel, decision.sourcePath)
        packagedLayerIds.push(layer.id)
      }
      const geojsonLike = /\.(geojson|json)$/i.test(refPath)
      sources[sourceId] = {
        type: 'geojson',
        data: geojsonLike ? refPath : emptyFc,
      }
      datasets[sourceId] = {
        kind: 'file',
        path: refPath,
        ...(decision.packaged ? { packaged: true } : decision.external ? { external: true } : {}),
        ...(layer.sourceGroup?.format ? { format: layer.sourceGroup.format } : {}),
        layerName: layer.name,
        totalCount: decision.totalRows,
        ...(layer.sourceGroup ? { sourceGroup: layer.sourceGroup } : {}),
      }
      const vecLayers = buildMapLibreLayersForVector(layer, sourceId)
      for (const vl of vecLayers) { mlLayers.push(vl); styleLayerIds.push(vl.id) }
    } else if (decision.kind === 'memory-packaged') {
      const fullFc = await readFullFeatureCollectionFromLayer(layer)
      addBytesEntry(decision.packagedRel, JSON.stringify(fullFc))
      packagedLayerIds.push(layer.id)
      sources[sourceId] = { type: 'geojson', data: decision.packagedRel }
      datasets[sourceId] = {
        kind: 'file',
        path: decision.packagedRel,
        packaged: true,
        format: 'geojson',
        totalCount: fullFc.features.length,
      }
      const vecLayers = buildMapLibreLayersForVector(layer, sourceId)
      for (const vl of vecLayers) { mlLayers.push(vl); styleLayerIds.push(vl.id) }
    } else if (decision.kind === 'memory-placeholder') {
      if (format === 'dmap' && opts.materializeMemoryDir) {
        const fullFc = await readFullFeatureCollectionFromLayer(layer)
        const baseSeg = sanitizeFileSegment(layer.name || layer.id, layer.id || 'layer')
        const matFileName = `${baseSeg}_${sanitizeFileSegment(layer.id, 'mem')}.geojson`
        const matAbsPath = join(opts.materializeMemoryDir, matFileName)
        await mkdir(opts.materializeMemoryDir, { recursive: true })
        await writeFileAtomic(matAbsPath, JSON.stringify(fullFc))
        // 回绑图层源路径，后续自动保存与打包均复用同一工作区隐藏数据文件
        layer.sourcePath = matAbsPath
        const refPath = relativeIfInsideBase(opts.baseDir, matAbsPath)
        sources[sourceId] = { type: 'geojson', data: refPath }
        datasets[sourceId] = {
          kind: 'file',
          path: refPath,
          format: 'geojson',
          layerName: layer.name,
          totalCount: fullFc.features.length,
        }
        // 移除无源占位提示，因为已按策略 A 无损物化
        const noticeIdx = notices.indexOf(decision.notice)
        if (noticeIdx >= 0) notices.splice(noticeIdx, 1)
      } else {
        notices.push(decision.notice)
        sources[sourceId] = { type: 'geojson', data: emptyFc }
        datasets[sourceId] = {
          kind: 'memory-placeholder',
          totalCount: decision.totalRows,
          notice: decision.notice,
        }
      }
      const vecLayers = buildMapLibreLayersForVector(layer, sourceId)
      for (const vl of vecLayers) { mlLayers.push(vl); styleLayerIds.push(vl.id) }
    }

    layerMetas.push({
      id: layer.id,
      sourceId,
      name: layer.name,
      visible: layer.visible,
      color: layer.color,
      ...(layer.fillColor ? { fillColor: layer.fillColor } : {}),
      ...(layer.pointRadius !== undefined ? { pointRadius: layer.pointRadius } : {}),
      ...(layer.pointStrokeWidth !== undefined ? { pointStrokeWidth: layer.pointStrokeWidth } : {}),
      ...(layer.opacity !== undefined ? { opacity: layer.opacity } : {}),
      mode: layer.mode,
      ...(layer.modeParams ? { modeParams: layer.modeParams as Record<string, unknown> } : {}),
      renderer: layer.renderer,
      ...(layer.bbox ? { bbox: layer.bbox } : {}),
      featureCount: layer.geojson.features.length,
      ...(layer.totalCount !== undefined ? { totalCount: layer.totalCount } : {}),
      ...(layer.groupId ? { groupId: layer.groupId } : {}),
      ...(layer.selectable !== undefined ? { selectable: layer.selectable } : {}),
      ...(layer.showLegend !== undefined ? { showLegend: layer.showLegend } : {}),
      ...(layer.zoomRange ? { zoomRange: layer.zoomRange } : {}),
      ...(layer.where ? { where: layer.where } : {}),
      // 聚合显示开关显式持久化（含 false）：保存/另存为后重新打开按用户选择还原，不能被创建期自动检测改回聚合
      // Persist the cluster-display toggle explicitly (including false): reopening a saved project restores the user's choice instead of auto-detecting clustering again
      ...(decision.kind !== 'tile' && decision.kind !== 'raster' && decision.kind !== 'tile3d' ? { cluster: layer.cluster === true } : {}),
      ...(layer.clusterTolerance !== undefined ? { clusterTolerance: layer.clusterTolerance } : {}),
      ...(layer.thematic ? { thematic: layer.thematic as unknown as Record<string, unknown> } : {}),
      ...(layer.visualStyle ? { visualStyle: layer.visualStyle } : {}),
      ...(layer.chartSymbol ? { chartSymbol: layer.chartSymbol } : {}),
      ...(layer.provenance ? { provenance: layer.provenance } : {}),
      styleLayerIds,
    })
  }

  const sanitizedServices = (opts.overlayServices ?? []).map((svc) => ({
    ...svc,
    url: sanitizeTileUrl(svc.url),
  }))
  const layerGroups: DuckMapLayerGroupMeta[] | undefined =
    state.layerGroups && state.layerGroups.length > 0
      ? state.layerGroups.map((g) => ({ id: g.id, name: g.name, ...(g.collapsed ? { collapsed: true } : {}) }))
      : undefined

  const dataFiles = entries.map((e) => e.path)
  const packageManifest: DmapPackageManifest | undefined = format === 'dmapkg'
    ? {
        packagedLayerIds,
        packagedFiles: [
          ...dataFiles,
          ...(opts.messagesSidecarText ? [`${sanitizeFileSegment(projectName, 'DuckMap_Project')}.dmap.logs/messages.json`] : []),
        ],
        externalDependencies,
        messagesIncluded: Boolean(opts.messagesSidecarText),
      }
    : undefined

  const meta: DuckMapProjectMeta = {
    schemaVersion: DMAP_SCHEMA_VERSION,
    projectName,
    savedAt: nowIso(),
    ...(opts.session ? { session: opts.session } : {}),
    ...(basemapMeta ? { basemap: basemapMeta } : {}),
    ...(layerGroups ? { layerGroups } : {}),
    ...(sanitizedServices.length > 0 ? { overlayServices: sanitizedServices } : {}),
    datasets,
    layers: layerMetas,
    ...(packageManifest ? { package: packageManifest } : {}),
    ...(state.projectDocState?.state ? { state: state.projectDocState.state } : {}),
    ...(state.projectDocState?.bindings ? { bindings: state.projectDocState.bindings } : {}),
    ...(state.projectDocState?.ui ? { ui: state.projectDocState.ui } : {}),
  }

  const vp = computeViewportCenterZoom(state, opts.viewport)
  const doc: DuckMapStyleDocument = {
    version: 8,
    name: projectName,
    ...(vp.center ? { center: vp.center } : {}),
    ...(vp.zoom !== undefined ? { zoom: vp.zoom } : {}),
    ...(vp.bearing !== undefined ? { bearing: vp.bearing } : {}),
    ...(vp.pitch !== undefined ? { pitch: vp.pitch } : {}),
    sources,
    layers: mlLayers,
    metadata: { duckmap: meta },
  }
  const dmapJson = JSON.stringify(doc, null, 2)
  const dmapBytes = Buffer.byteLength(dmapJson, 'utf8')
  if (dmapBytes > DMAP_FILE_MAX_BYTES) {
    throw new DmapExportError(
      'DMAP_FILE_TOO_LARGE',
      `地图文档序列化后 ${formatMB(dmapBytes)} 超过 .dmap 单文件 32 MiB 上限，请改用 .dmapkg`,
    )
  }

  return {
    doc,
    dmapJson,
    entries,
    dataFiles,
    layerCount: layerMetas.length,
    notices: [...new Set(notices)],
    impacts: cls.impacts,
    packagedLayerIds,
    packagedFiles: packageManifest?.packagedFiles ?? [],
    externalDependencies,
    inlineEligibleTotalBytes: cls.inlineEligibleTotalBytes,
    inlineTotalBytes: cls.usedInlineBytes,
  }
}

async function buildDmapProject(
  state: DmapStateSlice,
  opts: DmapExportOptions,
  format: DmapFormat,
  projectName: string,
): Promise<BuiltDmapProject> {
  const { cls, ctx } = classifyDmapState(state, {
    format,
    ...(opts.baseDir ? { baseDir: opts.baseDir } : {}),
    ...(opts.selectedPackLayers ? { selectedPackLayers: opts.selectedPackLayers } : {}),
  })
  if (format === 'dmap' && cls.inlineEligibleTotalBytes > DMAP_INLINE_TOTAL_MAX_BYTES) {
    throw new DmapExportError(
      'DMAP_INLINE_TOTAL_EXCEEDED',
      `可内联图层数据合计 ${formatMB(cls.inlineEligibleTotalBytes)} 超过 .dmap 内联总上限 16 MiB，无法输出 .dmap，请改用 .dmapkg`,
    )
  }
  const rendered = await renderDmapDocument(state, opts, projectName, format, cls, ctx)
  return { format, projectName, ...rendered }
}

/* ---------------- 导出计划（另存为对话框） ---------------- */

export async function analyzeDmapExportPlan(
  state: DmapStateSlice,
  opts: { baseDir?: string } = {},
): Promise<DmapExportPlan> {
  const { cls, ctx } = classifyDmapState(state, { format: 'dmap', ...(opts.baseDir ? { baseDir: opts.baseDir } : {}) })
  const candidates = cls.candidates
  const impacts = cls.impacts
  const notices = [...new Set(ctx.notices)]
  let canSaveDmap = true
  let dmapBlockedReason: string | undefined
  let estimatedDmapBytes = cls.inlineEligibleTotalBytes + 4096 + state.layers.length * 512

  if (cls.inlineEligibleTotalBytes > DMAP_INLINE_TOTAL_MAX_BYTES) {
    canSaveDmap = false
    dmapBlockedReason = `可内联图层数据合计 ${formatMB(cls.inlineEligibleTotalBytes)} 超过 .dmap 内联总上限 16 MiB，无法输出 .dmap，请改用 .dmapkg`
  } else {
    try {
      const built = await buildDmapProject(state, { ...opts, mode: 'dmap' }, 'dmap', 'preview')
      estimatedDmapBytes = Buffer.byteLength(built.dmapJson, 'utf8')
      for (const n of built.notices) if (!notices.includes(n)) notices.push(n)
    } catch (err) {
      canSaveDmap = false
      dmapBlockedReason = err instanceof Error ? err.message : String(err)
    }
  }

  const hasBigLayers = impacts.length > 0 || candidates.length > 0 || !canSaveDmap
  const hasNoDataLayers = impacts.some((i) => i.action === 'memory-placeholder')
  return {
    recommendedFormat: hasBigLayers ? 'dmapkg' : 'dmap',
    items: candidates,
    bigLayers: impacts,
    hasBigLayers,
    hasNoDataLayers,
    canSaveDmap,
    ...(dmapBlockedReason ? { dmapBlockedReason } : {}),
    inlineTotalBytes: cls.usedInlineBytes,
    estimatedDmapBytes,
    estimatedDmapMB: roundMB(estimatedDmapBytes) ?? 0,
    notices,
  }
}

/* ---------------- 内存序列化（测试 / 小文件） ---------------- */

export interface SerializedDmapProject {
  format: DmapFormat
  projectName: string
  dmapJson: string
  doc: DuckMapStyleDocument
  pkgBytes?: Uint8Array
  dataFiles: string[]
  layerCount: number
  notices: string[]
  impacts: DmapDmapLayerImpact[]
  packagedLayerIds: string[]
  externalDependencies: DmapExternalDependency[]
}

export async function serializeDmapProject(
  state: DmapStateSlice,
  opts: DmapExportOptions = {},
): Promise<SerializedDmapProject> {
  const format: DmapFormat = opts.mode === 'dmapkg' ? 'dmapkg' : 'dmap'
  const projectName = (opts.projectName ?? '').trim() || 'DuckMap Project'
  const built = await buildDmapProject(state, { ...opts, mode: format }, format, projectName)
  if (format === 'dmap') {
    return {
      format: 'dmap',
      projectName,
      dmapJson: built.dmapJson,
      doc: built.doc,
      dataFiles: [],
      layerCount: built.layerCount,
      notices: built.notices,
      impacts: built.impacts,
      packagedLayerIds: [],
      externalDependencies: [],
    }
  }

  const safeProject = sanitizeFileSegment(projectName, 'DuckMap_Project')
  const zipEntries: Record<string, Uint8Array> = {}
  zipEntries[`${safeProject}.dmap`] = strToU8(built.dmapJson)
  if (opts.messagesSidecarText) {
    zipEntries[`${safeProject}.dmap.logs/messages.json`] = strToU8(opts.messagesSidecarText)
  }
  for (const e of built.entries) {
    if (e.bytes) zipEntries[e.path] = e.bytes
    else if (e.sourcePath) {
      const buf = await readFile(e.sourcePath)
      zipEntries[e.path] = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
  }
  const pkgBytes = zipSync(zipEntries, { level: 6 })
  return {
    format: 'dmapkg',
    projectName,
    dmapJson: built.dmapJson,
    doc: built.doc,
    pkgBytes,
    dataFiles: built.dataFiles,
    layerCount: built.layerCount,
    notices: built.notices,
    impacts: built.impacts,
    packagedLayerIds: built.packagedLayerIds,
    externalDependencies: built.externalDependencies,
  }
}

/* ---------------- 原子写入与流式 ZIP 打包 ---------------- */

function tempSiblingPath(targetPath: string): string {
  return `${targetPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
}

async function writeFileAtomic(targetPath: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true })
  const tmp = tempSiblingPath(targetPath)
  try {
    await writeFile(tmp, data, { mode: 0o600 })
    await rename(tmp, targetPath)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

async function writeZipAtomic(targetPath: string, entries: DmapPackageEntry[]): Promise<number> {
  await mkdir(dirname(targetPath), { recursive: true })
  const tmp = tempSiblingPath(targetPath)
  const out = createWriteStream(tmp, { flags: 'wx', mode: 0o600 })
  let streamError: Error | null = null
  out.on('error', (e) => { streamError = e })
  let zipError: Error | null = null
  let needDrain = false
  const waitDrain = async (): Promise<void> => {
    if (streamError) throw streamError
    if (!needDrain) return
    needDrain = false
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => { cleanup(); resolve() }
      const onErr = (e: Error) => { cleanup(); reject(e) }
      const cleanup = () => {
        out.off('drain', onDrain)
        out.off('error', onErr)
      }
      out.once('drain', onDrain)
      out.once('error', onErr)
    })
    if (streamError) throw streamError
  }
  const zip = new Zip((err, chunk) => {
    if (err) { zipError = err; return }
    if (chunk && chunk.length > 0) {
      if (streamError) return
      const ok = out.write(chunk)
      if (!ok) needDrain = true
    }
  })
  try {
    for (const entry of entries) {
      if (zipError) throw zipError
      const deflate = new ZipDeflate(entry.path, { level: 6 })
      zip.add(deflate)
      if (entry.bytes) {
        deflate.push(entry.bytes, true)
        await waitDrain()
      } else if (entry.sourcePath) {
        const st = await stat(entry.sourcePath)
        if (!st.isFile()) throw new Error(`打包源不是文件：${entry.sourcePath}`)
        const rs = createReadStream(entry.sourcePath, { highWaterMark: 1024 * 1024 })
        let pushed = false
        for await (const chunk of rs) {
          const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBuffer)
          deflate.push(u8, false)
          await waitDrain()
          pushed = true
        }
        deflate.push(new Uint8Array(0), true)
        await waitDrain()
        if (!pushed) { /* empty file handled by final push */ }
      } else {
        deflate.push(new Uint8Array(0), true)
        await waitDrain()
      }
      if (zipError) throw zipError
    }
    zip.end()
    if (zipError) throw zipError
    await waitDrain()
    await new Promise<void>((resolve, reject) => {
      if (streamError) return reject(streamError)
      out.once('error', reject)
      out.end(() => resolve())
    })
    if (streamError) throw streamError
    const st = await stat(tmp)
    await rename(tmp, targetPath)
    return st.size
  } catch (err) {
    try { zip.terminate() } catch { /* ignore */ }
    try { out.destroy() } catch { /* ignore */ }
    await unlink(tmp).catch(() => {})
    throw err
  }
}

export interface SavedDmapProject {
  format: DmapFormat
  projectName: string
  fileName: string
  projectPath: string
  layerCount: number
  bytes: number
  overwritten: boolean
  dataFiles: string[]
  packagedLayerIds: string[]
  externalDependencies: DmapExternalDependency[]
  notices: string[]
  messagesEmbedded: boolean
  message: string
}

export async function writeDmapProjectFile(
  state: DmapStateSlice,
  targetPath: string,
  opts: DmapExportOptions = {},
): Promise<SavedDmapProject> {
  if (isLegacyProjectName(targetPath)) throw new DmapExportError('LEGACY_FORMAT_UNSUPPORTED', LEGACY_DMAP_UNSUPPORTED_MESSAGE)
  const lower = targetPath.toLowerCase()
  const format: DmapFormat = lower.endsWith('.dmapkg') ? 'dmapkg' : 'dmap'
  if (format === 'dmap' && !lower.endsWith('.dmap')) {
    throw new DmapExportError('INVALID_TARGET_EXT', '目标文件必须以 .dmap 或 .dmapkg 结尾')
  }
  const rawBase = basename(targetPath)
  const projectName = (opts.projectName ?? '').trim() || sanitizeFileSegment(rawBase, 'DuckMap_Project')
  const baseDir = opts.baseDir ?? dirname(targetPath)
  const built = await buildDmapProject(state, { ...opts, mode: format, baseDir }, format, projectName)
  const overwritten = existsSync(targetPath)
  let bytes: number

  if (format === 'dmap') {
    const buf = Buffer.from(built.dmapJson, 'utf8')
    await writeFileAtomic(targetPath, buf)
    bytes = buf.byteLength
  } else {
    const safeProject = sanitizeFileSegment(projectName, 'DuckMap_Project')
    const zipEntries: DmapPackageEntry[] = [
      { path: `${safeProject}.dmap`, bytes: strToU8(built.dmapJson) },
      ...built.entries,
    ]
    if (opts.messagesSidecarText) {
      zipEntries.push({
        path: `${safeProject}.dmap.logs/messages.json`,
        bytes: strToU8(opts.messagesSidecarText),
      })
    }
    bytes = await writeZipAtomic(targetPath, zipEntries)
  }

  const fileName = basename(targetPath)
  const sizeText = bytes >= 1024 * 1024 ? formatMB(bytes) : `${Math.max(1, Math.round(bytes / 1024))} KB`
  const suffix = built.notices.length > 0 ? `（${built.notices.length} 条提示）` : ''
  const message = overwritten
    ? `已保存「${fileName}」（${built.layerCount} 个图层，${sizeText}）${suffix}`
    : `已保存至：${targetPath}（${built.layerCount} 个图层，${sizeText}）${suffix}`

  return {
    format,
    projectName,
    fileName,
    projectPath: targetPath,
    layerCount: built.layerCount,
    bytes,
    overwritten,
    dataFiles: built.dataFiles,
    packagedLayerIds: built.packagedLayerIds,
    externalDependencies: built.externalDependencies,
    notices: built.notices,
    messagesEmbedded: format === 'dmapkg' && Boolean(opts.messagesSidecarText),
    message,
  }
}

export async function saveDmapProjectToWorkspace(
  state: DmapStateSlice,
  workDir: string,
  opts: DmapExportOptions & { targetPath?: string; format?: DmapFormat } = {},
): Promise<SavedDmapProject> {
  let outPath: string
  let projectName: string

  if (opts.targetPath && isAbsolute(opts.targetPath) && /\.(?:dmap|dmapkg)$/i.test(opts.targetPath)) {
    outPath = opts.targetPath
    projectName = (opts.projectName ?? '').trim() || sanitizeFileSegment(basename(outPath), 'DuckMap_Project')
  } else {
    const rawName = (opts.projectName ?? '').trim() || 'DuckMap Project'
    let format: DmapFormat = opts.format ?? opts.mode ?? 'dmap'
    if (!opts.format && !opts.mode) {
      const plan = await analyzeDmapExportPlan(state, { baseDir: workDir })
      format = plan.recommendedFormat
      if (format === 'dmap' && !plan.canSaveDmap) format = 'dmapkg'
    }
    const safeProject = sanitizeFileSegment(rawName, 'DuckMap_Project')
    // v0.4 统一规范：工作区 .dmap 统一落在 `<workdir>/maps/`（可由 DUCKMAP_OUTPUT_DIR 覆盖）；
    // 便携 .dmapkg 包保持工作区根目录，避免与工作区地图列表混淆。
    const overrideDir = process.env.DUCKMAP_OUTPUT_DIR?.trim()
    const dmapDir = format === 'dmap'
      ? (overrideDir
          ? (isAbsolute(overrideDir) ? resolvePath(overrideDir) : resolvePath(workDir, overrideDir))
          : join(workDir, 'maps'))
      : workDir
    outPath = join(dmapDir, `${safeProject}.${format}`)
    projectName = rawName
  }

  return writeDmapProjectFile(state, outPath, {
    ...opts,
    projectName,
    baseDir: dirname(outPath),
  })
}

/* ---------------- 解析与导入（`.dmap` / `.dmapkg` / 标准 MapLibre Style v8） ---------------- */

export interface DeferredVectorSource {
  absPath: string
  layerName?: string
}

export interface ParsedDmapLayer {
  meta: DuckMapLayerMeta
  dataset: DuckMapDatasetRef
  geojson: FeatureCollection
  /** 已解析出的本地离线瓦片绝对路径（若有）。 */
  resolvedTilePath?: string
  /** 外部来源绝对路径（若有）。 */
  resolvedSourcePath?: string
  /** 延迟到 apply 阶段经 DuckDB 管道加载并直接移交 duckTable 所有权的外部矢量文件（避免 parse-only 产生孤儿表，同时保留全量 DuckDB 内存表）。 */
  deferredVectorSource?: DeferredVectorSource
}

export interface ParsedDmapProject {
  projectName: string
  sourceFormat: 'dmap' | 'dmapkg'
  viewport?: NavigateIntent | null
  basemap?: DuckMapBasemapMeta
  layerGroups?: DuckMapLayerGroupMeta[]
  overlayServices?: OverlayService[]
  session?: DuckMapSessionOriginMeta
  savedAt?: string
  layers: ParsedDmapLayer[]
  projectDocState?: {
    state?: Record<string, unknown>
    bindings?: DuckMapProjectMeta['bindings']
    ui?: DuckMapProjectMeta['ui']
  }
  packageMeta?: DmapPackageManifest
  messagesSidecarText?: string
  extractedDir?: string
  notices: string[]
}


interface AppliedExternalVector {
  geojson: FeatureCollection
  duckTable?: string
  duckGeom?: DuckGeomSpec
  totalCount: number
  fullBbox?: BBox | null
  families?: GeomFamily[]
  materialized: boolean
}

function shouldDeferExternalVector(absPath: string): boolean {
  const ext = extname(absPath).toLowerCase().replace(/^\./, '')
  if (!ext || ext === 'geojson' || ext === 'json' || ext === 'csv' || ext === 'tsv' || ext === 'zip' || ext === 'shp') {
    return false
  }
  if (ext === 'mbtiles' || ext === 'pmtiles') return false
  return isRegistryExt(ext)
}

/**
 * apply 阶段加载外部矢量文件并直接移交 duckTable 所有权给目标图层（Plan A）：
 * - 不在 parse 阶段提前建表，杜绝 parse-only / 重复打开产生孤儿表；
 * - 超过阈值的大文件保留完整 DuckDB 内存表（duckTable / duckGeom / duckCoords / fullBbox / totalCount），
 *   避免降级成仅抽样 GeoJSON 或二次建表。
 */
async function loadExternalVectorForApply(absPath: string, targetLayerName?: string): Promise<AppliedExternalVector | null> {
  if (!existsSync(absPath)) return null
  const engine = getDuckDb()
  try {
    const { inspect } = await inspectSource(engine, absPath, {
      persistPlan: false,
      fileName: basename(absPath),
      displayPath: absPath,
      sourceKind: 'local',
    })
    if (isRegistryFormat(inspect.format) && inspect.kind === 'vector-layers') {
      const target = targetLayerName
        ? inspect.layers.find((l) => l.name === targetLayerName) ?? inspect.layers[0]
        : inspect.layers[0]
      if (target) {
        const loaded = await loadSelectedLayers(
          engine,
          { inspect, realPath: inspect.sourcePath, fileName: inspect.fileName, displayPath: absPath },
          { layers: [target.name] },
        )
        const first = loaded.layers[0]
        for (let i = 1; i < loaded.layers.length; i++) {
          const extra = loaded.layers[i]
          if (extra && extra.kind === 'vector' && extra.data.duckTable) {
            await engine.dropTable(extra.data.duckTable).catch(() => {})
          }
        }
        if (first && first.kind === 'vector') {
          return {
            geojson: first.data.geojson,
            ...(first.data.duckTable ? { duckTable: first.data.duckTable } : {}),
            ...(first.data.duckGeom ? { duckGeom: first.data.duckGeom } : {}),
            totalCount: first.data.totalCount,
            ...(first.data.fullBbox ? { fullBbox: first.data.fullBbox } : {}),
            ...(first.data.families ? { families: first.data.families } : {}),
            materialized: first.data.materialized,
          }
        }
      }
    }
  } catch {
    // 返回 null 由调用方按既有兜底提示处理
  }
  return null
}

async function loadExternalVectorFile(absPath: string, targetLayerName?: string): Promise<FeatureCollection | null> {
  if (!existsSync(absPath)) return null
  const ext = extname(absPath).toLowerCase()
  if (ext === '.geojson' || ext === '.json') {
    const buf = await readFile(absPath)
    const parsed = JSON.parse(stripBom(buf.toString('utf8'))) as unknown
    return normalizeFC(parsed as FeatureCollection)
  }
  if (ext === '.csv' || ext === '.tsv') {
    const buf = await readFile(absPath)
    const res = await loadCsvTextAsync(buf.toString('utf8'))
    return normalizeFC(res.geojson)
  }
  if (ext === '.zip' || ext === '.shp') {
    const buf = await readFile(absPath)
    const gj = await parseShapefileBuffer(buf, ext === '.zip' ? 'zip' : 'shp')
    return normalizeFC(gj)
  }
  try {
    const engine = getDuckDb()
    const { inspect } = await inspectSource(engine, absPath, {
      persistPlan: false,
      fileName: basename(absPath),
      displayPath: absPath,
      sourceKind: 'local',
    })
    if (isRegistryFormat(inspect.format) && inspect.kind === 'vector-layers') {
      const target = targetLayerName
        ? inspect.layers.find((l) => l.name === targetLayerName) ?? inspect.layers[0]
        : inspect.layers[0]
      if (target) {
        const loaded = await loadSelectedLayers(
          engine,
          { inspect, realPath: inspect.sourcePath, fileName: inspect.fileName, displayPath: absPath },
          { layers: [target.name] },
        )
        try {
          const first = loaded.layers[0]
          if (first && first.kind === 'vector') return first.data.geojson
        } finally {
          for (const lr of loaded.layers) {
            if (lr.kind === 'vector' && lr.data.duckTable) {
              await engine.dropTable(lr.data.duckTable).catch(() => {})
            }
          }
        }
      }
    }
  } catch {
    // fallback below
  }
  // 仅对 JSON 类文本文件兜底走 loadDataset，避免二进制大数据文件（.geoparquet/.parquet/.gpkg/.fgb 等）被整文件 utf8 读入堆
  if (ext !== '.geojson' && ext !== '.json') return null
  try {
    const ds = await loadDataset(absPath)
    return normalizeFC(ds.geojson)
  } catch {
    return null
  }
}


function parsePlainMapLibreStyle(doc: Record<string, unknown>, notices: string[]): ParsedDmapProject {
  const name = typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : 'MapLibre Style'
  const sources = (doc.sources && typeof doc.sources === 'object' ? doc.sources : {}) as Record<string, Record<string, unknown>>
  const rawLayers = Array.isArray(doc.layers) ? (doc.layers as MapLibreLayerSpec[]) : []
  const layers: ParsedDmapLayer[] = []
  const seenSources = new Set<string>()

  let colorIdx = 0
  for (const ml of rawLayers) {
    if (!ml || typeof ml !== 'object' || !ml.source) continue
    const src = sources[ml.source]
    if (!src || seenSources.has(ml.source)) continue
    seenSources.add(ml.source)

    if (src.type === 'geojson' && src.data && typeof src.data === 'object') {
      const fc = normalizeFC(src.data as FeatureCollection)
      const paint = (ml.paint ?? {}) as Record<string, unknown>
      const rawColor = paint['fill-color'] ?? paint['line-color'] ?? paint['circle-color']
      const color = typeof rawColor === 'string' && rawColor.startsWith('#') ? rawColor : RESULT_COLORS[colorIdx++ % RESULT_COLORS.length]!
      const visible = ml.layout?.visibility !== 'none'
      layers.push({
        meta: {
          id: ml.source,
          sourceId: ml.source,
          name: ml.id || ml.source,
          visible,
          color,
          mode: 'points',
          styleLayerIds: [ml.id],
        },
        dataset: { kind: 'inline', featureCount: fc.features.length },
        geojson: fc,
      })
    } else if (src.type === 'raster' && Array.isArray(src.tiles) && src.tiles.length > 0) {
      const tiles = src.tiles.filter((u): u is string => typeof u === 'string')
      if (tiles.length === 0) continue
      layers.push({
        meta: {
          id: ml.source,
          sourceId: ml.source,
          name: ml.id || ml.source,
          visible: ml.layout?.visibility !== 'none',
          color: '#3b82f6',
          mode: 'raster',
          styleLayerIds: [ml.id],
        },
        dataset: {
          kind: 'raster-service',
          serviceKind: 'xyz',
          tiles,
          ...(typeof src.tileSize === 'number' ? { tileSize: src.tileSize } : {}),
        },
        geojson: { type: 'FeatureCollection', features: [] },
      })
    }
  }

  const center = Array.isArray(doc.center) && doc.center.length >= 2 && Number.isFinite(Number(doc.center[0])) && Number.isFinite(Number(doc.center[1]))
    ? ([Number(doc.center[0]), Number(doc.center[1])] as [number, number])
    : undefined
  const zoom = typeof doc.zoom === 'number' && Number.isFinite(doc.zoom) ? doc.zoom : undefined
  const viewport: NavigateIntent | null = center ? { id: 0, lng: center[0], lat: center[1], ...(zoom !== undefined ? { zoom } : {}) } : null
  notices.push('已按标准 MapLibre Style JSON v8 兼容模式导入')

  return {
    projectName: name,
    sourceFormat: 'dmap',
    viewport,
    layers,
    notices,
  }
}


function extractZipEntriesToTempBase(entries: Record<string, Uint8Array>, baseRel: string, destDir: string): string | null {
  const cleanRel = baseRel.replace(/^\.\//, '')
  const data = entries[cleanRel]
  if (!data) return null
  const target = resolveSafeExternalPath(destDir, cleanRel)
  if (!target) return null
  return target
}

interface ParseDmapDocumentOpts {
  sourceFormat: 'dmap' | 'dmapkg'
  baseDir?: string
  fileName?: string
  zipEntries?: Record<string, Uint8Array> | null
  extractedFiles?: Map<string, string>
  extractedDir?: string
  messagesSidecarText?: string
}

function resolvePackagedAbs(
  relPosix: string,
  opts: ParseDmapDocumentOpts,
): string | null {
  const clean = relPosix.replace(/^\.\//, '')
  const fromMap = opts.extractedFiles?.get(clean)
  if (fromMap && existsSync(fromMap)) return fromMap
  if (opts.extractedDir) {
    const candidate = resolveSafeExternalPath(opts.extractedDir, clean)
    if (candidate && existsSync(candidate)) return candidate
  }
  return null
}

function resolveExternalAbs(refPath: string, opts: ParseDmapDocumentOpts): string | null {
  if (isAbsolute(refPath)) return refPath
  if (!opts.baseDir) return null
  return resolveSafeExternalPath(opts.baseDir, refPath)
}

async function extractZipEntryToTemp(
  zipEntries: Record<string, Uint8Array>,
  relPosix: string,
  state: { dir?: string },
): Promise<string | null> {
  const cleanRel = relPosix.replace(/^\.\//, '')
  const data = zipEntries[cleanRel]
  if (!data) return null
  if (!state.dir) state.dir = await mkdtemp(join(tmpdir(), 'dmapkg-bytes-'))
  const target = resolveSafeExternalPath(state.dir, cleanRel)
  if (!target) return null
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, data)
  return target
}

async function parseDmapDocument(
  rawDoc: Record<string, unknown>,
  opts: ParseDmapDocumentOpts,
): Promise<ParsedDmapProject> {
  const notices: string[] = [...(opts.zipEntries ? [] : [])]
  if (rawDoc.version !== 8 || !rawDoc.sources || typeof rawDoc.sources !== 'object' || !Array.isArray(rawDoc.layers)) {
    throw new Error('无效的 .dmap 文件：必须符合 MapLibre Style Specification v8（缺少 version: 8 / sources / layers）')
  }

  const metaRoot = rawDoc.metadata && typeof rawDoc.metadata === 'object' ? (rawDoc.metadata as Record<string, unknown>) : null
  const duckMeta = metaRoot?.duckmap && typeof metaRoot.duckmap === 'object' ? (metaRoot.duckmap as DuckMapProjectMeta) : null
  if (!duckMeta) {
    return parsePlainMapLibreStyle(rawDoc, notices)
  }

  if (typeof duckMeta.schemaVersion !== 'number') {
    throw new Error('无效的 .dmap 文件：metadata.duckmap 缺少 schemaVersion')
  }
  if (duckMeta.schemaVersion < DMAP_SCHEMA_VERSION) {
    throw new Error(`旧版地图文件协议（schemaVersion ${duckMeta.schemaVersion}）已不再支持，请使用新版 .dmap / .dmapkg`)
  }
  if (duckMeta.schemaVersion > DMAP_READ_SCHEMA_VERSION) {
    throw new Error(`该 .dmap 地图由更新版本保存（schemaVersion ${duckMeta.schemaVersion}），当前最高支持 ${DMAP_READ_SCHEMA_VERSION}`)
  }

  const sources = rawDoc.sources as Record<string, MapLibreSourceSpec>
  const datasets = duckMeta.datasets ?? {}
  const parsedLayers: ParsedDmapLayer[] = []
  const tempState: { dir?: string } = { dir: opts.extractedDir }

  for (const lMeta of duckMeta.layers ?? []) {
    const ds: DuckMapDatasetRef = datasets[lMeta.sourceId] ?? { kind: 'inline', featureCount: 0 }
    const src = sources[lMeta.sourceId] as { type?: string; data?: unknown } | undefined
    let fc: FeatureCollection = { type: 'FeatureCollection', features: [] }
    let resolvedTilePath: string | undefined
    let resolvedSourcePath: string | undefined
    let deferredVectorSource: DeferredVectorSource | undefined

    if (ds.kind === 'inline' || ds.kind === 'memory-placeholder') {
      if (src?.type === 'geojson' && src.data && typeof src.data === 'object') {
        fc = normalizeFC(src.data as FeatureCollection)
      }
      if (ds.kind === 'inline' && ds.sourcePath) {
        resolvedSourcePath = opts.baseDir && !isAbsolute(ds.sourcePath)
          ? (resolveSafeExternalPath(opts.baseDir, ds.sourcePath) ?? ds.sourcePath)
          : ds.sourcePath
      }
      if (ds.kind === 'memory-placeholder') {
        notices.push(ds.notice ?? `图层「${lMeta.name}」仅保存了元数据占位，未包含数据（共 ${ds.totalCount} 条）`)
      }
    } else if (ds.kind === 'file') {
      let abs: string | null = null
      if (ds.packaged) {
        if (opts.extractedFiles) abs = resolvePackagedAbs(ds.path, opts)
        else if (opts.zipEntries) abs = await extractZipEntryToTemp(opts.zipEntries, ds.path, tempState)
        else if (opts.extractedDir) abs = resolvePackagedAbs(ds.path, opts)
      } else {
        abs = resolveExternalAbs(ds.path, opts)
      }
      if (abs && existsSync(abs)) {
        resolvedSourcePath = abs
        if (shouldDeferExternalVector(abs)) {
          deferredVectorSource = { absPath: abs, ...(ds.layerName ? { layerName: ds.layerName } : {}) }
          if (src?.type === 'geojson' && src.data && typeof src.data === 'object') {
            fc = normalizeFC(src.data as FeatureCollection)
          }
        } else {
          const loaded = await loadExternalVectorFile(abs, ds.layerName)
          if (loaded) fc = loaded
          else {
            if (src?.type === 'geojson' && src.data && typeof src.data === 'object') {
              fc = normalizeFC(src.data as FeatureCollection)
            } else {
              notices.push(`图层「${lMeta.name}」外部文件解析失败：${ds.path}`)
            }
          }
        }
      } else {
        if (src?.type === 'geojson' && src.data && typeof src.data === 'object') {
          fc = normalizeFC(src.data as FeatureCollection)
        }
        const hint = ds.packaged ? '（打包数据未找到）' : ''
        notices.push(`图层「${lMeta.name}」引用的本地文件未找到：${ds.path}${hint}，已保留图层元数据`)
      }
    } else if (ds.kind === 'db') {
      if (ds.packaged && ds.packagedPath) {
        let abs: string | null = null
        if (opts.extractedFiles) abs = resolvePackagedAbs(ds.packagedPath, opts)
        else if (opts.zipEntries) abs = await extractZipEntryToTemp(opts.zipEntries, ds.packagedPath, tempState)
        else if (opts.extractedDir) abs = resolvePackagedAbs(ds.packagedPath, opts)
        if (abs && existsSync(abs)) {
          resolvedSourcePath = abs
          if (shouldDeferExternalVector(abs)) {
            deferredVectorSource = { absPath: abs, ...(lMeta.name ? { layerName: lMeta.name } : {}) }
            if (src?.type === 'geojson' && src.data && typeof src.data === 'object') {
              fc = normalizeFC(src.data as FeatureCollection)
            }
          } else {
            const loaded = await loadExternalVectorFile(abs, lMeta.name)
            if (loaded) fc = loaded
            else if (src?.type === 'geojson' && src.data && typeof src.data === 'object') {
              fc = normalizeFC(src.data as FeatureCollection)
            }
          }
        } else if (src?.type === 'geojson' && src.data && typeof src.data === 'object') {
          fc = normalizeFC(src.data as FeatureCollection)
        } else {
          notices.push(`数据库图层「${lMeta.name}」打包数据未找到：${ds.packagedPath}`)
        }
      } else if (src?.type === 'geojson' && src.data && typeof src.data === 'object') {
        fc = normalizeFC(src.data as FeatureCollection)
      }
      notices.push(`数据库图层「${lMeta.name}」（源 ${ds.sourceId} / 表 ${ds.table}）已还原连接配置，可在图层属性中按需刷新数据`)
    } else if (ds.kind === 'tile-archive') {
      if (ds.path) {
        if (ds.packaged) {
          if (opts.extractedFiles) resolvedTilePath = resolvePackagedAbs(ds.path, opts) ?? undefined
          else if (opts.zipEntries) resolvedTilePath = (await extractZipEntryToTemp(opts.zipEntries, ds.path, tempState)) ?? undefined
          else if (opts.extractedDir) resolvedTilePath = resolvePackagedAbs(ds.path, opts) ?? undefined
        } else {
          const abs = resolveExternalAbs(ds.path, opts)
          if (abs) resolvedTilePath = abs
        }
      }
    }

    parsedLayers.push({
      meta: lMeta,
      dataset: ds,
      geojson: fc,
      ...(resolvedTilePath ? { resolvedTilePath } : {}),
      ...(resolvedSourcePath ? { resolvedSourcePath } : {}),
      ...(deferredVectorSource ? { deferredVectorSource } : {}),
    })
  }

  const center = Array.isArray(rawDoc.center) && rawDoc.center.length >= 2
    && Number.isFinite(Number(rawDoc.center[0])) && Number.isFinite(Number(rawDoc.center[1]))
    ? ([Number(rawDoc.center[0]), Number(rawDoc.center[1])] as [number, number])
    : undefined
  const zoom = typeof rawDoc.zoom === 'number' && Number.isFinite(rawDoc.zoom) ? rawDoc.zoom : undefined
  const viewport: NavigateIntent | null = center ? { id: 0, lng: center[0], lat: center[1], ...(zoom !== undefined ? { zoom } : {}) } : null

  return {
    projectName: duckMeta.projectName || (typeof rawDoc.name === 'string' && rawDoc.name.trim()) || 'DuckMap Project',
    sourceFormat: opts.sourceFormat,
    viewport,
    ...(duckMeta.basemap ? { basemap: duckMeta.basemap } : {}),
    ...(duckMeta.layerGroups ? { layerGroups: duckMeta.layerGroups } : {}),
    ...(duckMeta.overlayServices ? { overlayServices: duckMeta.overlayServices } : {}),
    ...(duckMeta.session ? { session: duckMeta.session } : {}),
    ...(duckMeta.savedAt ? { savedAt: duckMeta.savedAt } : {}),
    layers: parsedLayers,
    ...((duckMeta.state || duckMeta.bindings || duckMeta.ui)
      ? {
          projectDocState: {
            ...(duckMeta.state ? { state: duckMeta.state } : {}),
            ...(duckMeta.bindings ? { bindings: duckMeta.bindings } : {}),
            ...(duckMeta.ui ? { ui: duckMeta.ui } : {}),
          },
        }
      : {}),
    ...(duckMeta.package ? { packageMeta: duckMeta.package } : {}),
    ...(opts.messagesSidecarText ? { messagesSidecarText: opts.messagesSidecarText } : {}),
    ...(tempState.dir ? { extractedDir: tempState.dir } : {}),
    notices,
  }
}

function findDmapSidecarEntry(keys: string[]): string | undefined {
  return keys.find((k) => !k.startsWith('__MACOSX/') && /\.dmap\.logs\/messages\.json$/i.test(k))
}

function findInnerDmapEntry(keys: string[]): string | undefined {
  return keys
    .filter((k) => !k.startsWith('__MACOSX/') && !/\.dmap\.logs\//i.test(k) && /\.dmap$/i.test(k))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length)[0]
}

export async function parseDmapProject(
  bytes: Uint8Array | Buffer,
  opts: { baseDir?: string; fileName?: string } = {},
): Promise<ParsedDmapProject> {
  if (opts.fileName && isLegacyProjectName(opts.fileName)) {
    throw new DmapExportError('LEGACY_FORMAT_UNSUPPORTED', LEGACY_DMAP_UNSUPPORTED_MESSAGE)
  }
  const u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (u8.byteLength > DMAP_FILE_MAX_BYTES && !isZipBuffer(u8)) {
    throw new Error(`.dmap 文件过大（${formatMB(u8.byteLength)}，上限 32 MiB），请使用 .dmapkg 或 Load map from local`)
  }

  let jsonText: string
  let sourceFormat: 'dmap' | 'dmapkg' = 'dmap'
  let zipEntries: Record<string, Uint8Array> | null = null
  let messagesSidecarText: string | undefined

  if (isZipBuffer(u8)) {
    zipEntries = unzipSync(u8)
    const keys = Object.keys(zipEntries)
    if (keys.some((k) => !k.startsWith('__MACOSX/') && /\.duckmap$/i.test(k))) {
      throw new DmapExportError('LEGACY_FORMAT_UNSUPPORTED', LEGACY_DMAP_UNSUPPORTED_MESSAGE)
    }
    const entryKey = findInnerDmapEntry(keys)
    if (!entryKey) {
      throw new Error('压缩包中未找到 .dmap 工程文件（旧版 .duckmap 压缩包已不再支持）')
    }
    sourceFormat = 'dmapkg'
    jsonText = stripBom(strFromU8(zipEntries[entryKey]!))
    const sideKey = findDmapSidecarEntry(keys)
    if (sideKey) messagesSidecarText = strFromU8(zipEntries[sideKey]!)
  } else {
    jsonText = stripBom(new TextDecoder('utf-8').decode(u8))
  }

  let rawDoc: Record<string, unknown>
  try {
    rawDoc = JSON.parse(jsonText) as Record<string, unknown>
  } catch (err) {
    throw new Error(`无效的 .dmap JSON：${err instanceof Error ? err.message : String(err)}`)
  }

  return parseDmapDocument(rawDoc, {
    sourceFormat,
    ...(opts.baseDir ? { baseDir: opts.baseDir } : {}),
    ...(opts.fileName ? { fileName: opts.fileName } : {}),
    zipEntries,
    ...(messagesSidecarText ? { messagesSidecarText } : {}),
  })
}

/* ---------------- 本地 `.dmapkg` 流式/按目录项解析 ---------------- */

interface ZipDirectoryEntry {
  name: string
  method: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

function readU16(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8)
}

function readU32(buf: Uint8Array, off: number): number {
  return (buf[off]! | (buf[off + 1]! << 8) | (buf[off + 2]! << 16) | (buf[off + 3]! << 24)) >>> 0
}

function readU64(buf: Uint8Array, off: number): number {
  const v = BigInt(readU32(buf, off)) | (BigInt(readU32(buf, off + 4)) << 32n)
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('ZIP64 数值超出安全范围')
  return Number(v)
}

async function readFileRange(fh: FileHandle, offset: number, length: number): Promise<Buffer> {
  const out = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const res = await fh.read(out, read, length - read, offset + read)
    if (res.bytesRead <= 0) break
    read += res.bytesRead
  }
  return read === length ? out : out.subarray(0, read)
}

async function readZipDirectory(fh: FileHandle, fileSize: number): Promise<ZipDirectoryEntry[]> {
  const tailLen = Math.min(fileSize, 65557)
  const tailStart = fileSize - tailLen
  const tail = await readFileRange(fh, tailStart, tailLen)
  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
      const commentLen = readU16(tail, i + 20)
      if (i + 22 + commentLen === tail.length) { eocd = i; break }
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP / .dmapkg 文件（未找到中央目录结束记录）')

  let totalEntries = readU16(tail, eocd + 10)
  let cdSize = readU32(tail, eocd + 12)
  let cdOffset = readU32(tail, eocd + 16)

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // ZIP64 EOCD locator 紧邻 EOCD 之前（20 字节）
    const locPos = eocd - 20
    if (locPos >= 0 && tail[locPos] === 0x50 && tail[locPos + 1] === 0x4b && tail[locPos + 2] === 0x06 && tail[locPos + 3] === 0x07) {
      const z64Off = readU64(tail, locPos + 8)
      const z64 = await readFileRange(fh, z64Off, 56)
      if (z64.length >= 56 && z64[0] === 0x50 && z64[1] === 0x4b && z64[2] === 0x06 && z64[3] === 0x06) {
        totalEntries = readU64(z64, 32)
        cdSize = readU64(z64, 40)
        cdOffset = readU64(z64, 48)
      }
    }
  }
  if (cdOffset + cdSize > fileSize) throw new Error('.dmapkg 中央目录损坏')
  const cd = await readFileRange(fh, cdOffset, cdSize)
  const entries: ZipDirectoryEntry[] = []
  let p = 0
  for (let i = 0; i < totalEntries && p + 46 <= cd.length; i++) {
    if (readU32(cd, p) !== 0x02014b50) break
    const method = readU16(cd, p + 10)
    let compressedSize = readU32(cd, p + 20)
    let uncompressedSize = readU32(cd, p + 24)
    const nameLen = readU16(cd, p + 28)
    const extraLen = readU16(cd, p + 30)
    const commentLen = readU16(cd, p + 32)
    let localHeaderOffset = readU32(cd, p + 42)
    const name = cd.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    let ep = p + 46 + nameLen
    const extraEnd = ep + extraLen
    while (ep + 4 <= extraEnd) {
      const tag = readU16(cd, ep)
      const size = readU16(cd, ep + 2)
      if (tag === 0x0001) {
        let q = ep + 4
        if (uncompressedSize === 0xffffffff && q + 8 <= extraEnd) { uncompressedSize = readU64(cd, q); q += 8 }
        if (compressedSize === 0xffffffff && q + 8 <= extraEnd) { compressedSize = readU64(cd, q); q += 8 }
        if (localHeaderOffset === 0xffffffff && q + 8 <= extraEnd) { localHeaderOffset = readU64(cd, q); q += 8 }
      }
      ep += 4 + size
    }
    entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset })
    p = extraEnd + commentLen
  }
  return entries
}

async function zipEntryDataStart(fh: FileHandle, entry: ZipDirectoryEntry): Promise<number> {
  const header = await readFileRange(fh, entry.localHeaderOffset, 30)
  if (header.length < 30 || readU32(header, 0) !== 0x04034b50) {
    throw new Error(`.dmapkg 条目本地头损坏：${entry.name}`)
  }
  const nameLen = readU16(header, 26)
  const extraLen = readU16(header, 28)
  return entry.localHeaderOffset + 30 + nameLen + extraLen
}

async function readZipEntryBuffer(fh: FileHandle, entry: ZipDirectoryEntry): Promise<Buffer> {
  const dataStart = await zipEntryDataStart(fh, entry)
  const compressed = await readFileRange(fh, dataStart, entry.compressedSize)
  if (entry.method === 0) return compressed
  if (entry.method === 8) return inflateRawSync(compressed)
  throw new Error(`.dmapkg 使用了不支持的 ZIP 压缩方式（${entry.method}）：${entry.name}`)
}

async function extractZipEntryToFile(fh: FileHandle, zipPath: string, entry: ZipDirectoryEntry, targetPath: string): Promise<void> {
  const dataStart = await zipEntryDataStart(fh, entry)
  await mkdir(dirname(targetPath), { recursive: true })
  if (entry.compressedSize === 0) {
    await writeFile(targetPath, new Uint8Array(0), { mode: 0o600 })
    return
  }
  const rs = createReadStream(zipPath, { start: dataStart, end: dataStart + entry.compressedSize - 1 })
  const ws = createWriteStream(targetPath, { mode: 0o600 })
  if (entry.method === 0) {
    await pipeline(rs, ws)
  } else if (entry.method === 8) {
    await pipeline(rs, createInflateRaw(), ws)
  } else {
    throw new Error(`.dmapkg 使用了不支持的 ZIP 压缩方式（${entry.method}）：${entry.name}`)
  }
}

function listReferencedPackagedFiles(rawDoc: Record<string, unknown>): string[] {
  const metaRoot = rawDoc.metadata && typeof rawDoc.metadata === 'object' ? (rawDoc.metadata as Record<string, unknown>) : null
  const meta = metaRoot?.duckmap && typeof metaRoot.duckmap === 'object' ? (metaRoot.duckmap as DuckMapProjectMeta) : null
  if (!meta) return []
  const refs = new Set<string>()
  for (const ds of Object.values(meta.datasets ?? {})) {
    if (!ds || typeof ds !== 'object') continue
    if (ds.kind === 'file' && (ds as { packaged?: boolean }).packaged) {
      const p = (ds as { path?: string }).path
      if (p) refs.add(p.replace(/^\.\//, ''))
    } else if (ds.kind === 'db' && (ds as { packaged?: boolean }).packaged) {
      const p = (ds as { packagedPath?: string }).packagedPath
      if (p) refs.add(p.replace(/^\.\//, ''))
    } else if (ds.kind === 'tile-archive' && (ds as { packaged?: boolean }).packaged) {
      const p = (ds as { path?: string }).path
      if (p) refs.add(p.replace(/^\.\//, ''))
    }
  }
  return [...refs]
}

/**
 * 从本地路径读取 `.dmap` / `.dmapkg`（以及标准 MapLibre v8 JSON）。
 * `.dmapkg` 整包大小无应用层上限：通过中央目录只解压引用到的 `data/*` 到临时目录，
 * 由 apply 阶段接管临时目录生命周期（替换项目或关闭时清理）。
 */
export async function parseDmapProjectFromPath(
  filePath: string,
  opts: { baseDir?: string } = {},
): Promise<ParsedDmapProject> {
  if (isLegacyProjectName(filePath)) {
    throw new DmapExportError('LEGACY_FORMAT_UNSUPPORTED', LEGACY_DMAP_UNSUPPORTED_MESSAGE)
  }
  const info = await stat(filePath)
  if (!info.isFile()) throw new Error(`地图工程必须是单个文件：${filePath}`)

  const headFh = await open(filePath, 'r')
  let magic = Buffer.alloc(4)
  try {
    await headFh.read(magic, 0, 4, 0)
  } finally {
    await headFh.close()
  }
  const isZip = magic.length >= 2 && magic[0] === 0x50 && magic[1] === 0x4b

  if (!isZip) {
    if (info.size > DMAP_FILE_MAX_BYTES) {
      throw new DmapExportError(
        'DMAP_FILE_TOO_LARGE',
        `.dmap 文件过大（${formatMB(info.size)}，上限 32 MiB），请使用 .dmapkg`,
      )
    }
    const bytes = await readFile(filePath)
    return parseDmapProject(bytes, { baseDir: opts.baseDir ?? dirname(filePath), fileName: filePath })
  }

  const fh = await open(filePath, 'r')
  const tempState: { dir?: string } = {}
  try {
    const entries = await readZipDirectory(fh, info.size)
    if (entries.some((e) => /\.duckmap$/i.test(e.name) && !e.name.startsWith('__MACOSX/'))) {
      throw new DmapExportError('LEGACY_FORMAT_UNSUPPORTED', LEGACY_DMAP_UNSUPPORTED_MESSAGE)
    }
    const names = entries.map((e) => e.name)
    const dmapEntry = entries
      .filter((e) => !e.name.startsWith('__MACOSX/') && !/\.dmap\.logs\//i.test(e.name) && /\.dmap$/i.test(e.name))
      .sort((a, b) => a.name.split('/').length - b.name.split('/').length || a.name.length - b.name.length)[0]
    if (!dmapEntry) throw new Error('压缩包中未找到 .dmap 工程文件（旧版 .duckmap 压缩包已不再支持）')
    if (dmapEntry.uncompressedSize > DMAP_FILE_MAX_BYTES) {
      throw new DmapExportError('DMAP_FILE_TOO_LARGE', `.dmapkg 内层 .dmap 超过 32 MiB 上限：${dmapEntry.name}`)
    }
    const innerBytes = await readZipEntryBuffer(fh, dmapEntry)
    let rawDoc: Record<string, unknown>
    try {
      rawDoc = JSON.parse(stripBom(innerBytes.toString('utf8'))) as Record<string, unknown>
    } catch (err) {
      throw new Error(`无效的 .dmap JSON：${err instanceof Error ? err.message : String(err)}`)
    }

    const sideEntry = entries.find((e) => !e.name.startsWith('__MACOSX/') && /\.dmap\.logs\/messages\.json$/i.test(e.name))
    let messagesSidecarText: string | undefined
    if (sideEntry) {
      if (sideEntry.uncompressedSize > 8 * 1024 * 1024) {
        throw new Error('消息日志 sidecar 超过 8 MiB 安全上限')
      }
      messagesSidecarText = stripBom((await readZipEntryBuffer(fh, sideEntry)).toString('utf8'))
    }

    const refs = listReferencedPackagedFiles(rawDoc)
    const extractedFiles = new Map<string, string>()
    if (refs.length > 0) {
      const dir = await mkdtemp(join(tmpdir(), 'dmapkg-open-'))
      tempState.dir = dir
      const byName = new Map(entries.map((e) => [e.name, e]))
      for (const rel of refs) {
        const entry = byName.get(rel)
        if (!entry) continue
        const target = resolveSafeExternalPath(dir, rel)
        if (!target) continue
        await extractZipEntryToFile(fh, filePath, entry, target)
        extractedFiles.set(rel, target)
      }
    }

    return await parseDmapDocument(rawDoc, {
      sourceFormat: 'dmapkg',
      baseDir: opts.baseDir ?? dirname(filePath),
      fileName: filePath,
      extractedFiles: refs.length > 0 ? extractedFiles : undefined,
      ...(tempState.dir ? { extractedDir: tempState.dir } : {}),
      ...(messagesSidecarText ? { messagesSidecarText } : {}),
    })
  } catch (err) {
    if (tempState.dir) await rm(tempState.dir, { recursive: true, force: true }).catch(() => {})
    throw err
  } finally {
    await fh.close().catch(() => {})
  }
}

function buildTileSpecFromDuckmap(
  ds: Extract<DuckMapDatasetRef, { kind: 'tile-archive' }>,
  layerName: string,
  reg?: RegisteredTileArchive,
): TileLayerSpec {
  const savedSublayers = Array.isArray(ds.sublayers) ? (ds.sublayers as VectorTileSublayer[]) : undefined
  const sublayers: VectorTileSublayer[] | undefined = ds.tileKind === 'vector'
    ? (reg
        ? vectorSublayersFromMetadata(reg.metadata).map((fresh) => {
            const matched = savedSublayers?.find((s) => s.id === fresh.id)
            return matched ? { ...fresh, visible: matched.visible, color: matched.color || fresh.color } : fresh
          })
        : (savedSublayers?.length
            ? savedSublayers
            : [{ id: layerName, visible: true, color: colorForSublayerId(layerName), geometryType: 'unknown' as const }]))
    : undefined

  return {
    provider: ds.provider as TileProvider,
    tileKind: ds.tileKind as TileKind,
    format: ds.format as TileFormat,
    token: reg?.token ?? '',
    archiveId: reg?.archiveId ?? '',
    urlTemplate: reg ? `/webgis/tiles/${reg.token}/{z}/{x}/{y}.${reg.metadata.format}` : '',
    tileSize: reg?.metadata.tileSize ?? ds.tileSize ?? 256,
    bounds: reg?.metadata.bounds ?? ds.bounds,
    minzoom: reg?.metadata.minzoom ?? ds.minzoom,
    maxzoom: reg?.metadata.maxzoom ?? ds.maxzoom,
    scheme: reg?.metadata.scheme ?? 'xyz',
    title: reg?.metadata.name ?? ds.title ?? layerName,
    attribution: reg?.metadata.attribution ?? ds.attribution,
    description: reg?.metadata.description ?? ds.description,
    opacity: ds.opacity ?? 1,
    sublayers,
    sourcePath: reg?.sourcePath ?? ds.path,
  }
}


/**
 * 还原图层重合统计（仅物化纯点图层；未物化大图层的 geojson 只是抽样，不按抽样虚报）。
 * 保存工程恢复期间绝不重新触发创建期自动聚合：是否聚合完全以持久化的 cluster 字段为准。
 *
 * Restore cluster statistics (materialized pure-point layers only; an unmaterialized large layer's geojson is only a sample).
 * Restoring a saved project never re-runs creation-time auto-clustering: the persisted cluster flag is authoritative.
 */
function restoreLayerClusterStats(layer: GisLayer): void {
  const fc = layer.geojson
  if (!fc || !layer.clusterTolerance || layer.materialized === false || !isPurePointCollection(fc)) return
  const whereAst = parseLayerWhere(layer.where)
  let feats = fc.features as Feature[]
  if (whereAst) {
    feats = feats.filter((f) => evaluateWhereExpr(whereAst, f.properties as Record<string, unknown> | null | undefined))
  }
  const stats = coincidentStatsOf({ ...fc, features: feats }, layer.clusterTolerance)
  if (stats) layer.clusterStats = { total: stats.total, coincident: stats.coincident }
}

export async function applyDmapProjectToState(
  parsed: ParsedDmapProject,
  state: WebgisState,
  sessionId: string | undefined,
  mode: RgisImportMode,
  deps: ApplyRgisDeps & {
    seqs: ApplyRgisDeps['seqs'] & { referenceSeq?: number }
    resolvedProjectPath?: string
  },
): Promise<ApplyRgisResult> {
  if (mode === 'replace') {
    for (const old of state.layers) {
      deps.dropLayerResources(old)
    }
    if (state.projectExtractedDir) {
      const oldExtractDir = state.projectExtractedDir
      state.projectExtractedDir = null
      const { rm: rmAsync } = await import('node:fs/promises')
      await rmAsync(oldExtractDir, { recursive: true, force: true }).catch(() => {})
    }
    state.dataset = null
    state.layers = []
    state.layerGroups = []
    state.pick = null
  }

  // 合并图组
  const existingGroupIds = new Set(state.layerGroups.map((g) => g.id))
  for (const g of parsed.layerGroups ?? []) {
    if (!existingGroupIds.has(g.id)) {
      state.layerGroups.push({ id: g.id, name: g.name, ...(g.collapsed ? { collapsed: true } : {}) })
      existingGroupIds.add(g.id)
    }
  }

  const allocId = (): string => {
    deps.seqs.importSeq += 1
    return `import_${deps.seqs.importSeq}`
  }

  const addedIds: string[] = []
  let totalFeatures = 0
  let overlayAdded = 0

  for (const item of parsed.layers) {
    const m = item.meta
    const ds = item.dataset

    if (ds.kind === 'tile-archive') {
      let reg: RegisteredTileArchive | undefined
      const tileSource = item.resolvedTilePath
      if (tileSource && existsSync(tileSource)) {
        try {
          reg = await registerTileArchive({ provider: ds.provider as TileProvider, sourcePath: tileSource })
        } catch (err) {
          parsed.notices.push(`瓦片图层「${m.name}」打开失败：${err instanceof Error ? err.message : String(err)}`)
        }
      } else {
        parsed.notices.push(`瓦片图层「${m.name}」来源文件不存在，已保留占位`)
      }
      const spec = buildTileSpecFromDuckmap(ds, m.name, reg)
      const tileLayer = makeTileLayer({
        id: allocId(),
        name: m.name,
        tile: spec,
        ...(ds.sourceGroup ? { sourceGroup: { id: ds.sourceGroup.id, fileName: ds.sourceGroup.fileName, format: ds.sourceGroup.format as FormatId } } : {}),
      })
      if (reg) attachTileLayerRef(spec.token, tileLayer.id)
      tileLayer.visible = m.visible
      if (m.groupId) tileLayer.groupId = m.groupId
      state.layers = appendLayer(state.layers, tileLayer)
      addedIds.push(tileLayer.id)
      continue
    }

    if (ds.kind === 'raster-service') {
      const layer = makeResultLayer({
        id: allocId(),
        name: m.name,
        geojson: { type: 'FeatureCollection', features: [] },
        source: 'project',
        color: m.color || '#3b82f6',
      })
      layer.mode = 'raster'
      layer.visible = m.visible
      layer.opacity = m.opacity ?? ds.opacity ?? 1
      const rasterKind = ds.serviceKind === 'wms' || ds.serviceKind === 'wmts' ? ds.serviceKind : 'xyz'
      layer.raster = {
        kind: rasterKind,
        url: ds.tiles[0] ?? '',
        ...(ds.tileSize ? { tileSize: ds.tileSize } : {}),
        ...(ds.opacity !== undefined ? { opacity: ds.opacity } : {}),
      }
      if (m.groupId) layer.groupId = m.groupId
      state.layers = appendLayer(state.layers, layer)
      addedIds.push(layer.id)
      continue
    }

    if (ds.kind === 'tile3d') {
      const layer = makeResultLayer({
        id: allocId(),
        name: m.name,
        geojson: { type: 'FeatureCollection', features: [] },
        source: 'project',
        color: m.color || '#3b82f6',
      })
      layer.mode = 'tile3d'
      layer.visible = m.visible
      const provider = ds.sourceType === 'local' || ds.sourceType === 'cesium-ion' || ds.sourceType === 'google'
        ? ds.sourceType
        : 'url'
      layer.tile3d = {
        provider,
        url: ds.url,
        ...(ds.opacity !== undefined ? { opacity: ds.opacity } : {}),
        ...(ds.pointSize !== undefined ? { pointSize: ds.pointSize } : {}),
        ...(ds.ionAssetId !== undefined ? { ionAssetId: ds.ionAssetId } : {}),
      }
      if (m.groupId) layer.groupId = m.groupId
      state.layers = appendLayer(state.layers, layer)
      addedIds.push(layer.id)
      continue
    }

    // 矢量图层（Plan A：延迟外部大数据文件在此直接加载并移交 duckTable 所有权，避免 parse 孤儿表与重复抽样）
    let appliedExternal: AppliedExternalVector | null = null
    if (item.deferredVectorSource) {
      appliedExternal = await loadExternalVectorForApply(
        item.deferredVectorSource.absPath,
        item.deferredVectorSource.layerName,
      )
      if (!appliedExternal && item.geojson.features.length === 0) {
        const displayPath = ds.kind === 'file' ? ds.path : ds.kind === 'db' ? (ds.packagedPath ?? ds.table) : item.deferredVectorSource.absPath
        parsed.notices.push(`图层「${m.name}」外部文件解析失败：${displayPath}`)
      }
    }
    const bigIngested = !appliedExternal && deps.ingestBig && item.geojson.features.length > 0
      ? await deps.ingestBig(item.geojson)
      : null
    let ownedDuckTable: string | undefined = appliedExternal?.duckTable ?? bigIngested?.duckTable
    try {
      const finalFc = appliedExternal ? appliedExternal.geojson : (bigIngested ? bigIngested.geojson : item.geojson)
      // 显式传入持久化的聚合开关（false 也要覆盖自动检测）：保存/另开工程不得把单一符号样式又自动聚合。
      // 旧文件未记录 cluster 时按 false 还原（自动检测只用于新建图层，不用于恢复用户已保存的样式）。
      // Pass the persisted cluster toggle explicitly (even false overrides auto-detection): reopening a saved project must not re-cluster
      // a single-symbol layer. Older files without cluster restore as false (auto-detection is creation-time only, never on project restore).
      const restoredCluster = typeof m.cluster === 'boolean' ? m.cluster : false
      const layer = makeResultLayer({
        id: allocId(),
        name: m.name,
        geojson: finalFc,
        source: 'project',
        color: m.color || '#3b82f6',
        cluster: restoredCluster,
        ...(appliedExternal?.duckTable
          ? {
              duckTable: appliedExternal.duckTable,
              ...(appliedExternal.duckGeom ? { duckGeom: appliedExternal.duckGeom } : {}),
              totalCount: appliedExternal.totalCount,
              ...(appliedExternal.families ? { families: appliedExternal.families } : {}),
              ...(appliedExternal.fullBbox ? { fullBbox: appliedExternal.fullBbox } : {}),
            }
          : {}),
      })
      if (appliedExternal?.duckTable) {
        layer.duckTable = appliedExternal.duckTable
        if (appliedExternal.duckGeom) layer.duckGeom = appliedExternal.duckGeom
        layer.totalCount = appliedExternal.totalCount
        layer.materialized = false
        if (!appliedExternal.families || appliedExternal.families.length <= 1) {
          layer.dataFormat = 'arrow'
        }
        if (appliedExternal.fullBbox) layer.bbox = appliedExternal.fullBbox
      } else if (bigIngested) {
        layer.duckTable = bigIngested.duckTable
        layer.duckGeom = bigIngested.duckGeom
        layer.totalCount = bigIngested.totalCount
        layer.materialized = false
        layer.dataFormat = 'arrow'
        if (bigIngested.fullBbox) layer.bbox = bigIngested.fullBbox
      } else {
        if (appliedExternal) {
          layer.totalCount = appliedExternal.totalCount
          layer.materialized = appliedExternal.materialized
          if (appliedExternal.fullBbox && !layer.bbox) layer.bbox = appliedExternal.fullBbox
        }
        if (m.totalCount !== undefined && m.totalCount > finalFc.features.length) {
          layer.totalCount = Math.max(layer.totalCount ?? 0, m.totalCount)
        }
        const dsTotal = ds.kind === 'db' ? ds.totalCount
          : ds.kind === 'file' ? ds.totalCount
            : ds.kind === 'memory-placeholder' ? ds.totalCount
              : undefined
        if (dsTotal !== undefined && dsTotal > (layer.totalCount ?? finalFc.features.length)) {
          layer.totalCount = dsTotal
        }
        if (ds.kind === 'memory-placeholder' && !layer.totalCount) layer.totalCount = 0
        if (m.bbox && !layer.bbox) layer.bbox = m.bbox
      }

      layer.visible = m.visible
      layer.mode = m.mode || 'points'
      if (m.modeParams) layer.modeParams = m.modeParams as GisLayer['modeParams']
      if (m.fillColor) layer.fillColor = m.fillColor
      if (m.pointRadius !== undefined) layer.pointRadius = m.pointRadius
      if (m.pointStrokeWidth !== undefined) layer.pointStrokeWidth = m.pointStrokeWidth
      if (m.opacity !== undefined) layer.opacity = m.opacity
      if (m.groupId) layer.groupId = m.groupId
      if (m.selectable !== undefined) layer.selectable = m.selectable
      if (m.showLegend !== undefined) layer.showLegend = m.showLegend
      if (m.zoomRange) layer.zoomRange = m.zoomRange
      if (m.clusterTolerance !== undefined) layer.clusterTolerance = m.clusterTolerance
      if (m.where) {
        const normalized = normalizeLayerWhere(m.where)
        if (normalized) layer.where = normalized
      }
      if (m.provenance) layer.provenance = m.provenance
      if (m.thematic) layer.thematic = m.thematic as unknown as ThematicSpec
      if (m.visualStyle) {
        const vs = sanitizeVisualStyle(m.visualStyle)
        if (vs) layer.visualStyle = vs
      }
      if (m.chartSymbol) {
        const cs = sanitizeChartSymbol(m.chartSymbol)
        if (cs) layer.chartSymbol = cs
      }
      restoreLayerClusterStats(layer)
      if (item.resolvedSourcePath) layer.sourcePath = item.resolvedSourcePath
      if (ds.kind === 'db') {
        const reload: LayerReloadSource = {
          kind: 'db',
          sourceId: ds.sourceId,
          table: ds.table,
          ...(ds.geometryColumn ? { geometryColumn: ds.geometryColumn } : {}),
          ...(ds.sridOverride !== undefined ? { sridOverride: ds.sridOverride } : {}),
        }
        layer.reload = reload
      }
      if ((ds.kind === 'inline' || ds.kind === 'file') && ds.sourceGroup) {
        layer.sourceGroup = {
          id: ds.sourceGroup.id,
          fileName: ds.sourceGroup.fileName,
          format: ds.sourceGroup.format as FormatId,
        }
      }

      state.layers = appendLayer(state.layers, layer)
      ownedDuckTable = undefined
      addedIds.push(layer.id)
      totalFeatures += layer.totalCount ?? layer.geojson.features.length
    } catch (err) {
      if (ownedDuckTable) {
        await getDuckDb().dropTable(ownedDuckTable).catch(() => {})
      }
      throw err
    }
  }

  // 合并叠加在线服务
  if (parsed.overlayServices && parsed.overlayServices.length > 0 && deps.servicesFile) {
    try {
      let existing = await readServices(deps.servicesFile)
      const before = existing.length
      for (const svc of parsed.overlayServices) {
        existing = upsertService(existing, svc)
      }
      overlayAdded = Math.max(0, existing.length - before)
      await writeServices(existing, deps.servicesFile)
    } catch {
      // 忽略服务列表合并失败
    }
  }

  // 还原底图
  if (mode === 'replace' && parsed.basemap && deps.seqs.basemapSeq !== undefined) {
    deps.seqs.basemapSeq += 1
    const bm = parsed.basemap
    const preset = BASE_MAPS.find((b) => b.id === bm.id)
    state.basemap = {
      seq: deps.seqs.basemapSeq,
      id: bm.id,
      name: bm.name ?? preset?.name,
      kind: bm.kind ?? (preset?.kind === 'style' ? 'style' : 'raster'),
      url: bm.url,
      labelUrl: bm.labelUrl,
      crs: (bm.crs ?? preset?.crs) as BaseMapCrs | undefined,
      tileSize: bm.tileSize ?? preset?.tileSize,
      source: 'project',
    }
  }

  // 还原视野
  if (parsed.viewport) {
    deps.seqs.navigateSeq += 1
    state.navigate = {
      id: deps.seqs.navigateSeq,
      lng: parsed.viewport.lng,
      lat: parsed.viewport.lat,
      ...(parsed.viewport.zoom !== undefined ? { zoom: parsed.viewport.zoom } : {}),
    }
  } else if (state.layers.length > 0) {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const l of state.layers) {
      const b = l.bbox ?? (l.geojson.features.length > 0 ? (turfBbox(l.geojson) as BBox) : null)
      if (!b || b.length < 4) continue
      minX = Math.min(minX, b[0])
      minY = Math.min(minY, b[1])
      maxX = Math.max(maxX, b[2])
      maxY = Math.max(maxY, b[3])
    }
    if (Number.isFinite(minX) && Number.isFinite(maxX)) {
      deps.seqs.navigateSeq += 1
      state.navigate = {
        id: deps.seqs.navigateSeq,
        lng: Number(((minX + maxX) / 2).toFixed(6)),
        lat: Number(((minY + maxY) / 2).toFixed(6)),
        zoom: 10,
      }
    }
  }

  // 记录会话项目元数据（v0.4：.dmapkg 只读打开，永不绑定原压缩包覆写；仅 .dmap 绑定路径）
  if (mode === 'replace') {
    state.mapName = parsed.projectName
    const boundPath = deps.resolvedProjectPath && isDmapFileName(deps.resolvedProjectPath)
      ? deps.resolvedProjectPath
      : null
    state.projectPath = boundPath
    state.projectFormat = boundPath ? 'dmap' : null
    state.projectDocState = parsed.projectDocState ?? null
    state.projectExtractedDir = parsed.extractedDir ?? null
    // 基线状态必须真实：外部路径只是“来源”，在绑定到工作区 maps/ 之前绝不显示为已保存
    state.autoSave = boundPath
      ? { status: 'external', externalPath: boundPath }
      : (state.layers.length > 0 ? { status: 'unsaved' } : null)
  }

  if (parsed.session && deps.seqs.referenceSeq !== undefined) {
    const prompt = buildSessionReferencePrompt(
      { sessionId: parsed.session.id, sessionName: parsed.session.name, savedAt: parsed.savedAt },
      sessionId,
      deps.seqs.referenceSeq + 1,
      deps.locale ?? 'zh',
    )
    if (prompt) {
      deps.seqs.referenceSeq += 1
      state.referencePrompt = prompt
    }
  }

  deps.bumpActivateGis?.(sessionId)

  return {
    projectName: parsed.projectName,
    mapName: parsed.projectName,
    mode,
    layerIds: addedIds,
    layerCount: addedIds.length,
    totalFeatures,
    overlayAdded,
    notices: parsed.notices,
    message: `已导入地图「${parsed.projectName}」（${addedIds.length} 个图层，${totalFeatures.toLocaleString()} 个要素）`,
  }
}
