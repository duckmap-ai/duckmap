/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 对比图导出（卷帘 + 并排双屏）：
 * - 纯几何与图例去重合并逻辑（无 DOM，支持 Node 单测）
 * - 双画布合成（含 preserveDrawingBuffer 的 MapLibre + interleaved/非 interleaved Deck.gl 同容器画布）
 * - 复用 export-layout / map-export / legend-draw 输出快速 PNG、剪贴板复制与完整排版图。
 *
 * Compare image export (swipe + side-by-side):
 * - Pure compositing geometry & deduped legend merge (no DOM, unit-testable under Node)
 * - Dual-canvas composition (MapLibre + interleaved and non-interleaved Deck.gl sibling canvases)
 * - Reuses export-layout / map-export / legend-draw for quick PNG, clipboard copy, and layout exports.
 */
import type { Map as MapLibreMap } from 'maplibre-gl'
import {
  clampComparePct,
  effectiveCompareSyncView,
  type CompareCaptureSide,
  type CompareExportRequest,
  type CompareMode,
} from './compare-logic.js'
import {
  exportFilename,
  exportMetersPerOutputPixel,
  exportOutputSize,
  layoutPage,
  type LayoutRect,
} from './export-layout.js'
import { buildLegendModel, legendDisplayRows, type LegendCorner, type LegendDisplayRow, type LegendSource } from './legend-model.js'
import { drawLegendOverlayOnCanvas } from './legend-draw.js'
import { captureMapRaster, composeExportImage } from './map-export.js'
import { copyCanvasToClipboard, downloadCanvasBlob } from './quick-export.js'
import type { WebgisT } from './webgis-i18n.js'

const SANS = '"PingFang SC", "Microsoft YaHei", system-ui, sans-serif'

export interface SwipeCompositeLayout {
  outW: number
  outH: number
  splitPct: number
  splitX: number
  leftClip: LayoutRect
  rightClip: LayoutRect
  dividerX: number
  dividerWidth: number
}

export interface SideBySideCompositeLayout {
  outW: number
  outH: number
  leftRect: LayoutRect
  seamRect: LayoutRect
  rightRect: LayoutRect
  seamWidth: number
}

export type CompareCaptureFailureReason = 'missing-maps' | 'tainted' | 'capture-failed'

/** 计算卷帘合成几何：按 splitPct 切分左右区域并给出分割线位置与宽度。 / Compute swipe composite geometry from splitPct. */
export function computeSwipeCompositeRects(
  leftW: number,
  leftH: number,
  rightW: number,
  rightH: number,
  splitPct: number,
): SwipeCompositeLayout {
  const outW = Math.max(1, Math.round(Math.max(leftW, rightW)))
  const outH = Math.max(1, Math.round(Math.max(leftH, rightH)))
  const pct = clampComparePct(splitPct)
  const splitX = Math.max(0, Math.min(outW, Math.round((outW * pct) / 100)))
  const dividerWidth = Math.max(2, Math.min(6, Math.round(outW * 0.002)))
  return {
    outW,
    outH,
    splitPct: pct,
    splitX,
    leftClip: { x: 0, y: 0, w: splitX, h: outH },
    rightClip: { x: splitX, y: 0, w: Math.max(0, outW - splitX), h: outH },
    dividerX: splitX,
    dividerWidth,
  }
}

