/**
 * DSH workspace bridge for the DuckMap MCP server (host half of the bundle).
 *
 * DSH's MCP client starts one global stdio server with a static cwd and passes no
 * session/workspace metadata to MCP tool calls. This Cordis host plugin intercepts
 * every `mcp__<serverName>__*` tool execution, resolves the calling DSH session's
 * current workspace from the live Agent/Session/Workspace services, and injects it
 * as the transport-level `__duckmapHostContext` tool argument. `duckmap-mcp` strips
 * the field before validating business arguments and binds the workspace for
 * auto-save (`<workspace>/maps/*.dmap`), relative path resolution and workspace routes.
 *
 * Host browser capability is derived from the active DSH client module graph (both
 * the built-in sidebar browser client and this bundle's own client half must be
 * active). When the capability is `embedded` and a tool was explicitly called with
 * `openInBrowser: true`, successful results are annotated with `openedByHost: true`;
 * the browser half (`client.js`) watches the active session's appended `tool/result`
 * events and opens the URL in DSH's built-in right-sidebar browser.
 */
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve as resolvePath } from 'node:path'

export const name = 'duckmap-dsh-workspace-bridge'
export const inject = []

const HOST_CONTEXT_ARG = '__duckmapHostContext'
const SIDEBAR_BROWSER_CLIENT_ID = '@deepseek-ai/dsh-client-ui-sidebar-browser'
const BRIDGE_CLIENT_ID = '@local/duckmap-mcp-bundle'
const HOST_OPEN_TOOL_NAMES = new Set(['webgis_open_workbench', 'webgis_session'])
const INTERNAL_DSH_SEGMENTS_RE =
  /(?:^|[\\/])\.dsh[\\/](?:sessions|storage|state|cache|logs|plugins|credentials|db|tmp)(?:[\\/]|$)/i

/** Reject DSH internal storage directories so maps never land under `~/.dsh/...`. */
export function isInternalDshDir(candidate) {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : ''
  if (!trimmed) return true
  if (INTERNAL_DSH_SEGMENTS_RE.test(trimmed)) return true
  try {
    const resolved = resolvePath(trimmed)
    const dshHome = resolvePath(homedir(), '.dsh')
    if (resolved === dshHome) return true
    const rel = relative(dshHome, resolved)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      const firstSeg = rel.split(/[\\/]/)[0]?.toLowerCase() ?? ''
      if (['sessions', 'storage', 'state', 'cache', 'logs', 'plugins', 'credentials', 'db', 'tmp'].includes(firstSeg)) {
        return true
      }
    }
  } catch {
    // Ignore path resolution errors
  }
  return false
}

/** Accept only existing absolute user workspace directories outside DSH internals. */
export function acceptWorkspaceDir(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (!isAbsolute(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) return undefined
  if (isInternalDshDir(trimmed)) return undefined
  try {
    if (!existsSync(trimmed) || !statSync(trimmed).isDirectory()) return undefined
  } catch {
    return undefined
  }
  return trimmed
}

/** Cordis 4 guards undeclared services; optional lookup via ctx.get avoids inject errors. */
function getOptionalHostService(ctx, serviceName) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get(serviceName)
      if (viaGet !== undefined && viaGet !== null) return viaGet
    }
  } catch {
    // Fall through to property access
  }
  try {
    return ctx[serviceName]
  } catch {
    return undefined
  }
}

/**
 * Resolve the workspace of the DSH session that invoked a tool.
 * Priority mirrors the native DuckMap DSH plugin:
 * 1. Workspace registry entry whose `sessionIds` contains this session
 * 2. `workingDirectory.get(session)` (committed per-session directory)
 * 3. `agent.session.header.cwd`
 * 4. `sessions.get(sessionId)?.header?.cwd`
 * 5. `workingDirectory.defaultDirectory`
 */
