/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * draw 懒 chunk 入口（面板「创建」展开才 load）：Terra Draw 绘图工具条。
 * registerChunk 与具名导出双通道（loader require 取回的是具名导出模块；自注册兜底）。
 * Lazy `draw` chunk entry (loaded when the Create panel expands): Terra Draw toolbar.
 * Dual-channel via named export (for loader require) and registerChunk (self-registration fallback).
 */
import { registerChunk } from '../chunk-loader.js'
import { DrawToolbar } from '../DrawToolbar.js'

const drawApi = { DrawToolbar }
registerChunk('draw', drawApi)
export { DrawToolbar }
export default drawApi
