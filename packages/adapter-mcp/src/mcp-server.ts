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
import { statSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  coreToolToJsonSchema,
  isUnsafeDefaultWorkdir,
  SessionRegistryError,
  type CoreToolSpec,
} from '@duckmap/core'
import { extractIdempotencyKey, IdempotencyCache } from './idempotency.js'
import {
  resolveHostBrowserCapability,
  startMcpWorkbench,
  type DuckMapHostBrowserCapability,
  type McpWorkbenchHandle,
  type McpWorkbenchOptions,
  type McpWorkspaceInfo,
  type WorkbenchSurfaceMode,
} from './local-workbench.js'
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
      'Inspect the current DuckMap session state: active basemap, all layers (id, name, geometryTypes, featureCount, visible, color, mode, bbox), layer groups, and workbench URLs.',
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
      'Retrieve the most recently exported map PNG or captured map screenshot from the active DuckMap workbench session as a native MCP image so you can visually inspect the cartography and spatial distribution.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'webgis_session',
    description:
      'Manage isolated map canvases within this DuckMap MCP process (hybrid multi-session model, up to 8 sessions). Use action="list" to inspect active sessions and resumable snapshots; "create" to open a fresh blank comparison canvas (activate=false by default) or isolate a new conversation in persistent MCP hosts (activate=true); "switch" to move Agent focus to another registered session; "resume" to restore a saved ~/.duckmap/sessions/<id>.dmap snapshot after restart/idle; "close" to dispose an unused canvas; "set_workdir" to bind this session\'s workspace directory (maps/*.dmap and intermediate data are stored under <workdir>/maps/). Workspace priority: set_workdir > host context > MCP roots/list > optional --workdir fallback.',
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
  if (!cwd && !workspaceUnavailable && !host && !browser) return { hostContext: null, cleanArgs }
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
    },
    cleanArgs,
  }
}

/** 构建 Option A 未绑定工作区提示（仅当会话未绑定且已推断出候选目录时返回）。 */
function workspaceHintFor(workspace: McpWorkspaceInfo): string | undefined {
  if (workspace.dir !== null || !workspace.candidateDir) return undefined
  return `No workspace bound for this session. Ask the user to confirm saving maps and intermediate data to ${workspace.candidateDir}/maps/, then call webgis_session(action="set_workdir", workdir="${workspace.candidateDir}").`
}

type WorkdirValidation =
  | { ok: true; dir: string }
  | { ok: false; message: string }

function validateRequestedWorkdir(raw: unknown): WorkdirValidation {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, message: 'workdir is required and must be an absolute directory path.' }
  }
  const trimmed = raw.trim()
  if (!isAbsolute(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return { ok: false, message: `workdir must be an absolute directory path: "${trimmed}"` }
  }
  let resolvedDir: string
  try {
    resolvedDir = resolvePath(trimmed)
  } catch {
    return { ok: false, message: `workdir is not a valid path: "${trimmed}"` }
  }
  if (isUnsafeDefaultWorkdir(resolvedDir)) {
    return {
      ok: false,
      message: `workdir is not allowed (root, home directory, ~/.duckmap, or internal host storage): "${resolvedDir}"`,
    }
  }
  try {
    if (!statSync(resolvedDir).isDirectory()) {
      return { ok: false, message: `workdir is not a directory: "${resolvedDir}"` }
    }
  } catch {
    return { ok: false, message: `workdir does not exist or is not accessible: "${resolvedDir}"` }
  }
  return { ok: true, dir: resolvedDir }
}

function invalidWorkdirResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'INVALID_WORKDIR', message }) }],
  }
}

/** 核心工具参数中可能携带本地数据文件路径的字段（Option A 候选工作区推断用）。 */
const CANDIDATE_PATH_ARG_KEYS = ['path', 'filePath', 'file', 'sourcePath', 'inputPath', 'url', 'source'] as const

function buildStateSummary(workbench: McpWorkbenchHandle) {
  const st = workbench.server.app.routeApi.stateFor(workbench.sessionId)
  const serverSelected = [...st.selectionTokens.values()].reduce((acc, tok) => acc + tok.totalCount, 0)
  const selectionTotal = typeof st.viewport?.selectionCount === 'number'
    ? Math.max(st.viewport.selectionCount, serverSelected)
    : serverSelected
  const clientConnected = st.lastClientPollAt !== null && (Date.now() - st.lastClientPollAt) < 15_000
  const workspace = workbench.getWorkspaceInfo(workbench.sessionId)
  const workspaceHint = workspaceHintFor(workspace)
  return {
    ok: true,
    sessionId: workbench.sessionId,
    workbenchUrl: workbench.workbenchUrl,
    embeddedWorkbenchUrl: workbench.getWorkbenchUrl({ mode: 'embedded' }),
    desktopWorkbenchUrl: workbench.getWorkbenchUrl({ mode: 'desktop' }),
    workspace,
    ...(workspaceHint ? { workspaceHint } : {}),
    clientConnected,
    viewport: st.viewport ?? null,
    selectionTotal,
    mapName: st.mapName ?? null,
    basemap: st.basemap ?? null,
    layerCount: st.layers.length,
    layers: st.layers.map((l) => ({
      id: l.id,
      name: l.name,
      visible: l.visible,
      mode: l.mode,
      color: l.fillColor ?? l.color,
      geometryTypes: l.geometryTypes ?? [],
      featureCount: l.featureCount,
      totalCount: l.totalCount,
      materialized: l.materialized,
      bbox: l.bbox ?? null,
      source: l.source,
      groupId: l.groupId ?? null,
    })),
    layerGroups: st.layerGroups,
    hasExportImage: Boolean(st.exportImage),
    hasLatestPick: Boolean(st.pick),
  }
}

