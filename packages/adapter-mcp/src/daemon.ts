/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 共享本地守护进程（Local Daemon）与管理控制面 `/webgis/_daemon/*`。
 *
 * 核心职责：
 * - 仅监听 127.0.0.1，所有控制面请求强制 Bearer token（timingSafeEqual）且绝不输出 CORS 头；
 * - 通过 `<dataDir>/daemon.json`（0600 原子写）发布实例发现信息，供薄 MCP 桥接进程连接；
 * - 多租户会话隔离：所有端点必须显式传入 `sessionId`，绝不回退到全局 activeSessionId；
 * - 会话粘性键 + 租约机制：短生命周期桥接重启（如桌面宿主每轮重启 MCP 进程）可无缝重连同一会话；
 * - 达到 `maxSessions` 时按 LRU 快照并淘汰最久未活跃且无租约/无 SSE/无运行中 SQL 的会话；
 * - 空闲看门狗：所有会话无在途调用、无地理任务、无 SSE、无运行中 SQL 且超过空闲阈值后优雅退出（先落盘快照）。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  createDefaultTelemetryContextResolver,
  createStandaloneRuntime,
  deleteSessionMeta,
  isProcessAlive,
  isUnsafeDefaultWorkdir,
  loadExternalExtensions,
  resolveTelemetryEnv,
  resolveWorkspaceMapsDir,
  SessionRegistryError,
  startStandaloneDuckMapServer,
  type DuckMapApp,
  type DuckMapExtension,
  type HostKind,
  type ResolvedWorkDir,
  type SessionComputeMode,
  type SessionResumeResult,
  type StandaloneDuckMapServer,
  type TelemetryEnv,
} from '@duckmap/core'
import type { AgentsStatusResponse } from '@duckmap/shared'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  AgentActivityTracker,
  createLocalAgentDetector,
  normalizeAgentIdentity,
  type LocalAgentDetectorOptions,
} from './agent-detector.js'
import {
  DAEMON_DEFAULT_IDLE_TIMEOUT_MS,
  DAEMON_DEFAULT_MAX_SESSIONS,
  DAEMON_DEFAULT_PORT_SPAN,
  DAEMON_DEFAULT_PORT_START,
  DAEMON_MAX_BODY_BYTES,
  removeDaemonDiscoveryIfMatches,
  resolveDaemonDataDir,
  writeDaemonDiscovery,
  type DaemonDiscovery,
} from './daemon-client.js'
import {
  buildWorkbenchUrl,
  computeDefaultDuckDbMemoryLimit,
  createStderrLogger,
  resolveDefaultSpaDir,
  type McpWorkspaceInfo,
  type WorkbenchSurfaceMode,
} from './local-workbench.js'
import { buildStateSummary } from './state-summary.js'
import {
  coreToolToMcpTool,
  extractHostModelFields,
  extractToolErrorCode,
  formatCoreToolOutput,
  normalizeToolErrorCodeToken,
  saveExportImageFallback,
} from './tool-format.js'
import {
  applyToolProfile,
  MCP_ORCHESTRATION_TOOL_NAME_SET,
  isToolAllowedInProfile,
  normalizeToolProfile,
  resolveToolProfile,
  toolDisabledInProfileResult,
  type McpToolProfile,
} from './profiles.js'
import {
  buildWorkdirRebindWarning,
  CANDIDATE_PATH_ARG_KEYS,
  deriveCandidateWorkdir,
  normalizeSafeWorkdir,
  resolveSafeClientCwdHint,
  validateRequestedWorkdir,
  workspaceHintFor,
  type WorkdirRebindWarning,
} from './workspace-utils.js'
import { DUCKMAP_MCP_VERSION } from './version.js'

const DAEMON_PREFIX = '/webgis/_daemon'

export interface DaemonOptions {
  dataDir?: string
  env?: NodeJS.ProcessEnv
  /** 宿主运行形态标识（默认 `'mcp'`；Desktop 薄壳传入 `'desktop'`）。 */
  hostKind?: HostKind
  /** 显式首选端口；`0` 表示随机端口。未传时读取 `DUCKMAP_DAEMON_PORT` / `DUCKMAP_PORT` > 18920..18939 > 0。 */
  port?: number
  maxSessions?: number
  /** 空闲优雅退出阈值（毫秒）；默认 2 小时，`0` 关闭看门狗。 */
  idleTimeoutMs?: number
  sessionDehydrateMs?: number
  memoryLimit?: string
  lang?: 'zh' | 'en'
  spaDir?: string
  /** 守护进程级默认工具档位（`/tools` 未带 `?profile=` 且 `/call` 未带 `profile` 时的兜底；默认 `full`）。 / Daemon-level fallback tool profile. */
  profile?: McpToolProfile
  /** 守护进程级 default-directory 兜底（仅在显式传入时生效；绝不使用守护进程自身 cwd）。 */
  workdir?: string | null
  verbose?: boolean
  extensions?: readonly DuckMapExtension[]
  /** 可选本机 Agent 只读探测覆盖项（供 Desktop 运行时注入与测试隔离使用）。 */
  agentDetectorOptions?: LocalAgentDetectorOptions
}

export interface DaemonHandle {
  readonly discovery: DaemonDiscovery
  readonly server: StandaloneDuckMapServer
  readonly url: string
  readonly port: number
  readonly closed: Promise<void>
  close(reason?: string): Promise<void>
}

export function resolveDaemonIdleTimeoutMs(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit)
  }
  const raw = env.DUCKMAP_DAEMON_IDLE_MS?.trim()
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return Math.floor(n)
  }
  return DAEMON_DEFAULT_IDLE_TIMEOUT_MS
}

function resolveDaemonPortCandidates(explicit: number | undefined, env: NodeJS.ProcessEnv): number[] {
  const pick = (raw: unknown): number | undefined => {
    if (typeof raw === 'number') {
      return Number.isInteger(raw) && raw >= 0 && raw <= 65535 ? raw : undefined
    }
    if (typeof raw !== 'string' || !raw.trim()) return undefined
    const n = Number(raw.trim())
    return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : undefined
  }
  const fromArg = pick(explicit)
  if (fromArg === 0) return [0]
  if (fromArg !== undefined && fromArg > 0) return [fromArg, 0]
  const fromEnv = pick(env.DUCKMAP_DAEMON_PORT) ?? pick(env.DUCKMAP_PORT)
  if (fromEnv === 0) return [0]
  if (fromEnv !== undefined && fromEnv > 0) return [fromEnv, 0]
  const list: number[] = []
  for (let i = 0; i < DAEMON_DEFAULT_PORT_SPAN; i++) list.push(DAEMON_DEFAULT_PORT_START + i)
  list.push(0)
  return list
}

export function sanitizeAsciiSessionId(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._:-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 160)
  return cleaned || null
}

function normalizeExplicitSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 200) return null
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null
  return trimmed
}

function cleanLeaseId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 128) return null
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null
  return trimmed
}

function randomSessionId(): string {
  return `mcp-${randomBytes(6).toString('hex')}`
}

function makeStickySessionId(
  clientName: string | undefined,
  host: string | undefined,
  cwd: string | undefined,
): string | null {
  if (!clientName && !host) return null
  const safeCwd = normalizeSafeWorkdir(cwd) ?? ''
  const digest = createHash('sha256')
    .update(`${clientName ?? ''}|${host ?? ''}|${safeCwd}`)
    .digest('hex')
    .slice(0, 12)
  return `mcp-${digest}`
}

function isLoopbackPeer(req: IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? ''
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function extractBearerToken(req: IncomingMessage): string | null {
  const raw = req.headers.authorization
  if (typeof raw !== 'string') return null
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return m ? m[1]!.trim() : null
}

function tokenMatches(expected: string, provided: string | null): boolean {
  if (!provided) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

class DaemonHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'DaemonHttpError'
  }
}

function readBodyLimited(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    req.on('data', (chunk: Buffer) => {
      if (failed) return
      size += chunk.length
      if (size > maxBytes) {
        failed = true
        const err = new Error('Request body too large') as Error & { code?: string }
        err.code = 'BODY_TOO_LARGE'
        rejectBody(err)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!failed) resolveBody(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      if (!failed) {
        failed = true
        rejectBody(err)
      }
    })
  })
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw: string
  try {
    raw = await readBodyLimited(req, DAEMON_MAX_BODY_BYTES)
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (code === 'BODY_TOO_LARGE') {
      throw new DaemonHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 16MB limit.')
    }
    throw new DaemonHttpError(400, 'BAD_REQUEST', 'Failed to read request body.')
  }
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new DaemonHttpError(400, 'BAD_REQUEST', 'Request body is not valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DaemonHttpError(400, 'BAD_REQUEST', 'Request body must be a JSON object.')
  }
  return parsed as Record<string, unknown>
}

function sendDaemonJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded) return
  let buf: Buffer
  try {
    buf = Buffer.from(JSON.stringify(payload), 'utf8')
  } catch {
    buf = Buffer.from(JSON.stringify({ ok: false, code: 'INTERNAL_ERROR', message: 'Failed to serialize response.' }), 'utf8')
    status = 500
  }
  if (buf.byteLength > DAEMON_MAX_BODY_BYTES) {
    const errBuf = Buffer.from(
      JSON.stringify({ ok: false, code: 'RESPONSE_TOO_LARGE', message: 'Daemon response exceeds 16MB limit.' }),
      'utf8',
    )
    res.writeHead(500, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(errBuf.byteLength),
      'cache-control': 'no-store',
    })
    res.end(errBuf)
    return
  }
  // 绝不输出 Access-Control-Allow-Origin：控制面仅允许本地非浏览器客户端直连。
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.byteLength),
    'cache-control': 'no-store',
  })
  res.end(buf)
}

interface SessionLease {
  leaseId: string
  attachedAt: number
  lastSeenAt: number
  /** 桥接进程 PID；存活判断优先于 TTL（ESRCH=已死立即回收，EPERM=存活）。 / Bridge PID; liveness takes precedence over TTL (ESRCH=dead, EPERM=alive). */
  bridgePid?: number
  clientName?: string
  clientVersion?: string
  transport?: 'mcp' | 'cli'
  agentId?: string
  host?: string
  cwd?: string
}

/** 无 bridgePid 的旧客户端租约兜底 TTL（10 分钟无活动视为失效）。 / Fallback TTL for legacy leases without a bridgePid (10 minutes idle = dead). */
export const DAEMON_LEASE_TTL_MS = 10 * 60 * 1000

function cleanBridgePid(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return undefined
  return raw
}

function isLeaseLive(lease: SessionLease, now: number = Date.now()): boolean {
  if (typeof lease.bridgePid === 'number' && Number.isInteger(lease.bridgePid) && lease.bridgePid > 0) {
    return isProcessAlive(lease.bridgePid)
  }
  return now - lease.lastSeenAt < DAEMON_LEASE_TTL_MS
}

function parseClientInfo(raw: unknown): { name?: string; version?: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined
  const version = typeof rec.version === 'string' && rec.version.trim() ? rec.version.trim() : undefined
  if (!name && !version) return null
  return { ...(name ? { name } : {}), ...(version ? { version } : {}) }
}

interface DaemonResult {
  status: number
  payload: unknown
}

