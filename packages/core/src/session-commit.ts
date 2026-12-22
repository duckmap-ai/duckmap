/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 单会话内并发提交短锁（SessionCommitQueue）与细粒度乐观锁（layersRev / expectedRev）。
 *
 * 设计铁律（面向生产 SLA）：
 * 1. **计算与提交分离**：CSV/SHP 解析、DuckDB 建表/聚合、Turf 拓扑计算等长耗时任务绝不进入本队列；
 *    仅毫秒级的 `state.layers / state.layerGroups / state.basemap` 内存状态提交进入队列，避免队头阻塞。
 * 2. **有界背压**：支持 `maxQueueDepth`（默认 64）与 `queueTimeoutMs`（默认 10s，自入队起算），
 *    超限立即返回结构化 503，防止慢提交堆积打满内存。
 * 3. **细粒度乐观版本**：`layersRev` 仅跟踪结构化状态变更，避开 `viewport` / `lastClientPollAt` 高频瞬态字段，
 *    避免用户平移地图触发 409 误冲突。
 */
import type { WebgisState } from './session-state.js'

export const DEFAULT_COMMIT_QUEUE_MAX_DEPTH = 64
export const DEFAULT_COMMIT_QUEUE_TIMEOUT_MS = 10_000

export type CommitQueueErrorCode =
  | 'COMMIT_QUEUE_FULL'
  | 'COMMIT_QUEUE_TIMEOUT'
  | 'COMMIT_QUEUE_DISPOSED'

export class CommitQueueError extends Error {
  readonly code: CommitQueueErrorCode
  readonly status = 503

  constructor(code: CommitQueueErrorCode, message: string) {
    super(message)
    this.name = 'CommitQueueError'
    this.code = code
  }
}

export class RevisionConflictError extends Error {
  readonly code = 'REV_CONFLICT' as const
  readonly status = 409
  readonly expectedRev: number
  readonly currentRev: number

  constructor(expectedRev: number, currentRev: number, message = '图层状态已被其他操作更新，请同步最新版本') {
    super(message)
    this.name = 'RevisionConflictError'
    this.expectedRev = expectedRev
    this.currentRev = currentRev
  }
}

export interface SessionCommitQueueOptions {
  /** 单会话允许的最大挂起（含运行中）提交数；默认 64。 */
  maxQueueDepth?: number
  /** 等待获取提交短锁的默认超时时间（ms，自入队起算）；默认 10000ms。 */
  queueTimeoutMs?: number
}

interface QueueWaiter {
  resolve: () => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout> | null
  settled: boolean
}

interface SessionBucket {
  running: boolean
  waiters: QueueWaiter[]
}

function normalizeSessionKey(sessionId: string | null | undefined): string {
  const s = typeof sessionId === 'string' ? sessionId.trim() : ''
  return s || 'anon'
}

export class SessionCommitQueue {
  private readonly buckets = new Map<string, SessionBucket>()
  readonly maxQueueDepth: number
  readonly queueTimeoutMs: number

  constructor(opts: SessionCommitQueueOptions = {}) {
    this.maxQueueDepth = Math.max(1, Math.floor(opts.maxQueueDepth ?? DEFAULT_COMMIT_QUEUE_MAX_DEPTH))
    this.queueTimeoutMs = Math.max(50, Math.floor(opts.queueTimeoutMs ?? DEFAULT_COMMIT_QUEUE_TIMEOUT_MS))
  }

  /** 在指定会话的提交短锁内串行执行状态变更；不同会话完全并行互不阻塞。 */
  async run<T>(
    sessionId: string | null | undefined,
    fn: () => T | Promise<T>,
    opts: { timeoutMs?: number } = {},
  ): Promise<T> {
    const key = normalizeSessionKey(sessionId)
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { running: false, waiters: [] }
      this.buckets.set(key, bucket)
    }

    const totalPending = (bucket.running ? 1 : 0) + bucket.waiters.length
    if (totalPending >= this.maxQueueDepth) {
      throw new CommitQueueError(
        'COMMIT_QUEUE_FULL',
        `当前会话并发写操作过多（队列上限 ${this.maxQueueDepth}），请稍后重试`,
      )
    }

