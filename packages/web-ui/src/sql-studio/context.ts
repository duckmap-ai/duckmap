/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * SQL Console 请求上下文与来源字符串辅助：统一注入前端动作来源（view / docPath / cellId / cardId）。
 * Shared helpers for Studio request context and privacy-safe origin strings.
 */
import type { StudioRequestContext, StudioViewKind } from './types.js'

export function makeStudioContext(
  view: StudioViewKind,
  opts: { docPath?: string; cellId?: string; cardId?: string } = {},
): StudioRequestContext {
  return {
    view,
    ...(opts.docPath ? { docPath: opts.docPath } : {}),
    ...(opts.cellId ? { cellId: opts.cellId } : {}),
    ...(opts.cardId ? { cardId: opts.cardId } : {}),
  }
}

/** 生成消息中心 origin 字符串（与 core readStudioContext 格式一致：view[:basename][#cellId|#cardId]）。 */
export function studioContextOrigin(ctx?: StudioRequestContext): string | undefined {
  if (!ctx) return undefined
  const base = ctx.docPath ? ctx.docPath.split(/[\\/]/).filter(Boolean).pop() : undefined
  let origin = base ? `${ctx.view}:${base}` : ctx.view
  if (ctx.cellId) origin += `#${ctx.cellId}`
  else if (ctx.cardId) origin += `#${ctx.cardId}`
  return origin.slice(0, 60)
}
