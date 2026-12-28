/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 运行态承载形态与浏览器能力探测（Surface Profile）。
 * 自动区分独立桌面浏览器（desktop）、Agent/Harness 内嵌 WebView-iframe（embedded）与 DSH 宿主插件（host-plugin），
 * 并提供零依赖纯函数探测 + 响应式 React Hook，供布局互斥、保存降级、顶栏瘦身与 WebGL 容错共用。
 */
import { useEffect, useState } from 'react'
import type { ClientHostKind } from './types.js'

export type SurfaceMode = 'desktop' | 'embedded' | 'host-plugin'
export type ConnectionState = 'connected' | 'reconnecting' | 'disconnected'

export interface SurfaceProfile {
  /** 当前承载形态：独立桌面浏览器 / 内嵌 WebView-iframe / DSH 插件槽位。 */
  readonly mode: SurfaceMode
  /** 是否处于紧凑模式（内嵌态、URL ?compact=1 或视口宽度 < 960px）。 */
  readonly compact: boolean
  /** 是否展示工作台顶栏（独立 / 内嵌 / DSH 宿主默认展示；仅显式 ?topbar=0 或调用方传入 showTopBar=false 时关闭）。 */
  readonly showTopBar: boolean
  /** 当前是否运行在 iframe 内部。 */
  readonly isIframe: boolean
  /** 当前窗口/容器 CSS 宽度（px）。 */
  readonly viewportWidth: number
  /** 当前环境是否允许原生 File System Access API（showSaveFilePicker）。 */
  readonly canFileSystemPicker: boolean
  /** 当前环境是否支持异步剪贴板写入。 */
  readonly canClipboardWrite: boolean
  /** 是否应展示「↗ 在外部浏览器打开」一键弹出按钮（仅 embedded 态为 true）。 */
  readonly canPopout: boolean
  /** 弹出到独立桌面浏览器的目标 URL（自动剥离 embed/compact/topbar 参数，保留 session/lang/theme）。 */
  readonly popoutUrl: string | null
  /** 建议的宽面板默认停靠方位（窄屏与内嵌态默认 bottom，避免右侧抽屉压扁地图）。 */
  readonly defaultDrawerDock: 'right' | 'bottom'
  /** 窄屏或内嵌态下左右抽屉是否互斥展开。 */
  readonly exclusiveDrawers: boolean
  /** 内嵌或窄屏下是否建议默认收起左侧图层栏以保留 ≥85% 画布面积。 */
  readonly preferCollapsedLayerPanel: boolean
}

export interface SurfaceDetectInput {
  hostKind?: ClientHostKind
  search?: string
  href?: string
  isIframe?: boolean
  viewportWidth?: number
  hasSaveFilePicker?: boolean
  hasClipboard?: boolean
  userAgent?: string
  explicitShowTopBar?: boolean
}

const COMPACT_VIEWPORT_BREAKPOINT = 960
const EXCLUSIVE_DRAWER_BREAKPOINT = 1180

const EMBEDDED_UA_RE = /\b(Electron|VSCode|Cursor|Orca|WebView|wv)\b/i

function parseBoolParam(raw: string | null): boolean | null {
  if (raw === null) return null
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes') return true
  if (v === '0' || v === 'false' || v === 'no') return false
  return null
}

/** 根据当前 URL 生成独立桌面浏览器弹出链接（剥离 embed/compact/topbar，保留同一 sessionId 与语言/主题）。 */
export function buildDesktopPopoutUrl(href: string): string | null {
  if (!href) return null
  try {
    const u = new URL(href)
    u.searchParams.delete('embed')
    u.searchParams.delete('compact')
    u.searchParams.delete('topbar')
    return u.toString()
  } catch {
    return null
  }
}

