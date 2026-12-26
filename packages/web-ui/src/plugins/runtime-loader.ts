/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 前端运行时插件清单拉取与同源动态 ESM 加载器。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ClientHostKind, ClientUiExtension } from '../bridge/types.js'
import type { WebgisLocale } from '../i18n/keys.js'
import { installDuckMapHostSdk } from './host-sdk.js'

export type RuntimePluginStatus =
  | 'ready'
  | 'activation_required'
  | 'degraded'
  | 'disabled'
  | 'error'

export type RuntimeLocalizedText = string | { zh: string; en: string }

export interface RuntimePluginMessage {
  level: 'info' | 'warning' | 'error'
  title: string
  detail?: string
  actionLabel?: string
  actionKind?: 'activate' | 'open-url' | 'retry'
  actionUrl?: string
}

export interface RuntimePluginMenuEntry {
  id: string
  slotId: string
  label: RuntimeLocalizedText
  order?: number
}

export interface RuntimePluginSummary {
  id: string
  version: string
  name: RuntimeLocalizedText
  description?: RuntimeLocalizedText
  author?: string
  homepage?: string
  accessMode: 'free' | 'licensed'
  permissions: string[]
  source: 'installed' | 'env-override' | 'inline'
  enabled: boolean
  status: RuntimePluginStatus
  message?: RuntimePluginMessage
  badgeText?: string
  menuEntries: RuntimePluginMenuEntry[]
  activationSlotId?: string
  frontendEntryUrl?: string
  needsRestart: boolean
  sha256?: string
  installedAt?: number
}

export interface RuntimePluginsResponse {
  ok: boolean
  instanceId?: string
  airGapped?: boolean
  fingerprint?: string
  plugins: RuntimePluginSummary[]
}

export const PLUGINS_CHANGED_EVENT = 'duckmap:plugins-changed'

export function resolvePluginText(text: RuntimeLocalizedText | undefined, isZh: boolean, fallback = ''): string {
  if (!text) return fallback
  if (typeof text === 'string') return text
  return isZh ? (text.zh || text.en || fallback) : (text.en || text.zh || fallback)
}

export interface PluginUiRuntimeSupport {
  readonly supported: boolean
  readonly reason?: 'dsh-csp-cjs'
  readonly messageKey?: 'plugins.dshUiDegradedNotice'
}

export const DSH_PLUGIN_UI_DEGRADED_NOTICE = {
  zh: '当前 DSH 宿主环境受 CSP 与单包运行策略限制，不支持在浏览器运行时动态挂载 .tgz 插件 UI 扩展；插件后端工具与核心地图功能保持正常。如需使用插件扩展面板，请通过独立浏览器工作台打开。',
  en: 'Dynamic browser loading of .tgz plugin UI extensions is unavailable in the DSH host due to CSP and bundled runtime constraints. Backend plugin tools and core map features remain fully functional; open the standalone browser workbench to use plugin UI panels.',
} as const

/** 判断当前宿主环境是否支持浏览器运行时动态加载 `.tgz` 前端 UI 扩展。 */
export function getPluginUiRuntimeSupport(hostKind?: ClientHostKind): PluginUiRuntimeSupport {
  if (hostKind === 'dsh') {
    return {
      supported: false,
      reason: 'dsh-csp-cjs',
      messageKey: 'plugins.dshUiDegradedNotice',
    }
  }
  return { supported: true }
}

/** 当前宿主是否处于 DSH 插件 UI 安全降级模式。 */
export function isDshPluginUiDegraded(hostKind?: ClientHostKind): boolean {
  return !getPluginUiRuntimeSupport(hostKind).supported
}

/** 获取 DSH 宿主下的中英文安全降级提示文案。 */
export function getDshPluginUiDegradedNotice(locale: WebgisLocale = 'zh'): string {
  return locale === 'en' ? DSH_PLUGIN_UI_DEGRADED_NOTICE.en : DSH_PLUGIN_UI_DEGRADED_NOTICE.zh
}

function getLoadedModuleCache(): Map<string, Promise<ClientUiExtension[]>> {
  const g = globalThis as typeof globalThis & {
    __duckmapPluginModuleCache?: Map<string, Promise<ClientUiExtension[]>>
  }
  if (!g.__duckmapPluginModuleCache) {
    g.__duckmapPluginModuleCache = new Map<string, Promise<ClientUiExtension[]>>()
  }
  return g.__duckmapPluginModuleCache
}

function normalizeUiExtensions(exported: unknown): ClientUiExtension[] {
  if (!exported) return []
  const mod = exported as Record<string, unknown>
  let raw: unknown
  if (typeof mod.createUiExtensions === 'function') {
    raw = (mod.createUiExtensions as () => unknown)()
  } else if (typeof mod.default === 'function') {
    raw = (mod.default as () => unknown)()
  } else if (Array.isArray(mod.uiExtensions)) {
    raw = mod.uiExtensions
  } else if (Array.isArray(mod.default)) {
    raw = mod.default
  } else {
    raw = []
  }
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (item): item is ClientUiExtension =>
      Boolean(item)
      && typeof item === 'object'
      && typeof (item as ClientUiExtension).id === 'string'
      && typeof (item as ClientUiExtension).slot === 'string'
      && typeof (item as ClientUiExtension).component === 'function',
  )
}

