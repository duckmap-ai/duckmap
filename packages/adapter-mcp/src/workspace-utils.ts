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
import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isUnsafeDefaultWorkdir, type WorkDirSource } from '@duckmap/core'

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

/**
 * 校验浏览器/前端请求头（`x-webgis-cwd` / `?cwd=`）携带的候选工作区目录：
 * - 拒绝非绝对路径、根目录、主目录、tmp 根、`~/.duckmap`、DSH 内部目录；
 * - 要求目录真实存在且为目录；
 * - 复核 `realpathSync` 不逃逸到不安全目录（防符号链接逃逸）。
 */
export function resolveSafeClientCwdHint(raw: string | null | undefined): string | null {
  const clean = normalizeSafeWorkdir(raw)
  if (!clean) return null
  try {
    if (!existsSync(clean) || !statSync(clean).isDirectory()) return null
    const real = realpathSync(clean)
    if (isUnsafeDefaultWorkdir(real)) return null
    return clean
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

export interface WorkspaceHintOptions {
  /** 是否在无 candidateDir 时也返回未绑定引导提示（供 webgis_get_state 使用，核心工具默认 false 以免刷屏）。 */
  includeUnboundGuidance?: boolean
  /** 当前会话已有图层数（用于在共享长驻宿主存在残留图层时顺带提示新建隔离画布）。 */
  layerCount?: number
}

/**
 * 构建未绑定工作区提示：
 * - 已推断出 `candidateDir`（Option A）：提示向用户确认 `<candidateDir>/maps/` 后调 `set_workdir`；
 * - 未推断出 `candidateDir` 且 `includeUnboundGuidance=true`（`webgis_get_state`）：引导已知项目目录的 Agent 主动绑定，
 *   若当前画布已有图层则同时提示新项目用 `create(activate=true, workdir=...)` 隔离画布。
 */
export function workspaceHintFor(
  workspace: WorkspaceHintView,
  opts?: WorkspaceHintOptions,
): string | undefined {
  if (workspace.dir !== null) return undefined
  if (workspace.candidateDir) {
    return `No workspace bound for this session. Ask the user to confirm saving maps and intermediate data to ${workspace.candidateDir}/maps/, then call webgis_session(action="set_workdir", workdir="${workspace.candidateDir}").`
  }
  if (!opts?.includeUnboundGuidance) return undefined
  const layerCount = typeof opts.layerCount === 'number' && opts.layerCount > 0 ? opts.layerCount : 0
  if (layerCount > 0) {
    return `No workspace bound for this session (host did not provide cwd or MCP roots), and this canvas already has ${layerCount} layer(s). If you are starting a new project/task and know its folder from host context, call webgis_session(action="create", activate=true, workdir="<abs_dir>") for an isolated canvas; to keep this canvas and bind its workspace, call webgis_session(action="set_workdir", workdir="<abs_dir>").`
  }
  return 'No workspace bound for this session (host did not provide cwd or MCP roots). If you already know the user\'s active project directory from host context, call webgis_session(action="set_workdir", workdir="<abs_dir>") to bind it (maps save to <dir>/maps/). Only bind a directory you are certain is the user\'s active project; never guess. Otherwise, stay unbound until a local file is loaded or the user specifies a folder.'
}

export interface SessionHintView {
  dir: string | null
  source: WorkDirSource | null
}

/** 共享持久连接宿主的条件式会话隔离提示（仅由 webgis_get_state / duckmap://state 暴露，与 workspaceHint 互斥）。 */
export function sessionHintFor(workspace: SessionHintView, layerCount: number): string | undefined {
  if (workspace.dir === null) return undefined
  const dir = workspace.dir
  if (workspace.source === 'session-explicit') {
    if (layerCount > 0) {
      return `This session is bound to ${dir} and already has ${layerCount} layer(s). If this is a new conversation, a new task, or a different project from ${dir}, do not add to this canvas: first call webgis_session(action="create", activate=true, workdir="<current_project_dir>") to isolate a fresh canvas. If you are continuing work on this canvas, ignore this hint.`
    }
    return `This session was explicitly bound to ${dir}, possibly from an earlier conversation. If the current project belongs to a different directory, call webgis_session(action="create", activate=true, workdir="<current_project_dir>") to isolate a fresh canvas instead of reusing this binding. If you are continuing work in ${dir}, ignore this hint.`
  }
  if (workspace.source === 'default-directory' && layerCount > 0) {
    return `This session is bound to ${dir} and already has ${layerCount} layer(s). If this is a new conversation, a new task, or a different project from ${dir}, do not add to this canvas: first call webgis_session(action="create", activate=true, workdir="<current_project_dir>") to isolate a fresh canvas. If you are continuing work on this canvas, ignore this hint.`
  }
  return undefined
}

export interface WorkdirRebindWarning {
  warningCode: 'WORKDIR_REBOUND_DIRTY_CANVAS'
  previousWorkdir: string
  existingLayerCount: number
  warning: string
}

/**
 * 检查 `set_workdir` 或 `resume(workdir=...)` 是否把一个「已有图层且原本绑定在另一目录」的会话改绑到了新目录。
 * 典型场景：全局长驻桌面 MCP 宿主从项目 A 切到项目 B 时复用了共享粘性会话。
 * 仅输出结构化预警，不阻断操作。
 */
export function buildWorkdirRebindWarning(
  previousDir: string | null | undefined,
  nextDir: string,
  existingLayerCount: number,
): WorkdirRebindWarning | undefined {
  const prev = typeof previousDir === 'string' ? previousDir.trim() : ''
  if (!prev || prev === nextDir || existingLayerCount <= 0) return undefined
  return {
    warningCode: 'WORKDIR_REBOUND_DIRTY_CANVAS',
    previousWorkdir: prev,
    existingLayerCount,
    warning: `Session was previously bound to a different workspace (${prev}) and already has ${existingLayerCount} layer(s). If you switched projects or started a new task, call webgis_session(action="create", activate=true, workdir="${nextDir}") for a clean isolated canvas.`,
  }
}
