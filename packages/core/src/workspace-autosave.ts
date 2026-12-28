/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Agent 工作空间自动轻量化保存引擎（`<workdir>/maps/<name>.dmap`）。
 *
 * v0.4 锁定规范（见 docs/specs/dmap-format-spec.md）：
 * 1. 统一输出目录：`<workdir>/maps/`（可通过 `DUCKMAP_OUTPUT_DIR` 覆盖）；
 * 2. 1 张地图 = 1 个可见 `.dmap` 文件：
 *    - 日志 sidecar 收纳到 `<workdir>/maps/.logs/<name>.messages.json`；
 *    - 无源内存大图层按策略 A 自动物化到 `<workdir>/maps/.data/<name>/<layer>.geojson`，
 *      `.dmap` 以相对路径 `./.data/...` 引用，保证重开 100% 不丢数据；
 * 3. 严格懒创建（防空文件垃圾）：空白画布不建文件；仅在 `state.layers.length > 0`
 *    （加载图层 / 绘要素 / SQL 上图 / 分析结果）时触发创建，不含仅切非默认底图；
 * 4. 命名与稳定性：首次创建按 `显式 mapName / 会话标题 → 主图层语义名 + 日期 → duckmap_YYYYMMDD_HHMM` 自动命名，
 *    绑定后持续原子覆写同一 `.dmap`；内联重命名同步原子改名 `.dmap`、`.logs` 与 `.data`；
 * 5. `.dmapkg` / `.rgispkg` 永远只读打开：导入后不绑定原压缩包路径，工作态修改自动保存为工作区 `.dmap`。
 */
import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import type { WorkspaceMapSummary } from '@duckmap/shared/dmap-project'
import { isDmapFileName } from '@duckmap/shared/dmap-project'
import { writeDmapProjectFile, type SavedDmapProject } from './dmap-project.js'
import { writeFileAtomic } from './fs-atomic.js'
import { legacySiblingMessagesSidecarPath, messagesSidecarPath, saveMessagesSidecar, type SessionMessageStore } from './messages/index.js'
import type { WebgisState } from './session-state.js'

export const WORKSPACE_MAPS_SUBDIR = 'maps'
export const WORKSPACE_HIDDEN_DATA_DIR = '.data'
export const WORKSPACE_HIDDEN_LOGS_DIR = '.logs'

export function isWorkspaceAutoSaveDisabled(): boolean {
  const raw = process.env.DUCKMAP_AUTOSAVE?.trim().toLowerCase()
  return raw === '0' || raw === 'false' || raw === 'no' || raw === 'off'
}

/** 解析工作空间地图输出目录：默认 `<workdir>/maps`，支持 `DUCKMAP_OUTPUT_DIR` 覆盖。 */
export function resolveWorkspaceMapsDir(workDir: string): string {
  const override = process.env.DUCKMAP_OUTPUT_DIR?.trim()
  if (override) {
    return isAbsolute(override) ? resolvePath(override) : resolvePath(workDir, override)
  }
  return join(resolvePath(workDir), WORKSPACE_MAPS_SUBDIR)
}

/** 计算文件相对工作区根目录的 POSIX 路径；不在工作区内时返回 null。 */
export function workspaceRelativePath(workDir: string, filePath: string): string | null {
  const rel = relative(resolvePath(workDir), resolvePath(filePath))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/')
}

/** 判断路径是否位于当前工作区 maps/ 输出目录内（仅该目录下的 .dmap 才是可覆写的工作区地图）。 */
export function isInsideWorkspaceMaps(workDir: string, filePath: string): boolean {
  const mapsDir = resolveWorkspaceMapsDir(workDir)
  const rel = relative(mapsDir, resolvePath(filePath))
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel))
}

/** 判断某状态是否满足自动保存懒创建门槛（严格要求存在至少 1 个图层，不含仅切换底图）。 */
export function hasAutoSaveableContent(state: Pick<WebgisState, 'layers'>): boolean {
  return Array.isArray(state.layers) && state.layers.length > 0
}

