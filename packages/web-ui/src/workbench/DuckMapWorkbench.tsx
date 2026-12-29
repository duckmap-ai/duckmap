/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * @duckmap/web-ui 独立工作台根组件（DuckMapWorkbench）。
 * 用于 MCP 本地浏览器工作台、Electron DuckMap Studio 桌面端及独立 Vite 开发调试：
 * - 自动注册 7 个懒 chunk 的 Vite 原生 ESM 动态 `import()` 工厂（零 DSH loader 依赖）；
 * - 内置极简深/浅色顶栏（品牌标识、连接状态、地图一级菜单插槽、设置抽屉）；
 * - 语言与外观切换收口到设置抽屉；
 * - 完整承载 MapView + LayerPanel + StyleDrawer + SQL Console + Dash + 出版级出图。
 */
import { apiFetch, setApiSessionCwd } from '../api-client.js'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  createStandaloneBridge,
  HostBridgeProvider,
  useSurfaceProfile,
  type ClientHostBridge,
  type ConnectionState,
} from '../bridge/index.js'
import { registerChunkImporter } from '../chunk-loader.js'
import { createTranslator } from '../i18n/dictionary.js'
import type { WebgisLocale } from '../i18n/keys.js'
import { MapView } from '../MapView.js'
import { syncActiveSessionForFileEntry } from '../file-entry.js'
import { showFileEntryToast } from '../file-entry.js'
import {
  emitHistoryChanged,
  fetchHistory,
  onHistoryChanged,
  postRedo,
  postUndo,
  shouldIgnoreUndoKeyTarget,
} from '../messages/history-api.js'
import type { AgentsStatusResponse, LocalCliEnvironment } from '@duckmap/shared'
import type { SessionHistoryActionResponse } from '@duckmap/shared/history'
import { resolveAgentEntryPlacement } from '../agent-entry-policy.js'
import { applyDuckmapTheme, getDuckmapTheme, type DuckmapTheme } from '../theme.js'
import { MAP_TOP_INSET_VAR, observeTopOverlayInset } from '../map-top-inset.js'
import { WebgisConfigCard } from '../WebgisConfigCard.js'
import { CliAiDialog, type DesktopCliInstallOutcome } from '../CliAiDialog.js'
import { CliAiMenuIcon } from '../icons/TopbarIcons.js'
import styles from '../webgis.module.css'
import {
  WorkbenchDocSlotTarget,
  WorkbenchTopbarSlotProvider,
  WorkbenchTopbarSlotTarget,
  WorkbenchTutorSlotTarget,
} from './topbar-slot.js'

let esmChunksRegistered = false

/** 为独立 Vite SPA / MCP / Studio 注册原生 ESM 动态导入分包工厂（幂等）。 */
export function registerStandaloneChunkImporters(): void {
  if (esmChunksRegistered) return
  esmChunksRegistered = true
  registerChunkImporter('gis', () => import('../chunks/gis.js') as Promise<Record<string, unknown>>)
  registerChunkImporter('deck', () => import('../chunks/deck.js') as Promise<Record<string, unknown>>)
  registerChunkImporter('tile3d', () => import('../chunks/tile3d.js') as Promise<Record<string, unknown>>)
  registerChunkImporter('draw', () => import('../chunks/draw.js') as Promise<Record<string, unknown>>)
  registerChunkImporter('export', () => import('../chunks/export.js') as Promise<Record<string, unknown>>)
  registerChunkImporter('sqlstudio', () => import('../chunks/sqlstudio.js') as Promise<Record<string, unknown>>)
  registerChunkImporter('dash', () => import('../chunks/dash.js') as Promise<Record<string, unknown>>)
}

/** Desktop 壳传入的可选窗口外观配置（支持 `DUCKMAP_DESKTOP_CHROME=islands|unified|native` 切换回退）。 */
export interface DesktopChromeConfig {
  mode: 'islands' | 'unified' | 'native'
  platform: string
  isFullscreen?: boolean
  compactBrand?: boolean
}

