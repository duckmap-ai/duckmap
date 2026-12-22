/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 能力感知的三级文件保存适配器（save-adapter.ts）。
 * 解决独立桌面浏览器与 Agent/Harness 内嵌 WebView/iframe 在文件导出上的差异：
 * - Tier 1 (`picker`)：桌面浏览器安全上下文优先使用原生 `showSaveFilePicker`；
 * - Tier 2 (`workspace-save`)：内嵌浏览器禁用 Picker 或下载受限时，优先走后端直写本机工作区；
 * - Tier 3 (`blob-download`)：经典 `Blob + <a download>` 兜底。
 */
import type { SurfaceProfile } from './bridge/surface-profile.js'

export type SaveStrategyTier = 'picker' | 'workspace-save' | 'blob-download'

export interface SavePickerFileType {
  description: string
  accept: Record<string, string[]>
}

export interface SaveStrategyInput {
  canFileSystemPicker: boolean
  hasWorkspaceSave: boolean
}

/** 纯函数策略排序：确定当前承载形态下的最优保存路径顺序。 */
export function resolveSaveTierOrder(input: SaveStrategyInput): SaveStrategyTier[] {
  if (input.canFileSystemPicker) {
    return input.hasWorkspaceSave
      ? ['picker', 'workspace-save', 'blob-download']
      : ['picker', 'blob-download']
  }
  return input.hasWorkspaceSave
    ? ['workspace-save', 'blob-download']
    : ['blob-download']
}

export interface SaveExportBlobOptions {
  blob: Blob
  suggestedName: string
  pickerTypes?: SavePickerFileType[]
  surface?: SurfaceProfile
  /** Tier 2 后端直写回调（内嵌 WebView 跳过 Picker 时优先调用，返回落盘路径）。 */
  onWorkspaceSave?: () => Promise<{ ok: boolean; path?: string; message?: string }>
}

export interface SaveExportBlobResult {
  ok: boolean
  aborted?: boolean
  tier: SaveStrategyTier
  savedPath?: string
  message?: string
}

type SaveFilePickerFn = (opts: {
  suggestedName?: string
  types?: SavePickerFileType[]
}) => Promise<{
  createWritable: () => Promise<{
    write: (data: Blob) => Promise<void>
    close: () => Promise<void>
  }>
}>

/** 按三级能力降级保存导出文件（自动处理内嵌 iframe/WebView 禁用 Picker 场景）。 */
export async function saveExportBlob(opts: SaveExportBlobOptions): Promise<SaveExportBlobResult> {
  const win = typeof window !== 'undefined' ? window : undefined
  const pickerFn = win
    ? (win as unknown as { showSaveFilePicker?: SaveFilePickerFn }).showSaveFilePicker
    : undefined

  const canPicker = opts.surface
    ? opts.surface.canFileSystemPicker && typeof pickerFn === 'function'
    : typeof pickerFn === 'function'

  const order = resolveSaveTierOrder({
    canFileSystemPicker: canPicker,
    hasWorkspaceSave: typeof opts.onWorkspaceSave === 'function',
  })

  for (const tier of order) {
    if (tier === 'picker' && typeof pickerFn === 'function') {
      try {
        const handle = await pickerFn({
          suggestedName: opts.suggestedName,
          ...(opts.pickerTypes ? { types: opts.pickerTypes } : {}),
        })
        const writable = await handle.createWritable()
        await writable.write(opts.blob)
        await writable.close()
        return { ok: true, tier: 'picker' }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return { ok: false, aborted: true, tier: 'picker' }
        }
        // 非用户取消错误（例如 WebView/iframe SecurityError）：静默降级至下一层级
      }
      continue
    }

    if (tier === 'workspace-save' && opts.onWorkspaceSave) {
      try {
        const res = await opts.onWorkspaceSave()
        if (res.ok) {
          if (res.path && opts.surface?.canClipboardWrite && typeof navigator !== 'undefined') {
            void navigator.clipboard.writeText(res.path).catch(() => { /* ignore */ })
          }
          return { ok: true, tier: 'workspace-save', savedPath: res.path, message: res.message }
        }
      } catch {
        // 后端直写失败时降级至 Blob 下载
      }
      continue
    }

    if (tier === 'blob-download' && typeof document !== 'undefined') {
      const blobUrl = URL.createObjectURL(opts.blob)
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = opts.suggestedName
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000)
      return { ok: true, tier: 'blob-download' }
    }
  }

  return { ok: false, tier: 'blob-download', message: 'No available save channel in current environment' }
}
