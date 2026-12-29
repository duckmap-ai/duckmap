/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * MCP 进程内嵌本地 WebGIS Workbench 管理器。
 * 严守 MCP STDIO 协议铁律：所有日志全部输出到 stderr，绝不向 stdout 写入非 JSON-RPC 字节。
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createDefaultTelemetryContextResolver,
  createStandaloneRuntime,
  isUnsafeDefaultWorkdir,
  loadExternalExtensions,
  resolveWorkspaceMapsDir,
  startStandaloneDuckMapServer,
  type DuckMapExtension,
  type HostLogger,
  type ResolvedWorkDir,
  type StandaloneDuckMapServer,
  type WorkDirSource,
} from '@duckmap/core'
import {
  AgentActivityTracker,
  createLocalAgentDetector,
  type AgentActivityRecordInput,
  type LocalAgentDetectorOptions,
} from './agent-detector.js'
import { DUCKMAP_MCP_VERSION } from './version.js'
import type { McpToolProfile } from './profiles.js'
import { deriveCandidateWorkdir, normalizeSafeWorkdir, resolveSafeClientCwdHint } from './workspace-utils.js'

/** 将全部 Core 日志安全定向到 stderr，防止污染 MCP STDIO JSON-RPC 通道。 */
export function createStderrLogger(verbose = false): HostLogger {
  return {
    info: (...args) => {
      if (verbose) process.stderr.write(`[duckmap-mcp] ${args.map(String).join(' ')}\n`)
    },
    warn: (...args) => {
      process.stderr.write(`[duckmap-mcp:warn] ${args.map(String).join(' ')}\n`)
    },
    debug: (...args) => {
      if (verbose) process.stderr.write(`[duckmap-mcp:debug] ${args.map(String).join(' ')}\n`)
    },
    error: (...args) => {
      process.stderr.write(`[duckmap-mcp:error] ${args.map(String).join(' ')}\n`)
    },
  }
}