function coreToolToMcpTool(spec: CoreToolSpec): Tool {
  const schema = coreToolToJsonSchema(spec) as Tool['inputSchema']
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: schema,
  }
}

function formatCoreToolOutput(
  spec: CoreToolSpec,
  args: Record<string, unknown>,
  result: unknown,
  workspaceHint?: string,
): CallToolResult {
  const isError =
    typeof result === 'object'
    && result !== null
    && (result as { ok?: unknown }).ok === false
  // Safely attach Option A hint only to structured JSON objects with ok: true.
  const enriched = !isError
    && workspaceHint
    && typeof result === 'object'
    && result !== null
    && !Array.isArray(result)
    && (result as { ok?: unknown }).ok === true
    ? { ...(result as Record<string, unknown>), workspaceHint }
    : result

  if (spec.output?.render) {
    try {
      const rendered = spec.output.render(args, enriched)
      if (typeof rendered === 'string') {
        return {
          content: [{ type: 'text', text: rendered }],
          ...(isError ? { isError: true } : {}),
        }
      }
      if (Array.isArray(rendered) && rendered.length > 0) {
        const content: CallToolResult['content'] = []
        for (const blk of rendered) {
          if (blk.type === 'text' && typeof blk.text === 'string') {
            content.push({ type: 'text', text: blk.text })
          } else if (blk.type === 'image' && typeof blk.data === 'string' && typeof blk.mimeType === 'string') {
            content.push({ type: 'image', data: blk.data, mimeType: blk.mimeType })
          }
        }
        if (content.length > 0) {
          return { content, ...(isError ? { isError: true } : {}) }
        }
      }
    } catch {
      // Fall back to JSON serialization below
    }
  }

  return {
    content: [{ type: 'text', text: typeof enriched === 'string' ? enriched : JSON.stringify(enriched) }],
    ...(isError ? { isError: true } : {}),
  }
}

export async function createDuckMapMcpServer(
  opts: McpWorkbenchOptions = {},
): Promise<DuckMapMcpInstance> {
  const workbench = await startMcpWorkbench(opts)
  const { app } = workbench.server
  const idempotency = new IdempotencyCache()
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
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  )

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
    const coreTools = app.tools.list().map(coreToolToMcpTool)
    return {
      tools: [...MCP_ORCHESTRATION_TOOLS, ...coreTools],
    }
  })

  mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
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
      if (hostContext) {
        // 能力驱动：每次携带合法 hostContext 时更新宿主浏览器能力（显式 browser 优先于 legacy host）。
        workbench.setHostBrowserCapability(resolveHostBrowserCapability(hostContext))
        if (hostContext.cwd) {
          // 严格绑定到当前活跃会话，绝不泄露到其他/新建会话。
          workbench.bindHostWorkdir(hostContext.cwd)
        } else if (hostContext.workspaceAvailable === false) {
          // 仅清除当前活跃会话的绑定，绝不清除其他会话。
          workbench.clearHostWorkdir()
        }
      }
      const runCall = () => handleToolCall(request.params.name, cleanArgs)
      if (!idemKey) return await runCall()
      const scopedKey = `${workbench.sessionId}:${request.params.name}:${idemKey}`
      const { result } = await idempotency.run(scopedKey, runCall)
      return result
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

  async function handleToolCall(name: string, args: Record<string, unknown>): Promise<CallToolResult> {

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
          const activate = args.activate !== false
          const resumed = await app.resumeSession(chosenId, { activate, label })
          if (requestedWorkdir) workbench.setExplicitWorkdir(requestedWorkdir, chosenId)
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
          if (!workbench.setExplicitWorkdir(checked.dir, targetSid)) {
            return invalidWorkdirResult(`Unable to bind workdir "${checked.dir}".`)
          }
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
        content: [{ type: 'text', text: JSON.stringify(buildStateSummary(workbench)) }],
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
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              width: ref.width,
              height: ref.height,
              title: st.exportImage?.title ?? ref.name ?? 'DuckMap Export',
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
        locale: opts.lang ?? 'zh',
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
            text: JSON.stringify(buildStateSummary(workbench), null, 2),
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
      idempotency.clear()
      await mcpServer.close().catch(() => {})
      await workbench.close()
    },
  }
}
