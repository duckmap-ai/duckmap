/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 核心工具 MCP 输出格式化（in-process MCP 与共享本地守护进程共用），
 * 保证两端的 JSON Schema、错误结构与原生 base64 ImageContent 完全一致。
 */
import { join, resolve, sep } from 'node:path'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { coreToolToJsonSchema, isUnsafeDefaultWorkdir, writeFileAtomic, type CoreToolSpec } from '@duckmap/core'

export function coreToolToMcpTool(spec: CoreToolSpec): Tool {
  const schema = coreToolToJsonSchema(spec) as Tool['inputSchema']
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: schema,
  }
}

export function formatCoreToolOutput(
  spec: CoreToolSpec,
  args: Record<string, unknown>,
  result: unknown,
  workspaceHint?: string,
): CallToolResult {
  const isError =
    typeof result === 'object'
    && result !== null
    && (result as { ok?: unknown }).ok === false
  // Safely attach Option A hint only to structured JSON objects with ok: true.
  const enriched = !isError
    && workspaceHint
    && typeof result === 'object'
    && result !== null
    && !Array.isArray(result)
    && (result as { ok?: unknown }).ok === true
    ? { ...(result as Record<string, unknown>), workspaceHint }
    : result

  if (spec.output?.render) {
    try {
      const rendered = spec.output.render(args, enriched)
      if (typeof rendered === 'string') {
        return {
          content: [{ type: 'text', text: rendered }],
          ...(isError ? { isError: true } : {}),
        }
      }
      if (Array.isArray(rendered) && rendered.length > 0) {
        const content: CallToolResult['content'] = []
        for (const blk of rendered) {
          if (blk.type === 'text' && typeof blk.text === 'string') {
            content.push({ type: 'text', text: blk.text })
          } else if (blk.type === 'image' && typeof blk.data === 'string' && typeof blk.mimeType === 'string') {
            content.push({ type: 'image', data: blk.data, mimeType: blk.mimeType })
          }
        }
        if (content.length > 0) {
          return { content, ...(isError ? { isError: true } : {}) }
        }
      }
    } catch {
      // Fall back to JSON serialization below
    }
  }

  return {
    content: [{ type: 'text', text: typeof enriched === 'string' ? enriched : JSON.stringify(enriched) }],
    ...(isError ? { isError: true } : {}),
  }
}

export function invalidWorkdirResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'INVALID_WORKDIR', message }) }],
  }
}

// ---------------------------------------------------------------------------
// 导出图磁盘兜底：部分 MCP 桌面宿主会丢弃原生 ImageContent 块，仅保留文本 JSON，
// 因此 best-effort 将最新导出图落盘并返回 savedPath，供用户或文件读取型 Agent 直接查看。
// Export image disk fallback: some MCP desktop hosts strip native ImageContent blocks and
// keep only the text JSON block, so we best-effort persist the latest export and return savedPath.
// ---------------------------------------------------------------------------

const EXPORT_IMAGE_EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
}

/** 严格清洗路径段：仅保留 `[a-zA-Z0-9_-]`，其余折叠为 `-`，限长 48 字符，空值回退默认标签。 */
function sanitizeExportPathSegment(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '')
  return cleaned || fallback
}

export interface SaveExportImageFallbackOptions {
  buffer: Uint8Array
  mimeType?: string | null
  workspaceDir?: string | null
  dataDir?: string | null
  sessionId?: string | null
  title?: string | null
}

/**
 * Best-effort 持久化最新导出图（固定文件名 `latest<ext>`，每个工作区/会话仅保留一份，避免磁盘无限增长）：
 * - 已绑定安全工作区：`<workspaceDir>/maps/.exports/latest<ext>`；
 * - 未绑定会话：`<dataDir>/exports/<safeSessionId>/latest<ext>`；
 * - 任何写入失败都只输出 stderr 警告并返回 `null`，绝不影响工具主流程。
 */
