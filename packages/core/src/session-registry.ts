/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 进程内受控会话白名单注册表（SessionRegistry）。
 *
 * 演进自单一 `strictSessionId`：
 * - MCP 进程启动时注册主会话（`role: 'agent'`）并启用白名单模式，拒绝任意未知 `?session=` 懒建孤儿桶；
 * - 支持同进程显式新建/切换受控会话（上限默认 8 个）：
 *   - 同会话“新建空白画布”默认 `role: 'manual'`（手工对照画布，不抢占 Agent 焦点）；
 *   - 常驻型宿主（Cursor / Claude Desktop / Orca）可通过 `switch` 或 `create(activate: true)` 切换 Agent 焦点；
 * - 跟踪每个会话的 `lastActivityAt` 与 `dehydrated` 休眠态，配合自动快照与懒唤醒闭环。
 */
import { randomBytes } from 'node:crypto'

export type ManagedSessionRole = 'agent' | 'manual'
export type SessionComputeMode = 'shared' | 'dedicated'

export interface ManagedSessionRecord {
  id: string
  role: ManagedSessionRole
  label?: string
  /** 计算隔离模式（预留多实例扩展位：'shared' 共享池 | 'dedicated' 独立计算实例）。 */
  computeMode: SessionComputeMode
  /** 承载该会话的计算实例标识（单进程模式为当前 instanceId；多实例模式为子 Worker ID）。 */
  workerId?: string
  createdAt: number
  lastActivityAt: number
  dehydrated: boolean
  snapshotPath?: string
}

export class SessionRegistryError extends Error {
  readonly code: 'MAX_SESSIONS_REACHED' | 'SESSION_NOT_FOUND' | 'INVALID_SESSION_ID' | 'LAST_SESSION'
  constructor(
    code: 'MAX_SESSIONS_REACHED' | 'SESSION_NOT_FOUND' | 'INVALID_SESSION_ID' | 'LAST_SESSION',
    message: string,
  ) {
    super(message)
    this.name = 'SessionRegistryError'
    this.code = code
  }
}

export interface SessionRegistryOptions {
  /** 主会话 ID；传入时启用受控白名单模式（兼容原有 strictSessionId）。 */
  primarySessionId?: string
  /**
   * 是否启用受控白名单模式（即使没有主会话）。
   * 供共享本地守护进程等多租户场景使用：会话由显式注册接口动态加入，拒绝未知会话懒建桶。
   */
  enforceWhitelist?: boolean
  /** 单进程最多允许并存的受控会话数（默认 8）。 */
  maxSessions?: number
  /** 默认计算实例标识（写入新建会话的 workerId，单进程模式为 instanceId）。 */
  defaultWorkerId?: string
}

export class SessionRegistry {
  readonly enabled: boolean
  readonly maxSessions: number
  readonly defaultWorkerId?: string
  private readonly records = new Map<string, ManagedSessionRecord>()
  private activeId: string | null = null

  constructor(opts: SessionRegistryOptions = {}) {
    this.maxSessions = Math.max(1, Math.floor(opts.maxSessions ?? 8))
    this.defaultWorkerId = opts.defaultWorkerId?.trim() || undefined
    const primary = opts.primarySessionId?.trim()
    this.enabled = Boolean(primary) || opts.enforceWhitelist === true
    if (primary) {
      const now = Date.now()
      this.records.set(primary, {
        id: primary,
        role: 'agent',
        computeMode: 'shared',
        ...(this.defaultWorkerId ? { workerId: this.defaultWorkerId } : {}),
        createdAt: now,
        lastActivityAt: now,
        dehydrated: false,
      })
      this.activeId = primary
    }
  }

  get activeSessionId(): string | null {
    return this.activeId
  }

  get size(): number {
    return this.records.size
  }

  has(id: string | undefined): boolean {
    const key = id?.trim()
    return Boolean(key && this.records.has(key))
  }

  get(id: string | undefined): ManagedSessionRecord | undefined {
    const key = id?.trim()
    return key ? this.records.get(key) : undefined
  }

  list(): ManagedSessionRecord[] {
    return [...this.records.values()].map((r) => ({ ...r }))
  }

