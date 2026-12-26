/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 输入框草稿预填桥接：
 * - 通过 `ctx.get('conversation')?.input` 与 `ctx.get('sessions')` 写入会话草稿（不自动发送）；
 * - 注册到 `@duckmap/web-ui/composer-prefill` 的 `globalThis` 单例，使 Shell 与全部懒 chunk 共享同一处理器。
 */
import { registerComposerPrefillHandler } from '@duckmap/web-ui/composer-prefill'

export interface DshComposerContextLike {
  get?: (name: string) => unknown
  [key: string]: unknown
}

interface DraftInitializationOptions {
  prompt?: string
  whenDraftExists?: 'replace' | 'append' | 'keep'
}

interface InputTargetLike {
  setDraft?: (text: string) => void
  state?: { get?: () => { draft?: unknown } | undefined }
}

interface ConversationInputLike {
  for?: (actx: unknown) => InputTargetLike
  requestDraftInitialization?: (binding: unknown, options: DraftInitializationOptions) => unknown
}

interface SessionsLike {
  scope?: (id: string) => unknown
  binding?: (id: string) => unknown
}

function readOptionalService(ctx: DshComposerContextLike, key: string): unknown {
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get(key)
      if (viaGet !== undefined && viaGet !== null) return viaGet
    }
  } catch {
    // Cordis guard fallback
  }
  return ctx[key]
}

/** 构造 DSH 草稿预填处理器函数（可供单测直接调用）。 */
export function createDshComposerPrefillHandler(
  ctx: DshComposerContextLike,
): (sessionId: string | undefined, text: string) => boolean {
  return (sessionId: string | undefined, text: string): boolean => {
    if (!text || text.trim() === '') return false
    const conv = readOptionalService(ctx, 'conversation') as { input?: ConversationInputLike } | undefined
    const input = conv?.input
    const sessions = readOptionalService(ctx, 'sessions') as SessionsLike | undefined
    if (!input) return false

    try {
      const actx = sessionId ? sessions?.scope?.(sessionId) : undefined
      if (actx && typeof input.for === 'function') {
        const target = input.for(actx)
        if (typeof target?.setDraft === 'function') {
          const current = typeof target.state?.get === 'function' ? target.state.get()?.draft : ''
          const draft = typeof current === 'string' ? current : ''
          if (draft.includes(text.trim())) return true
          const next = draft.trim() === '' ? text : `${draft.replace(/\s+$/, '')}\n\n${text}`
          target.setDraft(next)
          return true
        }
      }
      const binding = sessionId ? sessions?.binding?.(sessionId) : undefined
      if (binding && typeof input.requestDraftInitialization === 'function') {
        input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'append' })
        return true
      }
    } catch (err) {
      console.warn('[dsh-duckmap] composer prefill failed:', err)
    }
    return false
  }
}

/** 绑定 DSH 草稿预填到 `@duckmap/web-ui/composer-prefill` 全局单例，返回幂等清理函数。 */
export function bindDshComposerPrefill(ctx: DshComposerContextLike): () => void {
  const handler = createDshComposerPrefillHandler(ctx)
  registerComposerPrefillHandler(handler)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    registerComposerPrefillHandler(null)
  }
}