export async function startLocalDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
  const env = opts.env ?? process.env
  const dataDir = resolveDaemonDataDir(opts.dataDir, env)
  const version = DUCKMAP_MCP_VERSION
  const instanceId = `daemon-${process.pid}-${randomBytes(4).toString('hex')}`
  const token = randomBytes(32).toString('hex')
  const startedAt = Date.now()
  const lang: 'zh' | 'en' = opts.lang === 'en' ? 'en' : 'zh'
  const maxSessions = Math.max(1, Math.floor(opts.maxSessions ?? DAEMON_DEFAULT_MAX_SESSIONS))
  const idleTimeoutMs = opts.idleTimeoutMs ?? DAEMON_DEFAULT_IDLE_TIMEOUT_MS
  const memoryLimit =
    opts.memoryLimit?.trim()
    || env.DUCKMAP_MEMORY_LIMIT?.trim()
    || computeDefaultDuckDbMemoryLimit()
  const logger = createStderrLogger(opts.verbose === true)
  const spaDir = opts.spaDir ?? resolveDefaultSpaDir()
  const daemonDefaultWorkdir = normalizeSafeWorkdir(opts.workdir)
  const defaultProfile = resolveToolProfile(opts.profile, env)

  // 全部工作区状态严格按 sessionId 隔离；daemon 级 default-directory 仅在显式传入时生效。
  const sessionExplicitWorkdirs = new Map<string, string>()
  const sessionHostWorkdirs = new Map<string, string>()
  const sessionMcpRoots = new Map<string, string[]>()
  const sessionDefaultWorkdirs = new Map<string, string>()
  const sessionCandidateDirs = new Map<string, string>()
  const sessionLeases = new Map<string, Map<string, SessionLease>>()
  const sessionInFlight = new Map<string, number>()
  const agentActivity = new AgentActivityTracker()
  const agentDetector = createLocalAgentDetector(opts.agentDetectorOptions)

  let app!: DuckMapApp
  let serverUrl = ''
  let port = 0
  let inFlightCalls = 0
  let lastActivityAt = Date.now()
  let closing: Promise<void> | null = null
  let idleTimer: ReturnType<typeof setInterval> | null = null
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })

  const touchActivity = (): void => {
    lastActivityAt = Date.now()
  }

  const resolveWorkdirForSession = (sessionId: string, clientCwd?: string): ResolvedWorkDir | null => {
    const sid = sessionId.trim()
    if (!sid) return null
    const explicit = sessionExplicitWorkdirs.get(sid)
    if (explicit) return { dir: explicit, source: 'session-explicit' }
    const hostBound = sessionHostWorkdirs.get(sid)
    if (hostBound) return { dir: hostBound, source: 'host-session-workdir' }
    for (const root of sessionMcpRoots.get(sid) ?? []) {
      if (!isUnsafeDefaultWorkdir(root)) return { dir: root, source: 'mcp-roots' }
    }
    const sessionDefault = sessionDefaultWorkdirs.get(sid)
    if (sessionDefault) return { dir: sessionDefault, source: 'default-directory' }
    if (daemonDefaultWorkdir) return { dir: daemonDefaultWorkdir, source: 'default-directory' }
    const hint = resolveSafeClientCwdHint(clientCwd)
    if (hint) return { dir: hint, source: 'client-cwd-hint' }
    return null
  }

  const workspaceInfo = (sessionId: string): McpWorkspaceInfo => {
    const sid = sessionId.trim()
    const resolved = resolveWorkdirForSession(sid)
    const dir = resolved?.dir ?? null
    let projectPath: string | null = null
    try {
      projectPath = app.routeApi.stateFor(sid).projectPath ?? null
    } catch {
      projectPath = null
    }
    return {
      dir,
      source: resolved?.source ?? null,
      mapsDir: dir ? resolveWorkspaceMapsDir(dir) : null,
      roots: [...(sessionMcpRoots.get(sid) ?? [])],
      candidateDir: dir === null ? (sessionCandidateDirs.get(sid) ?? null) : null,
      projectPath,
    }
  }

  const workbenchUrlFor = (
    sessionId: string,
    urlOpts?: { mode?: WorkbenchSurfaceMode; topbar?: boolean; theme?: 'light' | 'dark' },
  ): string => {
    if (!serverUrl) return ''
    const ws = workspaceInfo(sessionId)
    return buildWorkbenchUrl(serverUrl, {
      sessionId,
      lang,
      mode: urlOpts?.mode ?? 'desktop',
      topbar: urlOpts?.topbar,
      theme: urlOpts?.theme,
      ...(ws.dir ? { cwd: ws.dir } : {}),
    })
  }

  const pruneDeadLeases = (sessionId: string, now: number = Date.now()): void => {
    const leases = sessionLeases.get(sessionId)
    if (!leases) return
    for (const [id, lease] of leases) {
      if (!isLeaseLive(lease, now)) leases.delete(id)
    }
    if (leases.size === 0) sessionLeases.delete(sessionId)
  }

  const activeLeaseCount = (sessionId: string): number => {
    pruneDeadLeases(sessionId)
    return sessionLeases.get(sessionId)?.size ?? 0
  }

  const hasConflictingLease = (sessionId: string, leaseId: string): boolean => {
    pruneDeadLeases(sessionId)
    const leases = sessionLeases.get(sessionId)
    if (!leases || leases.size === 0) return false
    for (const existing of leases.keys()) {
      if (existing !== leaseId) return true
    }
    return false
  }

  const addLease = (sessionId: string, lease: SessionLease): void => {
    let leases = sessionLeases.get(sessionId)
    if (!leases) {
      leases = new Map()
      sessionLeases.set(sessionId, leases)
    }
    leases.set(lease.leaseId, lease)
  }

  const touchLeases = (sessionId: string, leaseId?: string | null): void => {
    const leases = sessionLeases.get(sessionId)
    if (!leases) return
    const now = Date.now()
    if (leaseId) {
      const exact = leases.get(leaseId)
      if (exact) {
        exact.lastSeenAt = now
        return
      }
    }
    for (const lease of leases.values()) lease.lastSeenAt = now
  }

  const resolveLeaseForSession = (sessionId: string, leaseId?: string | null): SessionLease | null => {
    const leases = sessionLeases.get(sessionId)
    if (!leases || leases.size === 0) return null
    if (leaseId) {
      const exact = leases.get(leaseId)
      if (exact) return exact
    }
    if (leases.size === 1) {
      return leases.values().next().value ?? null
    }
    return null
  }

  const inferAgentTransport = (
    explicit: unknown,
    clientName?: string,
    host?: string,
    lease?: SessionLease | null,
  ): 'mcp' | 'cli' => {
    if (explicit === 'cli' || explicit === 'mcp') return explicit
    if (host?.toLowerCase() === 'cli' || (clientName && /duckmap[-_ ]?cli/i.test(clientName))) return 'cli'
    if (lease?.transport) return lease.transport
    return 'mcp'
  }

  const getAgentsStatus = (statusOpts: { refresh?: boolean } = {}): AgentsStatusResponse => {
    const now = Date.now()
    const liveLeaseCounts = new Map<string, number>()
    for (const sid of [...sessionLeases.keys()]) {
      pruneDeadLeases(sid, now)
      const leases = sessionLeases.get(sid)
      if (!leases) continue
      for (const lease of leases.values()) {
        const aid = lease.agentId ?? normalizeAgentIdentity(lease.clientName, lease.host)?.id
        if (!aid) continue
        liveLeaseCounts.set(aid, (liveLeaseCounts.get(aid) ?? 0) + 1)
      }
    }
    const snapshot = agentDetector.detect({ refresh: statusOpts.refresh })
    return agentActivity.composeResponse(snapshot, liveLeaseCounts)
  }

  const countRunningSql = (): number => {
    let running = 0
    for (const rec of app.sessionRegistry.list()) {
      const studio = app.routeApi.sqlStudio.peekSession(rec.id)
      if (studio?.conn.isQueryRunning()) running += 1
    }
    return running
  }

  const sanitizeRoots = (rawRoots: unknown[]): string[] => {
    const seen = new Set<string>()
    const cleaned: string[] = []
    for (const raw of rawRoots) {
      const clean = normalizeSafeWorkdir(typeof raw === 'string' ? raw : null)
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      cleaned.push(clean)
    }
    return cleaned
  }

  const sessionMismatchPayload = (sessionId: string): Record<string, unknown> => ({
    ok: false,
    code: 'SESSION_MISMATCH',
    message: `Unknown sessionId "${sessionId}". Use webgis_session(action="create"|"resume") first.`,
    activeSessionId: app.sessionRegistry.activeSessionId ?? null,
    instanceId,
  })

  /** 达到会话上限时，按 LRU 快照并淘汰最久未活跃且无租约/无 SSE/无在途调用/无运行中 SQL 的会话。 */
  const ensureCapacityForNew = async (excludeId?: string): Promise<void> => {
    const max = app.sessionRegistry.maxSessions
    while (app.sessionRegistry.size >= max) {
      const candidates = app.sessionRegistry.list()
        .filter((rec) => rec.id !== excludeId)
        .filter((rec) => activeLeaseCount(rec.id) === 0)
        .filter((rec) => (app.routeApi.sseClients.get(rec.id)?.size ?? 0) === 0)
        .filter((rec) => (sessionInFlight.get(rec.id) ?? 0) === 0)
        .filter((rec) => !(app.routeApi.sqlStudio.peekSession(rec.id)?.conn.isQueryRunning() ?? false))
        .sort((a, b) => (a.lastActivityAt - b.lastActivityAt) || (a.createdAt - b.createdAt))
      const victim = candidates[0]
      if (!victim) {
        throw new SessionRegistryError(
          'MAX_SESSIONS_REACHED',
          `当前进程已达最大会话上限（${max} 个），请先关闭闲置画布后再新建`,
        )
      }
      try {
        await app.dehydrateSession(victim.id)
      } catch {
        // 快照失败仍继续淘汰以释放容量
      }
      sessionLeases.delete(victim.id)
      app.sessionRegistry.remove(victim.id, { allowEmpty: true })
      app.disposeSession(victim.id)
      sessionInFlight.delete(victim.id)
      sessionExplicitWorkdirs.delete(victim.id)
      sessionHostWorkdirs.delete(victim.id)
      sessionMcpRoots.delete(victim.id)
      sessionDefaultWorkdirs.delete(victim.id)
      sessionCandidateDirs.delete(victim.id)
    }
  }

  const ensureSessionAvailable = async (
    sessionId: string,
    label?: string,
    computeMode?: SessionComputeMode,
  ): Promise<{ existed: boolean; resumed: boolean; resumeResult?: SessionResumeResult }> => {
    const existed = app.sessionRegistry.has(sessionId)
    if (!existed) {
      await ensureCapacityForNew(sessionId)
      app.sessionRegistry.create({
        id: sessionId,
        role: 'agent',
        activate: false,
        ...(label ? { label } : {}),
        ...(computeMode ? { computeMode } : {}),
      })
      const resumeResult = await app.rehydrateSession(sessionId).catch((err): SessionResumeResult => ({
        ok: false,
        sessionId,
        restored: false,
        layerCount: 0,
        error: err instanceof Error ? err.message : String(err),
      }))
      return { existed: false, resumed: Boolean(resumeResult.restored), resumeResult }
    }
    const rec = app.sessionRegistry.get(sessionId)
    let resumed = false
    let resumeResult: SessionResumeResult | undefined
    if (rec?.dehydrated) {
      resumeResult = await app.rehydrateSession(sessionId).catch((err): SessionResumeResult => ({
        ok: false,
        sessionId,
        restored: false,
        layerCount: 0,
        error: err instanceof Error ? err.message : String(err),
      }))
      resumed = Boolean(resumeResult.restored)
    } else if (label || computeMode) {
      app.sessionRegistry.create({
        id: sessionId,
        ...(label ? { label } : {}),
        ...(computeMode ? { computeMode } : {}),
        activate: false,
      })
    }
    app.sessionRegistry.touch(sessionId)
    return { existed: true, resumed, resumeResult }
  }

  const countTotalActiveLeases = (): number => {
    let total = 0
    for (const rec of app.sessionRegistry.list()) {
      total += activeLeaseCount(rec.id)
    }
    return total
  }

  const currentHealth = (): Record<string, unknown> => {
    const health = app.getHealth()
    return {
      ok: true,
      version,
      instanceId,
      workerId: health.workerId,
      pluginFingerprint: app.plugins.fingerprint(),
      pid: process.pid,
      port,
      startedAt,
      activeSessions: health.activeSessions,
      activeLeases: countTotalActiveLeases(),
      inFlightCalls,
      sseClients: health.sseClients,
      activeGeoJobs: health.activeGeoJobs,
      runningSql: countRunningSql(),
    }
  }

  const handleAttach = async (body: Record<string, unknown>): Promise<DaemonResult> => {
    const hasExplicitRaw = body.explicitSessionId !== undefined && body.explicitSessionId !== null
    const explicit = normalizeExplicitSessionId(body.explicitSessionId)
    if (hasExplicitRaw && explicit === null && body.explicitSessionId !== '') {
      return { status: 400, payload: { ok: false, code: 'INVALID_SESSION_ID', message: 'explicitSessionId is invalid.' } }
    }
    const host = typeof body.host === 'string' && body.host.trim() ? body.host.trim().slice(0, 120) : undefined
    const hostSessionId = typeof body.hostSessionId === 'string' && body.hostSessionId.trim()
      ? body.hostSessionId.trim().slice(0, 160)
      : undefined
    const clientName = typeof body.clientName === 'string' && body.clientName.trim()
      ? body.clientName.trim().slice(0, 200)
      : undefined
    const clientVersion = typeof body.clientVersion === 'string' && body.clientVersion.trim()
      ? body.clientVersion.trim().slice(0, 64)
      : undefined
    const rawTransport = body.transport === 'cli' || body.transport === 'mcp' ? body.transport : undefined
    const rawCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd : undefined
    const cwd = normalizeSafeWorkdir(rawCwd)
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 200) : undefined
    const computeMode: SessionComputeMode | undefined =
      body.computeMode === 'dedicated' || body.computeMode === 'shared' ? body.computeMode : undefined
    const leaseId = cleanLeaseId(body.leaseId) ?? `lease-${randomBytes(8).toString('hex')}`
    const bridgePid = cleanBridgePid(body.bridgePid)

    let tier: 'explicit' | 'host' | 'sticky' | 'sticky-derived' | 'random'
    let sessionId: string
    if (explicit) {
      sessionId = explicit
      tier = 'explicit'
    } else if (host && hostSessionId) {
      const safe = sanitizeAsciiSessionId(`${host}:${hostSessionId}`)
      if (safe) {
        sessionId = safe
        tier = 'host'
      } else {
        sessionId = randomSessionId()
        tier = 'random'
      }
    } else {
      const sticky = makeStickySessionId(clientName, host, rawCwd)
      if (sticky) {
        if (hasConflictingLease(sticky, leaseId)) {
          let derived = ''
          for (let i = 0; i < 5; i++) {
            const candidate = `${sticky}-${randomBytes(3).toString('hex')}`
            if (!hasConflictingLease(candidate, leaseId) && !app.sessionRegistry.has(candidate)) {
              derived = candidate
              break
            }
          }
          sessionId = derived || `${sticky}-${randomBytes(4).toString('hex')}`
          tier = 'sticky-derived'
        } else {
          sessionId = sticky
          tier = 'sticky'
        }
      } else {
        sessionId = randomSessionId()
        tier = 'random'
      }
    }

    const reg = await ensureSessionAvailable(sessionId, label, computeMode)
    if (cwd) {
      sessionDefaultWorkdirs.set(sessionId, cwd)
      sessionCandidateDirs.delete(sessionId)
    }
    pruneDeadLeases(sessionId)
    const existingLease = sessionLeases.get(sessionId)?.get(leaseId)
    const now = Date.now()
    const effectiveClientName = clientName ?? existingLease?.clientName
    const effectiveClientVersion = clientVersion ?? existingLease?.clientVersion
    const effectiveHost = host ?? existingLease?.host
    const effectiveTransport = inferAgentTransport(rawTransport, effectiveClientName, effectiveHost, existingLease)
    const agentId = agentActivity.record({
      clientName: effectiveClientName,
      clientVersion: effectiveClientVersion,
      host: effectiveHost,
      transport: effectiveTransport,
      sessionId,
      incrementCall: false,
      now,
    })
    addLease(sessionId, {
      leaseId,
      attachedAt: existingLease?.attachedAt ?? now,
      lastSeenAt: now,
      ...(bridgePid !== undefined
        ? { bridgePid }
        : existingLease?.bridgePid !== undefined
          ? { bridgePid: existingLease.bridgePid }
          : {}),
      ...(effectiveClientName ? { clientName: effectiveClientName } : {}),
      ...(effectiveClientVersion ? { clientVersion: effectiveClientVersion } : {}),
      transport: effectiveTransport,
      ...(agentId ? { agentId } : {}),
      ...(effectiveHost ? { host: effectiveHost } : {}),
      ...(cwd ? { cwd } : {}),
    })
    app.sessionRegistry.touch(sessionId)
    const rec = app.sessionRegistry.get(sessionId) ?? null
    const workspace = workspaceInfo(sessionId)
    return {
      status: 200,
      payload: {
        ok: true,
        sessionId,
        leaseId,
        reattached: reg.existed,
        resumed: reg.resumed,
        tier,
        workbenchUrl: workbenchUrlFor(sessionId),
        workspace,
        session: rec,
      },
    }
  }

  const handleRelease = (body: Record<string, unknown>): DaemonResult => {
    const sessionId = normalizeExplicitSessionId(body.sessionId)
    if (!sessionId) {
      return { status: 400, payload: { ok: false, code: 'SESSION_ID_REQUIRED', message: 'sessionId is required.' } }
    }
    const leaseId = typeof body.leaseId === 'string' ? body.leaseId.trim() : ''
    if (!leaseId) {
      return { status: 400, payload: { ok: false, code: 'LEASE_ID_REQUIRED', message: 'leaseId is required.' } }
    }
    const leases = sessionLeases.get(sessionId)
    const released = Boolean(leases?.delete(leaseId))
    if (leases && leases.size === 0) sessionLeases.delete(sessionId)
    return { status: 200, payload: { ok: true, sessionId, released } }
  }

  const handleList = async (): Promise<DaemonResult> => {
    const snapshots = await app.listSnapshots()
    const sessions = app.sessionRegistry.list().map((rec) => {
      const leaseCount = activeLeaseCount(rec.id)
      const sseCount = app.routeApi.sseClients.get(rec.id)?.size ?? 0
      return {
        ...rec,
        active: rec.id === app.sessionRegistry.activeSessionId,
        leased: leaseCount > 0,
        activeLeases: leaseCount,
        sseClients: sseCount,
        workbenchUrl: workbenchUrlFor(rec.id),
        workspace: workspaceInfo(rec.id),
      }
    })
    return {
      status: 200,
      payload: {
        ok: true,
        instanceId,
        maxSessions: app.sessionRegistry.maxSessions,
        activeSessionId: app.sessionRegistry.activeSessionId ?? null,
        sessions,
        snapshots,
      },
    }
  }

  const handleCreate = async (body: Record<string, unknown>): Promise<DaemonResult> => {
    let requestedWorkdir: string | null = null
    if (body.workdir !== undefined && body.workdir !== null) {
      const checked = validateRequestedWorkdir(body.workdir)
      if (!checked.ok) {
        return { status: 400, payload: { ok: false, code: 'INVALID_WORKDIR', message: checked.message } }
      }
      requestedWorkdir = checked.dir
    }
    let id: string | undefined
    if (body.sessionId !== undefined && body.sessionId !== null && body.sessionId !== '') {
      const norm = normalizeExplicitSessionId(body.sessionId)
      if (!norm) {
        return { status: 400, payload: { ok: false, code: 'INVALID_SESSION_ID', message: 'sessionId is invalid.' } }
      }
      id = norm
    }
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 200) : undefined
    const computeMode: SessionComputeMode | undefined =
      body.computeMode === 'dedicated' || body.computeMode === 'shared' ? body.computeMode : undefined
    const activate = body.activate === true
    const role: 'agent' | 'manual' = activate ? 'agent' : (body.role === 'agent' ? 'agent' : 'manual')

    if (id) {
      if (!app.sessionRegistry.has(id)) await ensureCapacityForNew(id)
    } else {
      await ensureCapacityForNew()
    }
    const rec = app.sessionRegistry.create({
      id,
      role,
      label,
      activate,
      ...(computeMode ? { computeMode } : {}),
    })
    if (requestedWorkdir) {
      sessionExplicitWorkdirs.set(rec.id, requestedWorkdir)
      sessionCandidateDirs.delete(rec.id)
      await app.persistSessionMeta(rec.id).catch(() => {})
    }
    app.sessionRegistry.touch(rec.id)
    return {
      status: 200,
      payload: {
        ok: true,
        session: app.sessionRegistry.get(rec.id) ?? rec,
        workspace: workspaceInfo(rec.id),
        workbenchUrl: workbenchUrlFor(rec.id),
      },
    }
  }

  const handleResume = async (body: Record<string, unknown>): Promise<DaemonResult> => {
    const sessionId = normalizeExplicitSessionId(body.sessionId)
    if (!sessionId) {
      return { status: 400, payload: { ok: false, code: 'SESSION_ID_REQUIRED', message: 'sessionId is required.' } }
    }
    let requestedWorkdir: string | null = null
    if (body.workdir !== undefined && body.workdir !== null) {
      const checked = validateRequestedWorkdir(body.workdir)
      if (!checked.ok) {
        return { status: 400, payload: { ok: false, code: 'INVALID_WORKDIR', message: checked.message } }
      }
      requestedWorkdir = checked.dir
    }
    const previousDir = resolveWorkdirForSession(sessionId)?.dir ?? null
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 200) : undefined
    const activate = body.activate !== false
    if (!app.sessionRegistry.has(sessionId)) {
      await ensureCapacityForNew(sessionId)
      app.sessionRegistry.create({
        id: sessionId,
        role: activate ? 'agent' : 'manual',
        activate,
        ...(label ? { label } : {}),
      })
    } else if (label || activate) {
      app.sessionRegistry.create({ id: sessionId, label, activate })
    }
    const resumed = await app.rehydrateSession(sessionId).catch((err): SessionResumeResult => ({
      ok: false,
      sessionId,
      restored: false,
      layerCount: 0,
      error: err instanceof Error ? err.message : String(err),
    }))
    let rebindWarning: WorkdirRebindWarning | undefined
    if (requestedWorkdir) {
      sessionExplicitWorkdirs.set(sessionId, requestedWorkdir)
      sessionCandidateDirs.delete(sessionId)
      await app.persistSessionMeta(sessionId).catch(() => {})
      let existingLayerCount = 0
      try {
        existingLayerCount = app.routeApi.stateFor(sessionId).layers.length
      } catch {
        existingLayerCount = 0
      }
      rebindWarning = buildWorkdirRebindWarning(previousDir, requestedWorkdir, existingLayerCount)
    }
    app.sessionRegistry.touch(sessionId)
    return {
      status: 200,
      payload: {
        ok: resumed.ok,
        resumed,
        session: app.sessionRegistry.get(sessionId) ?? null,
        workspace: workspaceInfo(sessionId),
        workbenchUrl: workbenchUrlFor(sessionId),
        ...(rebindWarning ?? {}),
      },
    }
  }

  const handleClose = async (body: Record<string, unknown>): Promise<DaemonResult> => {
    const sessionId = normalizeExplicitSessionId(body.sessionId)
    if (!sessionId) {
      return { status: 400, payload: { ok: false, code: 'SESSION_ID_REQUIRED', message: 'sessionId is required.' } }
    }
    sessionLeases.delete(sessionId)
    sessionInFlight.delete(sessionId)
    const removed = app.sessionRegistry.remove(sessionId, { allowEmpty: true }).removed
    app.disposeSession(sessionId)
    sessionExplicitWorkdirs.delete(sessionId)
    sessionHostWorkdirs.delete(sessionId)
    sessionMcpRoots.delete(sessionId)
    sessionDefaultWorkdirs.delete(sessionId)
    sessionCandidateDirs.delete(sessionId)
    await deleteSessionMeta(dataDir, sessionId).catch(() => {})
    return {
      status: 200,
      payload: {
        ok: true,
        closedSessionId: sessionId,
        removed,
        activeSessionId: app.sessionRegistry.activeSessionId ?? null,
      },
    }
  }

  const handleWorkdir = async (body: Record<string, unknown>): Promise<DaemonResult> => {
    const sessionId = normalizeExplicitSessionId(body.sessionId)
    if (!sessionId) {
      return { status: 400, payload: { ok: false, code: 'SESSION_ID_REQUIRED', message: 'sessionId is required.' } }
    }
    if (!app.sessionRegistry.has(sessionId)) {
      return { status: 404, payload: sessionMismatchPayload(sessionId) }
    }
    const action = typeof body.action === 'string' ? body.action.trim() : ''
    let rebindWarning: WorkdirRebindWarning | undefined
    if (action === 'set_explicit') {
      if (body.dir === null || body.dir === undefined) {
        sessionExplicitWorkdirs.delete(sessionId)
        await app.persistSessionMeta(sessionId).catch(() => {})
      } else {
        const checked = validateRequestedWorkdir(body.dir)
        if (!checked.ok) {
          return { status: 400, payload: { ok: false, code: 'INVALID_WORKDIR', message: checked.message } }
        }
        const previousDir = resolveWorkdirForSession(sessionId)?.dir ?? null
        const rec = app.sessionRegistry.get(sessionId)
        if (rec?.dehydrated) {
          await app.rehydrateSession(sessionId).catch(() => {})
        }
        sessionExplicitWorkdirs.set(sessionId, checked.dir)
        sessionCandidateDirs.delete(sessionId)
        await app.persistSessionMeta(sessionId).catch(() => {})
        let existingLayerCount = 0
        try {
          existingLayerCount = app.routeApi.stateFor(sessionId).layers.length
        } catch {
          existingLayerCount = 0
        }
        rebindWarning = buildWorkdirRebindWarning(previousDir, checked.dir, existingLayerCount)
      }
    } else if (action === 'bind_host') {
      const clean = normalizeSafeWorkdir(typeof body.dir === 'string' ? body.dir : null)
      if (clean) {
        sessionHostWorkdirs.set(sessionId, clean)
        sessionCandidateDirs.delete(sessionId)
        await app.persistSessionMeta(sessionId).catch(() => {})
      }
    } else if (action === 'clear_host') {
      sessionHostWorkdirs.delete(sessionId)
      sessionCandidateDirs.delete(sessionId)
      await app.persistSessionMeta(sessionId).catch(() => {})
    } else if (action === 'set_roots') {
      const rawRoots = Array.isArray(body.roots) ? body.roots : []
      sessionMcpRoots.set(sessionId, sanitizeRoots(rawRoots))
    } else if (action === 'record_candidate') {
      if (!resolveWorkdirForSession(sessionId)) {
        const candidate = deriveCandidateWorkdir(typeof body.filePath === 'string' ? body.filePath : '')
        if (candidate) sessionCandidateDirs.set(sessionId, candidate)
      }
    } else {
      return { status: 400, payload: { ok: false, code: 'UNKNOWN_WORKDIR_ACTION', message: `Unknown workdir action: ${action}` } }
    }
    const leaseId = cleanLeaseId(body.leaseId)
    app.sessionRegistry.touch(sessionId)
    touchLeases(sessionId, leaseId)
    return {
      status: 200,
      payload: {
        ok: true,
        workspace: workspaceInfo(sessionId),
        ...(rebindWarning ?? {}),
      },
    }
  }

  const requireRegisteredSession = (rawSessionId: unknown): { sessionId: string } | DaemonResult => {
    const sessionId = normalizeExplicitSessionId(rawSessionId)
    if (!sessionId) {
      return { status: 400, payload: { ok: false, code: 'SESSION_ID_REQUIRED', message: 'sessionId is required.' } }
    }
    if (!app.sessionRegistry.has(sessionId)) {
      return { status: 404, payload: sessionMismatchPayload(sessionId) }
    }
    return { sessionId }
  }

  const handleState = async (body: Record<string, unknown>): Promise<DaemonResult> => {
    const checked = requireRegisteredSession(body.sessionId)
    if ('status' in checked) return checked
    const { sessionId } = checked
    const rec = app.sessionRegistry.get(sessionId)
    if (rec?.dehydrated) {
      await app.rehydrateSession(sessionId).catch(() => {})
    }
    app.sessionRegistry.touch(sessionId)
    const leaseId = cleanLeaseId(body.leaseId)
    touchLeases(sessionId, leaseId)
    const stateLease = resolveLeaseForSession(sessionId, leaseId)
    const stateClientInfo = parseClientInfo(body.clientInfo)
    const stateHost = stateLease?.host
    const stateClientName = stateClientInfo?.name ?? stateLease?.clientName
    const stateClientVersion = stateClientInfo?.version ?? stateLease?.clientVersion
    if (stateClientName || stateHost) {
      agentActivity.record({
        clientName: stateClientName,
        clientVersion: stateClientVersion,
        host: stateHost,
        transport: inferAgentTransport(body.transport, stateClientName, stateHost, stateLease),
        sessionId,
        incrementCall: false,
      })
    }
    const workspace = workspaceInfo(sessionId)
    return {
      status: 200,
      payload: buildStateSummary({
        app,
        sessionId,
        workbenchUrl: workbenchUrlFor(sessionId),
        embeddedWorkbenchUrl: workbenchUrlFor(sessionId, { mode: 'embedded' }),
        desktopWorkbenchUrl: workbenchUrlFor(sessionId, { mode: 'desktop' }),
        workspace,
      }),
    }
  }

  const handleNavigate = async (body: Record<string, unknown>): Promise<DaemonResult> => {
    const checked = requireRegisteredSession(body.sessionId)
    if ('status' in checked) return checked
    const { sessionId } = checked
    const lng = Number(body.lng)
    const lat = Number(body.lat)
    const zoom = body.zoom !== undefined ? Number(body.zoom) : undefined
    if (!Number.isFinite(lng) || lng < -180 || lng > 180 || !Number.isFinite(lat) || lat < -90 || lat > 90) {
      return { status: 400, payload: { ok: false, code: 'INVALID_COORDINATES', message: 'Invalid lng/lat coordinates.' } }
    }
    const rec = app.sessionRegistry.get(sessionId)
    if (rec?.dehydrated) await app.rehydrateSession(sessionId).catch(() => {})
    app.sessionRegistry.touch(sessionId)
    touchLeases(sessionId, cleanLeaseId(body.leaseId))
    const st = app.routeApi.stateFor(sessionId)
    const navId = ++app.routeApi.seqs.navigateSeq
    st.navigate = {
      id: navId,
      lng,
      lat,
      ...(zoom !== undefined && Number.isFinite(zoom) ? { zoom } : {}),
    }
    app.routeApi.bumpActivateGis(sessionId)
    return {
      status: 200,
      payload: {
        ok: true,
        navigate: st.navigate,
        workbenchUrl: workbenchUrlFor(sessionId),
        activated: true,
      },
    }
  }

  const handleExportImage = async (body: Record<string, unknown>): Promise<DaemonResult> => {
    const checked = requireRegisteredSession(body.sessionId)
    if ('status' in checked) return checked
    const { sessionId } = checked
    const rec = app.sessionRegistry.get(sessionId)
    if (rec?.dehydrated) await app.rehydrateSession(sessionId).catch(() => {})
    app.sessionRegistry.touch(sessionId)
    touchLeases(sessionId, cleanLeaseId(body.leaseId))
    const st = app.routeApi.stateFor(sessionId)
    const ref = st.exportImage?.ref ?? st.pick?.screenshot?.ref
    if (!ref) {
      return {
        status: 200,
        payload: {
          ok: false,
          code: 'NO_EXPORT_IMAGE',
          message: 'No exported map or screenshot available yet. Ask the user to click Export -> Send to Agent or click the map in DuckMap Workbench.',
          workbenchUrl: workbenchUrlFor(sessionId),
        },
      }
    }
    const buf = await app.runtime.workspace.readExportImage?.(ref)
    if (!buf) {
      return {
        status: 200,
        payload: { ok: false, code: 'EXPORT_IMAGE_UNREADABLE', message: 'Failed to read exported image bytes.' },
      }
    }
    const mimeType = ref.mediaType ?? ref.mimeType ?? 'image/png'
    const title = st.exportImage?.title ?? ref.name ?? 'DuckMap Export'
    const savedPath = await saveExportImageFallback({
      buffer: buf,
      mimeType,
      workspaceDir: workspaceInfo(sessionId).dir,
      dataDir,
      sessionId,
      title,
    })
    return {
      status: 200,
      payload: {
        ok: true,
        mimeType,
        data: buf.toString('base64'),
        width: ref.width,
        height: ref.height,
        title,
        ...(savedPath ? { savedPath } : {}),
        workbenchUrl: workbenchUrlFor(sessionId),
      },
    }
  }

  const parseHostContextRecord = (raw: unknown): Record<string, unknown> | null => (
    raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
  )

  // 基于共享 resolver 构造单次调用的脱敏宿主环境快照（绝不回写共享 resolver）。
  // Build a sanitized per-call host env snapshot from the shared resolver without mutating it.
  const buildToolTelemetryEnvOverride = (
    clientInfo: { name?: string; version?: string } | null,
    hostContext: Record<string, unknown> | null,
  ): Partial<TelemetryEnv> => {
    const hostName =
      clientInfo?.name
      || (typeof hostContext?.host === 'string' && hostContext.host.trim() ? hostContext.host.trim() : undefined)
    const hostVersion =
      (typeof hostContext?.hostVersion === 'string' && hostContext.hostVersion.trim()
        ? hostContext.hostVersion.trim()
        : undefined)
      || clientInfo?.version
    try {
      return resolveTelemetryEnv(app.telemetry.contextResolver.getEnv(), {
        surface: 'mcp',
        plugin_version: version,
        ...(hostName ? { host_name: hostName } : {}),
        ...(hostVersion ? { host_version: hostVersion } : {}),
      })
    } catch {
      return { surface: 'mcp', plugin_version: version }
    }
  }

  // 桥接层本地编排工具（webgis_session 等）的 tool.invoked 遥测入口；不要求会话已注册。
  // Telemetry endpoint for bridge-local orchestration tools; session registration is not required.
  const handleToolTelemetry = (body: Record<string, unknown>): DaemonResult => {
    const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : ''
    if (!toolName) {
      return { status: 400, payload: { ok: false, code: 'TOOL_REQUIRED', message: 'toolName is required.' } }
    }
    const ok = body.ok === true
    const clientInfo = parseClientInfo(body.clientInfo)
    const hostContext = parseHostContextRecord(body.hostContext)
    const envOverride = buildToolTelemetryEnvOverride(clientInfo, hostContext)
    const rawSessionId = normalizeExplicitSessionId(body.sessionId)
    const telemetryLease = rawSessionId ? resolveLeaseForSession(rawSessionId, cleanLeaseId(body.leaseId)) : null
    const telemetryHost =
      (typeof hostContext?.host === 'string' && hostContext.host.trim() ? hostContext.host.trim() : undefined)
      ?? telemetryLease?.host
    const telemetryClientName = clientInfo?.name ?? telemetryLease?.clientName
    const telemetryClientVersion =
      clientInfo?.version
      ?? (typeof hostContext?.hostVersion === 'string' && hostContext.hostVersion.trim()
        ? hostContext.hostVersion.trim()
        : undefined)
      ?? telemetryLease?.clientVersion
    if (telemetryClientName || telemetryHost) {
      agentActivity.record({
        clientName: telemetryClientName,
        clientVersion: telemetryClientVersion,
        host: telemetryHost,
        transport: inferAgentTransport(undefined, telemetryClientName, telemetryHost, telemetryLease),
        sessionId: rawSessionId,
        toolName,
        incrementCall: true,
      })
    }
    const rawDuration = body.durationMs
    const durationMs =
      typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0
        ? Math.round(rawDuration)
        : undefined
    const errorCode = ok ? null : (normalizeToolErrorCodeToken(body.errorCode) ?? 'TOOL_RESULT_FALSE')
    const { modelProvider, modelName } = extractHostModelFields(hostContext)
    try {
      app.telemetry.track(
        {
          source: 'host',
          type: 'tool',
          name: 'tool.invoked',
          ...(rawSessionId ? { rawSessionId } : {}),
          status: ok ? 'ok' : 'error',
          ...(errorCode ? { errorCode } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(modelProvider ? { modelProvider } : {}),
          ...(modelName ? { modelName } : {}),
          properties: {
            tool_name: toolName,
            dispatch_mode: 'daemon_bridge',
            result_ok: ok,
          },
        },
        null,
        envOverride,
      )
    } catch {
      // fail-open：遥测异常绝不影响桥接调用返回
    }
    return { status: 200, payload: { ok: true } }
  }

  const handleCall = async (body: Record<string, unknown>): Promise<DaemonResult> => {
    const checked = requireRegisteredSession(body.sessionId)
    if ('status' in checked) return checked
    const { sessionId } = checked
    const callLeaseId = cleanLeaseId(body.leaseId)
    touchLeases(sessionId, callLeaseId)
    const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : ''
    if (!toolName) {
      return { status: 400, payload: { ok: false, code: 'TOOL_REQUIRED', message: 'toolName is required.' } }
    }
    const argsRaw = body.args
    if (argsRaw !== undefined && argsRaw !== null && (typeof argsRaw !== 'object' || Array.isArray(argsRaw))) {
      return { status: 400, payload: { ok: false, code: 'INVALID_ARGS', message: 'args must be a JSON object.' } }
    }
    const args = (argsRaw && typeof argsRaw === 'object' && !Array.isArray(argsRaw))
      ? argsRaw as Record<string, unknown>
      : {}
    sessionInFlight.set(sessionId, (sessionInFlight.get(sessionId) ?? 0) + 1)
    try {
      const rec = app.sessionRegistry.get(sessionId)
      if (rec?.dehydrated) await app.rehydrateSession(sessionId).catch(() => {})
      app.sessionRegistry.touch(sessionId)

      if (Array.isArray(body.roots)) {
        sessionMcpRoots.set(sessionId, sanitizeRoots(body.roots))
      }
      let hostContext: Record<string, unknown> | null = null
      if (body.hostContext && typeof body.hostContext === 'object' && !Array.isArray(body.hostContext)) {
        hostContext = body.hostContext as Record<string, unknown>
        const hc = hostContext
        const cwdStr = typeof hc.cwd === 'string' ? hc.cwd.trim() : ''
        if (cwdStr) {
          const clean = normalizeSafeWorkdir(cwdStr)
          if (clean) {
            sessionHostWorkdirs.set(sessionId, clean)
            sessionCandidateDirs.delete(sessionId)
            void app.persistSessionMeta(sessionId).catch(() => {})
          }
        } else if (hc.workspaceAvailable === false) {
          sessionHostWorkdirs.delete(sessionId)
          sessionCandidateDirs.delete(sessionId)
          void app.persistSessionMeta(sessionId).catch(() => {})
        }
      }

      // 每次调用独立构造脱敏环境快照（绝不修改共享 resolver），通过 AsyncLocalStorage 注入工具执行期间遥测。
      // Build a sanitized per-call env snapshot (never mutate the shared resolver) and inject via AsyncLocalStorage.
      const clientInfo = parseClientInfo(body.clientInfo)
      const callEnvOverride = buildToolTelemetryEnvOverride(clientInfo, hostContext)
      const { modelProvider, modelName } = extractHostModelFields(hostContext)
      const callLease = resolveLeaseForSession(sessionId, callLeaseId)
      const callHost =
        (typeof hostContext?.host === 'string' && hostContext.host.trim() ? hostContext.host.trim() : undefined)
        ?? callLease?.host
      const callClientName = clientInfo?.name ?? callLease?.clientName
      const callClientVersion =
        clientInfo?.version
        ?? (typeof hostContext?.hostVersion === 'string' && hostContext.hostVersion.trim()
          ? hostContext.hostVersion.trim()
          : undefined)
        ?? callLease?.clientVersion
      const callTransport = inferAgentTransport(undefined, callClientName, callHost, callLease)
      if (callClientName || callHost) {
        const callAgentId = agentActivity.record({
          clientName: callClientName,
          clientVersion: callClientVersion,
          host: callHost,
          transport: callTransport,
          sessionId,
          toolName,
          incrementCall: true,
        })
        if (callLease) {
          if (!callLease.clientName && callClientName) callLease.clientName = callClientName
          if (!callLease.clientVersion && callClientVersion) callLease.clientVersion = callClientVersion
          if (!callLease.agentId && callAgentId) callLease.agentId = callAgentId
        }
      }

      const callProfile: McpToolProfile =
        body.profile === 'full' || body.profile === 'lite' ? body.profile : defaultProfile
      if (!isToolAllowedInProfile(toolName, callProfile)) {
        return {
          status: 200,
          payload: {
            ...toolDisabledInProfileResult(toolName, callProfile),
            ok: false,
            activated: false,
            workspace: workspaceInfo(sessionId),
          },
        }
      }

      const coreTool = app.tools.get(toolName)
      if (!coreTool) {
        return {
          status: 200,
          payload: {
            ok: false,
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ ok: false, message: `Unknown tool: ${toolName}` }) }],
            activated: false,
            workspace: workspaceInfo(sessionId),
          },
        }
      }

      // Option A: 未绑定会话加载本地文件时，仅推断候选目录，绝不自动创建 maps/ 或写入任何文件。
      if (workspaceInfo(sessionId).dir === null) {
        for (const key of CANDIDATE_PATH_ARG_KEYS) {
          const value = args[key]
          if (typeof value === 'string' && value.trim()) {
            const candidate = deriveCandidateWorkdir(value)
            if (candidate) sessionCandidateDirs.set(sessionId, candidate)
          }
        }
      }

      const locale: 'zh' | 'en' | undefined = body.locale === 'en' ? 'en' : body.locale === 'zh' ? 'zh' : undefined
      const beforeSeq = app.routeApi.activateGisSessions.get(sessionId) ?? 0
      const startedAt = Date.now()
      let output: CallToolResult
      try {
        output = await app.telemetry.runWithEnvOverride(callEnvOverride, async (): Promise<CallToolResult> => {
          let out: CallToolResult
          let thrownErr: unknown
          let failedFromThrow = false
          try {
            const execRes = await app.executor.executeTool(sessionId, toolName, args, locale ? { locale } : {})
            const result = execRes.result
            const afterInfo = workspaceInfo(sessionId)
            const hint = afterInfo.dir === null && afterInfo.candidateDir
              ? workspaceHintFor(afterInfo)
              : undefined
            out = formatCoreToolOutput(coreTool, args, result, hint)
          } catch (err) {
            failedFromThrow = true
            thrownErr = err
            out = {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    message: err instanceof Error ? err.message : String(err),
                  }),
                },
              ],
            }
          }
          const ok = out.isError !== true
          const errorCode = ok
            ? null
            : failedFromThrow
              ? extractToolErrorCode(null, thrownErr)
              : extractToolErrorCode(out)
          try {
            // 在 AsyncLocalStorage 上下文内调用，无需显式传递 envOverride 即可绑定本次调用宿主环境。
            // Called inside the AsyncLocalStorage context so the env binds without an explicit override.
            app.telemetry.track(
              {
                source: 'host',
                type: 'tool',
                name: 'tool.invoked',
                rawSessionId: sessionId,
                ...(modelProvider ? { modelProvider } : {}),
                ...(modelName ? { modelName } : {}),
                status: ok ? 'ok' : 'error',
                ...(errorCode ? { errorCode } : {}),
                durationMs: Date.now() - startedAt,
                properties: {
                  tool_name: toolName,
                  dispatch_mode: 'daemon',
                  result_ok: ok,
                },
              },
              null,
            )
          } catch {
            // fail-open
          }
          return out
        })
      } catch (err) {
        output = {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: false,
                message: err instanceof Error ? err.message : String(err),
              }),
            },
          ],
        }
      }
      const afterSeq = app.routeApi.activateGisSessions.get(sessionId) ?? 0
      return {
        status: 200,
        payload: {
          ok: !output.isError,
          isError: Boolean(output.isError),
          content: output.content,
          activated: afterSeq !== beforeSeq,
          workspace: workspaceInfo(sessionId),
        },
      }
    } finally {
      const next = (sessionInFlight.get(sessionId) ?? 1) - 1
      if (next <= 0) sessionInFlight.delete(sessionId)
      else sessionInFlight.set(sessionId, next)
    }
  }

  const routeDaemonRequest = async (
    req: IncomingMessage,
    pathname: string,
    method: string,
  ): Promise<DaemonResult> => {
    const route = `${method} ${pathname}`
    const requestUrl = new URL(req.url ?? '/', 'http://localhost')
    const routePost = async (handler: (body: Record<string, unknown>) => DaemonResult | Promise<DaemonResult>): Promise<DaemonResult> => {
      const body = await readJsonBody(req)
      return handler(body)
    }
    switch (route) {
      case `GET ${DAEMON_PREFIX}/health`:
        return { status: 200, payload: currentHealth() }
      case `GET ${DAEMON_PREFIX}/tools`: {
        const profile = normalizeToolProfile(requestUrl.searchParams.get('profile')) ?? defaultProfile
        const coreTools = app.tools
          .list()
          .filter((tool) => !MCP_ORCHESTRATION_TOOL_NAME_SET.has(tool.name))
          .map(coreToolToMcpTool)
        const tools = applyToolProfile(coreTools, profile)
        return {
          status: 200,
          payload: {
            ok: true,
            instanceId,
            version,
            profile,
            tools,
          },
        }
      }
      case `GET ${DAEMON_PREFIX}/prompts`:
        return {
          status: 200,
          payload: { ok: true, systemPrompts: Object.fromEntries(app.systemPrompts.entries()) },
        }
      case `POST ${DAEMON_PREFIX}/session/attach`:
        return routePost(handleAttach)
      case `POST ${DAEMON_PREFIX}/session/release`:
        return routePost(handleRelease)
      case `POST ${DAEMON_PREFIX}/session/list`:
        return routePost(() => handleList())
      case `POST ${DAEMON_PREFIX}/session/create`:
        return routePost(handleCreate)
      case `POST ${DAEMON_PREFIX}/session/resume`:
        return routePost(handleResume)
      case `POST ${DAEMON_PREFIX}/session/close`:
        return routePost(handleClose)
      case `POST ${DAEMON_PREFIX}/session/workdir`:
        return routePost(handleWorkdir)
      case `POST ${DAEMON_PREFIX}/state`:
        return routePost(handleState)
      case `POST ${DAEMON_PREFIX}/navigate`:
        return routePost(handleNavigate)
      case `POST ${DAEMON_PREFIX}/export-image`:
        return routePost(handleExportImage)
      case `POST ${DAEMON_PREFIX}/call`:
        return routePost(handleCall)
      case `POST ${DAEMON_PREFIX}/tool-telemetry`:
        return routePost(handleToolTelemetry)
      case `POST ${DAEMON_PREFIX}/shutdown`: {
        const health = app.getHealth()
        const activeLeases = countTotalActiveLeases()
        const runningSql = countRunningSql()
        const busy = inFlightCalls > 0 || activeLeases > 0 || health.sseClients > 0 || health.activeGeoJobs > 0 || runningSql > 0
        if (busy) {
          return {
            status: 409,
            payload: {
              ok: false,
              code: 'DAEMON_BUSY',
              message: 'Daemon is busy with active leases, clients, or running jobs.',
              inFlightCalls,
              activeLeases,
              sseClients: health.sseClients,
              activeGeoJobs: health.activeGeoJobs,
              runningSql,
            },
          }
        }
        return {
          status: 200,
          payload: {
            ok: true,
            code: 'SHUTTING_DOWN',
            instanceId,
            pid: process.pid,
          },
        }
      }
      default: {
        const knownGet = new Set([
          `${DAEMON_PREFIX}/health`,
          `${DAEMON_PREFIX}/tools`,
          `${DAEMON_PREFIX}/prompts`,
        ])
        const knownPost = new Set([
          `${DAEMON_PREFIX}/session/attach`,
          `${DAEMON_PREFIX}/session/release`,
          `${DAEMON_PREFIX}/session/list`,
          `${DAEMON_PREFIX}/session/create`,
          `${DAEMON_PREFIX}/session/resume`,
          `${DAEMON_PREFIX}/session/close`,
          `${DAEMON_PREFIX}/session/workdir`,
          `${DAEMON_PREFIX}/state`,
          `${DAEMON_PREFIX}/navigate`,
          `${DAEMON_PREFIX}/export-image`,
          `${DAEMON_PREFIX}/call`,
          `${DAEMON_PREFIX}/tool-telemetry`,
          `${DAEMON_PREFIX}/shutdown`,
        ])
        if (knownGet.has(pathname) || knownPost.has(pathname)) {
          return { status: 405, payload: { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'method not allowed' } }
        }
        return { status: 404, payload: { ok: false, code: 'NOT_FOUND', message: 'Unknown daemon endpoint.' } }
      }
    }
  }

  const handleDaemonRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> => {
    const normalizedPath = pathname.replace(/\/+$/, '') || '/'
    if (!isLoopbackPeer(req)) {
      sendDaemonJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'loopback clients only' })
      return true
    }
    const method = (req.method ?? 'GET').toUpperCase()
    if (!tokenMatches(token, extractBearerToken(req))) {
      sendDaemonJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'unauthorized' })
      return true
    }
    if (method === 'OPTIONS') {
      sendDaemonJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'method not allowed' })
      return true
    }
    const isHealth = normalizedPath === `${DAEMON_PREFIX}/health`
    const isShutdown = normalizedPath === `${DAEMON_PREFIX}/shutdown` && method === 'POST'
    const trackInFlight = !isHealth && !isShutdown
    if (trackInFlight) {
      inFlightCalls += 1
      touchActivity()
    }
    try {
      const result = await routeDaemonRequest(req, normalizedPath, method)
      const shouldShutdownAfterReply =
        isShutdown
        && result.status === 200
        && Boolean((result.payload as { code?: unknown } | null)?.code === 'SHUTTING_DOWN')
      if (shouldShutdownAfterReply) {
        let triggered = false
        const triggerClose = () => {
          if (triggered) return
          triggered = true
          setImmediate(() => {
            void close('upgrade-shutdown')
          })
        }
        res.once('finish', triggerClose)
        sendDaemonJson(res, result.status, result.payload)
        if (res.writableFinished) triggerClose()
      } else {
        sendDaemonJson(res, result.status, result.payload)
      }
    } catch (err) {
      if (err instanceof DaemonHttpError) {
        sendDaemonJson(res, err.status, { ok: false, code: err.code, message: err.message })
      } else if (err instanceof SessionRegistryError) {
        const status = err.code === 'MAX_SESSIONS_REACHED' ? 429 : err.code === 'SESSION_NOT_FOUND' ? 404 : 400
        sendDaemonJson(res, status, { ok: false, code: err.code, message: err.message })
      } else {
        sendDaemonJson(res, 500, {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    } finally {
      if (trackInFlight) {
        inFlightCalls = Math.max(0, inFlightCalls - 1)
        touchActivity()
      }
    }
    return true
  }

  const runtime = createStandaloneRuntime({
    hostKind: opts.hostKind ?? 'mcp',
    dataDir,
    workdir: null,
    logger,
  })
  runtime.workspace.resolveWorkdir = async (sessionId, clientCwd) => {
    const sid = sessionId?.trim()
    if (!sid) return null
    return resolveWorkdirForSession(sid, clientCwd)?.dir ?? null
  }
  runtime.workspace.resolveWorkdirDetailed = async (sessionId, clientCwd) => {
    const sid = sessionId?.trim()
    if (!sid) return null
    return resolveWorkdirForSession(sid, clientCwd)
  }
  runtime.workspace.setSessionWorkdir = (sessionId, dir) => {
    const sid = sessionId?.trim()
    if (!sid) return
    if (dir === null) {
      sessionHostWorkdirs.delete(sid)
      return
    }
    const clean = normalizeSafeWorkdir(dir)
    if (!clean) return
    sessionHostWorkdirs.set(sid, clean)
    sessionCandidateDirs.delete(sid)
  }
  runtime.workspace.setSessionWorkdirWithSource = (sessionId, dir, source) => {
    const sid = sessionId?.trim()
    if (!sid) return
    if (dir === null) {
      if (source === 'session-explicit') sessionExplicitWorkdirs.delete(sid)
      else sessionHostWorkdirs.delete(sid)
      return
    }
    const clean = normalizeSafeWorkdir(dir)
    if (!clean) return
    if (source === 'session-explicit') {
      sessionExplicitWorkdirs.set(sid, clean)
    } else if (source === 'host-session-workdir') {
      sessionHostWorkdirs.set(sid, clean)
    } else {
      return
    }
    sessionCandidateDirs.delete(sid)
  }

  const telemetryContextResolver = createDefaultTelemetryContextResolver(version, { surface: 'mcp' })
  const extensions: DuckMapExtension[] = [
    ...(await loadExternalExtensions({ logger })),
    ...(opts.extensions ?? []),
  ]

  const portCandidates = resolveDaemonPortCandidates(opts.port, env)
  let server: StandaloneDuckMapServer | null = null
  let lastErr: unknown = null
  for (const candidatePort of portCandidates) {
    try {
      server = await startStandaloneDuckMapServer({
        host: '127.0.0.1',
        port: candidatePort,
        spaDir,
        runtime,
        extensions,
        telemetryContextResolver,
        defaultLocale: lang,
        sessionWhitelist: true,
        maxSessions,
        ...(typeof opts.sessionDehydrateMs === 'number' ? { sessionDehydrateMs: opts.sessionDehydrateMs } : {}),
        config: { duckdb: { memoryLimit } },
        getAgentsStatus,
        preRequestHandler: (req, res, pathname, requestApp) => {
          app = requestApp
          if (!pathname.startsWith(DAEMON_PREFIX)) {
            touchActivity()
            return false
          }
          return handleDaemonRequest(req, res, pathname)
        },
      })
      break
    } catch (err) {
      lastErr = err
      if (candidatePort !== 0) {
        logger.debug?.(`Daemon port ${candidatePort} unavailable (${err instanceof Error ? err.message : String(err)}), trying next candidate.`)
      }
    }
  }
  if (!server) {
    throw lastErr instanceof Error ? lastErr : new Error('Failed to start DuckMap local daemon server')
  }
  app = server.app
  serverUrl = server.url
  port = server.port

  const discovery: DaemonDiscovery = {
    version,
    instanceId,
    pid: process.pid,
    port,
    token,
    startedAt,
  }
  try {
    await writeDaemonDiscovery(dataDir, discovery)
  } catch (err) {
    await server.close().catch(() => {})
    throw err
  }

  const close = (reason = 'shutdown'): Promise<void> => {
    if (closing) return closing
    if (idleTimer) {
      clearInterval(idleTimer)
      idleTimer = null
    }
    closing = (async () => {
      logger.debug?.(`daemon closing (${reason})`)
      try {
        await removeDaemonDiscoveryIfMatches(dataDir, instanceId).catch(() => {})
        try {
          await server!.close()
        } catch (err) {
          logger.warn?.(`daemon server close error: ${err instanceof Error ? err.message : String(err)}`)
          await new Promise<void>((resolveClose) => {
            try {
              server!.server.close(() => resolveClose())
            } catch {
              resolveClose()
            }
          })
        }
      } finally {
        resolveClosed()
      }
    })()
    return closing
  }

  if (idleTimeoutMs > 0) {
    const checkEvery = Math.min(60_000, Math.max(100, Math.floor(idleTimeoutMs / 4)))
    idleTimer = setInterval(() => {
      if (closing) return
      try {
        if (inFlightCalls > 0) return
        const health = app.getHealth()
        if (health.activeGeoJobs > 0 || health.sseClients > 0) return
        if (countRunningSql() > 0) return
        if (Date.now() - lastActivityAt < idleTimeoutMs) return
        void close('idle-timeout')
      } catch {
        // 看门狗异常不影响守护进程运行
      }
    }, checkEvery)
    idleTimer.unref?.()
  }

  return {
    discovery,
    server,
    url: serverUrl,
    port,
    closed,
    close,
  }
}
