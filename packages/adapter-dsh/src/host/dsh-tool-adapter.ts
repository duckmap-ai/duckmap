/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * CoreToolSpec -> DSH defineTool 完整转换器（结构类型，零 @deepseek-ai/dsh-tools 编译期硬锁）。
 * 负责：
 * - 递归规范化 parameters 与 output.schema；
 * - 将 output.render 返回的 CoreToolOutputBlock（含 image 块）映射为 DSH ContentBlock
 *   （image -> `{ type: 'image', attachment }`）；
 * - 透传 timeoutMs、isConcurrencySafe 与 AbortSignal / agent / locale 执行上下文。
 */
import type {
  CoreToolExecContext,
  CoreToolOutputBlock,
  CoreToolParamSchema,
  CoreToolSpec,
} from '@duckmap/core'

export interface DshToolParamSchema {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'json'
  required?: boolean
  description?: string
  enum?: readonly (string | number | boolean)[]
  items?: DshToolParamSchema
  properties?: Record<string, DshToolParamSchema>
  additionalProperties?: boolean
}

export type DshContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: unknown }
  | { type: string; [key: string]: unknown }

export interface DshToolExecContextLike {
  locale?: 'zh' | 'en'
  agent?: {
    id?: string
    options?: {
      provider?: string
      model?: string
    }
  }
  signal?: AbortSignal
}

export interface DshToolDefinition<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
> {
  name: string
  description: string
  parameters: Record<string, DshToolParamSchema>
  output: {
    schema: Record<string, unknown>
    render: (args: TArgs, result: TResult) => DshContentBlock[]
  }
  timeoutMs?: number
  isConcurrencySafe?: (args: TArgs) => boolean
  execute: (args: TArgs, exec: DshToolExecContextLike) => Promise<TResult> | TResult
}

export type DshDefineToolFn = (def: DshToolDefinition<any, any>) => unknown

export interface DshToolAdapterOptions {
  /** 可选默认界面语言（当 DSH exec 未显式传递 locale 时作为兜底）。 */
  defaultLocale?: 'zh' | 'en'
  /** 可选自定义图片块附件解析器（默认优先读取 block.attachment，其次 block.source）。 */
  resolveImageAttachment?: (block: Extract<CoreToolOutputBlock, { type: 'image' }> & { attachment?: unknown }) => unknown
}

/** 递归规范化 CoreToolParamSchema 为 DSH defineTool 参数结构（去除 undefined 字段）。 */
export function normalizeDshParamSchema(param: CoreToolParamSchema): DshToolParamSchema {
  const out: DshToolParamSchema = {
    type: param.type,
  }
  if (param.required !== undefined) out.required = param.required
  if (param.description !== undefined) out.description = param.description
  if (param.enum !== undefined) out.enum = [...param.enum]
  if (param.type === 'array' && param.items) {
    out.items = normalizeDshParamSchema(param.items)
  }
  if (param.type === 'object' && param.properties) {
    const props: Record<string, DshToolParamSchema> = {}
    for (const [k, v] of Object.entries(param.properties)) {
      props[k] = normalizeDshParamSchema(v)
    }
    out.properties = props
    if (param.additionalProperties !== undefined) {
      out.additionalProperties = param.additionalProperties
    }
  }
  return out
}

/** 规范化工具参数表。 */
export function normalizeDshParameters(
  params?: Record<string, CoreToolParamSchema>,
): Record<string, DshToolParamSchema> {
  const out: Record<string, DshToolParamSchema> = {}
  if (!params) return out
  for (const [key, schema] of Object.entries(params)) {
    out[key] = normalizeDshParamSchema(schema)
  }
  return out
}

/** 规范化工具 output.schema（缺省回退 `{ type: 'json' }` 以满足 DSH defineTool 输出契约）。 */
export function normalizeDshOutputSchema(schema?: Record<string, unknown>): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Object.keys(schema).length === 0) {
    return { type: 'json' }
  }
  return { ...schema }
}

/** 将单个 CoreToolOutputBlock 转换为 DSH ContentBlock（核心：image 块映射为 `{ type: 'image', attachment }`）。 */
export function mapCoreOutputBlockToDsh(
  block: CoreToolOutputBlock,
  opts: DshToolAdapterOptions = {},
): DshContentBlock {
  if (block.type === 'text') {
    return { type: 'text', text: typeof block.text === 'string' ? block.text : String(block.text ?? '') }
  }
  if (block.type === 'image') {
    const imageBlock = block as Extract<CoreToolOutputBlock, { type: 'image' }> & { attachment?: unknown }
    const attachment = opts.resolveImageAttachment
      ? opts.resolveImageAttachment(imageBlock)
      : (imageBlock.attachment !== undefined
          ? imageBlock.attachment
          : imageBlock.source !== undefined
            ? imageBlock.source
            : imageBlock.data !== undefined
              ? { data: imageBlock.data, mediaType: imageBlock.mimeType ?? 'image/png' }
              : undefined)
    if (attachment !== undefined && attachment !== null) {
      return { type: 'image', attachment }
    }
    return { type: 'text', text: '[image unavailable]' }
  }
  const generic = block as { text?: unknown; [key: string]: unknown }
  if (typeof generic.text === 'string') {
    return { type: 'text', text: generic.text }
  }
  return { ...block }
}

