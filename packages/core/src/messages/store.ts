/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 按会话隔离的内存消息日志存储（环形上限 500、2 秒内同类事件合并、最近命令环形缓冲）。
 * 分析动作（SQL Console / 空间大数据）以 actionId 为索引支持 begin → 终态原位更新。
 * Per-session in-memory message log store (ring cap 500, 2s duplicate merge, recent-command ring).
 */
import {
  SESSION_MESSAGE_CAP,
  SESSION_MESSAGE_CLIENT_MAX_PER_MINUTE,
  SESSION_MESSAGE_DEDUPE_WINDOW_MS,
  SESSION_MESSAGE_MAX_COMMANDS,
  cloneAnalysisActionInfo,
  cloneResultCitation,
  emptyMessageAnalysisCounts,
  emptyMessageCounts,
  isMessageCategory,
  normalizeResultCitation,
  summarizePendingProblems,
  type AnalysisActionInfo,
  type AnalysisActionKey,
  type AnalysisActionLinked,
  type AnalysisActionStatus,
  type AnalysisActionSummary,
  type MessageCategory,
  type MessageSourceKind,
  type ResultCitation,
  type SessionMessageAnalysisCounts,
  type SessionMessageCommand,
  type SessionMessageCounts,
  type SessionMessageEntry,
  type SessionMessagePersistedRef,
  type SessionMessagesSummary,
  type SessionMessagesView,
} from '@duckmap/shared/messages'
import type { DuckMapLocale } from '@duckmap/shared/locale'
import { sanitizeAnalysisActionInfo, sanitizeCode, sanitizeDetail, sanitizeRequest, sanitizeSource, sanitizeTitle } from './sanitize.js'

export interface RecordMessageInput {
  category: MessageCategory
  title: string
  detail?: string
  source: string
  sourceKind: MessageSourceKind
  code?: string
  durationMs?: number
  request?: string
  ts?: number
  /** 回放持久化条目时保留原序号。 */
  seq?: number
  count?: number
  lastTs?: number
  redactions?: number
  acknowledged?: boolean
  /** false 时禁用 2 秒合并（用于回放/显式导入）。 */
  dedupe?: boolean
  /** 结构化分析动作信息；存在时绕过 2 秒合并并进入 action 索引。 */
  analysis?: AnalysisActionInfo
  /** Optional structured citation metadata for factual footnotes. */
  citation?: ResultCitation
  /** 条目写入时的界面语言。 */
  locale?: DuckMapLocale
}

/** 终态更新补丁（由 AnalysisActionRecorder 计算并生成标题/详情/分类）。 */
export interface FinishAnalysisInput {
  status: Exclude<AnalysisActionStatus, 'running'>
  category: MessageCategory
  title: string
  detail?: string
  code?: string
  durationMs?: number
  ts?: number
  summary?: AnalysisActionSummary
  linked?: AnalysisActionLinked
  redactions?: number
}

export interface RunningAnalysisMatch {
  action: AnalysisActionKey
  queryId?: string
  clientQueryId?: string
  layerId?: string
  sqlName?: string
}

export interface RestoreOptions {
  /** 恢复时将遗留 running 动作转 interrupted 时生成标题/详情。 */
  onInterrupted?: (info: AnalysisActionInfo, locale?: DuckMapLocale) => { title?: string; detail?: string; summary?: AnalysisActionSummary }
}

interface AnalysisMeta {
  source: string
  sourceKind: MessageSourceKind
  request?: string
  locale?: DuckMapLocale
  startedAt: number
  info: AnalysisActionInfo
  entry: SessionMessageEntry | null
  finished: boolean
  order: number
}

interface SessionBucket {
  rev: number
  seq: number
  dropped: number
  /** 按时间正序（最旧 → 最新）。 */
  entries: SessionMessageEntry[]
  commands: SessionMessageCommand[]
  persisted: SessionMessagePersistedRef | null
  clientTimestamps: number[]
  /** actionId → 生命周期元数据。 */
  analysisIndex: Map<string, AnalysisMeta>
}