/** 计算并排双屏合成几何：左右等高并排 + 中缝矩形。 / Compute side-by-side composite geometry with center seam. */
export function computeSideBySideCompositeRects(
  leftW: number,
  leftH: number,
  rightW: number,
  rightH: number,
  seamWidthPx?: number,
): SideBySideCompositeLayout {
  const lw = Math.max(1, Math.round(leftW))
  const rw = Math.max(1, Math.round(rightW))
  const outH = Math.max(1, Math.round(Math.max(leftH, rightH)))
  const seamWidth = seamWidthPx !== undefined
    ? Math.max(0, Math.round(seamWidthPx))
    : Math.max(2, Math.min(8, Math.round(Math.min(lw, rw) * 0.004)))
  const leftRect: LayoutRect = { x: 0, y: 0, w: lw, h: outH }
  const seamRect: LayoutRect = { x: lw, y: 0, w: seamWidth, h: outH }
  const rightRect: LayoutRect = { x: lw + seamWidth, y: 0, w: rw, h: outH }
  return {
    outW: lw + seamWidth + rw,
    outH,
    leftRect,
    seamRect,
    rightRect,
    seamWidth,
  }
}

/**
 * 合并并去重对比图例行：
 * - 'left' / 'right'：仅保留指定侧展示行（忽略旧 overflow 行）；
 * - 'shared'：按左优先顺序合并，按 groupId（header）与 entryId（entry）去重，不破坏专题分组结构。
 *
 * Merge and dedupe compare legend rows:
 * - 'left' / 'right': return that side's rows (dropping stale overflow rows);
 * - 'shared': merge left-first, deduplicating headers by groupId and entries by entryId.
 */
export function mergeCompareLegendRows(
  leftRows: readonly LegendDisplayRow[],
  rightRows: readonly LegendDisplayRow[],
  legendSide: 'shared' | 'left' | 'right',
): LegendDisplayRow[] {
  if (legendSide === 'left') return leftRows.filter((r) => r.kind !== 'overflow')
  if (legendSide === 'right') return rightRows.filter((r) => r.kind !== 'overflow')
  const seenHeaders = new Set<string>()
  const seenEntries = new Set<string>()
  const merged: LegendDisplayRow[] = []
  const pushRow = (row: LegendDisplayRow): void => {
    if (row.kind === 'overflow') return
    if (row.kind === 'header') {
      if (seenHeaders.has(row.groupId)) return
      seenHeaders.add(row.groupId)
      merged.push(row)
      return
    }
    if (seenEntries.has(row.entryId)) return
    seenEntries.add(row.entryId)
    merged.push(row)
  }
  for (const row of leftRows) pushRow(row)
  for (const row of rightRows) pushRow(row)
  return merged
}

/** 是否可展示共享比例尺：卷帘、同步视图，或左右缩放几乎一致时返回 true。 / Whether a shared scale bar is valid for both panes. */
export function canShowCompareScaleBar(
  leftZoom: number,
  rightZoom: number,
  mode: CompareMode,
  syncView: boolean,
): boolean {
  if (effectiveCompareSyncView(mode, syncView)) return true
  if (!Number.isFinite(leftZoom) || !Number.isFinite(rightZoom)) return false
  return Math.abs(leftZoom - rightZoom) < 0.05
}

/** 构造对比底图版权注记（同底图去重，异底图并列展示，无底图返回空串）。 / Build deduped attribution note for left/right basemaps. */
export function compareAttributionNote(
  left: Pick<CompareCaptureSide, 'baseMap' | 'showBasemap'>,
  right: Pick<CompareCaptureSide, 'baseMap' | 'showBasemap'>,
): string {
  const la = left.showBasemap ? (left.baseMap.attribution?.trim() ?? '') : ''
  const ra = right.showBasemap ? (right.baseMap.attribution?.trim() ?? '') : ''
  if (!la && !ra) return ''
  if (la && ra) return la === ra ? la : `${la} | ${ra}`
  return la || ra
}

/** 判定异常是否属于跨域画布污染（SecurityError）。 / Detect canvas taint SecurityError. */
export function isCanvasTaintedError(err: unknown): boolean {
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'SecurityError') {
    return true
  }
  if (err && typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'SecurityError') {
    return true
  }
  return false
}

function createCanvas(w: number, h: number): HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined' && typeof document === 'undefined') {
    const c = new OffscreenCanvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)))
    return c as unknown as HTMLCanvasElement
  }
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w))
  c.height = Math.max(1, Math.round(h))
  return c
}

