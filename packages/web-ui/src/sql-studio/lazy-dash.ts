/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 惰性加载 dash chunk 的共享助手（客户端跨组件缓存同一 Promise，失败可重试）。
 * Shared lazy loader for the dash chunk (caches one Promise module-wide, retryable on failure).
 */
import { ensure } from '../chunk-loader.js'

let promise: Promise<Record<string, unknown>> | null = null

export function loadDashChunk(): Promise<Record<string, unknown>> {
  if (!promise) {
    promise = ensure('dash').catch((err) => {
      promise = null
      throw err
    })
  }
  return promise
}