/** 自动定位 `@duckmap/web-ui/dist-spa` 静态前端目录（兼容 Monorepo 开发态与打包发布态）。 */
export function resolveDefaultSpaDir(): string | undefined {
  const here = fileURLToPath(new URL('.', import.meta.url))
  const candidates = [
    resolve(here, '../../web-ui/dist-spa'),
    resolve(here, '../../../web-ui/dist-spa'),
    resolve(here, '../spa'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir
  }
  return undefined
}

export function openUrlInBrowser(url: string): boolean {
  try {
    if (process.platform === 'darwin') {
      execFile('open', [url], () => {})
      return true
    }
    if (process.platform === 'win32') {
      execFile('cmd', ['/c', 'start', '', url], () => {})
      return true
    }
    execFile('xdg-open', [url], () => {})
    return true
  } catch {
    return false
  }
}

export type WorkbenchSurfaceMode = 'desktop' | 'embedded'

/** 宿主浏览器能力声明：由宿主通过 `__duckmapHostContext.browser` 显式告知 MCP。 */
export interface DuckMapHostBrowserCapability {
  /** true：宿主自行承接工作台打开（内置浏览器 / 应用内 WebView / 应用路由）；MCP 绝不拉起系统浏览器。 */
  managed: boolean
  /** 宿主偏好的工作台 URL 形态；缺省 'desktop'。侧边栏/WebView 宿主可声明 'embedded'。 */
  preferredSurface?: WorkbenchSurfaceMode
}

/** 解析后的有效宿主浏览器能力。 */
export interface ResolvedHostBrowserCapability {
  managed: boolean
  preferredSurface: WorkbenchSurfaceMode
}

/** MCP 系统浏览器启动策略（由 CLI flag / `DUCKMAP_AUTO_OPEN` / 默认值决定）。 */
export interface McpBrowserOpenPolicy {
  /** 首次地图动作时是否自动拉起系统浏览器。 */
  autoOpen: boolean
  /** 服务端策略是否允许拉起系统浏览器（仅宿主未声明 managed 时生效）。 */
  systemBrowserAllowed: boolean
}

/** `resolveHostBrowserCapability` 的结构化输入（兼容 DuckMapHostContext）。 */
export interface HostBrowserCapabilityContext {
  host?: string | null
  browser?: DuckMapHostBrowserCapability | null
}

/** MCP 本地工作台默认优先端口段：重启 MCP 时尽量复用同一端口，避免桌面浏览器旧标签页断连变“孤儿页”。 */
export const DEFAULT_MCP_PORT_START = 18920
export const DEFAULT_MCP_PORT_SPAN = 20

export interface BuildWorkbenchUrlOptions {
  sessionId: string
  lang?: 'zh' | 'en'
  mode?: WorkbenchSurfaceMode
  topbar?: boolean
  theme?: 'light' | 'dark'
  /** 已绑定的宿主工作区目录（让独立 SPA 的首次请求即携带 x-webgis-cwd，避免“无工作区”误报）。 */
  cwd?: string
}

export function buildWorkbenchUrl(baseUrl: string, opts: BuildWorkbenchUrlOptions): string {
  const qs = new URLSearchParams({ session: opts.sessionId })
  if (opts.lang === 'zh' || opts.lang === 'en') qs.set('lang', opts.lang)
  if (opts.mode === 'embedded') qs.set('embed', '1')
  if (opts.topbar === false) qs.set('topbar', '0')
  if (opts.theme === 'light' || opts.theme === 'dark') qs.set('theme', opts.theme)
  if (opts.cwd?.trim()) qs.set('cwd', opts.cwd.trim())
  return `${baseUrl.replace(/\/$/, '')}/?${qs.toString()}`
}

function resolvePortCandidates(explicitPort: number | undefined): number[] {
  if (explicitPort === 0) return [0]
  if (typeof explicitPort === 'number' && Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort <= 65535) {
    return [explicitPort, 0]
  }
  const envPort = Number(process.env.DUCKMAP_PORT)
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    return [envPort, 0]
  }
  const list: number[] = []
  for (let i = 0; i < DEFAULT_MCP_PORT_SPAN; i++) {
    list.push(DEFAULT_MCP_PORT_START + i)
  }
  list.push(0)
  return list
}

export interface McpWorkbenchOptions {
  host?: string
  /** 首选端口（未传时优先尝试 DUCKMAP_PORT 或 18920..18939 固定端口段，最后回退 0 随机端口；显式传 0 直接随机端口）。 */
  port?: number
  /** 默认工作区目录；传 `null` 时禁用静态回退（必须由宿主上下文或客户端 cwd 绑定，如 DSH MCP 桥接）。 */
  workdir?: string | null
  /** 是否以 `--dynamic-workdir` 动态工作区模式启动（延迟首次 attach，等待宿主上下文路由会话，避免产生空垃圾会话）。 */
  dynamicWorkdir?: boolean
  dataDir?: string
  /** MCP 工具档位：full（全部工具，默认）或 lite（16 个高频工具）。 / MCP tool profile: full (default) or lite (16 high-frequency tools). */
  profile?: McpToolProfile
  /** 显式会话 ID；未传时按 `DUCKMAP_SESSION_ID` > 高熵随机 `mcp-<12位hex>` 自动生成，避免多会话默认撞车。 */
  sessionId?: string
  lang?: 'zh' | 'en'
  spaDir?: string
  /** 是否在首次触发地图图层/导航变化时自动拉起系统浏览器（未传时读取 `DUCKMAP_AUTO_OPEN`，默认 false；`--open` / `DUCKMAP_AUTO_OPEN=1` 才会开启；`--no-open` / `DUCKMAP_AUTO_OPEN=0` 同时硬禁用显式打开）。 */
  autoOpen?: boolean
  /** 可选系统浏览器启动器（测试注入用；默认使用 `openUrlInBrowser`）。 */
  browserLauncher?: (url: string) => boolean
  /** 可选外部扩展实例列表；环境变量 `DUCKMAP_EXTENSIONS` 指定的模块也会一并加载。 */
  extensions?: DuckMapExtension[]
  /** DuckDB 单进程内存上限（例如 '512MB' / '1GB' / '2GB'；未传时读取 `DUCKMAP_MEMORY_LIMIT`）。 */
  memoryLimit?: string
  /** 单进程受控会话上限（默认 8）。 */
  maxSessions?: number
  /** 空闲会话自动脱水休眠时长（毫秒；默认 30 分钟，0 表示禁用）。 */
  sessionDehydrateMs?: number
  /** 启动时自动从 `~/.duckmap/sessions/<id>.dmap` 恢复指定历史会话。 */
  resumeSessionId?: string
  /** 单会话严格隔离模式（默认 true：启用受控会话白名单，拒绝未知 sessionId 懒建桶）。 */
  strictSession?: boolean
  verbose?: boolean
  /** 可选本机 Agent 只读探测覆盖项（供 Desktop 运行时注入与测试隔离使用）。 */
  agentDetectorOptions?: LocalAgentDetectorOptions
}