/** 探测画布是否被跨域瓦片污染（通过 1×1 读取触发同步 SecurityError 判定）。 / Probe whether a canvas is tainted by cross-origin tiles. */
function probeCanvasTainted(canvas: HTMLCanvasElement): boolean {
  try {
    const ctx = canvas.getContext('2d')
    if (ctx && canvas.width > 0 && canvas.height > 0) {
      ctx.getImageData(0, 0, 1, 1)
    }
    return false
  } catch (err) {
    return isCanvasTaintedError(err)
  }
}

/**
 * 合成同容器内非 interleaved 的 Deck.gl 叠加画布（如有）到基础地图截图之上。
 * Composites any non-interleaved sibling canvases (e.g. standalone Deck.gl overlays) inside the map container on top of the base capture.
 */
function compositeSiblingCanvases(map: MapLibreMap, base: HTMLCanvasElement): { ok: true } | { ok: false; reason: 'tainted' } {
  const ctx = base.getContext('2d')
  if (!ctx) return { ok: true }
  const primary = map.getCanvas()
  const container = map.getContainer()
  if (!container || typeof container.querySelectorAll !== 'function') return { ok: true }
  const canvases = Array.from(container.querySelectorAll('canvas'))
  for (const extra of canvases) {
    if (extra === primary || extra.width <= 0 || extra.height <= 0) continue
    try {
      const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(extra)
        : null
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) continue
    } catch { /* ignore */ }
    try {
      ctx.drawImage(extra, 0, 0, base.width, base.height)
    } catch (err) {
      if (isCanvasTaintedError(err)) return { ok: false, reason: 'tainted' }
    }
  }
  return { ok: true }
}

/** 同步快路径捕获单侧画布（1×，复用 preserveDrawingBuffer + 叠加同容器非 interleaved Deck 画布）。 / Fast-path synchronous 1x capture for one compare side. */
export function captureCompareSideSync(
  map: MapLibreMap,
): { canvas: HTMLCanvasElement } | { canvas: null; reason: 'tainted' | 'capture-failed' } {
  try {
    const src = map.getCanvas()
    if (!src || src.width <= 0 || src.height <= 0) {
      return { canvas: null, reason: 'capture-failed' }
    }
    const out = createCanvas(src.width, src.height)
    const ctx = out.getContext('2d')
    if (!ctx) return { canvas: null, reason: 'capture-failed' }
    ctx.drawImage(src, 0, 0)
    const overlayRes = compositeSiblingCanvases(map, out)
    if (!overlayRes.ok) return { canvas: null, reason: 'tainted' }
    if (probeCanvasTainted(out)) return { canvas: null, reason: 'tainted' }
    return { canvas: out }
  } catch (err) {
    return { canvas: null, reason: isCanvasTaintedError(err) ? 'tainted' : 'capture-failed' }
  }
}

/** 异步捕获单侧画布（支持 2× 高清重渲与非 interleaved Deck 画布合成）。 / Async capture for one compare side (supports 2x scale and non-interleaved Deck canvases). */
export async function captureCompareSideCanvas(
  map: MapLibreMap,
  scale = 1,
): Promise<{ canvas: HTMLCanvasElement } | { canvas: null; reason: 'tainted' | 'capture-failed' }> {
  if (scale <= 1) return captureCompareSideSync(map)
  try {
    const raster = await captureMapRaster(map, scale)
    if (!raster) return { canvas: null, reason: 'capture-failed' }
    const overlayRes = compositeSiblingCanvases(map, raster)
    if (!overlayRes.ok) return { canvas: null, reason: 'tainted' }
    if (probeCanvasTainted(raster)) return { canvas: null, reason: 'tainted' }
    return { canvas: raster }
  } catch (err) {
    return { canvas: null, reason: isCanvasTaintedError(err) ? 'tainted' : 'capture-failed' }
  }
}

