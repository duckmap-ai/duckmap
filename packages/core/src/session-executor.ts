/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 会话计算执行面抽象（SessionExecutor）。
 * 控制面（HTTP / Daemon / MCP 桥接）通过本接口按 sessionId 分发请求与工具调用，
 * 使单进程默认模式（InProcessExecutor）与未来多实例子进程模式（SubprocessWorkerExecutor）共享同一套路由与协议契约。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CoreToolRegistrar } from './runtime/core-tool.js'
import type { SessionComputeMode, SessionRegistry } from './session-registry.js'

export interface SessionToolExecutionResult {
  found: boolean
  result?: unknown
}

export interface SessionExecutorInfo {
  workerId: string
  computeMode: SessionComputeMode
  kind: 'in-process' | 'subprocess'
}

export interface SessionExecutor {
  readonly kind: 'in-process' | 'subprocess'
  readonly workerId: string
  /** 返回负责承载指定会话的计算实例标识（单进程模式为当前 instanceId；多实例模式为子 Worker 标识）。 */
  resolveWorkerId(sessionId?: string): string
  /** 返回指定会话当前所处的执行面摘要（workerId / computeMode / kind）。 */
  getSessionExecutorInfo(sessionId?: string): SessionExecutorInfo
  /** 通过执行面分发标准 WebGIS HTTP 请求。 */
  dispatchHttp(req: IncomingMessage, res: ServerResponse): Promise<void>
  /** 通过执行面在指定会话上下文中执行已注册跨宿主工具。 */
  executeTool(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: { locale?: 'zh' | 'en' },
  ): Promise<SessionToolExecutionResult>
}

export interface InProcessExecutorDeps {
  readonly instanceId: string
  readonly sessionRegistry: SessionRegistry
  readonly tools: CoreToolRegistrar
  readonly handleHttpRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

/**
 * 默认零开销单进程执行面：直接委托给进程内 DuckMapApp。
 */
export class InProcessExecutor implements SessionExecutor {
  readonly kind = 'in-process' as const
  readonly workerId: string
  private readonly deps: InProcessExecutorDeps

  constructor(deps: InProcessExecutorDeps) {
    this.deps = deps
    this.workerId = deps.instanceId
  }

  resolveWorkerId(sessionId?: string): string {
    const rec = sessionId ? this.deps.sessionRegistry.get(sessionId) : undefined
    return rec?.workerId ?? this.workerId
  }

  getSessionExecutorInfo(sessionId?: string): SessionExecutorInfo {
    const rec = sessionId ? this.deps.sessionRegistry.get(sessionId) : undefined
    return {
      workerId: rec?.workerId ?? this.workerId,
      computeMode: rec?.computeMode ?? 'shared',
      kind: this.kind,
    }
  }

  async dispatchHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.deps.handleHttpRequest(req, res)
  }

  async executeTool(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: { locale?: 'zh' | 'en' },
  ): Promise<SessionToolExecutionResult> {
    const tool = this.deps.tools.get(toolName)
    if (!tool) return { found: false }
    const result = await tool.execute(args, {
      agent: { id: sessionId },
      ...(opts?.locale ? { locale: opts.locale } : {}),
    })
    return { found: true, result }
  }
}
