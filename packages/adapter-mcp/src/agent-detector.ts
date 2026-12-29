/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 本机常见 AI Agent 安全只读探测器与运行态统计聚合工具。
 *
 * P0 安全铁律：
 * - 严格只读：仅导入只读文件系统 API，零写盘、零创建目录、零修改用户配置；
 * - 零子进程：绝不 spawn/exec 目标 Agent 二进制；
 * - 零 Secret 接触：读取 JSON/TOML 配置受 256KB 体积上限约束，仅检查 mcpServers 键名与 duckmap 字面量，
 *   显式忽略并丢弃 env / headers / apiKey / token / authorization 等字段，绝不回传配置文件原文；
 * - 缓存防抖：默认 10 秒 TTL 内存缓存，支持 refresh=true 强制重扫。
 */
import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, normalize } from 'node:path'
import type {
  AgentCategory,
  AgentConnectionState,
  AgentRuntimeStats,
  AgentsStatusResponse,
  AgentStatusEntry,
  AgentTransportKind,
  DesktopCliRuntimeInfo,
  KnownAgentId,
  LocalCliEnvironment,
} from '@duckmap/shared'

export const AGENT_CONFIG_MAX_BYTES = 256 * 1024
export const AGENT_DETECT_CACHE_TTL_MS = 10_000

const WINDOWS_EXE_SUFFIXES = ['.exe', '.cmd', '.bat', ''] as const

export interface LocalAgentDetectorOptions {
  /** 覆盖检测平台（测试跨平台逻辑用；默认 `process.platform`）。 */
  platform?: NodeJS.Platform | string
  /** 覆盖用户主目录（测试隔离用；默认 `os.homedir()`）。 */
  homeDir?: string
  /** 覆盖环境变量（测试隔离用；默认 `process.env`）。 */
  env?: NodeJS.ProcessEnv
  /** 覆盖 macOS 应用目录（测试隔离用；默认 `/Applications`）。 */
  applicationsDir?: string
  /** 缓存 TTL（毫秒；默认 10,000ms）。 */
  ttlMs?: number
  /** 时钟注入（测试缓存过期用；默认 `Date.now`）。 */
  now?: () => number
  /** 可选 Desktop 打包态内置 CLI 运行时信息。 */
  desktopRuntime?: DesktopCliRuntimeInfo | null
}

export interface DetectedAgentStaticEntry {
  id: KnownAgentId
  displayName: string
  category: AgentCategory
  installed: boolean
  configuredMcp: boolean
  supportsCliAdd: boolean
  detectHint?: string
}

export interface LocalAgentDetectionSnapshot {
  cachedAt: number
  cli: LocalCliEnvironment
  agents: DetectedAgentStaticEntry[]
}

export interface NormalizedAgentIdentity {
  id: KnownAgentId | string
  displayName: string
  category: AgentCategory
  supportsCliAdd: boolean
}

export interface LocalAgentDetector {
  detect(opts?: { refresh?: boolean }): LocalAgentDetectionSnapshot
  clearCache(): void
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function isExistingPath(targetPath: string): boolean {
  try {
    statSync(targetPath)
    return true
  } catch {
    return false
  }
}

function isExecutableFile(filePath: string, platform: string): boolean {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    if (platform === 'win32') return true
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 严格受限只读读取（最大 256KB）：先 stat 校验大小，再使用只读 fd 读取，
 * 绝不写入、不修改 mtime、不读取超大文件。
 */
function readFileBoundedSync(filePath: string, maxBytes: number = AGENT_CONFIG_MAX_BYTES): string | null {
  let fd: number | null = null
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(st.size)
    let offset = 0
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset)
      if (n <= 0) break
      offset += n
    }
    return buf.subarray(0, offset).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

function splitPathEnv(platform: string, env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? ''
  if (!raw.trim()) return []
  const delimiter = platform === 'win32' ? ';' : ':'
  const out: string[] = []
  for (const part of raw.split(delimiter)) {
    let cleaned = part.trim()
    if (!cleaned) continue
    if (platform === 'win32' && cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
      cleaned = cleaned.slice(1, -1).trim()
    }
    if (cleaned) out.push(cleaned)
  }
  return out
}

function normalizeDirForCompare(dirPath: string, platform: string): string {
  const norm = normalize(dirPath).replace(/[\\/]+$/, '')
  return platform === 'win32' ? norm.toLowerCase() : norm
}

function findCommandOnPath(command: string, platform: string, env: NodeJS.ProcessEnv): boolean {
  const dirs = splitPathEnv(platform, env)
  if (dirs.length === 0) return false
  const suffixes = platform === 'win32' ? WINDOWS_EXE_SUFFIXES : ([''] as const)
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = join(dir, `${command}${suffix}`)
      if (isExecutableFile(candidate, platform)) return true
    }
  }
  return false
}