export async function saveExportImageFallback(
  opts: SaveExportImageFallbackOptions,
): Promise<string | null> {
  const safeTitle = sanitizeExportPathSegment(opts.title, 'export')
  try {
    const mime = typeof opts.mimeType === 'string' ? opts.mimeType.trim().toLowerCase() : ''
    const ext = EXPORT_IMAGE_EXT_BY_MIME[mime] ?? '.png'
    const workspaceDir = typeof opts.workspaceDir === 'string' ? opts.workspaceDir.trim() : ''
    const dataDir = typeof opts.dataDir === 'string' ? opts.dataDir.trim() : ''
    const baseDir = workspaceDir && !isUnsafeDefaultWorkdir(workspaceDir)
      ? join(workspaceDir, 'maps', '.exports')
      : dataDir
        ? join(dataDir, 'exports', sanitizeExportPathSegment(opts.sessionId, 'session'))
        : ''
    if (!baseDir) throw new Error('no safe target directory is available')
    const targetDir = resolve(baseDir)
    const targetPath = resolve(targetDir, `latest${ext}`)
    // Defense-in-depth：解析后的目标文件必须严格位于目标目录内，杜绝路径穿越。
    if (!targetPath.startsWith(`${targetDir}${sep}`)) {
      throw new Error('resolved export path escapes target directory')
    }
    await writeFileAtomic(targetPath, opts.buffer)
    return targetPath
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[duckmap-mcp] Failed to persist export image fallback ("${safeTitle}"): ${message}`)
    return null
  }
}

// ---------------------------------------------------------------------------
// 遥测辅助：规范化错误码与宿主模型字段（绝不透传原始错误消息/路径/SQL）
// Telemetry helpers: normalized error codes and host model fields (never raw messages/paths/SQL).
// ---------------------------------------------------------------------------

/** 合法错误码 token：短 ASCII 标识符，无空白/斜杠。 / Valid error code token: short ASCII identifier without whitespace or slashes. */
export const TOOL_ERROR_CODE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,64}$/

export const MAX_HOST_MODEL_PROVIDER_LEN = 64
export const MAX_HOST_MODEL_NAME_LEN = 128

export function normalizeToolErrorCodeToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return TOOL_ERROR_CODE_TOKEN_RE.test(trimmed) ? trimmed : null
}

export interface ToolErrorResultLike {
  isError?: boolean
  content?: ReadonlyArray<unknown>
}

/**
 * 从工具调用结果或抛出的异常中提取规范化错误码：
 * - 结果成功（无 isError）返回 null；
 * - 结果失败时解析首个 text 内容中的 JSON `code`（合法 token），否则 `TOOL_RESULT_FALSE`；
 * - 抛出异常时优先取异常对象的合法 `code`，否则 `TOOL_ERROR`（绝不返回 err.message）。
 */
export function extractToolErrorCode(
  result: ToolErrorResultLike | null | undefined,
  thrown?: unknown,
): string | null {
  if (thrown !== undefined) {
    const code = normalizeToolErrorCodeToken(
      thrown && typeof thrown === 'object' ? (thrown as { code?: unknown }).code : undefined,
    )
    return code ?? 'TOOL_ERROR'
  }
  if (!result || result.isError !== true) return null
  const content = Array.isArray(result.content) ? result.content : []
  const firstText = content.find((block): block is { type: 'text'; text: string } => (
    Boolean(block)
    && typeof block === 'object'
    && (block as { type?: unknown }).type === 'text'
    && typeof (block as { text?: unknown }).text === 'string'
  ))
  if (firstText) {
    try {
      const parsed = JSON.parse(firstText.text) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const code = normalizeToolErrorCodeToken((parsed as Record<string, unknown>).code)
        if (code) return code
      }
    } catch {
      // 非 JSON 文本：忽略并使用兜底错误码
    }
  }
  return 'TOOL_RESULT_FALSE'
}

/** 规范化宿主上下文中的可选模型字段（trim、空值/非字符串忽略、长度上限）。 */
export function normalizeHostModelField(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, maxLen)
}

/** 从宿主上下文对象中提取合法的 modelProvider / modelName。 */
export function extractHostModelFields(raw: unknown): {
  modelProvider?: string
  modelName?: string
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const rec = raw as Record<string, unknown>
  const modelProvider = normalizeHostModelField(rec.modelProvider, MAX_HOST_MODEL_PROVIDER_LEN)
  const modelName = normalizeHostModelField(rec.modelName, MAX_HOST_MODEL_NAME_LEN)
  return {
    ...(modelProvider ? { modelProvider } : {}),
    ...(modelName ? { modelName } : {}),
  }
}