export interface DuckMapWorkbenchProps {
  /** 可选外部桥接覆盖（不传时自动构造 standalone 桥接）。 */
  bridge?: Partial<ClientHostBridge>
  apiBaseUrl?: string
  sessionId?: string
  sessionCwd?: string
  initialLocale?: WebgisLocale
  initialTheme?: DuckmapTheme
  /** 是否显示顶部控制栏（默认 true；独立桌面 / MCP / DSH 内嵌均显示；DSH 内嵌始终显示，仅 URL ?topbar=0 可显式关闭）。 */
  showTopBar?: boolean
  /** Desktop 专属：窗口外观模式（省略时对 Web / DSH / standalone 零影响）。 */
  desktopChrome?: DesktopChromeConfig | null
  /** Desktop 专属：Electron preload 注入的本地 CLI / 内置运行时覆盖信息。 */
  desktopCliOverride?: Partial<LocalCliEnvironment> | null
  /** Desktop 专属：切换工作目录（拉起原生目录选择并绑定当前会话）。 */
  onSwitchWorkspace?: () => Promise<void> | void
  /** Desktop 专属：按需一键启用本地 `duckmap` CLI wrapper（绝不静默自动触发）。 */
  onInstallDesktopCli?: () => Promise<DesktopCliInstallOutcome | null | void>
  /** 地图画布顶部安全区内边距（px）；仅在悬浮顶栏覆盖地图上沿时由宿主传入（普通文档流顶栏保持 0）。 */
  mapTopInset?: number
}