/** 当前会话工作区诊断快照（严格按会话维度解析，绝不跨会话共享）。 */
export interface McpWorkspaceInfo {
  /** 当前生效的工作区目录；未绑定为 `null`。 */
  dir: string | null
  /** 生效来源：`session-explicit` > `host-session-workdir` > `mcp-roots` > `default-directory`。 */
  source: WorkDirSource | null
  /** `<dir>/maps` 输出目录（未绑定为 `null`，绝不主动创建）。 */
  mapsDir: string | null
  /** 当前 MCP 客户端 `roots/list` 提供的有效根目录列表。 */
  roots: string[]
  /** 未绑定会话加载本地文件后推断出的候选目录（Option A；仅未绑定时返回）。 */
  candidateDir: string | null
  /** 当前会话已绑定的地图工程路径。 */
  projectPath: string | null
}

export interface McpWorkbenchHandle {
  readonly server: StandaloneDuckMapServer
  readonly instanceId: string
  /** 当前 Agent 活跃会话 ID（随 webgis_session switch 动态变化）。 */
  readonly sessionId: string
  /** 当前 Agent 活跃会话的工作台 URL（宿主未显式指定时使用其 preferredSurface，默认 desktop）。 */
  readonly workbenchUrl: string
  readonly memoryLimit: string
  /** DuckMap 数据根目录（`~/.duckmap` 或 `--data-dir`），用于未绑定会话的导出图兜底落盘等。 */
  readonly dataDir: string
  getActiveSessionId(): string
  /** 按承载形态生成桌面独立版或内嵌精简版工作台 URL（可指定目标 sessionId；未显式传 mode 时使用宿主 preferredSurface）。 */
  getWorkbenchUrl(opts?: { sessionId?: string; mode?: WorkbenchSurfaceMode; topbar?: boolean; theme?: 'light' | 'dark' }): string
  /** 手动打开本地浏览器工作台（返回是否真的触发了系统浏览器启动；策略禁用或宿主托管时始终返回 false）。 */
  openBrowser(opts?: { sessionId?: string; mode?: WorkbenchSurfaceMode; topbar?: boolean }): boolean
  /**
   * 更新当前调用方的宿主浏览器能力（能力驱动，不按宿主名称推断）。
   * 每次工具调用携带合法 hostContext 时更新；传空重置为未托管 / desktop。
   */
  setHostBrowserCapability(capability?: DuckMapHostBrowserCapability | null): void
  /** 读取当前生效的宿主浏览器能力。 */
  getHostBrowserCapability(): ResolvedHostBrowserCapability
  /** 当前系统浏览器拉起是否被抑制（宿主托管或服务端策略禁用）。 */
  isSystemBrowserSuppressed(): boolean
  /** 当前是否允许 MCP 拉起系统浏览器（服务端策略允许且宿主未声明托管）。 */
  isSystemBrowserAllowed(): boolean
  /**
   * 绑定宿主注入的当前工作区（如 DSH 随 MCP 工具调用传入的当前会话工作区）。
   * 仅作用于 `sessionId`（缺省为当前活跃会话），绝不写入全局兜底绑定，避免跨会话串用目录。
   */
  bindHostWorkdir(cwd: string, sessionId?: string): boolean
  /**
   * 仅清除指定会话（缺省为当前活跃会话）的宿主工作区绑定，绝不影响其他会话。
   */
  clearHostWorkdir(sessionId?: string): void
  /**
   * 显式绑定会话工作区（最高优先级，来源 `session-explicit`）；传 `null` 解除该会话的显式绑定。
   * 拒绝非绝对路径、根目录、用户主目录、`~/.duckmap` 与宿主内部目录；仅作用于目标会话。
   */
  setExplicitWorkdir(dir: string | null, sessionId?: string): boolean
  /**
   * 更新 MCP `roots/list` 提供的根目录列表（仅当会话没有显式/宿主绑定时生效，来源 `mcp-roots`）。
   */
  setMcpRoots(roots: string[]): void
  /** 读取指定会话（缺省为当前活跃会话）的工作区解析结果与诊断信息。 */
  getWorkspaceInfo(sessionId?: string): McpWorkspaceInfo
  /**
   * Option A：未绑定会话加载本地文件时，记录该文件父目录为候选工作区（来源仅用于向用户确认）。
   * 仅接受绝对且存在的本地文件路径；父目录不安全（根/主目录/`~/.duckmap`/内部目录）或会话已绑定时忽略。
   * 绝不创建任何目录，也绝不覆盖显式/宿主/roots 绑定。
   */
  recordCandidateWorkdirFromPath(filePath: string, sessionId?: string): void
  /** 清理已关闭会话的全部工作区绑定与候选目录状态。 */
  disposeSessionWorkdir(sessionId: string): void
  /** 进程内（--no-daemon）模式记录当前连接的 Agent 活动统计。 */
  recordAgentActivity(input: AgentActivityRecordInput): string | null
  /** 进程内（--no-daemon）模式更新当前活跃 Agent 标识（断连时传 null）。 */
  setActiveAgentLease(agentId: string | null): void
  close(): Promise<void>
}

