/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 客户端遥测单例全局键与「已加载」匿名支持 ID 的只读访问器。
 * 该模块零副作用、零 bridge 依赖，可被懒加载 chunk 安全 value-import：
 * 只读取主 shell 已注册单例内存中缓存的配置，绝不发起请求、绝不触发
 * 后台刷新或懒身份派生；单例尚未加载或 supportId 为空时一律返回 null。
 *
 * Global key for the client telemetry singleton plus a read-only accessor for an already-loaded Anonymous Support ID.
 * This module has zero side effects and zero bridge dependency, so lazy chunks can safely value-import it:
 * it only reads the config already cached in memory by the shell-registered singleton, never sends requests,
 * and never triggers background refresh or lazy identity derivation; returns null when the singleton is not loaded
 * or supportId is empty.
 */

export const CLIENT_TELEMETRY_GLOBAL_KEY = '__dshDuckmapTelemetry' as const

const SUPPORT_ID_RE = /^[a-f0-9]{64}$/

interface CachedTelemetryBridgeLike {
  getConfig?: () => { supportId?: string | null } | null
}

/** 读取已加载单例缓存中的匿名支持 ID；未加载 / 为空 / 非法时返回 null，且无任何副作用。 */
export function readCachedSupportId(): string | null {
  try {
    const g = globalThis as Record<string, unknown>
    const bridge = g[CLIENT_TELEMETRY_GLOBAL_KEY] as CachedTelemetryBridgeLike | undefined
    const supportId = bridge?.getConfig?.()?.supportId
    return typeof supportId === 'string' && SUPPORT_ID_RE.test(supportId) ? supportId : null
  } catch {
    return null
  }
}
