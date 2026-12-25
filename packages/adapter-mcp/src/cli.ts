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
 * 严格约束：stdout 仅归 MCP JSON-RPC 协议使用，一切人类可读诊断日志全部写入 stderr。
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { isUnsafeDefaultWorkdir } from '@duckmap/core'
import { resolve } from 'node:path'
import { createDuckMapMcpServer, DUCKMAP_MCP_VERSION } from './mcp-server.js'
import type { McpWorkbenchOptions } from './local-workbench.js'

interface CliOptions extends McpWorkbenchOptions {
  help?: boolean
  idleTimeoutMs?: number
  dynamicWorkdir?: boolean
  explicitWorkdir?: boolean
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    host: '127.0.0.1',
    // 默认留空：交由 local-workbench 优先走 DUCKMAP_PORT -> 18920..18939 端口池 -> 0 随机端口；仅显式 `--port 0` 直接随机
    port: undefined,
    // 未显式传 `--workdir` 时在解析结束后按 cwd 安全性决定（GUI 宿主常以 `/` 或 `~` 启动，必须保持未绑定）。
    workdir: undefined,
    verbose: false,
    idleTimeoutMs: parsePositiveInt(process.env.DUCKMAP_IDLE_TIMEOUT_MS),
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') continue
    if (a === '-h' || a === '--help') opts.help = true
    else if (a === 'resume' && argv[i + 1] && !opts.resumeSessionId) opts.resumeSessionId = argv[++i]
    else if (a === '--resume' && argv[i + 1]) opts.resumeSessionId = argv[++i]
    else if (a === '--no-open') opts.autoOpen = false
    else if (a === '--open') opts.autoOpen = true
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
    else if (a === '--idle-timeout-ms' && argv[i + 1]) opts.idleTimeoutMs = parsePositiveInt(argv[++i])
    else if (a === '--lang' && (argv[i + 1] === 'zh' || argv[i + 1] === 'en')) {
      opts.lang = argv[++i] as 'zh' | 'en'
    }
  }
  if (opts.dynamicWorkdir) {
    opts.workdir = null
  } else if (!opts.explicitWorkdir) {
    // GUI 宿主（Claude Desktop 等）常以 `/` 或 `~` 作为 cwd：不安全时保持未绑定，
    // 交由 MCP roots/list 或 webgis_session(set_workdir) 显式绑定。
    const cwd = process.cwd()
    opts.workdir = isUnsafeDefaultWorkdir(cwd) ? null : cwd
  }
  return opts
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    process.stderr.write(
      `duckmap-mcp v${DUCKMAP_MCP_VERSION} — Local-First AI & DuckDB WebGIS MCP Server\n\n`
      + `Usage:\n`
      + `  duckmap-mcp [--port <num|0>] [--workdir <dir> | --dynamic-workdir] [--session <id>] [--resume <id>] [--memory-limit 2GB] [--max-sessions 8] [--dehydrate-ms 1800000] [--idle-timeout-ms <ms>] [--lang zh|en] [--open | --no-open] [--verbose]\n\n`
      + `Browser:\n`
      + `  By default duckmap-mcp never launches the system browser; it returns clickable workbench URLs.\n`
      + `  --open       Auto-open the system browser on the first map action (standalone desktop).\n`
      + `  --no-open    Never launch the system browser, including explicit openInBrowser:true requests.\n`
      + `  DUCKMAP_AUTO_OPEN=1|0 mirrors --open|--no-open; CLI flags take precedence.\n`,
    )
    process.exit(0)
  }

  const instance = await createDuckMapMcpServer(opts)
  const transport = new StdioServerTransport()
  await instance.mcpServer.connect(transport)

  process.stderr.write(
    `[duckmap-mcp] ready (v${DUCKMAP_MCP_VERSION}) | instance=${instance.workbench.instanceId} | session=${instance.workbench.sessionId} | mem=${instance.workbench.memoryLimit} | tools=${instance.workbench.server.app.tools.list().length + 5} | workbench=${instance.workbench.workbenchUrl}\n`,
  )

  let shuttingDown = false
  let idleTimer: ReturnType<typeof setInterval> | null = null
  const shutdown = async (reason: string) => {
    if (shuttingDown) return
    shuttingDown = true
    if (idleTimer) {
      clearInterval(idleTimer)
      idleTimer = null
    }
    process.stderr.write(`[duckmap-mcp] shutting down (reason=${reason}, instance=${instance.workbench.instanceId})\n`)
    // 硬退出兜底：防止 HTTP keep-alive 或未返回的原生句柄卡死形成僵尸进程
    const hardExit = setTimeout(() => {
      process.stderr.write(`[duckmap-mcp] force exit after 5000ms shutdown deadline\n`)
      process.exit(0)
    }, 5000)
    hardExit.unref?.()
    try {
      await instance.close()
    } finally {
      clearTimeout(hardExit)
      process.exit(0)
    }
  }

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
        void shutdown('idle-timeout')
      }
    }, checkEvery)
    idleTimer.unref?.()
  }

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('disconnect', () => void shutdown('disconnect'))
  process.stdin.on('end', () => void shutdown('stdin-end'))
  process.stdin.on('close', () => void shutdown('stdin-close'))
}

main().catch((err) => {
  process.stderr.write(`[duckmap-mcp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
