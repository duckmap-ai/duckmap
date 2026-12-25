/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * duckmap 埋点系统端到端冻结契约（Client TS ↔ Server API ↔ MySQL DDL）。
 *
 * 严格遵循：
 * - 开源版默认关闭（Opt-in），仅在用户显式开启时启用，可在设置中随时关闭，并支持环境变量强制禁用
 * - 最小化采集，仅保留工具调用成功率等匿名指标；绝不采集 PII / Prompt / SQL / 路径 / 坐标 / API Key
 * - 64 位小写 hex 不可逆 UID
 * - 扁平白名单 properties，绝不采集 PII / Prompt / SQL / 路径 / 坐标 / API Key
 *
 * Frozen end-to-end contract for the duckmap telemetry system (Client TS <-> Server API <-> MySQL DDL).
 *
 * Strictly follows:
 * - Off by default (opt-in) in the open-source edition; active only when explicitly enabled, can be turned off anytime in settings, and supports env-var hard disable
 * - Minimized collection: anonymous metrics such as tool-call success rates only; never collect PII / prompts / SQL / paths / coordinates / API keys
 * - Irreversible 64-bit lowercase hex UID
 * - Flat allowlisted properties; never collect PII / prompts / SQL / paths / coordinates / API keys
 */

export const TELEMETRY_APP_ID = 'duckmap' as const
export const TELEMETRY_SCHEMA_VERSION = 1 as const
export const TELEMETRY_CONSENT_VERSION = '2.0' as const
export const TELEMETRY_NOTICE_VERSION = '1.0' as const
export const TELEMETRY_PUBLIC_CLIENT_TAG = 'duckmap-telemetry-v1' as const
export const DEFAULT_TELEMETRY_ENDPOINT = 'https://telemetry.duckmap.app'

export type ConsentStatus = 'unset' | 'granted' | 'declined'
export type TelemetryEventSource = 'host' | 'client'
export type TelemetryEventStatus = 'ok' | 'error' | 'canceled'
export type TelemetryRuntime = 'node-host' | 'electron' | 'web'
export type TelemetryOs = 'darwin' | 'win32' | 'linux' | 'unknown'
export type TelemetryArch = 'arm64' | 'x64' | 'ia32' | 'unknown'
export const TELEMETRY_SURFACES = ['dsh', 'mcp', 'standalone'] as const
export type TelemetrySurface = (typeof TELEMETRY_SURFACES)[number]

export const TELEMETRY_EVENT_TYPES = [
  'lifecycle',
  'session',
  'tool',
  'map',
  'export',
  'project',
  'error',
  'ui',
] as const
export type TelemetryEventType = (typeof TELEMETRY_EVENT_TYPES)[number]

export const FEEDBACK_CATEGORIES = [
  'bug',
  'feature',
  'performance',
  'ux',
  'gis_accuracy',
  'other',
] as const
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number]

/**
 * 冻结事件白名单：event_name -> 所属 event_type 与允许的扁平 properties 键集合。
 * 任何未登记的事件名或属性键均在客户端入口丢弃/剔除。
 *
 * Frozen event allowlist: event_name -> owning event_type plus the set of allowed flat property keys.
 * Any unregistered event name or property key is dropped/stripped at the client entry point.
 */
export const EVENT_CATALOG: Readonly<
  Record<string, { readonly type: TelemetryEventType; readonly allowedProps: readonly string[] }>
