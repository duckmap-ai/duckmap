/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 进程级共享 DuckDB 只读 ATTACH 注册表（对齐 mounts.ts 的 attachRegistry 模式）：
 * DuckDB 的 ATTACH/DETACH 是数据库实例级全局 catalog；多个 SQL Studio 会话共享同一
 * `DuckDbEngine` 实例时，必须通过引用计数协调 ATTACH 复用、别名冲突检测与引用归零 DETACH，
 * 避免双会话撞别名、跨会话误 DETACH 或 `disposeSession` 永久泄漏已附加 catalog。
 */
import type { DuckDbEngine } from '../duckdb/engine.js'

export type AttachedDbSourceType = 'local' | 'remote'

export interface SharedAttachedDbRecord {
  /** 规范化资源键：`file:<realPath>` 或 `url:<canonicalUrl>`。 */
  readonly key: string
  /** DuckDB 实例上实际挂载的 catalog 别名。 */
  readonly alias: string
  readonly kind: 'duckdb' | 'sqlite'
  readonly sourceType: AttachedDbSourceType
  /** 本地为 realPath，远程为 canonical 输入 URL。 */
  readonly target: string
  /** 正在持有该附加库的会话 ID 集合。 */
  readonly refs: Set<string>
}

interface EngineAttachedDbRegistry {
  byKey: Map<string, SharedAttachedDbRecord>
  byAliasLower: Map<string, SharedAttachedDbRecord>
}

const registries = new WeakMap<DuckDbEngine, EngineAttachedDbRegistry>()

function getRegistry(engine: DuckDbEngine): EngineAttachedDbRegistry {
  let reg = registries.get(engine)
  if (!reg) {
    reg = { byKey: new Map(), byAliasLower: new Map() }
    registries.set(engine, reg)
  }
  return reg
}

export function localDbResourceKey(realPath: string): string {
  return `file:${realPath}`
}

export function remoteDbResourceKey(canonicalUrl: string): string {
  return `url:${canonicalUrl}`
}

/** 查询同一资源是否已挂载在当前 DuckDB 实例上。 */
export function findSharedAttachedDbByKey(
  engine: DuckDbEngine,
  key: string,
): SharedAttachedDbRecord | undefined {
  return getRegistry(engine).byKey.get(key)
}

/** 查询某别名（大小写无关）是否已被本注册表占用。 */
export function findSharedAttachedDbByAlias(
  engine: DuckDbEngine,
  alias: string,
): SharedAttachedDbRecord | undefined {
  return getRegistry(engine).byAliasLower.get(alias.toLowerCase())
}

/** 返回当前 DuckDB 实例上已被本注册表占用的全部小写别名。 */
export function listSharedAttachedAliases(engine: DuckDbEngine): Set<string> {
  return new Set(getRegistry(engine).byAliasLower.keys())
}

/**
 * 登记或追加一个会话对共享 ATTACH 的引用。
 * 调用方在确认 DuckDB 实例已存在该 alias 后调用（或首次 ATTACH 成功后调用）。
 */
export function acquireSharedAttachedDb(
  engine: DuckDbEngine,
  input: {
    key: string
    alias: string
    kind: 'duckdb' | 'sqlite'
    sourceType: AttachedDbSourceType
    target: string
    sessionId: string
  },
): SharedAttachedDbRecord {
  const reg = getRegistry(engine)
  const existing = reg.byKey.get(input.key)
  if (existing) {
    existing.refs.add(input.sessionId)
    return existing
  }
  const rec: SharedAttachedDbRecord = {
    key: input.key,
    alias: input.alias,
    kind: input.kind,
    sourceType: input.sourceType,
    target: input.target,
    refs: new Set([input.sessionId]),
  }
  reg.byKey.set(rec.key, rec)
  reg.byAliasLower.set(rec.alias.toLowerCase(), rec)
  return rec
}

/**
 * 释放某会话对指定 alias 的引用；仅当引用归零时从注册表移除并返回 `{ shouldDetach: true, alias }`。
 */
export function releaseSharedAttachedDb(
  engine: DuckDbEngine,
  alias: string,
  sessionId: string,
): { shouldDetach: boolean; alias: string; record?: SharedAttachedDbRecord } {
  const reg = getRegistry(engine)
  const rec = reg.byAliasLower.get(alias.toLowerCase())
  if (!rec) {
    return { shouldDetach: false, alias }
  }
  rec.refs.delete(sessionId)
  if (rec.refs.size === 0) {
    reg.byKey.delete(rec.key)
    reg.byAliasLower.delete(rec.alias.toLowerCase())
    return { shouldDetach: true, alias: rec.alias, record: rec }
  }
  return { shouldDetach: false, alias: rec.alias, record: rec }
}

/**
 * 清理指定 alias 的陈旧注册表记录（例如底层 DuckDB 重建后 catalog 已不存在时重挂前调用）。
 */
export function purgeSharedAttachedDb(engine: DuckDbEngine, keyOrAlias: string): void {
  const reg = getRegistry(engine)
  const byKey = reg.byKey.get(keyOrAlias)
  if (byKey) {
    reg.byKey.delete(byKey.key)
    reg.byAliasLower.delete(byKey.alias.toLowerCase())
    return
  }
  const byAlias = reg.byAliasLower.get(keyOrAlias.toLowerCase())
  if (byAlias) {
    reg.byKey.delete(byAlias.key)
    reg.byAliasLower.delete(byAlias.alias.toLowerCase())
  }
}

/**
 * 释放某会话持有的全部共享 ATTACH 引用，返回所有引用归零、需要执行 DETACH 的别名列表。
 */
export function releaseAllSharedAttachedDbsForSession(
  engine: DuckDbEngine,
  sessionId: string,
): string[] {
  const reg = getRegistry(engine)
  const toDetach: string[] = []
  for (const rec of [...reg.byKey.values()]) {
    if (!rec.refs.has(sessionId)) continue
    rec.refs.delete(sessionId)
    if (rec.refs.size === 0) {
      reg.byKey.delete(rec.key)
      reg.byAliasLower.delete(rec.alias.toLowerCase())
      toDetach.push(rec.alias)
    }
  }
  return toDetach
}

/** 诊断/测试快照：查看当前 DuckDB 实例上共享 ATTACH 注册表状态。 */
export function snapshotSharedAttachedDbs(
  engine: DuckDbEngine,
): Array<{ key: string; alias: string; sourceType: AttachedDbSourceType; refCount: number }> {
  const reg = getRegistry(engine)
  return [...reg.byKey.values()].map((r) => ({
    key: r.key,
    alias: r.alias,
    sourceType: r.sourceType,
    refCount: r.refs.size,
  }))
}
