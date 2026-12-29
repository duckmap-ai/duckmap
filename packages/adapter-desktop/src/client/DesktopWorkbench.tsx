/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Desktop 渲染端工作台壳：
 * - 冷启动自动自举受控活跃会话（空 Daemon 自动 `POST /webgis/sessions { action: 'create', role: 'agent', activate: true }`），根治 `SESSION_MISMATCH`；
 * - 首次启动或上次工作目录失效时弹出轻引导弹窗（一键用默认 `~/DuckMapWorkspace` 或原生选目录 + 记住上次），弹窗期间延后挂载工作台以抑制 `QuickStartTutor` 自动展开；
 * - 通过 `createDesktopClientBridge()` 以 `hostKind: 'desktop'` 复用 `@duckmap/web-ui/workbench`；
 * - 监听 `<a target="_blank" href="http(s)://...">` 外链点击，统一交由 preload `openExternal`
 *   在系统浏览器打开，避免 Electron 内新建浏览器窗口。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { DuckMapWorkbench, type DuckMapWorkbenchProps } from '@duckmap/web-ui/workbench'
import type { WebgisLocale } from '@duckmap/web-ui/i18n/keys'
import type { DuckmapTheme } from '@duckmap/web-ui/theme'
import {
  bindDesktopSessionWorkdir,
  createDesktopClientBridge,
  ensureDesktopSession,
  getDesktopPreloadApi,
  isExternalHttpUrl,
  openDesktopExternal,
  resolveRendererChromeMode,
  shouldShowWorkspaceOnboarding,
  type DesktopChromeState,
  type DesktopRuntimeInfo,
  type DesktopWorkspacePrefs,
} from './desktop-client-bridge.js'
import { WorkspaceOnboardingModal } from './WorkspaceOnboardingModal.js'

export interface DesktopWorkbenchProps {
  apiBaseUrl?: string
  sessionId?: string
  sessionCwd?: string
  initialLocale?: WebgisLocale
  initialTheme?: DuckmapTheme
  showTopBar?: boolean
}

type BootPhase = 'booting' | 'onboarding' | 'ready'

