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
 * `duckmap` 统一本地命令行入口（零改动 daemon.ts，复用现有 `/webgis/_daemon/*` 控制面）。
 * - 默认 stdout 输出纯净 JSON（`--format md` 输出 Markdown 表格），所有诊断日志写入 stderr；
 * - 同一工作目录下自动复用粘性会话，命令结束后立即释放租约（保留图层与工作台链接）；
 * - `duckmap mcp [args...]` 直通同目录 STDIO MCP 桥接入口（一核双通道）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isUnsafeDefaultWorkdir } from '@duckmap/core'
import {
  DAEMON_RELEASE_TIMEOUT_MS,
  DaemonClient,
  DaemonUnavailableError,
  ensureDaemonRunning,
  probeDaemonHealth,
  readDaemonDiscovery,
  resolveDaemonDataDir,
  resolveDaemonEntryPath,
  type DaemonAttachResponse,
  type DaemonDiscovery,
} from './daemon-client.js'
import {
  formatCliOutput,
  isHttpUrl,
  sanitizeExportStem,
  unwrapToolContent,
  type CliOutputFormat,
} from './cli-format.js'
import { normalizeToolProfile } from './profiles.js'
import { DUCKMAP_MCP_VERSION } from './version.js'

const FALLBACK_SKILL_TEXT = `---
name: duckmap
description: Use the local \`duckmap\` CLI to inspect spatial/tabular files, run DuckDB SQL, manage layers, and open or export maps in the DuckMap Workbench.
---

DuckMap is installed on this machine. Its command, \`duckmap\`, runs local DuckDB spatial analytics and renders interactive maps in the DuckMap window.

- Start with \`duckmap --help\` for commands and options.
- Inspect local data before mapping or writing SQL: \`duckmap inspect ./data.csv\` (use \`--layers\` for multi-layer spatial files).
- Check the active map window and workspace: \`duckmap open --state\`.
- Load data, list layers, or run read-only SQL: \`duckmap load <file>\`, \`duckmap layers\`, \`duckmap sql "SELECT ... FROM __layer__" --layer <id>\`.
- Call any registered tool directly when needed: \`duckmap tools\` and \`duckmap call <tool> '{"...":...}'\`.
- Export open formats: \`duckmap export csv|geojson --layer <id>\` or \`duckmap export dmap|dmapkg|rgis|rgispkg\`. (PNG export requires a connected browser workbench.)
- Compute totals in SQL, not from sample rows; check \`truncated\` and exit status in JSON output.
- Source files are read-only by default; map projects and default layer exports save under \`<cwd>/maps/\`.
- Use \`--format md\` for tables shown to the user, and default JSON when parsing output.
- Answer from returned values and state which command or query produced them.
`

const LAYER_EXPORT_FORMATS = new Set(['csv', 'geojson'])
const PROJECT_EXPORT_FORMATS = new Set(['dmap', 'dmapkg', 'rgis', 'rgispkg'])

interface ParsedArgs {
  command: string | null
  positionals: string[]
  flags: Map<string, string | boolean>
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string | boolean>()
  const booleanFlags = new Set([
    'help', 'h', 'state', 'start', 'no-spawn', 'layers', 'info-only', 'raw', 'version', 'v', 'verbose',
  ])

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (token === '-h') {
      flags.set('help', true)
      continue
    }
    if (token === '-v') {
      flags.set('version', true)
      continue
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq !== -1) {
        flags.set(token.slice(2, eq), token.slice(eq + 1))
        continue
      }
      const key = token.slice(2)
      const next = argv[i + 1]
      if (!booleanFlags.has(key) && next !== undefined && !next.startsWith('--')) {
        flags.set(key, next)
        i++
      } else {
        flags.set(key, true)
      }
      continue
    }
    positionals.push(token)
  }

  return {
    command: positionals[0] ?? null,
    positionals: positionals.slice(1),
    flags,
  }
}

function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name)
  return typeof val === 'string' && val.trim() ? val.trim() : undefined
}

function getBoolFlag(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true
}