/**
 * 仅检查 mcpServers 键名与 command/args 字面量是否包含 duckmap，返回纯布尔值。
 * 显式忽略所有 env / headers / apiKey / token / authorization 等字段，绝不提取或返回任何值。
 */
function hasDuckmapMcpServerEntry(servers: unknown): boolean {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return false
  for (const [key, entry] of Object.entries(servers as Record<string, unknown>)) {
    if (/duckmap/i.test(key)) return true
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    if (typeof rec.command === 'string' && /duckmap/i.test(rec.command)) return true
    if (Array.isArray(rec.args)) {
      for (const arg of rec.args) {
        if (typeof arg === 'string' && /duckmap/i.test(arg)) return true
      }
    }
  }
  return false
}

function inspectJsonMcpConfig(
  filePath: string,
  opts: { includeClaudeProjects?: boolean } = {},
): boolean {
  const raw = readFileBoundedSync(filePath)
  if (!raw) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const root = parsed as Record<string, unknown>
  if (hasDuckmapMcpServerEntry(root.mcpServers)) return true
  if (opts.includeClaudeProjects && root.projects && typeof root.projects === 'object' && !Array.isArray(root.projects)) {
    for (const proj of Object.values(root.projects as Record<string, unknown>)) {
      if (proj && typeof proj === 'object' && !Array.isArray(proj)) {
        if (hasDuckmapMcpServerEntry((proj as Record<string, unknown>).mcpServers)) return true
      }
    }
  }
  return false
}

const CODEX_DUCKMAP_SECTION_RE =
  /^\s*\[mcp_servers\.(?:"[^"\r\n]*duckmap[^"\r\n]*"|'[^'\r\n]*duckmap[^'\r\n]*'|[^\]\s.\r\n]*duckmap[^\]\s.\r\n]*)(?:\.[^\]\r\n]+)?\]\s*(?:#.*)?$/i

/**
 * 仅逐行扫描 Codex config.toml 的段头（[mcp_servers.duckmap]），不解析任何 KV 行或凭据。
 */
function inspectCodexTomlConfig(filePath: string): boolean {
  const raw = readFileBoundedSync(filePath)
  if (!raw) return false
  const lines = raw.split(/\r?\n/)
  for (const line of lines) {
    if (CODEX_DUCKMAP_SECTION_RE.test(line)) return true
  }
  return false
}

function resolveAppDataDir(platform: string, homeDir: string, env: NodeJS.ProcessEnv): string {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim()
    return appData || join(homeDir, 'AppData', 'Roaming')
  }
  if (platform === 'darwin') {
    return join(homeDir, 'Library', 'Application Support')
  }
  const xdg = env.XDG_CONFIG_HOME?.trim()
  return xdg || join(homeDir, '.config')
}

function resolveLocalAppDataDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  const localAppData = env.LOCALAPPDATA?.trim()
  return localAppData || join(homeDir, 'AppData', 'Local')
}

export function detectLocalCliEnvironment(opts: LocalAgentDetectorOptions = {}): LocalCliEnvironment {
  const platform = opts.platform ?? process.platform
  const homeDir = opts.homeDir ?? homedir()
  const env = opts.env ?? process.env
  const wrapperPath =
    platform === 'win32'
      ? join(resolveLocalAppDataDir(homeDir, env), 'DuckMap', 'bin', 'duckmap.cmd')
      : join(homeDir, '.local', 'bin', 'duckmap')
  const wrapperExists = isExistingFile(wrapperPath)
  const wrapperDirNorm = normalizeDirForCompare(dirname(wrapperPath), platform)
  const pathDirs = splitPathEnv(platform, env)
  const wrapperInPath = pathDirs.some((d) => normalizeDirForCompare(d, platform) === wrapperDirNorm)
  const cliOnPath = findCommandOnPath('duckmap', platform, env)
  return {
    platform,
    cliOnPath,
    wrapperPath,
    wrapperExists,
    wrapperInPath,
    ...(opts.desktopRuntime !== undefined ? { desktopRuntime: opts.desktopRuntime } : { desktopRuntime: null }),
  }
}

