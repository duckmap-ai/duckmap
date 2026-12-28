/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Desktop renderer 桥接辅助（纯浏览器安全，零 Node 依赖）：
 * - 读取 preload 暴露的强类型 `window.duckmapDesktop` API；
 * - 判定并路由外部 http(s) 链接（Electron 走 preload `openExternal`，浏览器降级 `window.open`）；
 * - 构造 `createDesktopClientBridge()` 最小覆盖对象：只声明 hostKind 等静态字段，
 *   不写死 surface / theme / locale / t，避免覆盖 `DuckMapWorkbench` 的实时状态。
 */
import type { ClientHostBridge } from '@duckmap/web-ui/bridge'

export type DesktopDaemonMode = 'managed' | 'reused'

/** 与 Electron main `getInfo` IPC 返回的后台守护进程状态保持一致。 */
export interface DesktopDaemonStatus {
  mode: DesktopDaemonMode
  url: string
  port: number
  instanceId: string
  version: string
  pid?: number
  restarts: number
}

export interface DesktopRuntimeInfo {
  version: string
  isPackaged: boolean
  daemon: DesktopDaemonStatus | null
}

export interface DesktopCliInstallTarget {
  platform: string
  binDir: string
  wrapperPath: string
  inPath: boolean
  pathHint?: string
}

export interface DesktopCliInstallResult {
  ok: boolean
  target: DesktopCliInstallTarget
  installedPath: string
  message: string
}

export interface DesktopCliUninstallResult {
  ok: boolean
  removed: boolean
  path: string
}

/** preload `contextBridge.exposeInMainWorld('duckmapDesktop', ...)` 暴露的窄接口。 */
export interface DesktopPreloadApi {
  getInfo(): Promise<DesktopRuntimeInfo>
  installCli(): Promise<DesktopCliInstallResult>
  uninstallCli(): Promise<DesktopCliUninstallResult>
  openExternal(url: string): Promise<void | boolean>
}

interface DesktopWindowLike {
  duckmapDesktop?: unknown
  open?: (url: string, target?: string, features?: string) => unknown
  location?: { origin?: string; href?: string }
}

/** 通过类型化读取访问 `window`，不向 Node 全局类型注入 DOM `Window`。 */
function getDesktopWindow(): DesktopWindowLike | null {
  const g = globalThis as typeof globalThis & { window?: DesktopWindowLike }
  const w = g.window
  return w !== null && typeof w === 'object' ? w : null
}

/** 安全读取 preload API；在普通浏览器或未注入 preload 时返回 null。 */
export function getDesktopPreloadApi(): DesktopPreloadApi | null {
  const api = getDesktopWindow()?.duckmapDesktop
  if (!api || typeof api !== 'object') return null
  return api as DesktopPreloadApi
}

/** 仅允许 `http:` / `https:` 链接；提供 `currentOrigin` 时排除同源链接。 */
export function isExternalHttpUrl(rawUrl: string, currentOrigin?: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (!currentOrigin) return true
  let origin: string
  try {
    origin = new URL(currentOrigin).origin
  } catch {
    origin = currentOrigin.replace(/\/+$/, '')
  }
  return parsed.origin !== origin
}

/** 在系统浏览器打开外部 http(s) 链接；拒绝非 http(s) URL。 */
export async function openDesktopExternal(url: string): Promise<boolean> {
  if (!isExternalHttpUrl(url)) return false
  const api = getDesktopPreloadApi()
  if (api && typeof api.openExternal === 'function') {
    try {
      const result = await api.openExternal(url)
      return result !== false
    } catch {
      return false
    }
  }
  const win = getDesktopWindow()
  if (win && typeof win.open === 'function') {
    try {
      return Boolean(win.open(url, '_blank', 'noopener,noreferrer'))
    } catch {
      return false
    }
  }
  return false
}

export interface CreateDesktopClientBridgeOptions {
  apiBaseUrl?: string
  sessionId?: string
}

/**
 * 构造传给 `<DuckMapWorkbench bridge={...} />` 的最小桥接覆盖。
 * 仅包含 `hostKind: 'desktop'` 与显式提供的 `apiBaseUrl` / `sessionId`；
 * 主题、语言、翻译函数与 SurfaceProfile 全部留给工作台实时派生。
 */
export function createDesktopClientBridge(
  opts: CreateDesktopClientBridgeOptions = {},
): Partial<ClientHostBridge> {
  const sessionId = opts.sessionId?.trim()
  return {
    hostKind: 'desktop',
    ...(opts.apiBaseUrl !== undefined ? { apiBaseUrl: opts.apiBaseUrl } : {}),
    ...(sessionId ? { sessionId } : {}),
  }
}
