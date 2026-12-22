/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * HostBridge React Context 与独立端默认桥接工厂。
 */
import { createContext, useContext, useEffect, type ReactNode } from 'react'
import { registerComposerPrefillHandler } from '../composer-prefill.js'
import { createTranslator } from '../i18n/dictionary.js'
import type { WebgisLocale } from '../i18n/keys.js'
import { setApiBaseUrl } from '../sessionUrl.js'
import { setApiLocale } from '../api-client.js'
import { applyDuckmapTheme, getDuckmapTheme, type DuckmapTheme } from '../theme.js'
import type { ClientHostBridge, ClientHostKind, ClientUiExtension } from './types.js'
import { detectSurfaceProfile, type ConnectionState, type SurfaceProfile } from './surface-profile.js'

const HostBridgeContext = createContext<ClientHostBridge | null>(null)

export interface HostBridgeProviderProps {
  bridge: ClientHostBridge
  children: ReactNode
}

export function HostBridgeProvider({ bridge, children }: HostBridgeProviderProps) {
  // 在子组件渲染前同步更新，避免切换语言后的首帧请求仍带旧 locale。
  // Update before children render so the first request after a locale switch carries the new locale.
  setApiLocale(bridge.locale)

  useEffect(() => {
    setApiBaseUrl(bridge.apiBaseUrl)
  }, [bridge.apiBaseUrl])

  useEffect(() => {
    applyDuckmapTheme(bridge.theme)
  }, [bridge.theme])

  useEffect(() => {
    if (!bridge.onPrefillPrompt) {
      registerComposerPrefillHandler(null)
      return
    }
    registerComposerPrefillHandler((_sessionId, text) => bridge.onPrefillPrompt!(text))
    return () => registerComposerPrefillHandler(null)
  }, [bridge.onPrefillPrompt])

  return <HostBridgeContext.Provider value={bridge}>{children}</HostBridgeContext.Provider>
}

export function useHostBridge(): ClientHostBridge {
  const ctx = useContext(HostBridgeContext)
  if (!ctx) {
    throw new Error('useHostBridge() must be used inside <HostBridgeProvider>.')
  }
  return ctx
}

/** 可选读取（供兼容旧直接调用方式的组件安全降级）。 */
export function useOptionalHostBridge(): ClientHostBridge | null {
  return useContext(HostBridgeContext)
}

export interface StandaloneBridgeOptions {
  hostKind?: ClientHostKind
  apiBaseUrl?: string
  sessionId?: string
  theme?: DuckmapTheme
  locale?: WebgisLocale
  uiExtensions?: readonly ClientUiExtension[]
  surface?: SurfaceProfile
  connectionState?: ConnectionState
  onConnectionStateChange?: (state: ConnectionState) => void
  onThemeChange?: (theme: DuckmapTheme) => void
  onLocaleChange?: (locale: WebgisLocale) => void
}

/** 构造独立浏览器 / MCP Workbench / 单元测试默认使用的 ClientHostBridge。 */
export function createStandaloneBridge(opts: StandaloneBridgeOptions = {}): ClientHostBridge {
  const locale: WebgisLocale = opts.locale ?? 'zh'
  const theme: DuckmapTheme = opts.theme ?? getDuckmapTheme()
  const hostKind = opts.hostKind ?? 'standalone'
  return {
    hostKind,
    apiBaseUrl: opts.apiBaseUrl ?? '',
    sessionId: opts.sessionId ?? 'default',
    theme,
    locale,
    t: createTranslator(locale),
    uiExtensions: opts.uiExtensions ?? [],
    surface: opts.surface ?? detectSurfaceProfile({ hostKind }),
    connectionState: opts.connectionState,
    onConnectionStateChange: opts.onConnectionStateChange,
    onThemeChange: opts.onThemeChange,
    onLocaleChange: opts.onLocaleChange,
  }
}
