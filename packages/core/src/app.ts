/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * @duckmap/core 统一应用装配器（createDuckMapApp）。
 * 替代原 1,215 行耦合 DSH 的 src/index.ts，将状态存储、DuckDB、SQL Console、多数据源、
 * 60+ HTTP 路由（含回环/同源信任围栏）与 50+ 跨宿主 Agent 工具收敛为单一宿主无关入口：
 * - `adapter-dsh`：注入 `DshHostRuntime`，把 `app.handleHttpRequest` 挂到 `ctx.webServer`，把 `app.tools` 桥接到 `ctx.tools`；
 * - `adapter-mcp`：注入 `LocalHostRuntime`，把 `app.tools` 注册到 MCP Server，把 `app.handleHttpRequest` 挂到本地浏览器工作台；
 * - `apps/studio`：Electron 主进程直接托管 `createDuckMapApp` + `@duckmap/web-ui/dist-spa`。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  AMAP_VEC_TILES,
  emptyBasemapSchemesState,
  type AgentsStatusResponse,
  type BasemapSchemesState,
  type CustomMapService,
} from '@duckmap/shared'
import { AMAP_KEY_REF, type AmapConfig, type AmapStored } from './amap-config.js'
import { arrowCacheClearSession } from './arrow-cache.js'
import { applyDmapProjectToState, isDmapFileName, parseDmapProjectFromPath } from './dmap-project.js'
import { createDataSourcesManager } from './datasources-manager.js'
import { createDbManager } from './db-manager.js'
import { registerDbTools } from './db-tools.js'
import { getDuckDb, type OrphanSweepResult } from './duckdb.js'
import { createFullTableAttrFilter } from './duckdb/attr-filter.js'
import { summarizeFullField } from './duckdb/field-summary.js'
import { ingestBigGeojson } from './duckdb/ingestion.js'
import { filterFullLocation } from './duckdb/location-filter.js'
import { registerDuckDbTools } from './duckdb-tools.js'
import { isWebgisRouteBlocked, loadPluginEnabled } from './enabled.js'
import { disposeAllPlans, disposePlansForSession } from './formats/plan-store.js'
import { sweepDeadProcTempDirs, writeFileAtomic } from './fs-atomic.js'
import { GeoJobRunner } from './geo-jobs.js'
import { registerGeoTools } from './geo-tools.js'
import { registerGisAssistantSkill, registerGisAssistantTools } from './gis-assistant-skill.js'
import { isUnsafeDefaultWorkdir, resolveSessionWorkDirDetailed } from './host-workdir.js'
import {
  handleHtmlPaneAsset,
  handleHtmlPaneClose,
  handleHtmlPaneOpen,
  registerHtmlPaneTools,
  revokeHtmlPaneTokensForSession,
} from './html-panes.js'
import { headerString, isLoopbackHost, isTrustedLocalRequest, json, jsonError, notFound, readBody } from './http-utils.js'
import { fail, pickText, requestLocale, say, sayT } from './i18n.js'
import { localizeRuntimeList, localizeRuntimeText, localizedErrorText } from './runtime-error-i18n.js'
import type { DuckMapLocale } from '@duckmap/shared/locale'
import { dropLayerResources } from './layer-resources.js'
import { registerLocatorTool } from './locator-tools.js'
import { registerMapInteractionTools } from './map-interaction-tools.js'
import { readBasemapSchemes, readCustomMapServices } from './map-resources-io.js'
import {
  SessionMessageStore,
  classifyHttpFailure,
  AnalysisActionRecorder,
  classifyToolOutcome,
  handleMessagesAck,
  handleMessagesClear,
  handleMessagesClient,
  handleMessagesGet,
  buildMessagesSidecarText,
  isResponseLogged,
  restoreMessagesFromSidecar,
  restoreMessagesFromText,
  saveMessagesSidecar,
  shouldObserveRoute,
} from './messages/index.js'
import { registerPixelTools } from './pixel-tools.js'
import type { PostgisConfig } from './postgis.js'
import { registerRgisProjectTools } from './rgis-tools.js'
import { route, type DuckMapConfig, type RouteApi, type RouteDef } from './route-shared.js'
import { handleBasemapExtract } from './routes-basemap.js'
import {
  handleAmapConfigGet,
  handleAmapConfigPost,
  handlePostgisAction,
  handlePostgisConfigGet,
  handlePostgisConfigPost,
  handleRenderConfigGet,
  handleRenderConfigPost,
  handleTiandituConfigGet,
  handleTiandituConfigPost,
  handleCartoConfigGet,
  handleCartoConfigPost,
  handleTile3DConfigGet,
  handleTile3DConfigPost,
  handleVisionConfigGet,
  handleVisionConfigPost,
} from './routes-config.js'
import { loadRenderConfig } from './render-config.js'
import {
  handleDataSourcesAddTable,
  handleDataSourcesDefault,
  handleDataSourcesGet,
  handleDataSourcesPost,
  handleDataSourcesRemove,
  handleDataSourcesTables,
  handleDataSourcesTest,
} from './routes-datasources.js'
import { handleAttachment, handleExportImage } from './routes-export.js'
import {
  handleExport,
  handleExportLayer,
  handleImport,
  handleInspectFile,
  handleLayerAction,
  handleLayerMeta,
  handleLoadLocal,
  handleLoadMapLocal,
  handleProjectExport,
  handleProjectExportOptions,
  handleProjectSave,
  handleProjectSidecar,
} from './routes-layers.js'
import {
  handleBasemapSchemesActivate,
  handleBasemapSchemesGet,
  handleBasemapSchemesPost,
  handleBasemapSchemesRemove,
  handleMapServicesCustomPost,
  handleMapServicesCustomRemove,
  handleEsriVectorStyle,
  handleMapServicesGet,
  handleMapServicesTest,
} from './routes-map-resources.js'
import {
  handleEvents,
  handleServicesGet,
  handleServicesPost,
  handleServicesRemove,
  handleServicesVisibility,
  handleStaticAsset,
} from './routes-misc.js'
import { handleOnlineAdd } from './routes-online.js'
import { handlePick } from './routes-pick.js'
import {
  handleBasemapSync,
  handleExportSelectedFeatures,
  handleLayerFields,
  handleSelectAttr,
  handleSelectClear,
  handleSelectSpatial,
} from './routes-selection.js'
import { sqlStudioRouteDefs } from './routes-sqlstudio.js'
import { createHistoryHandlers } from './routes-history.js'
import { SessionHistoryStore, snapshotLayersRef } from './session-history.js'
import type { GisLayer } from './geo-processing.js'
import { normalizeResultCitation } from '@duckmap/shared/citation'
import {
  handleArrow,
  handleArrowAttr,
  handleArrowRid,
  handleDataset,
  handleGisResult,
  handleLayerAttrs,
  handleLayerRender,
  handleLayerRow,
  handlePluginConfig,
  handleState,
  handleStatus,
  handleViewportSync,
} from './routes-state.js'
import { handleTileAsset, isTileTokenStaticRead } from './routes-tiles.js'
import {
  InMemoryCoreToolRegistrar,
  type CoreToolHost,
  type CoreToolRegistrar,
  type CoreToolSpec,
} from './runtime/core-tool.js'
import { ExtensionRegistry, type DuckMapCoreInitContext, type DuckMapExtension } from './runtime/extension.js'
import { PluginManager, PluginManagerError, PLUGIN_MAX_TGZ_BYTES } from './runtime/plugin-manager.js'
import { createStandaloneRuntime, type HostKind, type HostRuntime } from './runtime/host-runtime.js'
import { createInitialSeqs, type CoreRouteApi } from './runtime/route-types.js'
import { SessionCommitQueue } from './session-commit.js'
import { InProcessExecutor, type SessionExecutor } from './session-executor.js'
import { SessionRegistry, SessionRegistryError, type ManagedSessionRecord, type ManagedSessionRole, type SessionComputeMode } from './session-registry.js'
import {
  DEFAULT_SNAPSHOT_MAX_AGE_MS,
  DEFAULT_SNAPSHOT_MAX_BYTES,
  DEFAULT_SNAPSHOT_MAX_COUNT,
  deleteSessionMeta,
  getSessionSnapshotPath,
  listSessionSnapshots,
  loadSessionMeta,
  loadSessionSnapshot,
  saveSessionMeta,
  saveSessionSnapshot,
  type SaveSessionSnapshotResult,
  type SessionSnapshotMeta,
} from './session-snapshots.js'
import { SessionStateStore, type WebgisState } from './session-state.js'
import {
  autoSaveWorkspaceMap,
  deleteWorkspaceMapFiles,
  hasAutoSaveableContent,
  isInsideWorkspaceMaps,
  isWorkspaceAutoSaveDisabled,
  listWorkspaceMaps,
  readProjectFileBaseline,
  renameWorkspaceMap,
  resolveWorkspaceMapsDir,
  setProjectFileBaseline,
  workspaceRelativePath,
  type AutoSaveWorkspaceMapResult,
  type BindProjectToWorkspaceResult,
} from './workspace-autosave.js'
import { isRealPathInsideWorkspace } from './local-path.js'
import { readSessionTitleSafe } from './host-workdir.js'
import { createSqlStudioManager } from './sql-studio/manager.js'
import { TelemetryEngine, type TelemetryContextResolverLike } from './telemetry/engine.js'
import { createTelemetryRouteHandlers } from './telemetry/routes-telemetry.js'
import { TIANDITU_KEY_REF, type TiandituConfig, type TiandituStored } from './tianditu-config.js'
import { CARTO_KEY_REF, type CartoConfig, type CartoStored } from './carto-config.js'
import {
  handleTile3DAdd,
  handleTile3DAsset,
  registerTile3DTools,
  revokeTile3dTokensForSession,
} from './tile3d.js'
import {
  CESIUM_ION_TOKEN_REF,
  GOOGLE_3DTILES_KEY_REF,
  type Tile3DConfig,
  type Tile3DStored,
} from './tile3d-config.js'
import type { VisionConfig } from './vision-chain.js'
import { awaitBasemapExtraction } from './wait-utils.js'

const STATIC_ASSET_PATHS = new Set([
  '/webgis/maplibre-gl.css',
  '/webgis/maplibre-gl-csp-worker.js',
  '/webgis/earcut-worker.js',
  '/webgis/gis.js',
  '/webgis/deck.js',
  '/webgis/tile3d.js',
  '/webgis/draw.js',
  '/webgis/export.js',
  '/webgis/draco_decoder.wasm',
  '/webgis/draco_wasm_wrapper.js',
  '/webgis/sqlstudio.js',
  '/webgis/dash.js',
])

export interface CreateDuckMapAppOptions {
  runtime?: HostRuntime
  config?: Partial<DuckMapConfig>
  extensions?: readonly DuckMapExtension[]
  telemetryContextResolver?: TelemetryContextResolverLike
  /** 受控会话白名单模式的主会话 ID（兼容原单会话严格模式；启用后拒绝未知 sessionId 懒建桶）。 */
  strictSessionId?: string
  /**
   * 无主会话的受控白名单模式（供共享本地守护进程使用）：
   * 启用后拒绝未知 sessionId 懒建桶，会话由外部显式注册接口加入。
   */
  sessionWhitelist?: boolean
  /** 单进程最多允许并存的受控会话数（默认 8）。 */
  maxSessions?: number
  /** 非活跃对照/闲置会话自动脱水休眠超时（毫秒；默认 30 分钟，传 0 关闭后台定时脱水）。 */
  sessionDehydrateMs?: number
  /** 单会话 `.dmap` 自动快照体积上限（字节；默认 5MB）。 */
  snapshotMaxBytes?: number
  /** 历史快照最大保留时长（毫秒；默认 7 天）。 */
  snapshotMaxAgeMs?: number
  /** 历史快照最多保留份数（默认 30 份）。 */
  snapshotMaxCount?: number
  /** 可选合规检测回调：返回 true（Air-Gapped 模式）时禁止自动落盘快照。 */
  isAirGapped?: () => boolean
  /** 工作空间自动保存防抖时长（毫秒；默认 1200ms；传 0 禁用后台定时防抖但仍支持显式 flush）。 */
  autoSaveDebounceMs?: number
  /** 宿主默认界面语言（未显式传入 exec.locale 或会话语言时用于工具结果/消息本地化；默认 zh）。 */
  defaultLocale?: DuckMapLocale
  /** 是否注册像素↔经纬度换算工具（`webgis_project` / `webgis_unproject`）；默认 false（仅宿主显式开启时注册）。 */
  enablePixelTools?: boolean
  /** 可选多目录静态资产搜索链（按序优先于 `packages/core/assets/` 解析，严防路径穿越与 symlink 逃逸）。 */
  assetDirs?: readonly string[]
  /** 后台孤儿内存表定时扫描间隔（毫秒；默认 5 分钟；传 0 关闭后台定时扫描但仍支持手动调用 sweepOrphanTables）。 */
  orphanGcIntervalMs?: number
  /**
   * 可选本机 Agent 状态与连接统计提供器（供 `GET /webgis/agents/status[?refresh=1]` 使用）。
   * 未注入时（例如嵌入式宿主）返回 `{ ok: true, supported: false, ..., agents: [], cli: null }`，零探测零泄露。
   */
  getAgentsStatus?: (opts: { refresh?: boolean }) => Promise<AgentsStatusResponse> | AgentsStatusResponse
}

export interface DuckMapHealthSnapshot {
  ok: true
  pid: number
  instanceId: string
  /** 当前宿主运行形态标识（'dsh' | 'mcp' | 'studio' | 'desktop' | 'standalone'）。 */
  hostKind: HostKind
  /** 当前计算执行面标识（单进程默认等于 instanceId；多实例模式映射具体子 Worker ID）。 */
  workerId: string
  sessionId: string | null
  uptimeMs: number
  duckdbRunning: boolean
  duckdbTables: number
  activeSessions: number
  registeredSessions: number
  dehydratedSessions: number
  layerCount: number
  layersRev: number
  sseClients: number
  memoryRssMb: number
  activeGeoJobs: number
  queuedGeoJobs: number
}

export interface SessionResumeResult {
  ok: boolean
  sessionId: string
  restored: boolean
  layerCount: number
  snapshotPath?: string
  error?: string
}

