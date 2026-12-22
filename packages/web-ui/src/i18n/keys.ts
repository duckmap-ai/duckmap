/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 纯类型 i18n 入口（零运行时词典体积）。
 * 所有懒加载业务组件与 chunk（gis / deck / tile3d / draw / export / sqlstudio / dash）
 * 统一从本文件 `import type { WebgisT, WebgisKey }`，防止 2,300+ 行词典被打包进每个 chunk。
 */
import type { zh } from './dictionary.js'

export const WEBGIS_NS = 'webgis' as const

export type WebgisLocale = 'zh' | 'en'

/** 权威词典键集合（由 zh 驱动，编译期强制 en 1:1 对齐）。 */
export type WebgisKey = keyof typeof zh

export type WebgisParams = Record<string, string | number | boolean | null | undefined>

/** 宿主无关翻译函数签名（与 DSH TranslateNS<'webgis'> 完全兼容）。 */
export type WebgisT = (key: WebgisKey, params?: WebgisParams) => string