function scanStaticAgents(opts: LocalAgentDetectorOptions): LocalAgentDetectionSnapshot {
  const platform = opts.platform ?? process.platform
  const homeDir = opts.homeDir ?? homedir()
  const env = opts.env ?? process.env
  const applicationsDir = opts.applicationsDir ?? '/Applications'
  const nowFn = opts.now ?? Date.now
  const appDataDir = resolveAppDataDir(platform, homeDir, env)
  const localAppDataDir = resolveLocalAppDataDir(homeDir, env)
  const cli = detectLocalCliEnvironment({ ...opts, platform, homeDir, env })

  // 1. Claude Code
  const claudeOnPath = findCommandOnPath('claude', platform, env)
  const claudeDirExists = isExistingDirectory(join(homeDir, '.claude'))
  const claudeJsonPath = join(homeDir, '.claude.json')
  const claudeConfigured = inspectJsonMcpConfig(claudeJsonPath, { includeClaudeProjects: true })
  const claudeInstalled = claudeOnPath || claudeDirExists || claudeConfigured
  const claudeHint = claudeConfigured
    ? '~/.claude.json mcpServers'
    : claudeOnPath
      ? 'PATH: claude'
      : claudeDirExists
        ? '~/.claude'
        : undefined

  // 2. Codex CLI
  const codexOnPath = findCommandOnPath('codex', platform, env)
  const codexHome = env.CODEX_HOME?.trim() || join(homeDir, '.codex')
  const codexDirExists = isExistingDirectory(codexHome)
  const codexTomlPath = join(codexHome, 'config.toml')
  const codexConfigured = inspectCodexTomlConfig(codexTomlPath)
  const codexInstalled = codexOnPath || codexDirExists || codexConfigured
  const codexHint = codexConfigured
    ? '~/.codex/config.toml'
    : codexOnPath
      ? 'PATH: codex'
      : codexDirExists
        ? '~/.codex'
        : undefined

  // 3. Cursor
  const cursorAppExists =
    platform === 'darwin'
      ? isExistingPath(join(applicationsDir, 'Cursor.app'))
      : platform === 'win32'
        ? isExistingFile(join(localAppDataDir, 'Programs', 'cursor', 'Cursor.exe'))
        : false
  const cursorOnPath = findCommandOnPath('cursor', platform, env)
  const cursorDirExists = isExistingDirectory(join(homeDir, '.cursor'))
  const cursorMcpPath = join(homeDir, '.cursor', 'mcp.json')
  const cursorConfigured = inspectJsonMcpConfig(cursorMcpPath)
  const cursorInstalled = cursorAppExists || cursorOnPath || cursorDirExists || cursorConfigured
  const cursorHint = cursorConfigured
    ? '~/.cursor/mcp.json'
    : cursorAppExists
      ? (platform === 'darwin' ? 'Cursor.app' : 'Cursor.exe')
      : cursorOnPath
        ? 'PATH: cursor'
        : cursorDirExists
          ? '~/.cursor'
          : undefined

  // 4. Claude Desktop
  const claudeDesktopAppExists =
    platform === 'darwin'
      ? isExistingPath(join(applicationsDir, 'Claude.app'))
      : platform === 'win32'
        ? isExistingDirectory(join(localAppDataDir, 'AnthropicClaude'))
        : false
  const claudeDesktopDataDir = join(appDataDir, 'Claude')
  const claudeDesktopDirExists = isExistingDirectory(claudeDesktopDataDir)
  const claudeDesktopConfigPath = join(claudeDesktopDataDir, 'claude_desktop_config.json')
  const claudeDesktopConfigured = inspectJsonMcpConfig(claudeDesktopConfigPath)
  const claudeDesktopInstalled = claudeDesktopAppExists || claudeDesktopDirExists || claudeDesktopConfigured
  const claudeDesktopHint = claudeDesktopConfigured
    ? 'claude_desktop_config.json'
    : claudeDesktopAppExists
      ? (platform === 'darwin' ? 'Claude.app' : 'AnthropicClaude')
      : claudeDesktopDirExists
        ? 'Claude config dir'
        : undefined

  // 5. Cherry Studio (P0: 严禁读取其 SQLite/IndexedDB，仅检测安装态)
  const cherryAppExists =
    platform === 'darwin'
      ? isExistingPath(join(applicationsDir, 'Cherry Studio.app'))
      : false
  const cherryDataExists =
    isExistingDirectory(join(appDataDir, 'CherryStudio'))
    || (platform === 'win32' && isExistingDirectory(join(localAppDataDir, 'CherryStudio')))
  const cherryInstalled = cherryAppExists || cherryDataExists
  const cherryHint = cherryAppExists
    ? 'Cherry Studio.app'
    : cherryDataExists
      ? 'CherryStudio config dir'
      : undefined

  // 6. Gemini Desktop / Antigravity (保守探测，无不确定路径强猜)
  const geminiOnPath = findCommandOnPath('gemini', platform, env)
  const geminiSettingsPath = join(homeDir, '.gemini', 'settings.json')
  const antigravityMcpPath = join(homeDir, '.gemini', 'antigravity', 'mcp_config.json')
  const geminiConfigured =
    inspectJsonMcpConfig(geminiSettingsPath) || inspectJsonMcpConfig(antigravityMcpPath)
  const geminiInstalled =
    geminiOnPath || isExistingFile(geminiSettingsPath) || isExistingFile(antigravityMcpPath) || geminiConfigured
  const geminiHint = geminiConfigured
    ? '~/.gemini mcpServers'
    : geminiOnPath
      ? 'PATH: gemini'
      : geminiInstalled
        ? '~/.gemini'
        : undefined

  // 7. DuckMap CLI
  const duckmapCliInstalled = cli.cliOnPath || cli.wrapperExists
  const duckmapCliHint = cli.cliOnPath
    ? 'PATH: duckmap'
    : cli.wrapperExists
      ? 'duckmap wrapper'
      : undefined

  const agents: DetectedAgentStaticEntry[] = [
    {
      id: 'claude-code',
      displayName: 'Claude Code',
      category: 'cli-agent',
      installed: claudeInstalled,
      configuredMcp: claudeConfigured,
      supportsCliAdd: true,
      ...(claudeHint ? { detectHint: claudeHint } : {}),
    },
    {
      id: 'codex',
      displayName: 'Codex CLI',
      category: 'cli-agent',
      installed: codexInstalled,
      configuredMcp: codexConfigured,
      supportsCliAdd: true,
      ...(codexHint ? { detectHint: codexHint } : {}),
    },
    {
      id: 'cursor',
      displayName: 'Cursor',
      category: 'ide-agent',
      installed: cursorInstalled,
      configuredMcp: cursorConfigured,
      supportsCliAdd: false,
      ...(cursorHint ? { detectHint: cursorHint } : {}),
    },
    {
      id: 'claude-desktop',
      displayName: 'Claude Desktop',
      category: 'desktop-agent',
      installed: claudeDesktopInstalled,
      configuredMcp: claudeDesktopConfigured,
      supportsCliAdd: false,
      ...(claudeDesktopHint ? { detectHint: claudeDesktopHint } : {}),
    },
    {
      id: 'cherry-studio',
      displayName: 'Cherry Studio',
      category: 'desktop-agent',
      installed: cherryInstalled,
      configuredMcp: false,
      supportsCliAdd: false,
      ...(cherryHint ? { detectHint: cherryHint } : {}),
    },
    {
      id: 'gemini-desktop',
      displayName: 'Gemini / Antigravity',
      category: 'desktop-agent',
      installed: geminiInstalled,
      configuredMcp: geminiConfigured,
      supportsCliAdd: false,
      ...(geminiHint ? { detectHint: geminiHint } : {}),
    },
    {
      id: 'duckmap-cli',
      displayName: 'DuckMap CLI',
      category: 'cli',
      installed: duckmapCliInstalled,
      configuredMcp: false,
      supportsCliAdd: false,
      ...(duckmapCliHint ? { detectHint: duckmapCliHint } : {}),
    },
  ]

  return {
    cachedAt: nowFn(),
    cli,
    agents,
  }
}

