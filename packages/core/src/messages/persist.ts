/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 消息日志持久化：
 * - `.dmap`：写入同目录隐藏文件夹 `<dir>/.logs/<stem>.messages.json`（保持 1 张地图 = 1 个可见 `.dmap` 文件）；
 *   读取时兼容回退旧同级 `<project>.dmap.logs/messages.json`；
 * - `.dmapkg`：以内嵌条目 `<project>.dmap.logs/messages.json` 打包，打开包时恢复。
 * Message-log persistence: hidden `.logs/<stem>.messages.json` next to `.dmap` (1 map = 1 visible `.dmap` file), embedded in `.dmapkg`.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  SESSION_MESSAGE_CAP,
  SESSION_MESSAGE_HIDDEN_LOGS_DIR,
  SESSION_MESSAGE_SIDECAR_DIR_SUFFIX,
  SESSION_MESSAGE_SIDECAR_FILE,
  SESSION_MESSAGE_SIDECAR_MAX_BYTES,
  SESSION_MESSAGE_SIDECAR_SCHEMA,
  isMessageCategory,
  normalizeAnalysisActionInfo,
  normalizeResultCitation,
  type MessagesSidecarSaveResult,
  type PersistedSessionMessages,
  type SessionMessageCommand,
  type SessionMessageEntry,
  type SessionMessagePersistedRef,
  type MessageSourceKind,
} from '@duckmap/shared/messages'
import { pickLocalized, type DuckMapLocale } from '@duckmap/shared/locale'
import { formatInterruptedAction } from './actions.js'
import type { RecordMessageInput, SessionMessageStore } from './store.js'

const SOURCE_KINDS: readonly MessageSourceKind[] = ['tool', 'route', 'client', 'system']

/** 旧版 v0.3 同级目录侧车路径（仅作向后兼容回退读取）。 */
export function legacySiblingMessagesSidecarPath(projectPath: string | null | undefined): string | null {
  if (!projectPath || !/\.dmap$/i.test(projectPath)) return null
  return join(`${projectPath}${SESSION_MESSAGE_SIDECAR_DIR_SUFFIX}`, SESSION_MESSAGE_SIDECAR_FILE)
}

/** `.dmap` 文件对应的隐藏消息日志路径（`<dir>/.logs/<stem>.messages.json`）；非 `.dmap` 返回 null。 */
export function messagesSidecarPath(projectPath: string | null | undefined): string | null {
  if (!projectPath || !/\.dmap$/i.test(projectPath)) return null
  const stem = basename(projectPath).replace(/\.dmap$/i, '') || 'map'
  return join(dirname(projectPath), SESSION_MESSAGE_HIDDEN_LOGS_DIR, `${stem}.${SESSION_MESSAGE_SIDECAR_FILE}`)
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizePersistedEntry(raw: unknown): RecordMessageInput | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (!isMessageCategory(o.category)) return null
  if (typeof o.title !== 'string' || !o.title.trim()) return null
  if (typeof o.source !== 'string' || !o.source.trim()) return null
  const sourceKind: MessageSourceKind =
    typeof o.sourceKind === 'string' && (SOURCE_KINDS as readonly string[]).includes(o.sourceKind)
      ? (o.sourceKind as MessageSourceKind)
      : 'system'
  const ts = asFiniteNumber(o.ts)
  const seq = asFiniteNumber(o.seq)
  const count = asFiniteNumber(o.count)
  const lastTs = asFiniteNumber(o.lastTs)
  const durationMs = asFiniteNumber(o.durationMs)
  const redactions = asFiniteNumber(o.redactions)
  const analysis = normalizeAnalysisActionInfo(o.analysis)
  const citation = normalizeResultCitation(o.citation)
  const locale = o.locale === 'en' ? 'en' : o.locale === 'zh' ? 'zh' : undefined
  return {
    category: o.category,
    title: o.title,
    detail: typeof o.detail === 'string' ? o.detail : '',
    source: o.source,
    sourceKind,
    ...(typeof o.code === 'string' && o.code ? { code: o.code } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(typeof o.request === 'string' && o.request ? { request: o.request } : {}),
    ...(ts !== undefined ? { ts } : {}),
    ...(seq !== undefined ? { seq: Math.floor(seq) } : {}),
    ...(count !== undefined ? { count: Math.max(1, Math.floor(count)) } : {}),
    ...(lastTs !== undefined ? { lastTs } : {}),
    ...(redactions !== undefined ? { redactions: Math.max(0, Math.floor(redactions)) } : {}),
    ...(o.acknowledged === true ? { acknowledged: true } : {}),
    ...(analysis ? { analysis } : {}),
    ...(citation ? { citation } : {}),
    ...(locale ? { locale } : {}),
    dedupe: false,
  }
}

function normalizePersistedCommand(raw: unknown): SessionMessageCommand | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (typeof o.tool !== 'string' || !o.tool.trim()) return null
  const ts = asFiniteNumber(o.ts) ?? 0
  const durationMs = asFiniteNumber(o.durationMs) ?? 0
  return {
    ts: Math.floor(ts),
    tool: o.tool,
    ok: o.ok === true,
    durationMs: Math.max(0, Math.round(durationMs)),
    ...(isMessageCategory(o.category) ? { category: o.category } : {}),
  }
}

