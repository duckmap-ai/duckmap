/**
 * @duckmap/web-ui 独立工作台根组件（DuckMapWorkbench）。
 * 用于 MCP 本地浏览器工作台、Electron DuckMap Studio 桌面端及独立 Vite 开发调试：
 * - 自动注册 7 个懒 chunk 的 Vite 原生 ESM 动态 `import()` 工厂（零 DSH loader 依赖）；
 * - 内置极简深/浅色顶栏（品牌标识、中英切换、主题切换、设置抽屉）；
 * - 完整承载 MapView + LayerPanel + StyleDrawer + SQL Console + Dash + 出版级出图。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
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
import { applyDuckmapTheme, getDuckmapTheme, type DuckmapTheme } from '../theme.js'
import { WebgisConfigCard } from '../WebgisConfigCard.js'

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

export interface DuckMapWorkbenchProps {
  /** 可选外部桥接覆盖（不传时自动构造 standalone 桥接）。 */
  bridge?: Partial<ClientHostBridge>
  apiBaseUrl?: string
  sessionId?: string
  sessionCwd?: string
  initialLocale?: WebgisLocale
  initialTheme?: DuckmapTheme
  /** 是否显示独立模式顶部控制栏（默认 true；嵌入宿主时可设为 false）。 */
  showTopBar?: boolean
}

