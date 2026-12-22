/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 看板离线 HTML 生成器（复用 studio-docs/exporters 纯字符串实现，零脚本 + CSP）。
 * Offline dashboard HTML generator (reuses the pure string exporter; script-free + CSP).
 */
import {
  exportDashboardHtml,
  exportFileNameFor,
  type DashboardFile,
  type DashboardHtmlOptions,
  type ResultLookup,
} from '@duckmap/shared/studio-docs'
import { uiLocale } from '../ui-locale.js'

export function renderDashboardHtml(
  doc: DashboardFile,
  results: ResultLookup = {},
  opts: DashboardHtmlOptions = {},
): string {
  return exportDashboardHtml(doc, results, { locale: uiLocale(), ...opts })
}

export function dashboardExportFileName(doc: DashboardFile, ext: 'html' | 'ipynb' | 'md' = 'html'): string {
  return exportFileNameFor(doc.meta.title || 'dashboard', ext)
}

export type { DashboardHtmlOptions, ResultLookup }
