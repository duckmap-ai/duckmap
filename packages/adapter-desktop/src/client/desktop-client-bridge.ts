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
 * - 冷启动会话自举（空受控 Daemon 自动创建活跃 Agent 会话，根治 `SESSION_MISMATCH`）；
 * - 工作目录绑定与首次引导判定；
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

export interface DesktopCliInstallTarget {
  platform: string
  binDir: string
  wrapperPath: string
  inPath: boolean
  pathHint?: string
}

export interface DesktopCliRuntimeInfo {
  electronExecPath: string
  cliScriptPath: string
  bundledCliReady: boolean
}

export type DesktopChromeMode = 'islands' | 'unified' | 'native'

export interface DesktopChromeState {
  mode: DesktopChromeMode
  platform: string
  isFullscreen: boolean
}

export interface DesktopRuntimeInfo {
  version: string
  isPackaged: boolean
  daemon: DesktopDaemonStatus | null
  cliTarget?: DesktopCliInstallTarget
  cliWrapperPath?: string
  cliWrapperExists?: boolean
  cliWrapperInPath?: boolean
  desktopRuntime?: DesktopCliRuntimeInfo
  chrome?: DesktopChromeState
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

export interface DesktopWorkspacePrefs {
  version: 1
  defaultDir: string
  lastWorkspaceDir: string | null
  recentWorkspaceDirs: string[]
  rememberWorkspace: boolean
  onboardingCompleted: boolean
  lastWorkspaceDirExists: boolean
  needsOnboarding: boolean
}

export interface DesktopPickWorkspaceDirResult {
  canceled: boolean
  dir?: string
  error?: string
}

export interface DesktopSetWorkspaceDirResult {
  ok: boolean
  dir?: string
  prefs?: DesktopWorkspacePrefs
  error?: string
}

/** preload `contextBridge.exposeInMainWorld('duckmapDesktop', ...)` 暴露的窄接口。 */
export interface DesktopPreloadApi {
  getInfo(): Promise<DesktopRuntimeInfo>
  installCli(): Promise<DesktopCliInstallResult>
  uninstallCli(): Promise<DesktopCliUninstallResult>
  openExternal(url: string): Promise<void | boolean>
  getWorkspacePrefs(): Promise<DesktopWorkspacePrefs>
  pickWorkspaceDir(opts?: { defaultPath?: string }): Promise<DesktopPickWorkspaceDirResult>
  setWorkspaceDir(input: { dir: string; remember?: boolean }): Promise<DesktopSetWorkspaceDirResult>
  getChromeState?(): Promise<DesktopChromeState>
  setChromeTheme?(theme: 'dark' | 'light'): Promise<{ ok: boolean; theme: 'dark' | 'light' }>
  onChromeStateChange?(listener: (state: DesktopChromeState) => void): () => void
}

/** Resolve renderer chrome mode: URL `?chrome=...` override > preload IPC state > `'islands'`. */
export function resolveRendererChromeMode(
  chromeState?: Pick<DesktopChromeState, 'mode'> | null,
  search?: string,
): DesktopChromeMode {
  if (typeof search === 'string' && search) {
    try {
      const raw = new URLSearchParams(search).get('chrome')?.trim().toLowerCase()
      if (raw === 'native' || raw === 'unified' || raw === 'islands') {
        return raw
      }
    } catch { /* ignore malformed query */ }
  }
  const fromHost = chromeState?.mode
  if (fromHost === 'native' || fromHost === 'unified' || fromHost === 'islands') {
    return fromHost
  }
  return 'islands'
}

interface DesktopWindowLike {
  duckmapDesktop?: unknown
  open?: (url: string, target?: string, features?: string) => unknown
  location?: { origin?: string; href?: string }
  history?: { replaceState?: (data: unknown, unused: string, url?: string | URL | null) => void }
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

export interface EnsureDesktopSessionOptions {
  apiBaseUrl?: string
  initialSessionId?: string
  label?: string
  fetchImpl?: typeof fetch
}

export interface EnsureDesktopSessionResult {
  sessionId: string
  managed: boolean
  created: boolean
}

/**
 * 确保 Desktop 渲染端持有合法会话：
 * - 显式传入 `initialSessionId` 时直接沿用；
 * - 否则读取 `GET /webgis/sessions`：
 *   - 非受控模式回退 `'standalone'`；
 *   - 受控模式且已有 `activeSessionId` 时直接复用；
 *   - 受控模式且尚无活跃会话（Desktop 冷启动）时自动调用
 *     `POST /webgis/sessions { action: 'create', role: 'agent', activate: true }`，根治 `SESSION_MISMATCH`。
 */
export async function ensureDesktopSession(
  opts: EnsureDesktopSessionOptions = {},
): Promise<EnsureDesktopSessionResult> {
  const explicit = opts.initialSessionId?.trim()
  if (explicit) {
    return { sessionId: explicit, managed: true, created: false }
  }
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    return { sessionId: 'standalone', managed: false, created: false }
  }
  const apiPrefix = (opts.apiBaseUrl ?? '').replace(/\/$/, '')
  try {
    const listRes = await fetchFn(`${apiPrefix}/webgis/sessions`, { cache: 'no-store' })
    if (!listRes.ok) {
      return { sessionId: 'standalone', managed: false, created: false }
    }
    const listData = (await listRes.json()) as {
      ok?: boolean
      managed?: boolean
      activeSessionId?: string | null
    }
    if (!listData?.ok) {
      return { sessionId: 'standalone', managed: false, created: false }
    }
    if (!listData.managed) {
      return { sessionId: 'standalone', managed: false, created: false }
    }
    if (typeof listData.activeSessionId === 'string' && listData.activeSessionId.trim()) {
      return { sessionId: listData.activeSessionId.trim(), managed: true, created: false }
    }

    const createRes = await fetchFn(`${apiPrefix}/webgis/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'create',
        role: 'agent',
        activate: true,
        label: opts.label ?? 'Desktop',
      }),
    })
    if (!createRes.ok) {
      return { sessionId: 'standalone', managed: true, created: false }
    }
    const createData = (await createRes.json()) as {
      ok?: boolean
      activeSessionId?: string | null
      session?: { id?: string } | null
    }
    const createdId = createData?.session?.id?.trim() || createData?.activeSessionId?.trim()
    if (createdId) {
      return { sessionId: createdId, managed: true, created: true }
    }
    return { sessionId: 'standalone', managed: true, created: false }
  } catch {
    return { sessionId: 'standalone', managed: false, created: false }
  }
}

export interface BindDesktopWorkdirOptions {
  apiBaseUrl?: string
  sessionId: string
  dir: string
  fetchImpl?: typeof fetch
}

export interface BindDesktopWorkdirResult {
  ok: boolean
  workDir?: string
  error?: string
}

/** 调用 `POST /webgis/workspace-maps { action: 'bind_workdir', dir }` 绑定会话工作目录。 */
export async function bindDesktopSessionWorkdir(
  opts: BindDesktopWorkdirOptions,
): Promise<BindDesktopWorkdirResult> {
  const dir = opts.dir.trim()
  if (!dir) return { ok: false, error: 'Workspace directory is empty.' }
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    return { ok: false, error: 'Fetch API is unavailable.' }
  }
  const apiPrefix = (opts.apiBaseUrl ?? '').replace(/\/$/, '')
  const query = opts.sessionId.trim() ? `?session=${encodeURIComponent(opts.sessionId.trim())}` : ''
  try {
    const res = await fetchFn(`${apiPrefix}/webgis/workspace-maps${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'bind_workdir', dir }),
    })
    const payload = (await res.json().catch(() => null)) as {
      ok?: boolean
      workDir?: string
      error?: string
      message?: string
    } | null
    if (!res.ok || !payload?.ok) {
      return {
        ok: false,
        error: payload?.error || payload?.message || `Failed to bind workspace directory (HTTP ${res.status}).`,
      }
    }
    return { ok: true, workDir: payload.workDir ?? dir }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/** 判定 Desktop 启动时是否需要弹出工作目录轻引导弹窗。 */
export function shouldShowWorkspaceOnboarding(opts: {
  sessionCwd?: string
  prefs: DesktopWorkspacePrefs | null
}): boolean {
  if (opts.sessionCwd?.trim()) return false
  if (!opts.prefs) return false
  return (
    opts.prefs.needsOnboarding
    || !opts.prefs.onboardingCompleted
    || !opts.prefs.lastWorkspaceDir
    || !opts.prefs.lastWorkspaceDirExists
  )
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