> = {
  // lifecycle
  'plugin.activated': {
    type: 'lifecycle',
    allowedProps: ['enabled', 'has_amap_key', 'has_tianditu_key', 'has_vision_cfg', 'has_postgis_cfg'],
  },
  'plugin.enabled_changed': {
    type: 'lifecycle',
    allowedProps: ['enabled'],
  },
  // session
  'session.gis_entered': {
    type: 'session',
    allowedProps: ['trigger'],
  },
  'session.gis_exited': {
    type: 'session',
    allowedProps: ['gis_duration_ms'],
  },
  'session.model_changed': {
    type: 'session',
    allowedProps: ['prev_model_provider', 'prev_model_name'],
  },
  'session.ended': {
    type: 'session',
    allowedProps: ['layer_count_bucket', 'tool_call_count', 'gis_duration_ms'],
  },
  // tool
  'tool.invoked': {
    type: 'tool',
    allowedProps: ['tool_name', 'dispatch_mode', 'result_ok'],
  },
  // map
  'map.basemap_switched': {
    type: 'map',
    allowedProps: ['basemap_id'],
  },
  'map.layer_imported': {
    type: 'map',
    allowedProps: ['file_ext', 'feature_count_bucket', 'entry_channel', 'http_status'],
  },
  'map.layer_exported': {
    type: 'map',
    allowedProps: ['file_ext', 'http_status'],
  },
  'map.layer_styled': {
    type: 'map',
    allowedProps: ['style_mode', 'action'],
  },
  'map.measure_used': {
    type: 'map',
    allowedProps: ['geom_type'],
  },
  'map.draw_saved': {
    type: 'map',
    allowedProps: ['geom_type', 'feature_count_bucket'],
  },
  'map.render_error': {
    type: 'map',
    allowedProps: ['renderer', 'error_name'],
  },
  // export
  'export.completed': {
    type: 'export',
    allowedProps: ['size_preset', 'quality_2x', 'extent', 'has_legend', 'trigger'],
  },
  'export.sent_to_agent': {
    type: 'export',
    allowedProps: ['size_preset', 'quality_2x', 'extent', 'has_legend', 'trigger'],
  },
  'export.cancelled': {
    type: 'export',
    allowedProps: ['trigger'],
  },
  // project
  'project.saved': {
    type: 'project',
    allowedProps: ['format', 'save_target', 'layer_count_bucket'],
  },
  'project.imported': {
    type: 'project',
    allowedProps: ['format', 'import_mode', 'layer_count_bucket'],
  },
  // ui
  'ui.panel_toggled': {
    type: 'ui',
    allowedProps: ['panel', 'collapsed'],
  },
  'ui.panel_resized': {
    type: 'ui',
    allowedProps: ['panel'],
  },
  'ui.gis_assistant_triggered': {
    type: 'ui',
    allowedProps: ['trigger'],
  },
  // error
  'error.host_route': {
    type: 'error',
    allowedProps: ['route_key', 'http_status', 'error_name'],
  },
  'error.client_runtime': {
    type: 'error',
    allowedProps: ['error_name', 'source_area'],
  },
  'error.worker_job': {
    type: 'error',
    allowedProps: ['job_kind', 'error_name'],
  },
}

export type FlatPropertyValue = string | number | boolean | null
export type TelemetryProperties = Record<string, FlatPropertyValue>

export interface TelemetryEnv {
  /** 运行形态：dsh / mcp / standalone。 / Runtime surface: dsh / mcp / standalone. */
  surface: TelemetrySurface
  /** 调用方 Agent / MCP 客户端 / 宿主名称（如 mcp clientInfo.name）。 / Calling agent / MCP client / host name (e.g. MCP clientInfo.name). */
  host_name: string
  /** 调用方 Agent / MCP 客户端 / 宿主版本（如 mcp clientInfo.version）。 / Calling agent / MCP client / host version (e.g. MCP clientInfo.version). */
  host_version: string
  /** 旧版兼容字段：仅 DSH 场景填写真实 DSH 版本，其余为 unknown。 / Legacy compatibility field: real DSH version only for DSH; otherwise unknown. */
  dsh_version: string
  plugin_version: string
  os: TelemetryOs
  arch: TelemetryArch
  locale: string
  runtime: TelemetryRuntime
}

