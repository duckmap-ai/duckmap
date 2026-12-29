/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * @duckmap/shared 统一聚合导出（零 Node / 零 DOM / 零 DSH 宿主依赖）。
 * 浏览器懒 chunk 建议优先按 subpath 导入（如 `@duckmap/shared/basemaps`）以获得最佳 tree-shaking。
 */
export * from './wire-types.js'
export * from './agent-status.js'
export * from './basemaps.js'
export * from './basemap-layers.js'
export * from './basemap-schemes.js'
export * from './citation.js'
export * from './coincident-cluster.js'
export * from './crs-gcj02.js'
export * from './datasources.js'
export * from './dmap-project.js'
export * from './history.js'
export * from './layer-name-i18n.js'
export * from './locale.js'
export * from './map-services-catalog.js'
export * from './messages.js'
export * from './map-style-presets.js'
export * from './render-policy.js'
export * from './tile-style.js'
export * from './upload-limits.js'
export * from './webgis-services.js'
export * as studioDocs from './studio-docs/index.js'
