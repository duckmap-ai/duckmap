/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Pure content builders for the "Local Agent Console" / "CLI & AI" workbench dialog.
 * Mirrors `packages/adapter-mcp/skills/duckmap/SKILL.md` (zero React / Node deps).
 *
 * Security & host invariants:
 * - When `hostKind === 'desktop'`, generated CLI commands, MCP JSON snippets, and Agent chat prompts
 *   NEVER contain `npm `, `npx `, or `workspace:`.
 * - When Desktop CLI wrapper is not yet installed, automatically falls back to Desktop bundled
 *   absolute paths (`ELECTRON_RUN_AS_NODE=1`), including Windows JSON `{ command, args, env }`.
 * - Paths and `sessionId` are strictly validated / shell-escaped against command injection.
 */
import type { KnownAgentId, LocalCliEnvironment } from '@duckmap/shared'
import type { ClientHostKind } from './bridge/types.js'
import type { WebgisLocale } from './i18n/keys.js'

export const DUCKMAP_CLI_INSTALL_CMD = 'npm install -g duckmap-mcp@next'
export const DUCKMAP_MCP_LITE_CMD = 'duckmap mcp --profile lite'

/** 10-line open-source agent instructions (copy-paste into any AI assistant). */
export const DUCKMAP_CLI_SKILL_SNIPPET = [
  'DuckMap is installed on this machine. Its command, `duckmap`, runs local DuckDB spatial analytics and renders interactive maps in the DuckMap window.',
  '',
  '- Start with `duckmap --help` for commands and options.',
  '- Inspect local data before mapping or writing SQL: `duckmap inspect ./data.csv` (use `--layers` for multi-layer spatial files).',
  '- Check the active map window and workspace: `duckmap open --state`.',
  '- Load data, list layers, or run read-only SQL: `duckmap load <file>`, `duckmap layers`, `duckmap sql "SELECT ... FROM __layer__" --layer <id>`.',
  '- Call any registered tool directly when needed: `duckmap tools` and `duckmap call <tool> \'{"...":...}\'`.',
  '- Export open formats: `duckmap export csv|geojson --layer <id>` or `duckmap export dmap|dmapkg|rgis|rgispkg`. (PNG export requires a connected browser workbench.)',
  '- Compute totals in SQL, not from sample rows; check `truncated` and exit status in JSON output.',
  '- Source files are read-only by default; map projects and default layer exports save under `<cwd>/maps/`.',
  '- Use `--format md` for tables shown to the user, and default JSON when parsing output.',
  '- Answer from returned values and state which command or query produced them.',
].join('\n')

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u001f\u007f]/g
const SAFE_POSIX_TOKEN_RE = /^[A-Za-z0-9_./:@%+=,-]+$/
const SAFE_WINDOWS_TOKEN_RE = /^[A-Za-z0-9_.:\\/-]+$/

export function isSafeSessionToken(raw: string): boolean {
  return /^[A-Za-z0-9._:-]{1,128}$/.test(raw)
}

/** Reject paths with control/newline characters; return trimmed path or null. */
export function sanitizePathValue(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null
  return trimmed
}

/**
 * Strictly quote a single shell argument to prevent command injection.
 * - POSIX: single-quoted with `'` -> `'\''` (completely neutralizes `$()`, backticks, `;`, `|`, `&`, spaces).
 * - Windows: strips NTFS-illegal `"` and PowerShell/cmd breakout tokens (`\r`, `\n`, `\0`, `` ` ``, `$`),
 *   then wraps in double quotes whenever whitespace or metacharacters are present.
 */