export function DuckMapWorkbench({
  bridge: bridgeOverride,
  apiBaseUrl = '',
  sessionId: sessionIdProp,
  sessionCwd,
  initialLocale,
  initialTheme,
  showTopBar = true,
  desktopChrome = null,
  desktopCliOverride = null,
  onSwitchWorkspace,
  onInstallDesktopCli,
  mapTopInset,
}: DuckMapWorkbenchProps) {
  // 在子组件渲染前同步会话工作区，确保 SQL Console 等模块的 /webgis/* 请求自动携带 x-webgis-cwd。
  // Sync session workspace before children render so SQL Console and other /webgis/* requests carry x-webgis-cwd.
  setApiSessionCwd(sessionCwd)

  const [resolvedSessionId, setResolvedSessionId] = useState<string>(() => sessionIdProp?.trim() || '')
  const [sessionManaged, setSessionManaged] = useState(false)
  const [activeAgentSessionId, setActiveAgentSessionId] = useState<string | null>(null)
  const effectiveSessionId = bridgeOverride?.sessionId ?? (resolvedSessionId || 'standalone')
  const [locale, setLocale] = useState<WebgisLocale>(() => {
    if (initialLocale) return initialLocale
    if (typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('zh')) {
      return 'zh'
    }
    return 'en'
  })
  const [theme, setTheme] = useState<DuckmapTheme>(() => initialTheme ?? getDuckmapTheme())
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [cliAiOpen, setCliAiOpen] = useState(false)
  const [serverHostKind, setServerHostKind] = useState<string | null>(null)
  const [agentsStatus, setAgentsStatus] = useState<AgentsStatusResponse | null>(null)
  const [connectionState, setConnectionState] = useState<ConnectionState>('connected')
  const [historyView, setHistoryView] = useState<SessionHistoryActionResponse | null>(null)
  const [historyBusy, setHistoryBusy] = useState(false)
  const [historyToast, setHistoryToast] = useState<{ text: string; warn?: boolean; showRedo?: boolean } | null>(null)
  const historyToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hostKind = bridgeOverride?.hostKind ?? 'standalone'
  const agentEntryPlacement = useMemo(
    () => resolveAgentEntryPlacement({
      clientHostKind: hostKind,
      serverHostKind,
      sessionManaged,
    }),
    [hostKind, serverHostKind, sessionManaged],
  )
  // DSH 内嵌模式始终显示 TopBar（忽略宿主历史传入的 showTopBar=false）；显式 ?topbar=0 仍可关闭。
  const detectedSurface = useSurfaceProfile(hostKind, hostKind === 'dsh' ? true : showTopBar)
  const surface = bridgeOverride?.surface ?? detectedSurface

  useEffect(() => {
    registerStandaloneChunkImporters()
  }, [])

  useEffect(() => {
    syncActiveSessionForFileEntry(effectiveSessionId, sessionCwd)
  }, [effectiveSessionId, sessionCwd])

  // 裸 URL（未带 ?session=）自动附着到当前活跃会话；同时同步受控多会话状态以展示顶栏徽标
  useEffect(() => {
    let cancelled = false
    const apiPrefix = (bridgeOverride?.apiBaseUrl ?? apiBaseUrl).replace(/\/$/, '')
    const syncSessions = async () => {
      try {
        const res = await apiFetch(`${apiPrefix}/webgis/sessions`, { cache: 'no-store' })
        if (!res.ok || cancelled) return
        const data = (await res.json()) as {
          ok?: boolean
          managed?: boolean
          activeSessionId?: string | null
        }
        if (cancelled || !data?.ok) return
        setSessionManaged(Boolean(data.managed))
        setActiveAgentSessionId(data.activeSessionId ?? null)
        if (!sessionIdProp?.trim() && !bridgeOverride?.sessionId) {
          const adopted = data.managed && data.activeSessionId ? data.activeSessionId : 'standalone'
          setResolvedSessionId(adopted)
          if (data.managed && data.activeSessionId && typeof window !== 'undefined') {
            try {
              const u = new URL(window.location.href)
              if (!u.searchParams.get('session')) {
                u.searchParams.set('session', adopted)
                window.history.replaceState(null, '', u.toString())
              }
            } catch { /* ignore */ }
          }
        }
      } catch {
        if (!cancelled && !sessionIdProp?.trim() && !bridgeOverride?.sessionId) {
          setResolvedSessionId('standalone')
        }
      }
    }
    void syncSessions()
    const timer = window.setInterval(() => { void syncSessions() }, 12_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [apiBaseUrl, bridgeOverride?.apiBaseUrl, bridgeOverride?.sessionId, sessionIdProp])

  // 读取 /webgis/health 中的 serverHostKind，支撑三端入口矩阵精确分流
  useEffect(() => {
    let cancelled = false
    const apiPrefix = (bridgeOverride?.apiBaseUrl ?? apiBaseUrl).replace(/\/$/, '')
    void apiFetch(`${apiPrefix}/webgis/health`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ok?: boolean; hostKind?: unknown } | null) => {
        if (!cancelled && data?.ok && typeof data.hostKind === 'string' && data.hostKind.trim()) {
          setServerHostKind(data.hostKind.trim())
        }
      })
      .catch(() => { /* ignore */ })
    return () => {
      cancelled = true
    }
  }, [apiBaseUrl, bridgeOverride?.apiBaseUrl])

  // 非 DSH 宿主同步 /webgis/agents/status，驱动 Desktop 顶栏徽标与 MCP 设置抽屉低频摘要
  useEffect(() => {
    if (agentEntryPlacement === 'hidden') {
      setCliAiOpen(false)
      setAgentsStatus(null)
      return
    }
    let cancelled = false
    let lastFetchedAt = 0
    const apiPrefix = (bridgeOverride?.apiBaseUrl ?? apiBaseUrl).replace(/\/$/, '')
    const syncAgents = async () => {
      lastFetchedAt = Date.now()
      try {
        const res = await apiFetch(`${apiPrefix}/webgis/agents/status`, { cache: 'no-store' })
        if (!res.ok || cancelled) return
        const data = (await res.json()) as AgentsStatusResponse
        if (!cancelled && data?.ok) {
          setAgentsStatus(data)
        }
      } catch { /* ignore */ }
    }
    void syncAgents()
    const timer = window.setInterval(() => { void syncAgents() }, 20_000)
    const onFocus = () => {
      if (Date.now() - lastFetchedAt < 3_000) return
      void syncAgents()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [agentEntryPlacement, apiBaseUrl, bridgeOverride?.apiBaseUrl])

  const connectedAgentCount = agentsStatus?.summary.connectedCount ?? 0
  const onlineAgentCount = agentsStatus?.summary.onlineCount ?? 0

  useEffect(() => {
    applyDuckmapTheme(theme)
  }, [theme])

  const handleConnectionStateChange = useCallback((next: ConnectionState) => {
    setConnectionState((prev) => (prev === next ? prev : next))
  }, [])

  const effectiveBridge = useMemo<ClientHostBridge>(() => {
    const base = createStandaloneBridge({
      hostKind: bridgeOverride?.hostKind ?? 'standalone',
      apiBaseUrl: bridgeOverride?.apiBaseUrl ?? apiBaseUrl,
      sessionId: effectiveSessionId,
      theme,
      locale,
      surface,
      connectionState,
      onConnectionStateChange: handleConnectionStateChange,
      onThemeChange: setTheme,
      onLocaleChange: setLocale,
    })
    return {
      ...base,
      ...bridgeOverride,
      surface: bridgeOverride?.surface ?? surface,
      connectionState: bridgeOverride?.connectionState ?? connectionState,
      onConnectionStateChange: bridgeOverride?.onConnectionStateChange ?? handleConnectionStateChange,
      theme: bridgeOverride?.theme ?? theme,
      locale: bridgeOverride?.locale ?? locale,
      t: bridgeOverride?.t ?? createTranslator(bridgeOverride?.locale ?? locale),
    }
  }, [apiBaseUrl, bridgeOverride, connectionState, effectiveSessionId, handleConnectionStateChange, locale, surface, theme])

  const isLight = effectiveBridge.theme === 'light'
  const workbenchTitle = effectiveBridge.t('workbench.title')
  const isCompactBar = surface.mode === 'embedded' || surface.compact
  const renderTopBar = (hostKind === 'dsh' || showTopBar) && surface.showTopBar

  // 默认归属 Agent 联动；仅当服务端明确活跃焦点在另一个会话时，才是对照画布 / Default to Agent-linked; only treat as a manual canvas when the server explicitly reports a different active session
  const isActiveAgentSession = sessionManaged
    && (!activeAgentSessionId || effectiveSessionId === activeAgentSessionId)

  const handleLocalePreference = useCallback((next: WebgisLocale) => {
    setLocale(next)
    bridgeOverride?.onLocaleChange?.(next)
  }, [bridgeOverride])

  const handleThemePreference = useCallback((next: DuckmapTheme) => {
    setTheme(next)
    bridgeOverride?.onThemeChange?.(next)
  }, [bridgeOverride])

  const handleSwitchToAgent = useCallback(async () => {
    if (!sessionManaged || isActiveAgentSession) return
    try {
      const apiPrefix = (bridgeOverride?.apiBaseUrl ?? apiBaseUrl).replace(/\/$/, '')
      const res = await apiFetch(`${apiPrefix}/webgis/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'switch', sessionId: effectiveSessionId }),
      })
      if (res.ok) {
        setActiveAgentSessionId(effectiveSessionId)
        showFileEntryToast('ok', effectiveBridge.t('workbench.sessionSwitchedToAgent'), 2800)
      }
    } catch { /* ignore */ }
  }, [apiBaseUrl, bridgeOverride?.apiBaseUrl, effectiveBridge, effectiveSessionId, isActiveAgentSession, sessionManaged])

  const showHistoryToast = useCallback((toast: { text: string; warn?: boolean; showRedo?: boolean }) => {
    setHistoryToast(toast)
    if (historyToastTimerRef.current) clearTimeout(historyToastTimerRef.current)
    historyToastTimerRef.current = setTimeout(() => setHistoryToast(null), 2800)
  }, [])

  useEffect(() => () => {
    if (historyToastTimerRef.current) clearTimeout(historyToastTimerRef.current)
  }, [])

  useEffect(() => {
    const ac = new AbortController()
    const sync = () => {
      void fetchHistory(effectiveSessionId, ac.signal).then((next) => {
        if (!ac.signal.aborted && next) setHistoryView(next)
      })
    }
    sync()
    const unsubscribe = onHistoryChanged((detail) => {
      if (detail?.sessionId && detail.sessionId !== effectiveSessionId) return
      if (detail?.view) setHistoryView(detail.view)
      else sync()
    })
    const onFocus = () => sync()
    window.addEventListener('focus', onFocus)
    return () => {
      ac.abort()
      unsubscribe()
      window.removeEventListener('focus', onFocus)
    }
  }, [effectiveSessionId])

  const triggerHistory = useCallback(async (kind: 'undo' | 'redo') => {
    if (historyBusy) return
    if (typeof document !== 'undefined' && document.querySelector('[data-compare-dock]')) {
      showHistoryToast({ text: effectiveBridge.t('history.compareBlocked'), warn: true })
      return
    }
    setHistoryBusy(true)
    try {
      const next = kind === 'undo' ? await postUndo(effectiveSessionId) : await postRedo(effectiveSessionId)
      if (!next) return
      setHistoryView(next)
      emitHistoryChanged({ sessionId: effectiveSessionId, view: next })
      if (!next.ok) {
        showHistoryToast({
          text: next.code === 'HISTORY_CONFLICT'
            ? effectiveBridge.t('history.conflict')
            : next.message || effectiveBridge.t('history.jumpFailed'),
          warn: true,
        })
        return
      }
      if (next.warning) {
        showHistoryToast({ text: next.warning, warn: true })
        return
      }
      if (next.restoredLabel) {
        showHistoryToast({
          text: effectiveBridge.t(kind === 'undo' ? 'history.undoneToast' : 'history.redoAction', { label: next.restoredLabel }),
          showRedo: kind === 'undo' && next.canRedo,
        })
      }
    } finally {
      setHistoryBusy(false)
    }
  }, [effectiveBridge, effectiveSessionId, historyBusy, showHistoryToast])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return
      const mod = e.metaKey || e.ctrlKey
      if (!mod || e.altKey) return
      if (shouldIgnoreUndoKeyTarget(e.target)) return
      const key = e.key.toLowerCase()
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault()
        void triggerHistory('undo')
      } else if ((key === 'z' && e.shiftKey) || (key === 'y' && e.ctrlKey && !e.metaKey)) {
        e.preventDefault()
        void triggerHistory('redo')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [triggerHistory])

  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '')
  const undoShortcut = isMac ? '⌘Z' : 'Ctrl+Z'
  const redoShortcut = isMac ? '⇧⌘Z' : 'Ctrl+Shift+Z'

  const connDotColor = connectionState === 'connected'
    ? 'var(--dm-success, #34d399)'
    : connectionState === 'reconnecting'
      ? 'var(--dm-amber, #fbbf24)'
      : 'var(--dm-danger, #f87171)'
  const connLabel = connectionState === 'connected'
    ? effectiveBridge.t('workbench.connConnected')
    : connectionState === 'reconnecting'
      ? effectiveBridge.t('workbench.connReconnecting')
      : effectiveBridge.t('workbench.connDisconnected')
  // 单会话单端口模型下“已连接”是默认常态，不占用顶栏；仅在重连 / 断开等异常状态显示警示。
  // In the single-session/single-port model, "Connected" is the normal steady state and need not occupy the topbar;
  // only show a warning pill for abnormal states (reconnecting / disconnected).
  const showConnStatus = connectionState !== 'connected'

  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.title = workbenchTitle
    document.documentElement.lang = effectiveBridge.locale === 'zh' ? 'zh-CN' : 'en'
  }, [effectiveBridge.locale, workbenchTitle])

  const activeChromeMode = hostKind === 'desktop' && desktopChrome ? desktopChrome.mode : undefined
  const isIslandsChrome = activeChromeMode === 'islands' && renderTopBar
  const isUnifiedChrome = activeChromeMode === 'unified' && renderTopBar
  const isMacChrome = desktopChrome?.platform === 'darwin'
  const isWinOrLinuxChrome = desktopChrome?.platform === 'win32' || desktopChrome?.platform === 'linux'
  const isChromeFullscreen = Boolean(desktopChrome?.isFullscreen)
  const useCompactBrand = Boolean(isIslandsChrome && desktopChrome?.compactBrand)

  // 当存在悬浮覆盖在地图上沿的顶栏（如 Desktop floating islands / [data-map-top-overlay="true"]）时，
  // 通过 ResizeObserver 实时测量其底边偏移并写入 --dm-map-top-inset；普通文档流顶栏不触发，保持 0px。
  useEffect(() => {
    const root = rootRef.current
    if (!root || mapTopInset !== undefined) return
    const overlay = root.querySelector<HTMLElement>(
      ':scope > header[data-desktop-chrome="islands"], :scope > [data-map-top-overlay="true"]',
    )
    return observeTopOverlayInset(root, overlay)
  }, [mapTopInset, renderTopBar, activeChromeMode])

  const brandIdentity = (
    <div className={styles.workbenchBrand}>
      <span className={styles.workbenchBrandMark} aria-hidden="true">
        <svg width="22" height="16" viewBox="0 0 100 72" fill="none">
          <ellipse cx="29" cy="35.5" rx="16" ry="22.8" fill="var(--dm-brand-gold, #ffc83d)" />
          <path
            d="M56.96,37.08 A16.2,16.2 0 1 1 85.04,37.08 L72.49,58.90 Q71.00,62.00 69.51,58.90 Z M76.60,29.20 A5.6,5.6 0 1 0 65.40,29.20 A5.6,5.6 0 1 0 76.60,29.20 Z"
            fill="var(--dm-brand-cyan, #2ed3c6)"
            fillRule="evenodd"
          />
        </svg>
      </span>
      {!useCompactBrand && (
        <span className={styles.workbenchTitle}>{effectiveBridge.t('workbench.brand')}</span>
      )}
      {showConnStatus && (
        <span
          className={styles.workbenchConn}
          data-connection-state={connectionState}
          title={connectionState === 'disconnected' ? effectiveBridge.t('workbench.connDisconnectedHint') : connLabel}
          style={{ color: connDotColor }}
        >
          <span
            className={styles.workbenchConnDot}
            style={{ background: connDotColor }}
          />
          <span className={styles.workbenchConnLabel}>{connLabel}</span>
        </span>
      )}
      {/* Agent 联动是默认常态，常态不显示按钮；仅在对照画布时可一键切回 Agent 焦点 / Agent-linked is the steady state; only manual canvases show the amber switch-back button */}
      {sessionManaged && !isActiveAgentSession && (
        <button
          type="button"
          className={styles.workbenchSessionBtn}
          data-agent-linked="false"
          onClick={() => { void handleSwitchToAgent() }}
          title={effectiveBridge.t('workbench.sessionManualCanvasTip', { id: effectiveSessionId })}
          aria-label={effectiveBridge.t('workbench.sessionManualCanvas')}
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
          </svg>
          <span className={styles.workbenchSessionBtnLabel}>{effectiveBridge.t('workbench.sessionManualCanvas')}</span>
        </button>
      )}
    </div>
  )

  const rightActionControls = (
    <div className={styles.workbenchActions}>
      <button
        type="button"
        className={styles.workbenchIconBtn}
        disabled={historyBusy || !historyView?.canUndo}
        onClick={() => { void triggerHistory('undo') }}
        title={historyView?.undoLabel
          ? effectiveBridge.t('history.undoTip', { label: historyView.undoLabel, shortcut: undoShortcut })
          : `${effectiveBridge.t('history.undo')} (${undoShortcut})`}
        aria-label={effectiveBridge.t('history.undo')}
        data-workbench-undo=""
      >
        ↶
      </button>
      <button
        type="button"
        className={styles.workbenchIconBtn}
        disabled={historyBusy || !historyView?.canRedo}
        onClick={() => { void triggerHistory('redo') }}
        title={historyView?.redoLabel
          ? effectiveBridge.t('history.redoTip', { label: historyView.redoLabel, shortcut: redoShortcut })
          : `${effectiveBridge.t('history.redo')} (${redoShortcut})`}
        aria-label={effectiveBridge.t('history.redo')}
        data-workbench-redo=""
      >
        ↷
      </button>
      {agentEntryPlacement === 'topbar-primary' && (
        <button
          type="button"
          className={[
            styles.workbenchGhostBtn,
            cliAiOpen ? styles.workbenchGhostBtnActive : '',
            !cliAiOpen && connectedAgentCount === 0 ? styles.workbenchAgentBtnPending : '',
          ].filter(Boolean).join(' ')}
          onClick={() => {
            setSettingsOpen(false)
            setCliAiOpen((v) => !v)
          }}
          aria-expanded={cliAiOpen}
          aria-label={effectiveBridge.t('workbench.agentEntry')}
          title={connectedAgentCount > 0
            ? effectiveBridge.t('workbench.agentEntryTip', { count: connectedAgentCount })
            : effectiveBridge.t('workbench.agentEntryEmptyTip')}
          data-workbench-agent-btn=""
          data-agent-empty={connectedAgentCount === 0 ? 'true' : 'false'}
        >
          <CliAiMenuIcon />
          <span>{effectiveBridge.t('workbench.agentEntry')}</span>
          <span className={styles.workbenchAgentBadge}>
            {onlineAgentCount > 0 && <span className={styles.workbenchAgentBadgeDot} aria-hidden="true" />}
            {connectedAgentCount > 0 ? connectedAgentCount : effectiveBridge.t('workbench.agentPendingHint')}
          </span>
        </button>
      )}
      <button
        type="button"
        className={settingsOpen ? `${styles.workbenchIconBtn} ${styles.workbenchIconBtnActive}` : styles.workbenchIconBtn}
        onClick={() => {
          setCliAiOpen(false)
          setSettingsOpen((v) => !v)
        }}
        aria-expanded={settingsOpen}
        aria-label={effectiveBridge.t('workbench.settings')}
        title={effectiveBridge.t('workbench.settings')}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1.08 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>
      <WorkbenchTutorSlotTarget
        className={styles.workbenchTutorSlot}
        data-workbench-tutor-slot=""
      />
    </div>
  )

  return (
    <HostBridgeProvider bridge={effectiveBridge}>
      <WorkbenchTopbarSlotProvider hudTop={isIslandsChrome ? 60 : 12}>
        <div
          ref={rootRef}
          className={styles.workbenchRoot}
          data-theme={effectiveBridge.theme}
          data-surface-mode={surface.mode}
          data-desktop-chrome={activeChromeMode}
          data-desktop-platform={activeChromeMode ? desktopChrome?.platform : undefined}
          data-desktop-fullscreen={activeChromeMode ? (isChromeFullscreen ? 'true' : 'false') : undefined}
          style={{
            position: 'relative',
            width: '100%',
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            background: 'var(--dm-app-bg)',
            color: 'var(--dm-app-text)',
            overflow: 'hidden',
            ...(mapTopInset !== undefined
              ? { [MAP_TOP_INSET_VAR]: `${Math.max(0, Math.ceil(mapTopInset))}px` }
              : {}),
          } as CSSProperties}
        >
          {isIslandsChrome && (
            <>
              <div className={styles.islandDragStripTop} aria-hidden="true" />
              <header
                className={styles.floatingHudRow}
                data-desktop-chrome="islands"
                data-map-top-overlay="true"
                data-desktop-platform={desktopChrome?.platform}
                data-desktop-fullscreen={isChromeFullscreen ? 'true' : 'false'}
              >
                <div
                  className={[
                    styles.floatingIsland,
                    styles.floatingIslandLeft,
                    isMacChrome && !isChromeFullscreen ? styles.floatingIslandMacInset : '',
                  ].filter(Boolean).join(' ')}
                  data-floating-island="left"
                >
                  {isMacChrome && !isChromeFullscreen && (
                    <span className={styles.floatingIslandDivider} aria-hidden="true" />
                  )}
                  {brandIdentity}
                  <span className={styles.workbenchBrandSep} aria-hidden="true">/</span>
                  <WorkbenchDocSlotTarget
                    className={styles.workbenchDocSlot}
                    data-workbench-doc-slot=""
                  />
                </div>

                <div className={styles.islandDragGap} aria-hidden="true" />

                <div
                  className={`${styles.floatingIsland} ${styles.floatingIslandCenter}`}
                  data-floating-island="center"
                >
                  <WorkbenchTopbarSlotTarget
                    className={styles.workbenchMapMenuSlot}
                    data-workbench-map-menu-slot=""
                  />
                </div>

                <div className={styles.islandDragGap} aria-hidden="true" />

                <div
                  className={[
                    styles.floatingIsland,
                    styles.floatingIslandRight,
                    isWinOrLinuxChrome ? styles.floatingIslandDockedRight : '',
                  ].filter(Boolean).join(' ')}
                  data-floating-island="right"
                >
                  {rightActionControls}
                </div>
              </header>
            </>
          )}

          {renderTopBar && !isIslandsChrome && (
            <header
              data-surface-mode={surface.mode}
              data-desktop-chrome={isUnifiedChrome ? 'unified' : undefined}
              data-desktop-platform={isUnifiedChrome ? desktopChrome?.platform : undefined}
              data-desktop-fullscreen={isUnifiedChrome ? (isChromeFullscreen ? 'true' : 'false') : undefined}
              className={isCompactBar
                ? `${styles.workbenchHeader} ${styles.workbenchHeaderCompact}`
                : styles.workbenchHeader}
            >
              {brandIdentity}

              <span className={styles.workbenchBrandSep} aria-hidden="true">/</span>

              {/* 地图一级菜单 Portal 插槽：由 LayerPanel 注入文档切换 / 保存态 / 添加 / SQL / 对比 / 导出 / 插件中心 */}
              <WorkbenchTopbarSlotTarget
                className={styles.workbenchMapMenuSlot}
                data-workbench-map-menu-slot=""
              />

              <div className={styles.workbenchSpacer} />

              {rightActionControls}
            </header>
          )}

          <main style={{ position: 'relative', flex: 1, minHeight: 0 }}>
            <MapView
              sessionId={effectiveBridge.sessionId}
              sessionCwd={sessionCwd}
              t={effectiveBridge.t}
            />
            {agentEntryPlacement !== 'hidden' && cliAiOpen && (
              <CliAiDialog
                t={effectiveBridge.t}
                locale={effectiveBridge.locale}
                hostKind={hostKind}
                apiBaseUrl={effectiveBridge.apiBaseUrl}
                sessionId={effectiveSessionId}
                workDir={sessionCwd}
                agentsStatus={agentsStatus}
                cliOverride={desktopCliOverride}
                onSwitchWorkspace={onSwitchWorkspace}
                onInstallCli={onInstallDesktopCli}
                onStatusUpdated={setAgentsStatus}
                onClose={() => setCliAiOpen(false)}
              />
            )}
            {historyToast && (
              <div
                className={`${styles.historyToast}${historyToast.warn ? ` ${styles.historyToastWarn ?? ''}` : ''}`}
                role="status"
                aria-live="polite"
                data-history-toast=""
              >
                <span>{historyToast.text}</span>
                {historyToast.showRedo && (
                  <button
                    type="button"
                    className={styles.historyToastAction}
                    onClick={() => { void triggerHistory('redo') }}
                  >
                    {effectiveBridge.t('history.redo')}
                  </button>
                )}
              </div>
            )}
            {settingsOpen && (
              <aside
                style={{
                  position: 'absolute',
                  top: 'calc(var(--dm-map-top-inset, 0px) + 10px)',
                  right: 10,
                  bottom: 10,
                  width: 'min(400px, calc(100% - 20px))',
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden',
                  borderRadius: 12,
                  border: '1px solid var(--dm-border-strong)',
                  background: 'var(--dm-panel-bg-opaque)',
                  boxShadow: 'var(--dm-specular), var(--dm-shadow-lg)',
                  backdropFilter: 'var(--dm-vibrancy)',
                  zIndex: 60,
                }}
              >
                <WebgisConfigCard
                  t={effectiveBridge.t}
                  variant="drawer"
                  hostKind={hostKind}
                  connectedAgentCount={connectedAgentCount}
                  onOpenAgentConsole={agentEntryPlacement === 'settings-low-freq'
                    ? () => {
                        setSettingsOpen(false)
                        setCliAiOpen(true)
                      }
                    : undefined}
                  locale={effectiveBridge.locale}
                  theme={effectiveBridge.theme}
                  onLocaleChange={handleLocalePreference}
                  onThemeChange={handleThemePreference}
                  onClose={() => setSettingsOpen(false)}
                />
              </aside>
            )}
          </main>
        </div>
      </WorkbenchTopbarSlotProvider>
    </HostBridgeProvider>
  )
}