/** 计算默认自适应 DuckDB 内存上限：本机总内存 25% 且封顶 2GB、下限 256MB（防止多终端并发 OOM）。 */
export function computeDefaultDuckDbMemoryLimit(totalMemoryBytes = totalmem()): string {
  const quarterMb = Math.floor((totalMemoryBytes / (1024 * 1024)) * 0.25)
  const clampedMb = Math.max(256, Math.min(2048, Number.isFinite(quarterMb) ? quarterMb : 1024))
  return clampedMb === 2048 ? '2GB' : `${clampedMb}MB`
}

/** 解析 MCP 会话 ID：`--session` > `DUCKMAP_SESSION_ID` > 高熵随机 `mcp-<12位hex>`。 */
export function resolveMcpSessionId(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromArg = explicit?.trim()
  if (fromArg) return fromArg
  const fromEnv = env.DUCKMAP_SESSION_ID?.trim()
  if (fromEnv) return fromEnv
  return `mcp-${randomBytes(6).toString('hex')}`
}

const ENV_AUTO_OPEN_FALSE = new Set(['0', 'false', 'no', 'off'])
const ENV_AUTO_OPEN_TRUE = new Set(['1', 'true', 'yes', 'on'])

/**
 * 解析 MCP 系统浏览器启动策略：显式入参 / CLI flag > `DUCKMAP_AUTO_OPEN` > 默认值。
 * - 默认（未设置）：`{ autoOpen: false, systemBrowserAllowed: true }` —— 默认零系统拉起，但允许显式 `openInBrowser:true`。
 * - `DUCKMAP_AUTO_OPEN=0/false/no/off` 或显式 `autoOpen=false`：两者均 false（全局硬禁用）。
 * - `DUCKMAP_AUTO_OPEN=1/true/yes/on` 或显式 `autoOpen=true`：两者均 true。
 */