function drawCornerBadge(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  align: 'left' | 'right',
  scale: number,
  maxWidth: number,
): void {
  const clean = text.trim()
  if (!clean || maxWidth <= 20) return
  const fs = Math.max(11, Math.round(12 * scale))
  const padX = Math.round(8 * scale)
  const padY = Math.round(5 * scale)
  ctx.save()
  ctx.font = `600 ${fs}px ${SANS}`
  let label = clean
  const maxTextW = Math.max(12, maxWidth - padX * 2)
  while (label.length > 1 && ctx.measureText(label).width > maxTextW) {
    label = `${label.slice(0, -2)}…`
  }
  const textW = Math.min(maxTextW, ctx.measureText(label).width)
  const boxW = textW + padX * 2
  const boxH = fs + padY * 2
  const bx = align === 'right' ? x - boxW : x
  const r = Math.round(6 * scale)
  ctx.fillStyle = 'rgba(15, 23, 42, 0.78)'
  ctx.beginPath()
  if (typeof ctx.roundRect === 'function') ctx.roundRect(bx, y, boxW, boxH, r)
  else ctx.rect(bx, y, boxW, boxH)
  ctx.fill()
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)'
  ctx.lineWidth = Math.max(1, scale * 0.8)
  ctx.stroke()
  ctx.fillStyle = '#f8fafc'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText(label, bx + padX, y + boxH / 2)
  ctx.restore()
}

export interface ComposeCompareRasterOpts {
  mode: CompareMode
  splitPct: number
  leftLabel?: string
  rightLabel?: string
  showSideBadges?: boolean
  dpr?: number
  seamWidthPx?: number
  /** 测试用画布工厂注入（浏览器默认使用 document.createElement('canvas')）。 / Optional canvas factory for testing. */
  createCanvasFn?: (w: number, h: number) => HTMLCanvasElement
}

/**
 * 将左右两张地图画布按卷帘或并排模式合成为一张光栅画布：
 * - swipe：按 splitPct 裁剪拼合 + 高对比分割线；
 * - sideBySide：左右并排拼合 + 居中分隔缝。
 *
 * Composite left and right map canvases into a single compare raster (swipe with divider or side-by-side with seam).
 */
