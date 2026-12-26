/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */
import exportApi from '@duckmap/web-ui/chunks/export'
import { registerDshChunk } from '../dsh-chunk-loader.js'

registerDshChunk('export', exportApi)
export * from '@duckmap/web-ui/chunks/export'
export default exportApi
