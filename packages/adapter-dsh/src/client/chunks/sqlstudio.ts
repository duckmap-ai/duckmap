/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */
import sqlStudioApi, {
  getSqlStudioUi,
  getStudioRuntime,
  JsonDocEditor,
  listSqlStudioUi,
  registerSqlStudioUi,
  registerSqlStudioUiComponent,
  SqlStudio,
  sqlStudioUiRegistry,
} from '@duckmap/web-ui/chunks/sqlstudio'
import { registerDshChunk } from '../dsh-chunk-loader.js'

registerDshChunk('sqlstudio', sqlStudioApi)
export {
  getSqlStudioUi,
  getStudioRuntime,
  JsonDocEditor,
  listSqlStudioUi,
  registerSqlStudioUi,
  registerSqlStudioUiComponent,
  SqlStudio,
  sqlStudioUiRegistry,
}
export default sqlStudioApi