export function quoteShellArg(raw: string, platform: string = 'darwin'): string {
  const clean = raw.replace(CONTROL_CHARS_GLOBAL_RE, '')
  if (!clean) return platform === 'win32' ? '""' : "''"
  if (platform === 'win32') {
    if (SAFE_WINDOWS_TOKEN_RE.test(clean)) return clean
    const safe = clean.replace(/["`$]/g, '')
    if (!safe) return '""'
    if (SAFE_WINDOWS_TOKEN_RE.test(safe)) return safe
    return `"${safe}"`
  }
  if (SAFE_POSIX_TOKEN_RE.test(clean)) return clean
  return `'${clean.replace(/'/g, `'\\''`)}'`
}

export interface CliContentOptions {
  hostKind?: ClientHostKind | string | null
  cli?: LocalCliEnvironment | null
  profile?: 'lite' | 'full'
  sessionId?: string | null
  workDir?: string | null
  locale?: WebgisLocale
}

export type LocalCliCommandMode =
  | 'wrapper-in-path'
  | 'wrapper-abs'
  | 'desktop-bundled'
  | 'npx-fallback'

export interface LocalCliCommandSpec {
  platform: string
  mode: LocalCliCommandMode
  /** Executable for MCP JSON `command` field. */
  mcpCommand: string
  /** Arguments for MCP JSON `args` field. */
  mcpArgs: string[]
  /** Optional `env` object for MCP JSON (set when Desktop runs via bundled Electron binary). */
  mcpEnv?: Record<string, string>
  /** Shell-ready CLI prefix (e.g. `duckmap`, `'/path/duckmap'`, or `ELECTRON_RUN_AS_NODE=1 '...' '...'`). */
  cliShellPrefix: string
  /** Shell invocation tokens for MCP stdio command (placed after `--` in CLI add commands). */
  mcpShellInvocation: string
  /** True when Desktop falls back to bundled Electron + duckmap-cli.js because wrapper is not installed yet. */
  usingDesktopFallback: boolean
}

function detectDefaultPlatform(): string {
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.platform || ''} ${navigator.userAgent || ''}`
    if (/win/i.test(ua)) return 'win32'
    if (/linux/i.test(ua)) return 'linux'
  }
  return 'darwin'
}

/**
 * Resolve the platform-aware, host-aware CLI & MCP command specification.
 * Desktop (`hostKind === 'desktop'`) is strictly guaranteed to never emit `npm `, `npx `, or `workspace:`.
 */
export function buildLocalCliCommandSpec(options: CliContentOptions = {}): LocalCliCommandSpec {
  const isDesktop = typeof options.hostKind === 'string' && options.hostKind.trim().toLowerCase() === 'desktop'
  const cli = options.cli ?? null
  const platform = cli?.platform?.trim() || detectDefaultPlatform()
  const profile: 'lite' | 'full' = options.profile === 'full' ? 'full' : 'lite'

  const wrapperPath = sanitizePathValue(cli?.wrapperPath)
  const wrapperExists = Boolean(cli?.wrapperExists)
  const wrapperInPath = Boolean(cli?.wrapperInPath)
  const cliOnPath = Boolean(cli?.cliOnPath)

  const electronExecPath = sanitizePathValue(cli?.desktopRuntime?.electronExecPath)
  const cliScriptPath = sanitizePathValue(cli?.desktopRuntime?.cliScriptPath)
  const hasDesktopRuntime = Boolean(electronExecPath && cliScriptPath)

  if (isDesktop) {
    // Priority 1: Desktop CLI wrapper is installed and already in PATH
    if (wrapperExists && wrapperInPath) {
      return {
        platform,
        mode: 'wrapper-in-path',
        mcpCommand: 'duckmap',
        mcpArgs: ['mcp', '--profile', profile],
        cliShellPrefix: 'duckmap',
        mcpShellInvocation: `duckmap mcp --profile ${profile}`,
        usingDesktopFallback: false,
      }
    }

    // Priority 2: Desktop CLI wrapper is installed at known absolute path (not yet in PATH)
    if (wrapperExists && wrapperPath) {
      const quotedWrapper = quoteShellArg(wrapperPath, platform)
      return {
        platform,
        mode: 'wrapper-abs',
        mcpCommand: wrapperPath,
        mcpArgs: ['mcp', '--profile', profile],
        cliShellPrefix: quotedWrapper,
        mcpShellInvocation: `${quotedWrapper} mcp --profile ${profile}`,
        usingDesktopFallback: false,
      }
    }

    // Priority 3: Wrapper not installed yet -> fall back directly to Desktop bundled Electron runtime (zero npm/npx)
    if (hasDesktopRuntime && electronExecPath && cliScriptPath) {
      const quotedBin = quoteShellArg(electronExecPath, platform)
      const quotedScript = quoteShellArg(cliScriptPath, platform)
      const cliShellPrefix = platform === 'win32'
        ? `${quotedBin} ${quotedScript}`
        : `ELECTRON_RUN_AS_NODE=1 ${quotedBin} ${quotedScript}`
      return {
        platform,
        mode: 'desktop-bundled',
        mcpCommand: electronExecPath,
        mcpArgs: [cliScriptPath, 'mcp', '--profile', profile],
        mcpEnv: { ELECTRON_RUN_AS_NODE: '1' },
        cliShellPrefix,
        mcpShellInvocation: `${quotedBin} ${quotedScript} mcp --profile ${profile}`,
        usingDesktopFallback: true,
      }
    }

    // Priority 4: Desktop fallback before preload info arrives (still strictly zero npm/npx)
    if (wrapperPath) {
      const quotedWrapper = quoteShellArg(wrapperPath, platform)
      return {
        platform,
        mode: 'wrapper-abs',
        mcpCommand: wrapperPath,
        mcpArgs: ['mcp', '--profile', profile],
        cliShellPrefix: quotedWrapper,
        mcpShellInvocation: `${quotedWrapper} mcp --profile ${profile}`,
        usingDesktopFallback: false,
      }
    }
    return {
      platform,
      mode: 'wrapper-in-path',
      mcpCommand: 'duckmap',
      mcpArgs: ['mcp', '--profile', profile],
      cliShellPrefix: 'duckmap',
      mcpShellInvocation: `duckmap mcp --profile ${profile}`,
      usingDesktopFallback: false,
    }
  }

  // Non-Desktop (MCP / standalone / studio): prefer local duckmap CLI when present, else standard npx fallback
  if (cliOnPath || (wrapperExists && wrapperInPath)) {
    return {
      platform,
      mode: 'wrapper-in-path',
      mcpCommand: 'duckmap',
      mcpArgs: ['mcp', '--profile', profile],
      cliShellPrefix: 'duckmap',
      mcpShellInvocation: `duckmap mcp --profile ${profile}`,
      usingDesktopFallback: false,
    }
  }

  if (wrapperExists && wrapperPath) {
    const quotedWrapper = quoteShellArg(wrapperPath, platform)
    return {
      platform,
      mode: 'wrapper-abs',
      mcpCommand: wrapperPath,
      mcpArgs: ['mcp', '--profile', profile],
      cliShellPrefix: quotedWrapper,
      mcpShellInvocation: `${quotedWrapper} mcp --profile ${profile}`,
      usingDesktopFallback: false,
    }
  }

  return {
    platform,
    mode: 'npx-fallback',
    mcpCommand: 'npx',
    mcpArgs: ['-y', 'duckmap-mcp', '--profile', profile],
    cliShellPrefix: 'npx -y --package duckmap-mcp duckmap',
    mcpShellInvocation: `npx -y duckmap-mcp --profile ${profile}`,
    usingDesktopFallback: false,
  }
}

/** Build a ready-to-run CLI command to inspect the current live session. */
export function buildCliQuickCommand(
  sessionId?: string | null,
  cliPrefix: string = 'duckmap',
): string {
  const prefix = cliPrefix.trim() || 'duckmap'
  const trimmed = sessionId?.trim() ?? ''
  if (trimmed && isSafeSessionToken(trimmed)) {
    return `${prefix} open --state --session ${trimmed}`
  }
  return `${prefix} open --state`
}

/**
 * Build an official CLI registration command for Agents that support `mcp add` (Claude Code / Codex CLI),
 * or a direct live-session CLI command for `duckmap-cli`. Returns `null` for JSON-configured GUI hosts.
 */
export function buildAgentCliAddCommand(
  agentId: KnownAgentId | string,
  options: CliContentOptions = {},
): string | null {
  const spec = buildLocalCliCommandSpec(options)
  const id = String(agentId).trim().toLowerCase()

  if (id === 'claude-code') {
    const envFlag = spec.mcpEnv?.ELECTRON_RUN_AS_NODE
      ? ` -e ELECTRON_RUN_AS_NODE=${spec.mcpEnv.ELECTRON_RUN_AS_NODE}`
      : ''
    return `claude mcp add --transport stdio${envFlag} duckmap -- ${spec.mcpShellInvocation}`
  }

  if (id === 'codex') {
    const envFlag = spec.mcpEnv?.ELECTRON_RUN_AS_NODE
      ? ` --env ELECTRON_RUN_AS_NODE=${spec.mcpEnv.ELECTRON_RUN_AS_NODE}`
      : ''
    return `codex mcp add duckmap${envFlag} -- ${spec.mcpShellInvocation}`
  }

  if (id === 'duckmap-cli') {
    if (spec.usingDesktopFallback && spec.platform === 'win32') {
      return `set ELECTRON_RUN_AS_NODE=1 && ${buildCliQuickCommand(options.sessionId, spec.cliShellPrefix)}`
    }
    return buildCliQuickCommand(options.sessionId, spec.cliShellPrefix)
  }

  return null
}

/**
 * Build a ready-to-paste `mcpServers` JSON snippet for Cursor, Claude Desktop, Cherry Studio, or any MCP host.
 * On Windows Desktop without CLI wrapper installed, emits `command: <DuckMap.exe>` + `env: { ELECTRON_RUN_AS_NODE: "1" }`
 * + `args: [<unpacked>\dist\duckmap-cli.js, "mcp", "--profile", "lite"]`.
 */
export function buildAgentMcpJsonSnippet(options: CliContentOptions = {}): string {
  const spec = buildLocalCliCommandSpec(options)
  const serverEntry: {
    command: string
    args: string[]
    env?: Record<string, string>
  } = {
    command: spec.mcpCommand,
    args: [...spec.mcpArgs],
  }
  if (spec.mcpEnv && Object.keys(spec.mcpEnv).length > 0) {
    serverEntry.env = { ...spec.mcpEnv }
  }
  return JSON.stringify(
    {
      mcpServers: {
        duckmap: serverEntry,
      },
    },
    null,
    2,
  )
}

/**
 * Build a concise chat prompt to paste directly into a terminal/IDE AI Agent conversation
 * so it can immediately collaborate on the live DuckMap workspace and canvas without restarting.
 */
export function buildAgentChatPrompt(options: CliContentOptions = {}): string {
  const spec = buildLocalCliCommandSpec(options)
  const locale: WebgisLocale = options.locale === 'en' ? 'en' : 'zh'
  const safeSession = options.sessionId?.trim() && isSafeSessionToken(options.sessionId.trim())
    ? options.sessionId.trim()
    : null
  const safeWorkDir = sanitizePathValue(options.workDir)

  const cmd = spec.cliShellPrefix
  const winEnvNoteZh = spec.usingDesktopFallback && spec.platform === 'win32'
    ? '（Windows 终端执行前先设环境变量 `ELECTRON_RUN_AS_NODE=1`）'
    : ''
  const winEnvNoteEn = spec.usingDesktopFallback && spec.platform === 'win32'
    ? ' (set `ELECTRON_RUN_AS_NODE=1` in your shell first on Windows)'
    : ''

  const openCmd = buildCliQuickCommand(safeSession, cmd)

  if (locale === 'en') {
    const lines = [
      `DuckMap is running on this machine. Use the local command \`${cmd}\` to collaborate with the live map workbench${winEnvNoteEn}:`,
    ]
    if (safeWorkDir) lines.push(`- Workspace directory: ${safeWorkDir}`)
    if (safeSession) lines.push(`- Active map session: ${safeSession}`)
    lines.push(
      '',
      'Common commands:',
      `- Inspect live canvas & layers: \`${openCmd}\``,
      `- Inspect local data (read-only): \`${cmd} inspect ./data.csv\` (add \`--layers\` for multi-layer spatial files)`,
      `- Load layer / run spatial SQL: \`${cmd} load <file>\`, \`${cmd} sql "SELECT ... FROM __layer__" --layer <id>\``,
      `- Export open formats: \`${cmd} export csv|geojson --layer <id>\` or \`${cmd} export dmap|dmapkg\``,
      '- Compute totals in DuckDB SQL rather than estimating from sample rows; source files stay read-only and projects save under `<workspace>/maps/`.',
    )
    return lines.join('\n')
  }

  const lines = [
    `本机已运行 DuckMap，请使用本地命令 \`${cmd}\` 与当前地图工作台联动${winEnvNoteZh}：`,
  ]
  if (safeWorkDir) lines.push(`- 工作目录：${safeWorkDir}`)
  if (safeSession) lines.push(`- 当前画布会话：${safeSession}`)
  lines.push(
    '',
    '常用命令：',
    `- 查看当前画布与图层：\`${openCmd}\``,
    `- 只读探查数据：\`${cmd} inspect ./data.csv\`（多图层文件加 \`--layers\`）`,
    `- 加载图层 / 执行空间 SQL：\`${cmd} load <file>\`、\`${cmd} sql "SELECT ... FROM __layer__" --layer <id>\``,
    `- 导出开放格式：\`${cmd} export csv|geojson --layer <id>\` 或 \`${cmd} export dmap|dmapkg\``,
    '- 汇总指标一律用 DuckDB SQL 计算，不从抽样行估算；原始文件默认只读，工程保存在工作目录 `maps/` 下。',
  )
  return lines.join('\n')
}
