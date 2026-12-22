/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 浏览器上传 / 本地直读的大小上限常量（纯常量模块，host 与 client 共用，无 Node 依赖）。
 * Upload / direct-read size limit constants shared by host and client (pure constants, no Node imports).
 */

import type { DuckMapLocale } from './locale.js'

/** 浏览器上传（base64 进 /webgis/import）单文件大小上限：32MB。 / Max single-file size for browser uploads (base64 -> /webgis/import): 32MB. */
export const MAX_BROWSER_UPLOAD_BYTES = 32 * 1024 * 1024
/** /webgis/import 请求体上限（base64 膨胀 4/3 余量）：48MB。 / Max request body for /webgis/import (base64 expansion headroom): 48MB. */
export const MAX_IMPORT_BODY_BYTES = 48 * 1024 * 1024
/** /webgis/inspect-file 请求体上限：64KB。 / Max body size for /webgis/inspect-file: 64KB. */
export const MAX_INSPECT_BODY_BYTES = 64 * 1024
/** /webgis/layer-action 请求体上限：64KB。 / Max body size for /webgis/layer-action: 64KB. */
export const MAX_LAYER_ACTION_BODY_BYTES = 64 * 1024
/** 本地文本矢量格式（KML/GPX/NDJSON 等）直读路径上限：64MB。 / Local direct-read limit for text vector formats (KML/GPX/NDJSON etc.): 64MB. */
export const MAX_LOCAL_TEXT_BYTES = 64 * 1024 * 1024
/** 单文件要素数上限（KML/GPX/TopoJSON 等 JS 解析器）：200 万。 / Max feature count per file (KML/GPX/TopoJSON JS parsers): 2 million. */
export const MAX_VECTOR_FEATURES = 2_000_000
/** 浏览器端可选的本地直读扩展名（含 .gdb 目录，由宿主判断）。 / Extensions eligible for host-path direct loading (including .gdb directories judged by host). */
export const GIS_LOCAL_ONLY_EXTS = ['.gdb'] as const

/** 格式化字节数为 MB 文案。 / Format bytes as an MB label. */
export function formatMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0MB'
  const mb = bytes / 1024 / 1024
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)}MB`
}

/**
 * 浏览器上传超限时的统一引导文案（含可操作步骤）。
 * Unified guidance text when a browser upload exceeds the limit.
 */
export function uploadLimitGuide(fileName: string, sizeBytes?: number, locale: DuckMapLocale = 'zh'): string {
  if (locale === 'en') {
    const sizeText = sizeBytes && sizeBytes > 0 ? `File ${formatMb(sizeBytes)} ` : ''
    return `${sizeText}exceeds the 32MB browser upload limit. Use File → "Load map from local" to open a map project, or Data → "Load data from local" for data files. You can also place "${fileName}" in the current workspace and drag it in from the file tree, or ask AI in chat to load it by local path (supports large .dmapkg / .rgis / .rgispkg / MBTiles / PMTiles / GeoParquet files).`
  }
  const sizeText = sizeBytes && sizeBytes > 0 ? `文件 ${formatMb(sizeBytes)} ` : ''
  return `${sizeText}超过浏览器上传上限 32MB。请使用 File 菜单的「Load map from local」打开地图工程，或用 Data 菜单的「Load data from local」加载数据文件；也可以把「${fileName}」放入当前工作区后从左侧文件树拖入地图，或在对话中让 AI 用本地路径加载（支持百 MB 级 .dmapkg / .rgis / .rgispkg / MBTiles / PMTiles / GeoParquet）。`
}

/** `.gdb` 目录上传拒绝时的引导文案。 / Guidance when a .gdb directory is dropped/uploaded from the browser. */
export function gdbUploadGuide(fileName: string, locale: DuckMapLocale = 'zh'): string {
  if (locale === 'en') {
    return `"${fileName}" is a File Geodatabase folder; browsers cannot upload directories directly. Place the .gdb folder in the current workspace and drag it in from the file tree, or ask AI in chat to load it by local path.`
  }
  return `「${fileName}」是 File Geodatabase 文件夹，浏览器无法直接上传目录。请把该 .gdb 文件夹放入当前工作区后从左侧文件树拖入地图，或在对话中让 AI 用本地路径加载。`
}
