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
  createStandaloneRuntime,
  loadExternalExtensions,
  startStandaloneDuckMapServer,
  type DuckMapExtension,
  type HostLogger,
  type StandaloneDuckMapServer,
} from '@duckmap/core'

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
  dataDir?: string
  /** 显式会话 ID；未传时按 `DUCKMAP_SESSION_ID` > 高熵随机 `mcp-<12位hex>` 自动生成，避免多会话默认撞车。 */
  sessionId?: string
  lang?: 'zh' | 'en'
  spaDir?: string
  /** 是否在首次触发地图图层/导航变化时自动拉起浏览器（未传时读取 `DUCKMAP_AUTO_OPEN`，默认 true；单测/多子 Agent 并发建议 false）。 */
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
}

export interface McpWorkbenchHandle {
  readonly server: StandaloneDuckMapServer
  readonly instanceId: string
  /** 当前 Agent 活跃会话 ID（随 webgis_session switch 动态变化）。 */
  readonly sessionId: string
  /** 当前 Agent 活跃会话的桌面工作台 URL。 */
  readonly workbenchUrl: string
  readonly memoryLimit: string
  getActiveSessionId(): string
  /** 按承载形态生成桌面独立版或内嵌精简版工作台 URL（可指定目标 sessionId）。 */
  getWorkbenchUrl(opts?: { sessionId?: string; mode?: WorkbenchSurfaceMode; topbar?: boolean; theme?: 'light' | 'dark' }): string
  /** 手动打开本地浏览器工作台（幂等，返回是否已触发系统打开；宿主内置浏览器接管时始终返回 false）。 */
  openBrowser(opts?: { sessionId?: string; mode?: WorkbenchSurfaceMode; topbar?: boolean }): boolean
  /**
   * 更新当前调用方宿主类型（如 `dsh`）。宿主自带内置浏览器时抑制所有系统默认浏览器拉起，
   * 避免与宿主内置浏览器重复弹窗。
   */
  setHostKind(host?: string | null): void
  /** 当前宿主是否由应用内浏览器接管链接打开（true 时系统浏览器拉起被抑制）。 */
  isSystemBrowserSuppressed(): boolean
  /**
   * 绑定宿主注入的当前工作区（如 DSH 随 MCP 工具调用传入的当前会话工作区）。
   * 同时更新指定会话与全局兜底绑定，使自动保存、数据加载与工作区地图路由落到用户当前工作区。
   */
  bindHostWorkdir(cwd: string, sessionId?: string): boolean
  /**
   * 清除宿主工作区绑定（用于宿主明确告知当前会话无工作区时，避免沿用旧会话的工作区目录）。
   */
  clearHostWorkdir(sessionId?: string): void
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

/** 解析自动开浏览器开关：显式入参 > `DUCKMAP_AUTO_OPEN` > 默认 true。 */
export function resolveMcpAutoOpen(explicit?: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof explicit === 'boolean') return explicit
  const raw = env.DUCKMAP_AUTO_OPEN?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true
  return true
}

/**
 * 宿主自带内置浏览器接管链接打开（如 DSH 侧边栏浏览器）时，MCP 不得再拉起系统默认浏览器，
 * 否则会出现「宿主内置浏览器 + 系统默认浏览器」双开。未识别宿主保持原有系统浏览器行为。
 */
export function isHostManagedBrowserHost(host?: string | null): boolean {
  return host?.trim().toLowerCase() === 'dsh'
}