function bucketKey(sessionId?: string): string {
  return sessionId?.trim() || 'anon'
}

function finitePositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null
}

function copyEntry(entry: SessionMessageEntry): SessionMessageEntry {
  return {
    ...entry,
    ...(entry.analysis ? { analysis: cloneAnalysisActionInfo(entry.analysis) } : {}),
    ...(entry.citation ? { citation: cloneResultCitation(entry.citation) } : {}),
  }
}

function analysisCountsOf(entries: readonly SessionMessageEntry[]): SessionMessageAnalysisCounts {
  const counts = emptyMessageAnalysisCounts()
  for (const e of entries) {
    const a = e.analysis
    if (!a) continue
    counts.total += 1
    if (a.status === 'running') counts.running += 1
    if (a.domain === 'spatial-bigdata') counts.spatialBigData += 1
    else counts.sqlStudio += 1
  }
  return counts
}

function linkedMatches(info: AnalysisActionInfo, match: RunningAnalysisMatch): boolean {
  const linked = info.linked
  if (!linked) return false
  if (match.queryId && linked.queryId === match.queryId) return true
  if (match.clientQueryId && linked.clientQueryId === match.clientQueryId) return true
  if (match.layerId && linked.layerId === match.layerId) return true
  if (match.sqlName && linked.sqlName === match.sqlName) return true
  return false
}

export class SessionMessageStore {
  private readonly buckets = new Map<string, SessionBucket>()
  private readonly cap: number
  private readonly now: () => number
  private analysisOrder = 0

  constructor(opts: { cap?: number; now?: () => number } = {}) {
    this.cap = Math.max(1, opts.cap ?? SESSION_MESSAGE_CAP)
    this.now = opts.now ?? (() => Date.now())
  }

  private bucket(sessionId?: string): SessionBucket {
    const key = bucketKey(sessionId)
    let b = this.buckets.get(key)
    if (!b) {
      b = {
        rev: 1,
        seq: 0,
        dropped: 0,
        entries: [],
        commands: [],
        persisted: null,
        clientTimestamps: [],
        analysisIndex: new Map(),
      }
      this.buckets.set(key, b)
    }
    return b
  }

  has(sessionId?: string): boolean {
    return this.buckets.has(bucketKey(sessionId))
  }

  /** 淘汰候选：优先最旧的“成功动作(info)”，其次最旧 info，最后最旧条目；保护刚写入/更新的条目。 */
  private pickEvictionIndex(b: SessionBucket, protectSeq?: number): number {
    const len = b.entries.length
    for (let i = 0; i < len; i += 1) {
      const e = b.entries[i]!
      if (e.seq === protectSeq) continue
      if (e.analysis?.status === 'ok' && e.category === 'info') return i
    }
    for (let i = 0; i < len; i += 1) {
      const e = b.entries[i]!
      if (e.seq === protectSeq) continue
      if (e.category === 'info') return i
    }
    for (let i = 0; i < len; i += 1) {
      if (b.entries[i]!.seq !== protectSeq) return i
    }
    return -1
  }

  private enforceCap(b: SessionBucket, protectSeq?: number): void {
    while (b.entries.length > this.cap) {
      const idx = this.pickEvictionIndex(b, protectSeq)
      if (idx < 0) break
      const [removed] = b.entries.splice(idx, 1)
      if (!removed) break
      b.dropped += 1
      const actionId = removed.analysis?.actionId
      if (actionId) {
        const meta = b.analysisIndex.get(actionId)
        if (meta) {
          if (meta.finished) b.analysisIndex.delete(actionId)
          else meta.entry = null
        }
      }
    }
  }