export function loadFrontendPluginExtensions(
  apiBaseUrl: string,
  plugin: RuntimePluginSummary,
  opts: { hostKind?: ClientHostKind } = {},
): Promise<ClientUiExtension[]> {
  if (isDshPluginUiDegraded(opts.hostKind)) {
    // DSH 宿主受 CSP 与 CJS 单包限制，严禁触发动态 import(fullUrl)，保持核心地图与后端工具稳定运行。
    return Promise.resolve([])
  }
  if (!plugin.frontendEntryUrl || !plugin.enabled) return Promise.resolve([])
  const base = apiBaseUrl.replace(/\/$/, '')
  const versionTag = encodeURIComponent(plugin.sha256?.slice(0, 8) || plugin.version)
  const sep = plugin.frontendEntryUrl.includes('?') ? '&' : '?'
  const fullUrl = `${base}${plugin.frontendEntryUrl}${sep}v=${versionTag}`
  const loadedModuleCache = getLoadedModuleCache()
  const existing = loadedModuleCache.get(fullUrl)
  if (existing) return existing
  installDuckMapHostSdk()
  const promise = (async () => {
    try {
      const mod = await import(/* @vite-ignore */ fullUrl)
      return normalizeUiExtensions(mod)
    } catch (err) {
      loadedModuleCache.delete(fullUrl)
      console.warn(`[webgis] Failed to load plugin UI module ${plugin.id}:`, err)
      return []
    }
  })()
  loadedModuleCache.set(fullUrl, promise)
  return promise
}

export function dispatchPluginsChangedEvent(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PLUGINS_CHANGED_EVENT))
  }
}

export function useRuntimePlugins(
  apiBaseUrl = '',
  hostKind?: ClientHostKind,
): {
  plugins: RuntimePluginSummary[]
  dynamicUiExtensions: ClientUiExtension[]
  airGapped: boolean
  loading: boolean
  uiRuntimeDegraded: boolean
  uiRuntimeSupport: PluginUiRuntimeSupport
  refresh: () => Promise<void>
} {
  const uiRuntimeSupport = getPluginUiRuntimeSupport(hostKind)
  const uiRuntimeDegraded = !uiRuntimeSupport.supported
  const [plugins, setPlugins] = useState<RuntimePluginSummary[]>([])
  const [dynamicUiExtensions, setDynamicUiExtensions] = useState<ClientUiExtension[]>([])
  const [airGapped, setAirGapped] = useState(false)
  const [loading, setLoading] = useState(false)
  const seqRef = useRef(0)

  const refresh = useCallback(async () => {
    const reqSeq = ++seqRef.current
    setLoading(true)
    try {
      const base = apiBaseUrl.replace(/\/$/, '')
      const res = await fetch(`${base}/webgis/plugins`, { cache: 'no-store' })
      if (!res.ok) return
      const data = (await res.json()) as RuntimePluginsResponse
      if (reqSeq !== seqRef.current || !data?.ok || !Array.isArray(data.plugins)) return
      setPlugins(data.plugins)
      setAirGapped(Boolean(data.airGapped))
      if (uiRuntimeDegraded) {
        setDynamicUiExtensions([])
        return
      }
      const loadedGroups = await Promise.all(
        data.plugins
          .filter((p) => p.enabled && p.frontendEntryUrl)
          .map((p) => loadFrontendPluginExtensions(apiBaseUrl, p, { hostKind })),
      )
      if (reqSeq !== seqRef.current) return
      const merged: ClientUiExtension[] = []
      const seen = new Set<string>()
      for (const grp of loadedGroups) {
        for (const ext of grp) {
          if (seen.has(ext.id)) continue
          seen.add(ext.id)
          merged.push(ext)
        }
      }
      setDynamicUiExtensions(merged)
    } catch {
      // fail-open: older servers without /webgis/plugins simply show empty list
    } finally {
      if (reqSeq === seqRef.current) setLoading(false)
    }
  }, [apiBaseUrl, hostKind, uiRuntimeDegraded])

  useEffect(() => {
    if (!uiRuntimeDegraded) {
      installDuckMapHostSdk()
    }
    void refresh()
    if (typeof window === 'undefined') return
    const onChanged = () => { void refresh() }
    window.addEventListener(PLUGINS_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(PLUGINS_CHANGED_EVENT, onChanged)
  }, [refresh, uiRuntimeDegraded])

  return {
    plugins,
    dynamicUiExtensions,
    airGapped,
    loading,
    uiRuntimeDegraded,
    uiRuntimeSupport,
    refresh,
  }
}