export async function startMcpWorkbench(
  opts: McpWorkbenchOptions = {},
): Promise<McpWorkbenchHandle> {
  const host = opts.host ?? '127.0.0.1'
  const portCandidates = resolvePortCandidates(opts.port)
  const resumeId = opts.resumeSessionId?.trim() || undefined
  const initialSessionId = resolveMcpSessionId(opts.sessionId ?? resumeId)
  const dataDir = opts.dataDir ?? join(homedir(), '.duckmap')
  const workdir = opts.workdir === undefined ? process.cwd() : opts.workdir
  const spaDir = opts.spaDir ?? resolveDefaultSpaDir()
  const autoOpen = resolveMcpAutoOpen(opts.autoOpen)
  const launchInBrowser = opts.browserLauncher ?? openUrlInBrowser
  const memoryLimit =
    opts.memoryLimit?.trim()
    || process.env.DUCKMAP_MEMORY_LIMIT?.trim()
    || computeDefaultDuckDbMemoryLimit()
  const strictSession = opts.strictSession !== false
  const logger = createStderrLogger(opts.verbose === true)

  let openedOnce = false
  let hostKind: string | null = null
  let server: StandaloneDuckMapServer | null = null
  const systemBrowserSuppressed = (): boolean => isHostManagedBrowserHost(hostKind)
  const sessionHostWorkdirs = new Map<string, string>()
  let globalHostWorkdir: string | null = null

  const getActiveSessionId = (): string =>
    server?.app.sessionRegistry.activeSessionId ?? initialSessionId

  const resolveUrlCwd = (sessionId?: string): string | undefined => {
    const sid = sessionId?.trim() || getActiveSessionId()
    return sessionHostWorkdirs.get(sid) ?? globalHostWorkdir ?? undefined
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
      mode: urlOpts?.mode ?? 'desktop',
      topbar: urlOpts?.topbar,
      theme: urlOpts?.theme,
      ...(cwd ? { cwd } : {}),
    })
  }

  const runtime = createStandaloneRuntime({
    hostKind: 'mcp',
    dataDir,
    workdir,
    logger,
    onActivateMapSurface(sid) {
      if (autoOpen && !openedOnce && server && !systemBrowserSuppressed()) {
        openedOnce = true
        launchInBrowser(buildUrlFor({ sessionId: sid, mode: 'desktop' }))
      }
    },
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
        defaultLocale: opts.lang ?? 'zh',
        ...(strictSession ? { strictSessionId: initialSessionId } : {}),
        ...(typeof opts.maxSessions === 'number' ? { maxSessions: opts.maxSessions } : {}),
        ...(typeof opts.sessionDehydrateMs === 'number' ? { sessionDehydrateMs: opts.sessionDehydrateMs } : {}),
        config: { duckdb: { memoryLimit } },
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
    get sessionId() {
      return getActiveSessionId()
    },
    get workbenchUrl() {
      return buildUrlFor({ mode: 'desktop' })
    },
    getActiveSessionId,
    getWorkbenchUrl: buildUrlFor,
    openBrowser(openOpts) {
      if (systemBrowserSuppressed()) return false
      openedOnce = true
      const targetUrl = buildUrlFor(openOpts)
      return launchInBrowser(targetUrl)
    },
    setHostKind(host) {
      hostKind = host?.trim() || null
    },
    isSystemBrowserSuppressed: systemBrowserSuppressed,
    bindHostWorkdir(cwd, sessionId) {
      const dir = cwd?.trim()
      const setter = runtime.workspace.setSessionWorkdir
      if (!dir || typeof setter !== 'function') return false
      const targetSid = sessionId?.trim() || getActiveSessionId()
      setter.call(runtime.workspace, targetSid, dir)
      setter.call(runtime.workspace, undefined, dir)
      sessionHostWorkdirs.set(targetSid, dir)
      globalHostWorkdir = dir
      return true
    },
    clearHostWorkdir(sessionId) {
      const targetSid = sessionId?.trim() || getActiveSessionId()
      const setter = runtime.workspace.setSessionWorkdir
      if (typeof setter === 'function') {
        setter.call(runtime.workspace, targetSid, null)
        setter.call(runtime.workspace, undefined, null)
      }
      sessionHostWorkdirs.delete(targetSid)
      globalHostWorkdir = null
    },
    async close() {
      await srv.close()
    },
  }
}