  /** 注册已有 ID 或新建一个受控会话（不传 id 时生成高熵随机 ID）。 */
  create(opts: {
    id?: string
    role?: ManagedSessionRole
    label?: string
    activate?: boolean
    computeMode?: SessionComputeMode
    workerId?: string
  } = {}): ManagedSessionRecord {
    const activate = opts.activate === true
    const role: ManagedSessionRole = opts.role ?? (activate ? 'agent' : 'manual')
    const computeMode: SessionComputeMode = opts.computeMode === 'dedicated' ? 'dedicated' : 'shared'
    const workerId = opts.workerId?.trim() || this.defaultWorkerId
    const rawId = opts.id?.trim()
    const id = rawId || `${role === 'agent' ? 'mcp' : 'map'}-${randomBytes(6).toString('hex')}`
    if (!id || id.length > 200) {
      throw new SessionRegistryError('INVALID_SESSION_ID', '会话 ID 无效')
    }
    const existing = this.records.get(id)
    if (existing) {
      existing.lastActivityAt = Date.now()
      if (opts.label !== undefined) existing.label = opts.label.trim() || undefined
      if (opts.computeMode === 'shared' || opts.computeMode === 'dedicated') {
        existing.computeMode = opts.computeMode
      }
      if (opts.workerId?.trim()) existing.workerId = opts.workerId.trim()
      if (activate) {
        this.activeId = id
        existing.role = 'agent'
      }
      return { ...existing }
    }
    if (this.records.size >= this.maxSessions) {
      throw new SessionRegistryError(
        'MAX_SESSIONS_REACHED',
        `当前进程已达最大会话上限（${this.maxSessions} 个），请先关闭闲置画布后再新建`,
      )
    }
    const now = Date.now()
    const rec: ManagedSessionRecord = {
      id,
      role: activate ? 'agent' : role,
      ...(opts.label?.trim() ? { label: opts.label.trim() } : {}),
      computeMode,
      ...(workerId ? { workerId } : {}),
      createdAt: now,
      lastActivityAt: now,
      dehydrated: false,
    }
    this.records.set(id, rec)
    if (activate || !this.activeId) {
      this.activeId = id
      rec.role = 'agent'
    }
    return { ...rec }
  }

  /** 将 Agent 当前操作焦点切换到指定已注册会话。 */
  switchActive(id: string): ManagedSessionRecord {
    const key = id.trim()
    const rec = this.records.get(key)
    if (!rec) {
      throw new SessionRegistryError('SESSION_NOT_FOUND', `会话「${key}」不存在于当前实例`)
    }
    this.activeId = key
    rec.role = 'agent'
    rec.lastActivityAt = Date.now()
    return { ...rec }
  }

  touch(id: string | undefined): void {
    const key = id?.trim()
    if (!key) return
    const rec = this.records.get(key)
    if (rec) rec.lastActivityAt = Date.now()
  }

  markDehydrated(id: string, snapshotPath?: string): void {
    const rec = this.records.get(id.trim())
    if (!rec) return
    rec.dehydrated = true
    if (snapshotPath) rec.snapshotPath = snapshotPath
  }

  markRehydrated(id: string): void {
    const rec = this.records.get(id.trim())
    if (!rec) return
    rec.dehydrated = false
    rec.lastActivityAt = Date.now()
  }

  remove(id: string, opts: { allowEmpty?: boolean } = {}): { removed: boolean; nextActiveSessionId: string | null } {
    const key = id.trim()
    if (!this.records.has(key)) {
      return { removed: false, nextActiveSessionId: this.activeId }
    }
    if (!opts.allowEmpty && this.records.size <= 1) {
      throw new SessionRegistryError('LAST_SESSION', '当前进程仅剩最后一个主会话，无法关闭')
    }
    this.records.delete(key)
    if (this.activeId === key) {
      const next = this.records.values().next().value as ManagedSessionRecord | undefined
      this.activeId = next ? next.id : null
      if (next) next.role = 'agent'
    }
    return { removed: true, nextActiveSessionId: this.activeId }
  }
}