export interface DuckMapApp {
  readonly instanceId: string
  readonly procTempRoot: string
  readonly strictSessionId?: string
  readonly sessionRegistry: SessionRegistry
  /** 会话计算执行面调度器（单进程默认 InProcessExecutor；多实例模式可替换为子进程分发器）。 */
  readonly executor: SessionExecutor
  readonly runtime: HostRuntime
  readonly config: DuckMapConfig
  readonly routeApi: RouteApi
  readonly commitQueue: SessionCommitQueue
  readonly tools: CoreToolRegistrar
  readonly systemPrompts: ReadonlyMap<string, string>
  readonly extensions: ExtensionRegistry
  /** 中性本地插件管理器（~/.duckmap/plugins/ 安装、状态机与热生效）。 */
  readonly plugins: PluginManager
  readonly telemetry: TelemetryEngine
  /** 只读进程与会话健康快照（供 `/webgis/health` 与运维看门狗使用，不触发懒建桶）。 */
  getHealth(): DuckMapHealthSnapshot
  /** 标准 node:http 请求入口（挂载 `/webgis/*` 信任围栏、启停护栏与 60+ 业务路由）。 */
  handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void>
  /** 将指定会话脱水休眠：保存轻量 `.dmap` 快照并释放内存/DuckDB 资源，保留白名单注册以便懒唤醒。 */
  dehydrateSession(sessionId: string): Promise<SaveSessionSnapshotResult>
  /** 从磁盘快照懒唤醒指定会话（并发请求自动串行防重复加载）。 */
  rehydrateSession(sessionId: string): Promise<SessionResumeResult>
  /** 注册并从 `~/.duckmap/sessions/<id>.dmap` 恢复指定历史会话。 */
  resumeSession(sessionId: string, opts?: { activate?: boolean; label?: string }): Promise<SessionResumeResult>
  /** 列出本地可恢复的历史会话快照。 */
  listSnapshots(): Promise<SessionSnapshotMeta[]>
  /** 立即冲刷指定会话的工作空间自动保存（`<workdir>/maps/<name>.dmap`）。 */
  flushWorkspaceAutoSave(sessionId?: string, clientCwd?: string): Promise<AutoSaveWorkspaceMapResult>
  /** 持久化指定会话的工作区与工程侧车元数据（`~/.duckmap/sessions/<id>.meta.json`）。 */
  persistSessionMeta(sessionId: string): Promise<boolean>
  /** 清理指定会话的内存、Arrow 缓存、DuckDB 临时表、解压目录与本地文件令牌。 */
  disposeSession(sessionId: string): void
  /** 执行一次 DuckDB `:memory:` 孤儿表回收（自动避让活跃会话图层、扩展声明表、已 pin 表与宽限期内新表）。 */
  sweepOrphanTables(opts?: { graceMs?: number; dryRun?: boolean }): Promise<OrphanSweepResult>
  /** 按会话隔离的消息与诊断日志存储。 */
  readonly messages: SessionMessageStore
  /** 分析动作生命周期记录器（SQL Console / 空间大数据 → 消息中心）。 */
  readonly analysisActions: AnalysisActionRecorder
  /** 启动期持久化配置与凭据水合完成 Promise（含旧明文凭据一次性迁移）。 */
  readonly configReady: Promise<void>
  /** 关闭所有资源（先自动快照，再回收 Sessions / PlanStore / DuckDB / PostGIS / GeoJobRunner / Telemetry / Extensions / TempDir）。 */
  dispose(): Promise<void>
}