export function createLocalAgentDetector(opts: LocalAgentDetectorOptions = {}): LocalAgentDetector {
  const ttlMs = typeof opts.ttlMs === 'number' && Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0
    ? opts.ttlMs
    : AGENT_DETECT_CACHE_TTL_MS
  const nowFn = opts.now ?? Date.now
  let cached: LocalAgentDetectionSnapshot | null = null

  return {
    detect(detectOpts?: { refresh?: boolean }): LocalAgentDetectionSnapshot {
      const now = nowFn()
      if (!detectOpts?.refresh && cached && now - cached.cachedAt < ttlMs) {
        return cached
      }
      cached = scanStaticAgents(opts)
      return cached
    },
    clearCache(): void {
      cached = null
    },
  }
}

const defaultDetector = createLocalAgentDetector()

export function clearAgentDetectorCache(): void {
  defaultDetector.clearCache()
}

export function detectLocalAgents(
  opts: LocalAgentDetectorOptions & { refresh?: boolean } = {},
): LocalAgentDetectionSnapshot {
  const hasCustomOverrides =
    opts.platform !== undefined
    || opts.homeDir !== undefined
    || opts.env !== undefined
    || opts.applicationsDir !== undefined
    || opts.ttlMs !== undefined
    || opts.now !== undefined
    || opts.desktopRuntime !== undefined
  if (hasCustomOverrides) {
    return scanStaticAgents(opts)
  }
  return defaultDetector.detect({ refresh: opts.refresh })
}

