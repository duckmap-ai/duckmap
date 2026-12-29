/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 三端「本机 Agent 接入控制台」入口位置策略（纯函数，零 React / DOM / Node 依赖）：
 * - DSH 插件端（任一侧为 'dsh'）→ 'hidden'（绝对隐藏，严防混用 duckmap-mcp）；
 * - Desktop 独立端（clientHostKind === 'desktop'）→ 'topbar-primary'（即使复用外部 MCP Daemon 也保持顶栏主入口）；
 * - MCP 浏览器工作台 / 受控会话 / standalone → 'settings-low-freq'（顶栏彻底清空，仅设置抽屉顶部保留低频入口）。
 */
import type { ClientHostKind } from './bridge/types.js'

export type AgentEntryPlacement = 'topbar-primary' | 'settings-low-freq' | 'hidden'

export interface AgentEntryPolicyInput {
  clientHostKind: ClientHostKind | string | null | undefined
  serverHostKind?: string | null
  sessionManaged?: boolean
}

function normalizeHostKind(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : ''
}

/**
 * 判定当前宿主应将「本机 Agent 接入控制台」入口放置于何处。
 */
export function resolveAgentEntryPlacement(input: AgentEntryPolicyInput): AgentEntryPlacement {
  const client = normalizeHostKind(input.clientHostKind)
  const server = normalizeHostKind(input.serverHostKind)

  // 1. DSH 插件版：绝对隐藏（任何情况下禁混用 duckmap-mcp）
  if (client === 'dsh' || server === 'dsh') {
    return 'hidden'
  }

  // 2. Desktop 独立端：即使复用外部 MCP Daemon，Electron 窗口仍保持顶栏主入口
  if (client === 'desktop') {
    return 'topbar-primary'
  }

  // 3. MCP 浏览器工作台 / 受控多会话 / standalone：撤出顶栏，仅在设置抽屉顶部保留 1 行紧凑低频入口
  if (client === 'mcp' || server === 'mcp' || input.sessionManaged) {
    return 'settings-low-freq'
  }

  return 'settings-low-freq'
}