function resolveOutputFormat(flags: Map<string, string | boolean>): CliOutputFormat {
  const raw = getStringFlag(flags, 'format')?.toLowerCase()
  if (raw === 'md' || raw === 'markdown') return 'md'
  return 'json'
}

function resolveSafeWorkdir(explicit?: string): string | null {
  if (explicit) {
    const abs = resolve(explicit)
    return isUnsafeDefaultWorkdir(abs) ? null : abs
  }
  const cwd = process.cwd()
  return isUnsafeDefaultWorkdir(cwd) ? null : cwd
}

function resolveInputPath(raw: string): string {
  const trimmed = raw.trim()
  if (isHttpUrl(trimmed)) return trimmed
  return resolve(process.cwd(), trimmed)
}

function emit(data: unknown, format: CliOutputFormat, exitCode = 0): void {
  process.stdout.write(`${formatCliOutput(data, format)}\n`)
  process.exitCode = exitCode
}

function printHelp(): void {
  process.stdout.write(
    `duckmap v${DUCKMAP_MCP_VERSION} — Local-first DuckDB spatial analytics & AI map CLI\n\n`
    + `Usage:\n`
    + `  duckmap <command> [args] [options]\n\n`
    + `Commands:\n`
    + `  health | status                  Check local daemon health (never spawns unless --start)\n`
    + `  open [--state]                   Print active session workbench URL (with optional state)\n`
    + `  sessions [list|create|resume|close] [id]\n`
    + `                                   List or manage isolated map sessions\n`
    + `  inspect <file> [--sheet <name>] [--layers]\n`
    + `                                   Read-only inspect of CSV, Excel, GeoJSON, or multi-layer files\n`
    + `  load <file|url> [--sheet <name>] [--layer <name>] [--lon <c> --lat <c>] [--crs <epsg>] [--limit <n>]\n`
    + `                                   Load a dataset as a new map layer\n`
    + `  layers [--info <layerId>]        List layers in the active session (or inspect one layer)\n`
    + `  sql "<SELECT ...>" --layer <id> [--limit <n>] [--crs <epsg>]\n`
    + `                                   Run read-only SQL (__layer__ refers to the layer table)\n`
    + `  navigate <lng> <lat> [--zoom <z>]\n`
    + `                                   Pan and zoom the connected workbench map\n`
    + `  export <csv|geojson> --layer <id> [--path <file>]\n`
    + `                                   Export layer features (defaults to <workspace>/maps/<id>.<fmt>)\n`
    + `  export <dmap|dmapkg|rgis|rgispkg> [--path <file>] [--name <title>]\n`
    + `                                   Export map project\n`
    + `  tools [--profile full|lite]      List registered tools on the local daemon\n`
    + `  call <toolName> ['<json>']       Call any daemon tool directly (--args or --args-file also supported)\n`
    + `  skill [--raw]                    Print the concise DuckMap agent skill snippet\n`
    + `  mcp [args...]                    Launch the STDIO MCP bridge (same engine as duckmap-mcp)\n\n`
    + `Common options:\n`
    + `  --session <id>     Explicit session ID (default: sticky session per cwd)\n`
    + `  --workdir <dir>    Explicit workspace directory\n`
    + `  --data-dir <dir>   Daemon data directory (default: DUCKMAP_DATA_DIR or ~/.duckmap)\n`
    + `  --format json|md   Output format (default: json)\n`
    + `  --lang zh|en       Tool response locale\n`
    + `  --no-spawn         Do not auto-start the local daemon\n`
    + `  -h, --help         Show this help\n`,
  )
}

function loadSkillText(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const candidate = resolve(here, '..', 'skills', 'duckmap', 'SKILL.md')
    if (existsSync(candidate)) {
      return readFileSync(candidate, 'utf8')
    }
  } catch {
    // Fall back to embedded skill text
  }
  return FALLBACK_SKILL_TEXT
}