export function createDuckMapApp(opts: CreateDuckMapAppOptions = {}): DuckMapApp {
  const startedAt = Date.now()
  const instanceId = `proc-${process.pid}-${randomBytes(4).toString('hex')}`
  const strictSessionId = opts.strictSessionId?.trim() || undefined
  const getAgentsStatus = opts.getAgentsStatus
  const sessionRegistry = new SessionRegistry({
    ...(strictSessionId ? { primarySessionId: strictSessionId } : {}),
    ...(opts.sessionWhitelist === true ? { enforceWhitelist: true } : {}),
    maxSessions: opts.maxSessions ?? 8,
    defaultWorkerId: instanceId,
  })
  const sessionDehydrateMs = opts.sessionDehydrateMs ?? 30 * 60_000
  const orphanGcIntervalMs = opts.orphanGcIntervalMs ?? 5 * 60_000
  const autoSaveDebounceMs = opts.autoSaveDebounceMs ?? 1200
  const snapshotMaxBytes = opts.snapshotMaxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES
  const snapshotMaxAgeMs = opts.snapshotMaxAgeMs ?? DEFAULT_SNAPSHOT_MAX_AGE_MS
  const snapshotMaxCount = opts.snapshotMaxCount ?? DEFAULT_SNAPSHOT_MAX_COUNT
  const rehydrateInFlight = new Map<string, Promise<SessionResumeResult>>()
  const autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const autoSaveInFlight = new Map<string, Promise<AutoSaveWorkspaceMapResult>>()
  const autoSavePendingCwd = new Map<string, string>()
  const duckTmpBase = join(tmpdir(), 'dsh-duckmap-duckdb')
  const procTempRoot = join(duckTmpBase, instanceId)
  const runtime = opts.runtime ?? createStandaloneRuntime()
  const duckdbConfig = {
    ...(opts.config?.duckdb ?? {}),
    tempDirectory: opts.config?.duckdb?.tempDirectory ?? join(procTempRoot, 'spill'),
  }
  const config: DuckMapConfig = {
    baseTileUrl: opts.config?.baseTileUrl ?? AMAP_VEC_TILES,
    ...opts.config,
    duckdb: duckdbConfig,
  }
  // 异步清理已退出 PID 的孤儿临时目录（绝不误删运行中其他进程的目录）
  void sweepDeadProcTempDirs(duckTmpBase, { skipName: instanceId }).catch(() => {})

  const dataDir = runtime.dataDir
  const visionFile = join(dataDir, 'webgis-vision.json')
  const postgisFile = join(dataDir, 'webgis-postgis.json')
  const dbSchemaFile = join(dataDir, 'webgis-dbschema.json')
  const amapFile = join(dataDir, 'webgis-amap.json')
  const tiandituFile = join(dataDir, 'webgis-tianditu.json')
  const cartoFile = join(dataDir, 'webgis-carto.json')
  const tile3dFile = join(dataDir, 'webgis-tile3d.json')
  const servicesFile = join(dataDir, 'webgis-services.json')
  const mapServicesFile = join(dataDir, 'webgis-map-services.json')
  const basemapSchemesFile = join(dataDir, 'webgis-basemap-schemes.json')
  const datasourcesFile = join(dataDir, 'webgis-datasources.json')
  const enabledFile = join(dataDir, 'webgis-enabled.json')
  const renderFile = join(dataDir, 'webgis-render.json')
  const databasesFile = join(dataDir, 'webgis-studio-databases.json')
  const postgisPasswordRef = 'WEBGIS_POSTGIS_PASSWORD'

  let visionVal: VisionConfig | null = null
  let postgisVal: PostgisConfig | null = null
  let amapVal: AmapConfig | null = null
  let tiandituVal: TiandituConfig | null = null
  let cartoVal: CartoConfig | null = null
  let tile3dVal: Tile3DConfig | null = null
  let customServicesVal: CustomMapService[] = []
  let basemapSchemesVal: BasemapSchemesState = emptyBasemapSchemesState()

  const sseClients = new Map<string, Set<ServerResponse>>()
  const sseStateHash = new Map<string, string>()
  const activateGisSessions = new Map<string, number>()
  let activateSeq = 0

  const stateFingerprint = (st: WebgisState): string =>
    JSON.stringify({
      l: st.layers.map((x) => [x.id, x.rev, x.visible, x.featureCount, x.color, x.mode, x.name, x.groupId ?? '']),
      g: st.layerGroups.map((g) => [g.id, g.name, g.collapsed]),
      nav: st.navigate?.id ?? 0,
      exp: st.exportRequest?.seq ?? 0,
      cap: st.capture?.seq ?? 0,
      bm: st.basemap?.id ?? '',
      hp: st.htmlPanes.map((p) => p.id),
    })

  async function flushWorkspaceAutoSave(
    sessionId?: string,
    clientCwd?: string,
  ): Promise<AutoSaveWorkspaceMapResult> {
    const key = sessionId?.trim() || 'anon'
    const existingTimer = autoSaveTimers.get(key)
    if (existingTimer) {
      clearTimeout(existingTimer)
      autoSaveTimers.delete(key)
    }
    if (!store.has(key)) return { saved: false, reason: 'no-layers' }
    const st = store.get(key)
    if (!hasAutoSaveableContent(st)) return { saved: false, reason: 'no-layers' }

    const prev = autoSaveInFlight.get(key)
    const run = (async (): Promise<AutoSaveWorkspaceMapResult> => {
      if (prev) await prev.catch(() => {})
      if (!store.has(key)) return { saved: false, reason: 'no-layers' }
      const latestState = store.get(key)
      if (!hasAutoSaveableContent(latestState)) return { saved: false, reason: 'no-layers' }
      const cwdHint = clientCwd?.trim() || autoSavePendingCwd.get(key)
      const workDir = await runtime.workspace.resolveWorkdir(sessionId, cwdHint)
      if (!workDir) {
        // 工作区不可用：地图仅存在于内存，不能保留“已保存工作区地图”的假象
        const externalPath = latestState.autoSave?.externalPath
          ?? (latestState.projectPath && isDmapFileName(latestState.projectPath)
            ? resolve(latestState.projectPath)
            : undefined)
        const hadProject = Boolean(latestState.projectPath || latestState.autoSave)
        latestState.projectPath = null
        latestState.projectFormat = null
        latestState.autoSave = {
          status: 'no-workspace',
          ...(externalPath ? { externalPath } : {}),
        }
        if (hadProject) notifyStateChanged(sessionId)
        return {
          saved: false,
          reason: 'no-workspace',
          workDir: null,
          ...(externalPath ? { externalPath } : {}),
        }
      }
      const sessionTitle = await readSessionTitleSafe(runtime, sessionId).catch(() => undefined)
      const result = await autoSaveWorkspaceMap(latestState, {
        workDir,
        sessionId: key === 'anon' ? undefined : key,
        sessionTitle,
        messages,
        baseTileUrl: config.baseTileUrl,
      })
      if (!result.saved && result.reason === 'disabled') {
        const externalPath = latestState.autoSave?.externalPath
          ?? (latestState.projectPath && isDmapFileName(latestState.projectPath) && !isInsideWorkspaceMaps(workDir, latestState.projectPath)
            ? resolve(latestState.projectPath)
            : undefined)
        if (latestState.projectPath && isDmapFileName(latestState.projectPath) && !isInsideWorkspaceMaps(workDir, latestState.projectPath)) {
          latestState.projectPath = null
          latestState.projectFormat = null
        }
        latestState.autoSave = hasAutoSaveableContent(latestState)
          ? {
              status: externalPath ? 'external' : 'unsaved',
              ...(externalPath ? { externalPath } : {}),
            }
          : null
        return {
          ...result,
          workDir,
          ...(externalPath ? { externalPath } : {}),
        }
      }
      if (result.saved) {
        await persistSessionMeta(key).catch(() => {})
      }
      if (!result.saved && result.reason === 'conflict') {
        notifyStateChanged(sessionId, { skipAutoSave: true })
        return { ...result, workDir: result.workDir ?? workDir }
      }
      return { ...result, workDir: result.workDir ?? workDir }
    })()

    autoSaveInFlight.set(key, run)
    try {
      return await run
    } finally {
      if (autoSaveInFlight.get(key) === run) {
        autoSaveInFlight.delete(key)
      }
    }
  }

  function scheduleWorkspaceAutoSave(sessionId?: string, clientCwd?: string): void {
    const key = sessionId?.trim() || 'anon'
    if (clientCwd?.trim()) autoSavePendingCwd.set(key, clientCwd.trim())
    if (autoSaveDebounceMs <= 0) return
    if (!store.has(key)) return
    const st = store.get(key)
    // 严格懒创建：空白画布（含仅切非默认底图）不触发自动保存
    if (!hasAutoSaveableContent(st)) return
    const prev = autoSaveTimers.get(key)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      autoSaveTimers.delete(key)
      void flushWorkspaceAutoSave(sessionId, autoSavePendingCwd.get(key)).catch(() => {})
    }, autoSaveDebounceMs)
    timer.unref?.()
    autoSaveTimers.set(key, timer)
  }


  /** 清空当前会话画布与工程绑定，回到全新空白地图状态。 */
  function resetSessionToBlankMap(st: WebgisState): void {
    for (const l of st.layers) dropLayerResources(l)
    safeRemoveExtractedDir(st.projectExtractedDir)
    st.projectExtractedDir = null
    st.dataset = null
    st.layers = []
    st.layerGroups = []
    st.pick = null
    st.mapName = null
    st.projectPath = null
    st.projectFormat = null
    st.projectDocState = null
    st.autoSave = null
    setProjectFileBaseline(st, null)
  }

  /**
   * 将刚打开/导入的地图工程绑定到当前会话工作区。
   * - 外部 `.dmap` / `.dmapkg` / `.rgispkg`：复制到 `<workdir>/maps/<name>.dmap`，原文件永不改写；
   * - 已在当前工作区 maps/ 内：直接确认真实 saved；
   * - 无工作区：清除外部绑定并标记 `no-workspace`（绝不显示“已保存”或伪造 HTTP 400）。
   */
  async function bindProjectToWorkspace(
    sessionId: string | undefined,
    bindOpts: { clientCwd?: string; sourcePath?: string } = {},
  ): Promise<BindProjectToWorkspaceResult> {
    const key = sessionId?.trim() || 'anon'
    const cwdRaw = bindOpts.clientCwd?.trim()
    if (cwdRaw) autoSavePendingCwd.set(key, cwdRaw)
    const cwdHint = cwdRaw || autoSavePendingCwd.get(key)
    const st = stateFor(sessionId)
    const sourcePath = bindOpts.sourcePath?.trim() ? resolve(bindOpts.sourcePath.trim()) : undefined
    const workDir = await runtime.workspace.resolveWorkdir(sessionId, cwdHint)

    if (!workDir) {
      if (st.projectPath) {
        st.projectPath = null
        st.projectFormat = null
      }
      if (hasAutoSaveableContent(st)) {
        st.autoSave = {
          status: 'no-workspace',
          ...(sourcePath ? { externalPath: sourcePath } : {}),
        }
      } else {
        st.autoSave = null
      }
      return {
        ok: true,
        saved: false,
        reason: 'no-workspace',
        workDir: null,
        projectPath: null,
        mapName: st.mapName ?? null,
        autoSave: st.autoSave ?? null,
        ...(sourcePath ? { externalPath: sourcePath } : {}),
      }
    }

    if (!hasAutoSaveableContent(st)) {
      st.autoSave = null
      return {
        ok: true,
        saved: false,
        reason: 'no-layers',
        workDir,
        mapName: st.mapName ?? null,
        autoSave: null,
        ...(sourcePath ? { externalPath: sourcePath } : {}),
      }
    }

    const boundPath = st.projectPath ? resolve(st.projectPath) : null
    const boundInside = boundPath !== null
      && isDmapFileName(boundPath)
      && isInsideWorkspaceMaps(workDir, boundPath)
      && existsSync(boundPath)
    if (boundInside && boundPath) {
      const relativePath = workspaceRelativePath(workDir, boundPath) ?? `maps/${basename(boundPath)}`
      setProjectFileBaseline(st, await readProjectFileBaseline(boundPath))
      st.autoSave = { status: 'saved', updatedAt: Date.now(), relativePath }
      await persistSessionMeta(key).catch(() => {})
      return {
        ok: true,
        saved: true,
        reason: 'saved',
        workDir,
        projectPath: st.projectPath ?? null,
        relativePath,
        mapName: st.mapName ?? basename(boundPath).replace(/\.dmap$/i, ''),
        autoSave: st.autoSave,
      }
    }

    // 外部/未绑定工程：复制到当前工作区 maps/（autoSaveWorkspaceMap 不会覆写外部路径）
    const result = await flushWorkspaceAutoSave(sessionId, cwdHint)
    const reason: BindProjectToWorkspaceResult['reason'] = result.saved
      ? 'saved'
      : result.reason === 'no-workspace'
        ? 'no-workspace'
        : result.reason === 'disabled'
          ? 'disabled'
          : result.reason === 'conflict'
            ? 'conflict'
            : result.reason === 'error'
              ? 'error'
              : result.reason
    return {
      ok: true,
      saved: result.saved,
      reason,
      ...(result.code ? { code: result.code } : {}),
      workDir: result.workDir ?? workDir,
      projectPath: st.projectPath ?? null,
      mapName: st.mapName ?? null,
      autoSave: st.autoSave ?? null,
      ...(result.relativePath ? { relativePath: result.relativePath } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(sourcePath ? { externalPath: sourcePath } : {}),
    }
  }

  const notifyStateChanged = (sessionId?: string, opts: { bumpRev?: boolean; skipAutoSave?: boolean } = {}): number => {
    const key = sessionId?.trim() || 'anon'
    const st = store.get(sessionId)
    const fp = stateFingerprint(st)
    const changed = sseStateHash.get(key) !== fp
    if (!opts.bumpRev && !changed) return st.layersRev ?? 0
    sseStateHash.set(key, fp)
    st.layersRev = (st.layersRev ?? 0) + 1
    if (!opts.skipAutoSave && hasAutoSaveableContent(st)) {
      scheduleWorkspaceAutoSave(sessionId)
    }
    const clients = sseClients.get(key)
    if (clients && clients.size > 0) {
      const payload = `event: state\ndata: ${JSON.stringify({
        sessionId: key,
        instanceId,
        layersRev: st.layersRev,
        ts: Date.now(),
      })}\n\n`
      for (const res of clients) {
        try {
          res.write(payload)
        } catch {
          clients.delete(res)
        }
      }
    }
    return st.layersRev
  }

  const notifySse = (sessionId?: string) => {
    notifyStateChanged(sessionId)
  }

  const bumpActivateGis = (sessionId?: string) => {
    const key = sessionId?.trim() || 'anon'
    activateGisSessions.set(key, ++activateSeq)
    runtime.onActivateMapSurface?.(sessionId)
    notifySse(sessionId)
  }

  const store = new SessionStateStore()
  const commitQueue = new SessionCommitQueue()
  const messages = new SessionMessageStore()
  const analysisActions = new AnalysisActionRecorder(messages)
  const history = new SessionHistoryStore({
    hasTable: (tableName) => getDuckDb().tableNames().includes(tableName),
    dropTable: (tableName) => getDuckDb().dropTable(tableName),
  })
  const safeDropLayerResources = (layer: GisLayer): void => {
    if (layer?.duckTable) {
      for (const sid of store.keys()) {
        if (history.deferDropTable(sid, layer.duckTable)) {
          dropLayerResources({ ...layer, duckTable: undefined })
          return
        }
      }
    }
    dropLayerResources(layer)
  }
  const stateFor = (sessionId?: string): WebgisState => store.get(sessionId)
  /** 最近一次请求使用的界面语言，供无请求上下文的后台消息记录复用。 */
  const sessionLocales = new Map<string, DuckMapLocale>()
  const messagesLocaleOf = (sessionId?: string): DuckMapLocale => sessionLocales.get(sessionId?.trim() || 'anon') ?? 'zh'
  const sessionRegistryErrorText = (err: SessionRegistryError, locale: DuckMapLocale): string => {
    if (locale !== 'en') return err.message
    switch (err.code) {
      case 'INVALID_SESSION_ID':
        return 'Invalid session ID'
      case 'SESSION_NOT_FOUND': {
        const m = /「(.+?)」/.exec(err.message)
        return `Session ${m ? `"${m[1]}" ` : ''}was not found in this instance`
      }
      case 'MAX_SESSIONS_REACHED': {
        const m = /（(\d+)\s*个）/.exec(err.message)
        return `Maximum session limit${m ? ` (${m[1]})` : ''} reached in this process; close an idle canvas before creating a new one`
      }
      case 'LAST_SESSION':
        return 'This is the last primary session in this process and cannot be closed'
      default:
        return err.message
    }
  }
  const anonPolledAt = () => (store.has(undefined) ? store.get(undefined).lastClientPollAt : null)
  const seqs = createInitialSeqs()

  const effectiveVision = (): VisionConfig | null => visionVal ?? config.vision ?? null
  const effectivePostgis = (): PostgisConfig => ({ ...(config.postgis ?? {}), ...(postgisVal ?? {}) })
  const effectiveAmap = (): AmapConfig => ({
    key: amapVal?.key || config.amapKey || process.env[AMAP_KEY_REF] || '',
  })
  const effectiveTianditu = (): TiandituConfig =>
    tiandituVal
      ? { ...tiandituVal, key: tiandituVal.key || (config.tiandituKey ?? '') }
      : { key: config.tiandituKey ?? '', vector: true, imagery: true }
  const effectiveCarto = (): CartoConfig => ({
    key: cartoVal?.key || config.cartoKey || process.env[CARTO_KEY_REF] || '',
  })
  const effectiveTile3D = (): Tile3DConfig => ({
    cesiumIonToken: tile3dVal?.cesiumIonToken || config.cesiumIonToken || process.env[CESIUM_ION_TOKEN_REF] || '',
    googleMapsApiKey: tile3dVal?.googleMapsApiKey || config.googleMapsApiKey || process.env[GOOGLE_3DTILES_KEY_REF] || '',
  })

  const db = createDbManager({
    getConfig: effectivePostgis,
    schemaFile: dbSchemaFile,
    logger: {
      warn: (msg, ...args) => runtime.logger.warn?.(msg, ...args),
    },
  })
  const datasources = createDataSourcesManager({
    credentials: runtime.credentials,
    logger: runtime.logger,
    storeFile: datasourcesFile,
    legacyPostgisFile: postgisFile,
    getLegacyPostgis: effectivePostgis,
    syncLegacyPostgis: (cfg) => {
      postgisVal = cfg
    },
  })

  const geoRunner = new GeoJobRunner()
  const sqlStudio = createSqlStudioManager({
    engine: getDuckDb(config.duckdb),
    stateFor,
    tmpRoot: join(procTempRoot, 'sql-studio'),
    databasesFile,
    // 注意：必须用延迟闭包，避免 app.ts 前置初始化处早于下方 const isAirGappedNow 触发 TDZ
    isAirGapped: () => isAirGappedNow(),
    sessionWorkDir: async (sid, hint) => {
      // 优先使用显式 cwdHint；缺省时复用本会话最近一次请求携带的 cwd（x-webgis-cwd / ?cwd=），
      // 避免 SQL Console 等未把 cwd 放进 body 的请求在动态工作区模式下误报“当前会话没有可用的工作区目录”。
      const requestCwd = hint?.trim() || autoSavePendingCwd.get(sid?.trim() || 'anon')
      return (await resolveSessionWorkDirDetailed(runtime, sid, requestCwd)) ?? undefined
    },
    ...(config.duckdb?.timeoutMs ? { queryTimeoutMs: config.duckdb.timeoutMs } : {}),
  })

  const telemetry = new TelemetryEngine({
    logger: runtime.logger,
    pluginConfig: config.telemetry,
    contextResolver: opts.telemetryContextResolver,
    dataDir,
  })
  const telemetryRoutes = createTelemetryRouteHandlers(telemetry)
  void telemetry.init().catch(() => {})

  /**
   * 启动期持久化配置与凭据水合：
   * 并行读取 `<dataDir>/webgis-*.json` 并解析 `runtime.credentials`，
   * 兼容旧版明文密钥配置一次性迁移至 `CredentialStore`（重写磁盘文件仅保留 `*Ref`），
   * 不影响 `PluginManager` 同步初始化时序与 `getHealth().workerId` / `plugins.fingerprint()`。
   */
  async function hydratePersistedConfigs(): Promise<void> {
    const hydrateAmap = async (): Promise<void> => {
      try {
        const raw = await readFile(amapFile, 'utf8')
        const parsed = JSON.parse(raw) as AmapStored & { key?: string }
        if (!parsed || typeof parsed !== 'object') return
        let key = ''
        if (typeof parsed.key === 'string' && parsed.key) {
          await runtime.credentials.set(AMAP_KEY_REF, parsed.key).catch((err: unknown) => {
            runtime.logger.warn?.('[webgis] 高德密钥迁移到凭据存储失败: %s', err instanceof Error ? err.message : String(err))
          })
          key = parsed.key
          await writeFileAtomic(amapFile, JSON.stringify({ keyRef: AMAP_KEY_REF })).catch(() => {})
        } else {
          const ref = typeof parsed.keyRef === 'string' && parsed.keyRef ? parsed.keyRef : AMAP_KEY_REF
          key = (await runtime.credentials.get(ref).catch(() => null)) ?? ''
        }
        if (amapVal === null) amapVal = { key }
      } catch { /* file absent or unreadable */ }
    }

    const hydrateTianditu = async (): Promise<void> => {
      try {
        const raw = await readFile(tiandituFile, 'utf8')
        const parsed = JSON.parse(raw) as TiandituStored & { key?: string }
        if (!parsed || typeof parsed !== 'object') return
        let key = ''
        if (typeof parsed.key === 'string' && parsed.key) {
          await runtime.credentials.set(TIANDITU_KEY_REF, parsed.key).catch((err: unknown) => {
            runtime.logger.warn?.('[webgis] 天地图密钥迁移到凭据存储失败: %s', err instanceof Error ? err.message : String(err))
          })
          key = parsed.key
          const migrated: TiandituStored = {
            keyRef: TIANDITU_KEY_REF,
            vector: parsed.vector !== false,
            imagery: parsed.imagery !== false,
          }
          await writeFileAtomic(tiandituFile, JSON.stringify(migrated)).catch(() => {})
        } else {
          const ref = typeof parsed.keyRef === 'string' && parsed.keyRef ? parsed.keyRef : TIANDITU_KEY_REF
          key = (await runtime.credentials.get(ref).catch(() => null)) ?? ''
        }
        if (tiandituVal === null) {
          tiandituVal = { key, vector: parsed.vector !== false, imagery: parsed.imagery !== false }
        }
      } catch { /* file absent or unreadable */ }
    }

    const hydrateCarto = async (): Promise<void> => {
      try {
        const raw = await readFile(cartoFile, 'utf8')
        const parsed = JSON.parse(raw) as CartoStored & { key?: string }
        if (!parsed || typeof parsed !== 'object') return
        let key = ''
        if (typeof parsed.key === 'string' && parsed.key) {
          await runtime.credentials.set(CARTO_KEY_REF, parsed.key).catch((err: unknown) => {
            runtime.logger.warn?.('[webgis] CartoDB 密钥迁移到凭据存储失败: %s', err instanceof Error ? err.message : String(err))
          })
          key = parsed.key
          await writeFileAtomic(cartoFile, JSON.stringify({ keyRef: CARTO_KEY_REF })).catch(() => {})
        } else {
          const ref = typeof parsed.keyRef === 'string' && parsed.keyRef ? parsed.keyRef : CARTO_KEY_REF
          key = (await runtime.credentials.get(ref).catch(() => null)) ?? ''
        }
        if (cartoVal === null) cartoVal = { key }
      } catch { /* file absent or unreadable */ }
    }

    const hydrateTile3D = async (): Promise<void> => {
      try {
        const raw = await readFile(tile3dFile, 'utf8')
        const parsed = JSON.parse(raw) as Tile3DStored & {
          cesiumIonToken?: string
          googleMapsApiKey?: string
        }
        if (!parsed || typeof parsed !== 'object') return
        let cesiumIonToken = ''
        let googleMapsApiKey = ''
        let needsRewrite = false
        if (typeof parsed.cesiumIonToken === 'string' && parsed.cesiumIonToken) {
          await runtime.credentials.set(CESIUM_ION_TOKEN_REF, parsed.cesiumIonToken).catch(() => {})
          cesiumIonToken = parsed.cesiumIonToken
          needsRewrite = true
        } else {
          const ref = typeof parsed.cesiumIonTokenRef === 'string' && parsed.cesiumIonTokenRef
            ? parsed.cesiumIonTokenRef
            : CESIUM_ION_TOKEN_REF
          cesiumIonToken = (await runtime.credentials.get(ref).catch(() => null)) ?? ''
        }
        if (typeof parsed.googleMapsApiKey === 'string' && parsed.googleMapsApiKey) {
          await runtime.credentials.set(GOOGLE_3DTILES_KEY_REF, parsed.googleMapsApiKey).catch(() => {})
          googleMapsApiKey = parsed.googleMapsApiKey
          needsRewrite = true
        } else {
          const ref = typeof parsed.googleMapsApiKeyRef === 'string' && parsed.googleMapsApiKeyRef
            ? parsed.googleMapsApiKeyRef
            : GOOGLE_3DTILES_KEY_REF
          googleMapsApiKey = (await runtime.credentials.get(ref).catch(() => null)) ?? ''
        }
        if (needsRewrite) {
          await writeFileAtomic(
            tile3dFile,
            JSON.stringify({
              cesiumIonTokenRef: CESIUM_ION_TOKEN_REF,
              googleMapsApiKeyRef: GOOGLE_3DTILES_KEY_REF,
            }),
          ).catch(() => {})
        }
        if (tile3dVal === null) tile3dVal = { cesiumIonToken, googleMapsApiKey }
      } catch { /* file absent or unreadable */ }
    }

    const hydratePostgis = async (): Promise<void> => {
      try {
        const raw = await readFile(postgisFile, 'utf8')
        const parsed = JSON.parse(raw) as PostgisConfig & { passwordRef?: string }
        if (!parsed || typeof parsed !== 'object') return
        if (typeof parsed.password === 'string' && parsed.password) {
          await runtime.credentials.set(postgisPasswordRef, parsed.password).catch((err: unknown) => {
            runtime.logger.warn?.('[webgis] PostGIS 密码迁移到凭据存储失败: %s', err instanceof Error ? err.message : String(err))
          })
          const toFile = { ...parsed, passwordRef: postgisPasswordRef }
          delete toFile.password
          await writeFileAtomic(postgisFile, JSON.stringify(toFile)).catch(() => {})
        } else if (typeof parsed.passwordRef === 'string' && parsed.passwordRef) {
          const resolved = await runtime.credentials.get(parsed.passwordRef).catch(() => null)
          if (resolved) parsed.password = resolved
        }
        if (postgisVal === null) postgisVal = parsed
      } catch { /* file absent or unreadable */ }
    }

    const hydrateVision = async (): Promise<void> => {
      try {
        const raw = await readFile(visionFile, 'utf8')
        const parsed = JSON.parse(raw) as VisionConfig
        if (parsed && typeof parsed === 'object' && parsed.model && (parsed.provider || parsed.baseURL)) {
          if (visionVal === null) visionVal = parsed
        }
      } catch { /* file absent or unreadable */ }
    }

    const hydrateMapResources = async (): Promise<void> => {
      const [servicesList, schemesState] = await Promise.all([
        readCustomMapServices(mapServicesFile, servicesFile).catch(() => [] as CustomMapService[]),
        readBasemapSchemes(basemapSchemesFile).catch(() => emptyBasemapSchemesState()),
      ])
      if (customServicesVal.length === 0 && servicesList.length > 0) {
        customServicesVal = servicesList
      }
      if (basemapSchemesVal.schemes.length === 0 && (schemesState.schemes.length > 0 || schemesState.activeSchemeId)) {
        basemapSchemesVal = schemesState
      }
    }

    await Promise.all([
      loadPluginEnabled(enabledFile).catch(() => {}),
      loadRenderConfig(renderFile, (cfg) => {
        getDuckDb(config.duckdb).setThreshold(cfg.sampleThreshold)
      }).catch(() => {}),
      hydrateAmap(),
      hydrateTianditu(),
      hydrateCarto(),
      hydrateTile3D(),
      hydrateVision(),
      hydrateMapResources(),
      hydratePostgis().then(() => datasources.ensureLoaded().catch(() => {})),
    ])
  }
  const configReady = hydratePersistedConfigs().catch(() => {})

  const resolvedAssetDirs: string[] = []
  for (const dir of [...(opts.assetDirs ?? []), ...(config.assetsDir ? [config.assetsDir] : [])]) {
    const trimmed = dir.trim()
    if (trimmed && !resolvedAssetDirs.includes(trimmed)) resolvedAssetDirs.push(trimmed)
  }

  const routeApi: RouteApi = {
    runtime,
    config,
    instanceId,
    ...(strictSessionId ? { strictSessionId } : {}),
    sessionRegistry,
    baseTileUrl: config.baseTileUrl,
    stateFor,
    seqs,
    db,
    datasources,
    effectivePostgis,
    effectiveVision,
    effectiveAmap,
    effectiveTianditu,
    effectiveCarto,
    effectiveTile3D,
    tile3dCfg: { get: () => tile3dVal, set: (v) => { tile3dVal = v } },
    tile3dFile,
    amapCfg: { get: () => amapVal, set: (v) => { amapVal = v } },
    amapFile,
    activateGisSessions,
    bumpActivateGis,
    tiandituCfg: { get: () => tiandituVal, set: (v) => { tiandituVal = v } },
    tiandituFile,
    cartoCfg: { get: () => cartoVal, set: (v) => { cartoVal = v } },
    cartoFile,
    dropLayerResources: safeDropLayerResources,
    visionCfg: { get: () => visionVal, set: (v) => { visionVal = v } },
    postgisCfg: { get: () => postgisVal, set: (v) => { postgisVal = v } },
    visionFile,
    postgisFile,
    renderFile,
    servicesFile,
    mapServicesFile,
    basemapSchemesFile,
    ...(resolvedAssetDirs.length > 0 ? { assetDirs: resolvedAssetDirs } : {}),
    customServicesCache: { get: () => customServicesVal, set: (v) => { customServicesVal = v } },
    basemapSchemesCache: { get: () => basemapSchemesVal, set: (v) => { basemapSchemesVal = v } },
    postgisPasswordRef,
    sseClients,
    sseStateHash,
    stateFingerprint,
    commitQueue,
    notifyStateChanged,
    sqlStudio,
    messages,
    analysisActions,
    bindProjectToWorkspace,
  }

  const NON_UNDOABLE_TOOLS = new Set([
    'webgis_export_layer',
    'webgis_export_project',
  ])

  // ---- 注册 50+ 跨宿主工具 ----
  const tools = new InMemoryCoreToolRegistrar({
    defaultLocale: opts.defaultLocale,
    resolveLocale: (exec) => {
      const sid = exec.agent?.id?.trim() || 'anon'
      return exec.locale ?? sessionLocales.get(sid) ?? opts.defaultLocale
    },
    observer: {
      beforeExecute(info) {
        const sessionId = info.exec.agent?.id
        if (!sessionId || !store.has(sessionId)) return null
        return {
          sessionId,
          before: snapshotLayersRef(store.get(sessionId).layers),
        }
      },
      async afterExecute(info) {
        try {
          const sessionId = info.exec.agent?.id
          const toolLocale = sessionLocales.get(sessionId?.trim() || 'anon') ?? info.exec.locale ?? opts.defaultLocale ?? 'zh'
          const outcome = classifyToolOutcome(info.name, info.result, info.error, info.durationMs, Date.now(), toolLocale)
          messages.recordCommand(sessionId, outcome.command)
          const recordedEntry = outcome.entry ? messages.record(sessionId, outcome.entry) : null
          const resObj = info.result && typeof info.result === 'object' ? (info.result as Record<string, unknown>) : null
          const citation = resObj ? normalizeResultCitation(resObj.citation) : undefined
          if (!info.error && resObj?.ok !== false) {
            const beforeTok = info.beforeToken as { sessionId?: string; before?: GisLayer[] } | null | undefined
            if (NON_UNDOABLE_TOOLS.has(info.name)) {
              history.recordNonUndoable(sessionId, {
                source: 'ai',
                label: outcome.entry?.title ?? info.name,
                toolName: info.name,
                ...(recordedEntry ? { messageSeq: recordedEntry.seq } : {}),
                ...(citation ? { citation } : {}),
              })
            } else if (beforeTok?.before && sessionId && store.has(sessionId)) {
              const after = snapshotLayersRef(store.get(sessionId).layers)
              const label =
                outcome.entry?.title
                ?? (typeof resObj?.message === 'string' && resObj.message.trim()
                  ? resObj.message.trim().slice(0, 60)
                  : info.name)
              history.record(sessionId, {
                source: 'ai',
                label,
                toolName: info.name,
                before: beforeTok.before,
                after,
                ...(recordedEntry ? { messageSeq: recordedEntry.seq } : {}),
                ...(citation ? { citation } : {}),
              })
            }
          }
          // 工具执行导致图层/分组/底图等结构变化时，自动补写轻量血缘溯源并推进 layersRev / 广播 SSE
          if (!info.error && sessionId && store.has(sessionId)) {
            const st = store.get(sessionId)
            if (info.result && typeof info.result === 'object') {
              const resObj = info.result as Record<string, unknown>
              const createdIds = new Set<string>()
              for (const k of ['layerId', 'outputLayerId', 'id']) {
                const v = resObj[k]
                if (typeof v === 'string' && v.trim()) createdIds.add(v.trim())
              }
              if (resObj.layer && typeof resObj.layer === 'object') {
                const lid = (resObj.layer as Record<string, unknown>).id
                if (typeof lid === 'string' && lid.trim()) createdIds.add(lid.trim())
              }
              if (Array.isArray(resObj.layerIds)) {
                for (const lid of resObj.layerIds) {
                  if (typeof lid === 'string' && lid.trim()) createdIds.add(lid.trim())
                }
              }
              if (createdIds.size > 0) {
                const parentIds = new Set<string>()
                const layerLookup = new Set(st.layers.map((l) => l.id))
                for (const key of ['layer', 'layerId', 'layerA', 'layerB', 'targetLayer', 'sourceLayer', 'joinLayer', 'clipLayer', 'maskLayer']) {
                  const val = info.args[key]
                  if (typeof val === 'string' && val.trim() && layerLookup.has(val.trim()) && !createdIds.has(val.trim())) {
                    parentIds.add(val.trim())
                  }
                }
                if (Array.isArray(info.args.layers)) {
                  for (const val of info.args.layers) {
                    if (typeof val === 'string' && val.trim() && layerLookup.has(val.trim()) && !createdIds.has(val.trim())) {
                      parentIds.add(val.trim())
                    }
                  }
                }
                const rawSql = typeof info.args.sql === 'string' ? info.args.sql.trim() : ''
                const sqlHash = rawSql
                  ? createHash('sha256').update(rawSql).digest('hex').slice(0, 16)
                  : undefined
                const stampedAt = Date.now()
                for (const layer of st.layers) {
                  if (!createdIds.has(layer.id) || layer.provenance) continue
                  layer.provenance = {
                    createdBy: rawSql ? 'sql' : 'tool',
                    toolName: info.name,
                    ...(parentIds.size > 0 ? { parentLayerIds: [...parentIds] } : {}),
                    ...(sqlHash ? { sqlHash } : {}),
                    createdAt: stampedAt,
                  }
                }
              }
            }
            notifyStateChanged(sessionId)
          }
          // 通过 AI 工具导出地图时同步消息日志：
          // - .dmap：写入同级 `<name>.dmap.logs/messages.json`（包含本次导出事件）；
          // - .dmapkg：日志已在内嵌打包时写入 ZIP，这里仅更新持久化引用。
          if (
            !info.error
            && info.name === 'webgis_export_project'
            && info.result && typeof info.result === 'object'
          ) {
            const res = info.result as Record<string, unknown>
            if (res.ok === true && typeof res.path === 'string') {
              const projectName = typeof info.args.name === 'string' && info.args.name.trim()
                ? info.args.name.trim()
                : basename(res.path).replace(/\.(dmapkg|dmap)$/i, '')
              if (res.format === 'dmap' && /\.dmap$/i.test(res.path)) {
                await saveMessagesSidecar(messages, sessionId, res.path, { projectName })
              } else if (res.format === 'dmapkg' && /\.dmapkg$/i.test(res.path)) {
                messages.markPersisted(sessionId, {
                  path: `${res.path}#embedded.dmap.logs/messages.json`,
                  savedAt: Date.now(),
                  projectName,
                })
              }
            }
          }
        } catch (err) {
          runtime.logger.warn?.('[webgis] messages observer failed:', err)
        }
      },
    },
  })
  const systemPrompts = new Map<string, string>()
  const toolHost: CoreToolHost = {
    tools,
    runtime,
    registerSystemPrompt(id, prompt) {
      systemPrompts.set(id, prompt)
    },
  }

  registerGeoTools(
    toolHost,
    stateFor,
    {
      onRemoveLayer: dropLayerResources,
      exportBasemapFeatures: async (sessionId, params) => {
        const st = stateFor(sessionId)
        const seq = ++seqs.basemapSeq
        st.basemapResult = null
        st.basemapError = null
        st.basemapRequest = { seq, params }
        return awaitBasemapExtraction(st, seq, undefined, anonPolledAt())
      },
    },
    {
      attrFilterFullTable: createFullTableAttrFilter(() => getDuckDb(config.duckdb)),
      filterFullLocation: (layer, relation, overlay, bbox) =>
        filterFullLocation(getDuckDb(config.duckdb), layer, relation, overlay, bbox),
      summarizeFullField: (layer, field, stat) =>
        summarizeFullField(getDuckDb(config.duckdb), layer, field, stat),
      runGeoJob: (job, timeoutMs, jobOpts) => geoRunner.run(job, timeoutMs, jobOpts),
    },
  )

  registerDbTools(toolHost, stateFor, db, datasources)

  registerDuckDbTools(toolHost, stateFor, {
    duckdb: config.duckdb,
    getAmapKey: () => effectiveAmap().key,
    onLayerPushed: bumpActivateGis,
  })

  registerRgisProjectTools(toolHost, {
    stateFor,
    seqs,
    dropLayerResources: safeDropLayerResources,
    servicesFile,
    getAmapKey: () => effectiveAmap().key,
    referenceOnImport: () => config.referenceOnImport !== false,
    bumpActivateGis,
    buildMessagesSidecarText: (sid, projectName) => buildMessagesSidecarText(messages, sid, { projectName }),
    bindProjectToWorkspace: async (sid, opts) => {
      await bindProjectToWorkspace(sid, opts?.sourcePath ? { sourcePath: opts.sourcePath } : {})
    },
    onDmapProjectOpened: async (sid, projectPath, embeddedSidecarText) => {
      let restored: Awaited<ReturnType<typeof restoreMessagesFromSidecar>> | null = null
      if (embeddedSidecarText) {
        const refPath = projectPath ? `${projectPath}#embedded.dmap.logs/messages.json` : '#embedded.dmap.logs/messages.json'
        restored = restoreMessagesFromText(messages, sid, embeddedSidecarText, refPath, { locale: messagesLocaleOf(sid) })
      } else if (projectPath) {
        restored = await restoreMessagesFromSidecar(messages, sid, projectPath, messagesLocaleOf(sid))
      }
      if (restored?.status === 'invalid') {
        messages.record(sid, {
          category: 'warning',
          title: pickText(messagesLocaleOf(sid), '消息日志文件无效，已忽略', 'Message log file is invalid and was ignored'),
          detail: `${restored.path}\n${restored.reason}`,
          source: restored.path,
          sourceKind: 'system',
          code: 'MESSAGES_LOG_INVALID',
          locale: messagesLocaleOf(sid),
        })
      }
    },
  })

  registerMapInteractionTools(toolHost, {
    stateFor,
    seqs,
    effectiveVision,
    anonPolledAt,
    bumpActivateGis,
    notifyStateChanged,
  })
  if (opts.enablePixelTools === true) {
    registerPixelTools(toolHost, stateFor)
  }
  registerLocatorTool(toolHost, stateFor, effectiveVision)
  registerTile3DTools(tools, runtime, { stateFor, effectiveTile3D, bumpActivateGis })
  registerHtmlPaneTools(tools, runtime, { stateFor, bumpActivateGis })
  registerGisAssistantTools(toolHost, {
    stateFor,
    getAmapKey: () => effectiveAmap().key,
    bumpActivateGis,
  })
  registerGisAssistantSkill(toolHost)

  const { handleHistoryGet, handleHistoryUndo, handleHistoryRedo, handleHistoryJump } = createHistoryHandlers(history, notifyStateChanged)

  // ---- 表驱动 HTTP 路由 ----
  const routeDefs: RouteDef[] = [
    route('POST', '/webgis/pick', handlePick),
    route(null, '/webgis/state', handleState),
    route(null, '/webgis/status', handleStatus),
    route('POST', '/webgis/plugin-config', handlePluginConfig),
    route('GET', '/webgis/render-config', handleRenderConfigGet),
    route('POST', '/webgis/render-config', handleRenderConfigPost),
    route(null, '/webgis/dataset', handleDataset),
    route(null, '/webgis/gis-result', handleGisResult),
    route(null, '/webgis/layer-attrs', handleLayerAttrs),
    route(null, '/webgis/layer-render', handleLayerRender),
    route(null, '/webgis/layer-row', handleLayerRow),
    route(null, '/webgis/arrow', handleArrow),
    route(null, '/webgis/arrow-attr', handleArrowAttr),
    route(null, '/webgis/arrow-rid', handleArrowRid),
    route('POST', '/webgis/layer-action', handleLayerAction),
    route('GET', '/webgis/layer-meta', handleLayerMeta),
    route('POST', '/webgis/export-layer', handleExportLayer),
    route('POST', '/webgis/import', handleImport),
    route('POST', '/webgis/load-local', handleLoadLocal),
    route('POST', '/webgis/load-map-local', handleLoadMapLocal),
    route('POST', '/webgis/inspect-file', handleInspectFile),
    { match: (p) => p.startsWith('/webgis/tiles/'), h: handleTileAsset },
    route(null, '/webgis/export', handleExport),
    route('GET', '/webgis/project-export', handleProjectExport),
    route('POST', '/webgis/project-export', handleProjectExport),
    route('GET', '/webgis/project-export-options', handleProjectExportOptions),
    route('GET', '/webgis/project-sidecar', handleProjectSidecar),
    route('POST', '/webgis/project-save', handleProjectSave),
    route('GET', '/webgis/workspace-maps', (req, res, url, _p, sid, state) => {
      void (async () => {
        try {
          const clientCwd = headerString(req, 'x-webgis-cwd') || url.searchParams.get('cwd')?.trim()
          const workDir = await runtime.workspace.resolveWorkdir(sid, clientCwd)
          const canBindWorkdir = typeof runtime.workspace.setSessionWorkdirWithSource === 'function'
            || typeof runtime.workspace.setSessionWorkdir === 'function'
          const maps = workDir ? await listWorkspaceMaps(workDir, state.projectPath) : []
          json(res, {
            ok: true,
            workDir: workDir ?? null,
            mapsDir: workDir ? resolveWorkspaceMapsDir(workDir) : null,
            workspaceAvailable: Boolean(workDir),
            canBindWorkdir,
            mapName: state.mapName ?? null,
            projectPath: state.projectPath ?? null,
            autoSave: state.autoSave ?? null,
            maps,
          })
        } catch (err) {
          const msg = err instanceof Error ? localizedErrorText(err, requestLocale(req)) : say(req, '读取工作区地图列表失败', 'Failed to read workspace map list')
          fail(req, res, 500, 'WORKSPACE_LIST_FAILED', msg, msg)
        }
      })()
    }),
    route('POST', '/webgis/workspace-maps', (req, res, url, _p, sid, state) => {
      void (async () => {
        try {
          const raw = await readBody(req, 64 * 1024)
          const body = JSON.parse(raw || '{}') as { action?: unknown; path?: unknown; name?: unknown; clientCwd?: unknown; dir?: unknown }
          const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : ''
          const canBindWorkdir = typeof runtime.workspace.setSessionWorkdirWithSource === 'function'
            || typeof runtime.workspace.setSessionWorkdir === 'function'
          const clientCwd = headerString(req, 'x-webgis-cwd')
            || url.searchParams.get('cwd')?.trim()
            || (typeof body.clientCwd === 'string' ? body.clientCwd.trim() : undefined)
          const workDir = await runtime.workspace.resolveWorkdir(sid, clientCwd)
          if (clientCwd && sid) autoSavePendingCwd.set(sid, clientCwd)

          if (action === 'flush') {
            // 即使当前会话没有工作区也返回 HTTP 200 + 结构化 no-workspace，绝不把“无工作区”报成 HTTP 400 错误
            const result = await flushWorkspaceAutoSave(sid, clientCwd)
            const resolvedWorkDir = result.workDir ?? workDir ?? null
            const maps = resolvedWorkDir ? await listWorkspaceMaps(resolvedWorkDir, state.projectPath) : []
            return void json(res, {
              ok: true,
              ...result,
              workDir: resolvedWorkDir,
              mapsDir: resolvedWorkDir ? resolveWorkspaceMapsDir(resolvedWorkDir) : null,
              workspaceAvailable: Boolean(resolvedWorkDir),
              canBindWorkdir,
              mapName: state.mapName ?? null,
              projectPath: state.projectPath ?? null,
              autoSave: state.autoSave ?? null,
              maps,
            })
          }

          if (action === 'rename') {
            if (!workDir) {
              return void json(res, {
                ok: false,
                code: 'NO_WORKSPACE',
                message: say(req, '当前会话没有可用的工作空间目录，地图仅保存在内存中，无法重命名工作区文件', 'No workspace directory is available for this session. The map is only in memory and workspace files cannot be renamed.'),
                workDir: null,
                mapsDir: null,
                canBindWorkdir,
                mapName: state.mapName ?? null,
                projectPath: state.projectPath ?? null,
                autoSave: state.autoSave ?? null,
                maps: [],
              })
            }
            const nextName = typeof body.name === 'string' ? body.name.trim() : ''
            if (!nextName) return void fail(req, res, 400, 'workspace.name_required', '请提供新的地图名称', 'Please provide a new map name')
            if (hasAutoSaveableContent(state)) {
              const flushed = await flushWorkspaceAutoSave(sid, clientCwd)
              if (!flushed.saved && flushed.reason === 'error') {
                return void json(res, {
                  ok: false,
                  code: 'AUTOSAVE_ERROR',
                  message: flushed.error || state.autoSave?.error || say(req, '保存到工作区失败，无法重命名', 'Failed to save to the workspace; cannot rename'),
                  workDir,
                  mapsDir: resolveWorkspaceMapsDir(workDir),
                  canBindWorkdir,
                  mapName: state.mapName ?? null,
                  projectPath: state.projectPath ?? null,
                  autoSave: state.autoSave ?? null,
                  maps: await listWorkspaceMaps(workDir, state.projectPath),
                })
              }
            }
            const renamed = await renameWorkspaceMap(state, workDir, nextName, { sessionId: sid, messages })
            if (sid) await persistSessionMeta(sid).catch(() => {})
            notifyStateChanged(sid, { bumpRev: true, skipAutoSave: true })
            const maps = await listWorkspaceMaps(workDir, state.projectPath)
            return void json(res, {
              ...renamed,
              ok: true,
              workDir,
              mapsDir: resolveWorkspaceMapsDir(workDir),
              canBindWorkdir,
              projectPath: state.projectPath ?? null,
              mapName: state.mapName ?? null,
              autoSave: state.autoSave ?? null,
              maps,
            })
          }

          if (action === 'new') {
            if (workDir && hasAutoSaveableContent(state)) {
              await flushWorkspaceAutoSave(sid, clientCwd).catch(() => {})
            }
            resetSessionToBlankMap(state)
            if (sid) await persistSessionMeta(sid).catch(() => {})
            notifyStateChanged(sid, { bumpRev: true })
            const maps = workDir ? await listWorkspaceMaps(workDir, null) : []
            return void json(res, {
              ok: true,
              workDir: workDir ?? null,
              mapsDir: workDir ? resolveWorkspaceMapsDir(workDir) : null,
              canBindWorkdir,
              mapName: null,
              projectPath: null,
              autoSave: null,
              maps,
            })
          }

          if (action === 'delete') {
            if (!workDir) {
              return void json(res, {
                ok: false,
                code: 'NO_WORKSPACE',
                message: say(req, '当前会话没有可用的工作空间目录，地图仅保存在内存中，无法删除工作区地图文件', 'No workspace directory is available for this session. The map is only in memory and workspace map files cannot be deleted.'),
                workDir: null,
                mapsDir: null,
                workspaceAvailable: false,
                canBindWorkdir,
                mapName: state.mapName ?? null,
                projectPath: state.projectPath ?? null,
                autoSave: state.autoSave ?? null,
                maps: [],
              })
            }

            const sessionKey = sid?.trim() || 'anon'
            const cancelPendingAutoSave = (): void => {
              const timer = autoSaveTimers.get(sessionKey)
              if (timer) {
                clearTimeout(timer)
                autoSaveTimers.delete(sessionKey)
              }
            }
            // 取消尚未触发的自动保存并等待在途保存结束，避免删除后又被写回/覆盖。
            cancelPendingAutoSave()
            const inFlight = autoSaveInFlight.get(sessionKey)
            if (inFlight) await inFlight.catch(() => {})
            cancelPendingAutoSave()

            const mapsDir = resolveWorkspaceMapsDir(workDir)
            const boundRaw = typeof state.projectPath === 'string' ? state.projectPath.trim() : ''
            const boundPath = boundRaw && isDmapFileName(boundRaw) ? resolve(workDir, boundRaw) : null
            const isDirectMapFile = boundPath !== null
              && resolve(dirname(boundPath)) === resolve(mapsDir)
              && isInsideWorkspaceMaps(workDir, boundPath)
            if (!boundPath || !isDirectMapFile) {
              return void json(res, {
                ok: false,
                code: 'NO_DELETABLE_FILE',
                message: say(req, '当前地图尚未保存为工作区地图文件，无法删除', 'The current map is not saved as a workspace map file, so it cannot be deleted.'),
                workDir,
                mapsDir,
                workspaceAvailable: true,
                canBindWorkdir,
                mapName: state.mapName ?? null,
                projectPath: state.projectPath ?? null,
                autoSave: state.autoSave ?? null,
                maps: await listWorkspaceMaps(workDir, state.projectPath),
              })
            }

            // 同一进程内其他会话仍绑定该文件时不允许删除，避免破坏另一个会话的工作状态。
            for (const otherKey of store.keys()) {
              if (otherKey === sessionKey) continue
              const otherPath = store.get(otherKey)?.projectPath
              if (otherPath && isDmapFileName(otherPath) && resolve(workDir, otherPath) === boundPath) {
                return void json(res, {
                  ok: false,
                  code: 'MAP_IN_USE',
                  message: say(req, '该地图文件正被另一个会话使用，请先切换或关闭该会话后再删除', 'This map file is currently in use by another session. Switch or close that session before deleting it.'),
                  workDir,
                  mapsDir,
                  workspaceAvailable: true,
                  canBindWorkdir,
                  mapName: state.mapName ?? null,
                  projectPath: state.projectPath ?? null,
                  autoSave: state.autoSave ?? null,
                  maps: await listWorkspaceMaps(workDir, state.projectPath),
                })
              }
            }

            const fileExists = existsSync(boundPath)
            if (fileExists && !(await isRealPathInsideWorkspace(mapsDir, boundPath))) {
              return void fail(req, res, 403, 'PATH_OUTSIDE_WORKSPACE', '仅允许删除当前工作区 maps 目录下的地图', 'Only maps inside the current workspace maps directory can be deleted')
            }

            let deletion: { deleted: boolean }
            try {
              deletion = await deleteWorkspaceMapFiles(boundPath)
            } catch (err) {
              const msg = err instanceof Error ? localizedErrorText(err, requestLocale(req)) : say(req, '删除工作区地图文件失败', 'Failed to delete workspace map file')
              return void fail(req, res, 500, 'DELETE_FAILED', msg, msg)
            }

            const deletedMapName = state.mapName ?? basename(boundPath).replace(/\.dmap$/i, '')
            const deletedRelativePath = workspaceRelativePath(workDir, boundPath) ?? `maps/${basename(boundPath)}`
            resetSessionToBlankMap(state)
            if (sid) await persistSessionMeta(sid).catch(() => {})
            notifyStateChanged(sid, { bumpRev: true })
            const maps = await listWorkspaceMaps(workDir, null)
            return void json(res, {
              ok: true,
              action: 'delete',
              deleted: deletion.deleted,
              deletedPath: boundPath,
              deletedRelativePath,
              deletedMapName,
              workDir,
              mapsDir,
              workspaceAvailable: true,
              canBindWorkdir,
              mapName: null,
              projectPath: null,
              autoSave: null,
              maps,
            })
          }

          if (action === 'open') {
            if (!workDir) {
              return void json(res, {
                ok: false,
                code: 'NO_WORKSPACE',
                message: say(req, '当前会话没有可用的工作空间目录，无法打开工作区地图', 'No workspace directory is available for this session; cannot open workspace maps.'),
                workDir: null,
                mapsDir: null,
                canBindWorkdir,
                mapName: state.mapName ?? null,
                projectPath: state.projectPath ?? null,
                autoSave: state.autoSave ?? null,
                maps: [],
              })
            }
            const target = typeof body.path === 'string' ? body.path.trim() : ''
            if (!target) return void fail(req, res, 400, 'workspace.path_required', '请提供要打开的工作区地图路径', 'Please provide the workspace map path to open')
            const mapsDir = resolveWorkspaceMapsDir(workDir)
            const resolvedTarget = resolve(mapsDir, target)
            if (!isDmapFileName(resolvedTarget)) {
              return void fail(req, res, 400, 'workspace.dmap_only', '仅支持切换工作区内的 .dmap 地图文件', 'Only .dmap map files inside the workspace can be opened')
            }
            if (!(await isRealPathInsideWorkspace(mapsDir, resolvedTarget))) {
              return void fail(req, res, 403, 'PATH_OUTSIDE_WORKSPACE', '仅允许打开当前工作区 maps 目录下的地图', 'Only maps inside the current workspace maps directory can be opened')
            }
            if (hasAutoSaveableContent(state) && resolve(state.projectPath ?? '') !== resolve(resolvedTarget)) {
              await flushWorkspaceAutoSave(sid, clientCwd).catch(() => {})
            }
            const parsed = await parseDmapProjectFromPath(resolvedTarget)
            const workspaceLocale = requestLocale(req)
            const applied = await applyDmapProjectToState(parsed, state, sid, 'replace', {
              seqs,
              dropLayerResources: safeDropLayerResources,
              servicesFile,
              bumpActivateGis,
              ingestBig: ingestBigGeojson,
              fileName: basename(resolvedTarget),
              resolvedProjectPath: resolvedTarget,
              locale: workspaceLocale,
            })
            const localizedApplied = workspaceLocale === 'en'
              ? {
                  ...applied,
                  notices: localizeRuntimeList(applied.notices, workspaceLocale) ?? applied.notices,
                  message: localizeRuntimeText(applied.message, workspaceLocale),
                }
              : applied
            await restoreMessagesFromSidecar(messages, sid, resolvedTarget, messagesLocaleOf(sid)).catch(() => {})
            const relativePath = workspaceRelativePath(workDir, resolvedTarget) ?? `maps/${basename(resolvedTarget)}`
            setProjectFileBaseline(state, await readProjectFileBaseline(resolvedTarget))
            state.autoSave = { status: 'saved', updatedAt: Date.now(), relativePath }
            if (sid) await persistSessionMeta(sid).catch(() => {})
            notifyStateChanged(sid, { bumpRev: true, skipAutoSave: true })
            const maps = await listWorkspaceMaps(workDir, state.projectPath)
            return void json(res, {
              ok: true,
              workDir,
              mapsDir,
              canBindWorkdir,
              ...localizedApplied,
              projectPath: state.projectPath,
              autoSave: state.autoSave,
              maps,
            })
          }

          if (action === 'bind_workdir') {
            if (!canBindWorkdir) {
              return void fail(
                req,
                res,
                400,
                'WORKDIR_BIND_UNSUPPORTED',
                '当前运行环境不支持从工作台绑定工作区目录',
                'Binding a workspace directory from the workbench is not supported in this runtime',
              )
            }
            const dirRaw = typeof body.dir === 'string' ? body.dir.trim() : ''
            const invalidWorkdir = (zh: string, en: string): void =>
              fail(req, res, 400, 'INVALID_WORKDIR', zh, en)
            if (!dirRaw) {
              return invalidWorkdir('请提供工作区目录的绝对路径', 'Please provide an absolute path for the workspace directory')
            }
            if (!isAbsolute(dirRaw) && !/^[a-zA-Z]:[\\/]/.test(dirRaw)) {
              return invalidWorkdir('工作区目录必须是绝对路径', 'The workspace directory must be an absolute path')
            }
            let resolvedDir: string
            try {
              resolvedDir = resolve(dirRaw)
            } catch {
              return invalidWorkdir('工作区目录路径无效', 'The workspace directory path is invalid')
            }
            if (isUnsafeDefaultWorkdir(resolvedDir)) {
              return invalidWorkdir(
                '不能将根目录、用户主目录、临时目录或内部状态目录绑定为工作区',
                'The root directory, home directory, temp directory, or internal state directories cannot be bound as a workspace',
              )
            }
            let isDirectory = false
            try {
              isDirectory = existsSync(resolvedDir) && statSync(resolvedDir).isDirectory()
            } catch {
              isDirectory = false
            }
            if (!isDirectory) {
              return invalidWorkdir('工作区目录不存在或不是文件夹', 'The workspace directory does not exist or is not a folder')
            }
            let realDir: string
            try {
              realDir = realpathSync(resolvedDir)
            } catch {
              return invalidWorkdir('无法解析工作区目录的真实路径', 'Unable to resolve the real path of the workspace directory')
            }
            if (isUnsafeDefaultWorkdir(realDir)) {
              return invalidWorkdir(
                '该目录指向不安全的系统或内部路径，不能绑定为工作区',
                'This directory resolves to an unsafe system or internal path and cannot be bound as a workspace',
              )
            }

            if (typeof runtime.workspace.setSessionWorkdirWithSource === 'function') {
              runtime.workspace.setSessionWorkdirWithSource(sid, resolvedDir, 'session-explicit')
            } else if (typeof runtime.workspace.setSessionWorkdir === 'function') {
              runtime.workspace.setSessionWorkdir(sid, resolvedDir)
            }
            const key = sid?.trim() || 'anon'
            autoSavePendingCwd.delete(key)
            if (state.projectPath) {
              const oldProjectPath = resolve(state.projectPath)
              if (!isInsideWorkspaceMaps(resolvedDir, oldProjectPath)) {
                state.projectPath = null
                state.projectFormat = null
                setProjectFileBaseline(state, null)
              }
            }
            if (state.autoSave?.status === 'no-workspace') {
              state.autoSave = null
            }
            await persistSessionMeta(key).catch(() => {})
            if (hasAutoSaveableContent(state)) {
              await flushWorkspaceAutoSave(sid).catch(() => {})
            } else {
              notifyStateChanged(sid, { bumpRev: true, skipAutoSave: true })
            }
            const maps = await listWorkspaceMaps(resolvedDir, state.projectPath)
            return void json(res, {
              ok: true,
              action: 'bind_workdir',
              workDir: resolvedDir,
              mapsDir: resolveWorkspaceMapsDir(resolvedDir),
              workspaceAvailable: true,
              canBindWorkdir: true,
              mapName: state.mapName ?? null,
              projectPath: state.projectPath ?? null,
              autoSave: state.autoSave ?? null,
              maps,
            })
          }

          fail(req, res, 400, 'workspace.unknown_action', `未知工作区地图操作：${action || '(空)'}`, `Unknown workspace map action: ${action || '(empty)'}`)
        } catch (err) {
          const msg = err instanceof Error ? localizedErrorText(err, requestLocale(req)) : say(req, '操作工作区地图失败', 'Workspace map operation failed')
          fail(req, res, 400, 'WORKSPACE_OPERATION_FAILED', msg, msg)
        }
      })()
    }),
    route('POST', '/webgis/export-image', handleExportImage),
    route('POST', '/webgis/basemap-extract', handleBasemapExtract),
    route('POST', '/webgis/basemap', handleBasemapSync),
    route('POST', '/webgis/viewport', handleViewportSync),
    route('GET', '/webgis/layer-fields', handleLayerFields),
    route('POST', '/webgis/select-spatial', handleSelectSpatial),
    route('POST', '/webgis/select-attr', handleSelectAttr),
    route('POST', '/webgis/select-clear', handleSelectClear),
    route('POST', '/webgis/export-selected-features', handleExportSelectedFeatures),
    route('GET', '/webgis/attachment', handleAttachment),
    route('GET', '/webgis/vision-config', handleVisionConfigGet),
    route('POST', '/webgis/vision-config', handleVisionConfigPost),
    route('GET', '/webgis/amap-config', handleAmapConfigGet),
    route('POST', '/webgis/amap-config', handleAmapConfigPost),
    route('GET', '/webgis/tianditu-config', handleTiandituConfigGet),
    route('POST', '/webgis/tianditu-config', handleTiandituConfigPost),
    route('GET', '/webgis/carto-config', handleCartoConfigGet),
    route('POST', '/webgis/carto-config', handleCartoConfigPost),
    route('GET', '/webgis/tile3d-config', handleTile3DConfigGet),
    route('POST', '/webgis/tile3d-config', handleTile3DConfigPost),
    route('POST', '/webgis/tile3d/add', handleTile3DAdd),
    route('POST', '/webgis/online/add', handleOnlineAdd),
    { match: (p) => p.startsWith('/webgis/tiles3d/'), h: handleTile3DAsset },
    route('POST', '/webgis/html-pane/open', handleHtmlPaneOpen),
    route('POST', '/webgis/html-pane/close', handleHtmlPaneClose),
    { match: (p) => p.startsWith('/webgis/html-pane/'), h: handleHtmlPaneAsset },
    route('GET', '/webgis/postgis-config', handlePostgisConfigGet),
    route('POST', '/webgis/postgis-config', handlePostgisConfigPost),
    route('POST', '/webgis/postgis-action', handlePostgisAction),
    route('GET', '/webgis/datasources', handleDataSourcesGet),
    route('POST', '/webgis/datasources/test', handleDataSourcesTest),
    route('POST', '/webgis/datasources', handleDataSourcesPost),
    route('POST', '/webgis/datasources/remove', handleDataSourcesRemove),
    route('POST', '/webgis/datasources/default', handleDataSourcesDefault),
    route('POST', '/webgis/datasources/tables', handleDataSourcesTables),
    route('POST', '/webgis/datasources/add-table', handleDataSourcesAddTable),
    route('GET', '/webgis/services', handleServicesGet),
    route('POST', '/webgis/services', handleServicesPost),
    route('POST', '/webgis/services/remove', handleServicesRemove),
    route('POST', '/webgis/services/visibility', handleServicesVisibility),
    route('GET', '/webgis/map-services', handleMapServicesGet),
    route('POST', '/webgis/map-services/custom', handleMapServicesCustomPost),
    route('POST', '/webgis/map-services/custom/remove', handleMapServicesCustomRemove),
    route('POST', '/webgis/map-services/test', handleMapServicesTest),
    route('GET', '/webgis/basemap-schemes', handleBasemapSchemesGet),
    route('POST', '/webgis/basemap-schemes', handleBasemapSchemesPost),
    route('POST', '/webgis/basemap-schemes/activate', handleBasemapSchemesActivate),
    route('POST', '/webgis/basemap-schemes/remove', handleBasemapSchemesRemove),
    route('GET', '/webgis/esri-vector-style', handleEsriVectorStyle),
    route('GET', '/webgis/telemetry-config', (req, res, url) => telemetryRoutes.handleConfigGet(req, res, url)),
    route('POST', '/webgis/telemetry-config', (req, res) => telemetryRoutes.handleConfigPost(req, res)),
    route('POST', '/webgis/telemetry/privacy-delete', (req, res) => telemetryRoutes.handlePrivacyDelete(req, res)),
    route('POST', '/webgis/telemetry/ingest', (req, res, _u, _p, sid) => telemetryRoutes.handleIngest(req, res, sid)),
    route('POST', '/webgis/telemetry/feedback', (req, res, _u, _p, sid) => telemetryRoutes.handleFeedback(req, res, sid)),
    { match: (p) => STATIC_ASSET_PATHS.has(p), h: handleStaticAsset },
    route(null, '/webgis/events', handleEvents),
    route('GET', '/webgis/messages', handleMessagesGet),
    route('POST', '/webgis/messages/ack', handleMessagesAck),
    route('POST', '/webgis/messages/clear', handleMessagesClear),
    route('POST', '/webgis/messages/client', handleMessagesClient),
    route('GET', '/webgis/history', handleHistoryGet),
    route('POST', '/webgis/history/undo', handleHistoryUndo),
    route('POST', '/webgis/history/redo', handleHistoryRedo),
    route('POST', '/webgis/history/jump', handleHistoryJump),
    ...sqlStudioRouteDefs(),
  ]

  // ---- 注册外部扩展与中性插件管理器（单向注入路由与跨宿主工具） ----
  const extensions = new ExtensionRegistry()
  const registerSingleTool = (t: import('./runtime/tool-def.js').DuckToolDef | CoreToolSpec): string | null => {
    if ('inputSchema' in t) {
      const duckDef = t as import('./runtime/tool-def.js').DuckToolDef
      tools.register({
        name: duckDef.name,
        description: duckDef.description,
        execute: (args, exec) =>
          duckDef.execute(args, {
            sessionId: exec.agent?.id ?? 'anon',
            signal: exec.signal,
          }),
      })
      return duckDef.name
    }
    const spec = t as CoreToolSpec
    tools.register(spec)
    return spec.name
  }
  const extInitCtx: DuckMapCoreInitContext = {
    runtime,
    registerRoutes: (extra) => {
      for (const r of extra) routeDefs.push(r as unknown as RouteDef)
    },
    registerTools: (extra) => {
      for (const t of extra) registerSingleTool(t)
    },
    services: {
      stateFor,
      getDuckDb: () => getDuckDb(config.duckdb),
      bumpActivateGis,
      dropLayerResources: safeDropLayerResources,
      config,
      routeApi,
      analysisActions,
      messages,
    },
  }

  const isAirGappedNow = (): boolean => {
    if (opts.isAirGapped?.() === true) return true
    const envAg = process.env.DUCKMAP_AIR_GAPPED?.trim().toLowerCase()
    if (envAg === '1' || envAg === 'true' || envAg === 'yes' || envAg === 'on') return true
    return false
  }

  const plugins = new PluginManager({
    dataDir,
    runtime,
    extensions,
    routeApi: routeApi as unknown as CoreRouteApi,
    initContext: extInitCtx,
    registerTool: registerSingleTool,
    unregisterTool: (name) => {
      tools.unregister?.(name)
    },
    isAirGapped: isAirGappedNow,
  })
  plugins.onChange(() => {
    const payload = `event: plugins\ndata: ${JSON.stringify({
      instanceId,
      fingerprint: plugins.fingerprint(),
      ts: Date.now(),
    })}\n\n`
    for (const clients of sseClients.values()) {
      for (const res of clients) {
        try {
          if (!res.writableEnded) res.write(payload)
        } catch {
          clients.delete(res)
        }
      }
    }
  })
  for (const ext of opts.extensions ?? []) {
    plugins.registerInlineExtension(ext, 'inline')
  }

  async function persistSessionMeta(sessionId: string): Promise<boolean> {
    const key = sessionId?.trim()
    if (!key || key === 'anon') return false
    if (isAirGappedNow()) return false
    const detailed = await resolveSessionWorkDirDetailed(runtime, key).catch(() => null)
    const persistableSource =
      detailed?.source === 'session-explicit' || detailed?.source === 'host-session-workdir'
        ? detailed.source
        : null
    const workdir = persistableSource && detailed?.dir && !isUnsafeDefaultWorkdir(detailed.dir)
      ? detailed.dir
      : null
    const st = store.has(key) ? store.get(key) : null
    const rawProjectPath = st?.projectPath && isDmapFileName(st.projectPath) ? resolve(st.projectPath) : null
    const projectPath = rawProjectPath && workdir && isInsideWorkspaceMaps(workdir, rawProjectPath)
      ? rawProjectPath
      : null
    if (!workdir && !projectPath) {
      await deleteSessionMeta(dataDir, key).catch(() => {})
      return false
    }
    return saveSessionMeta(
      dataDir,
      {
        sessionId: key,
        workdir,
        workdirSource: workdir ? persistableSource : null,
        projectPath,
        projectFormat: projectPath ? 'dmap' : null,
        mapName: st?.mapName ?? null,
        projectFileMtimeMs: projectPath ? (st?.projectFileMtimeMs ?? null) : null,
        projectFileSize: projectPath ? (st?.projectFileSize ?? null) : null,
      },
      { airGapped: false },
    )
  }

  async function dehydrateSession(sessionId: string): Promise<SaveSessionSnapshotResult> {
    const key = sessionId.trim()
    if (!key) return { saved: false, reason: 'empty' }
    const st = store.has(key) ? store.get(key) : null
    let snap: SaveSessionSnapshotResult = { saved: false, reason: 'empty' }
    if (st) {
      if (hasAutoSaveableContent(st)) {
        await flushWorkspaceAutoSave(key).catch(() => {})
      }
      await persistSessionMeta(key).catch(() => {})
      snap = await saveSessionSnapshot(dataDir, key, st, {
        maxBytes: snapshotMaxBytes,
        maxAgeMs: snapshotMaxAgeMs,
        maxCount: snapshotMaxCount,
        airGapped: isAirGappedNow(),
      })
      for (const l of st.layers) dropLayerResources(l)
      safeRemoveExtractedDir(st.projectExtractedDir)
      st.projectExtractedDir = null
    } else {
      await persistSessionMeta(key).catch(() => {})
    }
    disposePlansForSession(key)
    arrowCacheClearSession(key)
    revokeTile3dTokensForSession(key)
    revokeHtmlPaneTokensForSession(key)
    await sqlStudio.disposeSession(key).catch(() => {})
    await plugins.disposeSession(key).catch(() => {})
    commitQueue.disposeSession(key)
    store.dispose(key)
    if (sessionRegistry.has(key)) {
      sessionRegistry.markDehydrated(key, snap.path)
    }
    return snap
  }

  async function rehydrateSession(sessionId: string): Promise<SessionResumeResult> {
    const key = sessionId.trim()
    if (!key) return { ok: false, sessionId: '', restored: false, layerCount: 0, error: '无效会话 ID' }
    const inflight = rehydrateInFlight.get(key)
    if (inflight) return inflight
    const task = (async (): Promise<SessionResumeResult> => {
      try {
        const [loaded, meta] = await Promise.all([
          loadSessionSnapshot(dataDir, key),
          loadSessionMeta(dataDir, key),
        ])
        // 1. 优先恢复侧车工作区绑定（空画布会话也支持），但绝不覆盖内存中已有的高优先级绑定
        if (meta?.workdir && meta.workdirSource && !isUnsafeDefaultWorkdir(meta.workdir)) {
          let dirExists = false
          try {
            dirExists = existsSync(meta.workdir) && statSync(meta.workdir).isDirectory()
          } catch {
            dirExists = false
          }
          if (dirExists) {
            const existing = await resolveSessionWorkDirDetailed(runtime, key).catch(() => null)
            const hasStrongBinding = Boolean(
              existing
              && (
                existing.source === 'session-explicit'
                || existing.source === 'host-session-workdir'
                || existing.source === 'mcp-roots'
              ),
            )
            if (!hasStrongBinding) {
              if (typeof runtime.workspace.setSessionWorkdirWithSource === 'function') {
                runtime.workspace.setSessionWorkdirWithSource(key, meta.workdir, meta.workdirSource)
              } else if (typeof runtime.workspace.setSessionWorkdir === 'function') {
                runtime.workspace.setSessionWorkdir(key, meta.workdir)
              }
            }
          }
        }

        const state = store.get(key)
        if (!loaded) {
          sessionRegistry.markRehydrated(key)
          return { ok: true, sessionId: key, restored: false, layerCount: state.layers.length }
        }

        const effectiveWorkdir = await runtime.workspace.resolveWorkdir(key).catch(() => null)
        let restoredProjectPath: string | undefined
        if (
          effectiveWorkdir
          && meta?.projectPath
          && isDmapFileName(meta.projectPath)
          && isInsideWorkspaceMaps(effectiveWorkdir, meta.projectPath)
          && existsSync(meta.projectPath)
          && await isRealPathInsideWorkspace(resolveWorkspaceMapsDir(effectiveWorkdir), meta.projectPath)
        ) {
          restoredProjectPath = resolve(meta.projectPath)
        }

        await applyDmapProjectToState(loaded.parsed, state, key, 'replace', {
          seqs,
          dropLayerResources: safeDropLayerResources,
          servicesFile,
          bumpActivateGis,
          ingestBig: ingestBigGeojson,
          fileName: basename(loaded.path),
          ...(restoredProjectPath ? { resolvedProjectPath: restoredProjectPath } : {}),
        })

        let skipAutoSaveAfterRehydrate = false
        if (restoredProjectPath && effectiveWorkdir) {
          const relativePath = workspaceRelativePath(effectiveWorkdir, restoredProjectPath) ?? `maps/${basename(restoredProjectPath)}`
          const stem = basename(restoredProjectPath).replace(/\.dmap$/i, '') || state.mapName || key
          const currentDisk = await readProjectFileBaseline(restoredProjectPath)
          state.projectPath = restoredProjectPath
          state.projectFormat = 'dmap'
          state.mapName = stem
          if (
            currentDisk
            && typeof meta?.projectFileMtimeMs === 'number'
            && typeof meta?.projectFileSize === 'number'
            && (currentDisk.mtimeMs !== meta.projectFileMtimeMs || currentDisk.size !== meta.projectFileSize)
          ) {
            setProjectFileBaseline(state, { mtimeMs: meta.projectFileMtimeMs, size: meta.projectFileSize })
            state.autoSave = {
              status: 'error',
              error: `地图文件 ${relativePath} 在离线期间已被其他进程修改，已暂停自动保存以防覆写；请重新打开或另存为新地图`,
              relativePath,
              conflict: true,
              ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
            }
            skipAutoSaveAfterRehydrate = true
          } else {
            setProjectFileBaseline(state, currentDisk)
            state.autoSave = {
              status: 'saved',
              updatedAt: meta?.updatedAt || Date.now(),
              relativePath,
            }
            skipAutoSaveAfterRehydrate = true
          }
        } else {
          setProjectFileBaseline(state, null)
        }

        sessionRegistry.markRehydrated(key)
        notifyStateChanged(key, { bumpRev: true, ...(skipAutoSaveAfterRehydrate ? { skipAutoSave: true } : {}) })
        return {
          ok: true,
          sessionId: key,
          restored: true,
          layerCount: state.layers.length,
          snapshotPath: loaded.path,
        }
      } catch (err) {
        sessionRegistry.markRehydrated(key)
        return {
          ok: false,
          sessionId: key,
          restored: false,
          layerCount: store.has(key) ? store.get(key).layers.length : 0,
          error: err instanceof Error ? err.message : String(err),
        }
      } finally {
        rehydrateInFlight.delete(key)
      }
    })()
    rehydrateInFlight.set(key, task)
    return task
  }

  async function resumeSession(
    sessionId: string,
    resumeOpts: { activate?: boolean; label?: string; computeMode?: SessionComputeMode } = {},
  ): Promise<SessionResumeResult> {
    const key = sessionId.trim()
    if (!key) return { ok: false, sessionId: '', restored: false, layerCount: 0, error: '请提供要恢复的会话 ID' }
    if (sessionRegistry.enabled) {
      sessionRegistry.create({
        id: key,
        role: resumeOpts.activate ? 'agent' : 'manual',
        label: resumeOpts.label,
        activate: resumeOpts.activate === true,
        ...(resumeOpts.computeMode ? { computeMode: resumeOpts.computeMode } : {}),
      })
    }
    return rehydrateSession(key)
  }

  function buildSessionListPayload(snapshots: SessionSnapshotMeta[]) {
    const records: ManagedSessionRecord[] = sessionRegistry.enabled
      ? sessionRegistry.list()
      : store.keys().map((id) => ({
          id,
          role: 'agent' as ManagedSessionRole,
          computeMode: 'shared' as SessionComputeMode,
          workerId: instanceId,
          createdAt: startedAt,
          lastActivityAt: (store.has(id) ? store.get(id).lastClientPollAt : null) ?? startedAt,
          dehydrated: false,
        }))
    const now = Date.now()
    return {
      ok: true,
      instanceId,
      managed: sessionRegistry.enabled,
      activeSessionId: sessionRegistry.activeSessionId ?? strictSessionId ?? null,
      maxSessions: sessionRegistry.maxSessions,
      sessions: records.map((rec) => {
        const st = store.has(rec.id) ? store.get(rec.id) : null
        const sseCount = sseClients.get(rec.id)?.size ?? 0
        const clientConnected = sseCount > 0 || (st?.lastClientPollAt != null && now - st.lastClientPollAt < 15_000)
        return {
          ...rec,
          active: rec.id === sessionRegistry.activeSessionId,
          layerCount: st?.layers.length ?? 0,
          mapName: st?.mapName ?? null,
          clientConnected,
          sseClients: sseCount,
        }
      }),
      snapshots,
    }
  }

  function collectActiveDuckTables(): Set<string> {
    const active = plugins.collectActiveTableNames()
    for (const key of store.keys()) {
      const st = store.has(key) ? store.get(key) : null
      if (!st) continue
      for (const l of st.layers) {
        if (l.duckTable) active.add(l.duckTable)
      }
    }
    return active
  }

  async function sweepOrphanTables(sweepOpts: { graceMs?: number; dryRun?: boolean } = {}): Promise<OrphanSweepResult> {
    const engine = getDuckDb(config.duckdb)
    return engine.sweepOrphanTables({
      activeTables: collectActiveDuckTables(),
      ...(sweepOpts.graceMs !== undefined ? { graceMs: sweepOpts.graceMs } : {}),
      ...(sweepOpts.dryRun !== undefined ? { dryRun: sweepOpts.dryRun } : {}),
    })
  }

  // 定时孤儿内存表兜底回收（默认每 5 分钟，仅在 DuckDB 已运行且无在途 SQL 查询时执行）
  let orphanGcTimer: ReturnType<typeof setInterval> | null = null
  if (orphanGcIntervalMs > 0) {
    orphanGcTimer = setInterval(() => {
      const engine = getDuckDb(config.duckdb)
      if (!engine.isRunning()) return
      for (const key of store.keys()) {
        if (sqlStudio.peekSession(key)?.conn.isQueryRunning()) return
      }
      void sweepOrphanTables().catch(() => {})
    }, orphanGcIntervalMs)
    orphanGcTimer.unref?.()
  }

  // 空闲会话定时脱水休眠（仅在受控多会话模式且 sessionDehydrateMs > 0 时启用）
  let dehydrateTimer: ReturnType<typeof setInterval> | null = null
  if (sessionRegistry.enabled && sessionDehydrateMs > 0) {
    const checkEvery = Math.min(60_000, Math.max(5_000, Math.floor(sessionDehydrateMs / 4)))
    dehydrateTimer = setInterval(() => {
      const now = Date.now()
      for (const rec of sessionRegistry.list()) {
        if (rec.dehydrated) continue
        const sseCount = sseClients.get(rec.id)?.size ?? 0
        if (sseCount > 0) continue
        const studioSession = sqlStudio.peekSession(rec.id)
        if (studioSession?.conn.isQueryRunning()) continue
        const st = store.has(rec.id) ? store.get(rec.id) : null
        const lastActive = Math.max(rec.lastActivityAt, st?.lastClientPollAt ?? 0)
        if (now - lastActive >= sessionDehydrateMs) {
          void dehydrateSession(rec.id).catch(() => {})
        }
      }
    }, checkEvery)
    dehydrateTimer.unref?.()
  }

  async function handleSessionsRoute(req: IncomingMessage, res: ServerResponse, method: string): Promise<void> {
    if (method === 'GET') {
      const snapshots = await listSessionSnapshots(dataDir)
      json(res, buildSessionListPayload(snapshots))
      return
    }
    if (method !== 'POST') {
      fail(req, res, 405, 'METHOD_NOT_ALLOWED', 'method not allowed', 'method not allowed')
      return
    }
    let body: Record<string, unknown>
    try {
      const raw = await readBody(req, 32 * 1024)
      body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {}
    } catch {
      fail(req, res, 400, 'BAD_REQUEST', '请求体不是合法 JSON', 'Request body is not valid JSON')
      return
    }
    const action = typeof body.action === 'string' ? body.action.trim() : 'create'
    const targetId = typeof body.sessionId === 'string' ? body.sessionId.trim() : undefined
    const label = typeof body.label === 'string' ? body.label.trim() : undefined
    const activate = body.activate === true
    const role: ManagedSessionRole | undefined = body.role === 'agent' || body.role === 'manual' ? body.role : undefined
    const computeMode: SessionComputeMode | undefined =
      body.computeMode === 'dedicated' || body.computeMode === 'shared' ? body.computeMode : undefined

    try {
      if (action === 'create') {
        const rec = sessionRegistry.enabled
          ? sessionRegistry.create({ id: targetId, role, label, activate, ...(computeMode ? { computeMode } : {}) })
          : {
              id: targetId || `map-${randomBytes(6).toString('hex')}`,
              role: activate ? ('agent' as const) : ('manual' as const),
              ...(label ? { label } : {}),
              computeMode: computeMode ?? ('shared' as const),
              workerId: instanceId,
              createdAt: Date.now(),
              lastActivityAt: Date.now(),
              dehydrated: false,
            }
        const snapshots = await listSessionSnapshots(dataDir)
        json(res, {
          ...buildSessionListPayload(snapshots),
          session: rec,
        })
        return
      }
      if (action === 'switch') {
        if (!targetId) return void fail(req, res, 400, 'SESSION_ID_REQUIRED', '请提供 sessionId', 'Please provide sessionId')
        if (!sessionRegistry.enabled) return void fail(req, res, 400, 'SESSION_SWITCH_DISABLED', '当前运行模式未启用受控会话切换', 'Controlled session switching is not enabled in the current run mode')
        const rec = sessionRegistry.switchActive(targetId)
        if (rec.dehydrated) await rehydrateSession(rec.id)
        const snapshots = await listSessionSnapshots(dataDir)
        json(res, {
          ...buildSessionListPayload(snapshots),
          session: sessionRegistry.get(rec.id) ?? rec,
        })
        return
      }
      if (action === 'resume') {
        if (!targetId) return void fail(req, res, 400, 'SESSION_ID_REQUIRED', '请提供要恢复的 sessionId', 'Please provide the sessionId to resume')
        const resumed = await resumeSession(targetId, { activate, label, ...(computeMode ? { computeMode } : {}) })
        if (!resumed.ok && resumed.error) resumed.error = localizedErrorText(resumed.error, requestLocale(req))
        const snapshots = await listSessionSnapshots(dataDir)
        json(res, {
          ...buildSessionListPayload(snapshots),
          resumed,
          session: sessionRegistry.get(targetId) ?? null,
        })
        return
      }
      if (action === 'dehydrate') {
        const id = targetId || sessionRegistry.activeSessionId
        if (!id) return void fail(req, res, 400, 'SESSION_ID_REQUIRED', '请提供要休眠的 sessionId', 'Please provide the sessionId to dehydrate')
        const snap = await dehydrateSession(id)
        const snapshots = await listSessionSnapshots(dataDir)
        json(res, {
          ...buildSessionListPayload(snapshots),
          snapshot: snap,
        })
        return
      }
      if (action === 'close') {
        if (!targetId) return void fail(req, res, 400, 'SESSION_ID_REQUIRED', '请提供要关闭的 sessionId', 'Please provide the sessionId to close')
        if (sessionRegistry.enabled) {
          sessionRegistry.remove(targetId)
        }
        disposeSession(targetId)
        await deleteSessionMeta(dataDir, targetId).catch(() => {})
        const snapshots = await listSessionSnapshots(dataDir)
        json(res, buildSessionListPayload(snapshots))
        return
      }
      fail(req, res, 400, 'SESSION_UNKNOWN_ACTION', `未知会话动作：${action}`, `Unknown session action: ${action}`)
    } catch (err) {
      if (err instanceof SessionRegistryError) {
        const status = err.code === 'SESSION_NOT_FOUND' ? 404 : err.code === 'MAX_SESSIONS_REACHED' ? 429 : 400
        const locale = requestLocale(req)
        const en = sessionRegistryErrorText(err, locale)
        fail(req, res, status, err.code, err.message, en)
        return
      }
      const msg = localizedErrorText(err, requestLocale(req))
      fail(req, res, 500, 'INTERNAL_ERROR', msg, msg)
    }
  }

  async function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
    return new Promise<Buffer>((resolveBuf, rejectBuf) => {
      const chunks: Buffer[] = []
      let total = 0
      req.on('data', (chunk: Buffer | string) => {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += b.byteLength
        if (total > maxBytes) {
          req.destroy()
          rejectBuf(new PluginManagerError('ARCHIVE_TOO_LARGE', '插件包大小超过上限', 413))
          return
        }
        chunks.push(b)
      })
      req.on('end', () => resolveBuf(Buffer.concat(chunks, total)))
      req.on('error', rejectBuf)
    })
  }

  async function handlePluginsRoute(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    method: string,
  ): Promise<void> {
    await plugins.initAll()
    try {
      if (pathname === '/webgis/plugins' && method === 'GET') {
        json(res, {
          ok: true,
          instanceId,
          airGapped: isAirGappedNow(),
          fingerprint: plugins.fingerprint(),
          plugins: plugins.list(),
        })
        return
      }
      if (pathname === '/webgis/plugins/install' && method === 'POST') {
        const ct = (headerString(req, 'content-type') ?? '').toLowerCase()
        let installed
        if (ct.includes('application/json')) {
          const raw = await readBody(req, Math.ceil(PLUGIN_MAX_TGZ_BYTES * 1.4))
          const body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {}
          if (typeof body.filePath === 'string' && body.filePath.trim()) {
            installed = await plugins.installFromFilePath(body.filePath)
          } else if (typeof body.tgzBase64 === 'string' && body.tgzBase64.trim()) {
            installed = await plugins.installFromTgzBuffer(Buffer.from(body.tgzBase64, 'base64'))
          } else {
            throw new PluginManagerError('BAD_REQUEST', '请提供 filePath 或 tgzBase64', 400)
          }
        } else {
          const buf = await readBinaryBody(req, PLUGIN_MAX_TGZ_BYTES)
          installed = await plugins.installFromTgzBuffer(buf)
        }
        json(res, {
          ok: true,
          plugin: installed,
          fingerprint: plugins.fingerprint(),
          plugins: plugins.list(),
        })
        return
      }
      const actionMatch = /^\/webgis\/plugins\/([^/]+)\/(enable|disable|refresh|uninstall)$/.exec(pathname)
      if (actionMatch && method === 'POST') {
        const pluginId = decodeURIComponent(actionMatch[1]!)
        const action = actionMatch[2]!
        if (action === 'enable') {
          const plugin = await plugins.enable(pluginId)
          json(res, { ok: true, plugin, fingerprint: plugins.fingerprint(), plugins: plugins.list() })
          return
        }
        if (action === 'disable') {
          const plugin = await plugins.disable(pluginId)
          json(res, { ok: true, plugin, fingerprint: plugins.fingerprint(), plugins: plugins.list() })
          return
        }
        if (action === 'refresh') {
          const plugin = await plugins.refresh(pluginId)
          json(res, { ok: true, plugin, fingerprint: plugins.fingerprint(), plugins: plugins.list() })
          return
        }
        if (action === 'uninstall') {
          const result = await plugins.uninstall(pluginId)
          json(res, { ...result, fingerprint: plugins.fingerprint(), plugins: plugins.list() })
          return
        }
      }
      jsonError(res, 404, 'Unknown plugin endpoint')
    } catch (err) {
      if (err instanceof PluginManagerError) {
        jsonError(res, err.status, err.message, err.code)
        return
      }
      jsonError(res, 500, err instanceof Error ? err.message : String(err))
    }
  }

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname.replace(/\/+$/, '')
    const reqMethod = (req.method ?? 'GET').toUpperCase()
    const isTokenStaticRead =
      (pathname.startsWith('/webgis/html-pane/') && pathname !== '/webgis/html-pane/open' && pathname !== '/webgis/html-pane/close')
      || pathname.startsWith('/webgis/tiles3d/')
      || pathname.startsWith('/webgis/ext-ui/')
      || isTileTokenStaticRead(reqMethod, pathname)

    if (isTokenStaticRead) {
      if (!isLoopbackHost(req)) {
        return void jsonError(res, 403, 'forbidden')
      }
    } else if (!isTrustedLocalRequest(req)) {
      return void jsonError(res, 403, 'forbidden')
    }

    if (reqMethod === 'GET' && pathname === '/webgis/health') {
      json(res, getHealth())
      return
    }

    if (pathname === '/webgis/plugins' || pathname.startsWith('/webgis/plugins/')) {
      await handlePluginsRoute(req, res, pathname, reqMethod)
      return
    }

    if (pathname.startsWith('/webgis/ext-ui/') && reqMethod === 'GET') {
      await plugins.initAll()
      const rest = pathname.slice('/webgis/ext-ui/'.length)
      const slashIdx = rest.indexOf('/')
      if (slashIdx <= 0) {
        return void jsonError(res, 404, 'invalid plugin asset path')
      }
      const pluginId = decodeURIComponent(rest.slice(0, slashIdx))
      const relPath = decodeURIComponent(rest.slice(slashIdx + 1))
      await plugins.serveAsset(pluginId, relPath, req, res)
      return
    }

    if (pathname === '/webgis/sessions') {
      await handleSessionsRoute(req, res, reqMethod)
      return
    }

    const rawSession = url.searchParams.get('session')?.trim() || headerString(req, 'x-webgis-session')?.trim()
    let sessionId = rawSession ? rawSession.slice(0, 200) : undefined
    const isSessionExempt =
      STATIC_ASSET_PATHS.has(pathname)
      || isTokenStaticRead
      || pathname === '/webgis/status'
      || pathname === '/webgis/agents/status'

    if (pathname === '/webgis/agents/status') {
      if (reqMethod !== 'GET') {
        jsonError(res, 405, 'method not allowed', 'METHOD_NOT_ALLOWED')
        return
      }
      if (!getAgentsStatus) {
        const unsupported: AgentsStatusResponse = {
          ok: true,
          supported: false,
          cachedAt: Date.now(),
          summary: {
            connectedCount: 0,
            onlineCount: 0,
            installedOnlyCount: 0,
            notDetectedCount: 0,
            totalCalls: 0,
          },
          cli: null,
          agents: [],
        }
        json(res, unsupported)
        return
      }
      const refreshRaw = url.searchParams.get('refresh')?.trim().toLowerCase()
      const refresh = refreshRaw === '1' || refreshRaw === 'true'
      try {
        const payload = await getAgentsStatus({ refresh })
        json(res, payload)
      } catch (err) {
        jsonError(res, 500, err instanceof Error ? err.message : String(err))
      }
      return
    }

    if (sessionRegistry.enabled && !isSessionExempt) {
      if (!sessionId) {
        sessionId = sessionRegistry.activeSessionId ?? strictSessionId
        if (!sessionId) {
          // 多租户白名单且无任何已注册会话：没有可回退的全局活跃会话，必须显式提供 session。
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              ok: false,
              error: 'A session parameter is required.',
              code: 'SESSION_REQUIRED',
              instanceId,
            }),
          )
          return
        }
      } else if (!sessionRegistry.has(sessionId)) {
        const resumableSnapshot = sessionId !== 'anon' && existsSync(getSessionSnapshotPath(dataDir, sessionId))
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: false,
            error: say(req, `会话「${sessionId}」与当前独立实例不匹配`, `Session "${sessionId}" does not match the current standalone instance`),
            code: 'SESSION_MISMATCH',
            activeSessionId: sessionRegistry.activeSessionId ?? strictSessionId ?? null,
            instanceId,
            requestedSessionId: sessionId,
            resumableSnapshot,
          }),
        )
        return
      }
      if (sessionId) {
        const rec = sessionRegistry.get(sessionId)
        if (rec?.dehydrated) {
          await rehydrateSession(sessionId)
        }
        sessionRegistry.touch(sessionId)
      }
    }

    const requestCwd = url.searchParams.get('cwd')?.trim() || headerString(req, 'x-webgis-cwd')?.trim()
    if (requestCwd) {
      autoSavePendingCwd.set(sessionId?.trim() || 'anon', requestCwd)
    }

    if (isWebgisRouteBlocked(pathname)) {
      return void fail(req, res, 503, 'WEBGIS_DISABLED', 'WebGIS 插件已关闭', 'The WebGIS plugin is disabled')
    }

    for (const r of routeDefs) {
      if (r.match(pathname, reqMethod)) {
        const state = stateFor(sessionId)
        const startedReqAt = performance.now()
        const locale = requestLocale(req, url)
        sessionLocales.set(sessionId?.trim() || 'anon', locale)
        observeRouteResponse(res, reqMethod, pathname, sessionId, startedReqAt, locale)
        telemetry.observeRoute(pathname, reqMethod, sessionId, res)
        await r.h(req, res, url, pathname, sessionId, state, routeApi)
        return
      }
    }
    const pluginMatch = plugins.matchRoute(pathname, reqMethod)
    if (pluginMatch) {
      if (!pluginMatch.allowed || !pluginMatch.route) {
        const code = pluginMatch.blockedStatus === 'activation_required'
          ? 'PLUGIN_ACTIVATION_REQUIRED'
          : pluginMatch.blockedStatus === 'disabled'
            ? 'PLUGIN_DISABLED'
            : 'PLUGIN_UNAVAILABLE'
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: false,
            code,
            pluginId: pluginMatch.pluginId,
            status: pluginMatch.blockedStatus ?? 'disabled',
            message: pluginMatch.blockedMessage ?? null,
            error: pluginMatch.blockedMessage?.title ?? `Plugin "${pluginMatch.pluginId}" is not active`,
          }),
        )
        return
      }
      const state = stateFor(sessionId)
      const startedReqAt = performance.now()
      const locale = requestLocale(req, url)
      sessionLocales.set(sessionId?.trim() || 'anon', locale)
      observeRouteResponse(res, reqMethod, pathname, sessionId, startedReqAt, locale)
      telemetry.observeRoute(pathname, reqMethod, sessionId, res)
      await pluginMatch.route.h(req, res, url, pathname, sessionId, state as unknown as Record<string, unknown>, routeApi as unknown as CoreRouteApi)
      return
    }
    notFound(res, say(req, '未知 WebGIS 路由', 'Unknown WebGIS route'))
  }

  /** 捕获失败的 /webgis/* 请求并写入当前会话消息日志（路由显式记录过的响应会跳过）。 */
  function observeRouteResponse(
    res: ServerResponse,
    method: string,
    pathname: string,
    sessionId: string | undefined,
    startedAt: number,
    locale: 'zh' | 'en' = 'zh',
  ): void {
    if (!shouldObserveRoute(method, pathname)) return
    let captured = ''
    const origEnd = res.end
    res.end = function (this: ServerResponse, ...args: unknown[]) {
      try {
        if (captured.length < 8192) {
          const chunk = args[0]
          let text = ''
          if (typeof chunk === 'string') text = chunk
          else if (Buffer.isBuffer(chunk)) text = chunk.toString('utf8')
          else if (chunk instanceof Uint8Array) text = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('utf8')
          if (text) captured += text.slice(0, 8192 - captured.length)
        }
      } catch {
        // 捕获响应体失败不影响正常响应
      }
      return (origEnd as (...a: unknown[]) => ServerResponse).apply(this, args)
    } as typeof res.end
    res.once('finish', () => {
      try {
        if (isResponseLogged(res)) return
        const status = res.statusCode || 200
        if (status < 400) return
        const failure = classifyHttpFailure({
          method,
          pathname,
          status,
          bodyText: captured,
          durationMs: performance.now() - startedAt,
          ts: Date.now(),
          locale,
        })
        messages.record(sessionId, { ...failure, locale })
      } catch (err) {
        runtime.logger.warn?.('[webgis] messages route observer failed:', err)
      }
    })
  }

  function getHealth(): DuckMapHealthSnapshot {
    const engine = getDuckDb(config.duckdb)
    let totalSse = 0
    for (const set of sseClients.values()) totalSse += set.size
    const primarySid = sessionRegistry.activeSessionId ?? strictSessionId ?? null
    const targetSt = primarySid
      ? (store.has(primarySid) ? store.get(primarySid) : null)
      : null
    let layerCount = 0
    if (targetSt) {
      layerCount = targetSt.layers.length
    } else {
      for (const st of store.all()) layerCount += st.layers.length
    }
    const regList = sessionRegistry.list()
    return {
      ok: true,
      pid: process.pid,
      instanceId,
      hostKind: runtime.hostKind,
      workerId: instanceId,
      sessionId: primarySid,
      uptimeMs: Math.max(0, Date.now() - startedAt),
      duckdbRunning: engine.isRunning(),
      duckdbTables: engine.tableNames().length,
      activeSessions: store.size,
      registeredSessions: regList.length,
      dehydratedSessions: regList.filter((r) => r.dehydrated).length,
      layerCount,
      layersRev: targetSt?.layersRev ?? 0,
      sseClients: totalSse,
      memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      activeGeoJobs: geoRunner.activeCount,
      queuedGeoJobs: geoRunner.queuedCount,
    }
  }

  function safeRemoveExtractedDir(dir: string | null | undefined): void {
    if (!dir) return
    const abs = resolve(dir)
    const tmpBase = resolve(tmpdir())
    if (!abs.startsWith(tmpBase + '/') && !abs.startsWith(tmpBase + '\\')) return
    void rm(abs, { recursive: true, force: true }).catch(() => {})
  }

  function closeSessionSseClients(sessionId: string, reason: string): void {
    const clients = sseClients.get(sessionId)
    if (!clients) return
    const payload = `event: session_closed\ndata: ${JSON.stringify({ sessionId, instanceId, reason })}\n\n`
    for (const res of clients) {
      try {
        if (!res.writableEnded) {
          res.write(payload)
          res.end()
        }
      } catch { /* ignore */ }
    }
    clients.clear()
    sseClients.delete(sessionId)
    sseStateHash.delete(sessionId)
  }

  function disposeSession(sessionId: string): void {
    const key = sessionId?.trim() || 'anon'
    const timer = autoSaveTimers.get(key)
    if (timer) {
      clearTimeout(timer)
      autoSaveTimers.delete(key)
    }
    autoSavePendingCwd.delete(key)
    const st = store.has(key) ? store.get(key) : null
    if (st) {
      for (const l of st.layers) dropLayerResources(l)
      safeRemoveExtractedDir(st.projectExtractedDir)
      st.projectExtractedDir = null
    }
    disposePlansForSession(key)
    arrowCacheClearSession(key)
    revokeTile3dTokensForSession(key)
    revokeHtmlPaneTokensForSession(key)
    void sqlStudio.disposeSession(key).catch(() => {})
    void plugins.disposeSession(key).catch(() => {})
    closeSessionSseClients(key, 'disposed')
    commitQueue.disposeSession(key)
    store.dispose(key)
    messages.dispose(key)
    history.dispose(key)
    activateGisSessions.delete(key)
  }

  async function dispose(): Promise<void> {
    if (dehydrateTimer) {
      clearInterval(dehydrateTimer)
      dehydrateTimer = null
    }
    if (orphanGcTimer) {
      clearInterval(orphanGcTimer)
      orphanGcTimer = null
    }
    for (const timer of autoSaveTimers.values()) clearTimeout(timer)
    autoSaveTimers.clear()
    // 进程退出前先冲刷所有活跃会话的工作空间自动保存（`<workdir>/maps/<name>.dmap`）
    for (const key of store.keys()) {
      const st = store.has(key) ? store.get(key) : null
      if (st && hasAutoSaveableContent(st)) {
        await flushWorkspaceAutoSave(key).catch(() => {})
      }
    }
    // 进程退出前为所有仍在内存中的活跃会话落盘轻量 `.dmap` 快照与侧车元数据（遵守 Air-Gapped 与 5MB/7天/30份策略）
    const snapshotAirGapped = isAirGappedNow()
    if (!snapshotAirGapped) {
      const persistedMetaKeys = new Set<string>()
      for (const key of store.keys()) {
        if (key === 'anon') continue
        persistedMetaKeys.add(key)
        await persistSessionMeta(key).catch(() => {})
        const st = store.has(key) ? store.get(key) : null
        if (!st) continue
        await saveSessionSnapshot(dataDir, key, st, {
          maxBytes: snapshotMaxBytes,
          maxAgeMs: snapshotMaxAgeMs,
          maxCount: snapshotMaxCount,
          airGapped: false,
        }).catch(() => {})
      }
      // 空画布但已注册且绑定了工作区的会话也同步落盘侧车元数据
      for (const rec of sessionRegistry.list()) {
        if (rec.id && rec.id !== 'anon' && !persistedMetaKeys.has(rec.id)) {
          await persistSessionMeta(rec.id).catch(() => {})
        }
      }
    }
    for (const key of store.keys()) {
      disposeSession(key)
    }
    for (const key of [...sseClients.keys()]) {
      closeSessionSseClients(key, 'shutdown')
    }
    sseClients.clear()
    sseStateHash.clear()
    commitQueue.disposeAll()
    disposeAllPlans()
    await plugins.disposeAll()
    await geoRunner.dispose()
    await sqlStudio.disposeAll().catch(() => {})
    await telemetry.dispose().catch(() => {})
    messages.disposeAll()
    await getDuckDb(config.duckdb).close().catch(() => {})
    await rm(procTempRoot, { recursive: true, force: true }).catch(() => {})
  }

  const executor = new InProcessExecutor({
    instanceId,
    sessionRegistry,
    tools,
    handleHttpRequest,
  })

  return {
    instanceId,
    procTempRoot,
    ...(strictSessionId ? { strictSessionId } : {}),
    sessionRegistry,
    executor,
    runtime,
    config,
    routeApi,
    commitQueue,
    tools,
    systemPrompts,
    extensions,
    plugins,
    telemetry,
    getHealth,
    handleHttpRequest,
    dehydrateSession,
    rehydrateSession,
    resumeSession,
    listSnapshots: () => listSessionSnapshots(dataDir),
    flushWorkspaceAutoSave,
    persistSessionMeta,
    disposeSession,
    sweepOrphanTables,
    dispose,
    messages,
    analysisActions,
    configReady,
  }
}