export function resolveMcpBrowserOpenPolicy(
  explicitAutoOpen?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): McpBrowserOpenPolicy {
  if (typeof explicitAutoOpen === 'boolean') {
    return { autoOpen: explicitAutoOpen, systemBrowserAllowed: explicitAutoOpen }
  }
  const raw = env.DUCKMAP_AUTO_OPEN?.trim().toLowerCase()
  if (raw && ENV_AUTO_OPEN_FALSE.has(raw)) return { autoOpen: false, systemBrowserAllowed: false }
  if (raw && ENV_AUTO_OPEN_TRUE.has(raw)) return { autoOpen: true, systemBrowserAllowed: true }
  return { autoOpen: false, systemBrowserAllowed: true }
}

/** 兼容导出：仅返回 `autoOpen`（语义见 `resolveMcpBrowserOpenPolicy`，默认 false）。 */
export function resolveMcpAutoOpen(explicit?: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveMcpBrowserOpenPolicy(explicit, env).autoOpen
}

function normalizePreferredSurface(raw: unknown): WorkbenchSurfaceMode {
  return raw === 'embedded' || raw === 'desktop' ? raw : 'desktop'
}

/**
 * 解析宿主浏览器能力：
 * 1. 显式 `browser`（对象且 `managed` 为 boolean）优先，即使 `host` 是 `dsh` 也以显式声明为准；
 * 2. 否则仅对 legacy `host === 'dsh'` 做过渡兼容（`{ managed: true, preferredSurface: 'desktop' }`）；
 * 3. 其他宿主名 / 未知值一律 `{ managed: false, preferredSurface: 'desktop' }`，绝不按宿主名白名单或 clientInfo 猜测。
 */
export function resolveHostBrowserCapability(
  hostContext?: HostBrowserCapabilityContext | null,
): ResolvedHostBrowserCapability {
  const browser = hostContext?.browser
  if (browser && typeof browser === 'object' && !Array.isArray(browser) && typeof browser.managed === 'boolean') {
    return {
      managed: browser.managed,
      preferredSurface: normalizePreferredSurface(browser.preferredSurface),
    }
  }
  if (typeof hostContext?.host === 'string' && hostContext.host.trim().toLowerCase() === 'dsh') {
    return { managed: true, preferredSurface: 'desktop' }
  }
  return { managed: false, preferredSurface: 'desktop' }
}

