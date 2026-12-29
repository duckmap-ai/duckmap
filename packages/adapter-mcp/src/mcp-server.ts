/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DuckMap 官方 MCP Server（基于 @modelcontextprotocol/sdk）。
 * 一套实现同时对接 Claude Code、Claude Desktop、Codex CLI、Cursor、Windsurf 与 Antigravity：
 * - Tools：暴露 66 个 `@duckmap/core` 空间/DuckDB/SQL/工程工具 + 5 个 MCP 原生编排工具（总计 71 个）；
 * - Resources：暴露 `duckmap://state`（实时地图与图层摘要）与 `duckmap://workbench/url`；
 * - Prompts：暴露 `gis-assistant` 与 `spatial-analyst-guide` 专业空间分析提示词模板。
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  RootsListChangedNotificationSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  deleteSessionMeta,
  isUnsafeDefaultWorkdir,
  SessionRegistryError,
} from '@duckmap/core'
import { sanitizeAsciiSessionId } from './daemon.js'
import {
  DAEMON_RELEASE_TIMEOUT_MS,
  DaemonClient,
  type DaemonAttachRequest,
  type DaemonAttachResponse,
  type DaemonCallResponse,
  type DaemonDiscovery,
  type DaemonSessionRecord,
  type DaemonToolTelemetryRequest,
} from './daemon-client.js'
import { extractIdempotencyKey, IdempotencyCache } from './idempotency.js'
import {
  buildWorkbenchUrl,
  openUrlInBrowser,
  resolveHostBrowserCapability,
  resolveMcpBrowserOpenPolicy,
  startMcpWorkbench,
  type DuckMapHostBrowserCapability,
  type McpWorkbenchHandle,
  type McpWorkbenchOptions,
  type McpWorkspaceInfo,
  type ResolvedHostBrowserCapability,
  type WorkbenchSurfaceMode,
} from './local-workbench.js'
import { buildStateSummary } from './state-summary.js'
import {
  coreToolToMcpTool,
  extractToolErrorCode,
  formatCoreToolOutput,
  invalidWorkdirResult,
  normalizeHostModelField,
  saveExportImageFallback,
  MAX_HOST_MODEL_NAME_LEN,
  MAX_HOST_MODEL_PROVIDER_LEN,
} from './tool-format.js'
import {
  applyToolProfile,
  isToolAllowedInProfile,
  resolveToolProfile,
  toolDisabledInProfileResult,
} from './profiles.js'
import {
  buildWorkdirRebindWarning,
  CANDIDATE_PATH_ARG_KEYS,
  normalizeSafeWorkdir,
  validateRequestedWorkdir,
  workspaceHintFor,
  type WorkdirRebindWarning,
} from './workspace-utils.js'
import { DUCKMAP_MCP_VERSION } from './version.js'

export { DUCKMAP_MCP_VERSION } from './version.js'
export type { DuckMapHostBrowserCapability } from './local-workbench.js'

export interface DuckMapMcpActivity {
  inFlightTools: number
  lastActivityAt: number
}

export interface DuckMapMcpInstance {
  readonly mcpServer: Server
  readonly workbench: McpWorkbenchHandle
  /** 运行态活动摘要（供 CLI 空闲自杀看门狗判断是否安全退出）。 */
  getActivity(): DuckMapMcpActivity
  close(): Promise<void>
}