export interface ParsedSidecar {
  entries: RecordMessageInput[]
  commands: SessionMessageCommand[]
  dropped: number
  savedAt: number
  projectName?: string
}

export function parsePersistedMessages(rawText: string): ParsedSidecar | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const doc = parsed as Record<string, unknown>
  if (doc.schema !== SESSION_MESSAGE_SIDECAR_SCHEMA) return null
  if (!Array.isArray(doc.entries)) return null
  const entries: RecordMessageInput[] = []
  for (const raw of doc.entries.slice(-SESSION_MESSAGE_CAP)) {
    const normalized = normalizePersistedEntry(raw)
    if (normalized) entries.push(normalized)
  }
  const commands: SessionMessageCommand[] = []
  if (Array.isArray(doc.commands)) {
    for (const raw of doc.commands) {
      const normalized = normalizePersistedCommand(raw)
      if (normalized) commands.push(normalized)
    }
  }
  const savedAtRaw = typeof doc.savedAt === 'string' ? Date.parse(doc.savedAt) : NaN
  const dropped = asFiniteNumber(doc.dropped)
  return {
    entries,
    commands,
    dropped: dropped !== undefined ? Math.max(0, Math.floor(dropped)) : 0,
    savedAt: Number.isFinite(savedAtRaw) ? savedAtRaw : Date.now(),
    ...(typeof doc.projectName === 'string' && doc.projectName ? { projectName: doc.projectName } : {}),
  }
}

export type SidecarReadResult =
  | { status: 'missing'; path: string }
  | { status: 'invalid'; path: string; reason: string }
  | { status: 'ok'; path: string; bytes: number; parsed: ParsedSidecar }

export async function readMessagesSidecar(projectPath: string, locale: DuckMapLocale = 'zh'): Promise<SidecarReadResult> {
  const primaryPath = messagesSidecarPath(projectPath)
  if (!primaryPath) return { status: 'invalid', path: projectPath, reason: pickLocalized(locale, '仅支持 .dmap 工程（.dmapkg 消息日志内嵌在包内）', 'Only .dmap projects are supported here (.dmapkg embeds its message log in the package)') }
  let path = primaryPath
  if (!existsSync(primaryPath)) {
    const legacyPath = legacySiblingMessagesSidecarPath(projectPath)
    if (legacyPath && existsSync(legacyPath)) path = legacyPath
  }
  try {
    const info = await stat(path)
    if (!info.isFile()) return { status: 'invalid', path, reason: pickLocalized(locale, '消息日志路径不是文件', 'Message log path is not a file') }
    if (info.size > SESSION_MESSAGE_SIDECAR_MAX_BYTES) {
      return { status: 'invalid', path, reason: pickLocalized(locale, `消息日志文件过大（${info.size} 字节）`, `Message log file is too large (${info.size} bytes)`) }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing', path }
    return { status: 'invalid', path, reason: err instanceof Error ? err.message : pickLocalized(locale, '无法读取消息日志', 'Unable to read message log') }
  }
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    return { status: 'invalid', path, reason: err instanceof Error ? err.message : pickLocalized(locale, '无法读取消息日志', 'Unable to read message log') }
  }
  const parsed = parsePersistedMessages(text)
  if (!parsed) return { status: 'invalid', path, reason: pickLocalized(locale, '消息日志格式无效或版本不兼容', 'Message log format is invalid or incompatible with this version') }
  return { status: 'ok', path, bytes: Buffer.byteLength(text, 'utf8'), parsed }
}

