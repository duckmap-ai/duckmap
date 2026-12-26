/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */
import tile3dApi, { createTile3DController } from '@duckmap/web-ui/chunks/tile3d'
import { registerDshChunk } from '../dsh-chunk-loader.js'

registerDshChunk('tile3d', tile3dApi)
export { createTile3DController }
export default tile3dApi
