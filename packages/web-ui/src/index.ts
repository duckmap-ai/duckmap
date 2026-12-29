/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * @duckmap/web-ui 入口（Step B1/B2 完成 ClientHostBridge / 独立双入口 i18n / 主题 / sessionUrl / 可插拔 chunk-loader / 图标）。
 */
export * from '@duckmap/shared'
export * from './bridge/index.js'
export * from './i18n/index.js'
export * from './theme.js'
export * from './sessionUrl.js'
export * from './chunk-loader.js'
export * from './map-top-inset.js'
export * from './icons/ChevronDownIcon.js'
export * from './workbench/DuckMapWorkbench.js'

export const DUCKMAP_WEB_UI_VERSION = '0.4.2' as const
