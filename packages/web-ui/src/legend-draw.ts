/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 图例画布绘制（浏览器侧，仅导出/快速导出使用）：符号图元、展示行文本与快速导出叠加面板。
 * 与 DOM 浮层共享同一份 LegendDisplayRow；DOM 基准 12px 字号，画布按 fs/12 等比缩放。
 *
 * Canvas legend drawing (browser, export / quick export only): symbol primitives, display-row text,
 * and the quick-export overlay panel. Shares LegendDisplayRow with the DOM overlay.
 */
import type { WebgisT } from './webgis-i18n.js'
import {
  legendOverflowRow,
  legendSymbolGap,
  legendSymbolWidth,
  type LegendCorner,
  type LegendDisplayRow,
  type LegendLineStyle,
  type LegendSymbol,
} from './legend-model.js'
import type { LayoutRect } from './export-layout.js'

export const LEGEND_BASE_FONT_PX = 12
export const LEGEND_ROW_HEIGHT_EM = 1.6
export const LEGEND_SANS = '"PingFang SC", "Microsoft YaHei", system-ui, sans-serif'

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n))
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, Math.min(w, h) / 2))
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, rr)
}

export function fitLegendText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0 || ctx.measureText(text).width <= maxWidth) return text
  let out = text
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) out = out.slice(0, -1)
  return `${out}…`
}

function applyLineDash(ctx: CanvasRenderingContext2D, style: LegendLineStyle | undefined, k: number): void {
  if (style === 'dashed') ctx.setLineDash([4 * k, 3 * k])
  else if (style === 'dotted') ctx.setLineDash([k, 3 * k])
  else ctx.setLineDash([])
}

function drawPie(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  series: ReadonlyArray<{ color: string }>,
): void {
  if (series.length === 0) return
  const n = series.length
  if (n === 1) {
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fillStyle = series[0]!.color
    ctx.fill()
    return
  }
  const step = (Math.PI * 2) / n
  series.forEach((s, i) => {
    ctx.beginPath()
    ctx.moveTo(cx, cy)
    ctx.arc(cx, cy, r, -Math.PI / 2 + i * step, -Math.PI / 2 + (i + 1) * step)
    ctx.closePath()
    ctx.fillStyle = s.color
    ctx.fill()
  })
}

function drawBars(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  series: ReadonlyArray<{ color: string }>,
): void {
  const n = Math.max(1, series.length)
  const gap = Math.max(1, w * 0.12)
  const barW = Math.max(1, (w - gap * (n - 1)) / n)
  const byH = Math.max(2, h * 0.7)
  const baseY = y + h - Math.max(1, h * 0.1)
  series.forEach((s, i) => {
    const bh = n === 1 ? byH : byH * (0.55 + 0.45 * ((i + 1) / n))
    ctx.fillStyle = s.color
    ctx.fillRect(x + i * (barW + gap), baseY - bh, barW, bh)
  })
}

/**
 * 在给定矩形内绘制图例符号（矩形由调用方按行高/字号定位；坐标取左上角）。
 * Draws a legend symbol inside the given rect (top-left anchored).
 */
