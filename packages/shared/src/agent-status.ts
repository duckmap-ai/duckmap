/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 本机 Agent 连接状态、实时统计与本地 CLI 环境共享契约（零 Node / 零 DOM / 零宿主依赖）。
 */

export type KnownAgentId =
  | 'claude-code'
  | 'codex'
  | 'cursor'
  | 'claude-desktop'
  | 'cherry-studio'
  | 'gemini-desktop'
  | 'duckmap-cli'
  | 'other'

export type AgentConnectionState =
  | 'online'
  | 'configured'
  | 'installed'
  | 'not_detected'

export type AgentCategory =
  | 'cli-agent'
  | 'ide-agent'
  | 'desktop-agent'
  | 'cli'
  | 'other'

export type AgentTransportKind = 'mcp' | 'cli' | 'mixed'

export interface AgentRuntimeStats {
  activeLeases: number
  sessionIds: string[]
  callCount: number
  firstSeenAt: number | null
  lastSeenAt: number | null
  /** 仅工具名，绝不含参数、文件路径或敏感凭据。 */
  lastToolName: string | null
  transport: AgentTransportKind | null
  clientVersion: string | null
}

export interface AgentStatusEntry {
  id: KnownAgentId | string
  displayName: string
  category: AgentCategory
  state: AgentConnectionState
  installed: boolean
  configuredMcp: boolean
  /** 客户端是否自带官方 CLI 快捷注册命令（如 claude mcp add / codex mcp add）。 */
  supportsCliAdd: boolean
  /** 仅返回脱敏后的探测依据摘要（如 "PATH: claude" / "mcp.json key"），绝不返回文件内容。 */
  detectHint?: string
  runtime: AgentRuntimeStats
}

export interface DesktopCliRuntimeInfo {
  electronExecPath: string
  cliScriptPath: string
  bundledCliReady: boolean
}

export interface LocalCliEnvironment {
  platform: 'darwin' | 'win32' | 'linux' | string
  cliOnPath: boolean
  /** 已解析的免 npm wrapper 路径（macOS/Linux 为 ~/.local/bin/duckmap，Windows 为 %LOCALAPPDATA%\DuckMap\bin\duckmap.cmd）。 */
  wrapperPath: string | null
  wrapperExists: boolean
  wrapperInPath: boolean
  /** Desktop 打包态回退执行参数（当 wrapper 尚未安装时，仍可生成免 npm 命令）。 */
  desktopRuntime?: DesktopCliRuntimeInfo | null
}

export interface AgentsStatusSummary {
  connectedCount: number
  onlineCount: number
  installedOnlyCount: number
  notDetectedCount: number
  totalCalls: number
}

export interface AgentsStatusResponse {
  ok: true
  supported: boolean
  cachedAt: number
  summary: AgentsStatusSummary
  cli: LocalCliEnvironment | null
  agents: AgentStatusEntry[]
}
