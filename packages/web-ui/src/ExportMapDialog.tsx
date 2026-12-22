/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import type { JSX } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Map as MapLibreMap } from 'maplibre-gl'
import styles from './webgis.module.css'
import {
  EXPORT_DPIS,
  EXPORT_LAYOUT_STYLES,
  EXPORT_PAPERS,
  exportMetersPerOutputPixel,
  exportOutputSize,
  exportPaperOf,
  layoutPage,
  exportFilename,
  normalizeExportDpi,
  normalizeExportLayoutStyle,
  normalizeExportOrientation,
  normalizeExportPaper,
  paperSupportsOrientation,
  type ExportLayoutStyle,
  type ExportOrientation,
  type ExportPaperDef,
  type ExportPaperId,
} from './export-layout.js'
import {
  captureMapLocator,
  captureMapRaster,
  composeExportImage,
  canvasToDataUrl,
  waitMapIdle,
  type ExportComposeOpts,
} from './map-export.js'
import {
  buildLegendModel,
  legendDisplayRows,
  type LegendSource,
} from './legend-model.js'
import { withTemporaryLayerFilter } from './export-layer-filter.js'
import { downloadCanvasBlob } from './quick-export.js'
import type { WebgisT } from './webgis-i18n.js'

/** 出图弹窗输入图层摘要（结构兼容 MapView LayerSummary 所需字段）。 / Input layer summary for ExportMapDialog (structurally compatible with MapView LayerSummary). */
interface ExportLayerSummary extends LegendSource {
  /** 图层模式（用于 3D Tiles 未捕获提示）。 / Layer mode (for the 3D Tiles exclusion hint). */
  mode?: string
  bbox?: [number, number, number, number] | null
}

/** 正在进行的动作：预览 / 导出（下载）/ 发给 Agent。 / In-progress action: preview / export (download) / send to Agent. */
type BusyKind = 'preview' | 'export' | 'send' | null

/** host 出图请求预填（webgis_export_map 参数；结构兼容 session ExportRequestParams）。 / Host map export prefill (webgis_export_map params; compatible with session ExportRequestParams). */
export interface ExportPrefill {
  title?: string
  subtitle?: string
  layerIds?: string[]
  legend?: boolean
  north?: boolean
  scale?: boolean
  note?: string
  extent?: 'view' | 'all'
  paper?: ExportPaperId
  orientation?: ExportOrientation
  dpi?: number
  style?: ExportLayoutStyle
  /** 客户端字段：来自 AI exportRequest.seq，用于弹窗已打开时识别新请求并重新初始化。 / Client-only field: AI exportRequest.seq used to re-initialize an already-open dialog on a new request. */
  seq?: number
}

type ExportTextKey = Parameters<WebgisT>[0]

const STYLE_NAME_KEY: Record<ExportLayoutStyle, ExportTextKey> = {
  classic: 'export.styleClassic',
  editorial: 'export.styleEditorial',
  mapRight: 'export.styleMapRight',
  mapLeft: 'export.styleMapLeft',
}

const STYLE_DESC_KEY: Record<ExportLayoutStyle, ExportTextKey> = {
  classic: 'export.styleClassicDesc',
  editorial: 'export.styleEditorialDesc',
  mapRight: 'export.styleMapRightDesc',
  mapLeft: 'export.styleMapLeftDesc',
}

const STYLE_THUMB_KEY: Record<ExportLayoutStyle, string> = {
  classic: 'exportThumbClassic',
  editorial: 'exportThumbEditorial',
  mapRight: 'exportThumbMapRight',
  mapLeft: 'exportThumbMapLeft',
}

