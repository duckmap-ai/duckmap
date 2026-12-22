/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 捕获当前页面中与 DuckMap 相关的未处理异常 / Promise 拒绝，并上报到会话消息日志。
 * Captures uncaught DuckMap-related window errors / unhandled rejections and reports them to the session log.
 */
import { useEffect, useRef } from 'react'
import { reportClientMessage } from './messages-api.js'

const RELEVANT_RE = /duckmap|webgis|maplibre|deck\.gl|deck-|sqlstudio|sql-studio|tile3d|gis\.js|gis-|draw\.js|export\.js|dash\.js|assets\/(?:gis|deck|draw|export|tile3d|sqlstudio|dash)|web-ui/i
const NETWORK_RE = /failed to fetch|networkerror|load failed|fetch failed|network request failed|timed out|timeout|err_connection|err_network|econn|offline/i
const IGNORE_RE = /ResizeObserver loop|Script error\.?$/i

function clip(raw: unknown, max: number): string {
  const text = typeof raw === 'string' ? raw : String(raw ?? '')
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function useClientErrorCapture(sessionId: string | undefined): void {
  const sidRef = useRef(sessionId)
  sidRef.current = sessionId

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onError = (ev: ErrorEvent): void => {
      try {
        const message = ev.message || (ev.error instanceof Error ? ev.error.message : '') || ''
        if (!message || IGNORE_RE.test(message)) return
        const stack = ev.error instanceof Error ? (ev.error.stack ?? '') : ''
        const file = ev.filename || ''
        if (!RELEVANT_RE.test(`${message}\n${stack}\n${file}`)) return
        reportClientMessage(sidRef.current, {
          category: NETWORK_RE.test(message) ? 'network' : 'error',
          title: clip(message, 160),
          detail: clip([stack, file ? `${file}:${ev.lineno}:${ev.colno}` : ''].filter(Boolean).join('\n'), 2000),
          source: 'window.onerror',
          ...(file ? { request: clip(file, 220) } : {}),
        })
      } catch {
        // never break page error handling
      }
    }
    const onRejection = (ev: PromiseRejectionEvent): void => {
      try {
        const reason: unknown = ev.reason
        const message = reason instanceof Error
          ? reason.message
          : (typeof reason === 'string' ? reason : (reason && typeof reason === 'object' && 'message' in reason ? String((reason as { message?: unknown }).message ?? '') : String(reason ?? '')))
        if (!message || IGNORE_RE.test(message)) return
        const stack = reason instanceof Error ? (reason.stack ?? '') : ''
        if (!RELEVANT_RE.test(`${message}\n${stack}`)) return
        reportClientMessage(sidRef.current, {
          category: NETWORK_RE.test(message) ? 'network' : 'error',
          title: clip(message || 'Unhandled rejection', 160),
          detail: clip(stack || message, 2000),
          source: 'unhandledrejection',
        })
      } catch {
        // ignore
      }
    }
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
    return () => {
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onRejection)
    }
  }, [])
}
