/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主无关的声明式工具契约（CoreToolSpec & CoreToolRegistrar）。
 * 100% 兼容原有 50+ 个 `webgis_*` 工具的声明式参数格式，零 `@deepseek-ai/*` 依赖：
 * - 经 `coreToolToJsonSchema()` 自动导出标准 JSON Schema（直接服务 MCP Server / Studio Copilot）；
 * - 在 `adapter-dsh` 中零转换成本桥接至 DSH `defineTool`；
 * - 统一内置参数基础校验、超时/取消透传与按工具名调用能力。
 */
import type { HostRuntime } from './host-runtime.js'
import type { JsonValue } from './tool-def.js'

export interface CoreToolParamSchema {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'json'
  required?: boolean
  description?: string
  enum?: readonly (string | number | boolean)[]
  items?: CoreToolParamSchema
  properties?: Record<string, CoreToolParamSchema>
  additionalProperties?: boolean
}

export interface CoreToolExecContext {
  agent?: {
    id?: string
    options?: {
      provider?: string
      model?: string
    }
  }
  signal?: AbortSignal
}

export type CoreToolOutputBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source?: unknown; data?: string; mimeType?: string }
  | { type: string; text?: string; [key: string]: unknown }

export interface CoreToolSpec<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
> {
  readonly name: string
  readonly description: string
  readonly parameters?: Record<string, CoreToolParamSchema>
  readonly output?: {
    schema?: Record<string, unknown>
    render?: (args: TArgs, result: TResult) => CoreToolOutputBlock[] | string
  }
  readonly timeoutMs?: number
  readonly isConcurrencySafe?: (args: TArgs) => boolean
  execute(args: TArgs, exec: CoreToolExecContext): Promise<TResult> | TResult
}

/** 宿主无关的声明式工具定义包装器（替代 `@deepseek-ai/dsh-tools` 的 `defineTool`）。 */
export function defineCoreTool<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
>(spec: CoreToolSpec<TArgs, TResult>): CoreToolSpec<TArgs, TResult> {
  return spec
}

/** 将声明式参数字段递归转为标准 JSON Schema（供 MCP / OpenAI / Anthropic / Studio 消费）。 */
function paramToJsonSchema(p: CoreToolParamSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (p.type !== 'json') out.type = p.type
  if (p.description) out.description = p.description
  if (p.enum) out.enum = [...p.enum]
  if (p.type === 'array' && p.items) {
    out.items = paramToJsonSchema(p.items)
  }
  if (p.type === 'object' && p.properties) {
    const props: Record<string, unknown> = {}
    const req: string[] = []
    for (const [k, v] of Object.entries(p.properties)) {
      props[k] = paramToJsonSchema(v)
      if (v.required) req.push(k)
    }
    out.properties = props
    if (req.length > 0) out.required = req
    if (p.additionalProperties !== undefined) out.additionalProperties = p.additionalProperties
  }
  return out
}

export function coreToolToJsonSchema(tool: CoreToolSpec): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [k, v] of Object.entries(tool.parameters ?? {})) {
    properties[k] = paramToJsonSchema(v)
    if (v.required) required.push(k)
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  }
}

export interface CoreToolRegistrar {
  register(tool: CoreToolSpec<any, any>): void
  get(name: string): CoreToolSpec<any, any> | undefined
  has(name: string): boolean
  list(): CoreToolSpec<any, any>[]
  invoke(name: string, args: Record<string, unknown>, exec?: CoreToolExecContext): Promise<unknown>
}

export interface CoreToolExecutionObservation {
  name: string
  args: Record<string, unknown>
  exec: CoreToolExecContext
  durationMs: number
  result?: unknown
  error?: unknown
}

export interface CoreToolExecutionObserver {
  /** 工具执行完成（成功或抛错）后回调；支持异步（如保存消息侧车）。实现方应自行吞掉内部异常。 */
  afterExecute(info: CoreToolExecutionObservation): void | Promise<void>
}

export interface InMemoryCoreToolRegistrarOptions {
  observer?: CoreToolExecutionObserver
}

function wrapToolWithObserver(
  tool: CoreToolSpec<any, any>,
  observer: CoreToolExecutionObserver,
): CoreToolSpec<any, any> {
  const wrapped: CoreToolSpec<any, any> = {
    ...tool,
    async execute(args, exec) {
      const startedAt = performance.now()
      try {
        const result = await tool.execute(args, exec)
        try {
          await observer.afterExecute({ name: tool.name, args, exec, durationMs: performance.now() - startedAt, result })
        } catch {
          // 观察者异常绝不能影响工具结果
        }
        return result
      } catch (error) {
        try {
          await observer.afterExecute({ name: tool.name, args, exec, durationMs: performance.now() - startedAt, error })
        } catch {
          // ignore observer failure
        }
        throw error
      }
    },
  }
  return wrapped
}

export class InMemoryCoreToolRegistrar implements CoreToolRegistrar {
  private readonly map = new Map<string, CoreToolSpec<any, any>>()
  private readonly observer?: CoreToolExecutionObserver

  constructor(opts: InMemoryCoreToolRegistrarOptions = {}) {
    this.observer = opts.observer
  }

  register(tool: CoreToolSpec<any, any>): void {
    // 在注册时包装 execute：DSH 适配层直接调用 tool.execute，MCP 也直接调用 coreTool.execute，
    // 只有包装注册后的规格才能覆盖全部宿主（而非仅 tools.invoke）。
    this.map.set(tool.name, this.observer ? wrapToolWithObserver(tool, this.observer) : tool)
  }

  get(name: string): CoreToolSpec<any, any> | undefined {
    return this.map.get(name)
  }

  has(name: string): boolean {
    return this.map.has(name)
  }

  list(): CoreToolSpec<any, any>[] {
    return [...this.map.values()]
  }

  async invoke(
    name: string,
    args: Record<string, unknown>,
    exec: CoreToolExecContext = {},
  ): Promise<unknown> {
    const tool = this.map.get(name)
    if (!tool) throw new Error(`Unknown core tool: ${name}`)
    return await tool.execute(args, exec)
  }
}

export interface CoreToolHost {
  readonly tools: CoreToolRegistrar
  readonly runtime: HostRuntime
  /** 可选向宿主注入系统提示词片段（DSH 桥接到 ctx.systemPrompt；MCP/Studio 按需读取）。 */
  registerSystemPrompt?(id: string, prompt: string): void
}

export type { JsonValue }