/** 纯函数环境探测（可在 Node 单测与浏览器中无副作用调用）。 */
export function detectSurfaceProfile(input: SurfaceDetectInput = {}): SurfaceProfile {
  const win = typeof window !== 'undefined' ? window : undefined
  const nav = typeof navigator !== 'undefined' ? navigator : undefined

  const search = input.search ?? win?.location?.search ?? ''
  const href = input.href ?? win?.location?.href ?? ''
  const params = new URLSearchParams(search)

  const embedParam = parseBoolParam(params.get('embed'))
  const compactParam = parseBoolParam(params.get('compact'))
  const topbarParam = parseBoolParam(params.get('topbar'))

  let isIframe = input.isIframe
  if (isIframe === undefined) {
    try {
      isIframe = Boolean(win && win.self !== win.top)
    } catch {
      // 跨域 iframe 访问 window.top 可能抛 SecurityError，此时必然处于 iframe 内
      isIframe = true
    }
  }

  const viewportWidth = input.viewportWidth ?? (win ? win.innerWidth : 1440)
  const ua = input.userAgent ?? nav?.userAgent ?? ''
  const looksLikeEmbeddedWebView = EMBEDDED_UA_RE.test(ua)

  let mode: SurfaceMode
  if (input.hostKind === 'dsh') {
    mode = 'host-plugin'
  } else if (input.hostKind === 'desktop') {
    // Electron 桌面壳虽然 UA 含 Electron，但由专用 Desktop 适配层托管，始终按 desktop 形态处理
    mode = 'desktop'
  } else if (embedParam === true) {
    mode = 'embedded'
  } else if (embedParam === false) {
    mode = 'desktop'
  } else if (isIframe || looksLikeEmbeddedWebView) {
    mode = 'embedded'
  } else {
    mode = 'desktop'
  }

  const compact = compactParam !== null
    ? compactParam
    : mode === 'embedded' || viewportWidth < COMPACT_VIEWPORT_BREAKPOINT

  const showTopBar = topbarParam !== null
    ? topbarParam
    : input.explicitShowTopBar !== undefined
      ? input.explicitShowTopBar
      : true

  const hasPickerFn = input.hasSaveFilePicker ?? Boolean(
    win && typeof (win as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function',
  )
  // iframe 或受限 WebView 内 File System Access API 常抛 SecurityError 或静默失效，统一禁止并走后端降级路径
  const canFileSystemPicker = hasPickerFn && !isIframe && mode !== 'embedded'

  const canClipboardWrite = input.hasClipboard ?? Boolean(nav?.clipboard && typeof nav.clipboard.writeText === 'function')
  const canPopout = mode === 'embedded' && Boolean(href)
  const popoutUrl = canPopout ? buildDesktopPopoutUrl(href) : null

  const exclusiveDrawers = mode === 'embedded' || viewportWidth < EXCLUSIVE_DRAWER_BREAKPOINT
  const defaultDrawerDock: 'right' | 'bottom' = mode === 'embedded' || viewportWidth < EXCLUSIVE_DRAWER_BREAKPOINT
    ? 'bottom'
    : 'right'
  const preferCollapsedLayerPanel = mode === 'embedded' || viewportWidth < COMPACT_VIEWPORT_BREAKPOINT

  return {
    mode,
    compact,
    showTopBar,
    isIframe,
    viewportWidth,
    canFileSystemPicker,
    canClipboardWrite,
    canPopout,
    popoutUrl,
    defaultDrawerDock,
    exclusiveDrawers,
    preferCollapsedLayerPanel,
  }
}

/** 响应式 Hook：窗口尺寸变化时自动刷新 SurfaceProfile（桌面拉窄 ↔ 拉宽平滑自适应）。 */
export function useSurfaceProfile(
  hostKind?: ClientHostKind,
  explicitShowTopBar?: boolean,
): SurfaceProfile {
  const [profile, setProfile] = useState<SurfaceProfile>(() =>
    detectSurfaceProfile({ hostKind, explicitShowTopBar }),
  )

  useEffect(() => {
    const refresh = () => {
      const next = detectSurfaceProfile({ hostKind, explicitShowTopBar })
      setProfile((prev) => (
        prev.mode === next.mode
        && prev.compact === next.compact
        && prev.showTopBar === next.showTopBar
        && prev.exclusiveDrawers === next.exclusiveDrawers
        && prev.defaultDrawerDock === next.defaultDrawerDock
        && prev.preferCollapsedLayerPanel === next.preferCollapsedLayerPanel
        && prev.canFileSystemPicker === next.canFileSystemPicker
        && prev.popoutUrl === next.popoutUrl
          ? prev
          : next
      ))
    }
    refresh()
    if (typeof window === 'undefined') return
    let rafId = 0
    const onResize = () => {
      if (rafId) return
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        refresh()
      })
    }
    window.addEventListener('resize', onResize, { passive: true })
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
      window.removeEventListener('resize', onResize)
    }
  }, [hostKind, explicitShowTopBar])

  return profile
}
