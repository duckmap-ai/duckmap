/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * MCP 传输/重试级幂等去重缓存（IdempotencyCache）。
 *
 * 严格区分「协议重试去重」与「业务数据更新」：
 * - 仅当调用方在 `_meta.idempotencyKey` 或参数 `idempotencyKey` 显式提供键时生效，绝不按文件名静默吞掉用户更新的数据；
 * - 并发相同键命中在途 Promise（in-flight coalescing），避免网络抖动重试导致重复上图；
 * - 仅缓存成功结果（`isError !== true`），失败或异常不落缓存，允许立即重试；
 * - 有界 LRU + 短 TTL（默认 60s / 128 条），防内存无界增长。
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

export interface IdempotencyCacheOptions {
  ttlMs?: number
  maxEntries?: number
  now?: () => number
}

interface CompletedEntry {
  result: CallToolResult
  expiresAt: number
}

export class IdempotencyCache {
  private readonly completed = new Map<string, CompletedEntry>()
  private readonly inflight = new Map<string, Promise<CallToolResult>>()
  readonly ttlMs: number
  readonly maxEntries: number
  private readonly now: () => number

  constructor(opts: IdempotencyCacheOptions = {}) {
    this.ttlMs = Math.max(100, Math.floor(opts.ttlMs ?? 60_000))
    this.maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? 128))
    this.now = opts.now ?? (() => Date.now())
  }

  private prune(): void {
    const ts = this.now()
    for (const [k, entry] of this.completed.entries()) {
      if (entry.expiresAt <= ts) this.completed.delete(k)
    }
    while (this.completed.size > this.maxEntries) {
      const oldest = this.completed.keys().next().value
      if (oldest === undefined) break
      this.completed.delete(oldest)
    }
  }

  async run(
    key: string,
    fn: () => Promise<CallToolResult>,
  ): Promise<{ result: CallToolResult; deduped: boolean }> {
    this.prune()
    const cached = this.completed.get(key)
    if (cached && cached.expiresAt > this.now()) {
      // LRU refresh
      this.completed.delete(key)
      this.completed.set(key, cached)
      return { result: structuredClone(cached.result), deduped: true }
    }

    const pending = this.inflight.get(key)
    if (pending) {
      const result = await pending
      return { result: structuredClone(result), deduped: true }
    }

    const promise = fn()
      .then((res) => {
        if (res.isError !== true) {
          this.completed.set(key, {
            result: structuredClone(res),
            expiresAt: this.now() + this.ttlMs,
          })
          this.prune()
        }
        return res
      })
      .finally(() => {
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key)
        }
      })

    this.inflight.set(key, promise)
    const result = await promise
    return { result, deduped: false }
  }

  clear(): void {
    this.completed.clear()
    this.inflight.clear()
  }

  get size(): number {
    this.prune()
    return this.completed.size
  }
}

/**
 * 从 MCP CallTool 请求中提取可选 `idempotencyKey`：
 * 优先级：`request.params._meta.idempotencyKey` > `request.params.arguments.idempotencyKey`。
 * 同时返回剥离了传输级 `idempotencyKey` 后的业务参数副本，避免触发工具 schema 严格校验报错。
 */
export function extractIdempotencyKey(params: {
  _meta?: Record<string, unknown>
  arguments?: Record<string, unknown>
}): { key: string | null; cleanArgs: Record<string, unknown> } {
  const rawArgs = (params.arguments ?? {}) as Record<string, unknown>
  const metaKey = typeof params._meta?.idempotencyKey === 'string' ? params._meta.idempotencyKey.trim() : ''
  const argKey = typeof rawArgs.idempotencyKey === 'string' ? rawArgs.idempotencyKey.trim() : ''
  const rawKey = (metaKey || argKey).slice(0, 128)

  if (!('idempotencyKey' in rawArgs)) {
    return { key: rawKey || null, cleanArgs: rawArgs }
  }
  const cleanArgs: Record<string, unknown> = { ...rawArgs }
  delete cleanArgs.idempotencyKey
  return { key: rawKey || null, cleanArgs }
}