export function drawLegendSymbol(
  ctx: CanvasRenderingContext2D,
  symbol: LegendSymbol,
  x: number,
  y: number,
  w: number,
  h: number,
  opts: { fs: number },
): void {
  const k = Math.max(0.25, opts.fs / LEGEND_BASE_FONT_PX)
  const lineW = Math.max(1, Math.min(w, h))
  ctx.save()
  if (symbol.kind === 'fill') {
    const strokeW = Math.max(1, (symbol.strokeWidth ?? 1) * k)
    roundRectPath(ctx, x, y, w, h, 2 * k)
    ctx.fillStyle = symbol.fill
    ctx.fill()
    if (symbol.stroke) {
      applyLineDash(ctx, symbol.lineStyle, k)
      ctx.strokeStyle = symbol.stroke
      ctx.lineWidth = clamp(strokeW, 1, 3 * k)
      ctx.stroke()
      ctx.setLineDash([])
    }
  } else if (symbol.kind === 'line') {
    const sw = clamp((symbol.strokeWidth ?? 2) * k, 1.5, Math.max(2, h * 0.5))
    applyLineDash(ctx, symbol.lineStyle, k)
    ctx.beginPath()
    ctx.moveTo(x, y + h / 2)
    ctx.lineTo(x + w, y + h / 2)
    ctx.strokeStyle = symbol.stroke
    ctx.lineWidth = sw
    ctx.lineCap = 'round'
    ctx.stroke()
    ctx.setLineDash([])
  } else if (symbol.kind === 'circle') {
    const r = clamp((symbol.radiusPx ?? 4) * k, 2 * k, Math.max(2 * k, Math.min(w, h) / 2))
    const cx = x + w / 2
    const cy = y + h / 2
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fillStyle = symbol.fill
    ctx.fill()
    if (symbol.stroke) {
      ctx.strokeStyle = symbol.stroke
      ctx.lineWidth = clamp((symbol.strokeWidth ?? 1.5) * k, 1, 3 * k)
      ctx.stroke()
    }
  } else if (symbol.kind === 'gradient') {
    const colors = symbol.colors.length >= 2 ? symbol.colors : ['#e2e8f0', '#1e293b']
    const grad = ctx.createLinearGradient(x, y, x + w, y)
    colors.forEach((c, i) => grad.addColorStop(i / (colors.length - 1), c))
    roundRectPath(ctx, x, y, w, h, 2 * k)
    ctx.fillStyle = grad
    ctx.fill()
    ctx.strokeStyle = symbol.stroke ?? 'rgba(15,23,42,0.25)'
    ctx.lineWidth = Math.max(1, k)
    ctx.stroke()
  } else if (symbol.kind === 'chart') {
    const chart = symbol.chart
    const bg = chart.backgroundColor ?? '#ffffff'
    const outline = chart.outlineColor ?? '#475569'
    const outlineW = Math.max(0, (chart.outlineWidth ?? 0.75) * k)
    roundRectPath(ctx, x, y, w, h, 2 * k)
    ctx.fillStyle = bg
    ctx.fill()
    if (outlineW > 0) {
      ctx.strokeStyle = outline
      ctx.lineWidth = outlineW
      ctx.stroke()
    }
    const pad = Math.max(1, 1.5 * k)
    if (chart.type === 'pie') {
      drawPie(ctx, x + w / 2, y + h / 2, Math.max(1, Math.min(w, h) / 2 - pad), chart.series)
    } else {
      drawBars(ctx, x + pad, y + pad, w - pad * 2, h - pad * 2, chart.series)
    }
  } else if (symbol.kind === 'icon') {
    roundRectPath(ctx, x, y, w, h, 3 * k)
    ctx.fillStyle = symbol.fallbackFill
    ctx.fill()
    if (symbol.fallbackStroke) {
      ctx.strokeStyle = symbol.fallbackStroke
      ctx.lineWidth = Math.max(1, k)
      ctx.stroke()
    }
  }
  ctx.restore()
  void lineW
}

export interface LegendTextRowOpts {
  /** 截断最大宽度（缺省取 rect.w）。 / Max width for truncation (defaults to rect.w). */
  maxWidth?: number
  /** 序号圆点（模块化版式使用）；会占用左侧空间。 / Number badge (modular layout); reserves left space. */
  numbered?: { index: number }
}

/**
 * 绘制一行展示行（header / entry / overflow）的符号与文本。
 * Draws one display row (header / entry / overflow): symbol chip and text.
 */