/** 将 CoreToolSpec.output.render 的返回值（字符串或块数组）规范化为 DSH ContentBlock[]。 */
export function renderCoreToolOutputToDshBlocks(
  rendered: CoreToolOutputBlock[] | string | undefined,
  fallbackResult: unknown,
  opts: DshToolAdapterOptions = {},
): DshContentBlock[] {
  if (rendered === undefined) {
    const text = typeof fallbackResult === 'string' ? fallbackResult : JSON.stringify(fallbackResult)
    return [{ type: 'text', text: text ?? '' }]
  }
  if (typeof rendered === 'string') {
    return [{ type: 'text', text: rendered }]
  }
  if (Array.isArray(rendered)) {
    return rendered.map((block) => mapCoreOutputBlockToDsh(block, opts))
  }
  return [{ type: 'text', text: JSON.stringify(rendered) }]
}

/** 将 DSH 执行上下文桥接为宿主无关的 CoreToolExecContext。 */
function toCoreExecContext(
  exec: DshToolExecContextLike | undefined,
  defaultLocale?: 'zh' | 'en',
): CoreToolExecContext {
  const out: CoreToolExecContext = {}
  const locale = exec?.locale ?? defaultLocale
  if (locale) out.locale = locale
  if (exec?.agent) {
    out.agent = {
      ...(exec.agent.id !== undefined ? { id: String(exec.agent.id) } : {}),
      ...(exec.agent.options ? { options: { ...exec.agent.options } } : {}),
    }
  }
  if (exec?.signal) out.signal = exec.signal
  return out
}

/** 将 CoreToolSpec 转换为标准 DSH defineTool 定义对象。 */
export function convertCoreToolToDshDefinition<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
>(
  spec: CoreToolSpec<TArgs, TResult>,
  opts: DshToolAdapterOptions = {},
): DshToolDefinition<TArgs, TResult> {
  const def: DshToolDefinition<TArgs, TResult> = {
    name: spec.name,
    description: spec.description,
    parameters: normalizeDshParameters(spec.parameters),
    output: {
      schema: normalizeDshOutputSchema(spec.output?.schema),
      render(args: TArgs, result: TResult): DshContentBlock[] {
        const rendered = spec.output?.render ? spec.output.render(args, result) : undefined
        return renderCoreToolOutputToDshBlocks(rendered, result, opts)
      },
    },
    execute(args: TArgs, exec: DshToolExecContextLike): Promise<TResult> | TResult {
      return spec.execute(args, toCoreExecContext(exec, opts.defaultLocale))
    },
  }

  if (typeof spec.timeoutMs === 'number' && Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0) {
    def.timeoutMs = Math.round(spec.timeoutMs)
  }
  if (typeof spec.isConcurrencySafe === 'function') {
    def.isConcurrencySafe = (args: TArgs) => Boolean(spec.isConcurrencySafe!(args))
  }

  return def
}

export interface DshRegisteredToolDefinition<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
> {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: TArgs, result: TResult) => DshContentBlock[]
  }
  timeoutMs?: number
  isConcurrencySafe?: (args: TArgs) => boolean
  execute: (args: TArgs, exec: DshToolExecContextLike) => Promise<TResult> | TResult
}

const RAW_JSON_SCHEMA_ANNOTATION_KEYS = ['description', 'title', 'default', 'examples'] as const
const RAW_JSON_SCHEMA_SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])

function copySchemaAnnotations(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
): void {
  for (const key of RAW_JSON_SCHEMA_ANNOTATION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      target[key] = source[key]
    }
  }
}

/**
 * 将 DSH 工具作者 DSL 的值 Schema 编译为 `@deepseek-ai/dsh-tools`（0.3.x & 0.4.x）
 * `assertSupportedJsonSchema` 接受的标准受限 Raw JSON Schema：
 * - `type: 'json'` 编译为无约束的 annotation-only schema（`{}`）；
 * - `object.properties` 中每个子字段的 `required: true` 提升为父对象 `required: string[]`，并移除非法布尔 `required`；
 * - 递归处理嵌套 `object` / `array` / `oneOf` 与标量 `enum` / `const`。
 */
