/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主无关的工作区目录校验类型与安全辅助函数（零 Cordis / DSH 运行时依赖）。
 */
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve as resolvePath } from 'node:path'
import type { HostRuntime } from './runtime/host-runtime.js'

export type WorkDirSource =
  | 'workspace-registry'
  | 'session-header'
  | 'agent-session-header'
  | 'session-query-header'
  | 'agent-workdir'
  | 'session-query-projection'
  | 'host-session-workdir'
  | 'client-cwd-hint'
  | 'default-directory'

export interface ResolvedWorkDir {
  dir: string
  source: WorkDirSource
}

const INTERNAL_DSH_SEGMENTS_RE =
  /(?:^|[\\/])\.dsh[\\/](?:sessions|storage|state|cache|logs|plugins|credentials|db|tmp)(?:[\\/]|$)/i

/** 判断候选路径是否指向内部存储/会话目录（拒绝把宿主私有目录暴露为工作区）。 */
export function isInternalDshDir(candidate: string): boolean {
  const trimmed = candidate.trim()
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
    // 忽略路径解析异常
  }
  return false
}

export type RuntimeLike = HostRuntime | { readonly runtime: HostRuntime }

function unwrapRuntime(input: RuntimeLike | undefined): HostRuntime | null {
  if (!input) return null
  return 'runtime' in input ? input.runtime : input
}

/** 经 HostRuntime 解析工作区目录（带来源诊断；与原 resolveSessionWorkDirDetailed 语义一致）。 */
export async function resolveWorkdirDetailed(
  input: RuntimeLike | undefined,
  sessionId?: string,
  clientCwd?: string,
): Promise<ResolvedWorkDir | null> {
  const runtime = unwrapRuntime(input)
  if (!runtime) return null
  if (runtime.workspace.resolveWorkdirDetailed) {
    return runtime.workspace.resolveWorkdirDetailed(sessionId, clientCwd)
  }
  const dir = await runtime.workspace.resolveWorkdir(sessionId, clientCwd)
  return dir ? { dir, source: clientCwd ? 'client-cwd-hint' : 'default-directory' } : null
}

/** 经 HostRuntime 安全读取会话标题。 */
export async function readSessionTitle(
  input: RuntimeLike | undefined,
  sessionId?: string,
): Promise<string | undefined> {
  const runtime = unwrapRuntime(input)
  if (!runtime?.workspace.readSessionTitle) return undefined
  try {
    return (await runtime.workspace.readSessionTitle(sessionId)) ?? undefined
  } catch {
    return undefined
  }
}

export const resolveSessionWorkDir = async (
  input: RuntimeLike | undefined,
  sessionId?: string,
  clientCwd?: string,
): Promise<string | null> => {
  const runtime = unwrapRuntime(input)
  return runtime ? runtime.workspace.resolveWorkdir(sessionId, clientCwd) : null
}

export const resolveSessionWorkDirDetailed = resolveWorkdirDetailed
export const readSessionTitleSafe = readSessionTitle