const MCP_ORCHESTRATION_TOOLS: Tool[] = [
  {
    name: 'webgis_open_workbench',
    description:
      'Return the live local DuckMap WebGIS Workbench URL (MapLibre + Deck.gl + SQL Console + Symbology + Map Export) and optionally open it. The system browser is NOT launched by default: share the returned workbenchUrl with the user as a clickable link. Set openInBrowser=true only when the user explicitly asks to open the system browser; when the host declares a managed browser (built-in / in-app browser), system-browser launch is always suppressed and the host handles the link. Use mode="desktop" for a full-page workbench or mode="embedded" to get a compact embed-ready URL (?embed=1) for Agent/Harness sidebars or WebViews; when mode is omitted, the host preferred surface is used (desktop for standalone desktop).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Optional registered sessionId to open (defaults to the current active Agent session).',
        },
        mode: {
          type: 'string',
          enum: ['desktop', 'embedded'],
          description: 'Target surface layout: "desktop" (full browser) or "embedded" (compact Harness/WebView sidebar). Defaults to the host preferred surface ("desktop" for standalone desktop; hosts may declare "embedded").',
        },
        openInBrowser: {
          type: 'boolean',
          description: 'Whether MCP should launch the URL in the system browser. Defaults to false; set true only when the user explicitly asks to open the system browser. Never launches when the host declares a managed/built-in browser or when disabled by --no-open / DUCKMAP_AUTO_OPEN=0 — return workbenchUrl to the user as a clickable link instead.',
        },
        topbar: {
          type: 'boolean',
          description: 'Whether to show the top bar (set false to hide it inside tight Harness WebViews).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'webgis_get_state',
    description:
      'Inspect the current DuckMap session state: sessionId, workspace binding (dir, source, mapsDir, candidateDir, workspaceHint, sessionHint), active basemap, all layers (id, name, geometryTypes, featureCount, visible, color, mode, bbox), layer groups, and workbench URLs.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'webgis_navigate',
    description:
      'Pan and zoom the live DuckMap browser canvas to a specific longitude/latitude and zoom level.',
    inputSchema: {
      type: 'object',
      properties: {
        lng: { type: 'number', description: 'Target longitude in WGS-84 (-180 to 180).' },
        lat: { type: 'number', description: 'Target latitude in WGS-84 (-90 to 90).' },
        zoom: { type: 'number', description: 'Optional MapLibre zoom level (0 to 22).' },
      },
      required: ['lng', 'lat'],
      additionalProperties: false,
    },
  },
  {
    name: 'webgis_get_export_image',
    description:
      'Retrieve the most recently exported map PNG or captured map screenshot from the active DuckMap workbench session as a native MCP image so you can visually inspect the cartography and spatial distribution. Also persists the latest image to disk and returns savedPath for hosts that omit MCP image blocks.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'webgis_session',
    description:
      'Manage isolated map canvases within this DuckMap MCP server (hybrid multi-session model; the server caps concurrent sessions and evicts idle ones by LRU snapshot). Use action="list" to inspect active sessions and resumable snapshots; "create" to open a fresh blank comparison canvas (activate=false by default) or isolate a new conversation/project in persistent MCP hosts (activate=true, optional workdir); "switch" to move Agent focus to another registered session; "resume" to restore a saved ~/.duckmap/sessions/<id>.dmap snapshot after restart/idle; "close" to dispose an unused canvas; "set_workdir" to bind this session\'s workspace directory (maps/*.dmap and intermediate data are stored under <workdir>/maps/). Workspace priority: set_workdir > host context > MCP roots/list > optional --workdir fallback.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'switch', 'resume', 'close', 'set_workdir'],
          description: 'Session lifecycle action to execute.',
        },
        sessionId: {
          type: 'string',
          description: 'Target sessionId (optional for create; required for switch, resume, close; defaults to the active session for set_workdir).',
        },
        workdir: {
          type: 'string',
          description: 'Absolute directory path to bind as this session\'s workspace (maps/*.dmap and intermediate data will be stored under <workdir>/maps/).',
        },
        label: {
          type: 'string',
          description: 'Optional human-readable label for a created or resumed map canvas.',
        },
        activate: {
          type: 'boolean',
          description: 'For create: whether to switch Agent focus to the new canvas (default false = manual comparison canvas). For resume: defaults to true.',
        },
        openInBrowser: {
          type: 'boolean',
          description: 'Whether MCP should launch the target canvas URL in the system browser. Defaults to false; set true only when the user explicitly asks to open the system browser. Subject to server policy (--no-open / DUCKMAP_AUTO_OPEN=0) and host browser capability; suppressed when the host manages browser opening.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
]

/** 桥接层本地处理的编排工具名集合（其余核心工具统一转发 daemon `/call`，由 daemon 负责埋点）。 */
const BRIDGE_LOCAL_ORCHESTRATION_TOOL_NAMES: ReadonlySet<string> = new Set(
  MCP_ORCHESTRATION_TOOLS.map((tool) => tool.name),
)

/** MCP 传输级宿主上下文参数名（由 DSH 等宿主桥接插件随工具调用注入，业务工具执行前剥离）。 */
export const DUCKMAP_HOST_CONTEXT_ARG = '__duckmapHostContext'

export interface DuckMapHostContext {
  /** 宿主类型（如 `dsh`）。 */
  host?: string
  /** 宿主浏览器能力声明；显式声明优先于 legacy host 推断。 */
  browser?: DuckMapHostBrowserCapability
  /** 宿主应用版本（可选；若提供则优先于 MCP clientInfo.version 作为 host_version）。 */
  hostVersion?: string
  /** 调用方宿主的当前工作区/工作目录绝对路径；为 null 表示当前宿主会话没有绑定工作区。 */
  cwd: string | null
  /** 调用方宿主会话 ID（仅用于诊断）。 */
  sessionId?: string
  /** 调用方宿主工作区 ID（仅用于诊断）。 */
  workspaceId?: string
  /** 宿主显式告知当前会话无可用工作区时，清除此前绑定的工作区，避免串用旧工作区。 */
  workspaceAvailable?: boolean
  /** 可选模型提供方（仅用于遥测时间线元数据，不影响任何浏览器/工作区能力）。 */
  modelProvider?: string
  /** 可选模型名称（仅用于遥测时间线元数据，不影响任何浏览器/工作区能力）。 */
  modelName?: string
}

/** 宿主上下文是否携带影响浏览器/工作区行为字段（纯模型字段仅作为遥测元数据）。 */
function hasHostContextBehavior(hostContext: DuckMapHostContext | null): boolean {
  if (!hostContext) return false
  return Boolean(
    hostContext.host
    || hostContext.browser
    || hostContext.cwd
    || hostContext.workspaceAvailable === false,
  )
}

/**
 * 从 MCP 工具参数中提取可选宿主上下文（`__duckmapHostContext`）并剥离该传输级字段，
 * 避免把宿主桥接信息误传给业务工具 schema 校验。
 */
export function extractHostContext(rawArgs: Record<string, unknown>): {
  hostContext: DuckMapHostContext | null
  cleanArgs: Record<string, unknown>
} {
  if (!Object.prototype.hasOwnProperty.call(rawArgs, DUCKMAP_HOST_CONTEXT_ARG)) {
    return { hostContext: null, cleanArgs: rawArgs }
  }
  const cleanArgs: Record<string, unknown> = { ...rawArgs }
  const raw = cleanArgs[DUCKMAP_HOST_CONTEXT_ARG]
  delete cleanArgs[DUCKMAP_HOST_CONTEXT_ARG]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { hostContext: null, cleanArgs }
  }
  const rec = raw as Record<string, unknown>
  const cwd = typeof rec.cwd === 'string' ? rec.cwd.trim() : ''
  const workspaceUnavailable = rec.workspaceAvailable === false
  const host = typeof rec.host === 'string' && rec.host.trim() ? rec.host.trim() : undefined
  const hostVersion =
    typeof rec.hostVersion === 'string' && rec.hostVersion.trim() ? rec.hostVersion.trim() : undefined
  // 仅接受对象且 managed 为 boolean 的显式能力声明；preferredSurface 仅接受合法枚举，无效字段静默忽略。
  let browser: DuckMapHostBrowserCapability | undefined
  if (rec.browser && typeof rec.browser === 'object' && !Array.isArray(rec.browser)) {
    const rawBrowser = rec.browser as Record<string, unknown>
    if (typeof rawBrowser.managed === 'boolean') {
      const preferredSurface =
        rawBrowser.preferredSurface === 'embedded' || rawBrowser.preferredSurface === 'desktop'
          ? rawBrowser.preferredSurface
          : undefined
      browser = {
        managed: rawBrowser.managed,
        ...(preferredSurface ? { preferredSurface } : {}),
      }
    }
  }
  const modelProvider = normalizeHostModelField(rec.modelProvider, MAX_HOST_MODEL_PROVIDER_LEN)
  const modelName = normalizeHostModelField(rec.modelName, MAX_HOST_MODEL_NAME_LEN)
  // 仅含 hostVersion / 模型字段时也算有效宿主上下文（模型字段仅作遥测元数据）。
  if (!cwd && !workspaceUnavailable && !host && !browser && !hostVersion && !modelProvider && !modelName) {
    return { hostContext: null, cleanArgs }
  }
  const sessionId = typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId.trim() : undefined
  const workspaceId = typeof rec.workspaceId === 'string' && rec.workspaceId.trim() ? rec.workspaceId.trim() : undefined
  return {
    hostContext: {
      cwd: cwd || null,
      ...(host ? { host } : {}),
      ...(browser ? { browser } : {}),
      ...(hostVersion ? { hostVersion } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(workspaceUnavailable ? { workspaceAvailable: false } : {}),
      ...(modelProvider ? { modelProvider } : {}),
      ...(modelName ? { modelName } : {}),
    },
    cleanArgs,
  }
}

/** 提取单全局桥接宿主的会话隔离路由键（要求 host 与 sessionId 同时存在，兼容仅传 host+cwd 的旧测试）。 */
function extractHostSessionRoute(
  hostContext: DuckMapHostContext | null,
): { host: string; hostSessionId: string; hostKey: string } | null {
  if (!hostContext?.host || !hostContext?.sessionId) return null
  const host = hostContext.host.trim()
  const hostSessionId = hostContext.sessionId.trim()
  if (!host || !hostSessionId) return null
  const hostKey = sanitizeAsciiSessionId(`${host}:${hostSessionId}`)
  if (!hostKey) return null
  return { host, hostSessionId, hostKey }
}

function summarizeWorkbench(workbench: McpWorkbenchHandle) {
  return buildStateSummary({
    app: workbench.server.app,
    sessionId: workbench.sessionId,
    workbenchUrl: workbench.workbenchUrl,
    embeddedWorkbenchUrl: workbench.getWorkbenchUrl({ mode: 'embedded' }),
    desktopWorkbenchUrl: workbench.getWorkbenchUrl({ mode: 'desktop' }),
    workspace: workbench.getWorkspaceInfo(workbench.sessionId),
  })
}

export async function createDuckMapMcpServer(
  opts: McpWorkbenchOptions = {},
): Promise<DuckMapMcpInstance> {
  const workbench = await startMcpWorkbench(opts)
  const { app } = workbench.server
  const profile = resolveToolProfile(opts.profile)
  const idempotency = new IdempotencyCache()
  // 仅当用户显式传 --session / DUCKMAP_SESSION_ID / --resume 时锁定会话；绝不把随机 mcp-<hex> 当作显式锁。
  const explicitSessionLock = Boolean(
    opts.sessionId?.trim()
    || process.env.DUCKMAP_SESSION_ID?.trim()
    || opts.resumeSessionId?.trim(),
  )
  const hostSessionMap = new Map<string, string>()
  const closedHostDefaultKeys = new Set<string>()
  let inProcessHostQueue: Promise<void> = Promise.resolve()
  let inFlightTools = 0
  let lastActivityAt = Date.now()
  let initialRootsRefresh: Promise<void> | null = null
  const touchActivity = () => {
    lastActivityAt = Date.now()
  }
  const hostBrowserResultFields = (): Record<string, unknown> => {
    if (!workbench.isSystemBrowserSuppressed()) return {}
    if (workbench.getHostBrowserCapability().managed) {
      return {
        openInBrowserSuppressed: true,
        browserSuppressedReason: 'host-managed',
        browserHint:
          'This host provides a built-in/in-app browser that handles workbench links; system browser launch was suppressed. Return workbenchUrl to the user as a clickable link instead of retrying a system-browser launch.',
      }
    }
    return {
      openInBrowserSuppressed: true,
      browserSuppressedReason: 'disabled',
      browserHint:
        'System browser launch is disabled by --no-open or DUCKMAP_AUTO_OPEN=0. Return workbenchUrl to the user as a clickable link.',
    }
  }

  const mcpServer = new Server(
    {
      name: 'duckmap-mcp',
      version: DUCKMAP_MCP_VERSION,
    },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: {},
        prompts: {},
      },
    },
  )

  const unsubscribePlugins = app.plugins.onChange(() => {
    void mcpServer.sendToolListChanged().catch(() => {})
  })

  // 将 MCP initialize.clientInfo（Agent/客户端自报名称与版本）注入遥测上下文；
  // 宿主桥接提供 hostVersion 时优先作为 host_version。Fail-open，绝不阻塞 MCP 请求。
  const syncTelemetryClientIdentity = (hostContext?: DuckMapHostContext | null): void => {
    try {
      const clientInfo = mcpServer.getClientVersion()
      const hostName = clientInfo?.name?.trim() || hostContext?.host?.trim()
      const hostVersion = hostContext?.hostVersion?.trim() || clientInfo?.version?.trim()
      app.telemetry.updateClientRuntime({
        surface: 'mcp',
        ...(hostName ? { hostName } : {}),
        ...(hostVersion ? { hostVersion } : {}),
      })
      if (hostName) {
        const aid = workbench.recordAgentActivity({
          clientName: clientInfo?.name?.trim(),
          clientVersion: hostVersion,
          host: hostContext?.host?.trim(),
          transport: 'mcp',
          sessionId: workbench.sessionId,
          incrementCall: false,
        })
        if (aid) workbench.setActiveAgentLease(aid)
      }
    } catch {
      // ignore
    }
  }
  // 读取 MCP 客户端声明的 roots/list（file:// 根目录），过滤不安全路径后同步到 workbench。
  // Fail-open：失败只写 stderr，绝不阻塞或破坏 JSON-RPC 通道。
  const refreshMcpRoots = async (): Promise<string[]> => {
    try {
      const capabilities = mcpServer.getClientCapabilities?.()
      if (!capabilities?.roots) return []
      const result = await mcpServer.listRoots(undefined, { timeout: 2000 })
      const dirs: string[] = []
      for (const root of result.roots ?? []) {
        if (typeof root.uri !== 'string' || !root.uri.startsWith('file://')) continue
        try {
          const rootPath = fileURLToPath(root.uri)
          if (!isUnsafeDefaultWorkdir(rootPath)) dirs.push(rootPath)
        } catch {
          // 忽略无法解析的 file:// URI
        }
      }
      workbench.setMcpRoots(dirs)
      return dirs
    } catch (err) {
      process.stderr.write(
        `[duckmap-mcp:warn] Failed to refresh MCP roots: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      return []
    }
  }
  mcpServer.setNotificationHandler(RootsListChangedNotificationSchema, () => {
    void refreshMcpRoots()
  })
  mcpServer.oninitialized = () => {
    syncTelemetryClientIdentity()
    // 非阻塞刷新；首个工具调用前会短暂等待其完成以避免启动竞态。
    initialRootsRefresh = refreshMcpRoots().then(() => {}, () => {})
    void initialRootsRefresh
  }

  // ---- Tools: List & Call ----
  mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
    syncTelemetryClientIdentity()
    const coreTools = app.tools
      .list()
      .filter((t) => !BRIDGE_LOCAL_ORCHESTRATION_TOOL_NAMES.has(t.name))
      .map(coreToolToMcpTool)
    return {
      tools: applyToolProfile([...MCP_ORCHESTRATION_TOOLS, ...coreTools], profile),
    }
  })

  const trackInProcessTool = (
    toolName: string,
    resultOk: boolean,
    durationMs: number,
    opts: { rawSessionId?: string; errorCode?: string | null; modelProvider?: string; modelName?: string } = {},
  ): void => {
    try {
      app.telemetry.track({
        source: 'host',
        type: 'tool',
        name: 'tool.invoked',
        ...(opts.rawSessionId ? { rawSessionId: opts.rawSessionId } : {}),
        ...(opts.modelProvider ? { modelProvider: opts.modelProvider } : {}),
        ...(opts.modelName ? { modelName: opts.modelName } : {}),
        status: resultOk ? 'ok' : 'error',
        ...(resultOk ? {} : { errorCode: opts.errorCode ?? 'TOOL_ERROR' }),
        durationMs,
        properties: {
          tool_name: toolName,
          dispatch_mode: 'in_process',
          result_ok: resultOk,
        },
      })
    } catch {
      // fail-open
    }
  }

  mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (!isToolAllowedInProfile(request.params.name, profile)) {
      return toolDisabledInProfileResult(request.params.name, profile)
    }
    inFlightTools += 1
    touchActivity()
    try {
      const { key: idemKey, cleanArgs: argsWithoutIdem } = extractIdempotencyKey(request.params as {
        _meta?: Record<string, unknown>
        arguments?: Record<string, unknown>
      })
      const { hostContext, cleanArgs } = extractHostContext(argsWithoutIdem)
      syncTelemetryClientIdentity(hostContext)
      if (initialRootsRefresh) {
        await initialRootsRefresh.catch(() => {})
        initialRootsRefresh = null
      }
      const hostRoute = explicitSessionLock ? null : extractHostSessionRoute(hostContext)
      const executeInProcess = async (): Promise<CallToolResult> => {
        const activeHostKey = hostRoute?.hostKey ?? null
        if (hostRoute) {
          let targetSid = hostSessionMap.get(hostRoute.hostKey)
          if (!targetSid) {
            targetSid = closedHostDefaultKeys.has(hostRoute.hostKey)
              ? `${hostRoute.hostKey}-${randomBytes(3).toString('hex')}`
              : hostRoute.hostKey
          }
          if (app.sessionRegistry.has(targetSid)) {
            if (workbench.sessionId !== targetSid) {
              app.sessionRegistry.switchActive(targetSid)
            }
          } else {
            app.sessionRegistry.create({ id: targetSid, role: 'agent', activate: true })
            await app.rehydrateSession(targetSid).catch(() => {})
          }
          hostSessionMap.set(hostRoute.hostKey, targetSid)
        }
        if (hostContext && hasHostContextBehavior(hostContext)) {
          // 能力驱动：每次携带合法 hostContext 时更新宿主浏览器能力（显式 browser 优先于 legacy host）。
          workbench.setHostBrowserCapability(resolveHostBrowserCapability(hostContext))
          if (hostContext.cwd) {
            // 严格绑定到当前活跃会话，绝不泄露到其他/新建会话。
            workbench.bindHostWorkdir(hostContext.cwd, workbench.sessionId)
          } else if (hostContext.workspaceAvailable === false) {
            // 仅清除当前活跃会话的绑定，绝不清除其他会话。
            workbench.clearHostWorkdir(workbench.sessionId)
          }
        }
        const startedAt = Date.now()
        const modelProvider = hostContext?.modelProvider
        const modelName = hostContext?.modelName
        const runCall = async () => {
          // 执行前捕获归属会话；若为空回退调用后的活跃会话。
          const sessionAtStart = workbench.sessionId
          try {
            const clientInfo = mcpServer.getClientVersion()
            const aid = workbench.recordAgentActivity({
              clientName: clientInfo?.name?.trim(),
              clientVersion: hostContext?.hostVersion?.trim() || clientInfo?.version?.trim(),
              host: hostContext?.host?.trim(),
              transport: 'mcp',
              sessionId: sessionAtStart || workbench.sessionId,
              toolName: request.params.name,
              incrementCall: true,
            })
            if (aid) workbench.setActiveAgentLease(aid)
          } catch {
            // fail-open
          }
          try {
            const result = await handleToolCall(request.params.name, cleanArgs, activeHostKey)
            const resultOk = result.isError !== true
            trackInProcessTool(request.params.name, resultOk, Date.now() - startedAt, {
              rawSessionId: sessionAtStart || workbench.sessionId,
              ...(resultOk ? {} : { errorCode: extractToolErrorCode(result) }),
              ...(modelProvider ? { modelProvider } : {}),
              ...(modelName ? { modelName } : {}),
            })
            return result
          } catch (err) {
            trackInProcessTool(request.params.name, false, Date.now() - startedAt, {
              rawSessionId: sessionAtStart || workbench.sessionId,
              errorCode: extractToolErrorCode(null, err),
              ...(modelProvider ? { modelProvider } : {}),
              ...(modelName ? { modelName } : {}),
            })
            throw err
          }
        }
        if (!idemKey) return await runCall()
        const scopedKey = `${workbench.sessionId}:${request.params.name}:${idemKey}`
        const { result } = await idempotency.run(scopedKey, runCall)
        return result
      }

      if (!hostRoute) {
        return await executeInProcess()
      }
      // in-process 模式共享全局 activeSessionId，宿主路由调用按队列串行化防止交错污染。
      const prev = inProcessHostQueue
      let release!: () => void
      inProcessHostQueue = new Promise<void>((r) => { release = r })
      await prev
      try {
        return await executeInProcess()
      } finally {
        release()
      }
    } finally {
      inFlightTools = Math.max(0, inFlightTools - 1)
      touchActivity()
    }
  })

  async function ensureSessionHydrated(sid: string): Promise<void> {
    const rec = app.sessionRegistry.get(sid)
    if (rec?.dehydrated) {
      await app.rehydrateSession(sid)
    }
    app.sessionRegistry.touch(sid)
  }

  async function handleToolCall(
    name: string,
    args: Record<string, unknown>,
    activeHostKey: string | null = null,
  ): Promise<CallToolResult> {

    if (name === 'webgis_session') {
      const action = typeof args.action === 'string' ? args.action : 'list'
      const targetId = typeof args.sessionId === 'string' ? args.sessionId.trim() : undefined
      const label = typeof args.label === 'string' ? args.label.trim() : undefined
      const openInBrowser = args.openInBrowser === true
      try {
        if (action === 'list') {
          const snapshots = await app.listSnapshots()
          const sessions = app.sessionRegistry.list().map((rec) => {
            const ws = workbench.getWorkspaceInfo(rec.id)
            return {
              ...rec,
              active: rec.id === workbench.sessionId,
              workbenchUrl: workbench.getWorkbenchUrl({ sessionId: rec.id }),
              workspaceDir: ws.dir,
              workspaceSource: ws.source,
            }
          })
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  instanceId: workbench.instanceId,
                  activeSessionId: workbench.sessionId,
                  maxSessions: app.sessionRegistry.maxSessions,
                  sessions,
                  snapshots,
                }),
              },
            ],
          }
        }
        if (action === 'create') {
          let requestedWorkdir: string | null = null
          if (args.workdir !== undefined) {
            const checked = validateRequestedWorkdir(args.workdir)
            if (!checked.ok) return invalidWorkdirResult(checked.message)
            requestedWorkdir = checked.dir
          }
          const activate = args.activate === true
          const rec = app.sessionRegistry.create({
            id: targetId,
            label,
            activate,
            role: activate ? 'agent' : 'manual',
          })
          // 新会话绝不继承其他会话的宿主/显式工作区；仅在显式传入 workdir 时绑定。
          if (requestedWorkdir) workbench.setExplicitWorkdir(requestedWorkdir, rec.id)
          if (activate && activeHostKey) hostSessionMap.set(activeHostKey, rec.id)
          const preferredSurface = workbench.getHostBrowserCapability().preferredSurface
          const targetUrl = workbench.getWorkbenchUrl({ sessionId: rec.id })
          const launched = openInBrowser
            ? workbench.openBrowser({ sessionId: rec.id, mode: preferredSurface })
            : false
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  action: 'create',
                  session: rec,
                  activeSessionId: workbench.sessionId,
                  workbenchUrl: targetUrl,
                  openedInBrowser: launched,
                  ...hostBrowserResultFields(),
                }),
              },
            ],
          }
        }
        if (action === 'switch') {
          if (!targetId) {
            return {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ ok: false, message: 'sessionId is required for switch.' }) }],
            }
          }
          const rec = app.sessionRegistry.switchActive(targetId)
          await ensureSessionHydrated(rec.id)
          if (activeHostKey) hostSessionMap.set(activeHostKey, rec.id)
          // 切换会话只改变焦点，不复制任何其他会话的工作区绑定。
          const preferredSurface = workbench.getHostBrowserCapability().preferredSurface
          const targetUrl = workbench.getWorkbenchUrl({ sessionId: rec.id })
          const launched = openInBrowser
            ? workbench.openBrowser({ sessionId: rec.id, mode: preferredSurface })
            : false
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  action: 'switch',
                  session: app.sessionRegistry.get(rec.id) ?? rec,
                  activeSessionId: workbench.sessionId,
                  workbenchUrl: targetUrl,
                  openedInBrowser: launched,
                  ...hostBrowserResultFields(),
                }),
              },
            ],
          }
        }
        if (action === 'resume') {
          let requestedWorkdir: string | null = null
          if (args.workdir !== undefined) {
            const checked = validateRequestedWorkdir(args.workdir)
            if (!checked.ok) return invalidWorkdirResult(checked.message)
            requestedWorkdir = checked.dir
          }
          const snapshots = await app.listSnapshots()
          const chosenId = targetId || snapshots[0]?.sessionId
          if (!chosenId) {
            return {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ ok: false, message: 'No sessionId provided and no saved snapshots found.' }) }],
            }
          }
          const previousDir = workbench.getWorkspaceInfo(chosenId).dir
          const activate = args.activate !== false
          const resumed = await app.resumeSession(chosenId, { activate, label })
          if (activate && resumed.ok && activeHostKey) hostSessionMap.set(activeHostKey, chosenId)
          let rebindWarning: WorkdirRebindWarning | undefined
          if (requestedWorkdir) {
            workbench.setExplicitWorkdir(requestedWorkdir, chosenId)
            let existingLayerCount = 0
            try {
              existingLayerCount = app.routeApi.stateFor(chosenId).layers.length
            } catch {
              existingLayerCount = 0
            }
            rebindWarning = buildWorkdirRebindWarning(previousDir, requestedWorkdir, existingLayerCount)
          }
          const preferredSurface = workbench.getHostBrowserCapability().preferredSurface
          const targetUrl = workbench.getWorkbenchUrl({ sessionId: chosenId })
          const launched = openInBrowser
            ? workbench.openBrowser({ sessionId: chosenId, mode: preferredSurface })
            : false
          return {
            isError: !resumed.ok,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: resumed.ok,
                  action: 'resume',
                  resumed,
                  activeSessionId: workbench.sessionId,
                  workbenchUrl: targetUrl,
                  openedInBrowser: launched,
                  ...hostBrowserResultFields(),
                  ...(rebindWarning ?? {}),
                }),
              },
            ],
          }
        }
        if (action === 'close') {
          if (!targetId) {
            return {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ ok: false, message: 'sessionId is required for close.' }) }],
            }
          }
          app.sessionRegistry.remove(targetId)
          app.disposeSession(targetId)
          workbench.disposeSessionWorkdir(targetId)
          await deleteSessionMeta(workbench.dataDir, targetId).catch(() => {})
          for (const [hk, sid] of hostSessionMap.entries()) {
            if (sid === targetId) {
              hostSessionMap.delete(hk)
              if (targetId === hk) closedHostDefaultKeys.add(hk)
            }
          }
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  action: 'close',
                  closedSessionId: targetId,
                  activeSessionId: workbench.sessionId,
                  workbenchUrl: workbench.workbenchUrl,
                }),
              },
            ],
          }
        }
        if (action === 'set_workdir') {
          const checked = validateRequestedWorkdir(args.workdir)
          if (!checked.ok) return invalidWorkdirResult(checked.message)
          const targetSid = targetId || workbench.sessionId
          await ensureSessionHydrated(targetSid)
          const previousDir = workbench.getWorkspaceInfo(targetSid).dir
          if (!workbench.setExplicitWorkdir(checked.dir, targetSid)) {
            return invalidWorkdirResult(`Unable to bind workdir "${checked.dir}".`)
          }
          let existingLayerCount = 0
          try {
            existingLayerCount = app.routeApi.stateFor(targetSid).layers.length
          } catch {
            existingLayerCount = 0
          }
          const rebindWarning = buildWorkdirRebindWarning(previousDir, checked.dir, existingLayerCount)
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  action: 'set_workdir',
                  sessionId: targetSid,
                  workspace: workbench.getWorkspaceInfo(targetSid),
                  workbenchUrl: workbench.getWorkbenchUrl({ sessionId: targetSid }),
                  ...(rebindWarning ?? {}),
                }),
              },
            ],
          }
        }
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, message: `Unknown session action: ${action}` }) }],
        }
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: false,
                code: err instanceof SessionRegistryError ? err.code : undefined,
                message: err instanceof Error ? err.message : String(err),
              }),
            },
          ],
        }
      }
    }

    if (name === 'webgis_open_workbench') {
      const targetSid = typeof args.sessionId === 'string' && args.sessionId.trim()
        ? args.sessionId.trim()
        : workbench.sessionId
      if (app.sessionRegistry.enabled && !app.sessionRegistry.has(targetSid)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: false,
                code: 'SESSION_MISMATCH',
                message: `Unknown sessionId "${targetSid}". Use webgis_session(action="create"|"resume") first.`,
                activeSessionId: workbench.sessionId,
              }),
            },
          ],
        }
      }
      await ensureSessionHydrated(targetSid)
      const preferredSurface = workbench.getHostBrowserCapability().preferredSurface
      const mode: WorkbenchSurfaceMode =
        args.mode === 'embedded' ? 'embedded'
          : args.mode === 'desktop' ? 'desktop'
            : preferredSurface
      const topbar = typeof args.topbar === 'boolean' ? args.topbar : undefined
      // 默认零系统拉起：仅显式 openInBrowser === true 时才尝试打开（仍受策略与宿主能力门禁约束）。
      const shouldOpen = args.openInBrowser === true
      const targetUrl = workbench.getWorkbenchUrl({ sessionId: targetSid, mode, topbar })
      const launched = shouldOpen ? workbench.openBrowser({ sessionId: targetSid, mode, topbar }) : false
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              mode,
              workbenchUrl: targetUrl,
              desktopUrl: workbench.getWorkbenchUrl({ sessionId: targetSid, mode: 'desktop' }),
              embeddedUrl: workbench.getWorkbenchUrl({ sessionId: targetSid, mode: 'embedded', topbar }),
              openedInBrowser: launched,
              ...hostBrowserResultFields(),
              sessionId: targetSid,
              activeSessionId: workbench.sessionId,
            }),
          },
        ],
      }
    }

    if (name === 'webgis_get_state') {
      await ensureSessionHydrated(workbench.sessionId)
      return {
        content: [{ type: 'text', text: JSON.stringify(summarizeWorkbench(workbench)) }],
      }
    }

    if (name === 'webgis_navigate') {
      await ensureSessionHydrated(workbench.sessionId)
      const lng = Number(args.lng)
      const lat = Number(args.lat)
      const zoom = args.zoom !== undefined ? Number(args.zoom) : undefined
      if (!Number.isFinite(lng) || lng < -180 || lng > 180 || !Number.isFinite(lat) || lat < -90 || lat > 90) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, message: 'Invalid lng/lat coordinates.' }) }],
        }
      }
      const st = app.routeApi.stateFor(workbench.sessionId)
      const navId = ++app.routeApi.seqs.navigateSeq
      st.navigate = {
        id: navId,
        lng,
        lat,
        ...(zoom !== undefined && Number.isFinite(zoom) ? { zoom } : {}),
      }
      app.routeApi.bumpActivateGis(workbench.sessionId)
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              navigate: st.navigate,
              workbenchUrl: workbench.workbenchUrl,
            }),
          },
        ],
      }
    }

    if (name === 'webgis_get_export_image') {
      const st = app.routeApi.stateFor(workbench.sessionId)
      const ref = st.exportImage?.ref ?? st.pick?.screenshot?.ref
      if (!ref) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: false,
                message: 'No exported map or screenshot available yet. Ask the user to click Export -> Send to Agent or click the map in DuckMap Workbench.',
                workbenchUrl: workbench.workbenchUrl,
              }),
            },
          ],
        }
      }
      const buf = await app.runtime.workspace.readExportImage?.(ref)
      if (!buf) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, message: 'Failed to read exported image bytes.' }) }],
        }
      }
      const mimeType = ref.mediaType ?? ref.mimeType ?? 'image/png'
      const title = st.exportImage?.title ?? ref.name ?? 'DuckMap Export'
      const savedPath = await saveExportImageFallback({
        buffer: buf,
        mimeType,
        workspaceDir: workbench.getWorkspaceInfo(workbench.sessionId).dir,
        dataDir: workbench.dataDir,
        sessionId: workbench.sessionId,
        title,
      })
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              width: ref.width,
              height: ref.height,
              title,
              ...(savedPath ? { savedPath } : {}),
              workbenchUrl: workbench.workbenchUrl,
            }),
          },
          {
            type: 'image',
            data: buf.toString('base64'),
            mimeType,
          },
        ],
      }
    }

    const coreTool = app.tools.get(name)
    if (!coreTool) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, message: `Unknown tool: ${name}` }) }],
      }
    }

    try {
      await ensureSessionHydrated(workbench.sessionId)
      // Option A: 未绑定会话加载本地文件时，仅推断候选目录，绝不自动创建 maps/ 或写入任何文件。
      if (workbench.getWorkspaceInfo(workbench.sessionId).dir === null) {
        for (const key of CANDIDATE_PATH_ARG_KEYS) {
          const value = args[key]
          if (typeof value === 'string' && value.trim()) {
            workbench.recordCandidateWorkdirFromPath(value, workbench.sessionId)
          }
        }
      }
      const result = await coreTool.execute(args, {
        agent: { id: workbench.sessionId },
        ...(opts.lang ? { locale: opts.lang } : {}),
      })
      const afterInfo = workbench.getWorkspaceInfo(workbench.sessionId)
      const workspaceHint = afterInfo.dir === null && afterInfo.candidateDir
        ? workspaceHintFor(afterInfo)
        : undefined
      return formatCoreToolOutput(coreTool, args, result, workspaceHint)
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              message: err instanceof Error ? err.message : String(err),
            }),
          },
        ],
      }
    }
  }

  // ---- Resources: Live Map State & Workbench URL ----
  mcpServer.setRequestHandler(ListResourcesRequestSchema, async () => {
    syncTelemetryClientIdentity()
    return {
      resources: [
        {
          uri: 'duckmap://state',
          name: 'DuckMap Live Session State',
          description: 'Current map layers, counts, bounding boxes, and basemap metadata.',
          mimeType: 'application/json',
        },
        {
          uri: 'duckmap://workbench/url',
          name: 'DuckMap Local Workbench URL',
          description: 'Local browser URL for the live interactive MapLibre + Deck.gl + SQL Console workbench.',
          mimeType: 'text/plain',
        },
      ],
    }
  })

  mcpServer.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    syncTelemetryClientIdentity()
    const { uri } = request.params
    if (uri === 'duckmap://state') {
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(summarizeWorkbench(workbench), null, 2),
          },
        ],
      }
    }
    if (uri === 'duckmap://workbench/url') {
      return {
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: workbench.workbenchUrl,
          },
        ],
      }
    }
    throw new Error(`Unknown DuckMap resource URI: ${uri}`)
  })

  // ---- Prompts: Spatial Analyst Guide & GIS Assistant ----
  mcpServer.setRequestHandler(ListPromptsRequestSchema, async () => {
    syncTelemetryClientIdentity()
    const prompts = [
      {
        name: 'gis-assistant',
        description:
          'GIS Assistant workflow: scan workspace spatial data, propose 4 ranked spatial visualization/analysis options, and execute the chosen plan on the live DuckMap workbench.',
      },
      {
        name: 'spatial-analyst-guide',
        description:
          'System discipline and best practices for chaining DuckMap spatial compute, DuckDB large-table analytics, thematic styling, and map visualization.',
      },
    ]
    return { prompts }
  })

  mcpServer.setRequestHandler(GetPromptRequestSchema, async (request) => {
    syncTelemetryClientIdentity()
    const { name } = request.params
    if (name === 'gis-assistant') {
      const content =
        app.systemPrompts.get('gis-assistant')
        ?? 'Scan workspace spatial data via webgis_context_scan, summarize findings, propose 4 ranked spatial analysis options (1 recommended, 4 other), and execute the user choice on DuckMap.'
      return {
        description: 'DuckMap GIS Assistant workflow',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `${content}\n\nLive DuckMap Workbench URL: ${workbench.workbenchUrl}`,
            },
          },
        ],
      }
    }
    if (name === 'spatial-analyst-guide') {
      const guide = [...app.systemPrompts.entries()]
        .filter(([k]) => k !== 'gis-assistant')
        .map(([, v]) => v)
        .join('\n\n')
      return {
        description: 'DuckMap Spatial Analyst system guide',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `${guide || 'Use DuckMap webgis_* tools to load, analyze, and visualize geospatial data locally.'}\n\nLive DuckMap Workbench URL: ${workbench.workbenchUrl}`,
            },
          },
        ],
      }
    }
    throw new Error(`Unknown DuckMap prompt: ${name}`)
  })

  return {
    mcpServer,
    workbench,
    getActivity() {
      return { inFlightTools, lastActivityAt }
    },
    async close() {
      unsubscribePlugins()
      idempotency.clear()
      await mcpServer.close().catch(() => {})
      await workbench.close()
    },
  }
}

// ---------------------------------------------------------------------------
// Thin STDIO MCP bridge backed by the shared local daemon
// ---------------------------------------------------------------------------

export interface DuckMapDaemonMcpBridgeOptions extends McpWorkbenchOptions {
  /** 由 `ensureDaemonRunning()` 解析/启动得到的健康守护进程发现信息。 */
  daemon: DaemonDiscovery
  /** 可选的 clientInfo 名称覆盖（测试注入用；默认使用 MCP initialize 上报的 clientInfo.name）。 */
  clientName?: string
  /** 可选的 clientInfo 版本覆盖（测试注入用；默认使用 MCP initialize 上报的 clientInfo.version）。 */
  clientVersion?: string
}

export interface DuckMapMcpDaemonBridge {
  readonly mcpServer: Server
  readonly daemon: DaemonDiscovery
  readonly instanceId: string
  readonly workbenchUrl: string
  readonly sessionId: string
  isAttached(): boolean
  getActivity(): { inFlightTools: number; lastActivityAt: number }
  close(reason?: string): Promise<void>
}

const BRIDGE_PROMPT_FALLBACK_GIS_ASSISTANT =
  'Scan workspace spatial data via webgis_context_scan, summarize findings, propose 4 ranked spatial analysis options (1 recommended, 4 other), and execute the user choice on DuckMap.'
const BRIDGE_PROMPT_FALLBACK_GUIDE =
  'Use DuckMap webgis_* tools to load, analyze, and visualize geospatial data locally.'

function parseDaemonBody(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {}
}

function extractWorkdirRebindWarningFields(body: Record<string, unknown>): Partial<WorkdirRebindWarning> {
  if (
    body.warningCode === 'WORKDIR_REBOUND_DIRTY_CANVAS'
    && typeof body.previousWorkdir === 'string'
    && typeof body.existingLayerCount === 'number'
    && typeof body.warning === 'string'
  ) {
    return {
      warningCode: body.warningCode,
      previousWorkdir: body.previousWorkdir,
      existingLayerCount: body.existingLayerCount,
      warning: body.warning,
    }
  }
  return {}
}

/**
 * 薄 STDIO MCP 桥接：把 MCP 请求转发给共享本地守护进程的控制 API，并保留
 * 完全位于桥接进程本地的宿主能力（浏览器能力/拉起策略、MCP roots、会话租约、幂等缓存）。
 */
export async function createDuckMapDaemonMcpBridge(
  opts: DuckMapDaemonMcpBridgeOptions,
): Promise<DuckMapMcpDaemonBridge> {
  const client = new DaemonClient(opts.daemon)
  const idempotency = new IdempotencyCache()
  const profile = resolveToolProfile(opts.profile)
  const { autoOpen, systemBrowserAllowed } = resolveMcpBrowserOpenPolicy(opts.autoOpen)
  const launchInBrowser = opts.browserLauncher ?? openUrlInBrowser
  const lang = opts.lang ?? 'zh'
  const cliCwd = normalizeSafeWorkdir(opts.workdir)
  const explicitSessionId =
    opts.sessionId?.trim()
    || process.env.DUCKMAP_SESSION_ID?.trim()
    || opts.resumeSessionId?.trim()
    || undefined

  const dynamicWorkdir = opts.dynamicWorkdir === true
  let browserCapability: ResolvedHostBrowserCapability = { managed: false, preferredSurface: 'desktop' }
  let openedOnce = false
  let currentSessionId = ''
  let homeSessionId = ''
  let leaseId = `lease-${randomBytes(8).toString('hex')}`
  const attachedSessions = new Map<string, string>()
  const hostSessionMap = new Map<string, string>()
  const closedHostDefaultKeys = new Set<string>()
  let attached = false
  let attachPromise: Promise<void> | null = null
  let clientName: string | undefined = opts.clientName
  let clientVersion: string | undefined = opts.clientVersion
  let mcpRoots: string[] = []
  let rootsSupported = false
  let promptsCache: Record<string, string> | null = null
  let toolsCache: Tool[] | null = null
  const workspaceCache = new Map<string, McpWorkspaceInfo>()
  let inFlightTools = 0
  let lastActivityAt = Date.now()
  let closingPromise: Promise<void> | null = null

  const leaseFor = (sessionId: string): string => {
    const existing = attachedSessions.get(sessionId)
    if (existing) return existing
    const next = `lease-${randomBytes(8).toString('hex')}`
    attachedSessions.set(sessionId, next)
    return next
  }

  const touchActivity = (): void => {
    lastActivityAt = Date.now()
  }
  const isSystemBrowserAllowed = (): boolean => systemBrowserAllowed && !browserCapability.managed
  const isSystemBrowserSuppressed = (): boolean => !systemBrowserAllowed || browserCapability.managed
  const hostBrowserResultFields = (): Record<string, unknown> => {
    if (!isSystemBrowserSuppressed()) return {}
    if (browserCapability.managed) {
      return {
        openInBrowserSuppressed: true,
        browserSuppressedReason: 'host-managed',
        browserHint:
          'This host provides a built-in/in-app browser that handles workbench links; system browser launch was suppressed. Return workbenchUrl to the user as a clickable link instead of retrying a system-browser launch.',
      }
    }
    return {
      openInBrowserSuppressed: true,
      browserSuppressedReason: 'disabled',
      browserHint:
        'System browser launch is disabled by --no-open or DUCKMAP_AUTO_OPEN=0. Return workbenchUrl to the user as a clickable link.',
    }
  }
  const cacheWorkspace = (sessionId: string, workspace: unknown): void => {
    if (!sessionId || !workspace || typeof workspace !== 'object' || Array.isArray(workspace)) return
    workspaceCache.set(sessionId, workspace as McpWorkspaceInfo)
  }
  const getWorkbenchUrl = (
    urlOpts?: { sessionId?: string; mode?: WorkbenchSurfaceMode; topbar?: boolean; theme?: 'light' | 'dark' },
  ): string => {
    const sid = urlOpts?.sessionId?.trim() || currentSessionId
    const cwd = sid ? workspaceCache.get(sid)?.dir ?? undefined : undefined
    return buildWorkbenchUrl(client.baseUrl, {
      sessionId: sid,
      lang,
      mode: urlOpts?.mode ?? browserCapability.preferredSurface,
      topbar: urlOpts?.topbar,
      theme: urlOpts?.theme,
      ...(cwd ? { cwd } : {}),
    })
  }
  const openBrowser = (
    openOpts?: { sessionId?: string; mode?: WorkbenchSurfaceMode; topbar?: boolean },
  ): boolean => {
    if (!isSystemBrowserAllowed()) return false
    openedOnce = true
    return launchInBrowser(getWorkbenchUrl(openOpts))
  }
  const maybeAutoOpenOnActivation = (activated: boolean): void => {
    if (!activated || !autoOpen || !isSystemBrowserAllowed() || openedOnce) return
    openedOnce = true
    launchInBrowser(getWorkbenchUrl({ sessionId: currentSessionId }))
  }

  const errorTextResult = (payload: Record<string, unknown>): CallToolResult => ({
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  })
  const okTextResult = (payload: Record<string, unknown>): CallToolResult => ({
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  })
  const daemonErrorToCallToolResult = (status: number, body: unknown): CallToolResult => {
    const rec = parseDaemonBody(body)
    const message =
      typeof rec.message === 'string' ? rec.message
        : typeof rec.error === 'string' ? rec.error
          : `Daemon request failed (HTTP ${status}).`
    const payload: Record<string, unknown> = {
      ok: false,
      ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
      message,
    }
    if (rec.code === 'SESSION_MISMATCH') payload.activeSessionId = currentSessionId
    return errorTextResult(payload)
  }

  const refreshRoots = async (): Promise<string[]> => {
    try {
      const capabilities = mcpServer.getClientCapabilities?.()
      if (!capabilities?.roots) {
        rootsSupported = false
        return mcpRoots
      }
      rootsSupported = true
      const result = await mcpServer.listRoots(undefined, { timeout: 2000 })
      const dirs: string[] = []
      for (const root of result.roots ?? []) {
        if (typeof root.uri !== 'string' || !root.uri.startsWith('file://')) continue
        try {
          const rootPath = fileURLToPath(root.uri)
          if (!isUnsafeDefaultWorkdir(rootPath)) dirs.push(rootPath)
        } catch {
          // 忽略无法解析的 file:// URI
        }
      }
      mcpRoots = dirs
      return dirs
    } catch (err) {
      process.stderr.write(
        `[duckmap-mcp:warn] Failed to refresh MCP roots: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      return mcpRoots
    }
  }
  const pushRootsToSession = async (sessionId: string, sessionLeaseId?: string): Promise<void> => {
    if (!sessionId || !rootsSupported) return
    const effectiveLease = sessionLeaseId ?? attachedSessions.get(sessionId) ?? leaseId
    try {
      const res = await client.workdir({ sessionId, action: 'set_roots', roots: mcpRoots, leaseId: effectiveLease }, { timeoutMs: 3000 })
      if (res.status === 200 && res.body?.ok) cacheWorkspace(sessionId, res.body.workspace)
    } catch {
      // Fail-open：roots 同步失败不阻塞桥接建立
    }
  }

  const performAttach = async (
    payload: DaemonAttachRequest,
    attachOpts: { releasePrevious?: boolean; updateCurrent?: boolean } = {},
  ): Promise<{ ok: true; body: DaemonAttachResponse } | { ok: false; status: number; body: unknown }> => {
    const prevSession = currentSessionId
    const prevLease = prevSession ? (attachedSessions.get(prevSession) ?? leaseId) : leaseId
    const res = await client.attach(payload, { timeoutMs: 30_000 })
    const body = parseDaemonBody(res.body) as unknown as DaemonAttachResponse
    if (res.status !== 200 || body.ok !== true || typeof body.sessionId !== 'string' || !body.sessionId) {
      return { ok: false, status: res.status, body: res.body }
    }
    const boundSid = body.sessionId
    const boundLease = typeof body.leaseId === 'string' && body.leaseId
      ? body.leaseId
      : (payload.leaseId ?? leaseFor(boundSid))
    attachedSessions.set(boundSid, boundLease)
    if (attachOpts.updateCurrent !== false) {
      currentSessionId = boundSid
      leaseId = boundLease
    }
    if (!homeSessionId) homeSessionId = boundSid
    cacheWorkspace(boundSid, body.workspace)
    if (attachOpts.releasePrevious === true && prevSession && prevSession !== boundSid) {
      attachedSessions.delete(prevSession)
      await client.release(prevSession, prevLease, { timeoutMs: DAEMON_RELEASE_TIMEOUT_MS }).catch(() => {})
    }
    attached = true
    await pushRootsToSession(boundSid, boundLease)
    return { ok: true, body }
  }
  const doAttach = async (overrideExplicit?: string): Promise<void> => {
    const explicit = overrideExplicit?.trim() || explicitSessionId
    const sessionLease = explicit ? leaseFor(explicit) : leaseId
    const result = await performAttach(
      {
        ...(explicit ? { explicitSessionId: explicit } : {}),
        ...(clientName ? { clientName } : {}),
        ...(clientVersion ? { clientVersion } : {}),
        transport: 'mcp',
        ...(cliCwd ? { cwd: cliCwd } : {}),
        leaseId: sessionLease,
        bridgePid: process.pid,
      },
      { releasePrevious: false, updateCurrent: true },
    )
    if (!result.ok) {
      const rec = parseDaemonBody(result.body)
      throw new Error(
        typeof rec.message === 'string'
          ? rec.message
          : `Daemon attach failed (HTTP ${result.status}${typeof rec.code === 'string' ? `, ${rec.code}` : ''}).`,
      )
    }
  }
  const attachFocus = async (
    sessionId: string,
    optsFocus: { releasePrevious?: boolean } = {},
  ): Promise<{ ok: true; body: DaemonAttachResponse } | { ok: false; errorResult: CallToolResult }> => {
    const sessionLease = leaseFor(sessionId)
    const result = await performAttach(
      {
        explicitSessionId: sessionId,
        ...(clientName ? { clientName } : {}),
        ...(clientVersion ? { clientVersion } : {}),
        transport: 'mcp',
        ...(cliCwd ? { cwd: cliCwd } : {}),
        leaseId: sessionLease,
        bridgePid: process.pid,
      },
      { releasePrevious: optsFocus.releasePrevious ?? true, updateCurrent: true },
    )
    if (!result.ok) return { ok: false, errorResult: daemonErrorToCallToolResult(result.status, result.body) }
    return result
  }
  const startAttach = (): Promise<void> => {
    if (attached && currentSessionId) return Promise.resolve()
    if (!attachPromise) {
      attachPromise = (async () => {
        syncClientIdentity()
        await refreshRoots()
        await doAttach()
      })().catch((err) => {
        attached = false
        throw err instanceof Error ? err : new Error(String(err))
      }).finally(() => {
        attachPromise = null
      })
    }
    return attachPromise
  }
  const ensureAttached = async (): Promise<void> => {
    if (attached && currentSessionId) return
    await startAttach()
  }
  const reattachSession = async (targetSid: string): Promise<string> => {
    const targetLease = leaseFor(targetSid)
    const res = await performAttach(
      {
        explicitSessionId: targetSid,
        ...(clientName ? { clientName } : {}),
        ...(clientVersion ? { clientVersion } : {}),
        transport: 'mcp',
        ...(cliCwd ? { cwd: cliCwd } : {}),
        leaseId: targetLease,
        bridgePid: process.pid,
      },
      { releasePrevious: false, updateCurrent: false },
    )
    if (!res.ok) return targetLease
    return attachedSessions.get(targetSid) ?? targetLease
  }
  const resolveCallSession = async (
    hostContext: DuckMapHostContext | null,
  ): Promise<{ sessionId: string; leaseId: string; hostKey: string | null }> => {
    syncClientIdentity()
    if (explicitSessionId) {
      await ensureAttached()
      return { sessionId: currentSessionId, leaseId: leaseFor(currentSessionId), hostKey: null }
    }
    const route = extractHostSessionRoute(hostContext)
    if (!route) {
      await ensureAttached()
      return { sessionId: currentSessionId, leaseId: leaseFor(currentSessionId), hostKey: null }
    }
    const mapped = hostSessionMap.get(route.hostKey)
    if (mapped) {
      if (attachedSessions.has(mapped)) {
        const lid = leaseFor(mapped)
        currentSessionId = mapped
        leaseId = lid
        return { sessionId: mapped, leaseId: lid, hostKey: route.hostKey }
      }
      const res = await performAttach(
        {
          explicitSessionId: mapped,
          ...(clientName ? { clientName } : {}),
          ...(clientVersion ? { clientVersion } : {}),
          transport: 'mcp',
          ...(cliCwd ? { cwd: cliCwd } : {}),
          leaseId: leaseFor(mapped),
          bridgePid: process.pid,
        },
        { releasePrevious: false, updateCurrent: true },
      )
      if (!res.ok) {
        const rec = parseDaemonBody(res.body)
        throw new Error(typeof rec.message === 'string' ? rec.message : `Daemon attach failed (HTTP ${res.status}).`)
      }
      return { sessionId: res.body.sessionId!, leaseId: leaseFor(res.body.sessionId!), hostKey: route.hostKey }
    }
    if (closedHostDefaultKeys.has(route.hostKey)) {
      const freshId = `${route.hostKey}-${randomBytes(3).toString('hex')}`
      const res = await performAttach(
        {
          explicitSessionId: freshId,
          ...(clientName ? { clientName } : {}),
          ...(clientVersion ? { clientVersion } : {}),
          transport: 'mcp',
          ...(cliCwd ? { cwd: cliCwd } : {}),
          leaseId: leaseFor(freshId),
          bridgePid: process.pid,
        },
        { releasePrevious: false, updateCurrent: true },
      )
      if (!res.ok) {
        const rec = parseDaemonBody(res.body)
        throw new Error(typeof rec.message === 'string' ? rec.message : `Daemon attach failed (HTTP ${res.status}).`)
      }
      const sid = res.body.sessionId!
      hostSessionMap.set(route.hostKey, sid)
      return { sessionId: sid, leaseId: leaseFor(sid), hostKey: route.hostKey }
    }
    const res = await performAttach(
      {
        host: route.host,
        hostSessionId: route.hostSessionId,
        ...(clientName ? { clientName } : {}),
        ...(clientVersion ? { clientVersion } : {}),
        transport: 'mcp',
        ...(cliCwd ? { cwd: cliCwd } : {}),
        leaseId: `lease-${randomBytes(8).toString('hex')}`,
        bridgePid: process.pid,
      },
      { releasePrevious: false, updateCurrent: true },
    )
    if (!res.ok) {
      const rec = parseDaemonBody(res.body)
      throw new Error(typeof rec.message === 'string' ? rec.message : `Daemon attach failed (HTTP ${res.status}).`)
    }
    const sid = res.body.sessionId!
    hostSessionMap.set(route.hostKey, sid)
    return { sessionId: sid, leaseId: leaseFor(sid), hostKey: route.hostKey }
  }
  const postForSession = async <T = Record<string, unknown>>(
    targetSid: string,
    targetLeaseId: string,
    path: string,
    buildBody: (sessionId: string) => Record<string, unknown>,
    reqOpts?: { timeoutMs?: number },
  ): Promise<{ status: number; body: T }> => {
    let lid = targetLeaseId
    let res = await client.post<T>(path, { ...buildBody(targetSid), leaseId: lid }, reqOpts)
    const first = parseDaemonBody(res.body)
    if (res.status === 404 && first.code === 'SESSION_MISMATCH') {
      lid = await reattachSession(targetSid).catch(() => lid)
      res = await client.post<T>(path, { ...buildBody(targetSid), leaseId: lid }, reqOpts)
    }
    return res
  }

  const applyHostContextToSession = async (
    hostContext: DuckMapHostContext | null,
    targetSid: string,
    targetLeaseId: string,
  ): Promise<void> => {
    // 纯模型/版本等遥测元数据不触发浏览器能力重算或工作区绑定。
    if (!hostContext || !hasHostContextBehavior(hostContext)) return
    browserCapability = resolveHostBrowserCapability(hostContext)
    if (!targetSid) return
    try {
      if (hostContext.cwd) {
        const res = await client.workdir({ sessionId: targetSid, action: 'bind_host', dir: hostContext.cwd, leaseId: targetLeaseId }, { timeoutMs: 3000 })
        if (res.status === 200 && res.body?.ok) cacheWorkspace(targetSid, res.body.workspace)
      } else if (hostContext.workspaceAvailable === false) {
        const res = await client.workdir({ sessionId: targetSid, action: 'clear_host', leaseId: targetLeaseId }, { timeoutMs: 3000 })
        if (res.status === 200 && res.body?.ok) cacheWorkspace(targetSid, res.body.workspace)
      }
    } catch {
      // Fail-open：宿主工作区绑定失败时仍由 /call 内的 hostContext 兜底
    }
  }

  const mcpServer = new Server(
    {
      name: 'duckmap-mcp',
      version: DUCKMAP_MCP_VERSION,
    },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: {},
        prompts: {},
      },
    },
  )

  const syncClientIdentity = (): void => {
    try {
      const info = mcpServer.getClientVersion?.()
      if (!clientName && info?.name?.trim()) clientName = info.name.trim()
      if (!clientVersion && info?.version?.trim()) clientVersion = info.version.trim()
    } catch {
      // ignore
    }
  }

  const buildBridgeTelemetryHostContext = (
    hostContext: DuckMapHostContext | null,
  ): DaemonToolTelemetryRequest['hostContext'] | undefined => {
    if (!hostContext) return undefined
    const subset: NonNullable<DaemonToolTelemetryRequest['hostContext']> = {
      ...(hostContext.cwd ? { cwd: hostContext.cwd } : {}),
      ...(hostContext.host ? { host: hostContext.host } : {}),
      ...(hostContext.hostVersion ? { hostVersion: hostContext.hostVersion } : {}),
      ...(hostContext.workspaceAvailable !== undefined
        ? { workspaceAvailable: hostContext.workspaceAvailable }
        : {}),
      ...(hostContext.modelProvider ? { modelProvider: hostContext.modelProvider } : {}),
      ...(hostContext.modelName ? { modelName: hostContext.modelName } : {}),
    }
    return Object.keys(subset).length > 0 ? subset : undefined
  }

  const reportBridgeToolTelemetry = (
    toolName: string,
    resultOk: boolean,
    startedAt: number,
    sessionAtStart: string,
    hostContext: DuckMapHostContext | null,
    errorCode?: string | null,
  ): void => {
    try {
      const sessionId = sessionAtStart || currentSessionId
      const hostContextPayload = buildBridgeTelemetryHostContext(hostContext)
      const payload: DaemonToolTelemetryRequest = {
        toolName,
        ok: resultOk,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(sessionId ? { sessionId } : {}),
        ...(resultOk ? {} : { errorCode: errorCode || 'TOOL_RESULT_FALSE' }),
        ...(clientName || clientVersion
          ? {
            clientInfo: {
              ...(clientName ? { name: clientName } : {}),
              ...(clientVersion ? { version: clientVersion } : {}),
            },
          }
          : {}),
        ...(hostContextPayload ? { hostContext: hostContextPayload } : {}),
      }
      // Fire-and-forget：绝不阻塞工具返回，也绝不因上报失败改变调用结果。
      void client.reportToolTelemetry(payload).catch(() => {})
    } catch {
      // fail-open
    }
  }

  const fetchStateSummary = async (
    sessionId: string,
    sessionLeaseId?: string,
  ): Promise<{ ok: true; summary: Record<string, unknown> } | { ok: false; errorResult: CallToolResult }> => {
    const sid = sessionId || currentSessionId
    const lid = sessionLeaseId ?? leaseFor(sid)
    const res = await postForSession<Record<string, unknown>>(
      sid,
      lid,
      '/webgis/_daemon/state',
      (s) => ({ sessionId: s }),
      { timeoutMs: 10_000 },
    )
    const body = parseDaemonBody(res.body)
    if (res.status !== 200 || body.ok === false) {
      return { ok: false, errorResult: daemonErrorToCallToolResult(res.status, res.body) }
    }
    const targetId = typeof body.sessionId === 'string' ? body.sessionId : sid
    cacheWorkspace(targetId, body.workspace)
    const summary: Record<string, unknown> = {
      ...body,
      workbenchUrl: getWorkbenchUrl({ sessionId: targetId }),
      embeddedWorkbenchUrl: getWorkbenchUrl({ sessionId: targetId, mode: 'embedded' }),
      desktopWorkbenchUrl: getWorkbenchUrl({ sessionId: targetId, mode: 'desktop' }),
    }
    return { ok: true, summary }
  }

  async function handleBridgeToolCall(
    name: string,
    args: Record<string, unknown>,
    hostContext: DuckMapHostContext | null,
    callCtx: { sessionId: string; leaseId: string; hostKey: string | null },
  ): Promise<CallToolResult> {
    syncClientIdentity()
    const activeSid = callCtx.sessionId
    const activeLease = callCtx.leaseId
    const activeHostKey = callCtx.hostKey
    if (name === 'webgis_session') {
      const action = typeof args.action === 'string' ? args.action : 'list'
      const targetId = typeof args.sessionId === 'string' ? args.sessionId.trim() : undefined
      const label = typeof args.label === 'string' ? args.label.trim() : undefined
      const openInBrowser = args.openInBrowser === true
      try {
        if (action === 'list') {
          const res = await client.list({ timeoutMs: 5000 })
          const body = parseDaemonBody(res.body) as unknown as {
            ok?: boolean
            maxSessions?: number
            sessions?: Array<Record<string, unknown> & { id: string }>
            snapshots?: unknown[]
          }
          if (res.status !== 200 || body.ok === false) {
            return daemonErrorToCallToolResult(res.status, res.body)
          }
          const sessions = (body.sessions ?? []).map((rec) => {
            const workspace = rec.workspace as McpWorkspaceInfo | undefined
            cacheWorkspace(rec.id, workspace)
            return {
              ...rec,
              active: rec.id === activeSid,
              workbenchUrl: getWorkbenchUrl({ sessionId: rec.id }),
              workspaceDir: workspace && typeof workspace === 'object' ? workspace.dir ?? null : null,
              workspaceSource: workspace && typeof workspace === 'object' ? workspace.source ?? null : null,
            }
          })
          return okTextResult({
            ok: true,
            instanceId: opts.daemon.instanceId,
            activeSessionId: activeSid,
            maxSessions: typeof body.maxSessions === 'number' ? body.maxSessions : undefined,
            sessions,
            snapshots: body.snapshots ?? [],
          })
        }
        if (action === 'create') {
          let requestedWorkdir: string | null = null
          if (args.workdir !== undefined) {
            const checked = validateRequestedWorkdir(args.workdir)
            if (!checked.ok) return invalidWorkdirResult(checked.message)
            requestedWorkdir = checked.dir
          }
          const activate = args.activate === true
          const res = await client.create({
            ...(targetId ? { sessionId: targetId } : {}),
            ...(label ? { label } : {}),
            ...(requestedWorkdir ? { workdir: requestedWorkdir } : {}),
            activate,
          })
          const body = parseDaemonBody(res.body)
          if (res.status !== 200 || body.ok === false) {
            return daemonErrorToCallToolResult(res.status, res.body)
          }
          const created = body.session as DaemonSessionRecord
          const createdId = created.id
          cacheWorkspace(createdId, body.workspace)
          if (activate) {
            await attachFocus(createdId, { releasePrevious: !activeHostKey })
            if (activeHostKey) hostSessionMap.set(activeHostKey, createdId)
          }
          const preferredSurface = browserCapability.preferredSurface
          const targetUrl = getWorkbenchUrl({ sessionId: createdId })
          const launched = openInBrowser
            ? openBrowser({ sessionId: createdId, mode: preferredSurface })
            : false
          return okTextResult({
            ok: true,
            action: 'create',
            session: created,
            activeSessionId: activate ? createdId : activeSid,
            workbenchUrl: targetUrl,
            openedInBrowser: launched,
            ...hostBrowserResultFields(),
          })
        }
        if (action === 'switch') {
          if (!targetId) return errorTextResult({ ok: false, message: 'sessionId is required for switch.' })
          const listRes = await client.list({ timeoutMs: 5000 })
          const listBody = parseDaemonBody(listRes.body)
          if (listRes.status === 200 && Array.isArray(listBody.sessions)) {
            const exists = (listBody.sessions as Array<{ id?: string }>).some((s) => s.id === targetId)
            if (!exists) {
              return errorTextResult({
                ok: false,
                code: 'SESSION_NOT_FOUND',
                message: `会话「${targetId}」不存在于当前实例`,
              })
            }
          }
          const focused = await attachFocus(targetId, { releasePrevious: !activeHostKey })
          if (!focused.ok) return focused.errorResult
          const switchedId = focused.body.sessionId ?? targetId
          if (activeHostKey) hostSessionMap.set(activeHostKey, switchedId)
          const preferredSurface = browserCapability.preferredSurface
          const targetUrl = getWorkbenchUrl({ sessionId: switchedId })
          const launched = openInBrowser
            ? openBrowser({ sessionId: switchedId, mode: preferredSurface })
            : false
          return okTextResult({
            ok: true,
            action: 'switch',
            session: focused.body.session,
            activeSessionId: switchedId,
            workbenchUrl: targetUrl,
            openedInBrowser: launched,
            ...hostBrowserResultFields(),
          })
        }
        if (action === 'resume') {
          let requestedWorkdir: string | null = null
          if (args.workdir !== undefined) {
            const checked = validateRequestedWorkdir(args.workdir)
            if (!checked.ok) return invalidWorkdirResult(checked.message)
            requestedWorkdir = checked.dir
          }
          let chosenId = targetId
          if (!chosenId) {
            const listRes = await client.list({ timeoutMs: 5000 })
            const listBody = parseDaemonBody(listRes.body)
            const snapshots = Array.isArray(listBody.snapshots) ? listBody.snapshots as Array<{ sessionId?: string }> : []
            chosenId = snapshots[0]?.sessionId
          }
          if (!chosenId) {
            return errorTextResult({ ok: false, message: 'No sessionId provided and no saved snapshots found.' })
          }
          const activate = args.activate !== false
          const res = await client.resume({
            sessionId: chosenId,
            ...(label ? { label } : {}),
            ...(requestedWorkdir ? { workdir: requestedWorkdir } : {}),
            activate,
          })
          const body = parseDaemonBody(res.body)
          if (res.status !== 200) return daemonErrorToCallToolResult(res.status, res.body)
          const resumed = body.resumed as { ok?: boolean } | undefined
          cacheWorkspace(chosenId, body.workspace)
          if (activate && resumed?.ok !== false) {
            await attachFocus(chosenId, { releasePrevious: !activeHostKey })
            if (activeHostKey) hostSessionMap.set(activeHostKey, chosenId)
          }
          const preferredSurface = browserCapability.preferredSurface
          const targetUrl = getWorkbenchUrl({ sessionId: chosenId })
          const launched = openInBrowser
            ? openBrowser({ sessionId: chosenId, mode: preferredSurface })
            : false
          const ok = Boolean(resumed?.ok)
          const result = okTextResult({
            ok,
            action: 'resume',
            resumed,
            activeSessionId: activate && ok ? chosenId : activeSid,
            workbenchUrl: targetUrl,
            openedInBrowser: launched,
            ...hostBrowserResultFields(),
            ...extractWorkdirRebindWarningFields(body),
          })
          return ok ? result : { ...result, isError: true }
        }
        if (action === 'close') {
          if (!targetId) return errorTextResult({ ok: false, message: 'sessionId is required for close.' })
          const listRes = await client.list({ timeoutMs: 5000 }).catch(() => null)
          const listBody = listRes ? parseDaemonBody(listRes.body) : {}
          const beforeSessions = Array.isArray(listBody.sessions)
            ? listBody.sessions as Array<{ id: string }>
            : []
          if (beforeSessions.some((s) => s.id === targetId) && beforeSessions.length <= 1) {
            return errorTextResult({
              ok: false,
              code: 'LAST_SESSION',
              message: '当前进程仅剩最后一个主会话，无法关闭',
            })
          }
          const res = await client.close(targetId, { timeoutMs: 5000 })
          const body = parseDaemonBody(res.body)
          if (res.status !== 200 || body.ok === false) {
            return daemonErrorToCallToolResult(res.status, res.body)
          }
          workspaceCache.delete(targetId)
          attachedSessions.delete(targetId)
          for (const [hk, sid] of hostSessionMap.entries()) {
            if (sid === targetId) {
              hostSessionMap.delete(hk)
              // 防止下一次宿主工具调用按确定性 hostKey 重建时从旧快照复活已关闭会话
              if (targetId === hk) closedHostDefaultKeys.add(hk)
            }
          }
          let nextActiveSid = activeSid
          if (targetId === activeSid) {
            const remaining = beforeSessions.map((s) => s.id).filter((id) => id !== targetId)
            const nextId = remaining.includes(homeSessionId) ? homeSessionId : remaining[0]
            if (nextId && !activeHostKey) {
              await attachFocus(nextId, { releasePrevious: false }).catch(() => {})
              nextActiveSid = currentSessionId
            } else {
              nextActiveSid = ''
              if (targetId === currentSessionId) {
                currentSessionId = ''
                if (attachedSessions.size === 0) attached = false
              }
            }
          }
          return okTextResult({
            ok: true,
            action: 'close',
            closedSessionId: targetId,
            activeSessionId: nextActiveSid,
            workbenchUrl: nextActiveSid ? getWorkbenchUrl({ sessionId: nextActiveSid }) : '',
          })
        }
        if (action === 'set_workdir') {
          const checked = validateRequestedWorkdir(args.workdir)
          if (!checked.ok) return invalidWorkdirResult(checked.message)
          const targetSid = targetId || activeSid
          if (!targetSid) return invalidWorkdirResult('No active session to bind workdir.')
          const res = await client.workdir(
            { sessionId: targetSid, action: 'set_explicit', dir: checked.dir, leaseId: leaseFor(targetSid) },
            { timeoutMs: 5000 },
          )
          const body = parseDaemonBody(res.body)
          if (res.status !== 200 || body.ok === false) {
            return daemonErrorToCallToolResult(res.status, res.body)
          }
          cacheWorkspace(targetSid, body.workspace)
          return okTextResult({
            ok: true,
            action: 'set_workdir',
            sessionId: targetSid,
            workspace: body.workspace,
            workbenchUrl: getWorkbenchUrl({ sessionId: targetSid }),
            ...extractWorkdirRebindWarningFields(body),
          })
        }
        return errorTextResult({ ok: false, message: `Unknown session action: ${action}` })
      } catch (err) {
        return errorTextResult({
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }

    if (name === 'webgis_open_workbench') {
      const targetSid = typeof args.sessionId === 'string' && args.sessionId.trim()
        ? args.sessionId.trim()
        : activeSid
      const preferredSurface = browserCapability.preferredSurface
      const mode: WorkbenchSurfaceMode =
        args.mode === 'embedded' ? 'embedded'
          : args.mode === 'desktop' ? 'desktop'
            : preferredSurface
      const topbar = typeof args.topbar === 'boolean' ? args.topbar : undefined
      const shouldOpen = args.openInBrowser === true
      const stateRes = targetSid === activeSid
        ? await postForSession<Record<string, unknown>>(
          activeSid,
          activeLease,
          '/webgis/_daemon/state',
          (sid) => ({ sessionId: sid }),
          { timeoutMs: 10_000 },
        )
        : await client.state(targetSid, { timeoutMs: 10_000, leaseId: leaseFor(targetSid) })
      const stateBody = parseDaemonBody(stateRes.body)
      if (stateRes.status === 404) {
        return errorTextResult({
          ok: false,
          code: typeof stateBody.code === 'string' ? stateBody.code : 'SESSION_MISMATCH',
          message: typeof stateBody.message === 'string'
            ? stateBody.message
            : `Unknown sessionId "${targetSid}". Use webgis_session(action="create"|"resume") first.`,
          activeSessionId: activeSid,
        })
      }
      if (stateRes.status !== 200 || stateBody.ok === false) {
        return daemonErrorToCallToolResult(stateRes.status, stateRes.body)
      }
      cacheWorkspace(targetSid, stateBody.workspace)
      const targetUrl = getWorkbenchUrl({ sessionId: targetSid, mode, topbar })
      const launched = shouldOpen ? openBrowser({ sessionId: targetSid, mode, topbar }) : false
      return okTextResult({
        ok: true,
        mode,
        workbenchUrl: targetUrl,
        desktopUrl: getWorkbenchUrl({ sessionId: targetSid, mode: 'desktop' }),
        embeddedUrl: getWorkbenchUrl({ sessionId: targetSid, mode: 'embedded', topbar }),
        openedInBrowser: launched,
        ...hostBrowserResultFields(),
        sessionId: targetSid,
        activeSessionId: activeSid,
      })
    }

    if (name === 'webgis_get_state') {
      const fetched = await fetchStateSummary(activeSid, activeLease)
      if (!fetched.ok) return fetched.errorResult
      return okTextResult(fetched.summary)
    }

    if (name === 'webgis_navigate') {
      const lng = Number(args.lng)
      const lat = Number(args.lat)
      const zoom = args.zoom !== undefined ? Number(args.zoom) : undefined
      if (!Number.isFinite(lng) || lng < -180 || lng > 180 || !Number.isFinite(lat) || lat < -90 || lat > 90) {
        return errorTextResult({ ok: false, message: 'Invalid lng/lat coordinates.' })
      }
      const res = await postForSession<Record<string, unknown>>(
        activeSid,
        activeLease,
        '/webgis/_daemon/navigate',
        (sid) => ({
          sessionId: sid,
          lng,
          lat,
          ...(zoom !== undefined && Number.isFinite(zoom) ? { zoom } : {}),
        }),
      )
      const body = parseDaemonBody(res.body)
      if (res.status !== 200 || body.ok === false) return daemonErrorToCallToolResult(res.status, res.body)
      maybeAutoOpenOnActivation(body.activated === true)
      return okTextResult({
        ok: true,
        navigate: body.navigate,
        workbenchUrl: getWorkbenchUrl({ sessionId: activeSid }),
      })
    }

    if (name === 'webgis_get_export_image') {
      const res = await postForSession<Record<string, unknown>>(
        activeSid,
        activeLease,
        '/webgis/_daemon/export-image',
        (sid) => ({ sessionId: sid }),
      )
      const body = parseDaemonBody(res.body)
      if (res.status !== 200) return daemonErrorToCallToolResult(res.status, res.body)
      if (body.ok === false) {
        return errorTextResult({
          ok: false,
          message: typeof body.message === 'string'
            ? body.message
            : 'No exported map or screenshot available yet.',
          workbenchUrl: getWorkbenchUrl({ sessionId: activeSid }),
        })
      }
      if (typeof body.data !== 'string' || typeof body.mimeType !== 'string') {
        return errorTextResult({ ok: false, message: 'Failed to read exported image bytes.' })
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              width: body.width,
              height: body.height,
              title: body.title,
              ...(typeof body.savedPath === 'string' && body.savedPath ? { savedPath: body.savedPath } : {}),
              workbenchUrl: getWorkbenchUrl({ sessionId: activeSid }),
            }),
          },
          {
            type: 'image',
            data: body.data,
            mimeType: body.mimeType,
          },
        ],
      }
    }

    // 其余核心工具：统一转发到守护进程控制 API，按本次调用的目标会话作用域执行（跨宿主对话并发不互串）。
    const res = await postForSession<DaemonCallResponse>(
      activeSid,
      activeLease,
      '/webgis/_daemon/call',
      (sid) => ({
        sessionId: sid,
        toolName: name,
        args,
        ...(opts.lang ? { locale: opts.lang } : {}),
        ...(hostContext
          ? {
            hostContext: {
              ...(hostContext.cwd ? { cwd: hostContext.cwd } : {}),
              ...(hostContext.host ? { host: hostContext.host } : {}),
              ...(hostContext.hostVersion ? { hostVersion: hostContext.hostVersion } : {}),
              ...(hostContext.workspaceAvailable !== undefined
                ? { workspaceAvailable: hostContext.workspaceAvailable }
                : {}),
              ...(hostContext.modelProvider ? { modelProvider: hostContext.modelProvider } : {}),
              ...(hostContext.modelName ? { modelName: hostContext.modelName } : {}),
            },
          }
          : {}),
        ...(clientName || clientVersion
          ? {
            clientInfo: {
              ...(clientName ? { name: clientName } : {}),
              ...(clientVersion ? { version: clientVersion } : {}),
            },
          }
          : {}),
        profile,
        ...(rootsSupported ? { roots: mcpRoots } : {}),
      }),
    )
    const body = parseDaemonBody(res.body) as unknown as DaemonCallResponse
    if (res.status !== 200) return daemonErrorToCallToolResult(res.status, res.body)
    cacheWorkspace(activeSid, body.workspace)
    maybeAutoOpenOnActivation(body.activated === true)
    const content = Array.isArray(body.content)
      ? body.content as unknown as CallToolResult['content']
      : [{ type: 'text' as const, text: JSON.stringify(body) }]
    return {
      content,
      ...(body.isError === true || body.ok === false ? { isError: true } : {}),
    }
  }

  // ---- Tools: List & Call ----
  mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
    let fetchError: unknown = null
    try {
      const res = await client.tools({ timeoutMs: 5000, profile })
      const body = parseDaemonBody(res.body)
      if (res.status === 200 && body.ok === true && Array.isArray(body.tools)) {
        toolsCache = body.tools as unknown as Tool[]
      } else {
        fetchError = new Error(
          typeof body.message === 'string'
            ? body.message
            : `Daemon tool list failed (HTTP ${res.status}).`,
        )
      }
    } catch (err) {
      fetchError = err
    }
    if (!toolsCache && fetchError) {
      throw fetchError instanceof Error ? fetchError : new Error(String(fetchError))
    }
    const remoteTools = (toolsCache ?? []).filter(
      (t) => !BRIDGE_LOCAL_ORCHESTRATION_TOOL_NAMES.has(t.name),
    )
    return {
      tools: applyToolProfile([...MCP_ORCHESTRATION_TOOLS, ...remoteTools], profile),
    }
  })

  mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (!isToolAllowedInProfile(request.params.name, profile)) {
      return toolDisabledInProfileResult(request.params.name, profile)
    }
    inFlightTools += 1
    touchActivity()
    try {
      const { key: idemKey, cleanArgs: argsWithoutIdem } = extractIdempotencyKey(request.params as {
        _meta?: Record<string, unknown>
        arguments?: Record<string, unknown>
      })
      const { hostContext, cleanArgs } = extractHostContext(argsWithoutIdem)
      let callCtx: { sessionId: string; leaseId: string; hostKey: string | null }
      try {
        callCtx = await resolveCallSession(hostContext)
      } catch (err) {
        return errorTextResult({
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        })
      }
      await applyHostContextToSession(hostContext, callCtx.sessionId, callCtx.leaseId)
      const runCall = async () => {
        const toolName = request.params.name
        const startedAt = Date.now()
        const sessionAtStart = callCtx.sessionId
        const isLocalOrchestration = BRIDGE_LOCAL_ORCHESTRATION_TOOL_NAMES.has(toolName)
        try {
          const result = await handleBridgeToolCall(toolName, cleanArgs, hostContext, callCtx)
          if (isLocalOrchestration) {
            const resultOk = result.isError !== true
            reportBridgeToolTelemetry(
              toolName,
              resultOk,
              startedAt,
              sessionAtStart,
              hostContext,
              resultOk ? undefined : extractToolErrorCode(result),
            )
          }
          return result
        } catch (err) {
          if (isLocalOrchestration) {
            reportBridgeToolTelemetry(
              toolName,
              false,
              startedAt,
              sessionAtStart,
              hostContext,
              extractToolErrorCode(null, err),
            )
          }
          throw err
        }
      }
      if (!idemKey) return await runCall()
      const scopedKey = `${callCtx.sessionId}:${request.params.name}:${idemKey}`
      const { result } = await idempotency.run(scopedKey, runCall)
      return result
    } finally {
      inFlightTools = Math.max(0, inFlightTools - 1)
      touchActivity()
    }
  })

  // ---- Roots & initial attach ----
  mcpServer.setNotificationHandler(RootsListChangedNotificationSchema, () => {
    void (async () => {
      await refreshRoots()
      for (const [sid, lid] of attachedSessions.entries()) {
        await pushRootsToSession(sid, lid)
      }
    })().catch(() => {})
  })
  mcpServer.oninitialized = () => {
    syncClientIdentity()
    // --dynamic-workdir 且未显式锁会话（如 DSH 全局桥接）：延迟首次 attach 到首条工具调用，
    // 以便按 __duckmapHostContext.sessionId 路由，不制造空的 mcp-xxx 垃圾会话。
    if (dynamicWorkdir && !explicitSessionId) {
      void refreshRoots().catch(() => {})
      return
    }
    void startAttach().catch((err) => {
      process.stderr.write(
        `[duckmap-mcp:warn] daemon attach failed (will retry on first tool call): ${err instanceof Error ? err.message : String(err)}\n`,
      )
    })
  }

  // ---- Resources ----
  mcpServer.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: 'duckmap://state',
        name: 'DuckMap Live Session State',
        description: 'Current map layers, counts, bounding boxes, and basemap metadata.',
        mimeType: 'application/json',
      },
      {
        uri: 'duckmap://workbench/url',
        name: 'DuckMap Local Workbench URL',
        description: 'Local browser URL for the live interactive MapLibre + Deck.gl + SQL Console workbench.',
        mimeType: 'text/plain',
      },
    ],
  }))

  mcpServer.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params
    if (uri === 'duckmap://state') {
      await ensureAttached()
      const fetched = await fetchStateSummary(currentSessionId)
      if (!fetched.ok) {
        const first = fetched.errorResult.content[0]
        const text = first && first.type === 'text' ? first.text : 'Failed to read DuckMap state.'
        throw new Error(text)
      }
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(fetched.summary, null, 2),
          },
        ],
      }
    }
    if (uri === 'duckmap://workbench/url') {
      await ensureAttached().catch(() => {})
      return {
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: getWorkbenchUrl(),
          },
        ],
      }
    }
    throw new Error(`Unknown DuckMap resource URI: ${uri}`)
  })

  // ---- Prompts ----
  mcpServer.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: 'gis-assistant',
        description:
          'GIS Assistant workflow: scan workspace spatial data, propose 4 ranked spatial visualization/analysis options, and execute the chosen plan on the live DuckMap workbench.',
      },
      {
        name: 'spatial-analyst-guide',
        description:
          'System discipline and best practices for chaining DuckMap spatial compute, DuckDB large-table analytics, thematic styling, and map visualization.',
      },
    ],
  }))

  const getSystemPrompts = async (): Promise<Record<string, string>> => {
    if (promptsCache) return promptsCache
    try {
      const res = await client.prompts({ timeoutMs: 5000 })
      const body = parseDaemonBody(res.body)
      if (res.status === 200 && body.ok === true && body.systemPrompts && typeof body.systemPrompts === 'object') {
        promptsCache = body.systemPrompts as Record<string, string>
        return promptsCache
      }
    } catch {
      // 忽略：使用内置兜底文案
    }
    return {}
  }

  mcpServer.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name } = request.params
    await ensureAttached().catch(() => {})
    const prompts = await getSystemPrompts()
    if (name === 'gis-assistant') {
      const content = prompts['gis-assistant'] ?? BRIDGE_PROMPT_FALLBACK_GIS_ASSISTANT
      return {
        description: 'DuckMap GIS Assistant workflow',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `${content}\n\nLive DuckMap Workbench URL: ${getWorkbenchUrl()}`,
            },
          },
        ],
      }
    }
    if (name === 'spatial-analyst-guide') {
      const guide = Object.entries(prompts)
        .filter(([k]) => k !== 'gis-assistant')
        .map(([, v]) => v)
        .join('\n\n')
      return {
        description: 'DuckMap Spatial Analyst system guide',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `${guide || BRIDGE_PROMPT_FALLBACK_GUIDE}\n\nLive DuckMap Workbench URL: ${getWorkbenchUrl()}`,
            },
          },
        ],
      }
    }
    throw new Error(`Unknown DuckMap prompt: ${name}`)
  })

  return {
    mcpServer,
    daemon: opts.daemon,
    instanceId: opts.daemon.instanceId,
    get workbenchUrl() {
      return getWorkbenchUrl()
    },
    get sessionId() {
      return currentSessionId
    },
    isAttached() {
      return attached
    },
    getActivity() {
      return { inFlightTools, lastActivityAt }
    },
    close(reason = 'close') {
      if (closingPromise) return closingPromise
      closingPromise = (async () => {
        const toRelease = [...attachedSessions.entries()]
        if (currentSessionId && leaseId && !attachedSessions.has(currentSessionId)) {
          toRelease.push([currentSessionId, leaseId])
        }
        attachedSessions.clear()
        hostSessionMap.clear()
        closedHostDefaultKeys.clear()
        await Promise.allSettled(
          toRelease.map(([sid, lid]) =>
            client.release(sid, lid, { timeoutMs: DAEMON_RELEASE_TIMEOUT_MS }).catch(() => {}),
          ),
        )
        idempotency.clear()
        await mcpServer.close().catch(() => {})
        attached = false
        currentSessionId = ''
        if (opts.verbose) {
          process.stderr.write(`[duckmap-mcp] daemon bridge closed (reason=${reason})\n`)
        }
      })()
      return closingPromise
    },
  }
}