export function DuckMapWorkbench({
  bridge: bridgeOverride,
  apiBaseUrl = '',
  sessionId: sessionIdProp,
  sessionCwd,
  initialLocale,
  initialTheme,
  showTopBar = true,
}: DuckMapWorkbenchProps) {
  const [resolvedSessionId, setResolvedSessionId] = useState<string>(() => sessionIdProp?.trim() || '')
  const [sessionManaged, setSessionManaged] = useState(false)
  const [activeAgentSessionId, setActiveAgentSessionId] = useState<string | null>(null)
  const [creatingBlank, setCreatingBlank] = useState(false)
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
  const [connectionState, setConnectionState] = useState<ConnectionState>('connected')
  const detectedSurface = useSurfaceProfile(bridgeOverride?.hostKind ?? 'standalone', showTopBar)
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
        const res = await fetch(`${apiPrefix}/webgis/sessions`, { cache: 'no-store' })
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
  const renderTopBar = showTopBar && surface.showTopBar

  // 默认归属 Agent 联动；仅当服务端明确活跃焦点在另一个会话时，才是对照画布 / Default to Agent-linked; only treat as a manual canvas when the server explicitly reports a different active session
  const isActiveAgentSession = sessionManaged
    && (!activeAgentSessionId || effectiveSessionId === activeAgentSessionId)

  const handleCreateBlankCanvas = useCallback(async () => {
    if (creatingBlank || typeof window === 'undefined') return
    setCreatingBlank(true)
    try {
      const apiPrefix = (bridgeOverride?.apiBaseUrl ?? apiBaseUrl).replace(/\/$/, '')
      const res = await fetch(`${apiPrefix}/webgis/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'create', activate: false }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        error?: string
        session?: { id?: string }
      }
      if (!res.ok || !data.ok || !data.session?.id) {
        showFileEntryToast(
          'fail',
          effectiveBridge.t('workbench.newBlankCanvasFailed', { reason: data.error || `HTTP ${res.status}` }),
          4000,
        )
        return
      }
      const u = new URL(window.location.href)
      u.searchParams.set('session', data.session.id)
      const opened = window.open(u.toString(), '_blank', 'noopener,noreferrer')
      if (!opened) {
        window.location.assign(u.toString())
      }
    } catch (err) {
      showFileEntryToast(
        'fail',
        effectiveBridge.t('workbench.newBlankCanvasFailed', { reason: err instanceof Error ? err.message : String(err) }),
        4000,
      )
    } finally {
      setCreatingBlank(false)
    }
  }, [apiBaseUrl, bridgeOverride?.apiBaseUrl, creatingBlank, effectiveBridge])

  const handleSwitchToAgent = useCallback(async () => {
    if (!sessionManaged || isActiveAgentSession) return
    try {
      const apiPrefix = (bridgeOverride?.apiBaseUrl ?? apiBaseUrl).replace(/\/$/, '')
      const res = await fetch(`${apiPrefix}/webgis/sessions`, {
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

  const connDotColor = connectionState === 'connected'
    ? '#188038'
    : connectionState === 'reconnecting'
      ? '#d97706'
      : '#c5221f'
  const connLabel = connectionState === 'connected'
    ? effectiveBridge.t('workbench.connConnected')
    : connectionState === 'reconnecting'
      ? effectiveBridge.t('workbench.connReconnecting')
      : effectiveBridge.t('workbench.connDisconnected')

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.title = workbenchTitle
    document.documentElement.lang = effectiveBridge.locale === 'zh' ? 'zh-CN' : 'en'
  }, [effectiveBridge.locale, workbenchTitle])

  return (
    <HostBridgeProvider bridge={effectiveBridge}>
      <div
        style={{
          position: 'relative',
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          background: isLight ? '#f5f6f8' : '#050607',
          color: isLight ? '#181a1f' : '#ececee',
          overflow: 'hidden',
        }}
      >
        {renderTopBar && (
          <header
            data-surface-mode={surface.mode}
            style={{
              height: isCompactBar ? 32 : 40,
              flex: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: isCompactBar ? '0 10px' : '0 14px',
              borderBottom: `1px solid ${isLight ? '#e2e5ea' : '#1d2126'}`,
              background: isLight ? '#ffffff' : '#0a0c0f',
              fontSize: isCompactBar ? 12 : 13,
              userSelect: 'none',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, minWidth: 0 }}>
              <span
                aria-hidden="true"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 2,
                  flex: 'none',
                }}
              >
                <span style={{ width: 7, height: 7, borderRadius: 2, background: '#ffc83d', display: 'inline-block' }} />
                <span style={{ width: 7, height: 7, borderRadius: 2, background: '#2ed3c6', display: 'inline-block' }} />
              </span>
              <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {workbenchTitle}
              </span>
              <span
                title={connectionState === 'disconnected' ? effectiveBridge.t('workbench.connDisconnectedHint') : connLabel}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '1px 7px',
                  borderRadius: 4,
                  fontSize: 11,
                  fontWeight: 500,
                  border: `1px solid ${isLight ? '#e2e5ea' : '#232830'}`,
                  color: connectionState === 'connected'
                    ? (isLight ? '#5f6368' : '#9aa0a6')
                    : connDotColor,
                  whiteSpace: 'nowrap',
                }}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    background: connDotColor,
                    display: 'inline-block',
                  }}
                />
                {!isCompactBar || connectionState !== 'connected' ? connLabel : null}
              </span>
              {sessionManaged && (
                <button
                  type="button"
                  onClick={() => { if (!isActiveAgentSession) void handleSwitchToAgent() }}
                  title={effectiveBridge.t(
                    isActiveAgentSession ? 'workbench.sessionAgentLinkedTip' : 'workbench.sessionManualCanvasTip',
                    { id: effectiveSessionId },
                  )}
                  aria-label={effectiveBridge.t(
                    isActiveAgentSession ? 'workbench.sessionAgentLinked' : 'workbench.sessionManualCanvas',
                  )}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: isCompactBar ? 20 : 22,
                    height: isCompactBar ? 20 : 22,
                    padding: 0,
                    borderRadius: 5,
                    border: `1px solid ${
                      isActiveAgentSession
                        ? (isLight ? 'rgba(14, 158, 150, 0.42)' : 'rgba(46, 211, 198, 0.45)')
                        : (isLight ? 'rgba(231, 162, 26, 0.45)' : 'rgba(255, 200, 61, 0.45)')
                    }`,
                    background: isActiveAgentSession
                      ? (isLight ? 'rgba(14, 158, 150, 0.12)' : 'rgba(46, 211, 198, 0.16)')
                      : (isLight ? 'rgba(231, 162, 26, 0.12)' : 'rgba(255, 200, 61, 0.14)'),
                    color: isActiveAgentSession
                      ? (isLight ? '#0e9e96' : '#2ed3c6')
                      : (isLight ? '#9e6b00' : '#ffc83d'),
                    cursor: isActiveAgentSession ? 'default' : 'pointer',
                    flex: 'none',
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                  </svg>
                </button>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: isCompactBar ? 5 : 8, flex: 'none' }}>
              {sessionManaged && (
                <button
                  type="button"
                  disabled={creatingBlank}
                  onClick={() => void handleCreateBlankCanvas()}
                  title={effectiveBridge.t('workbench.newBlankCanvasTip')}
                  style={{
                    padding: isCompactBar ? '2px 7px' : '3px 9px',
                    borderRadius: 5,
                    border: `1px solid ${isLight ? '#d5dae2' : '#2a3036'}`,
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: isCompactBar ? 11.5 : 12,
                    cursor: creatingBlank ? 'wait' : 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  + {effectiveBridge.t('workbench.newBlankCanvas')}
                </button>
              )}
              <button
                type="button"
                onClick={() => setLocale((l) => (l === 'zh' ? 'en' : 'zh'))}
                style={{
                  padding: isCompactBar ? '2px 7px' : '3px 9px',
                  borderRadius: 6,
                  border: `1px solid ${isLight ? '#d5dae2' : '#2a3036'}`,
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: isCompactBar ? 11.5 : 12,
                  cursor: 'pointer',
                }}
              >
                {effectiveBridge.t('workbench.switchLang')}
              </button>
              <button
                type="button"
                onClick={() => setTheme((cur) => (cur === 'dark' ? 'light' : 'dark'))}
                style={{
                  padding: isCompactBar ? '2px 7px' : '3px 9px',
                  borderRadius: 6,
                  border: `1px solid ${isLight ? '#d5dae2' : '#2a3036'}`,
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: isCompactBar ? 11.5 : 12,
                  cursor: 'pointer',
                }}
              >
                {effectiveBridge.t(theme === 'dark' ? 'workbench.themeLight' : 'workbench.themeDark')}
              </button>
              <button
                type="button"
                onClick={() => setSettingsOpen((v) => !v)}
                style={{
                  padding: isCompactBar ? '2px 8px' : '3px 10px',
                  borderRadius: 6,
                  border: `1px solid ${settingsOpen ? '#f2b705' : isLight ? '#d5dae2' : '#2a3036'}`,
                  background: settingsOpen ? '#f2b705' : 'transparent',
                  color: settingsOpen ? '#14110a' : 'inherit',
                  fontSize: isCompactBar ? 11.5 : 12,
                  fontWeight: settingsOpen ? 600 : 400,
                  cursor: 'pointer',
                }}
              >
                {effectiveBridge.t('workbench.settings')}
              </button>
            </div>
          </header>
        )}

        <main style={{ position: 'relative', flex: 1, minHeight: 0 }}>
          <MapView
            sessionId={effectiveBridge.sessionId}
            sessionCwd={sessionCwd}
            t={effectiveBridge.t}
          />
          {settingsOpen && (
            <aside
              style={{
                position: 'absolute',
                top: 12,
                right: 12,
                bottom: 12,
                width: 'min(480px, calc(100% - 24px))',
                overflowY: 'auto',
                borderRadius: 12,
                border: `1px solid ${isLight ? '#d5dae2' : '#2a3036'}`,
                background: isLight ? '#ffffff' : '#0a0c0f',
                padding: 16,
                zIndex: 60,
              }}
            >
              <WebgisConfigCard t={effectiveBridge.t} />
            </aside>
          )}
        </main>
      </div>
    </HostBridgeProvider>
  )
}
