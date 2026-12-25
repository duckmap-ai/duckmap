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
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, parse as parsePath, relative, resolve as resolvePath } from 'node:path'
import type { HostRuntime } from './runtime/host-runtime.js'

export type WorkDirSource =
  | 'workspace-registry'
  | 'session-header'
  | 'agent-session-header'
  | 'session-query-header'
  | 'agent-workdir'
  | 'session-query-projection'
  | 'session-explicit'
  | 'host-session-workdir'
  | 'mcp-roots'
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

/**
 * 判断候选路径是否是不安全的“默认工作区”：
 * - 空字符串 / 相对路径；
 * - 文件系统根目录（`/`、Windows 盘符根如 `C:\`）；
 * - OS 临时目录根（`/tmp`、`/private/tmp`、`/var/tmp`、`/private/var/tmp`、`tmpdir()`；仅精确匹配，允许其子目录）；
 * - 用户主目录本身（`resolve(candidate) === resolve(homedir())`）；
 * - `~/.duckmap` 及其任意子目录；
 * - DSH 内部目录（`isInternalDshDir`）。
 *
 * 这些目录绝不能作为未绑定会话的隐式工作区，避免 GUI 宿主把地图/中间数据写进 `/`、`~` 或内部状态目录。
 */
export function isUnsafeDefaultWorkdir(candidate: string): boolean {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : ''
  if (!trimmed) return true
  if (!isAbsolute(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) return true
  // Windows 盘符根（如 `C:\` / `C:/` / `C:`）；在 POSIX 主机上同样应被识别为不安全。
  if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) return true
  let resolved: string
  try {
    resolved = resolvePath(trimmed)
  } catch {
    return true
  }
  if (resolved === parsePath(resolved).root) return true
  // OS 临时目录根（仅精确匹配）：如 macOS Gemini Desktop 会以 `/private/tmp` 作为默认 cwd；
  // 但子目录（如 `/tmp/my-project`、mkdtempSync() 目录）仍是合法工作区，不得拒绝。
  const tempRoots = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']
  try {
    tempRoots.push(tmpdir())
  } catch {
    // 忽略 tmpdir() 异常
  }
  for (const tempRoot of tempRoots) {
    if (resolved === resolvePath(tempRoot)) return true
  }
  const home = resolvePath(homedir())
  if (resolved === home) return true
  const duckmapHome = resolvePath(home, '.duckmap')
  if (resolved === duckmapHome) return true
  const relToDuckmap = relative(duckmapHome, resolved)
  if (relToDuckmap && !relToDuckmap.startsWith('..') && !isAbsolute(relToDuckmap)) return true
  if (isInternalDshDir(trimmed) || isInternalDshDir(resolved)) return true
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
