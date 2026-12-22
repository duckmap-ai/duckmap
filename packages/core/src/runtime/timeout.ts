/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主无关的截止时间与取消信号合并原语（替代 `@deepseek-ai/dsh-timeout` 的 `deadline` / `timeoutOf`）。
 * 将上游 AbortSignal 与本地超时融合成单一 AbortSignal，并用结构化 TimeoutReason 区分“本地超时”与“上游取消”。
 */

export interface TimeoutReason {
  readonly __duckmapTimeout: true
  readonly code: string
  readonly timeoutMs: number
}

export interface DeadlineHandle {
  readonly signal: AbortSignal
  dispose(): void
  [Symbol.dispose](): void
}

export function isTimeoutReason(reason: unknown): reason is TimeoutReason {
  return (
    typeof reason === 'object'
    && reason !== null
    && (reason as { __duckmapTimeout?: unknown }).__duckmapTimeout === true
  )
}

/** 若 signal 因本原语触发的本地超时而中止，返回对应的 TimeoutReason，否则返回 undefined。 */
export function timeoutOf(signal: AbortSignal | undefined, code?: string): TimeoutReason | undefined {
  if (!signal?.aborted) return undefined
  if (!isTimeoutReason(signal.reason)) return undefined
  if (code !== undefined && signal.reason.code !== code) return undefined
  return signal.reason
}

export function deadline(
  upstream: AbortSignal | undefined,
  timeoutMs: number,
  code: string,
): DeadlineHandle {
  const controller = new AbortController()
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const onUpstreamAbort = () => {
    if (disposed || controller.signal.aborted) return
    controller.abort(upstream?.reason)
  }

  if (upstream?.aborted) {
    controller.abort(upstream.reason)
  } else {
    upstream?.addEventListener('abort', onUpstreamAbort, { once: true })
    if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      timer = setTimeout(() => {
        if (disposed || controller.signal.aborted) return
        const reason: TimeoutReason = { __duckmapTimeout: true, code, timeoutMs }
        controller.abort(reason)
      }, timeoutMs)
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        ;(timer as { unref: () => void }).unref()
      }
    }
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    upstream?.removeEventListener('abort', onUpstreamAbort)
  }

  return {
    signal: controller.signal,
    dispose,
    [Symbol.dispose]: dispose,
  }
}
