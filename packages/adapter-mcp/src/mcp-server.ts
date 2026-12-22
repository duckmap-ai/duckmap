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
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { coreToolToJsonSchema, SessionRegistryError, type CoreToolSpec } from '@duckmap/core'
import { extractIdempotencyKey, IdempotencyCache } from './idempotency.js'
import { startMcpWorkbench, type McpWorkbenchHandle, type McpWorkbenchOptions } from './local-workbench.js'

export const DUCKMAP_MCP_VERSION = '0.4.0-dev.0' as const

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
      'Open or return the live local DuckMap WebGIS Workbench URL (MapLibre + Deck.gl + SQL Console + Symbology + Map Export). Use mode="desktop" (default) for a full-page workbench, or mode="embedded" to get a compact embed-ready URL (?embed=1) for Agent/Harness sidebars or WebViews. In DSH host sessions the system browser is never launched because DSH handles the URL in its built-in sidebar browser; share the returned workbenchUrl with the user instead of retrying a system-browser launch.',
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
          description: 'Target surface layout: "desktop" (full browser) or "embedded" (compact Harness/WebView sidebar). Defaults to "desktop".',
        },
        openInBrowser: {
          type: 'boolean',
          description: 'Whether to launch the URL in the system browser (defaults to true for desktop mode, false for embedded mode). Ignored in DSH host sessions, where the built-in sidebar browser is used instead.',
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
      'Inspect the current DuckMap session state: active basemap, all layers (id, name, geometryTypes, featureCount, visible, color, mode, bbox), layer groups, and workbench URL.',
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
      'Manage isolated map canvases within this DuckMap MCP process (hybrid multi-session model, up to 8 sessions). Use action="list" to inspect active sessions and resumable snapshots; "create" to open a fresh blank comparison canvas (activate=false by default) or isolate a new conversation in persistent MCP hosts (activate=true); "switch" to move Agent focus to another registered session; "resume" to restore a saved ~/.duckmap/sessions/<id>.dmap snapshot after restart/idle; "close" to dispose an unused canvas.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'switch', 'resume', 'close'],
          description: 'Session lifecycle action to execute.',
        },
        sessionId: {
          type: 'string',
          description: 'Target sessionId (optional for create; required for switch, resume, close).',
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
          description: 'Whether to launch the target canvas URL in the system browser. Ignored in DSH host sessions, where the built-in sidebar browser is used instead.',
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
  if (!cwd && !workspaceUnavailable && !host) return { hostContext: null, cleanArgs }
  const sessionId = typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId.trim() : undefined
  const workspaceId = typeof rec.workspaceId === 'string' && rec.workspaceId.trim() ? rec.workspaceId.trim() : undefined
  return {
    hostContext: {
      cwd: cwd || null,
      ...(host ? { host } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(workspaceUnavailable ? { workspaceAvailable: false } : {}),
    },
    cleanArgs,
  }
}

function buildStateSummary(workbench: McpWorkbenchHandle) {
  const st = workbench.server.app.routeApi.stateFor(workbench.sessionId)
  const serverSelected = [...st.selectionTokens.values()].reduce((acc, tok) => acc + tok.totalCount, 0)
  const selectionTotal = typeof st.viewport?.selectionCount === 'number'
    ? Math.max(st.viewport.selectionCount, serverSelected)
    : serverSelected
  const clientConnected = st.lastClientPollAt !== null && (Date.now() - st.lastClientPollAt) < 15_000
  return {
    ok: true,
    sessionId: workbench.sessionId,
    workbenchUrl: workbench.workbenchUrl,
    embeddedWorkbenchUrl: workbench.getWorkbenchUrl({ mode: 'embedded' }),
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

function formatCoreToolOutput(spec: CoreToolSpec, args: Record<string, unknown>, result: unknown): CallToolResult {
  const isError =
    typeof result === 'object'
    && result !== null
    && (result as { ok?: unknown }).ok === false

  if (spec.output?.render) {
    try {
      const rendered = spec.output.render(args, result)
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
    content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }],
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
  let lastHostWorkdir: string | null = null
  const touchActivity = () => {
    lastActivityAt = Date.now()
  }
  const bindHostWorkdirForSession = (sessionId?: string): void => {
    if (!lastHostWorkdir) return
    workbench.bindHostWorkdir(lastHostWorkdir, sessionId)
  }
  const hostBrowserResultFields = (): Record<string, unknown> =>
    workbench.isSystemBrowserSuppressed()
      ? {
          openInBrowserSuppressed: true,
          browserHint: 'This host uses its built-in sidebar browser; system browser launch was suppressed. Return workbenchUrl to the user as a clickable link instead of retrying a system-browser launch.',
        }
      : {}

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

  // ---- Tools: List & Call ----
  mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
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
      if (hostContext) {
        if (hostContext.host) workbench.setHostKind(hostContext.host)
        if (hostContext.cwd) {
          lastHostWorkdir = hostContext.cwd
          workbench.bindHostWorkdir(hostContext.cwd)
        } else if (hostContext.workspaceAvailable === false) {
          // 当前宿主会话没有工作区：清除旧会话遗留的绑定，后续自动保存/打开工作台绝不复用别的会话目录
          lastHostWorkdir = null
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
          const sessions = app.sessionRegistry.list().map((rec) => ({
            ...rec,
            active: rec.id === workbench.sessionId,
            workbenchUrl: workbench.getWorkbenchUrl({ sessionId: rec.id, mode: 'desktop' }),
          }))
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
          const activate = args.activate === true
          const rec = app.sessionRegistry.create({
            id: targetId,
            label,
            activate,
            role: activate ? 'agent' : 'manual',
          })
          bindHostWorkdirForSession(rec.id)
          const targetUrl = workbench.getWorkbenchUrl({ sessionId: rec.id, mode: 'desktop' })
          const launched = openInBrowser ? workbench.openBrowser({ sessionId: rec.id, mode: 'desktop' }) : false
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
          bindHostWorkdirForSession(rec.id)
          const targetUrl = workbench.getWorkbenchUrl({ sessionId: rec.id, mode: 'desktop' })
          const launched = openInBrowser ? workbench.openBrowser({ sessionId: rec.id, mode: 'desktop' }) : false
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
          bindHostWorkdirForSession(chosenId)
          const targetUrl = workbench.getWorkbenchUrl({ sessionId: chosenId, mode: 'desktop' })
          const launched = openInBrowser ? workbench.openBrowser({ sessionId: chosenId, mode: 'desktop' }) : false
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
      bindHostWorkdirForSession(targetSid)
      const mode = args.mode === 'embedded' ? 'embedded' : 'desktop'
      const topbar = typeof args.topbar === 'boolean' ? args.topbar : undefined
      const shouldOpen = typeof args.openInBrowser === 'boolean'
        ? args.openInBrowser
        : mode === 'desktop'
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
      const result = await coreTool.execute(args, {
        agent: { id: workbench.sessionId },
        locale: opts.lang ?? 'zh',
      })
      return formatCoreToolOutput(coreTool, args, result)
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