export function drawLegendTextRow(
  ctx: CanvasRenderingContext2D,
  row: LegendDisplayRow,
  rect: LayoutRect,
  fs: number,
  opts: LegendTextRowOpts = {},
): void {
  const k = Math.max(0.25, fs / LEGEND_BASE_FONT_PX)
  const maxW = Math.max(0, opts.maxWidth ?? rect.w)
  const midY = rect.y + rect.h / 2
  let textX = rect.x
  let availW = maxW

  if (row.kind === 'overflow') {
    ctx.save()
    ctx.font = `italic 500 ${Math.round(fs * 0.9)}px ${LEGEND_SANS}`
    ctx.fillStyle = '#64748b'
    ctx.textAlign = 'start'
    ctx.textBaseline = 'middle'
    ctx.fillText(fitLegendText(ctx, row.text, availW), textX, midY)
    ctx.restore()
    return
  }

  if (row.kind === 'header') {
    drawRowText(ctx, rect.x, midY, availW, row.text, row.note, {
      mainFont: `700 ${Math.round(fs * 0.95)}px ${LEGEND_SANS}`,
      mainColor: '#0f172a',
      noteFont: `400 ${Math.round(fs * 0.85)}px ${LEGEND_SANS}`,
      noteColor: '#64748b',
    })
    return
  }

  // entry
  if (opts.numbered) {
    const r = fs * 0.55
    ctx.save()
    ctx.beginPath()
    ctx.arc(rect.x + r, midY, r, 0, Math.PI * 2)
    ctx.fillStyle = '#0f172a'
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = `600 ${Math.round(fs * 0.8)}px ${LEGEND_SANS}`
    ctx.fillText(String(opts.numbered.index + 1), rect.x + r, midY + 1)
    ctx.restore()
    textX = rect.x + fs * 1.6
    availW = Math.max(0, maxW - fs * 1.6)
  }
  const symW = legendSymbolWidth(fs)
  const symH = Math.max(6, fs)
  const symX = textX
  const symY = midY - symH / 2
  drawLegendSymbol(ctx, row.symbol, symX, symY, symW, symH, { fs })
  const textStart = symX + symW + legendSymbolGap(fs)
  const textW = Math.max(0, availW - symW - legendSymbolGap(fs))
  drawRowText(ctx, textStart, midY, textW, row.text, row.note, {
    mainFont: `500 ${fs}px ${LEGEND_SANS}`,
    mainColor: '#1e293b',
    noteFont: `400 ${Math.round(fs * 0.85)}px ${LEGEND_SANS}`,
    noteColor: '#64748b',
  })
  void k
}

function drawRowText(
  ctx: CanvasRenderingContext2D,
  x: number,
  midY: number,
  maxW: number,
  text: string,
  note: string | undefined,
  style: { mainFont: string; mainColor: string; noteFont: string; noteColor: string },
): void {
  if (maxW <= 0) return
  ctx.save()
  ctx.textAlign = 'start'
  ctx.textBaseline = 'middle'
  if (!note) {
    ctx.font = style.mainFont
    ctx.fillStyle = style.mainColor
    ctx.fillText(fitLegendText(ctx, text, maxW), x, midY)
    ctx.restore()
    return
  }
  ctx.font = style.mainFont
  const mainW = ctx.measureText(text).width
  const noteText = `  ${note}`
  ctx.font = style.noteFont
  const noteW = ctx.measureText(noteText).width
  if (mainW + noteW <= maxW) {
    ctx.font = style.mainFont
    ctx.fillStyle = style.mainColor
    ctx.fillText(text, x, midY)
    ctx.font = style.noteFont
    ctx.fillStyle = style.noteColor
    ctx.fillText(noteText, x + mainW, midY)
  } else {
    ctx.font = style.mainFont
    ctx.fillStyle = style.mainColor
    ctx.fillText(fitLegendText(ctx, `${text} ${note}`, maxW), x, midY)
  }
  ctx.restore()
}

export interface LegendOverlayDrawOpts {
  rows: readonly LegendDisplayRow[]
  corner: LegendCorner
  t?: WebgisT
  /** 覆盖图例标题（缺省取 t('legend.title') 或「图例」）。 / Override legend title (defaults to t('legend.title') or fallback). */
  title?: string
  /** 限制绘制区域（缺省整张画布；用于对比导出左右独立图例）。 / Restrict drawing viewport (defaults to full canvas; used for per-side compare legends). */
  viewportRect?: { x: number; y: number; w: number; h: number }
  /** 1 CSS px 对应的输出像素（快速导出 = devicePixelRatio）。 / Output pixels per CSS px (quick export = devicePixelRatio). */
  scale?: number
}

/**
 * 快速导出：把与 DOM 浮层同源的 rows 以当前 corner 画进导出 PNG（浅色纸面面板，无应用 chrome）。
 * 行数超出最大高度时使用紧凑行高并追加显式 overflow 行。
 *
 * Quick export: draws the same rows as the DOM overlay into the PNG at the chosen corner
 * (light paper panel, no app chrome). Uses compact rows + explicit overflow when too tall.
 */
