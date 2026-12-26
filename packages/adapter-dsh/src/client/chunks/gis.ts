/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH `gis` 懒 chunk 入口（`assets/gis.js`，模块 ID：`dsh-duckmap/gis`）：
 * 仅导出 `DshGisWorkbench`（零 `DuckMapWorkbench` / `registerStandaloneChunkImporters` 引用），
 * 并在首次执行时幂等注入同源 `/webgis/maplibre-gl.css`。
 */
import { registerChunk } from '@duckmap/web-ui/chunk-loader'
import { DshGisWorkbench } from '@duckmap/web-ui/dsh-workbench'
import { registerDshChunk } from '../dsh-chunk-loader.js'

function ensureMaplibreStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('link[data-webgis-css]')) return
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = '/webgis/maplibre-gl.css'
  link.dataset.webgisCss = ''
  document.head.appendChild(link)
}

ensureMaplibreStyles()

const gisApi = { DshGisWorkbench }
registerChunk('gis', gisApi)
registerDshChunk('gis', gisApi)

export { DshGisWorkbench }
export default gisApi
