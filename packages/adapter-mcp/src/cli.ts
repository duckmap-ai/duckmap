#!/usr/bin/env node
/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * `duckmap-mcp` STDIO CLI 入口。
 * 直接接入 Claude Code / Claude Desktop / Codex CLI / Cursor / Windsurf / Antigravity。
 *
 * 默认以薄 STDIO 桥接模式连接共享本地守护进程（多会话共享同一 DuckDB/Workbench 实例）；
 * `--no-daemon`（或 `--port 0` / `--spa-dir` / `DUCKMAP_NO_DAEMON=1`）回退到传统进程内模式。
 *
 * 严格约束：stdout 仅归 MCP JSON-RPC 协议使用，一切人类可读诊断日志全部写入 stderr。
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { isUnsafeDefaultWorkdir } from '@duckmap/core'
import { resolve } from 'node:path'
import { resolveDaemonIdleTimeoutMs, startLocalDaemon } from './daemon.js'
import {
  DaemonUnavailableError,
  ensureDaemonRunning,
  resolveDaemonDataDir,
  type DaemonDiscovery,
} from './daemon-client.js'
import {
  createDuckMapDaemonMcpBridge,
  createDuckMapMcpServer,
  DUCKMAP_MCP_VERSION,
  type DuckMapMcpDaemonBridge,
} from './mcp-server.js'
import type { McpWorkbenchOptions } from './local-workbench.js'
import { normalizeToolProfile, PROFILE_ENV_KEY, resolveToolProfile } from './profiles.js'

interface CliOptions extends McpWorkbenchOptions {
  help?: boolean
  idleTimeoutMs?: number
  explicitIdleTimeoutMs?: number
  dynamicWorkdir?: boolean
  explicitWorkdir?: boolean
  /** 显式 `--daemon` / `--no-daemon` 开关（后者以后出现者为准）；未设置时按环境与参数默认判断。 */
  daemonFlag?: boolean
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined
}

function parseCliArgs(
  argv: string[],
  mode: { daemonSubcommand?: boolean } = {},
): CliOptions {
  const opts: CliOptions = {
    host: '127.0.0.1',
    // 默认留空：交由 local-workbench 优先走 DUCKMAP_PORT -> 18920..18939 端口池 -> 0 随机端口；仅显式 `--port 0` 直接随机
    port: undefined,
    // 未显式传 `--workdir` 时在解析结束后按 cwd 安全性决定（GUI 宿主常以 `/` 或 `~` 启动，必须保持未绑定）。
    workdir: undefined,
    verbose: false,
    idleTimeoutMs: parseNonNegativeInt(process.env.DUCKMAP_IDLE_TIMEOUT_MS),
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') continue
    if (a === '-h' || a === '--help') opts.help = true
    else if (a === 'resume' && argv[i + 1] && !opts.resumeSessionId) opts.resumeSessionId = argv[++i]
    else if (a === '--resume' && argv[i + 1]) opts.resumeSessionId = argv[++i]
    else if (a === '--no-open') opts.autoOpen = false
    else if (a === '--open') opts.autoOpen = true
    else if (a === '--daemon') opts.daemonFlag = true
    else if (a === '--no-daemon') opts.daemonFlag = false
    else if (a === '--verbose') opts.verbose = true
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i])
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i]
    else if (a === '--workdir' && argv[i + 1]) {
      opts.workdir = resolve(argv[++i]!)
      opts.explicitWorkdir = true
    }
    else if (a === '--dynamic-workdir') opts.dynamicWorkdir = true
    else if (a === '--data-dir' && argv[i + 1]) opts.dataDir = resolve(argv[++i]!)
    else if (a === '--session' && argv[i + 1]) opts.sessionId = argv[++i]
    else if (a === '--spa-dir' && argv[i + 1]) opts.spaDir = resolve(argv[++i]!)
    else if (a === '--memory-limit' && argv[i + 1]) opts.memoryLimit = argv[++i]
    else if (a === '--max-sessions' && argv[i + 1]) opts.maxSessions = parsePositiveInt(argv[++i])
    else if (a === '--dehydrate-ms' && argv[i + 1]) {
      const n = Number(argv[++i])
      if (Number.isFinite(n) && n >= 0) opts.sessionDehydrateMs = Math.floor(n)
    }
    else if (a === '--idle-timeout-ms' && argv[i + 1]) {
      const parsed = parseNonNegativeInt(argv[++i])
      opts.idleTimeoutMs = parsed
      opts.explicitIdleTimeoutMs = parsed
    }
    else if (a === '--lang' && (argv[i + 1] === 'zh' || argv[i + 1] === 'en')) {
      opts.lang = argv[++i] as 'zh' | 'en'
    }
    else if (a === '--profile' && argv[i + 1]) {
      const parsed = normalizeToolProfile(argv[++i])
      if (parsed) opts.profile = parsed
    }
  }
  if (opts.dynamicWorkdir) {
    opts.workdir = null
  } else if (!opts.explicitWorkdir) {
    // 守护进程自身绝不隐式使用 cwd 作为全局 default-directory（避免跨会话串用）；
    // 桥接进程会把安全 cwd 随 attach 下发为各会话的 per-session fallback。
    if (mode.daemonSubcommand) {
      opts.workdir = null
    } else {
      // GUI 宿主（Claude Desktop 等）常以 `/` 或 `~` 作为 cwd：不安全时保持未绑定，
      // 交由 MCP roots/list 或 webgis_session(set_workdir) 显式绑定。
      const cwd = process.cwd()
      opts.workdir = isUnsafeDefaultWorkdir(cwd) ? null : cwd
    }
  }
  return opts
}