    if (bucket.running) {
      const waitTimeoutMs = Math.max(10, Math.floor(opts.timeoutMs ?? this.queueTimeoutMs))
      await new Promise<void>((resolve, reject) => {
        const waiter: QueueWaiter = {
          resolve: () => {
            if (waiter.settled) return
            waiter.settled = true
            if (waiter.timer) clearTimeout(waiter.timer)
            resolve()
          },
          reject: (err: Error) => {
            if (waiter.settled) return
            waiter.settled = true
            if (waiter.timer) clearTimeout(waiter.timer)
            reject(err)
          },
          timer: null,
          settled: false,
        }
        waiter.timer = setTimeout(() => {
          const idx = bucket!.waiters.indexOf(waiter)
          if (idx >= 0) bucket!.waiters.splice(idx, 1)
          waiter.reject(
            new CommitQueueError(
              'COMMIT_QUEUE_TIMEOUT',
              `等待会话状态提交超时（>${waitTimeoutMs}ms），请稍后重试`,
            ),
          )
          if (!bucket!.running && bucket!.waiters.length === 0) {
            this.buckets.delete(key)
          }
        }, waitTimeoutMs)
        waiter.timer.unref?.()
        bucket!.waiters.push(waiter)
      })
    } else {
      bucket.running = true
    }

    try {
      return await fn()
    } finally {
      this.release(key, bucket)
    }
  }

  private release(key: string, bucket: SessionBucket): void {
    while (bucket.waiters.length > 0) {
      const next = bucket.waiters.shift()!
      if (!next.settled) {
        next.resolve()
        return
      }
    }
    bucket.running = false
    if (this.buckets.get(key) === bucket) {
      this.buckets.delete(key)
    }
  }

  /** 会话销毁时拒绝该会话所有排队等待的提交，避免 Promise 永久挂起。 */
  disposeSession(sessionId: string | null | undefined): void {
    const key = normalizeSessionKey(sessionId)
    const bucket = this.buckets.get(key)
    if (!bucket) return
    const waiters = bucket.waiters.splice(0)
    for (const w of waiters) {
      w.reject(new CommitQueueError('COMMIT_QUEUE_DISPOSED', '会话已关闭，取消等待中的状态提交'))
    }
    if (!bucket.running) {
      this.buckets.delete(key)
    }
  }

  /** 进程关闭时清空所有会话的排队提交。 */
  disposeAll(): void {
    for (const key of [...this.buckets.keys()]) {
      this.disposeSession(key)
    }
  }

  /** 诊断统计：返回指定会话或全进程当前活跃与排队提交数。 */
  stats(sessionId?: string | null): { active: number; queued: number } {
    if (sessionId !== undefined) {
      const b = this.buckets.get(normalizeSessionKey(sessionId))
      return { active: b?.running ? 1 : 0, queued: b?.waiters.length ?? 0 }
    }
    let active = 0
    let queued = 0
    for (const b of this.buckets.values()) {
      if (b.running) active += 1
      queued += b.waiters.length
    }
    return { active, queued }
  }
}

/** 解析可选乐观锁期望版本（支持 body 字段或 `x-webgis-expected-rev` 请求头；未提供返回 undefined）。 */
export function parseExpectedRev(bodyVal: unknown, headerVal?: string): number | undefined {
  const raw = bodyVal !== undefined && bodyVal !== null && bodyVal !== '' ? bodyVal : headerVal
  if (raw === undefined || raw === null || raw === '') return undefined
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isInteger(n) || n < 0) return undefined
  return n
}

/** 校验状态结构版本号；若提供 `expectedRev` 且与当前 `state.layersRev` 不一致，抛出 `RevisionConflictError`（409）。 */
export function assertExpectedRev(state: WebgisState, expectedRev: number | undefined): void {
  if (expectedRev === undefined) return
  const currentRev = state.layersRev ?? 0
  if (currentRev !== expectedRev) {
    throw new RevisionConflictError(expectedRev, currentRev)
  }
}

/** 原子推进结构版本号并返回新值。 */
export function bumpLayersRev(state: WebgisState): number {
  const next = (state.layersRev ?? 0) + 1
  state.layersRev = next
  return next
}

/** 在会话提交短锁内校验可选乐观版本、执行状态提交并递增 `layersRev`。 */
export async function commitSessionState<T>(
  queue: SessionCommitQueue | undefined,
  state: WebgisState,
  sessionId: string | null | undefined,
  fn: () => T | Promise<T>,
  opts: { expectedRev?: number; bumpRev?: boolean; timeoutMs?: number } = {},
): Promise<{ result: T; layersRev: number }> {
  const exec = async (): Promise<{ result: T; layersRev: number }> => {
    assertExpectedRev(state, opts.expectedRev)
    const result = await fn()
    const layersRev = opts.bumpRev === false ? (state.layersRev ?? 0) : bumpLayersRev(state)
    return { result, layersRev }
  }
  return queue ? queue.run(sessionId, exec, { timeoutMs: opts.timeoutMs }) : exec()
}