export function composeCompareMapRaster(
  leftCanvas: HTMLCanvasElement,
  rightCanvas: HTMLCanvasElement,
  opts: ComposeCompareRasterOpts,
): HTMLCanvasElement {
  const make = opts.createCanvasFn ?? createCanvas
  const scale = opts.dpr && opts.dpr > 0 ? opts.dpr : 1
  const badgeMargin = Math.round(12 * scale)

  if (opts.mode === 'sideBySide') {
    const geom = computeSideBySideCompositeRects(
      leftCanvas.width,
      leftCanvas.height,
      rightCanvas.width,
      rightCanvas.height,
      opts.seamWidthPx,
    )
    const out = make(geom.outW, geom.outH)
    const ctx = out.getContext('2d')
    if (!ctx) return out
    ctx.drawImage(leftCanvas, geom.leftRect.x, geom.leftRect.y, geom.leftRect.w, geom.leftRect.h)
    if (geom.seamWidth > 0) {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.72)'
      ctx.fillRect(geom.seamRect.x, geom.seamRect.y, geom.seamRect.w, geom.seamRect.h)
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)'
      const innerW = Math.max(1, Math.floor(geom.seamWidth / 2))
      const innerX = geom.seamRect.x + Math.floor((geom.seamWidth - innerW) / 2)
      ctx.fillRect(innerX, geom.seamRect.y, innerW, geom.seamRect.h)
    }
    ctx.drawImage(rightCanvas, geom.rightRect.x, geom.rightRect.y, geom.rightRect.w, geom.rightRect.h)
    if (opts.showSideBadges !== false) {
      if (opts.leftLabel) {
        drawCornerBadge(ctx, opts.leftLabel, geom.leftRect.x + badgeMargin, badgeMargin, 'left', scale, geom.leftRect.w * 0.45)
      }
      if (opts.rightLabel) {
        drawCornerBadge(
          ctx,
          opts.rightLabel,
          geom.rightRect.x + geom.rightRect.w - badgeMargin,
          badgeMargin,
          'right',
          scale,
          geom.rightRect.w * 0.45,
        )
      }
    }
    return out
  }

  const geom = computeSwipeCompositeRects(
    leftCanvas.width,
    leftCanvas.height,
    rightCanvas.width,
    rightCanvas.height,
    opts.splitPct,
  )
  const out = make(geom.outW, geom.outH)
  const ctx = out.getContext('2d')
  if (!ctx) return out

  if (geom.leftClip.w > 0) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(geom.leftClip.x, geom.leftClip.y, geom.leftClip.w, geom.leftClip.h)
    ctx.clip()
    ctx.drawImage(leftCanvas, 0, 0, geom.outW, geom.outH)
    ctx.restore()
  }
  if (geom.rightClip.w > 0) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(geom.rightClip.x, geom.rightClip.y, geom.rightClip.w, geom.rightClip.h)
    ctx.clip()
    ctx.drawImage(rightCanvas, 0, 0, geom.outW, geom.outH)
    ctx.restore()
  }
  // 分割线（深色描边 + 白色芯线，浅/深底图均清晰可见） / Divider line (dark casing + bright white core).
  const halfOuter = Math.max(1, Math.round(geom.dividerWidth * 0.75))
  ctx.fillStyle = 'rgba(15, 23, 42, 0.48)'
  ctx.fillRect(geom.dividerX - halfOuter, 0, halfOuter * 2, geom.outH)
  const halfInner = Math.max(1, Math.round(geom.dividerWidth / 2))
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(geom.dividerX - halfInner, 0, Math.max(2, halfInner * 2), geom.outH)

  if (opts.showSideBadges !== false) {
    if (opts.leftLabel && geom.leftClip.w > 80 * scale) {
      drawCornerBadge(ctx, opts.leftLabel, badgeMargin, badgeMargin, 'left', scale, Math.min(geom.outW * 0.4, geom.leftClip.w - badgeMargin * 2))
    }
    if (opts.rightLabel && geom.rightClip.w > 80 * scale) {
      drawCornerBadge(
        ctx,
        opts.rightLabel,
        geom.outW - badgeMargin,
        badgeMargin,
        'right',
        scale,
        Math.min(geom.outW * 0.4, geom.rightClip.w - badgeMargin * 2),
      )
    }
  }
  return out
}

export interface CompareExportExtraOpts {
  t?: WebgisT
  legendCaption?: string
  leftLabel?: string
  rightLabel?: string
  syncView?: boolean
  dpr?: number
}

/**
 * 完整版式对比出图：实现 CompareExportRequest 契约，复用 LegendModel 合并去重图例、比例尺、指北针与标题。
 * Full cartographic compare export fulfilling CompareExportRequest with merged deduped legend, scale bar, north arrow, and title.
 */
