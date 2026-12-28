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
 * - 通过 `createDesktopClientBridge()` 以 `hostKind: 'desktop'` 复用 `@duckmap/web-ui/workbench`；
 * - 监听 `<a target="_blank" href="http(s)://...">` 外链点击，统一交由 preload `openExternal`
 *   在系统浏览器打开，避免 Electron 内新建浏览器窗口。
 */
import { useEffect, useMemo } from 'react'
import { DuckMapWorkbench } from '@duckmap/web-ui/workbench'
import type { WebgisLocale } from '@duckmap/web-ui/i18n/keys'
import type { DuckmapTheme } from '@duckmap/web-ui/theme'
import {
  createDesktopClientBridge,
  isExternalHttpUrl,
  openDesktopExternal,
} from './desktop-client-bridge.js'

export interface DesktopWorkbenchProps {
  apiBaseUrl?: string
  sessionId?: string
  sessionCwd?: string
  initialLocale?: WebgisLocale
  initialTheme?: DuckmapTheme
  showTopBar?: boolean
}

export function DesktopWorkbench({
  apiBaseUrl,
  sessionId,
  sessionCwd,
  initialLocale,
  initialTheme,
  showTopBar,
}: DesktopWorkbenchProps) {
  const bridge = useMemo(
    () => createDesktopClientBridge({ apiBaseUrl, sessionId }),
    [apiBaseUrl, sessionId],
  )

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

  return (
    <DuckMapWorkbench
      bridge={bridge}
      apiBaseUrl={apiBaseUrl}
      sessionId={sessionId}
      sessionCwd={sessionCwd}
      initialLocale={initialLocale}
      initialTheme={initialTheme}
      showTopBar={showTopBar}
    />
  )
}