export function resolveSessionWorkspace(ctx, agent) {
  const session = agent?.session
  const sid = session?.header?.id ?? session?.id ?? agent?.id
  let workspaceId

  if (sid) {
    const workspaceRegistry = getOptionalHostService(ctx, 'workspaceRegistry')
    if (typeof workspaceRegistry?.list === 'function') {
      try {
        const list = workspaceRegistry.list()
        if (Array.isArray(list)) {
          const hit = list.find((w) => Array.isArray(w?.sessionIds) && w.sessionIds.includes(sid))
          const dir = acceptWorkspaceDir(hit?.path)
          if (dir) {
            workspaceId = hit?.id ?? hit?.workspaceId
            return { cwd: dir, sessionId: sid, ...(workspaceId ? { workspaceId: String(workspaceId) } : {}) }
          }
        }
      } catch {
        // Fall through to the remaining sources
      }
    }
  }

  const workingDirectory = getOptionalHostService(ctx, 'workingDirectory')
  if (session && typeof workingDirectory?.get === 'function') {
    try {
      const dir = acceptWorkspaceDir(workingDirectory.get(session))
      if (dir) return { cwd: dir, ...(sid ? { sessionId: sid } : {}) }
    } catch {
      // Continue
    }
  }

  if (session) {
    const dir = acceptWorkspaceDir(session?.header?.cwd)
    if (dir) return { cwd: dir, ...(sid ? { sessionId: sid } : {}) }
  }

  if (sid) {
    const sessions = getOptionalHostService(ctx, 'sessions')
    if (typeof sessions?.get === 'function') {
      try {
        const dir = acceptWorkspaceDir(sessions.get(sid)?.header?.cwd)
        if (dir) return { cwd: dir, sessionId: sid }
      } catch {
        // Continue
      }
    }
  }

  const defaultDir = acceptWorkspaceDir(workingDirectory?.defaultDirectory)
  if (defaultDir) return { cwd: defaultDir, ...(sid ? { sessionId: sid } : {}) }
  return null
}

/** Read the ids of active client module rows from DSH's host-side `clientModules` service. */
function readActiveClientIds(ctx) {
  const clientModules = getOptionalHostService(ctx, 'clientModules')
  if (!clientModules || typeof clientModules.graph !== 'function') return []
  const graph = clientModules.graph()
  const rawEntries = graph?.entries
  let entries
  if (Array.isArray(rawEntries)) entries = rawEntries
  else if (rawEntries && typeof rawEntries[Symbol.iterator] === 'function') entries = Array.from(rawEntries)
  else entries = []
  const ids = []
  for (const entry of entries) {
    let id
    if (typeof entry === 'string') id = entry
    else if (Array.isArray(entry)) id = entry[0]
    else if (entry && typeof entry === 'object') id = entry.id ?? entry.name
    if (typeof id === 'string' && id) ids.push(id)
  }
  return ids
}

/**
 * Probe DSH's built-in right-sidebar browser through the active client module graph.
 *
 * The right-sidebar services only exist in the renderer (browser) plugin context, so the
 * host half checks that both the built-in sidebar browser client and this bundle's own
 * client half are active rows. Never throws; missing services mean unavailable.
 */
export function detectSidebarBrowser(ctx) {
  try {
    const ids = readActiveClientIds(ctx)
    const hasSidebarBrowserClient = ids.includes(SIDEBAR_BROWSER_CLIENT_ID)
    const hasBridgeClient = ids.includes(BRIDGE_CLIENT_ID)
    return {
      available: hasSidebarBrowserClient && hasBridgeClient,
      hasSidebarBrowserClient,
      hasBridgeClient,
    }
  } catch {
    return { available: false, hasSidebarBrowserClient: false, hasBridgeClient: false }
  }
}

function capabilityFromProbe(probe) {
  return probe?.available
    ? { managed: true, preferredSurface: 'embedded' }
    : { managed: false, preferredSurface: 'desktop' }
}

/**
 * Host browser capability declared to duckmap-mcp via `__duckmapHostContext.browser`.
 * Only claims host-managed opening (`embedded`) when both the built-in sidebar browser
 * client and this bundle's client half are active; otherwise declares `managed: false`.
 */
export function resolveHostBrowserCapability(ctx) {
  return capabilityFromProbe(detectSidebarBrowser(ctx))
}

function parseJsonResult(result) {
  if (!result || typeof result !== 'object' || result.isError === true) return null
  const content = Array.isArray(result.content) ? result.content : []
  for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
    const block = content[blockIndex]
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
    let json
    try {
      json = JSON.parse(block.text)
    } catch {
      continue
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) continue
    if (json.ok === false) return null
    return { json, blockIndex }
  }
  return null
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function resolveHostOpenUrl(toolName, json) {
  if (!json || typeof json !== 'object') return null
  if (json.openedInBrowser === true) return null
  if (toolName === 'webgis_open_workbench') {
    return nonEmptyString(json.embeddedUrl) ?? nonEmptyString(json.workbenchUrl) ?? null
  }
  if (toolName === 'webgis_session') {
    return nonEmptyString(json.workbenchUrl) ?? null
  }
  return null
}