export function sanitizeWorkspaceMapName(raw: string, fallback = 'duckmap'): string {
  const cleaned = raw
    .trim()
    .replace(/\.(dmapkg|dmap|rgispkg|rgisx|rgis|duckmap\.zip|duckmap)$/i, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/[\s_-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 72)
  return cleaned || fallback
}

function formatDateStamp(now = new Date()): { ymd: string; hm: string } {
  const pad = (n: number) => String(n).padStart(2, '0')
  const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const hm = `${pad(now.getHours())}${pad(now.getMinutes())}`
  return { ymd, hm }
}

function dedupeFileName(baseStem: string, existingLower: Set<string>): string {
  const clean = sanitizeWorkspaceMapName(baseStem, 'duckmap')
  if (!existingLower.has(`${clean.toLowerCase()}.dmap`)) return clean
  for (let i = 2; i < 1000; i++) {
    const candidate = `${clean}-${i}`
    if (!existingLower.has(`${candidate.toLowerCase()}.dmap`)) return candidate
  }
  return `${clean}-${Date.now()}`
}

/**
 * 为尚未绑定 `.dmap` 文件的会话自动生成确定性语义文件名（不含 `.dmap` 后缀）。
 * 优先级：显式 `state.mapName` → 会话标题 → 主图层名称 + 日期 → `duckmap_YYYYMMDD_HHMM`。
 */
export function pickAutoMapName(
  state: Pick<WebgisState, 'mapName' | 'layers'>,
  existingFileNames: Iterable<string> = [],
  opts: { sessionTitle?: string; now?: Date } = {},
): string {
  const existingLower = new Set<string>()
  for (const name of existingFileNames) existingLower.add(name.toLowerCase())

  const { ymd, hm } = formatDateStamp(opts.now)

  const explicit = state.mapName?.trim()
  if (explicit && explicit !== '未保存地图' && explicit !== 'Untitled Map') {
    return dedupeFileName(explicit, existingLower)
  }

  const title = opts.sessionTitle?.trim()
  if (title) {
    return dedupeFileName(title, existingLower)
  }

  const primaryLayer = state.layers[0]?.name?.trim()
  if (primaryLayer) {
    const stem = sanitizeWorkspaceMapName(primaryLayer, '')
    if (stem) return dedupeFileName(`${stem}_${ymd}`, existingLower)
  }

  return dedupeFileName(`duckmap_${ymd}_${hm}`, existingLower)
}

/** 扫描 `<workdir>/maps/` 下所有可见 `.dmap` 地图（按最近更新时间倒序，忽略隐藏目录 `.logs` / `.data`）。 */
export async function listWorkspaceMaps(
  workDir: string,
  activeProjectPath?: string | null,
): Promise<WorkspaceMapSummary[]> {
  const mapsDir = resolveWorkspaceMapsDir(workDir)
  if (!existsSync(mapsDir)) return []
  let entries: string[]
  try {
    entries = await readdir(mapsDir)
  } catch {
    return []
  }
  const activeResolved = activeProjectPath ? resolvePath(activeProjectPath) : null
  const out: WorkspaceMapSummary[] = []
  for (const fileName of entries) {
    if (fileName.startsWith('.')) continue
    if (!isDmapFileName(fileName)) continue
    const fullPath = join(mapsDir, fileName)
    try {
      const info = await stat(fullPath)
      if (!info.isFile()) continue
      const rel = relative(resolvePath(workDir), fullPath).replace(/\\/g, '/')
      out.push({
        name: fileName.replace(/\.dmap$/i, ''),
        fileName,
        path: fullPath,
        relativePath: rel,
        bytes: info.size,
        updatedAt: info.mtimeMs,
        ...(activeResolved && resolvePath(fullPath) === activeResolved ? { active: true } : {}),
      })
    } catch {
      // 忽略并发删除的文件
    }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

/** 将当前打开/导入的地图工程绑定到工作区后的结果（供 load/import 路由与工具返回给前端）。 */
export interface BindProjectToWorkspaceResult {
  ok: true
  saved: boolean
  workDir: string | null
  reason?: 'saved' | 'disabled' | 'no-layers' | 'no-workspace' | 'conflict' | 'error'
  code?: string
  projectPath?: string | null
  relativePath?: string
  mapName?: string | null
  autoSave?: import('@duckmap/shared/dmap-project').WorkspaceAutoSaveState | null
  externalPath?: string
  error?: string
}

export interface AutoSaveWorkspaceMapOptions {
  workDir: string
  sessionId?: string
  sessionTitle?: string
  messages?: SessionMessageStore
  baseTileUrl?: string
  now?: Date
  /** 仅当自动保存由外部用户操作显式强制覆写时为 true；默认 false 启用跨进程乐观锁。 */
  forceOverwrite?: boolean
}

export interface AutoSaveWorkspaceMapResult {
  saved: boolean
  reason?: 'disabled' | 'no-layers' | 'no-workspace' | 'conflict' | 'error'
  code?: string
  /** 实际解析到的工作区目录（无工作区时为 null；供路由/前端区分“未绑定工作区”与保存失败）。 */
  workDir?: string | null
  /** 外部来源文件路径（若打开自工作区外部，仅作来源说明）。 */
  externalPath?: string
  projectPath?: string
  relativePath?: string
  mapName?: string
  bytes?: number
  layerCount?: number
  savedProject?: SavedDmapProject
  error?: string
}

/** 读取已落盘 `.dmap` 文件的 `(mtimeMs, size)` 作为跨进程防静默覆写基线。 */
export async function readProjectFileBaseline(
  filePath: string,
): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return null
    return { mtimeMs: info.mtimeMs, size: info.size }
  } catch {
    return null
  }
}

/** 将磁盘基线同步写入会话状态。 */
export function setProjectFileBaseline(
  state: WebgisState,
  baseline: { mtimeMs: number; size: number } | null,
): void {
  state.projectFileMtimeMs = baseline ? baseline.mtimeMs : null
  state.projectFileSize = baseline ? baseline.size : null
}

/**
 * 将会话状态自动轻量化保存到 `<workdir>/maps/<name>.dmap`（策略 A：无源内存大图层自动物化到 `.data/<name>/`）。
 * 严格遵循懒创建规则：`state.layers.length === 0` 时不创建任何文件。
 */
export async function autoSaveWorkspaceMap(
  state: WebgisState,
  opts: AutoSaveWorkspaceMapOptions,
): Promise<AutoSaveWorkspaceMapResult> {
  if (isWorkspaceAutoSaveDisabled()) {
    return { saved: false, reason: 'disabled' }
  }
  if (!hasAutoSaveableContent(state)) {
    return { saved: false, reason: 'no-layers' }
  }

  const workDir = resolvePath(opts.workDir)
  const mapsDir = resolveWorkspaceMapsDir(workDir)

  try {
    await mkdir(mapsDir, { recursive: true })

    let targetPath: string
    let mapStem: string
    const boundPath = state.projectPath && isDmapFileName(state.projectPath)
      ? resolvePath(state.projectPath)
      : null
    const boundRel = boundPath ? relative(mapsDir, boundPath) : ''
    const boundInsideCurrentWorkspace = boundPath !== null
      && boundRel !== ''
      && !boundRel.startsWith('..')
      && !isAbsolute(boundRel)

    if (boundPath && boundInsideCurrentWorkspace) {
      targetPath = boundPath
      mapStem = basename(targetPath).replace(/\.dmap$/i, '') || sanitizeWorkspaceMapName(state.mapName ?? '', 'duckmap')
    } else {
      // 未绑定或绑定的 .dmap 位于其他工作区（如切换 DSH 工作区 / 恢复跨工作区会话）时，
      // 始终在当前工作区 `<workdir>/maps/` 下新建绑定的 .dmap，避免自动保存落到旧工作区。
      const existing = existsSync(mapsDir) ? await readdir(mapsDir).catch(() => [] as string[]) : []
      mapStem = pickAutoMapName(state, existing, { sessionTitle: opts.sessionTitle, now: opts.now })
      targetPath = join(mapsDir, `${mapStem}.dmap`)
    }

    const relativePath = relative(workDir, targetPath).replace(/\\/g, '/')

    // 跨进程防静默覆写乐观锁：仅当覆写既有绑定文件且已记录基线时，精确比对 (mtimeMs, size)。
    // 目标文件已被外部删除（baseline 返回 null）时允许重建；文件发生变化则绝不静默覆盖。
    if (
      boundPath
      && boundInsideCurrentWorkspace
      && !opts.forceOverwrite
      && typeof state.projectFileMtimeMs === 'number'
      && typeof state.projectFileSize === 'number'
    ) {
      const currentDisk = await readProjectFileBaseline(targetPath)
      if (
        currentDisk
        && (currentDisk.mtimeMs !== state.projectFileMtimeMs || currentDisk.size !== state.projectFileSize)
      ) {
        const msg = `地图文件 ${relativePath} 已被其他进程或外部编辑器修改，已暂停自动保存以防覆写；请重新打开或另存为新地图`
        state.autoSave = {
          status: 'error',
          error: msg,
          relativePath,
          conflict: true,
          ...(state.autoSave?.updatedAt ? { updatedAt: state.autoSave.updatedAt } : {}),
        }
        return {
          saved: false,
          reason: 'conflict',
          code: 'PROJECT_FILE_CONFLICT',
          workDir,
          projectPath: targetPath,
          relativePath,
          mapName: mapStem,
          error: msg,
        }
      }
    }

    state.autoSave = {
      status: 'saving',
      relativePath,
      ...(state.autoSave?.updatedAt ? { updatedAt: state.autoSave.updatedAt } : {}),
    }

    const materializeMemoryDir = join(dirname(targetPath), WORKSPACE_HIDDEN_DATA_DIR, mapStem)
    const exportViewport = state.viewport
      ? { lng: state.viewport.center[0], lat: state.viewport.center[1], zoom: state.viewport.zoom }
      : undefined

    const saved = await writeDmapProjectFile(
      {
        layers: state.layers,
        navigate: state.navigate,
        layerGroups: state.layerGroups,
        basemap: state.basemap,
        projectDocState: state.projectDocState,
      },
      targetPath,
      {
        mode: 'dmap',
        projectName: mapStem,
        baseDir: dirname(targetPath),
        materializeMemoryDir,
        ...(exportViewport ? { viewport: exportViewport } : {}),
        ...(state.basemap ? { basemap: state.basemap } : {}),
        ...(opts.baseTileUrl ? { baseTileUrl: opts.baseTileUrl } : {}),
        ...(opts.sessionId ? { session: { id: opts.sessionId, ...(opts.sessionTitle ? { name: opts.sessionTitle } : {}) } } : {}),
      },
    )

    if (opts.messages) {
      await saveMessagesSidecar(opts.messages, opts.sessionId, targetPath, { projectName: mapStem }).catch(() => {})
    }

    const nextBaseline = await readProjectFileBaseline(targetPath)
    setProjectFileBaseline(state, nextBaseline)
    state.projectPath = targetPath
    state.projectFormat = 'dmap'
    state.mapName = mapStem
    state.autoSave = {
      status: 'saved',
      updatedAt: Date.now(),
      relativePath,
    }

    return {
      saved: true,
      workDir,
      projectPath: targetPath,
      relativePath,
      mapName: mapStem,
      bytes: saved.bytes,
      layerCount: saved.layerCount,
      savedProject: saved,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const externalPath = state.autoSave?.externalPath
      ?? (state.projectPath && isDmapFileName(state.projectPath) && !isInsideWorkspaceMaps(workDir, state.projectPath)
        ? resolvePath(state.projectPath)
        : undefined)
    if (state.projectPath && isDmapFileName(state.projectPath) && !isInsideWorkspaceMaps(workDir, state.projectPath)) {
      state.projectPath = null
      state.projectFormat = null
    }
    state.autoSave = {
      status: 'error',
      error: msg,
      ...(state.autoSave?.relativePath ? { relativePath: state.autoSave.relativePath } : {}),
      ...(state.autoSave?.updatedAt ? { updatedAt: state.autoSave.updatedAt } : {}),
      ...(externalPath ? { externalPath } : {}),
    }
    return { saved: false, reason: 'error', workDir, error: msg, ...(externalPath ? { externalPath } : {}) }
  }
}

export interface RenameWorkspaceMapResult {
  ok: boolean
  mapName: string
  projectPath: string
  relativePath: string
}

/**
 * 原子重命名当前绑定的工作区 `.dmap` 文件，并同步迁移隐藏日志 `.logs/<stem>.messages.json`
 * 与策略 A 隐藏数据目录 `.data/<stem>/`（自动更新图层 `sourcePath` 与 `.dmap` 内相对引用）。
 */
export async function renameWorkspaceMap(
  state: WebgisState,
  workDir: string,
  newRawName: string,
  opts: { sessionId?: string; messages?: SessionMessageStore } = {},
): Promise<RenameWorkspaceMapResult> {
  const cleanName = sanitizeWorkspaceMapName(newRawName, '')
  if (!cleanName) throw new Error('地图名称不能为空')

  const absWorkDir = resolvePath(workDir)
  const mapsDir = resolveWorkspaceMapsDir(absWorkDir)

  // 仅允许重命名当前工作区 maps/ 内已落盘的 .dmap：
  // - 空白画布尚未落盘：仅更新内存名称，保持严格懒创建原则；
  // - 外部文件（工作区外，或 .dmapkg 只读包）：绝不改名/移动用户原文件，只更新内存 mapName。
  const boundPath = state.projectPath && isDmapFileName(state.projectPath)
    ? resolvePath(state.projectPath)
    : null
  const boundInsideMaps = boundPath !== null && isInsideWorkspaceMaps(absWorkDir, boundPath)
  if (!boundPath || !boundInsideMaps || !existsSync(boundPath)) {
    state.mapName = cleanName
    if (boundPath && !boundInsideMaps) {
      state.projectPath = null
      state.projectFormat = null
    }
    if (hasAutoSaveableContent(state)) {
      state.autoSave = {
        status: 'unsaved',
        ...(state.autoSave?.externalPath ? { externalPath: state.autoSave.externalPath } : {}),
      }
    }
    const expectedPath = join(mapsDir, `${cleanName}.dmap`)
    return {
      ok: true,
      mapName: cleanName,
      projectPath: expectedPath,
      relativePath: relative(absWorkDir, expectedPath).replace(/\\/g, '/'),
    }
  }

  const oldPath = boundPath
  const parentDir = dirname(oldPath)
  const oldStem = basename(oldPath).replace(/\.dmap$/i, '')
  const newPath = join(parentDir, `${cleanName}.dmap`)

  if (oldPath === newPath) {
    state.mapName = cleanName
    return {
      ok: true,
      mapName: cleanName,
      projectPath: newPath,
      relativePath: relative(absWorkDir, newPath).replace(/\\/g, '/'),
    }
  }
  if (existsSync(newPath)) {
    throw new Error(`工作区已存在同名地图：${cleanName}.dmap`)
  }

  // 1. 重命名策略 A 隐藏数据目录（若存在）
  const oldDataDir = join(parentDir, WORKSPACE_HIDDEN_DATA_DIR, oldStem)
  const newDataDir = join(parentDir, WORKSPACE_HIDDEN_DATA_DIR, cleanName)
  let movedDataDir = false
  if (existsSync(oldDataDir)) {
    await mkdir(dirname(newDataDir), { recursive: true })
    await rename(oldDataDir, newDataDir)
    movedDataDir = true
    for (const layer of state.layers) {
      if (layer.sourcePath && resolvePath(layer.sourcePath).startsWith(`${resolvePath(oldDataDir)}`)) {
        const sub = relative(oldDataDir, layer.sourcePath)
        layer.sourcePath = join(newDataDir, sub)
      }
    }
  }

  // 2. 重命名 `.dmap` 主文件，并同步更新内含 projectName / name / ./.data/<oldStem>/ 相对引用
  try {
    const rawText = await readFile(oldPath, 'utf8')
    const doc = JSON.parse(rawText) as Record<string, unknown>
    doc.name = cleanName
    const meta = (doc.metadata as { duckmap?: Record<string, unknown> } | undefined)?.duckmap
    if (meta && typeof meta === 'object') {
      meta.projectName = cleanName
    }
    let nextJson = JSON.stringify(doc, null, 2)
    if (movedDataDir) {
      const oldPrefix = `./${WORKSPACE_HIDDEN_DATA_DIR}/${oldStem}/`
      const newPrefix = `./${WORKSPACE_HIDDEN_DATA_DIR}/${cleanName}/`
      nextJson = nextJson.split(oldPrefix).join(newPrefix)
    }
    await writeFileAtomic(newPath, nextJson)
    await rm(oldPath, { force: true }).catch(() => {})
  } catch {
    // 回退为直接文件重命名
    await rename(oldPath, newPath)
  }

  // 3. 重命名隐藏日志 sidecar
  const oldSidecar = messagesSidecarPath(oldPath)
  const newSidecar = messagesSidecarPath(newPath)
  if (oldSidecar && newSidecar && existsSync(oldSidecar)) {
    await mkdir(dirname(newSidecar), { recursive: true })
    await rename(oldSidecar, newSidecar).catch(() => {})
  } else if (opts.messages) {
    await saveMessagesSidecar(opts.messages, opts.sessionId, newPath, { projectName: cleanName }).catch(() => {})
  }

  const relativePath = relative(absWorkDir, newPath).replace(/\\/g, '/')
  setProjectFileBaseline(state, await readProjectFileBaseline(newPath))
  state.projectPath = newPath
  state.projectFormat = 'dmap'
  state.mapName = cleanName
  state.autoSave = {
    status: 'saved',
    updatedAt: Date.now(),
    relativePath,
  }

  return {
    ok: true,
    mapName: cleanName,
    projectPath: newPath,
    relativePath,
  }
}


export interface DeleteWorkspaceMapFilesResult {
  /** 是否实际删除了主 `.dmap` 文件（文件原本已不存在时为 false）。 */
  deleted: boolean
}

/**
 * 删除工作区地图主文件及其自有隐藏附属产物：
 * - `<stem>.dmap`
 * - `.logs/<stem>.messages.json`
 * - 旧版同级 `<stem>.dmap.logs/`
 * - `.data/<stem>/`（策略 A 无源大图层物化目录）
 *
 * 调用方必须先完成工作区 maps/ 边界校验；本函数绝不触碰任何外部数据源或外部原始地图文件。
 */
export async function deleteWorkspaceMapFiles(dmapPath: string): Promise<DeleteWorkspaceMapFilesResult> {
  const absPath = resolvePath(dmapPath)
  const parentDir = dirname(absPath)
  const stem = basename(absPath).replace(/\.dmap$/i, '') || 'map'
  let deleted = false

  try {
    const info = await lstat(absPath)
    if (info.isDirectory()) throw new Error('地图路径不是文件')
    await rm(absPath, { force: true })
    deleted = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  const hiddenSidecar = messagesSidecarPath(absPath)
  if (hiddenSidecar) {
    await rm(hiddenSidecar, { force: true }).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    })
  }

  const legacySidecar = legacySiblingMessagesSidecarPath(absPath)
  if (legacySidecar) {
    await rm(dirname(legacySidecar), { recursive: true, force: true }).catch(() => {})
  }

  const dataDir = join(parentDir, WORKSPACE_HIDDEN_DATA_DIR, stem)
  await rm(dataDir, { recursive: true, force: true }).catch(() => {})

  // 清理空的隐藏目录，保持 1 张地图 = 1 个可见 .dmap 文件
  for (const hiddenDir of [
    join(parentDir, WORKSPACE_HIDDEN_LOGS_DIR),
    join(parentDir, WORKSPACE_HIDDEN_DATA_DIR),
  ]) {
    try {
      if ((await readdir(hiddenDir)).length === 0) await rmdir(hiddenDir)
    } catch {
      // 目录不存在或仍有其他地图的附属文件：忽略
    }
  }

  return { deleted }
}
