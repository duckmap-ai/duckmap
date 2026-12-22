/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 地图出图「版式/图例/比例尺」纯逻辑：无 DOM，可 node 单测。
 * 实际 canvas 绘制在 map-export / legend-draw 里按这里算出的几何与展示行进行。
 * 本模块不得运行时 import 任何 i18n/locale 值（node 单测直接 import）；本地化文案以
 * 可选 `t` 函数参数注入，缺省保持中文原样（tests 锁定该默认值）。
 *
 * Pure layout/legend/scale logic for map export: no DOM access, unit-testable under Node.
 * Canvas drawing lives in map-export / legend-draw using the geometry and display rows computed here.
 * This module must not import any i18n/locale values at runtime; localized copy is injected via the
 * optional `t` function parameter, defaulting to the original Chinese strings.
 */
import type { WebgisT } from './webgis-i18n.js'
import {
  legendOverflowRow,
  legendSymbolGap,
  legendSymbolWidth,
  type LegendDisplayRow,
  type LegendGroup,
} from './legend-model.js'

/** 一个排版矩形。 / A layout rectangle. */
export interface LayoutRect { x: number; y: number; w: number; h: number }

/** 指北针外轮廓点集（中心 cx,cy；size=总高度一半），画 fill 后即得箭头。 / North-arrow outline points (center cx,cy; size = half the total height); filling them yields the arrow. */
export function northArrowPath(cx: number, cy: number, size: number): Array<[number, number]> {
  const s = size
  return [
    [cx, cy - s],
    [cx + s * 0.34, cy - s * 0.2],
    [cx + s * 0.24, cy + s * 0.08],
    [cx + s * 0.46, cy + s * 0.6],
    [cx, cy + s * 0.32],
    [cx - s * 0.46, cy + s * 0.6],
    [cx - s * 0.24, cy + s * 0.08],
    [cx - s * 0.34, cy - s * 0.2],
  ]
}

/** 米数 → 刻度标签（<1000 m 用 m，否则 km）。 / Meters -> scale label (use m below 1000, otherwise km). */
export function formatMeters(meters: number): string {
  if (meters >= 1000) {
    const km = meters / 1000
    return `${km % 1 === 0 ? String(km) : km.toFixed(1)} km`
  }
  return `${Math.round(meters)} m`
}

/**
 * 比例尺单段：挑一个「刚好装得下、又接近 35% 带宽」的圆整米数（1/2/5×10^k）。
 * 返回 meters 及换算像素，供绘制与标签。
 *
 * One scale-bar segment: pick a round meter value (1/2/5 x 10^k) that fits and stays near 35% of the available width.
 * Returns the meter value plus the corresponding pixel length for drawing and labeling.
 */
export function scalebarBar(
  metersPerPixel: number,
  maxWidthPx: number,
  fraction = 0.35,
): { meters: number; pixels: number; label: string } {
  const safe = Math.max(0.001, metersPerPixel)
  const targetM = Math.max(1, maxWidthPx * fraction * safe)
  const maxM = maxWidthPx * safe
  const e = Math.floor(Math.log10(targetM))
  for (const d of [5, 2, 1]) {
    const cand = d * 10 ** e
    if (cand <= maxM) {
      const pixels = cand / safe
      return { meters: cand, pixels, label: formatMeters(cand) }
    }
  }
  const cand = 10 ** (e - 1)
  return { meters: cand, pixels: cand / safe, label: formatMeters(cand) }
}

