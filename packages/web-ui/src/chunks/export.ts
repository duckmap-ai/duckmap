/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * export 懒 chunk 入口（打开出图 / 导出要素弹窗才 load）：ExportMapDialog + ExportFeaturesDialog。
 * registerChunk 与具名导出双通道（loader require 取回的是具名导出模块；自注册兜底）。
 * Lazy `export` chunk entry (loaded when opening map/feature export dialogs): ExportMapDialog + ExportFeaturesDialog.
 * Dual-channel via named export (for loader require) and registerChunk (self-registration fallback).
 */
import { registerChunk } from '../chunk-loader.js'
import { ExportMapDialog } from '../ExportMapDialog.js'
import { ExportFeaturesDialog } from '../ExportFeaturesDialog.js'
import {
  copyCanvasToClipboard,
  downloadCanvasBlob,
  renderViewportPng,
  runCopyPng,
  runQuickExportPng,
} from '../quick-export.js'
import {
  composeCompareMapRaster,
  exportCompareImage,
  renderCompareViewportPngSync,
  runCompareCopyPng,
  runCompareExportAction,
  runCompareLayoutExportPng,
  runCompareQuickExportPng,
} from '../compare-export.js'

const exportApi = {
  ExportMapDialog,
  ExportFeaturesDialog,
  runQuickExportPng,
  runCopyPng,
  renderViewportPng,
  copyCanvasToClipboard,
  downloadCanvasBlob,
  composeCompareMapRaster,
  exportCompareImage,
  renderCompareViewportPngSync,
  runCompareQuickExportPng,
  runCompareCopyPng,
  runCompareLayoutExportPng,
  runCompareExportAction,
}
registerChunk('export', exportApi)
export {
  ExportMapDialog,
  ExportFeaturesDialog,
  runQuickExportPng,
  runCopyPng,
  renderViewportPng,
  copyCanvasToClipboard,
  downloadCanvasBlob,
  composeCompareMapRaster,
  exportCompareImage,
  renderCompareViewportPngSync,
  runCompareQuickExportPng,
  runCompareCopyPng,
  runCompareLayoutExportPng,
  runCompareExportAction,
}
export default exportApi