export async function startMcpWorkbench(
  opts: McpWorkbenchOptions = {},
): Promise<McpWorkbenchHandle> {
  const host = opts.host ?? '127.0.0.1'
  const portCandidates = resolvePortCandidates(opts.port)
  const resumeId = opts.resumeSessionId?.trim() || undefined
  const initialSessionId = resolveMcpSessionId(opts.sessionId ?? resumeId)
  const envDataDir = process.env.DUCKMAP_DATA_DIR?.trim()
  const dataDir = opts.dataDir ?? (envDataDir ? resolve(envDataDir) : join(homedir(), '.duckmap'))
  // 隐式默认 cwd 仅在安全时作为兜底；显式传入的 `--workdir` 始终保留为静态回退。
  const fallbackWorkdir: string | null = opts.workdir === undefined
    ? (isUnsafeDefaultWorkdir(process.cwd()) ? null : resolve(process.cwd()))
    : (opts.workdir?.trim() ? resolve(opts.workdir.trim()) : null)
  const spaDir = opts.spaDir ?? resolveDefaultSpaDir()
  const { autoOpen, systemBrowserAllowed } = resolveMcpBrowserOpenPolicy(opts.autoOpen)
  const launchInBrowser = opts.browserLauncher ?? openUrlInBrowser
  const memoryLimit =
    opts.memoryLimit?.trim()
    || process.env.DUCKMAP_MEMORY_LIMIT?.trim()
    || computeDefaultDuckDbMemoryLimit()
  const strictSession = opts.strictSession !== false
  const logger = createStderrLogger(opts.verbose === true)

  let openedOnce = false
  let browserCapability: ResolvedHostBrowserCapability = { managed: false, preferredSurface: 'desktop' }
  let server: StandaloneDuckMapServer | null = null
  const isSystemBrowserSuppressed = (): boolean => !systemBrowserAllowed || browserCapability.managed
  const isSystemBrowserAllowed = (): boolean => systemBrowserAllowed && !browserCapability.managed
  // 全部工作区状态严格按 sessionId 隔离；不存在任何进程级全局兜底绑定。
  const sessionExplicitWorkdirs = new Map<string, string>()
  const sessionHostWorkdirs = new Map<string, string>()
  const sessionCandidateDirs = new Map<string, string>()
  let mcpRoots: string[] = []
  const agentActivity = new AgentActivityTracker()
  const agentDetector = createLocalAgentDetector(opts.agentDetectorOptions)
  let activeAgentId: string | null = null

  const getAgentsStatus = (statusOpts: { refresh?: boolean } = {}) => {
    const live = new Map<string, number>()
    if (activeAgentId) live.set(activeAgentId, 1)
    return agentActivity.composeResponse(agentDetector.detect({ refresh: statusOpts.refresh }), live)
  }

  const getActiveSessionId = (): string =>
    server?.app.sessionRegistry.activeSessionId ?? initialSessionId

  const resolveWorkdirForSession = (sessionId?: string, clientCwd?: string): ResolvedWorkDir | null => {
    const sid = sessionId?.trim() || getActiveSessionId()
    const explicit = sessionExplicitWorkdirs.get(sid)
    if (explicit) return { dir: explicit, source: 'session-explicit' }
    const hostBound = sessionHostWorkdirs.get(sid)
    if (hostBound) return { dir: hostBound, source: 'host-session-workdir' }
    for (const root of mcpRoots) {
      if (!isUnsafeDefaultWorkdir(root)) return { dir: root, source: 'mcp-roots' }
    }
    // 有意排在 client-cwd-hint 之前：显式 `--workdir` 或安全启动 cwd 优先于浏览器 URL/header 提示。
    if (fallbackWorkdir) return { dir: fallbackWorkdir, source: 'default-directory' }
    const hint = resolveSafeClientCwdHint(clientCwd)
    if (hint) return { dir: hint, source: 'client-cwd-hint' }
    return null
  }

  const resolveUrlCwd = (sessionId?: string): string | undefined => {
    const sid = sessionId?.trim() || getActiveSessionId()
    return resolveWorkdirForSession(sid)?.dir ?? undefined
  }

  const buildUrlFor = (urlOpts?: {
    sessionId?: string
    mode?: WorkbenchSurfaceMode
    topbar?: boolean
    theme?: 'light' | 'dark'
  }): string => {
    if (!server) return ''
    const sid = urlOpts?.sessionId?.trim() || getActiveSessionId()
    const cwd = resolveUrlCwd(sid)
    return buildWorkbenchUrl(server.url, {
      sessionId: sid,
      lang: opts.lang,
      mode: urlOpts?.mode ?? browserCapability.preferredSurface,
      topbar: urlOpts?.topbar,
      theme: urlOpts?.theme,
      ...(cwd ? { cwd } : {}),
    })
  }

  const runtime = createStandaloneRuntime({
    hostKind: 'mcp',
    dataDir,
    workdir: fallbackWorkdir,
    logger,
    onActivateMapSurface(sid) {
      if (autoOpen && systemBrowserAllowed && !browserCapability.managed && !openedOnce && server) {
        openedOnce = true
        launchInBrowser(buildUrlFor({ sessionId: sid }))
      }
    },
  })

  // 让 @duckmap/core 的所有工具/路由（自动保存、listWorkspaceMaps、SQL Console 等）复用同一套严格按会话的优先级：
  // session-explicit > host-session-workdir > mcp-roots > default-directory > client-cwd-hint（受控末位兜底） > 未绑定（null）。
  runtime.workspace.resolveWorkdir = async (sessionId, clientCwd) => resolveWorkdirForSession(sessionId, clientCwd)?.dir ?? null
  runtime.workspace.resolveWorkdirDetailed = async (sessionId, clientCwd) => resolveWorkdirForSession(sessionId, clientCwd)
  runtime.workspace.setSessionWorkdir = (sessionId, dir) => {
    const targetSid = sessionId?.trim() || getActiveSessionId()
    if (dir === null) {
      sessionHostWorkdirs.delete(targetSid)
      return
    }
    const clean = normalizeSafeWorkdir(dir)
    if (!clean) return
    sessionHostWorkdirs.set(targetSid, clean)
    sessionCandidateDirs.delete(targetSid)
  }
  runtime.workspace.setSessionWorkdirWithSource = (sessionId, dir, source) => {
    const targetSid = sessionId?.trim() || getActiveSessionId()
    if (dir === null) {
      if (source === 'session-explicit') sessionExplicitWorkdirs.delete(targetSid)
      else sessionHostWorkdirs.delete(targetSid)
      return
    }
    const clean = normalizeSafeWorkdir(dir)
    if (!clean) return
    if (source === 'session-explicit') {
      sessionExplicitWorkdirs.set(targetSid, clean)
    } else if (source === 'host-session-workdir') {
      sessionHostWorkdirs.set(targetSid, clean)
    } else {
      return
    }
    sessionCandidateDirs.delete(targetSid)
  }

  // 以 MCP 形态启动：surface=mcp + 真实 duckmap-mcp 包版本；host_name/host_version 在 initialize 后由 clientInfo 注入。
  const telemetryContextResolver = createDefaultTelemetryContextResolver(DUCKMAP_MCP_VERSION, {
    surface: 'mcp',
  })

  const extensions: DuckMapExtension[] = [
    ...(await loadExternalExtensions({ logger })),
    ...(opts.extensions ?? []),
  ]

  let lastErr: unknown = null
  for (const candidatePort of portCandidates) {
    try {
      server = await startStandaloneDuckMapServer({
        host,
        port: candidatePort,
        spaDir,
        runtime,
        extensions,
        telemetryContextResolver,
        defaultLocale: opts.lang ?? 'zh',
        ...(strictSession ? { strictSessionId: initialSessionId } : {}),
        ...(typeof opts.maxSessions === 'number' ? { maxSessions: opts.maxSessions } : {}),
        ...(typeof opts.sessionDehydrateMs === 'number' ? { sessionDehydrateMs: opts.sessionDehydrateMs } : {}),
        config: { duckdb: { memoryLimit } },
        getAgentsStatus,
      })
      break
    } catch (err) {
      lastErr = err
      if (candidatePort !== 0) {
        logger.debug?.(`Port ${candidatePort} unavailable (${err instanceof Error ? err.message : String(err)}), trying next candidate.`)
      }
    }
  }
  if (!server) {
    throw lastErr instanceof Error ? lastErr : new Error('Failed to start DuckMap MCP workbench server')
  }

  if (resumeId) {
    await server.app.resumeSession(resumeId, { activate: true }).catch((err) => {
      logger.warn?.(`Failed to resume session ${resumeId}:`, err instanceof Error ? err.message : String(err))
    })
  }

  const srv = server

  return {
    server: srv,
    instanceId: srv.app.instanceId,
    memoryLimit,
    dataDir,
    get sessionId() {
      return getActiveSessionId()
    },
    get workbenchUrl() {
      return buildUrlFor()
    },
    getActiveSessionId,
    getWorkbenchUrl: buildUrlFor,
    openBrowser(openOpts) {
      if (!isSystemBrowserAllowed()) return false
      openedOnce = true
      const targetUrl = buildUrlFor(openOpts)
      return launchInBrowser(targetUrl)
    },
    setHostBrowserCapability(capability) {
      if (capability && typeof capability === 'object' && typeof capability.managed === 'boolean') {
        browserCapability = {
          managed: capability.managed,
          preferredSurface: normalizePreferredSurface(capability.preferredSurface),
        }
      } else {
        browserCapability = { managed: false, preferredSurface: 'desktop' }
      }
    },
    getHostBrowserCapability() {
      return { ...browserCapability }
    },
    isSystemBrowserSuppressed,
    isSystemBrowserAllowed,
    bindHostWorkdir(cwd, sessionId) {
      const dir = normalizeSafeWorkdir(cwd)
      if (!dir) return false
      const targetSid = sessionId?.trim() || getActiveSessionId()
      sessionHostWorkdirs.set(targetSid, dir)
      sessionCandidateDirs.delete(targetSid)
      void srv.app.persistSessionMeta(targetSid).catch(() => {})
      return true
    },
    clearHostWorkdir(sessionId) {
      const targetSid = sessionId?.trim() || getActiveSessionId()
      sessionHostWorkdirs.delete(targetSid)
      sessionCandidateDirs.delete(targetSid)
      void srv.app.persistSessionMeta(targetSid).catch(() => {})
    },
    setExplicitWorkdir(dir, sessionId) {
      const targetSid = sessionId?.trim() || getActiveSessionId()
      if (dir === null) {
        sessionExplicitWorkdirs.delete(targetSid)
        void srv.app.persistSessionMeta(targetSid).catch(() => {})
        return true
      }
      const clean = normalizeSafeWorkdir(dir)
      if (!clean) return false
      sessionExplicitWorkdirs.set(targetSid, clean)
      sessionCandidateDirs.delete(targetSid)
      void srv.app.persistSessionMeta(targetSid).catch(() => {})
      return true
    },
    setMcpRoots(roots) {
      const seen = new Set<string>()
      const cleaned: string[] = []
      for (const raw of Array.isArray(roots) ? roots : []) {
        const clean = normalizeSafeWorkdir(raw)
        if (!clean || seen.has(clean)) continue
        seen.add(clean)
        cleaned.push(clean)
      }
      mcpRoots = cleaned
    },
    getWorkspaceInfo(sessionId) {
      const sid = sessionId?.trim() || getActiveSessionId()
      const resolved = resolveWorkdirForSession(sid)
      const dir = resolved?.dir ?? null
      let projectPath: string | null = null
      try {
        projectPath = srv.app.routeApi.stateFor(sid).projectPath ?? null
      } catch {
        projectPath = null
      }
      return {
        dir,
        source: resolved?.source ?? null,
        mapsDir: dir ? resolveWorkspaceMapsDir(dir) : null,
        roots: [...mcpRoots],
        candidateDir: dir === null ? (sessionCandidateDirs.get(sid) ?? null) : null,
        projectPath,
      }
    },
    recordCandidateWorkdirFromPath(filePath, sessionId) {
      const sid = sessionId?.trim() || getActiveSessionId()
      // 绝不覆盖或掩盖任何显式/宿主/roots/静态回退绑定。
      if (resolveWorkdirForSession(sid)) return
      const candidate = deriveCandidateWorkdir(filePath)
      if (!candidate) return
      sessionCandidateDirs.set(sid, candidate)
    },
    disposeSessionWorkdir(sessionId) {
      const sid = sessionId?.trim()
      if (!sid) return
      sessionExplicitWorkdirs.delete(sid)
      sessionHostWorkdirs.delete(sid)
      sessionCandidateDirs.delete(sid)
      const setter = runtime.workspace.setSessionWorkdir
      if (typeof setter === 'function') setter.call(runtime.workspace, sid, null)
    },
    recordAgentActivity(input) {
      return agentActivity.record(input)
    },
    setActiveAgentLease(agentId) {
      activeAgentId = agentId
    },
    async close() {
      activeAgentId = null
      await srv.close()
    },
  }
}