export async function exportCompareImage(
  req: CompareExportRequest,
  opts: CompareExportExtraOpts = {},
): Promise<{ canvas: HTMLCanvasElement; width: number; height: number } | { canvas: null; reason: CompareCaptureFailureReason }> {
  if (!req.left?.map || !req.right?.map) {
    return { canvas: null, reason: 'missing-maps' }
  }
  const scale = req.scale2 ? 2 : 1
  const [leftCap, rightCap] = await Promise.all([
    captureCompareSideCanvas(req.left.map, scale),
    captureCompareSideCanvas(req.right.map, scale),
  ])
  if (!leftCap.canvas) return { canvas: null, reason: leftCap.reason }
  if (!rightCap.canvas) return { canvas: null, reason: rightCap.reason }

  const dpr = opts.dpr ?? (typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1)
  const composite = composeCompareMapRaster(leftCap.canvas, rightCap.canvas, {
    mode: req.mode,
    splitPct: req.splitPct,
    leftLabel: opts.leftLabel,
    rightLabel: opts.rightLabel,
    dpr: dpr * scale,
  })

  const mergedRows = mergeCompareLegendRows(req.left.rows, req.right.rows, req.legendSide)
  const { w: outW, h: outH } = exportOutputSize(req.paper, req.orientation, req.dpi, {
    w: composite.width,
    h: composite.height,
  })
  const note = req.note !== undefined ? req.note : compareAttributionNote(req.left, req.right)
  const leftZoom = req.left.map.getZoom()
  const rightZoom = req.right.map.getZoom()
  const showScale = Boolean(req.scale) && canShowCompareScaleBar(leftZoom, rightZoom, req.mode, opts.syncView ?? true)

  const previewLayout = layoutPage(outW, outH, mergedRows, {
    style: req.layout,
    title: req.title,
    subtitle: req.subtitle,
    legend: mergedRows.length > 0,
    north: req.north,
    scale: showScale,
    note,
  }, opts.t)

  const metersPerPixel = showScale
    ? exportMetersPerOutputPixel({
        latDeg: req.left.map.getCenter().lat,
        zoom: leftZoom,
        dpr: dpr * scale,
        mapRectW: previewLayout.map.w,
        mapRectH: previewLayout.map.h,
        rasterW: composite.width,
        rasterH: composite.height,
      })
    : undefined

  const composed = composeExportImage({
    raster: composite,
    outW,
    outH,
    rows: mergedRows,
    opts: {
      layoutStyle: req.layout,
      title: req.title,
      subtitle: req.subtitle,
      legend: mergedRows.length > 0,
      north: req.north,
      scale: showScale,
      note,
      metersPerPixel,
      legendCaption: opts.legendCaption,
    },
  })
  return { canvas: composed, width: outW, height: outH }
}

export interface CompareQuickActionContext {
  leftMap: MapLibreMap | null
  rightMap: MapLibreMap | null
  mode: CompareMode
  splitPct: number
  leftRows: readonly LegendDisplayRow[]
  rightRows: readonly LegendDisplayRow[]
  legendSide?: 'shared' | 'left' | 'right'
  /** 图例绘制模式：none 不画图例；dual 左右半屏各自画本侧图例；shared 合并去重（默认，向后兼容）。 / Legend rendering mode: none, dual per-side legends, or shared merged legend (default). */
  legendMode?: 'none' | 'dual' | 'shared'
  corner: LegendCorner
  collapsed: boolean
  leftLabel?: string
  rightLabel?: string
  title?: string
  t: WebgisT
  notify: (kind: 'ok' | 'fail', msg: string, durationMs?: number) => void
  dpr?: number
}

