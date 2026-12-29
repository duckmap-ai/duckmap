/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH `shell.overlay` 全帧 GIS 表面组件（GisSurface）：
 * - 严格按需经 `ensure('gis')` 懒加载 `DshGisWorkbench`（零静态引入 MapView / MapLibre / DuckMapWorkbench）；
 * - 实时测算 DSH 左/右侧栏轨道宽度与拖拽分隔条（`--webgis-chat-width`）；
 * - 承载地图顶栏控制按钮、拖拽唤醒热区、工程打开模式确认弹窗、多图层选层弹窗、Toast 与遥测提示。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { setApiLocale } from '@duckmap/web-ui/api-client'
import { ensure } from '@duckmap/web-ui/chunk-loader'
import type { DshGisWorkbenchProps } from '@duckmap/web-ui/dsh-workbench'
import {
  handleGisDropTransfer,
  hasFileDragPayload,
  resolveLayerSelection,
  resolveProjectImportMode,
  showFileEntryToast,
  signalHostDragEnd,
  syncActiveSessionForFileEntry,
  useFileEntryToast,
  usePendingLayerSelection,
  usePendingProjectImport,
} from '@duckmap/web-ui/file-entry'
import {
  resetGisLayout,
  showHostSidebar,
  toggleChatInMaximize,
  toggleMapMaximize,
  useChatMinimized,
  useHostSidebarCollapsed,
  useMapMaximized,
} from '@duckmap/web-ui/gis-layout-store'
import { iframePanesStore } from '@duckmap/web-ui/html-panes-store'
import type { WebgisLocale, WebgisT } from '@duckmap/web-ui/i18n/keys'
import { MultiLayerSelectDialog } from '@duckmap/web-ui/MultiLayerSelectDialog'
import { TelemetryFirstRunNotice } from '@duckmap/web-ui/telemetry/TelemetryFirstRunNotice'
import { DUCKMAP_THEME_ATTR, type DuckmapTheme } from '@duckmap/web-ui/theme'
import { useWebgisMode, webgisModeStore } from '@duckmap/web-ui/webgisMode'
import styles from '@duckmap/web-ui/webgis.module.css'
import { readSyncedDshTheme } from './dsh-theme-sync.js'

const CHAT_W_DEFAULT = 360
const CHAT_W_MIN = 300
const CHAT_W_KEY = 'webgis.chatWidth'
const CHAT_W_VAR = '--webgis-chat-width'

export interface DshSessionRecordLike {
  id: string
  blank?: boolean
  cwd?: unknown
  projectionValues?: { workingDirectory?: unknown }
  retainedBy?: { mainView?: number }
}

export interface DshSessionListSnapshotLike {
  phase?: unknown
  ids: readonly string[]
  byId: Record<string, DshSessionRecordLike | undefined>
}

export interface GisSurfaceProps {
  useSessions: <T>(selector: (state: DshSessionListSnapshotLike) => T) => T
  t: WebgisT
}

function clampChatWidth(w: number): number {
  const max = Math.max(CHAT_W_MIN, Math.round(window.innerWidth * 0.5))
  const n = Math.round(Number.isFinite(w) ? w : CHAT_W_DEFAULT)
  return Math.max(CHAT_W_MIN, Math.min(max, n))
}

function readChatWidth(): number {
  try {
    const raw = localStorage.getItem(CHAT_W_KEY)
    const v = raw == null ? NaN : Number(raw)
    if (Number.isFinite(v) && v > 0) return clampChatWidth(v)
  } catch {
    // 隐私模式或存储不可用
  }
  return CHAT_W_DEFAULT
}

function resolveCurrentLocale(t: WebgisT): WebgisLocale {
  try {
    if (t('meta.lang') === 'en') return 'en'
    if (t('meta.lang') === 'zh') return 'zh'
  } catch {
    // ignore
  }
  if (typeof document !== 'undefined') {
    const lang = document.documentElement.lang?.toLowerCase() ?? ''
    if (lang.startsWith('en')) return 'en'
  }
  return 'zh'
}

/* 顶栏纯图标按钮的简洁线条 SVG（16×16，统一 1.75 线宽）。 / Minimal 16×16 line icons for icon-only topbar buttons. */
function ShowSidebarGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </svg>
  )
}

function ShowChatGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
      <path d="m10 15-3-3 3-3" />
      <path d="M7 12h6" />
    </svg>
  )
}

function HideChatGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
      <path d="m8 9 3 3-3 3" />
      <path d="M17 12h-6" />
    </svg>
  )
}

function MaximizeGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 3H5a2 2 0 0 0-2 2v3" />
      <path d="M16 3h3a2 2 0 0 1 2 2v3" />
      <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
      <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
    </svg>
  )
}

function ExitMaximizeGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 9h5V4" />
      <path d="M20 9h-5V4" />
      <path d="M4 15h5v5" />
      <path d="M20 15h-5v5" />
    </svg>
  )
}

function ExitGisGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15a2 2 0 0 1-2 2H8l-4 3V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z" />
      <path d="M8 9h8" />
      <path d="M8 13h5" />
    </svg>
  )
}

export function GisSurface({ useSessions, t }: GisSurfaceProps): ReactNode {
  const current = useSessions(
    (s) => Object.values(s.byId).find((r) => (r?.retainedBy?.mainView ?? 0) > 0)?.id ?? null,
  ) ?? undefined

  const currentCwd = useSessions((s) => {
    const hit = Object.values(s.byId).find((r) => (r?.retainedBy?.mainView ?? 0) > 0)
    const raw = typeof hit?.cwd === 'string' && hit.cwd.trim()
      ? hit.cwd.trim()
      : (typeof hit?.projectionValues?.workingDirectory === 'string'
        ? hit.projectionValues.workingDirectory.trim()
        : '')
    return raw || null
  }) ?? undefined

  const blank = useSessions((s) => {
    const hit = Object.values(s.byId).find((r) => (r?.retainedBy?.mainView ?? 0) > 0)
    return hit === undefined ? true : Boolean(hit.blank)
  })

  const phase = useSessions((s) => s.phase)
  const idsLen = useSessions((s) => s.ids.length)
  const sessions = useSessions((s) => s)

  const locale = resolveCurrentLocale(t)
  setApiLocale(locale)

  const [theme, setTheme] = useState<DuckmapTheme>(() => readSyncedDshTheme())
  useEffect(() => {
    setTheme(readSyncedDshTheme())
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const root = document.documentElement
    const obs = new MutationObserver(() => {
      setTheme(readSyncedDshTheme())
    })
    obs.observe(root, { attributes: true, attributeFilter: [DUCKMAP_THEME_ATTR] })
    return () => obs.disconnect()
  }, [])

  const mode = useWebgisMode(current)
  const entryToast = useFileEntryToast()
  const pendingProject = usePendingProjectImport()
  const pendingLayerSelection = usePendingLayerSelection()
  syncActiveSessionForFileEntry(current, currentCwd)

  const currentRef = useRef<typeof current>(current)
  currentRef.current = current
  const prevCurrent = useRef<typeof current>(current)
  const gisRef = useRef<HTMLDivElement>(null)
  const lastLeft = useRef<number | null>(null)
  const lastRightbar = useRef<number | null>(null)
  const chatWidthRef = useRef(CHAT_W_DEFAULT)
  const chatMinimized = useChatMinimized()
  const mapMaximized = useMapMaximized()
  const sidebarCollapsed = useHostSidebarCollapsed()
  const chatMinimizedRef = useRef(false)

  const applyChatWidth = (): void => {
    const cw = clampChatWidth(chatWidthRef.current)
    chatWidthRef.current = cw
    document.documentElement.style.setProperty(CHAT_W_VAR, chatMinimizedRef.current ? '0px' : `${cw}px`)
  }
  useEffect(() => {
    chatMinimizedRef.current = chatMinimized
    applyChatWidth()
  }, [chatMinimized])

  const [fileDragging, setFileDragging] = useState(false)
  const [wakeHover, setWakeHover] = useState(false)
  const [mapDropHover, setMapDropHover] = useState(false)
  const [wakeLeftPx, setWakeLeftPx] = useState(0)
  const seenActivateRef = useRef<Record<string, number> | null>(null)

  const [pluginEnabled, setPluginEnabledState] = useState(true)
  useEffect(() => {
    let cancelled = false
    const check = async (): Promise<void> => {
      try {
        const res = await fetch('/webgis/status', { cache: 'no-store' })
        if (!res.ok) return
        const s = (await res.json()) as { enabled: boolean; activateGis?: Record<string, number> }
        if (cancelled) return
        setPluginEnabledState(!!s.enabled)
        const act = s.activateGis ?? {}
        if (seenActivateRef.current === null) {
          seenActivateRef.current = { ...act }
        } else {
          const cid = currentRef.current ?? 'anon'
          const nextSeq = act[cid] ?? 0
          const prevSeq = seenActivateRef.current[cid] ?? 0
          if (nextSeq > prevSeq) {
            seenActivateRef.current[cid] = nextSeq
            if (s.enabled) webgisModeStore.setMode(currentRef.current, 'gis')
          }
          for (const [k, v] of Object.entries(act)) {
            if ((seenActivateRef.current[k] ?? 0) < v) seenActivateRef.current[k] = v
          }
        }
      } catch {
        // 网络错误下一轮重试
      }
    }
    void check()
    const timer = setInterval(check, 1000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (pluginEnabled === false) return
    let dragDepth = 0
    const measureSidebarRight = (): number => {
      const sb = document.querySelector('[data-slot="sidebar"]')
      if (!sb) return 0
      const walk = (el: Element): Element | null => {
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) return el
        for (const c of Array.from(el.children)) {
          const hit = walk(c)
          if (hit) return hit
        }
        return null
      }
      const box = walk(sb)
      return box ? Math.round(box.getBoundingClientRect().right) : 0
    }
    const onWinDragEnter = (e: DragEvent): void => {
      if (!hasFileDragPayload(e.dataTransfer)) return
      dragDepth++
      setWakeLeftPx(measureSidebarRight())
      setFileDragging(true)
    }
    const onWinDragOver = (e: DragEvent): void => {
      if (!hasFileDragPayload(e.dataTransfer)) return
      if (!fileDragging) {
        setWakeLeftPx(measureSidebarRight())
        setFileDragging(true)
      }
    }
    const onWinDragLeave = (e: DragEvent): void => {
      dragDepth = Math.max(0, dragDepth - 1)
      const leftViewport = e.clientX <= 0 || e.clientY <= 0
        || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight
      if (leftViewport) {
        dragDepth = 0
        setFileDragging(false)
        setWakeHover(false)
        setMapDropHover(false)
        signalHostDragEnd()
      } else if (e.relatedTarget === null || dragDepth === 0) {
        dragDepth = 0
        setFileDragging(false)
        setWakeHover(false)
        setMapDropHover(false)
      }
    }
    const resetDrag = (): void => {
      dragDepth = 0
      setFileDragging(false)
      setWakeHover(false)
      setMapDropHover(false)
    }
    window.addEventListener('dragenter', onWinDragEnter, true)
    window.addEventListener('dragover', onWinDragOver, true)
    window.addEventListener('dragleave', onWinDragLeave, true)
    window.addEventListener('drop', resetDrag, true)
    window.addEventListener('dragend', resetDrag, true)
    return () => {
      window.removeEventListener('dragenter', onWinDragEnter, true)
      window.removeEventListener('dragover', onWinDragOver, true)
      window.removeEventListener('dragleave', onWinDragLeave, true)
      window.removeEventListener('drop', resetDrag, true)
      window.removeEventListener('dragend', resetDrag, true)
    }
  }, [pluginEnabled, fileDragging])

  useEffect(() => {
    iframePanesStore.setFileDragging(fileDragging)
  }, [fileDragging])

  useEffect(() => {
    if (pluginEnabled === false && current) webgisModeStore.clearMode(current)
  }, [pluginEnabled, current])

  // 退出 GIS 模式或插件禁用时重置最大化/对话最小化状态，防止 --webgis-chat-width 残留 0px
  // Reset maximize / minimized state when leaving GIS mode or disabling the plugin so --webgis-chat-width never stays 0px
  useEffect(() => {
    if (mode !== 'gis' || pluginEnabled === false) resetGisLayout()
  }, [mode, pluginEnabled])
  useEffect(() => () => resetGisLayout(), [])

  useEffect(() => {
    const prev = prevCurrent.current
    if (prev && prev !== current && (!sessions.byId[prev] || sessions.byId[prev]?.blank)) {
      webgisModeStore.clearMode(prev)
    }
    prevCurrent.current = current
  }, [current, sessions.byId])

  useLayoutEffect(() => {
    const root = document.documentElement
    const el = gisRef.current
    if (mode !== 'gis' || pluginEnabled === false) {
      delete root.dataset.webgisGis
      if (el) el.style.left = ''
      root.style.removeProperty('--webgis-sidebar-width')
      root.style.removeProperty('--webgis-rightbar-width')
      return
    }
    root.dataset.webgisGis = ''
    chatWidthRef.current = readChatWidth()
    root.style.setProperty(CHAT_W_VAR, chatMinimizedRef.current ? '0px' : `${chatWidthRef.current}px`)

    const findSidebarBox = (rootEl: Element): Element | null => {
      const r = rootEl.getBoundingClientRect()
      if (r.width > 0 || r.height > 0) return rootEl
      for (const c of Array.from(rootEl.children)) {
        const found = findSidebarBox(c)
        if (found) return found
      }
      return null
    }
    const frameEl = (): Element | null => {
      const ov = document.querySelector('[data-shell-overlay]')
      return ov ? ov.parentElement : null
    }
    const gridTrackWidth = (idx: number): number => {
      const frame = frameEl()
      if (!frame) return 0
      const tracks = getComputedStyle(frame).gridTemplateColumns.split(/\s+/).filter(Boolean)
      const cell = (idx < 0 ? tracks[tracks.length + idx] : tracks[idx]) ?? ''
      const nums = cell.match(/\d+(?:\.\d+)?/g)
      if (!nums || nums.length === 0) return 0
      const px = Math.max(...nums.map(Number))
      return Number.isFinite(px) && px > 0 ? Math.round(px) : 0
    }
    const measure = () => {
      if (!el) return
      applyChatWidth()
      let left = 0
      const sb = document.querySelector('[data-slot="sidebar"]')
      if (sb) {
        const box = findSidebarBox(sb)
        if (box) left = Math.round(box.getBoundingClientRect().right)
      } else {
        left = gridTrackWidth(0)
      }
      if (lastLeft.current !== left) {
        lastLeft.current = left
        el.style.left = `${left}px`
        root.style.setProperty('--webgis-sidebar-width', `${left}px`)
      }
      const rightbar = gridTrackWidth(-1)
      if (lastRightbar.current !== rightbar) {
        lastRightbar.current = rightbar
        root.style.setProperty('--webgis-rightbar-width', `${rightbar}px`)
      }
    }
    measure()
    window.addEventListener('resize', measure)
    const observers: ResizeObserver[] = []
    const frame = frameEl()
    if (typeof ResizeObserver !== 'undefined') {
      if (frame) {
        const ro = new ResizeObserver(measure)
        ro.observe(frame)
        observers.push(ro)
      }
      const sb = document.querySelector('[data-slot="sidebar"]')
      if (sb) {
        const box = findSidebarBox(sb)
        if (box && box !== frame) {
          const ro2 = new ResizeObserver(measure)
          ro2.observe(box)
          observers.push(ro2)
        }
      }
      const rb = document.querySelector('[data-rightbar-col]')
      if (rb && rb !== frame) {
        const ro3 = new ResizeObserver(measure)
        ro3.observe(rb)
        observers.push(ro3)
      }
    }
    let attrObserver: MutationObserver | undefined
    if (frame && typeof MutationObserver !== 'undefined') {
      attrObserver = new MutationObserver(measure)
      attrObserver.observe(frame, {
        attributes: true,
        attributeFilter: ['style', 'data-rightbar-collapsed', 'data-sidebar-collapsed'],
      })
    }
    return () => {
      delete root.dataset.webgisGis
      if (el) el.style.left = ''
      root.style.removeProperty('--webgis-sidebar-width')
      root.style.removeProperty('--webgis-rightbar-width')
      root.style.removeProperty(CHAT_W_VAR)
      window.removeEventListener('resize', measure)
      observers.forEach((o) => o.disconnect())
      attrObserver?.disconnect()
      lastLeft.current = null
      lastRightbar.current = null
    }
  }, [mode, pluginEnabled])

  const onResizeStart = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const root = document.documentElement
    const handle = e.currentTarget
    const startX = e.clientX
    const startW = chatWidthRef.current
    let last = startW
    let rafId = 0
    handle.dataset.dragging = 'true'
    handle.setPointerCapture(e.pointerId)
    iframePanesStore.setFileDragging(true)
    const flushWidth = (): void => {
      rafId = 0
      root.style.setProperty(CHAT_W_VAR, `${last}px`)
    }
    const onMove = (ev: PointerEvent): void => {
      last = clampChatWidth(startW + (startX - ev.clientX))
      chatWidthRef.current = last
      if (!rafId) rafId = window.requestAnimationFrame(flushWidth)
    }
    const onUp = (): void => {
      if (rafId) {
        window.cancelAnimationFrame(rafId)
        rafId = 0
      }
      root.style.setProperty(CHAT_W_VAR, `${last}px`)
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onUp)
      delete handle.dataset.dragging
      iframePanesStore.setFileDragging(false)
      try { localStorage.setItem(CHAT_W_KEY, String(last)) } catch { /* ignore */ }
    }
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onUp)
  }

  // 按需懒加载 gis chunk（导出 DshGisWorkbench，零 standalone importers）
  const [WorkbenchComp, setWorkbenchComp] = useState<ComponentType<DshGisWorkbenchProps> | null>(null)
  const [mapLoading, setMapLoading] = useState(false)
  useEffect(() => {
    if (mode !== 'gis') return
    let cancelled = false
    setMapLoading(true)
    ensure('gis')
      .then((m) => {
        if (cancelled) return
        const C = m.DshGisWorkbench as ComponentType<DshGisWorkbenchProps> | undefined
        if (C) setWorkbenchComp(() => C)
      })
      .catch((err: unknown) => {
        if (!cancelled) console.warn('[webgis] gis chunk load failed:', err)
      })
      .finally(() => {
        if (!cancelled) setMapLoading(false)
      })
    return () => { cancelled = true }
  }, [mode])

  const surfaceKey = `${String(mode)}|${String(pluginEnabled)}|${String(blank)}|${String(current)}|${String(phase)}|${idsLen}`
  const lastSurfaceKey = useRef('')
  if (lastSurfaceKey.current !== surfaceKey) {
    lastSurfaceKey.current = surfaceKey
    const urlPath = typeof location !== 'undefined' ? `${location.pathname}${location.search}` : ''
    console.info(`[webgis] surface: mode=${String(mode)} enabled=${pluginEnabled} blank=${blank} current=${String(current)} | phase=${String(phase)} ids=${idsLen} url=${urlPath}`)
  }

  if (pluginEnabled === false) return null

  if (mode === 'gis') {
    const onShowSidebar = (): void => {
      if (!showHostSidebar()) showFileEntryToast('fail', t('layer.showSidebarFailed'), 4000)
    }
    const topBarLeft = sidebarCollapsed ? (
      <button
        type="button"
        className={styles.dshTopbarBtn}
        title={t('layer.showSidebar')}
        aria-label={t('layer.showSidebar')}
        data-dsh-show-sidebar=""
        onClick={onShowSidebar}
      >
        <ShowSidebarGlyph />
      </button>
    ) : undefined
    const chatToggleTitle = chatMinimized ? t('layout.showChatPanel') : t('layout.hideChatPanel')
    const maximizeTitle = mapMaximized ? t('layout.exitMaximize') : t('layout.maximizeMap')
    const topBarRight = (
      <>
        {mapMaximized && (
          <button
            type="button"
            className={`${styles.dshTopbarBtn}${!chatMinimized ? ` ${styles.dshTopbarBtnActive}` : ''}`}
            title={chatToggleTitle}
            aria-label={chatToggleTitle}
            aria-pressed={!chatMinimized}
            data-dsh-toggle-chat=""
            onClick={toggleChatInMaximize}
          >
            {chatMinimized ? <ShowChatGlyph /> : <HideChatGlyph />}
          </button>
        )}
        <button
          type="button"
          className={`${styles.dshTopbarBtn}${mapMaximized ? ` ${styles.dshTopbarBtnActive}` : ''}`}
          title={maximizeTitle}
          aria-label={maximizeTitle}
          aria-pressed={mapMaximized}
          data-dsh-maximize-map=""
          onClick={toggleMapMaximize}
        >
          {mapMaximized ? <ExitMaximizeGlyph /> : <MaximizeGlyph />}
        </button>
        <button
          type="button"
          className={styles.dshTopbarBtn}
          title={t('layout.exitGis')}
          aria-label={t('layout.exitGis')}
          data-dsh-exit-gis=""
          onClick={() => {
            webgisModeStore.setMode(current, 'traditional')
            resetGisLayout()
          }}
        >
          <ExitGisGlyph />
        </button>
      </>
    )
    const onMapDragOver = (e: ReactDragEvent<HTMLDivElement>): void => {
      if (!hasFileDragPayload(e.dataTransfer)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!mapDropHover) setMapDropHover(true)
    }
    const onMapDragLeave = (e: ReactDragEvent<HTMLDivElement>): void => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        setMapDropHover(false)
      }
    }
    const onMapDrop = (e: ReactDragEvent<HTMLDivElement>): void => {
      if (!hasFileDragPayload(e.dataTransfer)) return
      e.preventDefault()
      e.stopPropagation()
      signalHostDragEnd()
      setMapDropHover(false)
      setFileDragging(false)
      void handleGisDropTransfer(e.dataTransfer, current)
    }
    return (
      <div
        ref={gisRef}
        className={styles.gisLayer}
        onDragOver={onMapDragOver}
        onDragLeave={onMapDragLeave}
        onDrop={onMapDrop}
      >
        {WorkbenchComp ? (
          <WorkbenchComp
            sessionId={current ?? 'anon'}
            sessionCwd={currentCwd}
            locale={locale}
            theme={theme}
            t={t}
            sidebarCollapsed={sidebarCollapsed}
            topBarLeft={topBarLeft}
            topBarRight={topBarRight}
          />
        ) : (
          <div className={styles.gisLoading}>{mapLoading ? t('gis.mapLoading') : t('gis.mapLoadFailed')}</div>
        )}
        {pendingProject && (
          <div
            className={styles.projectModalBackdrop}
            role="dialog"
            aria-modal="true"
            aria-label={t('project.openTitle')}
            onClick={() => resolveProjectImportMode(null)}
          >
            <div className={styles.projectModalCard} onClick={(e) => e.stopPropagation()}>
              <div className={styles.projectModalTitle}>{t('project.openTitle')}</div>
              <div className={styles.projectModalDesc}>{t('project.openDesc', { name: pendingProject.name })}</div>
              <div className={styles.projectModalActions}>
                <button
                  type="button"
                  className={styles.projectModalBtn}
                  onClick={() => resolveProjectImportMode('merge')}
                >
                  {t('project.appendBtn')}
                </button>
                <button
                  type="button"
                  className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
                  onClick={() => resolveProjectImportMode('replace')}
                >
                  {t('project.replaceBtn')}
                </button>
                <button
                  type="button"
                  className={`${styles.projectModalBtn} ${styles.projectModalBtnGhost}`}
                  onClick={() => resolveProjectImportMode(null)}
                >
                  {t('project.cancelBtn')}
                </button>
              </div>
            </div>
          </div>
        )}
        <MultiLayerSelectDialog
          pending={pendingLayerSelection}
          t={t}
          onCancel={() => resolveLayerSelection()}
        />
        {entryToast && (
          <div
            className={`${styles.entryToast} ${
              entryToast.kind === 'fail'
                ? styles.entryToastFail
                : entryToast.kind === 'ok'
                  ? styles.entryToastOk
                  : styles.entryToastLoading
            }`}
            role="status"
          >
            {entryToast.text}
          </div>
        )}
        {mapDropHover && (
          <div className={styles.mapDropOverlay}>
            <div className={styles.mapDropCard}>
              <div className={styles.mapDropTitle}>{t('entry.dropMapTitle')}</div>
              <div className={styles.mapDropSub}>{t('entry.dropMapSub')}</div>
            </div>
          </div>
        )}
        <TelemetryFirstRunNotice t={t} />
        {!chatMinimized && (
          <div
            className={styles.chatResizer}
            role="separator"
            aria-orientation="vertical"
            title={t('layout.resizeHint')}
            onPointerDown={onResizeStart}
          />
        )}
      </div>
    )
  }

  const wakeZone = fileDragging ? (
    <div
      className={`${styles.wakeDropZone}${wakeHover ? ` ${styles.wakeDropZoneActive}` : ''}`}
      style={{ left: `${wakeLeftPx}px` }}
      onDragOver={(e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!wakeHover) setWakeHover(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setWakeHover(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
        signalHostDragEnd()
        setWakeHover(false)
        setFileDragging(false)
        void handleGisDropTransfer(e.dataTransfer, current)
      }}
    >
      <div className={styles.wakeDropCard}>
        <div className={styles.wakeDropIcon} aria-hidden="true">🗺️</div>
        <div className={styles.wakeDropTitle}>{t('entry.wakeTitle')}</div>
        <div className={styles.wakeDropSub}>{t('entry.wakeSub')}</div>
      </div>
    </div>
  ) : null

  // 空白页入口已迁移到宿主原生槽位 `conversation.hero.options` + `conversation.input.left`，
  // GisSurface 不再在页面中央渲染 ModeSelector 遮罩卡片。
  // Blank-page entry now lives in the native `conversation.hero.options` + `conversation.input.left` slots;
  // GisSurface no longer overlays a centered ModeSelector card.
  return wakeZone
}
