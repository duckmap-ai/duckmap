/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 一键快速导出：把当前地图视口（可选合成同源图例浮层）输出为 PNG 并下载或复制到剪贴板。
 * 不调用 onExported / 不上报 host / 不更新「最近一次出图」语义。
 *
 * Quick export: snapshot the current map viewport (optionally compositing the same legend rows as the canvas overlay)
 * as PNG for download or clipboard copy. Never calls onExported, never reports to the host.
 */
import type { Map as MapLibreMap } from 'maplibre-gl'
import type { WebgisT } from './webgis-i18n.js'
import { captureMapRaster } from './map-export.js'
import { drawLegendOverlayOnCanvas } from './legend-draw.js'
import { exportFilename } from './export-layout.js'
import { hasVisibleTile3D, type LegendCorner, type LegendDisplayRow } from './legend-model.js'
import type { LayerSummary } from './gis-types.js'

export type QuickActionContext = {
  map: MapLibreMap | null
  /** 与画布浮层完全同源的展示行 / Display rows shared with the on-canvas overlay */
  rows: readonly LegendDisplayRow[]
  corner: LegendCorner
  collapsed: boolean
  /** 仅用于 3D Tiles 未捕获提示 / Only used for the 3D Tiles exclusion hint */
  layers: readonly Pick<LayerSummary, 'id' | 'mode' | 'visible' | 'showLegend' | 'name'>[]
  t: WebgisT
  notify: (kind: 'ok' | 'fail', msg: string, durationMs?: number) => void
  /** 下载文件名基底（缺省 'webgis-map'） / Download filename base (defaults to 'webgis-map') */
  title?: string
}

export type CopyPngFailReason = 'unsupported' | 'denied' | 'tainted' | 'blob-null' | 'failed'

export interface QuickExportOptions {
  rows: readonly LegendDisplayRow[]
  corner: LegendCorner
  collapsed: boolean
  t: WebgisT
  dpr?: number
}

/** 同步/异步共用的核心：1× 裸视口拷贝 + 可选同源图例绘制。返回独立 canvas。 / Core: 1x viewport copy plus optional shared legend drawing; returns a standalone canvas. */
export async function renderViewportPng(map: MapLibreMap | null, opts: QuickExportOptions): Promise<HTMLCanvasElement | null> {
  if (!map) return null
  try {
    const raster = await captureMapRaster(map, 1) // 快路径：直接 rasterCopy(map.getCanvas())，不改容器、无白边 / fast path: copies the map canvas without resizing or white margins
    if (!raster) return null
    if (!opts.collapsed && opts.rows.length > 0) {
      const ctx = raster.getContext('2d')
      if (ctx) {
        drawLegendOverlayOnCanvas(ctx, raster.width, raster.height, {
          rows: opts.rows,
          corner: opts.corner,
          t: opts.t,
          scale: opts.dpr ?? (typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1),
        })
      }
    }
    return raster
  } catch (err) {
    console.warn('[webgis] quick export render failed', err)
    return null
  }
}

/** canvas → PNG Blob；toBlob 抛错或返回 null 时回 null。 / Convert canvas to PNG blob; returns null when toBlob fails or yields null. */
export function canvasToBlob(canvas: HTMLCanvasElement, type = 'image/png'): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), type)
    } catch {
      resolve(null)
    }
  })
}

/** 触发浏览器下载；返回是否成功生成并触发下载。 / Trigger a browser download; reports whether a blob was produced and clicked. */
export async function downloadCanvasBlob(canvas: HTMLCanvasElement, filename: string): Promise<boolean> {
  const blob = await canvasToBlob(canvas, 'image/png')
  if (!blob) return false
  try {
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.rel = 'noopener'
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
    return true
  } catch (err) {
    console.warn('[webgis] quick export download failed', err)
    return false
  }
}

/** 把剪贴板写入异常映射为可展示的失败原因。 / Map clipboard write failures to a user-facing reason. */
export function mapClipboardError(err: unknown, blobFailure: CopyPngFailReason | null): CopyPngFailReason {
  if (blobFailure === 'tainted' || blobFailure === 'blob-null') return blobFailure
  const name = err instanceof DOMException ? err.name : ''
  if (name === 'NotAllowedError') return 'denied'
  if (name === 'SecurityError') return 'tainted'
  if (err instanceof TypeError) return 'unsupported'
  return 'failed'
}