/** 同步快速合成对比视口 PNG（按 legendMode 绘制双图例 / 合并去重图例 / 无图例，保留剪贴板用户手势）。 / Synchronous 1x compare viewport render with dual, merged-deduped, or no legend overlay. */
export function renderCompareViewportPngSync(
  ctx: Omit<CompareQuickActionContext, 'notify' | 'title'>,
): { canvas: HTMLCanvasElement } | { canvas: null; reason: CompareCaptureFailureReason } {
  if (!ctx.leftMap || !ctx.rightMap) {
    return { canvas: null, reason: 'missing-maps' }
  }
  const leftCap = captureCompareSideSync(ctx.leftMap)
  if (!leftCap.canvas) return { canvas: null, reason: leftCap.reason }
  const rightCap = captureCompareSideSync(ctx.rightMap)
  if (!rightCap.canvas) return { canvas: null, reason: rightCap.reason }

  const scale = ctx.dpr ?? (typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1)
  const composite = composeCompareMapRaster(leftCap.canvas, rightCap.canvas, {
    mode: ctx.mode,
    splitPct: ctx.splitPct,
    leftLabel: ctx.leftLabel,
    rightLabel: ctx.rightLabel,
    dpr: scale,
  })
  const mergedRows = mergeCompareLegendRows(ctx.leftRows, ctx.rightRows, ctx.legendSide ?? 'shared')
  const legendMode = ctx.legendMode ?? 'shared'
  const outCtx = legendMode === 'none' ? null : composite.getContext('2d')
  if (outCtx && legendMode === 'dual') {
    const halfW = composite.width / 2
    if (ctx.leftRows.length > 0) {
      drawLegendOverlayOnCanvas(outCtx, composite.width, composite.height, {
        rows: ctx.leftRows,
        corner: 'bottom-left',
        title: ctx.t('compare.leftLegendTitle'),
        scale,
        viewportRect: { x: 0, y: 0, w: halfW, h: composite.height },
      })
    }
    if (ctx.rightRows.length > 0) {
      drawLegendOverlayOnCanvas(outCtx, composite.width, composite.height, {
        rows: ctx.rightRows,
        corner: 'bottom-left',
        title: ctx.t('compare.rightLegendTitle'),
        scale,
        viewportRect: { x: halfW, y: 0, w: composite.width - halfW, h: composite.height },
      })
    }
  } else if (outCtx && !ctx.collapsed && mergedRows.length > 0) {
    drawLegendOverlayOnCanvas(outCtx, composite.width, composite.height, {
      rows: mergedRows,
      corner: ctx.corner,
      t: ctx.t,
      scale,
    })
  }
  return { canvas: composite }
}

function failMessageForCapture(reason: CompareCaptureFailureReason, t: WebgisT): string {
  if (reason === 'tainted') return t('export.copyTainted')
  if (reason === 'missing-maps') return t('export.captureFailed')
  return t('export.quickFailed')
}

/** 对比态快速下载 PNG。 / Quick-download compare viewport PNG. */
export async function runCompareQuickExportPng(ctx: CompareQuickActionContext): Promise<void> {
  const rendered = renderCompareViewportPngSync(ctx)
  if (!rendered.canvas) {
    ctx.notify('fail', failMessageForCapture(rendered.reason, ctx.t), 4800)
    return
  }
  const filename = exportFilename(ctx.title || (ctx.mode === 'sideBySide' ? 'compare-side-by-side' : 'compare-swipe'))
  const ok = await downloadCanvasBlob(rendered.canvas, filename)
  if (!ok) {
    ctx.notify('fail', ctx.t('export.downloadFailed'), 4500)
    return
  }
  ctx.notify('ok', ctx.t('export.quickDone', { name: filename }))
}

/** 对比态复制 PNG 到剪贴板（同步进入 clipboard.write，保留浏览器用户手势）。 / Copy compare viewport PNG to clipboard. */
export async function runCompareCopyPng(ctx: CompareQuickActionContext): Promise<void> {
  const rendered = renderCompareViewportPngSync(ctx)
  if (!rendered.canvas) {
    ctx.notify('fail', failMessageForCapture(rendered.reason, ctx.t), 4800)
    return
  }
  const res = await copyCanvasToClipboard(rendered.canvas)
  if (res.ok) {
    ctx.notify('ok', ctx.t('export.copied'))
    return
  }
  const msg = res.reason === 'unsupported'
    ? ctx.t('export.copyUnsupported')
    : res.reason === 'denied'
      ? ctx.t('export.copyDenied')
      : res.reason === 'tainted'
        ? ctx.t('export.copyTainted')
        : ctx.t('export.copyFailed')
  ctx.notify('fail', msg, 5000)
}