// ---------------------------------------------------------------------------
// Agent 标识归一化与运行态聚合表（Daemon / In-Process 共用）
// ---------------------------------------------------------------------------

export function normalizeAgentIdentity(
  clientName?: string | null,
  host?: string | null,
): NormalizedAgentIdentity | null {
  const rawName = typeof clientName === 'string' ? clientName.trim() : ''
  const rawHost = typeof host === 'string' ? host.trim() : ''
  const candidate = rawName || rawHost
  if (!candidate) return null

  if (/claude[-_ ]?code/i.test(candidate)) {
    return { id: 'claude-code', displayName: 'Claude Code', category: 'cli-agent', supportsCliAdd: true }
  }
  if (/codex/i.test(candidate)) {
    return { id: 'codex', displayName: 'Codex CLI', category: 'cli-agent', supportsCliAdd: true }
  }
  if (/cursor/i.test(candidate)) {
    return { id: 'cursor', displayName: 'Cursor', category: 'ide-agent', supportsCliAdd: false }
  }
  if (/claude[-_ ]?(ai|desktop)/i.test(candidate)) {
    return { id: 'claude-desktop', displayName: 'Claude Desktop', category: 'desktop-agent', supportsCliAdd: false }
  }
  if (/cherry/i.test(candidate)) {
    return { id: 'cherry-studio', displayName: 'Cherry Studio', category: 'desktop-agent', supportsCliAdd: false }
  }
  if (/gemini|antigravity/i.test(candidate)) {
    return { id: 'gemini-desktop', displayName: 'Gemini / Antigravity', category: 'desktop-agent', supportsCliAdd: false }
  }
  if (/duckmap[-_ ]?cli/i.test(candidate) || rawHost.toLowerCase() === 'cli') {
    return { id: 'duckmap-cli', displayName: 'DuckMap CLI', category: 'cli', supportsCliAdd: false }
  }

  const sanitized = candidate
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return {
    id: sanitized ? `other:${sanitized}` : 'other',
    displayName: candidate.slice(0, 80),
    category: 'other',
    supportsCliAdd: false,
  }
}

/** 清洗工具名：仅保留安全工具名标识，绝不携带参数、空格或文件路径。 */
export function sanitizeAgentToolName(toolName: unknown): string | null {
  if (typeof toolName !== 'string') return null
  const trimmed = toolName.trim()
  if (!trimmed) return null
  const firstToken = trimmed.split(/[\s/\\]+/)[0] ?? ''
  const cleaned = firstToken.replace(/[^A-Za-z0-9._:-]+/g, '').slice(0, 100)
  return cleaned || null
}

function sanitizeClientVersion(version: unknown): string | null {
  if (typeof version !== 'string') return null
  const trimmed = version.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64)
  return trimmed || null
}

function mergeTransport(
  current: AgentTransportKind | null,
  incoming: 'mcp' | 'cli' | null | undefined,
): AgentTransportKind | null {
  if (!incoming) return current
  if (!current) return incoming
  if (current === incoming) return current
  return 'mixed'
}

interface InternalAgentActivity {
  identity: NormalizedAgentIdentity
  sessionIds: Set<string>
  callCount: number
  firstSeenAt: number
  lastSeenAt: number
  lastToolName: string | null
  transport: AgentTransportKind | null
  clientVersion: string | null
}

export interface AgentActivityRecordInput {
  clientName?: string | null
  clientVersion?: string | null
  host?: string | null
  transport?: 'mcp' | 'cli' | null
  sessionId?: string | null
  toolName?: string | null
  incrementCall?: boolean
  now?: number
}

export class AgentActivityTracker {
  private readonly records = new Map<string, InternalAgentActivity>()

