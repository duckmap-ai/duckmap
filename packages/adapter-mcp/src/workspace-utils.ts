/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 会话工作区纯函数工具（in-process MCP 与共享本地守护进程共用）：
 * - 安全目录归一化与 Option A 候选目录推断；
 * - 显式工作区参数校验；
 * - 未绑定工作区提示文案。
 */
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isUnsafeDefaultWorkdir } from '@duckmap/core'

/** 核心工具参数中可能携带本地数据文件路径的字段（Option A 候选工作区推断用）。 */
export const CANDIDATE_PATH_ARG_KEYS = ['path', 'filePath', 'file', 'sourcePath', 'inputPath', 'url', 'source'] as const

export function normalizeSafeWorkdir(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) return null
  if (isUnsafeDefaultWorkdir(trimmed)) return null
  try {
    return resolve(trimmed)
  } catch {
    return null
  }
}

/** 从未绑定会话加载的本地文件路径推断候选工作区目录（Option A；绝不创建目录）。 */
export function deriveCandidateWorkdir(filePath: string): string | null {
  let raw = typeof filePath === 'string' ? filePath.trim() : ''
  if (!raw) return null
  if (/^file:\/\//i.test(raw)) {
    try {
      raw = fileURLToPath(raw)
    } catch {
      return null
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    return null
  }
  if (raw === '~') return null
  if (raw.startsWith('~/') || raw.startsWith('~\\')) raw = join(homedir(), raw.slice(2))
  if (!isAbsolute(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) return null
  try {
    const resolvedFile = resolve(raw)
    if (!existsSync(resolvedFile)) return null
    const parentDir = dirname(resolvedFile)
    if (!parentDir || !existsSync(parentDir) || !statSync(parentDir).isDirectory()) return null
    if (isUnsafeDefaultWorkdir(parentDir)) return null
    return resolve(parentDir)
  } catch {
    return null
  }
}

export type WorkdirValidation =
  | { ok: true; dir: string }
  | { ok: false; message: string }

export function validateRequestedWorkdir(raw: unknown): WorkdirValidation {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, message: 'workdir is required and must be an absolute directory path.' }
  }
  const trimmed = raw.trim()
  if (!isAbsolute(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return { ok: false, message: `workdir must be an absolute directory path: "${trimmed}"` }
  }
  let resolvedDir: string
  try {
    resolvedDir = resolve(trimmed)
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

export interface WorkspaceHintView {
  dir: string | null
  candidateDir: string | null
}

/** 构建 Option A 未绑定工作区提示（仅当会话未绑定且已推断出候选目录时返回）。 */
export function workspaceHintFor(workspace: WorkspaceHintView): string | undefined {
  if (workspace.dir !== null || !workspace.candidateDir) return undefined
  return `No workspace bound for this session. Ask the user to confirm saving maps and intermediate data to ${workspace.candidateDir}/maps/, then call webgis_session(action="set_workdir", workdir="${workspace.candidateDir}").`
}
