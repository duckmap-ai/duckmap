/**
 * 会话消息与诊断日志的共享契约（零 Node / 零 DOM / 零 React）。
 * Shared contracts for the per-session messages & diagnostics log (zero Node / DOM / React).
 *
 * 设计要点：
 * - 内存中按会话维护环形日志（默认上限 500 条），相同事件 2 秒内合并；
 * - `.dmap` 保存时写入同级目录（`<project>.dmap.logs/messages.json`）；`.dmapkg` 内嵌到 ZIP（`<project>.dmap.logs/messages.json`）并随包恢复；
 * - 诊断信息与 GitHub Issue 目标仓库：公开的 `peterMaa/duckmap`；
 * - 所有自由文本在写入前做尽力而为的凭据脱敏与长度截断；
 * - 分析动作（SQL Console / 空间大数据）以可选结构化 `analysis` 字段记录，生命周期按 actionId 原位更新。
 */
import type { AnalysisActionInfo, SessionMessageAnalysisCounts } from './analysis-actions.js'

export * from './analysis-actions.js'
export const MESSAGE_CATEGORIES = ['error', 'warning', 'info', 'network', 'data_loss'] as const
export type MessageCategory = (typeof MESSAGE_CATEGORIES)[number]

export type MessageSourceKind = 'tool' | 'route' | 'client' | 'system'

/** 单会话内存保留的最大条目数；超出后丢弃最早的条目。 */
export const SESSION_MESSAGE_CAP = 500
/** 相同事件合并窗口（毫秒）。 */
export const SESSION_MESSAGE_DEDUPE_WINDOW_MS = 2000
/** 单会话保留的最近工具调用命令数（用于诊断信息）。 */
export const SESSION_MESSAGE_MAX_COMMANDS = 50
/** 诊断信息中展示的最近命令数。 */
export const SESSION_MESSAGE_DIAGNOSTICS_COMMANDS = 20
export const SESSION_MESSAGE_TITLE_MAX = 160
export const SESSION_MESSAGE_DETAIL_MAX = 2048
export const SESSION_MESSAGE_SOURCE_MAX = 120
export const SESSION_MESSAGE_CODE_MAX = 64
export const SESSION_MESSAGE_REQUEST_MAX = 240
export const SESSION_MESSAGE_DIAGNOSTICS_MAX = 40000
/** 客户端上报限流：每会话每分钟最多条数。 */
export const SESSION_MESSAGE_CLIENT_MAX_PER_MINUTE = 30

/** `.dmap` 隐藏日志目录与文件命名（1 张地图 = 1 个可见 `.dmap`；`.dmapkg` 内嵌 `<name>.dmap.logs/messages.json`）。 */
export const SESSION_MESSAGE_SIDECAR_SCHEMA = 'duckmap.messages.v1'
export const SESSION_MESSAGE_SIDECAR_DIR_SUFFIX = '.logs'
export const SESSION_MESSAGE_HIDDEN_LOGS_DIR = '.logs'
export const SESSION_MESSAGE_SIDECAR_FILE = 'messages.json'
export const SESSION_MESSAGE_SIDECAR_MAX_BYTES = 2 * 1024 * 1024

/** 公开问题反馈仓库（DuckMap v0.4）。 */
export const DUCKMAP_REPO_SLUG = 'peterMaa/duckmap'
export const DUCKMAP_REPO_URL = `https://github.com/${DUCKMAP_REPO_SLUG}`
export const DUCKMAP_ISSUES_URL = `${DUCKMAP_REPO_URL}/issues/new`
/** GitHub Issue 预填 URL 的长度上限（保守值，避免超长 URL 被截断或拒绝）。 */
export const DUCKMAP_ISSUE_URL_MAX = 7000

export interface SessionMessageEntry {
  seq: number
  id: string
  ts: number
  lastTs?: number
  category: MessageCategory
  title: string
  detail: string
  source: string
  sourceKind: MessageSourceKind
  code?: string
  durationMs?: number
  request?: string
  count: number
  redactions?: number
  /** 结构化分析动作信息（SQL Console / 空间大数据动作条目）。 / Structured analysis action payload. */
  analysis?: AnalysisActionInfo
}

export interface SessionMessageCounts {
  all: number
  error: number
  warning: number
  info: number
  network: number
  data_loss: number
}

export interface SessionMessageCommand {
  ts: number
  tool: string
  ok: boolean
  durationMs: number
  category?: MessageCategory
}

export interface SessionMessagePersistedRef {
  path: string
  savedAt: number
  projectName?: string
}

export interface SessionMessagesSummary {
  rev: number
  total: number
  cap: number
  dropped: number
  counts: SessionMessageCounts
  persisted?: SessionMessagePersistedRef | null
  /** 分析动作计数（可选，旧客户端忽略）。 */
  analysis?: SessionMessageAnalysisCounts
}

export interface SessionMessagesView extends SessionMessagesSummary {
  entries: SessionMessageEntry[]
}

export interface SessionMessageMeta {
  version: string
  hostKind: string
  platform: string
  arch: string
  nodeVersion: string
  generatedAt: number
  sessionId?: string
  mapName?: string | null
  projectPath?: string | null
  projectFormat?: string | null
  layerCount: number
  visibleLayerCount: number
  basemapId?: string | null
  commandCount: number
  commands: SessionMessageCommand[]
  sidecarPath?: string | null
}

export interface SessionMessagesResponse extends SessionMessagesView {
  ok: true
  meta: SessionMessageMeta
}

export interface SessionMessagesSummaryResponse {
  ok: true
  summary: SessionMessagesSummary
}

export interface PersistedSessionMessages {
  schema: typeof SESSION_MESSAGE_SIDECAR_SCHEMA
  savedAt: string
  projectName?: string
  entries: SessionMessageEntry[]
  commands?: SessionMessageCommand[]
  dropped?: number
  redactions?: number
}

export interface ClientMessageReport {
  category?: MessageCategory
  title: string
  detail?: string
  source?: string
  code?: string
  durationMs?: number
  request?: string
  /** 客户端分析/交付动作（仅白名单动作，经 /webgis/messages/client 上报）。 */
  analysis?: AnalysisActionInfo
}

export interface MessagesSidecarSaveResult {
  path: string
  savedAt: number
  count: number
  bytes: number
  overwritten: boolean
}

export function emptyMessageCounts(): SessionMessageCounts {
  return { all: 0, error: 0, warning: 0, info: 0, network: 0, data_loss: 0 }
}

export function isMessageCategory(value: unknown): value is MessageCategory {
  return typeof value === 'string' && (MESSAGE_CATEGORIES as readonly string[]).includes(value)
}

/** 计算某条消息在 `count` 合并场景下对应的诊断分类（保持纯函数，供客户端与服务端共用）。 */
export function messageCategoryOf(entry: Pick<SessionMessageEntry, 'category'>): MessageCategory {
  return entry.category
}