  record(input: AgentActivityRecordInput): string | null {
    const identity = normalizeAgentIdentity(input.clientName, input.host)
    if (!identity) return null
    const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now()
    const cleanVersion = sanitizeClientVersion(input.clientVersion)
    const cleanTool = sanitizeAgentToolName(input.toolName)
    const cleanSession = typeof input.sessionId === 'string' && input.sessionId.trim()
      ? input.sessionId.trim().slice(0, 200)
      : null

    let rec = this.records.get(identity.id)
    if (!rec) {
      rec = {
        identity,
        sessionIds: new Set<string>(),
        callCount: 0,
        firstSeenAt: now,
        lastSeenAt: now,
        lastToolName: null,
        transport: null,
        clientVersion: null,
      }
      this.records.set(identity.id, rec)
    }
    rec.lastSeenAt = Math.max(rec.lastSeenAt, now)
    if (cleanSession) rec.sessionIds.add(cleanSession)
    if (cleanVersion) rec.clientVersion = cleanVersion
    rec.transport = mergeTransport(rec.transport, input.transport)
    if (input.incrementCall) {
      rec.callCount += 1
      if (cleanTool) rec.lastToolName = cleanTool
    }
    return identity.id
  }

  composeResponse(
    snapshot: LocalAgentDetectionSnapshot,
    liveLeaseCounts: ReadonlyMap<string, number>,
  ): AgentsStatusResponse {
    const seenIds = new Set<string>()
    const agents: AgentStatusEntry[] = []

    const buildRuntime = (id: string): AgentRuntimeStats => {
      const rec = this.records.get(id)
      const activeLeases = liveLeaseCounts.get(id) ?? 0
      return {
        activeLeases,
        sessionIds: rec ? [...rec.sessionIds] : [],
        callCount: rec?.callCount ?? 0,
        firstSeenAt: rec?.firstSeenAt ?? null,
        lastSeenAt: rec?.lastSeenAt ?? null,
        lastToolName: rec?.lastToolName ?? null,
        transport: rec?.transport ?? null,
        clientVersion: rec?.clientVersion ?? null,
      }
    }

    for (const entry of snapshot.agents) {
      seenIds.add(entry.id)
      const runtime = buildRuntime(entry.id)
      const isOnline = runtime.activeLeases > 0 || runtime.callCount > 0
      const state: AgentConnectionState = isOnline
        ? 'online'
        : entry.configuredMcp
          ? 'configured'
          : entry.installed
            ? 'installed'
            : 'not_detected'
      agents.push({
        id: entry.id,
        displayName: entry.displayName,
        category: entry.category,
        state,
        installed: entry.installed || isOnline,
        configuredMcp: entry.configuredMcp,
        supportsCliAdd: entry.supportsCliAdd,
        ...(entry.detectHint ? { detectHint: entry.detectHint } : isOnline ? { detectHint: 'daemon runtime' } : {}),
        runtime,
      })
    }

    // 补充动态连接的未知/自定义 Agent（不遗漏任何通过 Daemon 接入的客户端）
    const extraRecords: InternalAgentActivity[] = []
    for (const [id, rec] of this.records.entries()) {
      if (!seenIds.has(id)) {
        seenIds.add(id)
        extraRecords.push(rec)
      }
    }
    extraRecords.sort((a, b) => b.lastSeenAt - a.lastSeenAt)

    for (const rec of extraRecords) {
      const runtime = buildRuntime(rec.identity.id)
      const isOnline = runtime.activeLeases > 0 || runtime.callCount > 0
      agents.push({
        id: rec.identity.id,
        displayName: rec.identity.displayName,
        category: rec.identity.category,
        state: isOnline ? 'online' : 'installed',
        installed: true,
        configuredMcp: false,
        supportsCliAdd: false,
        detectHint: 'daemon runtime',
        runtime,
      })
    }

    let connectedCount = 0
    let onlineCount = 0
    let installedOnlyCount = 0
    let notDetectedCount = 0
    let totalCalls = 0
    for (const item of agents) {
      totalCalls += item.runtime.callCount
      if (item.state === 'online') {
        onlineCount += 1
        connectedCount += 1
      } else if (item.state === 'configured') {
        connectedCount += 1
      } else if (item.state === 'installed') {
        installedOnlyCount += 1
      } else {
        notDetectedCount += 1
      }
    }

    return {
      ok: true,
      supported: true,
      cachedAt: snapshot.cachedAt,
      summary: {
        connectedCount,
        onlineCount,
        installedOnlyCount,
        notDetectedCount,
        totalCalls,
      },
      cli: snapshot.cli,
      agents,
    }
  }
}