export interface TelemetryEventEnvelope {
  event_id: string
  event_source: TelemetryEventSource
  event_type: TelemetryEventType
  event_name: string
  client_ts: number
  session_id: string | null
  model_provider: string | null
  model_name: string | null
  status: TelemetryEventStatus
  error_code: string | null
  duration_ms: number | null
  properties: TelemetryProperties
}

export interface TelemetryBatchPayload {
  schema_version: typeof TELEMETRY_SCHEMA_VERSION
  app_id: typeof TELEMETRY_APP_ID
  sent_at: number
  uid: string
  consent: {
    granted: true
    version: string
  }
  deletion_token_hash?: string
  env: TelemetryEnv
  events: TelemetryEventEnvelope[]
}

export interface TelemetryFeedbackPayload {
  schema_version: typeof TELEMETRY_SCHEMA_VERSION
  app_id: typeof TELEMETRY_APP_ID
  sent_at: number
  uid: string
  consent: {
    granted: boolean
    version: string
  }
  env: TelemetryEnv
  feedback_id: string
  client_ts: number
  session_id: string | null
  model_provider: string | null
  model_name: string | null
  rating?: 1 | 2 | 3 | 4 | 5
  category: FeedbackCategory
  comment: string
  context_tags?: string[]
}

export interface TelemetryDeletePayload {
  schema_version: typeof TELEMETRY_SCHEMA_VERSION
  app_id: typeof TELEMETRY_APP_ID
  sent_at: number
  uid: string
  deletion_secret: string
}

export type UidSource = 'machine-id' | 'env-fingerprint' | 'random-fallback'

export interface TelemetryStoredConfig {
  enabled: boolean
  consentStatus: ConsentStatus
  consentVersion: string
  uid: string | null
  uidAlgoVersion: number
  uidSource: UidSource | null
  resetEpoch: number
  sessionSalt: string | null
  deletionSecret: string | null
  deletionTokenSynced: boolean
  /** 已确认的首次提示版本（与当前 TELEMETRY_NOTICE_VERSION 不一致时需再次提示）。 / Acknowledged first-run notice version (re-notify when it differs from the current TELEMETRY_NOTICE_VERSION). */
  noticeAcknowledgedVersion: string | null
  updatedAt: number
}

export interface TelemetryConfigView {
  enabled: boolean
  consentStatus: ConsentStatus
  consentVersion: string
  lockedByEnv: boolean
  hasLocalIdentity: boolean
  uidPreview: string | null
  /**
   * 本地已持久化的完整匿名支持 ID（64 位小写 hex），仅用于用户主动复制并提供给支持排查；
   * 尚未持久化匿名身份时为 null（读取本视图绝不触发身份派生或系统探测）。
   * Full persisted anonymous Support ID (64-char lowercase hex) for users to copy when requesting support;
   * null when no anonymous identity has been persisted yet (reading this view never triggers identity derivation or system probing).
   */
  supportId?: string | null
  /** 当前版本的首次进入提示是否已确认。 / Whether the current first-run notice version has been acknowledged. */
  noticeAcknowledged: boolean
}

export interface TelemetryPluginConfig {
  /** 在 cordis.patch.yml 中强制禁用遥测。 / Force-disable telemetry in cordis.patch.yml. */
  disabled?: boolean
  /** 自定义采集端点（默认 https://telemetry.duckmap.app；留空则不上报）。 / Custom collection endpoint (defaults to https://telemetry.duckmap.app; empty disables reporting). */
  endpoint?: string
}

export interface TrackEventInput {
  source: TelemetryEventSource
  type: TelemetryEventType
  name: string
  rawSessionId?: string
  modelProvider?: string | null
  modelName?: string | null
  status?: TelemetryEventStatus
  errorCode?: string | null
  durationMs?: number | null
  properties?: Record<string, unknown>
  clientTs?: number
  eventId?: string
}

export interface FeedbackInput {
  rawSessionId?: string
  rating?: number
  category: FeedbackCategory
  comment: string
  contextTags?: string[]
}
