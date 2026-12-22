/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 会话级 `.dmap` 自动快照管理（脱水休眠 & 进程退出前落盘 & 冷启动恢复）。
 *
 * 合规与体积边界：
 * - 落盘目录：`~/.duckmap/sessions/<sanitized-sessionId>.dmap`（基于 `dataDir`）；
 * - 大图层（GeoParquet / 本地文件 / 数据库）仅存路径或 SQL 引用，小内存图层内联；
 * - 单会话快照封顶 5MB：若超限自动剔除体积最大的纯内存图层内联数据以保底骨架；
 * - 滚动清理：默认仅保留最近 7 天且最多 30 份快照；
 * - 合规硬锁：开启 Air-Gapped 模式或 `DUCKMAP_DISABLE_SNAPSHOTS=1` 时严禁自动落盘。
 */
import { existsSync } from 'node:fs'
import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  parseDmapProjectFromPath,
  serializeDmapProject,
  type DmapStateSlice,
  type ParsedDmapProject,
} from './dmap-project.js'
import { writeFileAtomic } from './fs-atomic.js'
import type { WebgisState } from './session-state.js'

export const DEFAULT_SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024
export const DEFAULT_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_SNAPSHOT_MAX_COUNT = 30

export interface SessionSnapshotOptions {
  maxBytes?: number
  maxAgeMs?: number
  maxCount?: number
  airGapped?: boolean
  saveEmpty?: boolean
}

export interface SessionSnapshotMeta {
  sessionId: string
  fileName: string
  path: string
  bytes: number
  updatedAt: number
}

export interface SaveSessionSnapshotResult {
  saved: boolean
  path?: string
  bytes?: number
  layerCount?: number
  truncated?: boolean
  reason?: 'air-gapped' | 'disabled' | 'empty' | 'error'
}

export function sanitizeSnapshotSessionId(sessionId: string): string {
  const cleaned = sessionId.trim().replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '')
  return (cleaned || 'session').slice(0, 100)
}

export function getSessionSnapshotsDir(dataDir: string): string {
  return join(dataDir, 'sessions')
}

export function getSessionSnapshotPath(dataDir: string, sessionId: string): string {
  return join(getSessionSnapshotsDir(dataDir), `${sanitizeSnapshotSessionId(sessionId)}.dmap`)
}

export function isSnapshotsDisabled(opts?: { airGapped?: boolean }): boolean {
  if (opts?.airGapped === true) return true
  const raw = process.env.DUCKMAP_DISABLE_SNAPSHOTS?.trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true
  const ag = process.env.DUCKMAP_AIR_GAPPED?.trim().toLowerCase()
  if (ag === '1' || ag === 'true' || ag === 'yes' || ag === 'on') return true
  return false
}

function hasSnapshotContent(state: Pick<WebgisState, 'layers' | 'dataset' | 'basemap' | 'mapName' | 'layerGroups'>): boolean {
  return (
    state.layers.length > 0
    || Boolean(state.dataset)
    || Boolean(state.basemap)
    || Boolean(state.mapName)
    || state.layerGroups.length > 0
  )
}

function buildDmapSlice(state: WebgisState, layersOverride?: WebgisState['layers']): DmapStateSlice {
  return {
    layers: layersOverride ?? state.layers,
    navigate: state.navigate,
    layerGroups: state.layerGroups,
    basemap: state.basemap,
    projectDocState: state.projectDocState,
  }
}

function estimateLayerMemorySize(layer: WebgisState['layers'][number]): number {
  if (layer.mode === 'tile') return 0
  if (layer.sourcePath || layer.duckTable) return 0
  try {
    return Buffer.byteLength(JSON.stringify(layer.geojson ?? {}), 'utf8')
  } catch {
    return 0
  }
}