/** 生成待持久化的 messages.json 文本（`.dmap` 写同级文件、`.dmapkg` 内嵌 ZIP 共用）。 */
export function buildMessagesSidecarText(
  store: SessionMessageStore,
  sessionId: string | undefined,
  opts: { projectName?: string } = {},
): string {
  const snap = store.snapshot(sessionId)
  const payload: PersistedSessionMessages = {
    schema: SESSION_MESSAGE_SIDECAR_SCHEMA,
    savedAt: new Date().toISOString(),
    ...(opts.projectName ? { projectName: opts.projectName } : {}),
    entries: snap.entries as SessionMessageEntry[],
    commands: snap.commands,
    dropped: snap.dropped,
    redactions: snap.redactions,
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

export async function saveMessagesSidecar(
  store: SessionMessageStore,
  sessionId: string | undefined,
  projectPath: string,
  opts: { projectName?: string; locale?: DuckMapLocale } = {},
): Promise<MessagesSidecarSaveResult> {
  const path = messagesSidecarPath(projectPath)
  if (!path) throw new Error(pickLocalized(opts.locale ?? 'zh', '仅支持为 .dmap 文件持久化消息日志（.dmapkg 消息日志内嵌在包内）', 'Message logs can only be persisted for .dmap files (.dmapkg embeds its message log in the package)'))
  const snap = store.snapshot(sessionId)
  const savedAt = Date.now()
  const text = buildMessagesSidecarText(store, sessionId, opts)
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  const overwritten = existsSync(path)
  const tmp = join(dir, `.${SESSION_MESSAGE_SIDECAR_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, path)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
  store.markPersisted(sessionId, {
    path,
    savedAt,
    ...(opts.projectName ? { projectName: opts.projectName } : {}),
  })
  return {
    path,
    savedAt,
    count: snap.entries.length,
    bytes: Buffer.byteLength(text, 'utf8'),
    overwritten,
  }
}

export type SidecarRestoreResult =
  | { status: 'missing'; path: string; entries: number }
  | { status: 'invalid'; path: string; entries: number; reason: string }
  | { status: 'ok'; path: string; entries: number; savedAt: number }

export async function restoreMessagesFromSidecar(
  store: SessionMessageStore,
  sessionId: string | undefined,
  projectPath: string,
  locale: DuckMapLocale = 'zh',
): Promise<SidecarRestoreResult> {
  const read = await readMessagesSidecar(projectPath, locale)
  if (read.status === 'missing') return { status: 'missing', path: read.path, entries: 0 }
  if (read.status === 'invalid') return { status: 'invalid', path: read.path, entries: 0, reason: read.reason }
  const ref: SessionMessagePersistedRef = {
    path: read.path,
    savedAt: read.parsed.savedAt,
    ...(read.parsed.projectName ? { projectName: read.parsed.projectName } : {}),
  }
  store.restore(
    sessionId,
    { entries: read.parsed.entries, commands: read.parsed.commands, dropped: read.parsed.dropped },
    ref,
    { onInterrupted: formatInterruptedAction },
  )
  return { status: 'ok', path: read.path, entries: read.parsed.entries.length, savedAt: read.parsed.savedAt }
}

/** 从内嵌在 `.dmapkg` 中的 messages.json 文本恢复会话消息。 */
export function restoreMessagesFromText(
  store: SessionMessageStore,
  sessionId: string | undefined,
  rawText: string,
  refPath: string,
  opts: { projectName?: string; locale?: DuckMapLocale } = {},
): SidecarRestoreResult {
  const locale = opts.locale ?? 'zh'
  if (Buffer.byteLength(rawText, 'utf8') > SESSION_MESSAGE_SIDECAR_MAX_BYTES) {
    return { status: 'invalid', path: refPath, entries: 0, reason: pickLocalized(locale, '内嵌消息日志超过 2 MiB 上限', 'Embedded message log exceeds the 2 MiB limit') }
  }
  const parsed = parsePersistedMessages(rawText)
  if (!parsed) return { status: 'invalid', path: refPath, entries: 0, reason: pickLocalized(locale, '内嵌消息日志格式无效或版本不兼容', 'Embedded message log format is invalid or incompatible with this version') }
  const ref: SessionMessagePersistedRef = {
    path: refPath,
    savedAt: parsed.savedAt,
    ...(parsed.projectName || opts.projectName ? { projectName: parsed.projectName ?? opts.projectName } : {}),
  }
  store.restore(
    sessionId,
    { entries: parsed.entries, commands: parsed.commands, dropped: parsed.dropped },
    ref,
    { onInterrupted: formatInterruptedAction },
  )
  return { status: 'ok', path: refPath, entries: parsed.entries.length, savedAt: parsed.savedAt }
}

/** 校验持久化文件中的条目（供测试与外部断言复用）。 */
export function validatePersistedMessagesFile(doc: unknown): doc is PersistedSessionMessages {
  if (typeof doc !== 'object' || doc === null) return false
  const o = doc as Record<string, unknown>
  return o.schema === SESSION_MESSAGE_SIDECAR_SCHEMA && Array.isArray(o.entries)
}