function fmtPx(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** 纸张选项的文字：纸张带毫米尺寸，屏幕尺寸带像素，跟随窗口不带。 / Paper option label: paper shows mm size, screen presets show px, window mode shows title only. */
function paperOptionLabel(paper: ExportPaperDef, t: WebgisT): string {
  if (paper.group === 'window') return t('export.paperWindow')
  if (paper.group === 'paper') return `${paper.id.toUpperCase()} · ${paper.w} × ${paper.h} mm`
  const name = paper.id === 'uhd' ? '4K' : t('export.paperFhd')
  return `${name} · ${paper.w} × ${paper.h}`
}

/** 折叠头摘要里用的短名称。 / Short paper name used in collapsed section summary. */
function paperShortName(paper: ExportPaperDef, t: WebgisT): string {
  if (paper.group === 'window') return t('export.paperWindow')
  if (paper.group === 'paper') return paper.id.toUpperCase()
  return paper.id === 'uhd' ? '4K' : t('export.paperFhd')
}

/**
 * 出图弹窗：选择标题/副标题/图层/组件/范围/纸张/方向/分辨率/样式/高清 2×，预览 / 导出 / 发给 Agent。
 * 设置区按「图层」「版式与输出」两组折叠，折叠头右侧回显当前参数摘要；
 * 底部动作条固定（预览 / 导出 / 发给 Agent），弹窗打开时自动渲染一次初始预览。
 * 导出会临时 fit 到选中图层范围（若选 all）并恢复相机；未勾选的可见图层在截图期间临时隐藏并完整恢复；
 * 截图前把地图容器临时调成页面上地图矩形的宽高比，地图铺满不留白边。
 *
 * Map export dialog: configure title/subtitle/layers/elements/extent/paper/orientation/DPI/style/2x HD, and preview / export / send to Agent.
 * Settings are grouped into collapsible "Layers" and "Layout & Output" sections with live parameter summaries;
 * fixed footer action bar renders an initial preview automatically on open.
 * Temporarily fits to selected layers (when extent='all') and restores camera; unselected visible layers are hidden during capture and restored afterward;
 * resizes map container aspect ratio before capture to avoid whitespace.
 */
export function ExportMapDialog(props: {
  open: boolean
  onClose: () => void
  layers: ExportLayerSummary[]
  mapRef: { current: MapLibreMap | null }
  t: WebgisT
  /** 每次导出（下载或发给 Agent）都回调一次：上传 host → 解除 webgis_export_map 的等待 + 更新「最近一次出图」。 / Invoked on every export (download or send to Agent): uploads to host to resolve pending webgis_export_map and update last export. */
  onExported?: (dataUrl: string, width: number, height: number, title: string) => void | Promise<void>
  /** 「发给 Agent」成功后的回调（父组件负责关窗与提示）。 / Callback after "Send to Agent" succeeds (parent handles closing and toast). */
  onSentToAgent?: () => void
  /** host 出图请求预填（webgis_export_map）。 / Host export request prefill (webgis_export_map). */
  prefill?: ExportPrefill | null
  /** 导出期间临时隐藏 Deck / 3D Tiles 图层（null 恢复）。 / Temporarily hide Deck / 3D Tiles layers during export (null restores). */
  setExportHiddenLayers?: (ids: string[] | null) => void
  /** 导出成功/失败提示出口。 / Toast callback for export success/failure. */
  onToast?: (kind: 'ok' | 'fail', msg: string, durationMs?: number) => void
}): JSX.Element | null {
  const { t } = props
  const tRef = useRef(t)
  tRef.current = t
  const [title, setTitle] = useState('')
  const [subtitle, setSubtitle] = useState('')
  const visibleIds = useRef<string[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [showLegend, setShowLegend] = useState(true)
  const [showNorth, setShowNorth] = useState(true)
  const [showScale, setShowScale] = useState(true)
  const [showLocator, setShowLocator] = useState(true)
  const [note, setNote] = useState(() => t('export.attribution'))
  /** 版权注记是否为「未显式提供」状态：默认值跟随语言切换，AI 显式 note 不覆盖。 / Whether attribution note is pristine (default follows locale switches; explicit AI note is preserved). */
  const notePristineRef = useRef(true)
  const [extent, setExtent] = useState<'view' | 'all'>('view')
  const [paper, setPaper] = useState<ExportPaperId>('A4')
  const [orientation, setOrientation] = useState<ExportOrientation>('portrait')
  const [dpi, setDpi] = useState<number>(150)
  const [layoutStyle, setLayoutStyle] = useState<ExportLayoutStyle>('classic')
  const [scale2, setScale2] = useState(false)
  const [busyKind, setBusyKind] = useState<BusyKind>(null)
  const [err, setErr] = useState('')
  /** 两个设置分组的折叠态（默认展开）。 / Collapsed state of the two settings sections (expanded by default). */
  const [openLayers, setOpenLayers] = useState(true)
  const [openOutput, setOpenOutput] = useState(true)
  const previewRef = useRef<HTMLCanvasElement | null>(null)
  const busyRef = useRef(false)
  const actionSeqRef = useRef(0)
  const wasOpenRef = useRef(false)
  const lastSeqRef = useRef<number | null>(null)
  const initializedWithLayersRef = useRef(false)

  // 语言切换：版权注记仍是默认值时跟着换语言（显式 note 由 AI 提供，不覆盖）。 / Locale switch: update default attribution note if pristine (do not overwrite explicit AI note).
  useEffect(() => {
    if (notePristineRef.current) setNote(t('export.attribution'))
  }, [t])

  const initRef = useRef<() => void>(() => {})
  initRef.current = () => {
    const ids = props.layers.filter((l) => l.visible !== false).map((l) => l.id)
    visibleIds.current = ids
    const p = props.prefill
    const chosen = p?.layerIds && p.layerIds.length ? ids.filter((id) => p.layerIds!.includes(id)) : ids
    setSelected(new Set(chosen))
    setErr('')
    setTitle(typeof p?.title === 'string' ? p.title : '')
    setSubtitle(typeof p?.subtitle === 'string' ? p.subtitle : '')
    setShowLegend(p?.legend ?? true)
    setShowNorth(p?.north ?? true)
    setShowScale(p?.scale ?? true)
    const hasNote = p?.note != null && p.note.trim() !== ''
    notePristineRef.current = !hasNote
    setNote(hasNote ? p.note! : tRef.current('export.attribution'))
    setExtent(p?.extent === 'all' ? 'all' : 'view')
    setPaper(normalizeExportPaper(p?.paper))
    setOrientation(normalizeExportOrientation(p?.orientation))
    setDpi(normalizeExportDpi(p?.dpi))
    setLayoutStyle(normalizeExportLayoutStyle(p?.style))
    initializedWithLayersRef.current = ids.length > 0
  }

  // 打开时初始化一次；弹窗已打开时仅在新 AI seq 到达时重新初始化（轮询刷新 layers/prefill 引用不重置表单）。 / Initialize once on open; while open only a new AI seq re-initializes (polling refreshes of layers/prefill do not reset the form).
  useEffect(() => {
    if (!props.open) {
      wasOpenRef.current = false
      return
    }
    const seq = props.prefill?.seq ?? null
    const justOpened = !wasOpenRef.current
    const newPrefill = seq !== null && seq !== lastSeqRef.current
    if (!justOpened && !newPrefill) return
    wasOpenRef.current = true
    lastSeqRef.current = seq
    initRef.current()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, props.prefill?.seq])

  // 打开早于图层到达时的兜底：首次可见图层到达且用户未手动改动 selected 时补一次初始化。 / Layers-ready fallback when the dialog opens before layers arrive.
  const visibleLayerIds = props.layers.filter((l) => l.visible !== false).map((l) => l.id)
  const visibleIdsKey = visibleLayerIds.join('\u0001')
  useEffect(() => {
    if (!props.open || initializedWithLayersRef.current) return
    if (visibleLayerIds.length === 0) return
    initializedWithLayersRef.current = true
    initRef.current()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, visibleIdsKey])

  const toggle = (id: string): void => {
    initializedWithLayersRef.current = true
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const legendModel = buildLegendModel(props.layers, { ids: [...selected], t })
  const legendRows = legendDisplayRows(legendModel)
  const visibleCount = visibleLayerIds.length
  const paperDef = exportPaperOf(paper)
  const canOrient = paperSupportsOrientation(paper)
  const effOrientation: ExportOrientation = canOrient ? orientation : 'landscape'
  const hasSelectedTile3d = props.layers.some((l) => l.visible !== false && l.mode === 'tile3d' && selected.has(l.id))
  const noLayers = selected.size === 0 || visibleCount === 0

  /** 若选 all：把相机临时 fit 到选中层并集 bbox；返回恢复函数。 / When extent='all', temporarily fit camera to union bbox of selected layers and return a restore callback. */
  const prepareExtent = async (map: MapLibreMap): Promise<() => void> => {
    if (extent !== 'all') return () => {}
    const chosen = props.layers.filter((l) => selected.has(l.id) && l.bbox)
    const west = chosen.length > 0 ? Math.min(...chosen.map((l) => l.bbox![0])) : NaN
    const south = chosen.length > 0 ? Math.min(...chosen.map((l) => l.bbox![1])) : NaN
    const east = chosen.length > 0 ? Math.max(...chosen.map((l) => l.bbox![2])) : NaN
    const north = chosen.length > 0 ? Math.max(...chosen.map((l) => l.bbox![3])) : NaN
    const cam = map.getCenter()
    const zoom0 = map.getZoom()
    const bearing0 = map.getBearing()
    const pitch0 = map.getPitch()
    const restore = (): void => {
      map.jumpTo({ center: [cam.lng, cam.lat], zoom: zoom0, bearing: bearing0, pitch: pitch0 })
    }
    if (chosen.length === 0 || !Number.isFinite(west) || west >= east || south >= north) return restore
    map.fitBounds([[west, south], [east, north]], { padding: 60, duration: 600, maxZoom: 16 })
    await waitMapIdle(map)
    return restore
  }

  // prepareExtent 依赖 selected/extent/props.layers；经 ref 读取最新闭包，不扩大 build 依赖。 / Read the latest prepareExtent via ref without widening build dependencies.
  const prepareExtentRef = useRef(prepareExtent)
  prepareExtentRef.current = prepareExtent

  /** 组装 PNG（预览或导出共用），返回画布；未勾选的可见图层在截图期间临时隐藏并在 finally 中恢复。 / Compose PNG canvas (shared by preview and export); unselected visible layers are temporarily hidden and restored in finally. */
  const build = useCallback(async (): Promise<HTMLCanvasElement | null> => {
    const map = props.mapRef.current
    if (!map) return null
    setErr('')
    let restore = (): void => {}
    try {
      restore = await prepareExtentRef.current(map)
      const unselectedVisibleIds = props.layers
        .filter((l) => l.visible !== false && !selected.has(l.id))
        .map((l) => l.id)
      return await withTemporaryLayerFilter(
        {
          map,
          hiddenLayerIds: unselectedVisibleIds,
          setOverlayHidden: props.setExportHiddenLayers,
        },
        async () => {
          const container = map.getContainer()
          const win = { w: Math.max(1, container.clientWidth), h: Math.max(1, container.clientHeight) }
          const scale = scale2 ? 2 : 1
          const layoutOpts = {
            style: layoutStyle,
            title: title.trim() || undefined,
            subtitle: subtitle.trim() || undefined,
            legend: showLegend,
            north: showNorth,
            scale: showScale,
            note: note.trim() || undefined,
            locator: showLocator,
          }
          // 先按目标尺寸算出版式，得到地图矩形的宽高比；截图时把地图容器调成这个比例 / Compute target layout first to get map rect aspect ratio, then resize map container accordingly during capture
          const preset = exportOutputSize(paper, effOrientation, dpi, win)
          const preLayout = layoutPage(
            paperDef.group === 'window' ? win.w * scale : preset.w,
            paperDef.group === 'window' ? win.h * scale : preset.h,
            legendRows,
            layoutOpts,
          )
          const raster = await captureMapRaster(map, scale, preLayout.map.w / Math.max(1, preLayout.map.h))
          if (!raster) throw new Error(t('export.captureFailed'))
          const out = paperDef.group === 'window' ? { w: raster.width, h: raster.height } : preset
          const layout = layoutPage(out.w, out.h, legendRows, layoutOpts)
          // 比例尺：每个输出像素对应的米数（512px 瓦片系数，÷ dpr，÷ cover 缩放系数） / Scale bar: meters per output pixel (512px tile factor, divided by dpr and cover scale)
          const mPerOut = exportMetersPerOutputPixel({
            latDeg: map.getCenter().lat,
            zoom: map.getZoom(),
            dpr: window.devicePixelRatio || 1,
            mapRectW: layout.map.w,
            mapRectH: layout.map.h,
            rasterW: raster.width,
            rasterH: raster.height,
          })
          let locatorRaster: HTMLCanvasElement | null = null
          if (showLocator && layoutStyle === 'editorial' && layout.locator) {
            locatorRaster = await captureMapLocator(map, layout.locator.box.w / Math.max(1, layout.locator.box.h))
          }
          const opts: ExportComposeOpts = { ...layoutOpts, layoutStyle, metersPerPixel: mPerOut, legendCaption: t('export.sectionLayers') }
          return composeExportImage({ raster, outW: out.w, outH: out.h, rows: legendRows, opts, locatorRaster })
        },
      )
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      return null
    } finally {
      restore()
    }
  }, [extent, selected, title, subtitle, showLegend, showNorth, showScale, showLocator, note, paper, paperDef.group, effOrientation, dpi, layoutStyle, scale2, legendRows, props.layers, props.mapRef, props.setExportHiddenLayers, t])

  const runPreview = async (): Promise<void> => {
    if (busyRef.current) return
    if (selected.size === 0 || visibleCount === 0) return
    const mySeq = ++actionSeqRef.current
    busyRef.current = true
    setBusyKind('preview')
    try {
      const canvas = await build()
      if (!canvas || mySeq !== actionSeqRef.current) return
      const cv = previewRef.current
      if (!cv) return
      const ctx = cv.getContext('2d')
      const maxW = 480
      const s = Math.min(1, maxW / canvas.width)
      cv.width = Math.round(canvas.width * s)
      cv.height = Math.round(canvas.height * s)
      ctx?.drawImage(canvas, 0, 0, cv.width, cv.height)
    } finally {
      if (actionSeqRef.current === mySeq) {
        busyRef.current = false
        setBusyKind(null)
      }
    }
  }

  // 打开弹窗后自动渲染一次初始预览（与导出同一条组装路径，参数改动用户可再点预览刷新）。 / Render initial preview automatically after opening (uses same pipeline as export; user can click Preview after edits).
  const previewOnceRef = useRef<() => Promise<void>>(async () => {})
  previewOnceRef.current = runPreview
  useEffect(() => {
    if (!props.open) return
    const id = window.setTimeout(() => { void previewOnceRef.current() }, 120)
    return () => window.clearTimeout(id)
  }, [props.open])

  const requestClose = (): void => {
    if (busyRef.current) {
      actionSeqRef.current++
      busyRef.current = false
      setBusyKind(null)
    }
    props.onClose()
  }
  const requestCloseRef = useRef(requestClose)
  requestCloseRef.current = requestClose

  // Esc 关闭 / 取消（进行中的构建结果作废，但后台 finally 仍恢复隐藏层与相机）。 / Esc close/cancel: invalidate in-flight build results while finally still restores layers and camera.
  useEffect(() => {
    if (!props.open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      requestCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [props.open])

  const runExport = async (toAi: boolean): Promise<void> => {
    if (busyRef.current) return
    if (selected.size === 0 || visibleCount === 0) {
      const msg = t('export.noLayersSelected')
      setErr(msg)
      props.onToast?.('fail', msg, 3200)
      return
    }
    const mySeq = ++actionSeqRef.current
    busyRef.current = true
    setBusyKind(toAi ? 'send' : 'export')
    try {
      const canvas = await build()
      if (!canvas || mySeq !== actionSeqRef.current) return
      let dataUrl: string
      try {
        dataUrl = canvasToDataUrl(canvas)
      } catch (e) {
        const msg = e instanceof DOMException && e.name === 'SecurityError'
          ? t('export.copyTainted')
          : t('export.captureFailed')
        setErr(msg)
        props.onToast?.('fail', msg, 4500)
        return
      }
      if (toAi) {
        if (props.onExported) {
          try {
            await props.onExported(dataUrl, canvas.width, canvas.height, title)
          } catch {
            const msg = t('export.uploadFailed')
            setErr(msg)
            props.onToast?.('fail', msg, 4500)
            return
          }
        } else {
          const ok = await downloadCanvasBlob(canvas, exportFilename(title))
          if (!ok) {
            const msg = t('export.downloadFailed')
            setErr(msg)
            props.onToast?.('fail', msg, 4500)
            return
          }
        }
        if (mySeq === actionSeqRef.current) props.onSentToAgent?.()
        return
      }
      // 纯下载路径：先落文件，再后台上报，绝不让宿主上传阻塞下载 / Download path: save the file first, then report to host fire-and-forget
      const ok = await downloadCanvasBlob(canvas, exportFilename(title))
      if (!ok) {
        if (mySeq !== actionSeqRef.current) return
        const msg = t('export.downloadFailed')
        setErr(msg)
        props.onToast?.('fail', msg, 4500)
        return
      }
      if (mySeq !== actionSeqRef.current) return
      props.onToast?.('ok', t('export.saved'))
      if (props.onExported) {
        void Promise.resolve(props.onExported(dataUrl, canvas.width, canvas.height, title))
          .catch(() => { props.onToast?.('fail', t('export.uploadFailed'), 4500) })
      }
    } finally {
      if (actionSeqRef.current === mySeq) {
        busyRef.current = false
        setBusyKind(null)
      }
    }
  }

  /** 当前设置下的输出像素（「跟随窗口」取地图窗口当前大小）。 / Output pixel dimensions under current settings ('window' uses current map container size). */
  const mapContainer = props.mapRef.current?.getContainer()
  const outSize = exportOutputSize(paper, effOrientation, dpi, { w: mapContainer?.clientWidth ?? 0, h: mapContainer?.clientHeight ?? 0 })

  /** 折叠头摘要：组件 · 范围 · 纸张与方向 · 分辨率 · 样式。 / Collapsed header summary: elements · extent · paper & orientation · DPI · style. */
  const outputSummary = ((): string => {
    const comps = [showLegend ? t('export.legend') : '', showNorth ? t('export.north') : '', showScale ? t('export.scale') : '']
      .filter(Boolean)
    const parts: string[] = []
    parts.push(comps.length > 0 ? comps.join('·') : t('export.summaryNone'))
    parts.push(extent === 'all' ? t('export.extentAll') : t('export.extentView'))
    const paperName = paperShortName(paperDef, t)
    parts.push(canOrient
      ? `${paperName} ${effOrientation === 'landscape' ? t('export.orientationLandscape') : t('export.orientationPortrait')}`
      : paperName)
    if (canOrient) parts.push(`${dpi} DPI`)
    parts.push(t(STYLE_NAME_KEY[layoutStyle]))
    return parts.join(' | ')
  })()

  if (!props.open) return null
  const busy = busyKind !== null
  const previewHidden = noLayers
  return (
    <div className={styles.exportOverlay} onPointerDown={requestClose}>
      <div className={styles.exportCard} onPointerDown={(e) => e.stopPropagation()}>
        <div className={styles.exportHead}>
          <span>{t('export.title')}</span>
          <button className={styles.exportClose} onClick={requestClose} title={t('export.close')}>×</button>
        </div>
        <div className={styles.exportBody}>
          <label className={styles.exportField}>
            <span className={styles.exportLabel}>{t('export.titleLabel')}</span>
            <input className={styles.exportInput} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('export.titlePh')} />
          </label>
          <label className={styles.exportField}>
            <span className={styles.exportLabel}>{t('export.subtitleLabel')}</span>
            <input className={styles.exportInput} value={subtitle} onChange={(e) => setSubtitle(e.target.value)} placeholder={t('export.subtitlePh')} />
          </label>

          {/* 分组 1：图层（折叠头右侧回显已选数量） / Group 1: Layers (shows selected count on right of header) */}
          <div className={styles.exportSection}>
            <button type="button" className={styles.exportSectionHead} onClick={() => setOpenLayers((v) => !v)}>
              <span className={styles.exportSectionArrow} aria-hidden="true">{openLayers ? '▾' : '▸'}</span>
              <span className={styles.exportSectionTitle}>{t('export.sectionLayers')}</span>
              <span className={styles.exportSectionSummary}>{t('export.selected', { n: String(selected.size), total: String(visibleCount) })}</span>
            </button>
            {openLayers && (
              <div className={styles.exportSectionBody}>
                <div className={styles.exportLayerList}>
                  {props.layers.filter((l) => l.visible !== false).map((l) => (
                    <label key={l.id} className={styles.exportLayerItem}>
                      <input type="checkbox" checked={selected.has(l.id)} onChange={() => toggle(l.id)} />
                      <span className={styles.exportSwatch} style={{ background: l.fillColor ?? l.color }} />
                      {l.name}
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 分组 2：版式与输出（组件 / 范围 / 纸张 / 方向 / 分辨率 / 样式） / Group 2: Layout & Output (elements / extent / paper / orientation / DPI / style) */}
          <div className={styles.exportSection}>
            <button type="button" className={styles.exportSectionHead} onClick={() => setOpenOutput((v) => !v)}>
              <span className={styles.exportSectionArrow} aria-hidden="true">{openOutput ? '▾' : '▸'}</span>
              <span className={styles.exportSectionTitle}>{t('export.sectionOutput')}</span>
              <span className={styles.exportSectionSummary}>{outputSummary}</span>
            </button>
            {openOutput && (
              <div className={`${styles.exportSectionBody} ${styles.exportSectionBodyScroll}`}>
                <div className={styles.exportRow}>
                  <span className={styles.exportRowLabel}>{t('export.componentsLabel')}</span>
                  <label className={styles.exportCheck}><input type="checkbox" checked={showLegend} onChange={(e) => setShowLegend(e.target.checked)} />{t('export.legend')}</label>
                  <label className={styles.exportCheck}><input type="checkbox" checked={showNorth} onChange={(e) => setShowNorth(e.target.checked)} />{t('export.north')}</label>
                  <label className={styles.exportCheck}><input type="checkbox" checked={showScale} onChange={(e) => setShowScale(e.target.checked)} />{t('export.scale')}</label>
                  <label className={styles.exportCheck}>
                    <input
                      type="checkbox"
                      checked={showLocator && layoutStyle === 'editorial'}
                      disabled={layoutStyle !== 'editorial'}
                      onChange={(e) => setShowLocator(e.target.checked)}
                    />
                    {t('export.locator')}
                  </label>
                </div>
                <div className={styles.exportRow}>
                  <span className={styles.exportRowLabel}>{t('export.extentLabel')}</span>
                  <label className={styles.exportCheck}><input type="radio" name="extent" checked={extent === 'view'} onChange={() => setExtent('view')} />{t('export.extentView')}</label>
                  <label className={styles.exportCheck}><input type="radio" name="extent" checked={extent === 'all'} onChange={() => setExtent('all')} />{t('export.extentAll')}</label>
                </div>
                <div className={styles.exportRow}>
                  <span className={styles.exportRowLabel}>{t('export.paperLabel')}</span>
                  <select
                    className={styles.exportSelect}
                    value={paper}
                    aria-label={t('export.paperLabel')}
                    onChange={(e) => setPaper(normalizeExportPaper(e.target.value))}
                  >
                    <option value="window">{t('export.paperWindow')}</option>
                    <optgroup label={t('export.paperGroupPaper')}>
                      {EXPORT_PAPERS.filter((p) => p.group === 'paper').map((p) => (
                        <option key={p.id} value={p.id}>{paperOptionLabel(p, t)}</option>
                      ))}
                    </optgroup>
                    <optgroup label={t('export.paperGroupScreen')}>
                      {EXPORT_PAPERS.filter((p) => p.group === 'screen').map((p) => (
                        <option key={p.id} value={p.id}>{paperOptionLabel(p, t)}</option>
                      ))}
                    </optgroup>
                  </select>
                </div>
                <div className={styles.exportRow}>
                  <span className={styles.exportRowLabel}>{t('export.orientationLabel')}</span>
                  <div className={styles.exportSeg} role="group" aria-label={t('export.orientationLabel')}>
                    <button
                      type="button"
                      className={`${styles.exportSegBtn}${canOrient && effOrientation === 'portrait' ? ` ${styles.exportSegBtnActive}` : ''}`}
                      aria-pressed={canOrient && effOrientation === 'portrait'}
                      disabled={!canOrient}
                      onClick={() => setOrientation('portrait')}
                    >
                      <span className={styles.exportPageIcon} aria-hidden="true" />
                      {t('export.orientationPortrait')}
                    </button>
                    <button
                      type="button"
                      className={`${styles.exportSegBtn}${effOrientation === 'landscape' ? ` ${styles.exportSegBtnActive}` : ''}`}
                      aria-pressed={effOrientation === 'landscape'}
                      disabled={!canOrient}
                      onClick={() => setOrientation('landscape')}
                    >
                      <span className={`${styles.exportPageIcon} ${styles.exportPageIconWide}`} aria-hidden="true" />
                      {t('export.orientationLandscape')}
                    </button>
                  </div>
                </div>
                <div className={styles.exportRow}>
                  <span className={styles.exportRowLabel}>{t('export.dpiLabel')}</span>
                  <div className={styles.exportSeg} role="group" aria-label={t('export.dpiLabel')}>
                    {EXPORT_DPIS.map((d) => (
                      <button
                        key={d}
                        type="button"
                        className={`${styles.exportSegBtn}${canOrient && dpi === d ? ` ${styles.exportSegBtnActive}` : ''}`}
                        aria-pressed={canOrient && dpi === d}
                        disabled={!canOrient}
                        onClick={() => setDpi(d)}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                  <span className={styles.exportDpiUnit}>{t('export.dpiUnit')}</span>
                  <label className={styles.exportCheck} title={t('export.quality2xTitle')}>
                    <input type="checkbox" checked={scale2} onChange={(e) => setScale2(e.target.checked)} />
                    {t('export.quality2x')}
                  </label>
                  <span className={styles.exportHint}>{t('export.outputPx', { w: fmtPx(outSize.w), h: fmtPx(outSize.h) })}</span>
                </div>
                <div className={styles.exportRowTop}>
                  <span className={styles.exportRowLabel}>{t('export.styleLabel')}</span>
                  <div className={styles.exportStyleGrid} role="group" aria-label={t('export.styleLabel')}>
                    {EXPORT_LAYOUT_STYLES.map((s) => (
                      <button
                        key={s}
                        type="button"
                        className={`${styles.exportStyleCard}${layoutStyle === s ? ` ${styles.exportStyleCardActive}` : ''}`}
                        aria-pressed={layoutStyle === s}
                        onClick={() => setLayoutStyle(s)}
                      >
                        <span className={styles[STYLE_THUMB_KEY[s]]} aria-hidden="true">
                          <i className={styles.exportThumbTitle} />
                          <i className={styles.exportThumbSub} />
                          <i className={styles.exportThumbMap} />
                          <i className={styles.exportThumbPanel} />
                          <i className={styles.exportThumbRamp} />
                        </span>
                        <span className={styles.exportStyleName}>
                          <span className={styles.exportStyleDot} aria-hidden="true" />
                          {t(STYLE_NAME_KEY[s])}
                        </span>
                        <span className={styles.exportStyleDesc}>{t(STYLE_DESC_KEY[s])}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          {hasSelectedTile3d && <div className={styles.exportWarn} role="status">{t('export.tile3dNotCaptured')}</div>}
          {selected.size === 0 && <div className={styles.exportWarn} role="status">{t('export.noLayersSelected')}</div>}
          {err && <div className={styles.exportErr}>{err}</div>}
          <canvas ref={previewRef} className={styles.exportPreview} hidden={previewHidden} />
        </div>
        <div className={styles.exportFooter}>
          <div className={styles.exportActions}>
            <button className={styles.exportBtn} disabled={busy || noLayers} onClick={() => void runPreview()}>{busyKind === 'preview' ? t('export.previewing') : t('export.preview')}</button>
            <button className={styles.exportBtn} disabled={busy || noLayers} onClick={() => void runExport(false)}>{busyKind === 'export' ? t('export.exporting') : t('export.exportPng')}</button>
            <button className={styles.exportBtnPrimary} disabled={busy || noLayers} onClick={() => void runExport(true)}>{busyKind === 'send' ? t('export.sending') : t('export.sendToAgent')}</button>
          </div>
        </div>
      </div>
    </div>
  )
}