export function DesktopWorkbench({
  apiBaseUrl = '',
  sessionId,
  sessionCwd,
  initialLocale,
  initialTheme,
  showTopBar,
}: DesktopWorkbenchProps) {
  const [phase, setPhase] = useState<BootPhase>('booting')
  const [resolvedSessionId, setResolvedSessionId] = useState<string>(() => sessionId?.trim() || '')
  const [activeWorkdir, setActiveWorkdir] = useState<string | undefined>(() => sessionCwd?.trim() || undefined)
  const [prefs, setPrefs] = useState<DesktopWorkspacePrefs | null>(null)
  const [desktopInfo, setDesktopInfo] = useState<DesktopRuntimeInfo | null>(null)
  const [chromeState, setChromeState] = useState<DesktopChromeState | null>(null)
  const [selectedDir, setSelectedDir] = useState<string>('')
  const [rememberWorkspace, setRememberWorkspace] = useState<boolean>(true)
  const [missingPreviousDir, setMissingPreviousDir] = useState<string | null>(null)
  const [onboardingBusy, setOnboardingBusy] = useState(false)
  const [onboardingError, setOnboardingError] = useState<string | null>(null)

  const resolvedLocale: WebgisLocale = initialLocale
    ?? (typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('zh') ? 'zh' : 'en')
  const resolvedTheme: DuckmapTheme = initialTheme ?? 'dark'

  const effectiveSessionId = resolvedSessionId || sessionId?.trim() || undefined

  const bridge = useMemo(
    () => createDesktopClientBridge({ apiBaseUrl, sessionId: effectiveSessionId }),
    [apiBaseUrl, effectiveSessionId],
  )

  useEffect(() => {
    let cancelled = false

    const bootstrap = async (): Promise<void> => {
      const preload = getDesktopPreloadApi()
      const [sessionResult, loadedPrefs, loadedInfo] = await Promise.all([
        ensureDesktopSession({ apiBaseUrl, initialSessionId: sessionId }),
        preload && typeof preload.getWorkspacePrefs === 'function'
          ? preload.getWorkspacePrefs().catch(() => null)
          : Promise.resolve(null),
        preload && typeof preload.getInfo === 'function'
          ? preload.getInfo().catch(() => null)
          : Promise.resolve(null),
      ])
      if (cancelled) return

      const sid = sessionResult.sessionId
      setResolvedSessionId(sid)
      setPrefs(loadedPrefs)
      if (loadedInfo) {
        setDesktopInfo(loadedInfo)
        if (loadedInfo.chrome) setChromeState(loadedInfo.chrome)
      }

      if (sessionResult.managed && sid !== 'standalone' && typeof window !== 'undefined') {
        try {
          const u = new URL(window.location.href)
          if (!u.searchParams.get('session')) {
            u.searchParams.set('session', sid)
            window.history.replaceState(null, '', u.toString())
          }
        } catch { /* ignore */ }
      }

      const explicitCwd = sessionCwd?.trim()
      if (explicitCwd) {
        await bindDesktopSessionWorkdir({ apiBaseUrl, sessionId: sid, dir: explicitCwd })
        if (!cancelled) {
          setActiveWorkdir(explicitCwd)
          setPhase('ready')
        }
        return
      }

      if (shouldShowWorkspaceOnboarding({ sessionCwd, prefs: loadedPrefs }) && loadedPrefs) {
        const initialChoice =
          loadedPrefs.lastWorkspaceDir && loadedPrefs.lastWorkspaceDirExists
            ? loadedPrefs.lastWorkspaceDir
            : loadedPrefs.defaultDir
        const missingDir =
          loadedPrefs.onboardingCompleted && loadedPrefs.lastWorkspaceDir && !loadedPrefs.lastWorkspaceDirExists
            ? loadedPrefs.lastWorkspaceDir
            : null
        setSelectedDir(initialChoice)
        setRememberWorkspace(loadedPrefs.rememberWorkspace)
        setMissingPreviousDir(missingDir)
        setOnboardingError(null)
        setPhase('onboarding')
        return
      }

      if (loadedPrefs?.lastWorkspaceDir && loadedPrefs.lastWorkspaceDirExists) {
        const bound = await bindDesktopSessionWorkdir({
          apiBaseUrl,
          sessionId: sid,
          dir: loadedPrefs.lastWorkspaceDir,
        })
        if (cancelled) return
        if (bound.ok) {
          setActiveWorkdir(bound.workDir ?? loadedPrefs.lastWorkspaceDir)
          setPhase('ready')
          return
        }
        // Auto-bind failed unexpectedly -> fall back to onboarding modal with error.
        setSelectedDir(loadedPrefs.defaultDir)
        setRememberWorkspace(loadedPrefs.rememberWorkspace)
        setOnboardingError(bound.error ?? null)
        setPhase('onboarding')
        return
      }

      setPhase('ready')
    }

    void bootstrap()
    return () => {
      cancelled = true
    }
  }, [apiBaseUrl, sessionCwd, sessionId])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return
      const target = event.target
      if (!(target instanceof Element)) return
      const anchor = target.closest('a[href]')
      if (!(anchor instanceof HTMLAnchorElement)) return
      if (anchor.target !== '_blank') return
      const href = anchor.href
      const currentOrigin = typeof window !== 'undefined' ? window.location?.origin : undefined
      if (!isExternalHttpUrl(href, currentOrigin)) return
      event.preventDefault()
      void openDesktopExternal(href)
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [])

  const handlePickDir = useCallback(async () => {
    const preload = getDesktopPreloadApi()
    if (!preload || typeof preload.pickWorkspaceDir !== 'function') return
    setOnboardingError(null)
    try {
      const picked = await preload.pickWorkspaceDir({ defaultPath: selectedDir || prefs?.defaultDir })
      if (picked.canceled) return
      if (picked.error) {
        setOnboardingError(picked.error)
        return
      }
      if (picked.dir) {
        setSelectedDir(picked.dir)
        setMissingPreviousDir(null)
      }
    } catch (err) {
      setOnboardingError(err instanceof Error ? err.message : String(err))
    }
  }, [prefs?.defaultDir, selectedDir])

  const handleConfirmOnboarding = useCallback(async () => {
    const targetDir = selectedDir.trim()
    if (!targetDir) return
    setOnboardingBusy(true)
    setOnboardingError(null)
    try {
      const preload = getDesktopPreloadApi()
      let finalDir = targetDir
      if (preload && typeof preload.setWorkspaceDir === 'function') {
        const saved = await preload.setWorkspaceDir({
          dir: targetDir,
          remember: rememberWorkspace,
        })
        if (!saved.ok || !saved.dir) {
          setOnboardingError(saved.error || 'Failed to save workspace directory.')
          return
        }
        finalDir = saved.dir
        if (saved.prefs) setPrefs(saved.prefs)
      }

      const sid = effectiveSessionId || 'standalone'
      const bound = await bindDesktopSessionWorkdir({
        apiBaseUrl,
        sessionId: sid,
        dir: finalDir,
      })
      if (!bound.ok) {
        setOnboardingError(bound.error || 'Failed to bind workspace directory.')
        return
      }
      setActiveWorkdir(bound.workDir ?? finalDir)
      setPhase('ready')
    } catch (err) {
      setOnboardingError(err instanceof Error ? err.message : String(err))
    } finally {
      setOnboardingBusy(false)
    }
  }, [apiBaseUrl, effectiveSessionId, rememberWorkspace, selectedDir])

  useEffect(() => {
    const preload = getDesktopPreloadApi()
    if (!preload || typeof preload.onChromeStateChange !== 'function') return
    return preload.onChromeStateChange((next) => {
      if (next && typeof next === 'object') {
        setChromeState(next)
      }
    })
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const preload = getDesktopPreloadApi()
    if (!preload || typeof preload.setChromeTheme !== 'function') return
    const sync = () => {
      const attr = document.documentElement.getAttribute('data-duckmap-theme')
      const theme: 'dark' | 'light' = attr === 'light' ? 'light' : 'dark'
      void preload.setChromeTheme?.(theme)
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-duckmap-theme'],
    })
    return () => observer.disconnect()
  }, [])

  const desktopChrome = useMemo<DuckMapWorkbenchProps['desktopChrome']>(() => {
    const search = typeof window !== 'undefined' ? window.location?.search : ''
    const mode = resolveRendererChromeMode(chromeState, search)
    const fallbackPlatform =
      desktopInfo?.cliTarget?.platform
      ?? (typeof navigator !== 'undefined' && /win/i.test(navigator.userAgent)
        ? 'win32'
        : typeof navigator !== 'undefined' && /linux/i.test(navigator.userAgent)
          ? 'linux'
          : 'darwin')
    return {
      mode,
      platform: chromeState?.platform ?? fallbackPlatform,
      isFullscreen: Boolean(chromeState?.isFullscreen),
      compactBrand: true,
    }
  }, [chromeState, desktopInfo?.cliTarget?.platform])

  const desktopCliOverride = useMemo<DuckMapWorkbenchProps['desktopCliOverride']>(() => {
    if (!desktopInfo) return null
    return {
      ...(desktopInfo.cliTarget?.platform ? { platform: desktopInfo.cliTarget.platform } : {}),
      ...(desktopInfo.cliWrapperPath !== undefined ? { wrapperPath: desktopInfo.cliWrapperPath } : {}),
      ...(desktopInfo.cliWrapperExists !== undefined ? { wrapperExists: desktopInfo.cliWrapperExists } : {}),
      ...(desktopInfo.cliWrapperInPath !== undefined ? { wrapperInPath: desktopInfo.cliWrapperInPath } : {}),
      ...(desktopInfo.cliWrapperExists && desktopInfo.cliWrapperInPath ? { cliOnPath: true } : {}),
      ...(desktopInfo.desktopRuntime !== undefined ? { desktopRuntime: desktopInfo.desktopRuntime } : {}),
    }
  }, [desktopInfo])

  const handleSwitchWorkspace = useCallback(async () => {
    const preload = getDesktopPreloadApi()
    if (!preload || typeof preload.pickWorkspaceDir !== 'function') return
    const picked = await preload.pickWorkspaceDir({ defaultPath: activeWorkdir || prefs?.defaultDir })
    if (picked.canceled || !picked.dir) return
    let finalDir = picked.dir
    if (typeof preload.setWorkspaceDir === 'function') {
      const saved = await preload.setWorkspaceDir({
        dir: picked.dir,
        remember: rememberWorkspace,
      })
      if (!saved.ok || !saved.dir) return
      finalDir = saved.dir
      if (saved.prefs) setPrefs(saved.prefs)
    }
    const sid = effectiveSessionId || 'standalone'
    const bound = await bindDesktopSessionWorkdir({
      apiBaseUrl,
      sessionId: sid,
      dir: finalDir,
    })
    if (bound.ok) {
      setActiveWorkdir(bound.workDir ?? finalDir)
    }
  }, [activeWorkdir, apiBaseUrl, effectiveSessionId, prefs?.defaultDir, rememberWorkspace])

  const handleInstallDesktopCli = useCallback(async () => {
    const preload = getDesktopPreloadApi()
    if (!preload || typeof preload.installCli !== 'function') return null
    const res = await preload.installCli()
    if (typeof preload.getInfo === 'function') {
      const refreshed = await preload.getInfo().catch(() => null)
      if (refreshed) setDesktopInfo(refreshed)
    }
    return {
      ok: Boolean(res?.ok),
      installedPath: res?.installedPath,
      inPath: res?.target?.inPath,
      message: res?.message,
    }
  }, [])

  if (phase === 'booting') {
    return (
      <div
        data-desktop-booting=""
        style={{
          width: '100%',
          height: '100%',
          background: resolvedTheme === 'light' ? '#f4f6f9' : '#050607',
        }}
      />
    )
  }

  if (phase === 'onboarding') {
    return (
      <WorkspaceOnboardingModal
        locale={resolvedLocale}
        theme={resolvedTheme}
        defaultDir={prefs?.defaultDir ?? selectedDir}
        selectedDir={selectedDir}
        remember={rememberWorkspace}
        missingPreviousDir={missingPreviousDir}
        busy={onboardingBusy}
        error={onboardingError}
        onSelectedDirChange={(dir) => {
          setSelectedDir(dir)
          setOnboardingError(null)
        }}
        onRememberChange={setRememberWorkspace}
        onPickDir={handlePickDir}
        onConfirm={handleConfirmOnboarding}
      />
    )
  }

  return (
    <DuckMapWorkbench
      bridge={bridge}
      apiBaseUrl={apiBaseUrl}
      sessionId={effectiveSessionId}
      sessionCwd={activeWorkdir}
      initialLocale={initialLocale}
      initialTheme={initialTheme}
      showTopBar={showTopBar}
      desktopChrome={desktopChrome}
      desktopCliOverride={desktopCliOverride}
      onSwitchWorkspace={handleSwitchWorkspace}
      onInstallDesktopCli={handleInstallDesktopCli}
    />
  )
}
