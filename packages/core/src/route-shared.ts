/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主无关的完整 WebGIS 配置与路由共享上下文（RouteApi）。
 * 彻底移除 Cordis `ctx: Context`，改以 `runtime: HostRuntime` 统一提供日志、凭据、工作区与视觉能力。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { BasemapSchemesState, CustomMapService } from '@duckmap/shared'
import type { AmapConfig } from './amap-config.js'
import type { DataSourcesManager } from './datasources-manager.js'
import type { DbManager } from './db-manager.js'
import type { DuckDbOptions } from './duckdb.js'
import type { GisLayer } from './geo-processing.js'
import type { PostgisConfig } from './postgis.js'
import type { HostRuntime } from './runtime/host-runtime.js'
import type { Seqs } from './runtime/route-types.js'
import type { WebgisState } from './session-state.js'
import type { SessionMessageStore } from './messages/store.js'
import type { AnalysisActionRecorder } from './messages/actions.js'
import type { SessionCommitQueue } from './session-commit.js'
import type { SessionRegistry } from './session-registry.js'
import type { SqlStudioManager } from './sql-studio/manager.js'
import type { TelemetryPluginConfig } from './telemetry/types.js'
import type { TiandituConfig } from './tianditu-config.js'
import type { CartoConfig } from './carto-config.js'
import type { Tile3DConfig } from './tile3d-config.js'
import type { VisionConfig } from './vision-chain.js'
import type { BindProjectToWorkspaceResult } from './workspace-autosave.js'

export type { Seqs } from './runtime/route-types.js'

export interface DuckMapConfig {
  baseTileUrl: string
  amapKey?: string
  tiandituKey?: string
  cartoKey?: string
  cesiumIonToken?: string
  googleMapsApiKey?: string
  defaultDataset?: string
  referenceOnImport?: boolean
  vision?: VisionConfig
  postgis?: PostgisConfig
  duckdb?: DuckDbOptions
  telemetry?: TelemetryPluginConfig
  /** 可选自定义静态资产目录（指向 maplibre-gl.css / earcut-worker.js / draco 等资源）。 */
  assetsDir?: string
}

export type Config = DuckMapConfig

export interface RouteApi {
  runtime: HostRuntime
  config: DuckMapConfig
  /** 当前进程实例唯一代际标识（格式 `proc-<pid>-<hex>`），供前端识别后端重启与隔离临时目录。 */
  readonly instanceId?: string
  /** 单会话严格模式绑定的唯一会话 ID（向后兼容；优先使用 sessionRegistry.activeSessionId）。 */
  readonly strictSessionId?: string
  /** 进程内受控会话白名单注册表（混合双层隔离模型）。 */
  readonly sessionRegistry?: SessionRegistry
  baseTileUrl: string
  stateFor: (sessionId?: string) => WebgisState
  seqs: Seqs
  db: DbManager
  datasources: DataSourcesManager
  effectivePostgis: () => PostgisConfig
  effectiveVision: () => VisionConfig | null
  effectiveAmap: () => AmapConfig
  effectiveTianditu: () => TiandituConfig
  effectiveCarto: () => CartoConfig
  effectiveTile3D: () => Tile3DConfig
  tile3dCfg: { get: () => Tile3DConfig | null; set: (cfg: Tile3DConfig) => void }
  tile3dFile: string
  amapCfg: { get: () => AmapConfig | null; set: (cfg: AmapConfig) => void }
  amapFile: string
  activateGisSessions: Map<string, number>
  bumpActivateGis: (sessionId?: string) => void
  tiandituCfg: { get: () => TiandituConfig | null; set: (cfg: TiandituConfig) => void }
  tiandituFile: string
  cartoCfg: { get: () => CartoConfig | null; set: (cfg: CartoConfig) => void }
  cartoFile: string
  dropLayerResources: (layer: GisLayer) => void
  visionCfg: { get: () => VisionConfig | null; set: (cfg: VisionConfig | null) => void }
  postgisCfg: { get: () => PostgisConfig | null; set: (cfg: PostgisConfig | null) => void }
  visionFile: string
  postgisFile: string
  renderFile?: string
  servicesFile: string
  mapServicesFile: string
  basemapSchemesFile: string
  /** 可选多目录静态资产搜索链（优先于 packages/core/assets/）。 */
  readonly assetDirs?: readonly string[]
  customServicesCache: { get: () => CustomMapService[]; set: (v: CustomMapService[]) => void }
  basemapSchemesCache: { get: () => BasemapSchemesState; set: (v: BasemapSchemesState) => void }
  postgisPasswordRef: string
  sseClients: Map<string, Set<ServerResponse>>
  sseStateHash: Map<string, string>
  stateFingerprint: (st: WebgisState) => string
  /** 单会话提交短锁（仅保护状态提交，不包裹长耗时计算）。 */
  commitQueue?: SessionCommitQueue
  /** 主动通知当前会话状态已变更（按需递增 layersRev 并推送 SSE `event: state`）。 */
  notifyStateChanged?: (sessionId?: string, opts?: { bumpRev?: boolean }) => number
  sqlStudio: SqlStudioManager
  /** 按会话隔离的消息与诊断日志（内存态；保存地图时持久化到 .dmap 同级目录 / .dmapkg 内嵌）。 */
  messages: SessionMessageStore
  /** 分析动作（SQL Console / 空间大数据）生命周期记录器，统一推送到消息中心。 */
  analysisActions: AnalysisActionRecorder
  /**
   * 将刚打开/导入的地图工程绑定到当前会话工作区：
   * - 工作区可用：外部 `.dmap`/只读包复制为 `<workdir>/maps/<name>.dmap`（不修改原文件）；
   * - 工作区不可用：清除外部绑定并标记 `autoSave.status = 'no-workspace'`（绝不误报已保存）。
   */
  bindProjectToWorkspace?: (
    sessionId: string | undefined,
    opts?: { clientCwd?: string; sourcePath?: string },
  ) => Promise<BindProjectToWorkspaceResult>
}

export type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  sessionId: string | undefined,
  state: WebgisState,
  api: RouteApi,
) => void | Promise<void>

export type RouteMatcher = (pathname: string, method: string) => boolean

export interface RouteDef {
  match: RouteMatcher
  h: RouteHandler
}

export const route = (method: 'GET' | 'POST' | null, path: string, h: RouteHandler): RouteDef => ({
  match: (p, m) => p === path && (method === null || m === method),
  h,
})
