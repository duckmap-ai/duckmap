/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主无关遥测钩子契约（TelemetryHostHooks）。
 * 将原 src/telemetry/context-resolver.ts 与 observers.ts 中的 DSH 宿主上下文探测抽离为纯接口，
 * 使核心遥测引擎（WAL / Sanitizer / Transport）可直接在 DSH、MCP 与 Electron Studio 间共享。
 */
import type { HostKind } from './host-runtime.js'

export interface TelemetryHostContext {
  readonly hostKind: HostKind
  readonly hostVersion?: string
  readonly pluginVersion: string
  readonly modelProvider?: string
  readonly modelName?: string
}

export interface TelemetryHostHooks {
  /** 解析当前会话的模型与宿主版本上下文（仅采集匿名型号名，禁止采集 PII/Prompt）。 */
  resolveContext(sessionId?: string): TelemetryHostContext
  /** 订阅宿主生命周期/工具调用事件并转发给 core 遥测引擎，返回清理函数。 */
  subscribe?(emit: (eventName: string, props?: Record<string, unknown>, sessionId?: string) => void): () => void
}

export function createNoopTelemetryHooks(
  hostKind: HostKind,
  pluginVersion: string,
): TelemetryHostHooks {
  return {
    resolveContext: () => ({ hostKind, pluginVersion }),
  }
}
