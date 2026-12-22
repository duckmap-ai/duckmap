/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 瓦片归档 / 格式探测的统一错误类型（带稳定 code，供 HTTP 与 AI 工具映射）。
 * Unified error type for tile archives / format sniffing with stable codes for HTTP and AI tool mapping.
 */

import { localizeRuntimeText } from '../runtime-error-i18n.js'

export type TileArchiveErrorCode =
  | 'TILE_ARCHIVE_INVALID'
  | 'TILE_ARCHIVE_NOT_FOUND'
  | 'TILE_FORMAT_UNSUPPORTED'
  | 'TILE_TOO_LARGE'
  | 'UNSUPPORTED_FORMAT'
  | 'EMPTY_FILE'
  | 'CORRUPT_FILE'
  | 'FILE_NOT_FOUND'
  | 'PATH_OUTSIDE_WORKSPACE'
  | 'FILE_TOO_LARGE'
  | 'PLAN_EXPIRED'
  | 'BAD_RUN_ID'
  | 'LAYER_NOT_FOUND'
  | 'TOO_MANY_LAYERS'
  | 'LAYER_SELECTION_REQUIRED'
  | 'INVALID_REQUEST'

export class TileArchiveError extends Error {
  readonly code: TileArchiveErrorCode
  /** 可选英文文案；未提供时回退中文 message（兼容既有调用）。 / Optional English text; falls back to the Chinese message. */
  readonly messageEn?: string
  constructor(code: TileArchiveErrorCode, message: string, messageEn?: string) {
    super(message)
    this.name = 'TileArchiveError'
    this.code = code
    this.messageEn = messageEn
  }
}

/** 把任意异常转成可读消息。 / Convert any thrown value to a readable message. */
export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 读取异常的可选英文文案（无则回退原文）。 / Read an error's optional English text (falls back to its message). */
export function errMessageEn(err: unknown): string {
  const en = (err as { messageEn?: unknown } | null)?.messageEn
  if (typeof en === 'string' && en) return en
  return errMessage(err)
}

/** 按界面语言选择瓦片/格式错误文案。 / Pick the tile/format error text for the UI locale. */
export function localizedTileErrorMessage(err: unknown, locale: 'zh' | 'en'): string {
  const base = errMessage(err)
  if (locale !== 'en') return base
  const en = (err as { messageEn?: unknown } | null)?.messageEn
  return localizeRuntimeText(typeof en === 'string' && en ? en : base, locale)
}
