/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * tile3d 懒 chunk 入口（assets/tile3d.js，id: dsh-duckmap/tile3d）。
 * 仅在会话出现 Tile3DLayer 图层时按需加载，不增加 deck.js 与 gis.js 体积。
 * Lazy `tile3d` chunk entry (assets/tile3d.js, id: dsh-duckmap/tile3d).
 * Loaded on demand only when a Tile3DLayer appears in the session, keeping deck.js and gis.js lean.
 */
import { registerChunk } from '../chunk-loader.js'
import { createTile3DController } from '../deck/tile3d-controller.js'

const api = { createTile3DController }
registerChunk('tile3d', api)

export { createTile3DController }
export default api