/** 将会话状态保存为轻量 `.dmap` 快照，并执行 7 天 / 30 份滚动清理。 */
export async function saveSessionSnapshot(
  dataDir: string,
  sessionId: string,
  state: WebgisState,
  opts: SessionSnapshotOptions = {},
): Promise<SaveSessionSnapshotResult> {
  if (opts.airGapped === true || process.env.DUCKMAP_AIR_GAPPED === '1') {
    return { saved: false, reason: 'air-gapped' }
  }
  if (isSnapshotsDisabled(opts)) {
    return { saved: false, reason: 'disabled' }
  }
  if (!opts.saveEmpty && !hasSnapshotContent(state)) {
    return { saved: false, reason: 'empty' }
  }

  const maxBytes = opts.maxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES
  const projectName = state.mapName?.trim() || sessionId
  const targetPath = getSessionSnapshotPath(dataDir, sessionId)
  const baseDir = getSessionSnapshotsDir(dataDir)
  const exportViewport = state.viewport
    ? { lng: state.viewport.center[0], lat: state.viewport.center[1], zoom: state.viewport.zoom }
    : undefined

  try {
    let serialized = await serializeDmapProject(buildDmapSlice(state), {
      mode: 'dmap',
      projectName,
      baseDir,
      viewport: exportViewport,
      basemap: state.basemap,
    })
    let truncated = false
    let byteLen = Buffer.byteLength(serialized.dmapJson, 'utf8')

    // 单会话 5MB 体积封顶：优先剥离最大的纯内存临时图层，保留文件路径引用图层与地图骨架
    if (byteLen > maxBytes && state.layers.length > 0) {
      truncated = true
      const inlineRanked = state.layers
        .map((l) => ({ id: l.id, bytes: estimateLayerMemorySize(l) }))
        .filter((x) => x.bytes > 0)
        .sort((a, b) => b.bytes - a.bytes)
      const dropped = new Set<string>()
      for (const item of inlineRanked) {
        dropped.add(item.id)
        const trimmedLayers = state.layers.filter((l) => !dropped.has(l.id))
        serialized = await serializeDmapProject(buildDmapSlice(state, trimmedLayers), {
          mode: 'dmap',
          projectName,
          baseDir,
          viewport: exportViewport,
          basemap: state.basemap,
        })
        byteLen = Buffer.byteLength(serialized.dmapJson, 'utf8')
        if (byteLen <= maxBytes) break
      }
      if (byteLen > maxBytes) {
        serialized = await serializeDmapProject(buildDmapSlice(state, []), {
          mode: 'dmap',
          projectName,
          baseDir,
          viewport: exportViewport,
          basemap: state.basemap,
        })
        byteLen = Buffer.byteLength(serialized.dmapJson, 'utf8')
      }
    }

    await writeFileAtomic(targetPath, serialized.dmapJson)
    await pruneSessionSnapshots(dataDir, {
      maxAgeMs: opts.maxAgeMs ?? DEFAULT_SNAPSHOT_MAX_AGE_MS,
      maxCount: opts.maxCount ?? DEFAULT_SNAPSHOT_MAX_COUNT,
    }).catch(() => {})

    return {
      saved: true,
      path: targetPath,
      bytes: byteLen,
      layerCount: serialized.layerCount,
      truncated,
    }
  } catch {
    return { saved: false, reason: 'error' }
  }
}

/** 列出当前 dataDir 下可恢复的会话快照（按更新时间倒序）。 */
export async function listSessionSnapshots(dataDir: string): Promise<SessionSnapshotMeta[]> {
  const dir = getSessionSnapshotsDir(dataDir)
  if (!existsSync(dir)) return []
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  const out: SessionSnapshotMeta[] = []
  for (const fileName of entries) {
    if (!fileName.endsWith('.dmap')) continue
    const fullPath = join(dir, fileName)
    try {
      const st = await stat(fullPath)
      if (!st.isFile()) continue
      out.push({
        sessionId: fileName.slice(0, -'.dmap'.length),
        fileName,
        path: fullPath,
        bytes: st.size,
        updatedAt: st.mtimeMs,
      })
    } catch {
      // ignore vanished files
    }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

/** 滚动清理过期（> maxAgeMs）或超量（> maxCount）的历史会话快照。 */
export async function pruneSessionSnapshots(
  dataDir: string,
  opts: { maxAgeMs?: number; maxCount?: number; nowMs?: number } = {},
): Promise<string[]> {
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_SNAPSHOT_MAX_AGE_MS
  const maxCount = opts.maxCount ?? DEFAULT_SNAPSHOT_MAX_COUNT
  const now = opts.nowMs ?? Date.now()
  const list = await listSessionSnapshots(dataDir)
  const removed: string[] = []
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!
    const expired = maxAgeMs > 0 && now - item.updatedAt > maxAgeMs
    const overflow = maxCount > 0 && i >= maxCount
    if (expired || overflow) {
      await rm(item.path, { force: true }).catch(() => {})
      removed.push(item.sessionId)
    }
  }
  return removed
}

/** 从磁盘读取指定会话的 `.dmap` 快照。 */
export async function loadSessionSnapshot(
  dataDir: string,
  sessionId: string,
): Promise<{ parsed: ParsedDmapProject; path: string } | null> {
  const filePath = getSessionSnapshotPath(dataDir, sessionId)
  if (!existsSync(filePath)) return null
  const parsed = await parseDmapProjectFromPath(filePath)
  return { parsed, path: filePath }
}

/** 删除指定会话的磁盘快照。 */
export async function deleteSessionSnapshot(dataDir: string, sessionId: string): Promise<boolean> {
  const filePath = getSessionSnapshotPath(dataDir, sessionId)
  if (!existsSync(filePath)) return false
  await rm(filePath, { force: true }).catch(() => {})
  return true
}
