/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * @duckmap/core 统一出口：完整宿主无关空间引擎、60+ HTTP 路由、50+ 跨宿主工具与独立本地 Server。
 */
export * from '@duckmap/shared'
export * from './runtime/index.js'
export type { DuckMapConfig, RouteApi } from './route-shared.js'
export * from './app.js'
export * from './server/standalone-server.js'
export * from './nominatim-geocode.js'
export * from './render-config.js'
export * from './messages/index.js'
export * from './fs-atomic.js'
export * from './session-commit.js'
export * from './session-registry.js'
export * from './session-snapshots.js'
export * from './workspace-autosave.js'
export { DUCKMAP_CORE_VERSION } from './version.js'
