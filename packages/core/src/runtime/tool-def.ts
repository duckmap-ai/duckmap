/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主无关工具契约（DuckToolDef & DuckToolRegistry）。
 * 使用标准 Zod Schema 替代 @deepseek-ai/schemastery 与 @deepseek-ai/dsh-tools：
 * - adapter-dsh：将 DuckToolDef[] 桥接注册为 DSH defineTool；
 * - adapter-mcp：将同一批 DuckToolDef[] 注册为 MCP Server Tools；
 * - apps/studio：直接提供给内置 Spatial Copilot Tool-Calling 运行时。
 */
import type { z } from 'zod'

/** 宿主无关的纯 JSON 值类型（替代 @deepseek-ai/dsh-util-values 的 JsonValue）。 */
export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonArray
export type JsonObject = { [key: string]: JsonValue | undefined }
export type JsonArray = JsonValue[]

export type DuckToolCategory =
  | 'layer'
  | 'geo'
  | 'stats'
  | 'duckdb'
  | 'db'
  | 'basemap'
  | 'export'
  | 'project'
  | 'sql-studio'
  | 'extension'

export interface DuckToolExecutionContext {
  sessionId?: string
  signal?: AbortSignal
  /** 可选进度上报（MCP notifications/progress 或桌面端进度条消费）。 */
  reportProgress?: (progress: number, total?: number, message?: string) => void
}

export interface DuckToolImageBlock {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  base64: string
  caption?: string
}

export interface DuckToolResult {
  ok: boolean
  data: Record<string, unknown>
  /** 给 LLM 阅读的精简结构化/自然语言摘要。 */
  summaryText: string
  /** 可选附带图片（地图截图、出版成图），各宿主按原生协议透传给模型。 */
  images?: DuckToolImageBlock[]
}

export interface DuckToolDef<TInput extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly name: string
  readonly category: DuckToolCategory
  readonly description: string
  readonly inputSchema: TInput
  readonly timeoutMs?: number
  readonly concurrencySafe?: boolean
  execute(input: z.infer<TInput>, ctx: DuckToolExecutionContext): Promise<DuckToolResult>
}

/** 类型安全的工具定义辅助函数。 */
export function defineDuckTool<TInput extends z.ZodTypeAny>(
  def: DuckToolDef<TInput>,
): DuckToolDef<TInput> {
  return def
}

/** 构造标准文本/JSON 工具返回。 */
export function toolOk(
  data: Record<string, unknown>,
  summaryText?: string,
  images?: DuckToolImageBlock[],
): DuckToolResult {
  return {
    ok: true,
    data,
    summaryText: summaryText ?? JSON.stringify({ ok: true, ...data }),
    ...(images && images.length > 0 ? { images } : {}),
  }
}

export function toolError(message: string, extra: Record<string, unknown> = {}): DuckToolResult {
  return {
    ok: false,
    data: { message, ...extra },
    summaryText: JSON.stringify({ ok: false, message, ...extra }),
  }
}

/** 内存工具注册表：收集 core 与所有已加载扩展提供的工具，供各宿主适配器消费。 */
export class DuckToolRegistry {
  private readonly tools = new Map<string, DuckToolDef>()

  register(tool: DuckToolDef): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Duplicate DuckMap tool registration: ${tool.name}`)
    }
    this.tools.set(tool.name, tool)
  }

  registerAll(tools: readonly DuckToolDef[]): void {
    for (const t of tools) this.register(t)
  }

  get(name: string): DuckToolDef | undefined {
    return this.tools.get(name)
  }

  has(name: string): boolean {
    return this.tools.has(name)
  }

  list(category?: DuckToolCategory): DuckToolDef[] {
    const all = [...this.tools.values()]
    return category ? all.filter((t) => t.category === category) : all
  }

  /** 校验入参并执行指定工具（供 MCP / Studio / 单元测试统一调用）。 */
  async invoke(
    name: string,
    rawArgs: unknown,
    ctx: DuckToolExecutionContext = {},
  ): Promise<DuckToolResult> {
    const tool = this.tools.get(name)
    if (!tool) return toolError(`Unknown tool: ${name}`)
    const parsed = tool.inputSchema.safeParse(rawArgs)
    if (!parsed.success) {
      return toolError(`Invalid arguments for ${name}: ${parsed.error.message}`, {
        issues: parsed.error.issues,
      })
    }
    return tool.execute(parsed.data, ctx)
  }
}