async function connectDaemon(opts: {
  dataDir: string
  spawn: boolean
  verbose?: boolean
}): Promise<{ discovery: DaemonDiscovery; client: DaemonClient }> {
  if (!opts.spawn) {
    const disc = await readDaemonDiscovery(opts.dataDir)
    if (!disc || !(await probeDaemonHealth(disc))) {
      throw new DaemonUnavailableError(
        'DAEMON_UNAVAILABLE',
        `No healthy local DuckMap daemon found in ${opts.dataDir}`,
      )
    }
    return { discovery: disc, client: new DaemonClient(disc) }
  }
  const discovery = await ensureDaemonRunning({
    dataDir: opts.dataDir,
    spawn: true,
    verbose: opts.verbose,
  })
  return { discovery, client: new DaemonClient(discovery) }
}

async function withAttachedSession<T>(
  client: DaemonClient,
  opts: {
    explicitSessionId?: string
    safeWorkdir: string | null
  },
  fn: (attached: Required<Pick<DaemonAttachResponse, 'sessionId' | 'leaseId'>> & DaemonAttachResponse) => Promise<T>,
): Promise<T> {
  const res = await client.attach({
    ...(opts.explicitSessionId ? { explicitSessionId: opts.explicitSessionId } : {}),
    host: 'cli',
    clientName: 'duckmap-cli',
    clientVersion: DUCKMAP_MCP_VERSION,
    transport: 'cli',
    cwd: opts.safeWorkdir,
    bridgePid: process.pid,
  })
  const body = res.body
  if (res.status >= 400 || !body.ok || !body.sessionId || !body.leaseId) {
    throw new Error(body.message || `Failed to attach session (status=${res.status}, code=${body.code ?? 'UNKNOWN'})`)
  }
  const sessionId = body.sessionId
  const leaseId = body.leaseId
  try {
    return await fn({ ...body, sessionId, leaseId })
  } finally {
    await client.release(sessionId, leaseId, { timeoutMs: DAEMON_RELEASE_TIMEOUT_MS }).catch(() => {})
  }
}

async function invokeTool(
  client: DaemonClient,
  opts: {
    sessionId: string
    leaseId: string
    toolName: string
    args?: Record<string, unknown>
    locale?: 'zh' | 'en'
    safeWorkdir: string | null
    format: CliOutputFormat
  },
): Promise<void> {
  const res = await client.call({
    sessionId: opts.sessionId,
    leaseId: opts.leaseId,
    toolName: opts.toolName,
    args: opts.args ?? {},
    ...(opts.locale ? { locale: opts.locale } : {}),
    profile: 'full',
    clientInfo: { name: 'duckmap-cli', version: DUCKMAP_MCP_VERSION },
    ...(opts.safeWorkdir ? { hostContext: { host: 'cli', cwd: opts.safeWorkdir } } : {}),
  })
  const unwrapped = unwrapToolContent(res.body)
  emit(unwrapped.data, opts.format, unwrapped.ok ? 0 : 1)
}