function withOpenedByHost(result, blockIndex, json) {
  try {
    const content = result.content.slice()
    const block = content[blockIndex]
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return result
    const annotatedText = JSON.stringify({ ...json, openedByHost: true })
    content[blockIndex] = { ...block, text: annotatedText }

    // DSH ToolRuntime re-normalizes a non-canonical returned result through
    // `normalizeDispatchResult`, which re-renders `content` from `value`. For MCP
    // tools `value` is `{ content, structuredContent? }`, so the same text block must
    // be updated inside `value.content`; only schema-sanctioned value fields are kept.
    let value = result.value
    if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.content)) {
      const valueBlock = value.content[blockIndex]
      if (!valueBlock || valueBlock.type !== 'text' || typeof valueBlock.text !== 'string') {
        // Cannot keep `value` and `content` consistent: fail open with the original result.
        return result
      }
      const valueContent = value.content.slice()
      valueContent[blockIndex] = { ...valueBlock, text: annotatedText }
      value = { ...value, content: valueContent }
    }

    return {
      ...result,
      content,
      ...(value !== result.value ? { value } : {}),
    }
  } catch {
    return result
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ serverName?: string, toolPrefix?: string }} [config]
 */
export function apply(ctx, config = {}) {
  const serverName = typeof config?.serverName === 'string' && config.serverName.trim()
    ? config.serverName.trim()
    : 'duckmap'
  const toolPrefix = typeof config?.toolPrefix === 'string' && config.toolPrefix.trim()
    ? config.toolPrefix.trim()
    : `mcp__${serverName}__`

  const handler = async (exec, next) => {
    let intercept = null
    try {
      if (
        exec
        && typeof exec.name === 'string'
        && exec.name.startsWith(toolPrefix)
        && exec.agent
      ) {
        const browserProbe = detectSidebarBrowser(ctx)
        const browserCapability = capabilityFromProbe(browserProbe)
        const resolved = await resolveSessionWorkspace(ctx, exec.agent)
        const fallbackSid = exec.agent?.session?.header?.id
          ?? exec.agent?.session?.id
          ?? exec.agent?.id
        const sessionId = resolved?.sessionId ?? (fallbackSid ? String(fallbackSid) : undefined)
        const existing = exec.arguments
          && typeof exec.arguments === 'object'
          && !Array.isArray(exec.arguments)
          ? exec.arguments
          : {}
        // Always inject host context: when the current DSH session has no workspace,
        // explicitly tell DuckMap so it clears any workspace bound by an earlier session
        // instead of silently saving into that stale workspace.
        const hostContext = resolved?.cwd
          ? {
              host: 'dsh',
              browser: browserCapability,
              cwd: resolved.cwd,
              ...(sessionId ? { sessionId } : {}),
              ...(resolved.workspaceId ? { workspaceId: resolved.workspaceId } : {}),
            }
          : {
              host: 'dsh',
              browser: browserCapability,
              cwd: null,
              workspaceAvailable: false,
              ...(sessionId ? { sessionId } : {}),
            }
        const nextArguments = {
          ...existing,
          [HOST_CONTEXT_ARG]: hostContext,
        }
        // exec.arguments is a writable property holding a frozen value; replace the reference
        // so dispatchToolBody hands the enriched arguments to the MCP client.
        Object.defineProperty(exec, 'arguments', {
          value: nextArguments,
          configurable: true,
          enumerable: true,
          writable: true,
        })
        const toolName = exec.name.slice(toolPrefix.length)
        if (
          browserProbe.available
          && HOST_OPEN_TOOL_NAMES.has(toolName)
          && existing.openInBrowser === true
        ) {
          intercept = { toolName }
        }
      }
    } catch {
      // Never block a tool call if host context resolution fails
    }

    if (!intercept) return next()

    const result = await next()
    try {
      const parsed = parseJsonResult(result)
      if (!parsed) return result
      const url = resolveHostOpenUrl(intercept.toolName, parsed.json)
      if (!url) return result
      // The browser half (client.js) opens the URL when it observes this appended tool result.
      return withOpenedByHost(result, parsed.blockIndex, parsed.json)
    } catch {
      return result
    }
  }

  if (typeof ctx.on === 'function') {
    ctx.on('tools/execute', handler, { prepend: true })
  }
  return () => {}
}
