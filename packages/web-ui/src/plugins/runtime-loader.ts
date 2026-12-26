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
import type { ClientUiExtension } from '../bridge/types.js'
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

const loadedModuleCache = new Map<string, Promise<ClientUiExtension[]>>()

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
): Promise<ClientUiExtension[]> {
  if (!plugin.frontendEntryUrl || !plugin.enabled) return Promise.resolve([])
  const base = apiBaseUrl.replace(/\/$/, '')
  const versionTag = encodeURIComponent(plugin.sha256?.slice(0, 8) || plugin.version)
  const sep = plugin.frontendEntryUrl.includes('?') ? '&' : '?'
  const fullUrl = `${base}${plugin.frontendEntryUrl}${sep}v=${versionTag}`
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

export function useRuntimePlugins(apiBaseUrl = ''): {
  plugins: RuntimePluginSummary[]
  dynamicUiExtensions: ClientUiExtension[]
  airGapped: boolean
  loading: boolean
  refresh: () => Promise<void>
} {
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
      const loadedGroups = await Promise.all(
        data.plugins
          .filter((p) => p.enabled && p.frontendEntryUrl)
          .map((p) => loadFrontendPluginExtensions(apiBaseUrl, p)),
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
  }, [apiBaseUrl])

  useEffect(() => {
    installDuckMapHostSdk()
    void refresh()
    const onChanged = () => { void refresh() }
    window.addEventListener(PLUGINS_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(PLUGINS_CHANGED_EVENT, onChanged)
  }, [refresh])

  return { plugins, dynamicUiExtensions, airGapped, loading, refresh }
}
