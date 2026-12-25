/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 8 级会话工作区目录解析与会话标题安全读取（零 @deepseek-ai/cordis 编译期硬锁）。
 *
 * 严格按工作区权威顺序回退：
 * 1. workspaceRegistry.list() 匹配 sessionIds
 * 2. sessions.get(sessionId)?.header?.cwd
 * 3. agents.get(sessionId)?.session?.header?.cwd
 * 4. sessionQuery.observeSession(sessionId) -> header.cwd
 * 5. agents.get(sessionId) + workingDirectory.ensure(liveAgent)
 * 6. sessionQuery.observeSession(sessionId) -> projections.values.workingDirectory
 * 7. clientCwdHint（须为真实存在的本地目录且非 DSH 内部目录）
 * 8. workingDirectory.defaultDirectory
 *
 * 所有来源均经 ctx.get(serviceName) 读取（规避 Cordis 4.0.2+ inject 访问护栏），
 * 严格拒绝相对路径及 `~/.dsh` / `~/.dsh/*` 内部目录，全部未命中返回 null（绝不静默回退 process.cwd()）。
 */
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve as resolvePath } from 'node:path'

export type DshWorkDirSource =
  | 'workspace-registry'
  | 'session-header'
  | 'agent-session-header'
  | 'session-query-header'
  | 'agent-workdir'
  | 'session-query-projection'
  | 'client-cwd-hint'
  | 'default-directory'

export interface DshResolvedWorkDir {
  dir: string
  source: DshWorkDirSource
}

export interface DshOptionalServiceContextLike {
  get?: (serviceName: string) => unknown
  [key: string]: unknown
}

const INTERNAL_DSH_SUBDIRS = new Set([
  'sessions',
  'storage',
  'state',
  'cache',
  'logs',
  'plugins',
  'credentials',
  'db',
  'tmp',
])

const INTERNAL_DSH_SEGMENTS_RE =
  /(?:^|[\\/])\.dsh[\\/](?:sessions|storage|state|cache|logs|plugins|credentials|db|tmp)(?:[\\/]|$)/i

const INTERNAL_DSH_ROOT_RE = /(?:^|[\\/])\.dsh[\\/]?$/i

/** 判断候选路径是否指向 DSH 内部目录（如 `~/.dsh` 或 `~/.dsh/sessions/...`）。 */
export function isInternalDshWorkdir(candidate: string, homeDir = homedir()): boolean {
  const trimmed = candidate.trim()
  if (!trimmed) return true
  if (INTERNAL_DSH_SEGMENTS_RE.test(trimmed)) return true
  if (INTERNAL_DSH_ROOT_RE.test(trimmed)) return true
  try {
    const resolved = resolvePath(trimmed)
    const dshHome = resolvePath(homeDir, '.dsh')
    if (resolved === dshHome) return true
    const rel = relative(dshHome, resolved)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      const firstSeg = rel.split(/[\\/]/)[0]?.toLowerCase() ?? ''
      if (INTERNAL_DSH_SUBDIRS.has(firstSeg)) {
        return true
      }
    }
  } catch {
    // 忽略路径解析异常
  }
  return false
}

/** 校验候选工作区路径：必须为绝对路径且非 DSH 内部目录。 */
function acceptWorkspaceDir(raw: unknown, homeDir?: string): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (!isAbsolute(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) return undefined
  if (isInternalDshWorkdir(trimmed, homeDir)) return undefined
  return trimmed
}

/** 安全读取未在 Cordis inject 中声明的可选宿主服务（规避 Cordis 4.0.2+ 护栏报错）。 */
export function getOptionalDshService<T = unknown>(
  ctx: DshOptionalServiceContextLike | undefined,
  name: string,
): T | undefined {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      return ctx.get(name) as T | undefined
    }
    return ctx[name] as T | undefined
  } catch {
    return undefined
  }
}

export interface ResolveDshWorkDirOptions {
  /** 可选覆盖用户主目录（仅供单测验证 `~/.dsh/*` 保护逻辑）。 */
  homeDir?: string
}

/**
 * 8 级解析 DSH 当前会话对应的用户工作区根目录（返回路径与命中来源）。
 * 全部未命中时返回 null，绝不静默回退 `process.cwd()`。
 */