async function runMcpPassthrough(rawArgs: string[]): Promise<number> {
  const entry = resolveDaemonEntryPath()
  return await new Promise<number>((resolveCode, reject) => {
    const child = spawn(process.execPath, [entry, ...rawArgs], {
      stdio: 'inherit',
      env: process.env,
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (typeof code === 'number') resolveCode(code)
      else resolveCode(signal ? 1 : 0)
    })
  })
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2)
  if (rawArgv[0] === 'mcp') {
    const code = await runMcpPassthrough(rawArgv.slice(1))
    process.exitCode = code
    return
  }

  const parsed = parseArgs(rawArgv)
  const { command, positionals, flags } = parsed
  const format = resolveOutputFormat(flags)

  if (getBoolFlag(flags, 'version')) {
    emit({ ok: true, version: DUCKMAP_MCP_VERSION }, format)
    return
  }
  if (!command || getBoolFlag(flags, 'help') || command === 'help') {
    printHelp()
    return
  }
  if (command === 'skill') {
    process.stdout.write(loadSkillText())
    return
  }

  const dataDir = resolveDaemonDataDir(getStringFlag(flags, 'data-dir'))
  const explicitSessionId = getStringFlag(flags, 'session')
  const explicitWorkdir = getStringFlag(flags, 'workdir')
  const safeWorkdir = resolveSafeWorkdir(explicitWorkdir)
  const langRaw = getStringFlag(flags, 'lang')
  const locale: 'zh' | 'en' | undefined = langRaw === 'zh' || langRaw === 'en' ? langRaw : undefined
  const noSpawn = getBoolFlag(flags, 'no-spawn')
  const verbose = getBoolFlag(flags, 'verbose')

  try {
    if (command === 'health' || command === 'status') {
      const shouldSpawn = getBoolFlag(flags, 'start') && !noSpawn
      const { client, discovery } = await connectDaemon({ dataDir, spawn: shouldSpawn, verbose })
      const res = await client.health()
      emit({ ...res.body, dataDir, workbenchUrl: `http://127.0.0.1:${discovery.port}` }, format, res.status === 200 ? 0 : 1)
      return
    }

    const { client, discovery } = await connectDaemon({ dataDir, spawn: !noSpawn, verbose })

    if (command === 'tools') {
      const profile = normalizeToolProfile(getStringFlag(flags, 'profile')) ?? 'full'
      const res = await client.tools({ profile })
      emit(res.body, format, res.status === 200 && res.body.ok ? 0 : 1)
      return
    }

    if (command === 'sessions') {
      const sub = positionals[0] ?? 'list'
      if (sub === 'list') {
        const res = await client.list()
        emit(res.body, format, res.status === 200 && res.body.ok ? 0 : 1)
        return
      }
      if (sub === 'create') {
        const res = await client.create({
          ...(explicitSessionId ? { sessionId: explicitSessionId } : {}),
          ...(getStringFlag(flags, 'label') ? { label: getStringFlag(flags, 'label') } : {}),
          ...(safeWorkdir ? { workdir: safeWorkdir } : {}),
        })
        emit(res.body, format, res.status < 400 && res.body.ok !== false ? 0 : 1)
        return
      }
      if (sub === 'resume') {
        const sid = positionals[1] ?? explicitSessionId
        if (!sid) {
          emit({ ok: false, code: 'SESSION_ID_REQUIRED', message: 'Provide a session id: duckmap sessions resume <id>' }, format, 1)
          return
        }
        const res = await client.resume({
          sessionId: sid,
          ...(safeWorkdir ? { workdir: safeWorkdir } : {}),
        })
        emit(res.body, format, res.status < 400 && res.body.ok !== false ? 0 : 1)
        return
      }
      if (sub === 'close') {
        const sid = positionals[1] ?? explicitSessionId
        if (!sid) {
          emit({ ok: false, code: 'SESSION_ID_REQUIRED', message: 'Provide a session id: duckmap sessions close <id>' }, format, 1)
          return
        }
        const res = await client.close(sid)
        emit(res.body, format, res.status < 400 && res.body.ok !== false ? 0 : 1)
        return
      }
      emit({ ok: false, code: 'UNKNOWN_SUBCOMMAND', message: `Unknown sessions subcommand: ${sub}` }, format, 1)
      return
    }

    await withAttachedSession(client, { explicitSessionId, safeWorkdir }, async (attached) => {
      const { sessionId, leaseId } = attached

      if (command === 'open') {
        if (getBoolFlag(flags, 'state')) {
          const res = await client.state(sessionId, { leaseId })
          emit(res.body, format, res.status < 400 && res.body.ok !== false ? 0 : 1)
          return
        }
        emit(
          {
            ok: true,
            sessionId,
            workbenchUrl: attached.workbenchUrl ?? `http://127.0.0.1:${discovery.port}/?session=${encodeURIComponent(sessionId)}`,
            workspace: attached.workspace ?? null,
          },
          format,
        )
        return
      }

      if (command === 'navigate') {
        const lng = Number(positionals[0])
        const lat = Number(positionals[1])
        const zoomRaw = getStringFlag(flags, 'zoom')
        const zoom = zoomRaw !== undefined ? Number(zoomRaw) : undefined
        if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
          emit({ ok: false, code: 'INVALID_COORDINATES', message: 'Usage: duckmap navigate <lng> <lat> [--zoom <z>]' }, format, 1)
          return
        }
        const res = await client.navigate({
          sessionId,
          leaseId,
          lng,
          lat,
          ...(zoom !== undefined && Number.isFinite(zoom) ? { zoom } : {}),
        })
        emit(res.body, format, res.status < 400 && res.body.ok !== false ? 0 : 1)
        return
      }

      if (command === 'inspect') {
        const target = positionals[0]
        if (!target) {
          emit({ ok: false, code: 'FILE_REQUIRED', message: 'Usage: duckmap inspect <file> [--sheet <name>] [--layers]' }, format, 1)
          return
        }
        const url = resolveInputPath(target)
        if (getBoolFlag(flags, 'layers')) {
          await invokeTool(client, {
            sessionId,
            leaseId,
            toolName: 'webgis_list_dataset_layers',
            args: { url },
            locale,
            safeWorkdir,
            format,
          })
          return
        }
        const sheet = getStringFlag(flags, 'sheet')
        await invokeTool(client, {
          sessionId,
          leaseId,
          toolName: 'webgis_inspect_file',
          args: { url, ...(sheet ? { sheet } : {}) },
          locale,
          safeWorkdir,
          format,
        })
        return
      }

      if (command === 'load') {
        const target = positionals[0]
        if (!target) {
          emit({ ok: false, code: 'FILE_REQUIRED', message: 'Usage: duckmap load <file|url> [options]' }, format, 1)
          return
        }
        const args: Record<string, unknown> = { url: resolveInputPath(target) }
        const sheet = getStringFlag(flags, 'sheet')
        const layer = getStringFlag(flags, 'layer')
        const lonField = getStringFlag(flags, 'lon')
        const latField = getStringFlag(flags, 'lat')
        const sourceCrs = getStringFlag(flags, 'crs')
        const limitRaw = getStringFlag(flags, 'limit')
        if (sheet) args.sheet = sheet
        if (layer) args.layer = layer
        if (lonField) args.lonField = lonField
        if (latField) args.latField = latField
        if (sourceCrs) args.sourceCrs = sourceCrs
        if (limitRaw !== undefined && Number.isFinite(Number(limitRaw)) && Number(limitRaw) > 0) {
          args.limit = Math.floor(Number(limitRaw))
        }
        await invokeTool(client, {
          sessionId,
          leaseId,
          toolName: 'webgis_load_dataset',
          args,
          locale,
          safeWorkdir,
          format,
        })
        return
      }

      if (command === 'layers') {
        const infoLayer = getStringFlag(flags, 'info')
        if (infoLayer) {
          await invokeTool(client, {
            sessionId,
            leaseId,
            toolName: 'webgis_layer_info',
            args: { layer: infoLayer },
            locale,
            safeWorkdir,
            format,
          })
          return
        }
        await invokeTool(client, {
          sessionId,
          leaseId,
          toolName: 'webgis_list_layers',
          args: {},
          locale,
          safeWorkdir,
          format,
        })
        return
      }

      if (command === 'sql') {
        const sql = positionals[0] ?? getStringFlag(flags, 'sql')
        const layer = getStringFlag(flags, 'layer')
        if (!sql) {
          emit({ ok: false, code: 'SQL_REQUIRED', message: 'Usage: duckmap sql "<SELECT ... FROM __layer__>" --layer <id>' }, format, 1)
          return
        }
        if (!layer) {
          emit({ ok: false, code: 'LAYER_REQUIRED', message: 'Pass --layer <id> (run "duckmap layers" to inspect layer IDs).' }, format, 1)
          return
        }
        const args: Record<string, unknown> = { layer, sql }
        const limitRaw = getStringFlag(flags, 'limit')
        const sourceCrs = getStringFlag(flags, 'crs')
        if (limitRaw !== undefined && Number.isFinite(Number(limitRaw)) && Number(limitRaw) > 0) {
          args.limit = Math.floor(Number(limitRaw))
        }
        if (sourceCrs) args.sourceCrs = sourceCrs
        await invokeTool(client, {
          sessionId,
          leaseId,
          toolName: 'webgis_sql_layer',
          args,
          locale,
          safeWorkdir,
          format,
        })
        return
      }

      if (command === 'export') {
        const exportFmt = positionals[0]?.trim().toLowerCase()
        if (!exportFmt) {
          emit(
            {
              ok: false,
              code: 'FORMAT_REQUIRED',
              message: 'Usage: duckmap export <csv|geojson|dmap|dmapkg|rgis|rgispkg> [--layer <id>] [--path <file>]',
            },
            format,
            1,
          )
          return
        }
        const explicitOut = getStringFlag(flags, 'path') ?? getStringFlag(flags, 'out')

        if (LAYER_EXPORT_FORMATS.has(exportFmt)) {
          const layer = getStringFlag(flags, 'layer')
          if (!layer) {
            emit({ ok: false, code: 'LAYER_REQUIRED', message: 'Layer export requires --layer <id> (run "duckmap layers" to list IDs).' }, format, 1)
            return
          }
          let outPath = explicitOut ? resolve(process.cwd(), explicitOut) : undefined
          if (!outPath) {
            const targetRoot = attached.workspace?.dir ?? safeWorkdir
            if (targetRoot) {
              const mapsDir = join(targetRoot, 'maps')
              mkdirSync(mapsDir, { recursive: true })
              outPath = join(mapsDir, `${sanitizeExportStem(layer)}.${exportFmt}`)
            }
          }
          await invokeTool(client, {
            sessionId,
            leaseId,
            toolName: 'webgis_export_layer',
            args: { layer, format: exportFmt, ...(outPath ? { path: outPath } : {}) },
            locale,
            safeWorkdir,
            format,
          })
          return
        }

        if (PROJECT_EXPORT_FORMATS.has(exportFmt)) {
          const name = getStringFlag(flags, 'name')
          const outPath = explicitOut ? resolve(process.cwd(), explicitOut) : undefined
          await invokeTool(client, {
            sessionId,
            leaseId,
            toolName: 'webgis_export_project',
            args: {
              format: exportFmt,
              ...(outPath ? { path: outPath } : {}),
              ...(name ? { name } : {}),
            },
            locale,
            safeWorkdir,
            format,
          })
          return
        }

        emit(
          {
            ok: false,
            code: 'UNSUPPORTED_EXPORT_FORMAT',
            message: `Unsupported format "${exportFmt}". Supported: csv, geojson, dmap, dmapkg, rgis, rgispkg. (PNG export requires the connected workbench window.)`,
          },
          format,
          1,
        )
        return
      }

      if (command === 'call') {
        const toolName = positionals[0]
        if (!toolName) {
          emit({ ok: false, code: 'TOOL_REQUIRED', message: 'Usage: duckmap call <toolName> [\'<jsonArgs>\']' }, format, 1)
          return
        }
        let toolArgs: Record<string, unknown> = {}
        const argsFile = getStringFlag(flags, 'args-file')
        const rawJson = getStringFlag(flags, 'args') ?? positionals[1]
        if (argsFile) {
          const parsedJson = JSON.parse(readFileSync(resolve(process.cwd(), argsFile), 'utf8')) as unknown
          if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
            throw new Error('--args-file must contain a JSON object')
          }
          toolArgs = parsedJson as Record<string, unknown>
        } else if (rawJson) {
          const parsedJson = JSON.parse(rawJson) as unknown
          if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
            throw new Error('Tool args must be a JSON object')
          }
          toolArgs = parsedJson as Record<string, unknown>
        }
        await invokeTool(client, {
          sessionId,
          leaseId,
          toolName,
          args: toolArgs,
          locale,
          safeWorkdir,
          format,
        })
        return
      }

      emit(
        { ok: false, code: 'UNKNOWN_COMMAND', message: `Unknown command "${command}". Run "duckmap --help" for usage.` },
        format,
        1,
      )
    })
  } catch (err) {
    const code = err instanceof DaemonUnavailableError ? err.code : 'CLI_ERROR'
    const message = err instanceof Error ? err.message : String(err)
    emit({ ok: false, code, message }, format, 1)
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err)
  process.stderr.write(`[duckmap] fatal: ${msg}\n`)
  process.exit(1)
})