/**
 * 复制 canvas PNG 到剪贴板：在首个 await 前同步调用 navigator.clipboard.write（保留 Safari 用户手势），
 * ClipboardItem 持有 Promise<Blob>。
 *
 * Copy canvas PNG to the clipboard: calls navigator.clipboard.write synchronously before the first await
 * (preserving the Safari user gesture) with a Promise-valued ClipboardItem.
 */
export function copyCanvasToClipboard(
  canvas: HTMLCanvasElement,
): Promise<{ ok: true } | { ok: false; reason: CopyPngFailReason }> {
  const hasClipboard = typeof navigator !== 'undefined'
    && typeof ClipboardItem !== 'undefined'
    && !!navigator.clipboard
    && typeof navigator.clipboard.write === 'function'
  if (!hasClipboard) return Promise.resolve({ ok: false as const, reason: 'unsupported' as const })
  let blobFailure: CopyPngFailReason | null = null
  const blobPromise = new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob)
        else {
          blobFailure = 'blob-null'
          reject(new Error('blob-null'))
        }
      }, 'image/png')
    } catch (err) {
      blobFailure = err instanceof DOMException && err.name === 'SecurityError' ? 'tainted' : 'blob-null'
      reject(err)
    }
  })
  void blobPromise.catch(() => { /* 避免 ClipboardItem 不支持时未处理 rejection / avoid unhandled rejection when ClipboardItem is unsupported */ })
  try {
    const item = new ClipboardItem({ 'image/png': blobPromise })
    return navigator.clipboard.write([item]).then(
      () => ({ ok: true as const }),
      (err) => ({ ok: false as const, reason: mapClipboardError(err, blobFailure) }),
    )
  } catch (err) {
    return Promise.resolve({ ok: false as const, reason: mapClipboardError(err, blobFailure) })
  }
}

/** 快速下载当前视口 PNG；不触发 onExported 或 host 上报。 / Quick-download the current viewport PNG without onExported or host reporting. */
export async function runQuickExportPng(ctx: QuickActionContext): Promise<void> {
  const { t, notify } = ctx
  if (!ctx.map) {
    notify('fail', t('export.captureFailed'))
    return
  }
  const canvas = await renderViewportPng(ctx.map, {
    rows: ctx.rows,
    corner: ctx.corner,
    collapsed: ctx.collapsed,
    t,
  })
  if (!canvas) {
    notify('fail', t('export.quickFailed'), 4500)
    return
  }
  const filename = exportFilename(ctx.title)
  const ok = await downloadCanvasBlob(canvas, filename)
  if (!ok) {
    notify('fail', t('export.downloadFailed'), 4500)
    return
  }
  const done = t('export.quickDone', { name: filename })
  if (hasVisibleTile3D(ctx.layers)) {
    notify('ok', `${done}${t('export.tile3dShortHint')}`, 4200)
  } else {
    notify('ok', done)
  }
}

/** 复制当前视口 PNG 到剪贴板；失败给出降级指引 toast。 / Copy the current viewport PNG to clipboard, with fallback guidance on failure. */
export async function runCopyPng(ctx: QuickActionContext): Promise<void> {
  const { t, notify } = ctx
  if (!ctx.map) {
    notify('fail', t('export.captureFailed'))
    return
  }
  const canvas = await renderViewportPng(ctx.map, {
    rows: ctx.rows,
    corner: ctx.corner,
    collapsed: ctx.collapsed,
    t,
  })
  if (!canvas) {
    notify('fail', t('export.quickFailed'), 4500)
    return
  }
  const res = await copyCanvasToClipboard(canvas)
  if (res.ok) {
    const done = t('export.copied')
    if (hasVisibleTile3D(ctx.layers)) {
      notify('ok', `${done}${t('export.tile3dShortHint')}`, 4200)
    } else {
      notify('ok', done)
    }
    return
  }
  const msg = res.reason === 'unsupported'
    ? t('export.copyUnsupported')
    : res.reason === 'denied'
      ? t('export.copyDenied')
      : res.reason === 'tainted'
        ? t('export.copyTainted')
        : t('export.copyFailed')
  notify('fail', msg, 5000)
}