/** 对比态完整排版出图并下载 PNG（含标题、合并图例、比例尺与指北针）。 / Full layout compare export download (title, merged legend, scale bar, north arrow). */
export async function runCompareLayoutExportPng(
  req: CompareExportRequest,
  opts: CompareExportExtraOpts & {
    t: WebgisT
    notify: (kind: 'ok' | 'fail', msg: string, durationMs?: number) => void
  },
): Promise<void> {
  const res = await exportCompareImage(req, opts)
  if (!res.canvas) {
    opts.notify('fail', failMessageForCapture(res.reason, opts.t), 4800)
    return
  }
  const filename = exportFilename(req.title || (req.mode === 'sideBySide' ? 'compare-side-by-side' : 'compare-swipe'))
  const ok = await downloadCanvasBlob(res.canvas, filename)
  if (!ok) {
    opts.notify('fail', opts.t('export.downloadFailed'), 4500)
    return
  }
  opts.notify('ok', opts.t('export.quickDone', { name: filename }))
}

export interface CompareExportActionInput {
  action: 'download' | 'copy' | 'layout'
  leftMap: MapLibreMap | null
  rightMap: MapLibreMap | null
  mode: CompareMode
  splitPct: number
  syncView: boolean
  leftBaseMap: CompareCaptureSide['baseMap']
  rightBaseMap: CompareCaptureSide['baseMap']
  showBasemap: boolean
  showLegend?: boolean
  exportLegend?: boolean
  leftIds: readonly string[]
  rightIds: readonly string[]
  leftLabel: string
  rightLabel: string
  layers: readonly LegendSource[]
  corner: LegendCorner
  collapsed: boolean
  title?: string
  t: WebgisT
  notify: (kind: 'ok' | 'fail', msg: string, durationMs?: number) => void
}

/** 对比导出统一入口（供 MapView 轻量透传调用）：下载快图 / 复制剪贴板 / 完整排版出图。 / Unified compare export dispatcher for lightweight MapView wiring. */
export async function runCompareExportAction(input: CompareExportActionInput): Promise<void> {
  if (!input.leftMap || !input.rightMap) {
    input.notify('fail', input.t('export.captureFailed'), 4500)
    return
  }
  const leftRows = legendDisplayRows(buildLegendModel(input.layers, { ids: input.leftIds, includeHidden: true, t: input.t }))
  const rightRows = legendDisplayRows(buildLegendModel(input.layers, { ids: input.rightIds, includeHidden: true, t: input.t }))
  if (input.action === 'layout') {
    await runCompareLayoutExportPng({
      mode: input.mode,
      splitPct: input.splitPct,
      left: { map: input.leftMap, rows: leftRows, baseMap: input.leftBaseMap, showBasemap: input.showBasemap },
      right: { map: input.rightMap, rows: rightRows, baseMap: input.rightBaseMap, showBasemap: input.showBasemap },
      layout: 'classic',
      paper: 'window',
      orientation: 'landscape',
      dpi: 150,
      scale2: false,
      title: input.title,
      legendSide: 'shared',
      north: true,
      scale: true,
    }, {
      t: input.t,
      leftLabel: input.leftLabel,
      rightLabel: input.rightLabel,
      syncView: input.syncView,
      notify: input.notify,
    })
    return
  }
  const useDualLegend = input.exportLegend === true && input.showLegend !== false
  const legendMode: NonNullable<CompareQuickActionContext['legendMode']> = input.exportLegend === false
    ? 'none'
    : useDualLegend
      ? 'dual'
      : 'shared'
  const ctx: CompareQuickActionContext = {
    leftMap: input.leftMap,
    rightMap: input.rightMap,
    mode: input.mode,
    splitPct: input.splitPct,
    leftRows,
    rightRows,
    legendSide: 'shared',
    legendMode,
    corner: input.corner,
    collapsed: useDualLegend ? false : input.collapsed,
    leftLabel: input.leftLabel,
    rightLabel: input.rightLabel,
    title: input.title,
    t: input.t,
    notify: input.notify,
  }
  if (input.action === 'copy') await runCompareCopyPng(ctx)
  else await runCompareQuickExportPng(ctx)
}