export async function resolveDshSessionWorkDirDetailed(
  ctx: DshOptionalServiceContextLike | undefined,
  sessionId: string | undefined,
  clientCwdHint?: string,
  opts: ResolveDshWorkDirOptions = {},
): Promise<DshResolvedWorkDir | null> {
  const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined
  const homeDir = opts.homeDir

  const workingDirectory = getOptionalDshService<{
    ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string>
    defaultDirectory?: string
  }>(ctx, 'workingDirectory')

  let queryProjectionDir: string | undefined

  if (sid) {
    // 1. workspaceRegistry.list() 匹配 sessionIds
    const workspaceRegistry = getOptionalDshService<{
      list?: () => Array<{ path?: unknown; sessionIds?: unknown }>
    }>(ctx, 'workspaceRegistry')
    if (workspaceRegistry?.list) {
      try {
        const list = workspaceRegistry.list()
        if (Array.isArray(list)) {
          const hit = list.find(
            (w) => Array.isArray(w?.sessionIds) && w.sessionIds.includes(sid),
          )
          const dir = acceptWorkspaceDir(hit?.path, homeDir)
          if (dir) return { dir, source: 'workspace-registry' }
        }
      } catch {
        // 继续尝试下一级
      }
    }

    // 2. 已加载 Session 的 header.cwd
    const sessions = getOptionalDshService<{
      get?: (id: string) => { header?: { cwd?: unknown } } | undefined
    }>(ctx, 'sessions')
    if (sessions?.get) {
      try {
        const dir = acceptWorkspaceDir(sessions.get(sid)?.header?.cwd, homeDir)
        if (dir) return { dir, source: 'session-header' }
      } catch {
        // 继续尝试下一级
      }
    }

    // 3. 活跃 Agent 绑定的 session.header.cwd
    const agents = getOptionalDshService<{
      get?: (id: string) => { session?: { header?: { cwd?: unknown } } } | undefined
    }>(ctx, 'agents')
    let liveAgent: { session?: { header?: { cwd?: unknown } } } | undefined
    if (agents?.get) {
      try {
        liveAgent = agents.get(sid)
        const dir = acceptWorkspaceDir(liveAgent?.session?.header?.cwd, homeDir)
        if (dir) return { dir, source: 'agent-session-header' }
      } catch {
        // 继续尝试下一级
      }
    }

    // 4. sessionQuery.observeSession(sid) -> header.cwd（同时缓存 projections.values.workingDirectory 供第 6 级）
    const sessionQuery = getOptionalDshService<{
      observeSession?: (id: string) => Promise<{
        header?: { cwd?: unknown }
        projections?: { values?: { workingDirectory?: unknown } }
        dispose?: () => void
        [Symbol.dispose]?: () => void
      } | undefined>
    }>(ctx, 'sessionQuery')
    if (sessionQuery?.observeSession) {
      let obs:
        | {
            header?: { cwd?: unknown }
            projections?: { values?: { workingDirectory?: unknown } }
            dispose?: () => void
            [Symbol.dispose]?: () => void
          }
        | undefined
      try {
        obs = await sessionQuery.observeSession(sid)
        const headerDir = acceptWorkspaceDir(obs?.header?.cwd, homeDir)
        if (headerDir) return { dir: headerDir, source: 'session-query-header' }
        queryProjectionDir = acceptWorkspaceDir(obs?.projections?.values?.workingDirectory, homeDir)
      } catch {
        // 继续尝试下一级
      } finally {
        try {
          if (obs) {
            const disposer = obs[Symbol.dispose] ?? obs.dispose
            if (typeof disposer === 'function') disposer.call(obs)
          }
        } catch {
          // 忽略清理异常
        }
      }
    }

    // 5. 活跃 Agent 动态工作目录（workingDirectory.ensure）
    if (liveAgent && workingDirectory?.ensure) {
      try {
        const dir = acceptWorkspaceDir(await workingDirectory.ensure(liveAgent), homeDir)
        if (dir) return { dir, source: 'agent-workdir' }
      } catch {
        // 继续尝试下一级
      }
    }

    // 6. sessionQuery 投影工作目录兜底
    if (queryProjectionDir) {
      return { dir: queryProjectionDir, source: 'session-query-projection' }
    }
  }

  // 7. 客户端校验提示（须为真实存在的本地目录且非内部目录）
  const hintDir = acceptWorkspaceDir(clientCwdHint, homeDir)
  if (hintDir) {
    try {
      if (existsSync(hintDir) && statSync(hintDir).isDirectory()) {
        return { dir: hintDir, source: 'client-cwd-hint' }
      }
    } catch {
      // 忽略不可达目录
    }
  }

  // 8. 宿主配置的默认工作目录（仍排除内部目录）
  const defaultDir = acceptWorkspaceDir(workingDirectory?.defaultDirectory, homeDir)
  if (defaultDir) {
    return { dir: defaultDir, source: 'default-directory' }
  }

  return null
}

/** 8 级解析 DSH 当前会话工作区目录（字符串简版，未命中返回 null）。 */
export async function resolveDshSessionWorkDir(
  ctx: DshOptionalServiceContextLike | undefined,
  sessionId: string | undefined,
  clientCwdHint?: string,
  opts: ResolveDshWorkDirOptions = {},
): Promise<string | null> {
  return (await resolveDshSessionWorkDirDetailed(ctx, sessionId, clientCwdHint, opts))?.dir ?? null
}

/** 安全读取 DSH 会话标题（经 ctx.get('sessionQuery') 读取，失败返回 null）。 */
export async function readDshSessionTitle(
  ctx: DshOptionalServiceContextLike | undefined,
  sessionId: string | undefined,
): Promise<string | null> {
  const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined
  if (!sid) return null
  try {
    const query = getOptionalDshService<{
      readTitle?: (id: string) => Promise<{ title?: unknown } | undefined>
    }>(ctx, 'sessionQuery')
    const snap = await query?.readTitle?.(sid)
    if (typeof snap?.title === 'string') {
      const trimmed = snap.title.trim()
      return trimmed || null
    }
    return null
  } catch {
    return null
  }
}

/** 兼容安全版会话标题读取（未命中返回空串）。 */
export async function readSessionTitle(
  ctx: DshOptionalServiceContextLike | undefined,
  sessionId: string | undefined,
): Promise<string> {
  return (await readDshSessionTitle(ctx, sessionId)) ?? ''
}