  record(sessionId: string | undefined, input: RecordMessageInput): SessionMessageEntry {
    const b = this.bucket(sessionId)
    const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? Math.floor(input.ts) : this.now()
    const title = sanitizeTitle(input.title)
    const detail = sanitizeDetail(input.detail ?? '')
    const source = sanitizeSource(input.source || 'unknown')
    const code = input.code !== undefined ? sanitizeCode(input.code) : null
    const request = input.request !== undefined && input.request !== '' ? sanitizeRequest(input.request) : null
    let redactions = (input.redactions ?? 0) + title.redactions + detail.redactions + source.redactions
      + (code?.redactions ?? 0) + (request?.redactions ?? 0)

    let analysis: AnalysisActionInfo | undefined
    if (input.analysis) {
      const sanitized = sanitizeAnalysisActionInfo(input.analysis)
      if (sanitized.info) {
        analysis = sanitized.info
        if (!analysis.startedAt || analysis.startedAt <= 0) analysis.startedAt = ts
        redactions += sanitized.redactions
      }
    }

    const durationMs = typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0
      ? Math.round(input.durationMs)
      : undefined
    const finalTitle = title.text || '(empty)'
    const finalSource = source.text || 'unknown'
    const finalCode = code?.text || undefined
    const finalRequest = request?.text || undefined

    if (input.dedupe !== false && !analysis) {
      const windowMs = SESSION_MESSAGE_DEDUPE_WINDOW_MS
      for (let i = b.entries.length - 1; i >= 0; i -= 1) {
        const e = b.entries[i]!
        if (Math.abs((e.lastTs ?? e.ts) - ts) > windowMs) break
        if (e.category !== input.category || e.source !== finalSource || e.title !== finalTitle || (e.code ?? undefined) !== finalCode) {
          continue
        }
        e.count += Math.max(1, finitePositiveInt(input.count) ?? 1)
        e.ts = ts
        e.lastTs = ts
        if (detail.text.length > e.detail.length) e.detail = detail.text
        if (durationMs !== undefined) e.durationMs = durationMs
        if (finalRequest && !e.request) e.request = finalRequest
        if (redactions > 0) e.redactions = (e.redactions ?? 0) + redactions
        // 合并后移到队尾（最新）
        b.entries.splice(i, 1)
        b.entries.push(e)
        b.rev += 1
        return copyEntry(e)
      }
    }