const ENV_NO_DAEMON_TRUE = new Set(['1', 'true', 'yes', 'on'])

function shouldUseDaemon(opts: CliOptions, env: NodeJS.ProcessEnv = process.env): boolean {
  if (opts.daemonFlag === false) return false
  if (opts.port === 0) return false
  if (opts.spaDir) return false
  if (opts.daemonFlag === true) return true
  const raw = env.DUCKMAP_NO_DAEMON?.trim().toLowerCase()
  if (raw && ENV_NO_DAEMON_TRUE.has(raw)) return false
  return true
}

function installProcessShutdown(
  reasonPrefix: string,
  onShutdown: (reason: string) => Promise<void>,
): void {
  let shuttingDown = false
  const shutdown = async (reason: string) => {
    if (shuttingDown) return
    shuttingDown = true
    process.stderr.write(`${reasonPrefix} shutting down (reason=${reason})\n`)
    // 硬退出兜底：防止 HTTP keep-alive 或未返回的原生句柄卡死形成僵尸进程
    const hardExit = setTimeout(() => {
      process.stderr.write(`${reasonPrefix} force exit after 5000ms shutdown deadline\n`)
      process.exit(0)
    }, 5000)
    hardExit.unref?.()
    try {
      await onShutdown(reason)
    } finally {
      clearTimeout(hardExit)
      process.exit(0)
    }
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('disconnect', () => void shutdown('disconnect'))
  process.stdin.on('end', () => void shutdown('stdin-end'))
  process.stdin.on('close', () => void shutdown('stdin-close'))
}

async function runInProcess(opts: CliOptions): Promise<void> {
  const instance = await createDuckMapMcpServer(opts)
  const transport = new StdioServerTransport()
  await instance.mcpServer.connect(transport)

  const profile = resolveToolProfile(opts.profile, process.env)
  const totalTools = instance.workbench.server.app.tools.list().length + 5
  process.stderr.write(
    `[duckmap-mcp] ready (v${DUCKMAP_MCP_VERSION}) | mode=in-process | profile=${profile} | instance=${instance.workbench.instanceId} | session=${instance.workbench.sessionId} | mem=${instance.workbench.memoryLimit} | tools=${profile === 'lite' ? 16 : totalTools} | workbench=${instance.workbench.workbenchUrl}\n`,
  )

  let idleTimer: ReturnType<typeof setInterval> | null = null
  installProcessShutdown('[duckmap-mcp]', async () => {
    if (idleTimer) {
      clearInterval(idleTimer)
      idleTimer = null
    }
    await instance.close()
  })

  // 可选空闲自杀看门狗：仅在无工具在途、无运行中 SQL/GeoJob 且无活跃 SSE 连接超时后自动退出
  if (opts.idleTimeoutMs && opts.idleTimeoutMs >= 5000) {
    const checkEvery = Math.min(30_000, Math.max(1000, Math.floor(opts.idleTimeoutMs / 4)))
    idleTimer = setInterval(() => {
      const act = instance.getActivity()
      const health = instance.workbench.server.app.getHealth()
      const studioSession = instance.workbench.server.app.routeApi.sqlStudio.peekSession(instance.workbench.sessionId)
      const studioRunning = studioSession?.conn.isQueryRunning() ?? false
      const busy = act.inFlightTools > 0 || health.activeGeoJobs > 0 || health.sseClients > 0 || studioRunning
      if (!busy && Date.now() - act.lastActivityAt >= opts.idleTimeoutMs!) {
        void (async () => {
          if (idleTimer) {
            clearInterval(idleTimer)
            idleTimer = null
          }
          await instance.close()
          process.exit(0)
        })()
      }
    }, checkEvery)
    idleTimer.unref?.()
  }
}

async function runDaemonMode(opts: CliOptions): Promise<void> {
  const dataDir = resolveDaemonDataDir(opts.dataDir)
  const profile = resolveToolProfile(opts.profile, process.env)
  let discovery: DaemonDiscovery
  try {
    discovery = await ensureDaemonRunning({
      dataDir,
      port: opts.port,
      maxSessions: opts.maxSessions,
      profile,
      // 仅显式 --idle-timeout-ms 覆盖守护进程；否则由守护进程读取 DUCKMAP_DAEMON_IDLE_MS / 默认 2h。
      ...(typeof opts.explicitIdleTimeoutMs === 'number'
        ? { idleTimeoutMs: resolveDaemonIdleTimeoutMs(opts.explicitIdleTimeoutMs, process.env) }
        : {}),
      ...(typeof opts.sessionDehydrateMs === 'number' ? { sessionDehydrateMs: opts.sessionDehydrateMs } : {}),
      memoryLimit: opts.memoryLimit,
      lang: opts.lang,
      verbose: opts.verbose,
    })
  } catch (err) {
    if (err instanceof DaemonUnavailableError) {
      const hint = err.code === 'DAEMON_VERSION_MISMATCH'
        ? ' (upgrade global duckmap-mcp so all hosts share one daemon)'
        : ''
      process.stderr.write(
        `[duckmap-mcp:warn] Local daemon unavailable (${err.message})${hint}; falling back to in-process --no-daemon mode\n`,
      )
      return runInProcess({ ...opts, daemonFlag: false })
    }
    throw err
  }

  const bridge: DuckMapMcpDaemonBridge = await createDuckMapDaemonMcpBridge({ ...opts, profile, daemon: discovery })
  const transport = new StdioServerTransport()
  await bridge.mcpServer.connect(transport)

  process.stderr.write(
    `[duckmap-mcp] ready (v${DUCKMAP_MCP_VERSION}) | mode=daemon | profile=${profile} | daemon=${discovery.instanceId} | pid=${discovery.pid} | port=${discovery.port} | workbench=http://127.0.0.1:${discovery.port}\n`,
  )

  installProcessShutdown('[duckmap-mcp]', async () => {
    await bridge.close('shutdown')
  })
}

async function runDaemonSubcommand(argv: string[]): Promise<void> {
  const opts = parseCliArgs(argv, { daemonSubcommand: true })
  if (opts.help) {
    process.stderr.write(
      `duckmap-mcp __daemon — internal local daemon entrypoint\n\n`
      + `Usage:\n`
      + `  duckmap-mcp __daemon --data-dir <dir> [--port <num|0>] [--workdir <dir>] [--max-sessions 32] [--idle-timeout-ms 7200000] [--memory-limit 2GB] [--lang zh|en] [--profile full|lite] [--verbose]\n`,
    )
    process.exit(0)
  }
  const dataDir = resolveDaemonDataDir(opts.dataDir)
  const handle = await startLocalDaemon({
    dataDir,
    port: opts.port,
    maxSessions: opts.maxSessions,
    idleTimeoutMs: resolveDaemonIdleTimeoutMs(opts.explicitIdleTimeoutMs, process.env),
    sessionDehydrateMs: opts.sessionDehydrateMs,
    memoryLimit: opts.memoryLimit,
    lang: opts.lang,
    profile: resolveToolProfile(opts.profile, process.env),
    workdir: opts.workdir ?? null,
    verbose: opts.verbose,
  })
  if (opts.verbose) {
    process.stderr.write(
      `[duckmap-mcp:daemon] listening on ${handle.url} | instance=${handle.discovery.instanceId} | pid=${process.pid}\n`,
    )
  }
  let shuttingDown = false
  const shutdown = async (reason: string) => {
    if (shuttingDown) return
    shuttingDown = true
    const hardExit = setTimeout(() => process.exit(0), 5000)
    hardExit.unref?.()
    try {
      await handle.close(reason)
    } finally {
      clearTimeout(hardExit)
      process.exit(0)
    }
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('disconnect', () => void shutdown('disconnect'))
  // 注意：detached 守护进程 stdio 为 ignore，绝不监听 stdin end/close，否则会立刻退出。
  await handle.closed
  process.exit(0)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv[0] === '__daemon') {
    await runDaemonSubcommand(argv.slice(1))
    return
  }
  const opts = parseCliArgs(argv)
  if (opts.help) {
    process.stderr.write(
      `duckmap-mcp v${DUCKMAP_MCP_VERSION} — Local-First AI & DuckDB WebGIS MCP Server\n\n`
      + `Usage:\n`
      + `  duckmap-mcp [--no-daemon] [--data-dir <dir>] [--port <num|0>] [--workdir <dir> | --dynamic-workdir] [--session <id>] [--resume <id>] [--memory-limit 2GB] [--max-sessions 32] [--dehydrate-ms 1800000] [--idle-timeout-ms <ms>] [--lang zh|en] [--profile full|lite] [--open | --no-open] [--verbose]\n\n`
      + `Tools:\n`
      + `  --profile full|lite  Expose all tools (default) or the 16 high-frequency lite tools with concise descriptions.\n`
      + `  ${PROFILE_ENV_KEY}=full|lite mirrors --profile; CLI flag takes precedence.\n\n`
      + `Mode:\n`
      + `  Default connects as a thin STDIO bridge to a shared local daemon on 127.0.0.1\n`
      + `  (auto-spawned when absent; discovery file <data-dir>/daemon.json, default ~/.duckmap).\n`
      + `  --no-daemon  Run the legacy single-process in-process server (also forced by --port 0, --spa-dir, or DUCKMAP_NO_DAEMON=1).\n`
      + `  --daemon     Force daemon bridge mode (overrides DUCKMAP_NO_DAEMON unless --port 0 / --spa-dir is given).\n`
      + `  If the daemon data directory/lock is not writable, falls back to in-process mode with a stderr warning.\n\n`
      + `Browser:\n`
      + `  By default duckmap-mcp never launches the system browser; it returns clickable workbench URLs.\n`
      + `  --open       Auto-open the system browser on the first map action (standalone desktop).\n`
      + `  --no-open    Never launch the system browser, including explicit openInBrowser:true requests.\n`
      + `  DUCKMAP_AUTO_OPEN=1|0 mirrors --open|--no-open; CLI flags take precedence.\n`,
    )
    process.exit(0)
  }
  if (shouldUseDaemon(opts)) {
    await runDaemonMode(opts)
  } else {
    await runInProcess(opts)
  }
}

main().catch((err) => {
  process.stderr.write(`[duckmap-mcp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