export function compileDshValueSchemaToJsonSchema(
  schema?: Record<string, unknown>,
): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return {}
  }

  const out: Record<string, unknown> = {}
  copySchemaAnnotations(schema, out)

  if (Array.isArray(schema.oneOf)) {
    out.oneOf = schema.oneOf.map((branch) =>
      compileDshValueSchemaToJsonSchema(branch as Record<string, unknown>),
    )
    return out
  }

  const rawType = schema.type
  if (rawType === undefined || rawType === 'json') {
    return out
  }

  if (rawType === 'object') {
    out.type = 'object'
    if (typeof schema.additionalProperties === 'boolean') {
      out.additionalProperties = schema.additionalProperties
    }
    const rawProps = schema.properties
    if (rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps)) {
      const compiledProps: Record<string, unknown> = {}
      const requiredSet = new Set<string>()
      if (Array.isArray(schema.required)) {
        for (const item of schema.required) {
          if (typeof item === 'string') requiredSet.add(item)
        }
      }
      for (const [key, propVal] of Object.entries(rawProps as Record<string, unknown>)) {
        const propObj =
          propVal && typeof propVal === 'object' && !Array.isArray(propVal)
            ? (propVal as Record<string, unknown>)
            : {}
        if (propObj.required === true) {
          requiredSet.add(key)
        }
        compiledProps[key] = compileDshValueSchemaToJsonSchema(propObj)
      }
      out.properties = compiledProps
      const required = [...requiredSet].filter((k) => Object.prototype.hasOwnProperty.call(compiledProps, k))
      if (required.length > 0) {
        out.required = required
      }
    }
    return out
  }

  if (rawType === 'array') {
    out.type = 'array'
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      out.items = compileDshValueSchemaToJsonSchema(schema.items as Record<string, unknown>)
    }
    return out
  }

  if (typeof rawType === 'string' && RAW_JSON_SCHEMA_SCALAR_TYPES.has(rawType)) {
    out.type = rawType
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      out.enum = [...schema.enum]
    }
    if (Object.prototype.hasOwnProperty.call(schema, 'const') && schema.const !== undefined) {
      out.const = schema.const
    }
    return out
  }

  // 兜底：未知类型退化为无约束 JSON Schema，避免注册期被 assertSupportedJsonSchema 拒收
  return out
}

/**
 * 将作者 DSL 参数映射（`Record<string, DshToolParamSchema>`）编译为标准对象根 Raw JSON Schema
 * （`{ type: 'object', properties: {...}, required?: [...] }`），对齐 `dsh-tools` `parameterSchemaSpecToJsonSchema`。
 */
export function compileDshParametersToJsonSchema(
  params?: Record<string, DshToolParamSchema>,
): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    for (const [key, schema] of Object.entries(params)) {
      if (schema && typeof schema === 'object' && schema.required === true) {
        required.push(key)
      }
      properties[key] = compileDshValueSchemaToJsonSchema(schema as unknown as Record<string, unknown>)
    }
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  }
}

/**
 * 将作者 DSL `DshToolDefinition` 编译为可直接传入 `ctx.tools.register(...)` 的注册就绪定义
 * （零 `@deepseek-ai/dsh-tools` 硬依赖，兼容 DSH 0.3.0-rc.5 与 0.4.0-rc.1 `assertToolDefinition`）。
 */
export function compileDshToolDefinition<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
>(def: DshToolDefinition<TArgs, TResult>): DshRegisteredToolDefinition<TArgs, TResult> {
  const compiled: DshRegisteredToolDefinition<TArgs, TResult> = {
    name: def.name,
    description: def.description,
    parameters: compileDshParametersToJsonSchema(def.parameters),
    output: {
      schema: compileDshValueSchemaToJsonSchema(def.output.schema),
      render: def.output.render,
    },
    execute: def.execute,
  }
  if (def.timeoutMs !== undefined) {
    compiled.timeoutMs = def.timeoutMs
  }
  if (def.isConcurrencySafe !== undefined) {
    compiled.isConcurrencySafe = def.isConcurrencySafe
  }
  return compiled
}

/** 将单个 CoreToolSpec 适配为 DSH 工具（传入宿主 defineTool 时交由宿主编译，未传入时本地编译为 Raw JSON Schema 注册形态）。 */
export function adaptCoreToolForDsh(
  spec: CoreToolSpec<any, any>,
  defineToolFn?: DshDefineToolFn,
  opts: DshToolAdapterOptions = {},
): unknown {
  const def = convertCoreToolToDshDefinition(spec, opts)
  return defineToolFn ? defineToolFn(def) : compileDshToolDefinition(def)
}

/** 构造可直接注入 `mountDuckMapOnDsh(..., { wrapTool })` 的工具包装器工厂。 */
export function createDshToolWrapper(
  defineToolFn?: DshDefineToolFn,
  opts: DshToolAdapterOptions = {},
): (spec: CoreToolSpec<any, any>) => unknown {
  return (spec) => adaptCoreToolForDsh(spec, defineToolFn, opts)
}