    b.seq = Math.max(b.seq + 1, finitePositiveInt(input.seq) ?? 0)
    const normalizedCitation = input.citation ? normalizeResultCitation(input.citation) : undefined
    const entry: SessionMessageEntry = {
      seq: b.seq,
      id: `m${b.seq}`,
      ts,
      category: input.category,
      title: finalTitle,
      detail: detail.text,
      source: finalSource,
      sourceKind: input.sourceKind,
      ...(finalCode ? { code: finalCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(finalRequest ? { request: finalRequest } : {}),
      count: Math.max(1, finitePositiveInt(input.count) ?? 1),
      ...(input.lastTs && Number.isFinite(input.lastTs) ? { lastTs: Math.floor(input.lastTs) } : {}),
      ...(redactions > 0 ? { redactions } : {}),
      ...(input.acknowledged ? { acknowledged: true } : {}),
      ...(input.locale ? { locale: input.locale } : {}),
      ...(analysis ? { analysis } : {}),
      ...(normalizedCitation ? { citation: normalizedCitation } : {}),
    }
    b.entries.push(entry)
    this.enforceCap(b, entry.seq)
    if (analysis) {
      const stored = b.entries.find((e) => e.seq === entry.seq) ?? null
      b.analysisIndex.set(analysis.actionId, {
        source: finalSource,
        sourceKind: input.sourceKind,
        ...(finalRequest ? { request: finalRequest } : {}),
        ...(input.locale ? { locale: input.locale } : {}),
        startedAt: analysis.startedAt,
        info: cloneAnalysisActionInfo(analysis),
        entry: stored,
        finished: analysis.status !== 'running',
        order: ++this.analysisOrder,
      })
    }
    b.rev += 1
    return copyEntry(entry)
  }

  /** 记录分析动作开始（running），绕过 2 秒去重。 */
  recordAnalysisBegin(sessionId: string | undefined, input: RecordMessageInput & { analysis: AnalysisActionInfo }): SessionMessageEntry {
    return this.record(sessionId, { ...input, dedupe: false })
  }

  /**
   * 按 actionId 更新为终态（幂等）：合并 summary/linked、更新分类/标题/耗时并移动到队尾；
   * 若原条目已被环淘汰则重新追加一条终态条目，保证结果摘要不丢失。
   * 已终态时仅合并摘要与关联（先到者定终态）。
   */
  finishAnalysis(sessionId: string | undefined, actionId: string, patch: FinishAnalysisInput): SessionMessageEntry | null {
    const b = this.buckets.get(bucketKey(sessionId))
    if (!b) return null
    const meta = b.analysisIndex.get(actionId)
    if (!meta) return null
    const ts = typeof patch.ts === 'number' && Number.isFinite(patch.ts) ? Math.floor(patch.ts) : this.now()

    const mergeSummary = (base: AnalysisActionSummary, extra?: AnalysisActionSummary): AnalysisActionSummary => {
      if (!extra) return base
      const out: AnalysisActionSummary = { ...base }
      for (const [k, v] of Object.entries(extra)) out[k] = Array.isArray(v) ? (v.slice() as typeof v) : v
      return out
    }
    const mergeLinked = (base: AnalysisActionLinked | undefined, extra?: AnalysisActionLinked): AnalysisActionLinked | undefined => {
      if (!extra) return base
      const out: AnalysisActionLinked = { ...(base ?? {}) }
      for (const [k, v] of Object.entries(extra)) {
        if (typeof v === 'string' && v.trim()) (out as Record<string, string>)[k] = v
      }
      return out
    }

    if (meta.finished) {
      // 终态幂等：只补充摘要/关联，不改状态与标题
      const mergedSummary = mergeSummary(meta.info.summary, patch.summary)
      const mergedLinked = mergeLinked(meta.info.linked, patch.linked)
      const info: AnalysisActionInfo = {
        ...cloneAnalysisActionInfo(meta.info),
        summary: mergedSummary,
        ...(mergedLinked ? { linked: mergedLinked } : {}),
      }
      meta.info = cloneAnalysisActionInfo(info)
      let entry = meta.entry && b.entries.includes(meta.entry) ? meta.entry : null
      if (!entry) {
        entry = b.entries.find((e) => e.analysis?.actionId === actionId) ?? null
      }
      if (entry) {
        const updated = sanitizeAnalysisActionInfo(info)
        if (updated.info) entry.analysis = updated.info
        if (updated.redactions > 0) entry.redactions = (entry.redactions ?? 0) + updated.redactions
        meta.entry = entry
        b.rev += 1
        return copyEntry(entry)
      }
      return null
    }

    const startedAt = meta.startedAt || ts
    const durationMs = typeof patch.durationMs === 'number' && Number.isFinite(patch.durationMs) && patch.durationMs >= 0
      ? Math.round(patch.durationMs)
      : Math.max(0, ts - startedAt)
    const mergedSummary = mergeSummary(meta.info.summary, patch.summary)
    const mergedLinked = mergeLinked(meta.info.linked, patch.linked)
    const sanitizedInfo = sanitizeAnalysisActionInfo({
      ...meta.info,
      status: patch.status,
      startedAt,
      finishedAt: ts,
      summary: mergedSummary,
      ...(mergedLinked ? { linked: mergedLinked } : {}),
    })
    if (!sanitizedInfo.info) return null
    const info = sanitizedInfo.info

    const title = sanitizeTitle(patch.title)
    const detail = sanitizeDetail(patch.detail ?? '')
    const code = patch.code !== undefined ? sanitizeCode(patch.code) : null
    const redactions = (patch.redactions ?? 0) + title.redactions + detail.redactions + sanitizedInfo.redactions
      + (code?.redactions ?? 0)
    const finalTitle = title.text || info.action
    const finalCode = code?.text || undefined

    meta.info = cloneAnalysisActionInfo(info)
    meta.finished = true

    let entry = meta.entry && b.entries.includes(meta.entry) ? meta.entry : null
    if (!entry) {
      entry = b.entries.find((e) => e.analysis?.actionId === actionId) ?? null
    }
    if (entry) {
      entry.category = patch.category
      entry.title = finalTitle
      entry.detail = detail.text
      if (finalCode) entry.code = finalCode
      else delete entry.code
      entry.durationMs = durationMs
      entry.lastTs = ts
      // 终态结果可能产生新的问题，清除先前的确认状态让其重新提示。 / A final outcome may become a new problem, so clear prior acknowledgement.
      if (entry.acknowledged) delete entry.acknowledged
      entry.analysis = cloneAnalysisActionInfo(info)
      if (redactions > 0) entry.redactions = (entry.redactions ?? 0) + redactions
      const idx = b.entries.indexOf(entry)
      if (idx >= 0 && idx !== b.entries.length - 1) {
        b.entries.splice(idx, 1)
        b.entries.push(entry)
      }
      meta.entry = entry
    } else {
      b.seq = Math.max(b.seq + 1, 0)
      const recreated: SessionMessageEntry = {
        seq: b.seq,
        id: `m${b.seq}`,
        ts: startedAt,
        category: patch.category,
        title: finalTitle,
        detail: detail.text,
        source: meta.source,
        sourceKind: meta.sourceKind,
        ...(finalCode ? { code: finalCode } : {}),
        durationMs,
        lastTs: ts,
        ...(meta.request ? { request: meta.request } : {}),
        count: 1,
        ...(redactions > 0 ? { redactions } : {}),
        ...(meta.locale ? { locale: meta.locale } : {}),
        analysis: cloneAnalysisActionInfo(info),
      }
      b.entries.push(recreated)
      this.enforceCap(b, recreated.seq)
      meta.entry = b.entries.find((e) => e.seq === recreated.seq) ?? null
      entry = meta.entry ?? recreated
    }
    b.rev += 1
    return copyEntry(entry)
  }

  /** 查找最近的运行中动作（可按动作 key 与关联字段过滤）。 */
  findRunningAnalysis(sessionId: string | undefined, match: RunningAnalysisMatch & { linkedOnly?: boolean }): AnalysisActionInfo | null {
    const b = this.buckets.get(bucketKey(sessionId))
    if (!b) return null
    let best: AnalysisMeta | null = null
    for (const meta of b.analysisIndex.values()) {
      if (meta.finished || meta.info.status !== 'running') continue
      if (meta.info.action !== match.action) continue
      if (match.linkedOnly) {
        const hasLink = !!(match.queryId || match.clientQueryId || match.layerId || match.sqlName)
        if (hasLink && !linkedMatches(meta.info, match)) continue
      }
      if (!best || meta.order > best.order) best = meta
    }
    return best ? cloneAnalysisActionInfo(best.info) : null
  }

  recordCommand(sessionId: string | undefined, cmd: SessionMessageCommand): void {
    const b = this.bucket(sessionId)
    const sanitized: SessionMessageCommand = {
      ts: Number.isFinite(cmd.ts) ? Math.floor(cmd.ts) : this.now(),
      tool: sanitizeSource(cmd.tool).text || 'unknown',
      ok: cmd.ok === true,
      durationMs: Number.isFinite(cmd.durationMs) ? Math.max(0, Math.round(cmd.durationMs)) : 0,
      ...(cmd.category ? { category: cmd.category } : {}),
    }
    b.commands.push(sanitized)
    if (b.commands.length > SESSION_MESSAGE_MAX_COMMANDS) {
      b.commands.splice(0, b.commands.length - SESSION_MESSAGE_MAX_COMMANDS)
    }
  }

  /** 客户端上报限流：返回 true 表示允许写入。 */
  allowClientReport(sessionId: string | undefined): boolean {
    const b = this.bucket(sessionId)
    const now = this.now()
    const cutoff = now - 60_000
    b.clientTimestamps = b.clientTimestamps.filter((t) => t > cutoff)
    if (b.clientTimestamps.length >= SESSION_MESSAGE_CLIENT_MAX_PER_MINUTE) return false
    b.clientTimestamps.push(now)
    return true
  }

  private countsOf(entries: readonly SessionMessageEntry[]): SessionMessageCounts {
    const counts = emptyMessageCounts()
    for (const e of entries) {
      counts.all += 1
      if (isMessageCategory(e.category)) counts[e.category] += 1
    }
    return counts
  }

  summary(sessionId?: string): SessionMessagesSummary {
    if (!this.buckets.has(bucketKey(sessionId))) {
      return {
        rev: 0,
        total: 0,
        cap: this.cap,
        dropped: 0,
        counts: emptyMessageCounts(),
        pendingProblems: 0,
        analysis: emptyMessageAnalysisCounts(),
        persisted: null,
      }
    }
    const b = this.bucket(sessionId)
    const pending = summarizePendingProblems(b.entries)
    return {
      rev: b.rev,
      total: b.entries.length,
      cap: this.cap,
      dropped: b.dropped,
      counts: this.countsOf(b.entries),
      pendingProblems: pending.pendingProblems,
      ...(pending.pendingProblemCategory ? { pendingProblemCategory: pending.pendingProblemCategory } : {}),
      analysis: analysisCountsOf(b.entries),
      persisted: b.persisted ? { ...b.persisted } : null,
    }
  }

  view(sessionId?: string): SessionMessagesView {
    const summary = this.summary(sessionId)
    const b = this.buckets.get(bucketKey(sessionId))
    const entries = b
      ? b.entries.slice().reverse().map(copyEntry)
      : []
    return { ...summary, entries }
  }

  commands(sessionId?: string, limit = SESSION_MESSAGE_MAX_COMMANDS): SessionMessageCommand[] {
    const b = this.buckets.get(bucketKey(sessionId))
    if (!b) return []
    return b.commands.slice(-Math.max(0, limit)).map((c) => ({ ...c }))
  }

  commandCount(sessionId?: string): number {
    return this.buckets.get(bucketKey(sessionId))?.commands.length ?? 0
  }

  /** 导出持久化快照（按时间正序）。 */
  snapshot(sessionId?: string): {
    entries: SessionMessageEntry[]
    commands: SessionMessageCommand[]
    dropped: number
    redactions: number
  } {
    const b = this.buckets.get(bucketKey(sessionId))
    if (!b) return { entries: [], commands: [], dropped: 0, redactions: 0 }
    const entries = b.entries.map(copyEntry)
    const redactions = entries.reduce((sum, e) => sum + (e.redactions ?? 0), 0)
    return { entries, commands: b.commands.map((c) => ({ ...c })), dropped: b.dropped, redactions }
  }

  /** 清空当前会话的消息与命令（保留持久化引用与单调序号，避免旧客户端误合并）。 */
  clear(sessionId?: string): SessionMessagesView {
    const b = this.bucket(sessionId)
    b.entries = []
    b.commands = []
    b.dropped = 0
    b.analysisIndex.clear()
    b.rev += 1
    return this.view(sessionId)
  }

  /** 确认消息（按 seq）：确认后的消息不再计入底部状态栏待处理问题数。 / Acknowledge messages by seq so they stop counting as pending problems in the bottom status bar. */
  acknowledge(sessionId: string | undefined, seqs: readonly number[]): SessionMessagesView {
    const b = this.buckets.get(bucketKey(sessionId))
    if (!b) return this.view(sessionId)
    const wanted = new Set(seqs.filter((seq) => Number.isFinite(seq)).map((seq) => Math.floor(seq)))
    let changed = false
    for (const entry of b.entries) {
      if (wanted.has(entry.seq) && !entry.acknowledged) {
        entry.acknowledged = true
        changed = true
      }
    }
    if (changed) b.rev += 1
    return this.view(sessionId)
  }

  markPersisted(sessionId: string | undefined, ref: SessionMessagePersistedRef): void {
    const b = this.bucket(sessionId)
    b.persisted = { ...ref }
  }

  /**
   * 用持久化条目替换当前会话日志（打开带日志的 `.dmap` / `.dmapkg` 地图时调用）。
   * 保留单调递增的 seq，避免回放旧文件后与后续条目冲突。
   * 遗留的 running 动作统一转为 interrupted（不保留“运行中”假状态）。
   */
  restore(
    sessionId: string | undefined,
    data: { entries: readonly RecordMessageInput[]; commands?: readonly SessionMessageCommand[]; dropped?: number },
    persisted?: SessionMessagePersistedRef,
    opts?: RestoreOptions,
  ): SessionMessagesView {
    const b = this.bucket(sessionId)
    const prevSeq = b.seq
    b.entries = []
    b.commands = []
    b.analysisIndex.clear()
    b.dropped = Math.max(0, Math.floor(data.dropped ?? 0))
    let maxSeq = prevSeq
    for (const raw of data.entries) {
      if (!raw || !isMessageCategory(raw.category)) continue
      const entry = this.record(sessionId, { ...raw, dedupe: false })
      if (entry.seq > maxSeq) maxSeq = entry.seq
    }
    // 恢复时把遗留 running 动作转为 interrupted（终态幂等，按 actionId 原位更新）
    const runningIds: string[] = []
    for (const [actionId, meta] of b.analysisIndex) {
      if (!meta.finished && meta.info.status === 'running') runningIds.push(actionId)
    }
    for (const actionId of runningIds) {
      const meta = b.analysisIndex.get(actionId)
      if (!meta) continue
      const entry = meta.entry
      const endTs = entry?.lastTs ?? entry?.ts ?? meta.startedAt ?? this.now()
      const resolved = opts?.onInterrupted?.(cloneAnalysisActionInfo(meta.info), meta.locale)
      const title = resolved?.title ?? `Action interrupted: ${meta.info.action}`
      const detail = resolved?.detail ?? ''
      const summary = resolved?.summary
      this.finishAnalysis(sessionId, actionId, {
        status: 'interrupted',
        category: 'warning',
        title,
        detail,
        code: 'ACTION_INTERRUPTED',
        ts: endTs,
        ...(summary ? { summary } : {}),
      })
    }
    // 回放后确保 entries 按 ts 正序（只做稳定排序，不改变 seq）
    b.entries.sort((a, c) => a.ts - c.ts || a.seq - c.seq)
    for (const cmd of data.commands ?? []) {
      if (!cmd || typeof cmd.tool !== 'string') continue
      b.commands.push({
        ts: Number.isFinite(cmd.ts) ? Math.floor(cmd.ts) : this.now(),
        tool: sanitizeSource(cmd.tool).text || 'unknown',
        ok: cmd.ok === true,
        durationMs: Number.isFinite(cmd.durationMs) ? Math.max(0, Math.round(cmd.durationMs)) : 0,
        ...(cmd.category ? { category: cmd.category } : {}),
      })
      if (b.commands.length > SESSION_MESSAGE_MAX_COMMANDS) b.commands.shift()
    }
    b.seq = Math.max(maxSeq, b.seq)
    if (persisted) b.persisted = { ...persisted }
    b.rev += 1
    return this.view(sessionId)
  }

  dispose(sessionId: string): void {
    this.buckets.delete(bucketKey(sessionId))
  }

  disposeAll(): void {
    this.buckets.clear()
  }
}
