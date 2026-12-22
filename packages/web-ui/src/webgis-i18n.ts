/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 类型专用兼容出口（零词典值依赖）。
 * 供迁入的 40+ 业务组件无缝保持 `import type { WebgisT, WebgisKey } from './webgis-i18n.js'`，
 * 彻底杜绝 2,340 行词典被打包进懒加载 chunk。
 */
export { WEBGIS_NS, type WebgisKey, type WebgisLocale, type WebgisParams, type WebgisT } from './i18n/keys.js'