/** 导出文件名：清洗非法字符，空标题兜底，追加日期。 / Export filename: strip illegal characters, fall back when the title is empty, and append the date. */
export function exportFilename(title: string | undefined, now: Date = new Date()): string {
  const date = now.toISOString().slice(0, 10)
  const base = (title ?? '')
    .replace(/[\x00-\x1f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  const name = base === '' ? 'webgis-map' : base
  return `${name}-${date}.png`
}

/* ---------------- 纸张 / 方向 / 分辨率 / 布局样式 / Paper, orientation, resolution & layout styles ---------------- */

export type ExportPaperId =
  | 'window' | 'letter' | 'legal' | 'tabloid' | 'A5' | 'A4' | 'A3' | 'A2' | 'A1' | 'A0' | 'fhd' | 'uhd'
export type ExportOrientation = 'portrait' | 'landscape'
export type ExportLayoutStyle = 'classic' | 'editorial' | 'mapRight' | 'mapLeft'

export const EXPORT_LAYOUT_STYLES: readonly ExportLayoutStyle[] = ['classic', 'editorial', 'mapRight', 'mapLeft']
export const EXPORT_DPIS: readonly number[] = [96, 150, 300]
/** 输出画布单边上限：超过后按比例缩小（A0、A1 在 300 DPI 下会超过）。 / Maximum output canvas dimension per side; larger sizes are scaled down proportionally. */
export const MAX_EXPORT_PX = 8192

export interface ExportPaperDef {
  id: ExportPaperId
  /** window=跟随地图窗口；paper=纸张（毫米，可选方向）；screen=屏幕尺寸（像素，固定横向）。 */
  group: 'window' | 'paper' | 'screen'
  /** 纸张为毫米（短边、长边），屏幕为像素（宽、高），跟随窗口时为 0。 */
  w: number
  h: number
}

export const EXPORT_PAPERS: ReadonlyArray<ExportPaperDef> = [
  { id: 'window', group: 'window', w: 0, h: 0 },
  { id: 'letter', group: 'paper', w: 216, h: 279 },
  { id: 'legal', group: 'paper', w: 216, h: 356 },
  { id: 'tabloid', group: 'paper', w: 279, h: 432 },
  { id: 'A5', group: 'paper', w: 148, h: 210 },
  { id: 'A4', group: 'paper', w: 210, h: 297 },
  { id: 'A3', group: 'paper', w: 297, h: 420 },
  { id: 'A2', group: 'paper', w: 420, h: 594 },
  { id: 'A1', group: 'paper', w: 594, h: 841 },
  { id: 'A0', group: 'paper', w: 841, h: 1189 },
  { id: 'fhd', group: 'screen', w: 1920, h: 1080 },
  { id: 'uhd', group: 'screen', w: 3840, h: 2160 },
]

export function exportPaperOf(id: string): ExportPaperDef {
  return EXPORT_PAPERS.find((p) => p.id === id) ?? EXPORT_PAPERS[0]!
}

/** 只有纸张可以选方向；跟随窗口随地图窗口，屏幕尺寸固定横向。 / Only paper sizes support orientation. */
export function paperSupportsOrientation(id: string): boolean {
  return exportPaperOf(id).group === 'paper'
}

/** 把任意输入（界面、AI 工具参数）收敛成合法的纸张 / 方向 / 分辨率 / 样式。 / Normalize paper/orientation/DPI/style inputs. */
export function normalizeExportPaper(v: unknown): ExportPaperId {
  return typeof v === 'string' && EXPORT_PAPERS.some((p) => p.id === v) ? (v as ExportPaperId) : 'A4'
}

export function normalizeExportOrientation(v: unknown): ExportOrientation {
  return v === 'landscape' ? 'landscape' : 'portrait'
}

export function normalizeExportDpi(v: unknown): number {
  return typeof v === 'number' && EXPORT_DPIS.includes(v) ? v : 150
}

export function normalizeExportLayoutStyle(v: unknown): ExportLayoutStyle {
  return typeof v === 'string' && (EXPORT_LAYOUT_STYLES as readonly string[]).includes(v) ? (v as ExportLayoutStyle) : 'classic'
}

/**
 * 输出像素：纸张按「毫米 / 25.4 × DPI」换算，方向决定长短边；屏幕尺寸固定；跟随窗口取地图窗口大小。
 * 任一边超过 MAX_EXPORT_PX 时等比缩小。
 *
 * Output pixel size: paper converts mm / 25.4 * DPI with orientation choosing the long/short edges; screen sizes are fixed; window-follow uses the map window size.
 * Scales down proportionally when either side exceeds MAX_EXPORT_PX.
 */
export function exportOutputSize(
  paperId: string,
  orientation: ExportOrientation,
  dpi: number,
  windowSize: { w: number; h: number },
): { w: number; h: number } {
  const paper = exportPaperOf(paperId)
  let w: number
  let h: number
  if (paper.group === 'window') {
    w = Math.max(1, Math.round(windowSize.w))
    h = Math.max(1, Math.round(windowSize.h))
  } else if (paper.group === 'screen') {
    w = paper.w
    h = paper.h
  } else {
    const long = Math.round((Math.max(paper.w, paper.h) / 25.4) * dpi)
    const short = Math.round((Math.min(paper.w, paper.h) / 25.4) * dpi)
    w = orientation === 'landscape' ? long : short
    h = orientation === 'landscape' ? short : long
  }
  const k = Math.max(w, h) / MAX_EXPORT_PX
  if (k > 1) {
    w = Math.floor(w / k)
    h = Math.floor(h / k)
  }
  return { w, h }
}

/* ---------------- 比例尺纯函数 / Scale-bar pure functions ---------------- */

/** WGS-84 赤道周长（米），与 MapLibre 内部使用一致。 / WGS-84 equatorial circumference in meters (same as MapLibre). */
export const EARTH_CIRCUMFERENCE_M = 40075016.68557849
/** MapLibre GL JS 世界瓦片尺寸（CSS px，固定 512，不随 256px 栅格瓦片服务变化）。 / MapLibre world tile size in CSS px (always 512). */
export const MAPLIBRE_TILE_SIZE = 512

/** 纬度 latDeg、缩放 zoom 下每 CSS 像素代表的米数。 / Meters per CSS pixel at the given latitude and zoom. */
export function metersPerCssPixel(latDeg: number, zoom: number): number {
  const latRad = (latDeg * Math.PI) / 180
  return (EARTH_CIRCUMFERENCE_M * Math.cos(latRad)) / (MAPLIBRE_TILE_SIZE * 2 ** zoom)
}

/** 排版地图矩形对实际光栅的 cover 缩放 s：每 1 个光栅像素铺成 s 个输出像素。 / Cover scale s: output pixels per raster pixel. */
export function rasterCoverScale(mapRectW: number, mapRectH: number, rasterW: number, rasterH: number): number {
  const rw = Math.max(1, rasterW)
  const rh = Math.max(1, rasterH)
  return Math.max(mapRectW / rw, mapRectH / rh)
}

/**
 * 每个输出像素代表的米数：
 *   mPerOut = (40075016.68557849 * cos(lat°) / (512 * 2^zoom)) / dpr / max(mapW/rasterW, mapH/rasterH)
 * 旧实现使用 256px 瓦片系数（156543.03392）并把 s 乘反，误差恒为 2*s²。
 *
 * Meters per output pixel. The legacy implementation used the 256px tile factor and multiplied by s instead of dividing, off by 2*s^2.
 */
export function exportMetersPerOutputPixel(args: {
  latDeg: number
  zoom: number
  dpr: number
  mapRectW: number
  mapRectH: number
  rasterW: number
  rasterH: number
}): number {
  const dpr = Number.isFinite(args.dpr) && args.dpr > 0 ? args.dpr : 1
  const s = rasterCoverScale(args.mapRectW, args.mapRectH, args.rasterW, args.rasterH)
  return metersPerCssPixel(args.latDeg, args.zoom) / dpr / Math.max(1e-9, s)
}

/* ---------------- 文字估算与图例辅助 / Text estimate & legend helpers ---------------- */

/** 文字宽度估算（纯逻辑模块里没有 canvas）：中日韩字符按 1 个字号宽，其余按 0.58。 / Text width estimate (no canvas): CJK chars count as one em, others 0.58 em. */
export function estimateTextWidth(text: string, fontPx: number): number {
  let units = 0
  for (const ch of text) units += ch.charCodeAt(0) > 0x2e7f ? 1 : 0.58
  return units * fontPx
}

/** 展示行文本（含注记）宽度估算；entry 额外包含符号与间距。 / Estimated display-row width (text + note; entry includes symbol + gap). */
export function legendRowWidth(row: LegendDisplayRow, fs: number): number {
  const text = row.kind === 'overflow' ? row.text : (row.text + (row.note ? ` ${row.note}` : ''))
  const textW = Math.round(estimateTextWidth(text, fs))
  if (row.kind === 'entry') return legendSymbolWidth(fs) + legendSymbolGap(fs) + textW
  return textW
}

export interface PageLayoutOpts {
  style: ExportLayoutStyle
  title?: string
  subtitle?: string
  legend?: boolean
  north?: boolean
  scale?: boolean
  note?: string
  /** 定位器（缩小范围的概览图）；只有社论样式会摆放。 / Locator (overview map); only the editorial layout places it. */
  locator?: boolean
}

export interface LegendRowLayout extends LayoutRect {
  /** 输入 rows 的下标；overflow 行为 -1。 / Index into the input rows; -1 for the overflow row. */
  rowIndex: number
  kind: LegendDisplayRow['kind']
}

export interface RampStepLayout extends LayoutRect {
  fill: string
  stroke: string
  /** 刻度文字（组标题）。 / Tick label (group title). */
  text?: string
  /** 刻度文字矩形（位于色块下方）。 / Tick label rectangle (below the color chip). */
  label: LayoutRect
}

export interface PageLayout {
  style: ExportLayoutStyle
  margin: number
  /** 正文字号（像素），标题、副标题、注记按它的倍数取。 / Body font size in pixels. */
  fontPx: number
  map: LayoutRect
  title?: LayoutRect
  subtitle?: LayoutRect
  rule?: LayoutRect
  /** 经典样式底部放图例 / 比例尺 / 注记的方框。 / Classic-style bottom box for legend / scale / note. */
  infoBox?: LayoutRect
  legend?: {
    box: LayoutRect
    /** 实际显示的行（末尾可能追加 overflow 行）。 / Rows actually drawn (may end with an overflow row). */
    rows: LegendDisplayRow[]
    layouts: LegendRowLayout[]
    numbered: boolean
    hiddenCount: number
    compact: boolean
  }
  /** 模块化色带：每组一格。 / Modular color ramp: one step per group. */
  ramp?: { box: LayoutRect; steps: RampStepLayout[] }
  north?: LayoutRect
  scale?: LayoutRect
  note?: LayoutRect & { align: 'left' | 'right' }
  locator?: { box: LayoutRect; extent: LayoutRect }
}

interface FlowPos { line: number; x: number; w: number }

function simulateFlow(rows: readonly LegendDisplayRow[], zoneW: number, fs: number): { lines: number; positions: FlowPos[]; usedW: number } {
  const positions: FlowPos[] = []
  let line = 0
  let x = 0
  let maxX = 0
  for (const row of rows) {
    const rw = Math.min(zoneW, Math.max(1, legendRowWidth(row, fs)))
    if (x > 0 && x + rw > zoneW) {
      line += 1
      x = 0
    }
    positions.push({ line, x, w: rw })
    x += rw
    if (x > maxX) maxX = x
  }
  return { lines: positions.length > 0 ? line + 1 : 0, positions, usedW: maxX }
}

type StackResult = { rows: LegendDisplayRow[]; hiddenCount: number; lineH: number; compact: boolean; visibleCount: number }

/**
 * 竖向图例（editorial / modular）的通用截断：正常 → 紧凑 → 预留 overflow 行。
 * Shared vertical legend fitting: normal → compact → explicit overflow row.
 */
function fitVerticalRows(rows: readonly LegendDisplayRow[], availH: number, rowH: number, compactRowH: number, t?: WebgisT): StackResult {
  if (rows.length === 0) return { rows: [], hiddenCount: 0, lineH: rowH, compact: false, visibleCount: 0 }
  const fitNormal = Math.floor(availH / rowH)
  if (rows.length <= fitNormal) {
    return { rows: [...rows], hiddenCount: 0, lineH: rowH, compact: false, visibleCount: rows.length }
  }
  const fitCompact = Math.floor(availH / compactRowH)
  if (rows.length <= fitCompact) {
    return { rows: [...rows], hiddenCount: 0, lineH: compactRowH, compact: true, visibleCount: rows.length }
  }
  if (fitCompact <= 0) {
    if (availH >= 1) {
      return {
        rows: [legendOverflowRow(rows.length, t)],
        hiddenCount: rows.length,
        lineH: Math.min(compactRowH, availH),
        compact: true,
        visibleCount: 0,
      }
    }
    return { rows: [], hiddenCount: rows.length, lineH: compactRowH, compact: true, visibleCount: 0 }
  }
  const kept = Math.max(0, fitCompact - 1)
  const shown = [...rows.slice(0, kept), legendOverflowRow(rows.length - kept, t)]
  return { rows: shown, hiddenCount: rows.length - kept, lineH: compactRowH, compact: true, visibleCount: kept }
}

function layoutStack(
  box: LayoutRect,
  rows: readonly LegendDisplayRow[],
  lineH: number,
  startY: number,
  rowIndexBase = 0,
): LegendRowLayout[] {
  return rows.map((row, i) => ({
    x: box.x,
    y: startY + i * lineH,
    w: box.w,
    h: lineH,
    rowIndex: row.kind === 'overflow' ? -1 : rowIndexBase + i,
    kind: row.kind,
  }))
}

interface GroupRep { id: string; label: string; fill: string; stroke: string }

function groupRepsFromRows(rows: readonly LegendDisplayRow[]): GroupRep[] {
  const order: string[] = []
  const acc = new Map<string, { label?: string; fill?: string; stroke?: string; hasEntry: boolean }>()
  for (const row of rows) {
    if (row.kind === 'overflow') continue
    if (!acc.has(row.groupId)) {
      acc.set(row.groupId, { hasEntry: false })
      order.push(row.groupId)
    }
    const item = acc.get(row.groupId)!
    if (row.kind === 'header' && item.label == null) item.label = row.text
    if (row.kind === 'entry') {
      item.hasEntry = true
      if (item.label == null) item.label = row.text
      if (item.fill == null) {
        const sym = row.symbol
        if (sym.kind === 'fill') { item.fill = sym.fill; item.stroke = sym.stroke ?? sym.fill }
        else if (sym.kind === 'circle') { item.fill = sym.fill; item.stroke = sym.stroke ?? sym.fill }
        else if (sym.kind === 'line') { item.fill = sym.stroke; item.stroke = sym.stroke }
        else if (sym.kind === 'gradient') {
          const mid = sym.colors[Math.floor(sym.colors.length / 2)] ?? '#94a3b8'
          item.fill = mid
          item.stroke = sym.stroke ?? mid
        } else if (sym.kind === 'chart') {
          const c = sym.chart.series[0]?.color ?? '#94a3b8'
          item.fill = c
          item.stroke = c
        } else {
          item.fill = sym.fallbackFill
          item.stroke = sym.fallbackStroke ?? sym.fallbackFill
        }
      }
    }
  }
  return order
    .filter((id) => acc.get(id)!.hasEntry && acc.get(id)!.fill != null)
    .map((id) => {
      const a = acc.get(id)!
      return { id, label: a.label ?? id, fill: a.fill!, stroke: a.stroke ?? a.fill! }
    })
}

/** 供测试/外部按需从模型取色带代表（不参与布局）。 / Exported helper used by tests. */
export function rampRepsFromLegendGroups(groups: readonly LegendGroup[]): GroupRep[] {
  const rows: LegendDisplayRow[] = []
  for (const g of groups) {
    if (g.showTitle) rows.push({ kind: 'header', groupId: g.id, text: g.title, ...(g.note ? { note: g.note } : {}) })
    for (const e of g.entries) {
      rows.push({
        kind: 'entry', groupId: g.id, entryId: e.id, layerId: e.layerId, role: e.role,
        text: e.label, symbol: e.symbol,
      })
    }
  }
  return groupRepsFromRows(rows)
}

/**
 * 按布局样式把地图、标题、副标题、图例、色带、指北针、比例尺、注记、定位器摆进画布。
 * 图例永不静默截断：先紧凑行高、再换行，仍放不下时以「另有 N 项未显示」行收尾。
 *
 * Lay out map, title, subtitle, legend, ramp, north arrow, scale bar, note, and locator.
 * Legend rows are never silently dropped: compact rows, wrap, then an explicit overflow row.
 */
export function layoutPage(
  w: number,
  h: number,
  rows: readonly LegendDisplayRow[],
  opts: PageLayoutOpts,
  t?: WebgisT,
): PageLayout {
  const short = Math.max(1, Math.min(w, h))
  const fs = Math.max(10, Math.round(short * 0.02))
  const m = Math.max(8, Math.round(short * 0.03))
  const gap = Math.round(fs * 0.8)
  const rowH = Math.round(fs * 1.6)
  const compactRowH = Math.max(10, Math.round(fs * 1.28))
  const pad = Math.round(fs * 0.7)
  const out: PageLayout = { style: opts.style, margin: m, fontPx: fs, map: { x: m, y: m, w: w - 2 * m, h: h - 2 * m } }
  if (w <= 0 || h <= 0) return out
  const R = (x: number, y: number, rw: number, rh: number): LayoutRect => ({ x, y, w: Math.max(0, rw), h: Math.max(0, rh) })
  const wantLegend = opts.legend !== false && rows.length > 0

  const hasTitle = Boolean(opts.title)
  const hasSub = Boolean(opts.subtitle)
  const bigTitle = opts.style === 'editorial'
  const titleH = hasTitle ? Math.round(fs * (bigTitle ? 2.6 : 1.9)) : 0
  const subH = hasSub ? Math.round(fs * 1.35) : 0
  const headerH = titleH + subH + (hasTitle || hasSub ? gap : 0)
  if (hasTitle) out.title = R(m, m, w - 2 * m, titleH)
  if (hasSub) out.subtitle = R(m, m + titleH, w - 2 * m, subH)
  const headerBottom = m + headerH

  const noteH = opts.note ? Math.round(fs * 1.2) : 0
  const northSize = Math.round(fs * 1.5)
  const northIn = (map: LayoutRect): LayoutRect =>
    R(map.x + map.w - northSize - gap, map.y + gap, northSize, Math.round(northSize * 1.3))

  if (opts.style === 'classic') {
    const boxW = w - 2 * m
    const noteW = opts.note ? Math.round(estimateTextWidth(opts.note, Math.round(fs * 0.9))) : 0
    const scaleReserve = opts.scale ? Math.round(fs * 7) : 0
    const metaBudgetRaw = (noteW > 0 ? noteW + gap : 0) + (scaleReserve > 0 ? scaleReserve + gap : 0)
    const metaBudget = Math.min(Math.round(boxW * 0.45), metaBudgetRaw)
    const zoneW = wantLegend ? Math.max(Math.round(fs * 8), boxW - pad * 2 - metaBudget) : 0

    let stack: StackResult | null = null
    let flowPositions: FlowPos[] = []
    if (wantLegend) {
      const mapMinH = Math.min(Math.round(h * 0.35), Math.max(0, h - 2 * m - headerH - gap))
      const capByMap = h - m - headerH - gap - mapMinH
      const maxInfoH = Math.max(pad * 2 + compactRowH, Math.min(Math.round(h * 0.42), capByMap))
      const normalSim = simulateFlow(rows, zoneW, fs)
      const normalNeededH = pad * 2 + normalSim.lines * rowH
      if (normalNeededH <= maxInfoH) {
        stack = { rows: [...rows], hiddenCount: 0, lineH: rowH, compact: false, visibleCount: rows.length }
        flowPositions = normalSim.positions
      } else {
        const maxLinesCompact = Math.max(1, Math.floor((maxInfoH - pad * 2) / compactRowH))
        const compactSim = simulateFlow(rows, zoneW, fs)
        if (pad * 2 + compactSim.lines * compactRowH <= maxInfoH) {
          stack = { rows: [...rows], hiddenCount: 0, lineH: compactRowH, compact: true, visibleCount: rows.length }
          flowPositions = compactSim.positions
        } else {
          let kept = 0
          let bestSim: { lines: number; positions: FlowPos[]; usedW: number } | null = null
          for (let k = rows.length - 1; k >= 0; k--) {
            const cand: LegendDisplayRow[] = [...rows.slice(0, k), legendOverflowRow(rows.length - k, t)]
            const sim = simulateFlow(cand, zoneW, fs)
            if (sim.lines <= maxLinesCompact) {
              kept = k
              bestSim = sim
              break
            }
          }
          if (!bestSim) {
            kept = 0
            bestSim = simulateFlow([legendOverflowRow(rows.length, t)], zoneW, fs)
          }
          stack = {
            rows: [...rows.slice(0, kept), legendOverflowRow(rows.length - kept, t)],
            hiddenCount: rows.length - kept,
            lineH: compactRowH,
            compact: true,
            visibleCount: kept,
          }
          flowPositions = bestSim.positions
        }
      }
    }

    const linesUsed = flowPositions.reduce((mx, p) => Math.max(mx, p.line), 0) + 1
    const infoH = stack && stack.rows.length > 0
      ? pad * 2 + linesUsed * stack.lineH
      : (opts.scale || opts.note ? pad * 2 + rowH : 0)
    out.map = R(m, headerBottom, boxW, h - m - infoH - (infoH > 0 ? gap : 0) - headerBottom)
    if (hasTitle || hasSub) out.rule = R(m, headerBottom - Math.round(gap * 0.5), boxW, Math.max(2, Math.round(fs * 0.06)))
    if (opts.north) out.north = northIn(out.map)
    if (infoH > 0) {
      const box = R(m, h - m - infoH, boxW, infoH)
      out.infoBox = box
      const metaRight = box.x + box.w - pad
      const finalNoteW = opts.note ? Math.min(noteW, Math.max(0, Math.round((box.w - 2 * pad) * 0.45))) : 0
      if (opts.note) {
        out.note = {
          ...R(metaRight - finalNoteW, box.y + (box.h - noteH) / 2, finalNoteW, noteH),
          align: 'right',
        }
      }
      const metaLeft = out.note ? out.note.x - gap : metaRight
      if (opts.scale) {
        const zoneRight = box.x + pad + zoneW
        const available = metaLeft - gap - zoneRight
        const scaleW = wantLegend
          ? Math.max(Math.round(fs * 3), Math.min(scaleReserve, Math.max(0, available)))
          : Math.max(Math.round(fs * 3), Math.min(scaleReserve, available))
        out.scale = R(metaLeft - scaleW, box.y + (box.h - rowH) / 2, scaleW, rowH)
      }
      if (stack) {
        const lineH = stack.lineH
        const layouts: LegendRowLayout[] = stack.rows.map((row, i) => {
          const pos = flowPositions[i] ?? { line: 0, x: 0, w: zoneW }
          const x = box.x + pad + pos.x
          const maxW = Math.max(0, Math.min(zoneRightOf(box, pad, zoneW) - x, pos.w))
          return {
            x,
            y: box.y + pad + pos.line * lineH,
            w: maxW,
            h: lineH,
            rowIndex: row.kind === 'overflow' ? -1 : i,
            kind: row.kind,
          }
        })
        out.legend = {
          box,
          rows: stack.rows,
          layouts,
          numbered: false,
          hiddenCount: stack.hiddenCount,
          compact: stack.compact,
        }
      }
    }
    return out
  }

  if (opts.style === 'editorial') {
    const colW = Math.round(w * 0.3)
    const colX = w - m - colW
    out.map = R(m, headerBottom, colX - gap - m, h - m - headerBottom)
    if (hasTitle || hasSub) out.rule = R(m, headerBottom - Math.round(gap * 0.5), w - 2 * m, Math.max(3, Math.round(fs * 0.14)))
    if (opts.north) {
      const nh = Math.round(northSize * 1.3)
      out.north = R(out.map.x + gap, out.map.y + out.map.h - gap - nh, northSize, nh)
    }
    if (opts.note) out.note = { ...R(colX, h - m - noteH, colW, noteH), align: 'left' }
    if (opts.scale) out.scale = R(colX, h - m - noteH - (noteH > 0 ? gap : 0) - rowH, colW, rowH)
    let cursor = headerBottom
    if (opts.locator) {
      const lh = Math.round(colW * 0.75)
      out.locator = {
        box: R(colX, cursor, colW, lh),
        extent: R(colX + colW * 0.4375, cursor + lh * 0.4375, colW * 0.125, lh * 0.125),
      }
      cursor += lh + gap
    }
    if (wantLegend) {
      const bottom = out.scale ? out.scale.y - gap : out.note ? out.note.y - gap : h - m
      const availH = Math.max(0, bottom - cursor)
      const stack = fitVerticalRows(rows, availH, rowH, compactRowH, t)
      if (stack.rows.length > 0) {
        const boxH = Math.min(availH, stack.rows.length * stack.lineH)
        const box = R(colX, cursor, colW, boxH)
        const layouts = layoutStack(box, stack.rows, stack.lineH, cursor)
        layouts.forEach((l, i) => { l.h = Math.max(0, Math.min(stack.lineH, cursor + boxH - l.y)); if (stack.rows[i]?.kind === 'overflow') l.rowIndex = -1 })
        out.legend = {
          box,
          rows: stack.rows,
          layouts,
          numbered: false,
          hiddenCount: stack.hiddenCount,
          compact: stack.compact,
        }
      }
    }
    return out
  }

  // 模块化-右图 / 模块化-左图
  const mapLeft = opts.style === 'mapLeft'
  const mapTop = mapLeft ? headerBottom : m
  out.map = mapLeft
    ? R(m, mapTop, Math.round(w * 0.58) - m, h - m - (noteH > 0 ? noteH + gap : 0) - mapTop)
    : R(Math.round(w * 0.42), mapTop, w - m - Math.round(w * 0.42), h - m - (noteH > 0 ? noteH + gap : 0) - mapTop)
  const sideX = mapLeft ? Math.round(w * 0.68) : m
  const sideW = mapLeft ? w - m - sideX : out.map.x - gap - m
  const headerW = (mapLeft ? sideX : out.map.x) - gap - m
  if (out.title) out.title.w = Math.max(0, Math.min(out.title.w, headerW))
  if (out.subtitle) out.subtitle.w = Math.max(0, Math.min(out.subtitle.w, headerW))
  if (opts.north) out.north = northIn(out.map)
  if (opts.note) out.note = { ...R(out.map.x, h - m - noteH, out.map.w, noteH), align: mapLeft ? 'left' : 'right' }
  const scaleH = Math.round(fs * 2.6)
  if (opts.scale) out.scale = R(sideX, h - m - scaleH, Math.min(sideW, fs * 8), scaleH)

  const reps = wantLegend ? groupRepsFromRows(rows) : []
  const rampH = Math.round(fs * 2.6)
  const rampTop = h - m - (opts.scale ? scaleH + gap : 0) - (wantLegend && reps.length > 0 ? rampH : 0)
  if (wantLegend && reps.length > 0) {
    const stepGap = Math.round(fs * 0.2)
    const stepW = Math.max(1, (sideW - stepGap * (reps.length - 1)) / reps.length)
    const barH = Math.round(fs * 1.1)
    const steps: RampStepLayout[] = reps.map((rep, i) => {
      const x = sideX + i * (stepW + stepGap)
      return {
        ...R(x, rampTop, stepW, barH),
        fill: rep.fill,
        stroke: rep.stroke,
        text: rep.label,
        label: R(x - stepGap / 2, rampTop + barH + Math.round(fs * 0.25), stepW + stepGap, Math.round(fs * 1.1)),
      }
    })
    out.ramp = { box: R(sideX, rampTop, sideW, rampH), steps }
  }

  if (wantLegend) {
    const capH = Math.round(fs * 1.5)
    const panelTop = headerBottom
    const panelW = sideW
    const availH = Math.max(0, rampTop - gap - panelTop - pad * 2 - capH)
    const stack = fitVerticalRows(rows, availH, rowH, compactRowH, t)
    if (stack.rows.length > 0) {
      const innerBox = R(sideX + pad, panelTop + pad + capH, Math.max(0, panelW - pad * 2), 0)
      const boxH = pad * 2 + capH + stack.rows.length * stack.lineH
      const box = R(sideX, panelTop, panelW, boxH)
      const layouts = layoutStack(innerBox, stack.rows, stack.lineH, innerBox.y)
      layouts.forEach((l, i) => { if (stack.rows[i]?.kind === 'overflow') l.rowIndex = -1 })
      out.legend = {
        box,
        rows: stack.rows,
        layouts,
        numbered: true,
        hiddenCount: stack.hiddenCount,
        compact: stack.compact,
      }
    }
  }
  return out
}

function zoneRightOf(box: LayoutRect, pad: number, zoneW: number): number {
  return box.x + pad + zoneW
}