export function drawLegendOverlayOnCanvas(
  ctx: CanvasRenderingContext2D,
  canvasW: number,
  canvasH: number,
  opts: LegendOverlayDrawOpts,
): void {
  if (opts.rows.length === 0) return
  const scale = opts.scale && opts.scale > 0 ? opts.scale : 1
  const vr = opts.viewportRect ?? { x: 0, y: 0, w: canvasW, h: canvasH }
  const title = opts.title ?? (opts.t ? opts.t('legend.title') : '图例')
  const fs = LEGEND_BASE_FONT_PX * scale
  const pad = Math.round(10 * scale)
  const margin = Math.round(12 * scale)
  const headerH = Math.round(22 * scale)
  const normalRowH = Math.round(20 * scale)
  const compactRowH = Math.round(16 * scale)
  const maxPanelW = Math.min(Math.round(320 * scale), Math.max(fs * 10, Math.floor(vr.w * 0.46)))
  const innerMaxW = Math.max(fs * 4, maxPanelW - pad * 2)
  const maxPanelH = Math.max(headerH + pad * 2 + compactRowH, Math.floor(vr.h * 0.62))
  const maxContentH = Math.max(0, maxPanelH - pad * 2 - headerH)

  let rowH = normalRowH
  let shown: LegendDisplayRow[] = opts.rows as LegendDisplayRow[]
  let hiddenCount = 0
  if (opts.rows.length * normalRowH > maxContentH) {
    rowH = compactRowH
    if (opts.rows.length * compactRowH > maxContentH) {
      const fit = Math.floor(maxContentH / compactRowH)
      const kept = Math.max(0, fit - 1)
      hiddenCount = opts.rows.length - kept
      shown = [...opts.rows.slice(0, kept), legendOverflowRow(hiddenCount, opts.t)]
    }
  }

  // 面板宽度按内容估算（不超过 maxPanelW）。 / Estimate panel width from content (capped at maxPanelW).
  const measure = (row: LegendDisplayRow): number => {
    let w = 0
    if (row.kind === 'entry') w += legendSymbolWidth(fs) + legendSymbolGap(fs)
    const note = row.kind === 'overflow' ? undefined : row.note
    const main = row.text + (note ? `  ${note}` : '')
    w += Math.max(0, Math.round(ctx.measureText(main).width))
    return w
  }
  ctx.save()
  ctx.font = `${Math.round(fs)}px ${LEGEND_SANS}`
  let needed = 0
  for (const row of shown) needed = Math.max(needed, measure(row) + pad * 2 + Math.round(4 * scale))
  const titleW = Math.round(ctx.measureText(title).width) + pad * 2
  const panelW = Math.min(maxPanelW, Math.max(Math.min(maxPanelW, fs * 10), needed, titleW))
  const panelH = pad * 2 + headerH + shown.length * rowH + Math.round(2 * scale)

  let px: number
  let py: number
  if (opts.corner === 'top-right') { px = vr.x + vr.w - margin - panelW; py = vr.y + margin }
  else if (opts.corner === 'bottom-right') { px = vr.x + vr.w - margin - panelW; py = vr.y + vr.h - margin - panelH }
  else if (opts.corner === 'bottom-left') { px = vr.x + margin; py = vr.y + vr.h - margin - panelH }
  else { px = vr.x + margin; py = vr.y + margin }

  // 面板背景 / Panel background.
  ctx.save()
  ctx.shadowColor = 'rgba(15,23,42,0.18)'
  ctx.shadowBlur = 8 * scale
  ctx.shadowOffsetY = 2 * scale
  ctx.fillStyle = 'rgba(255,255,255,0.94)'
  roundRectPath(ctx, px, py, panelW, panelH, 8 * scale)
  ctx.fill()
  ctx.restore()
  ctx.strokeStyle = 'rgba(15,23,42,0.16)'
  ctx.lineWidth = Math.max(1, scale)
  roundRectPath(ctx, px, py, panelW, panelH, 8 * scale)
  ctx.stroke()

  // 标题 / Title.
  ctx.fillStyle = '#0f172a'
  ctx.font = `700 ${Math.round(fs)}px ${LEGEND_SANS}`
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText(fitLegendText(ctx, title, panelW - pad * 2), px + pad, py + pad + headerH / 2)
  ctx.fillStyle = 'rgba(15,23,42,0.12)'
  ctx.fillRect(px + pad, py + pad + headerH - Math.max(1, scale * 0.5), panelW - pad * 2, Math.max(1, scale * 0.5))

  const innerW = Math.max(0, panelW - pad * 2)
  shown.forEach((row, i) => {
    const ry = py + pad + headerH + i * rowH
    const rect: LayoutRect = { x: px + pad, y: ry, w: innerW, h: rowH }
    drawLegendTextRow(ctx, row, rect, fs, { maxWidth: innerW })
  })
  ctx.restore()
  void hiddenCount
}
