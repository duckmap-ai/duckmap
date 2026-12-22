/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 图层样式持久化屏障：样式面板 / 图层面板的样式写入是防抖 + 异步 fetch；
 * 在「保存地图 / 另存为 / 导出工程」前必须先把待冲刷的防抖编辑立即发送，并等待所有在途样式写请求完成，
 * 否则服务端序列化工程时可能仍拿到旧样式 / 旧聚合开关（保存后轮询还会把画布拉回旧样式）。
 *
 * Layer style persistence barrier: style writes from the style drawer / layer panel are debounced and async.
 * Before "Save Map / Save As / export project" the UI must flush pending debounced edits and wait for every
 * in-flight style mutation to finish; otherwise the server serializes stale styles / cluster state (and the
 * next state poll snaps the canvas back to the old style).
 */

const inflight = new Set<Promise<void>>()
const flushers = new Set<() => Promise<void> | void>()

/** 跟踪一个在途样式写请求（失败也在屏障内结算，不抛出）。 / Track an in-flight style mutation (settles inside the barrier; never throws). */
export function trackStylePersist(promise: Promise<unknown>): void {
  const tracked: Promise<void> = promise.then(() => undefined, () => undefined)
  inflight.add(tracked)
  void tracked.finally(() => { inflight.delete(tracked) })
}

/** 注册防抖冲刷回调，返回注销函数。 / Register a debounce-flush callback; returns an unregister function. */
export function registerStyleFlush(flush: () => Promise<void> | void): () => void {
  flushers.add(flush)
  return () => { flushers.delete(flush) }
}

/**
 * 冲刷所有待发送的样式防抖编辑并等待全部在途样式写请求结束（保存/另存为工程前调用）。
 * Flush every pending debounced style edit and wait for all in-flight style mutations (call before saving a project).
 */
export async function flushStylePersistence(): Promise<void> {
  for (const flush of [...flushers]) {
    try {
      await flush()
    } catch {
      // 单个冲刷失败不阻塞保存；其余在途请求仍会等待 / A failed flush must not block saving; in-flight requests are still awaited
    }
  }
  while (inflight.size > 0) {
    await Promise.allSettled([...inflight])
  }
}
