/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 薄壳 DSH Client 桥接器：
 * 1. 将 `@duckmap/web-ui/i18n/dictionary` 唯一数据源注册至 DSH `ctx.locale`；
 * 2. 将 DSH 的 `window.__ModuleLoader__` 8-chunk 加载策略注册至 `@duckmap/web-ui/chunk-loader`；
 * 3. 提供 `createDshClientBridge()` 供 DSH 槽位组件渲染 `<DuckMapWorkbench />`（DSH 内嵌同样显示工作台顶栏）。
 */
import type { ClientHostBridge } from '@duckmap/web-ui/bridge'
import { en, WEBGIS_NS, zh } from '@duckmap/web-ui/i18n/dictionary'
import type { WebgisLocale, WebgisT } from '@duckmap/web-ui/i18n/keys'
import type { DuckmapTheme } from '@duckmap/web-ui/theme'
import { installDshChunkLoader } from './dsh-chunk-loader.js'

export interface DshLocaleRuntimeLike {
  register(ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }): () => void
}

/** 注册唯一双语词典至 DSH `ctx.locale`（零重复维护词典）。 */
export function registerWebgisLocaleToDsh(localeRuntime: DshLocaleRuntimeLike): () => void {
  return localeRuntime.register(WEBGIS_NS, { zh, en })
}

/** 注入 DSH `window.__ModuleLoader__` 双通道脚本懒加载策略至 `@duckmap/web-ui/chunk-loader`。 */
export function installDshChunkLoaderStrategy(
  pluginId: string,
  loaderRequire?: () => ((id: string) => unknown) | null,
): void {
  installDshChunkLoader({ pluginId, loaderRequire })
}

export function createDshClientBridge(opts: {
  sessionId: string
  theme: DuckmapTheme
  locale: WebgisLocale
  t: WebgisT
  onPrefillPrompt?: (text: string) => boolean
  onSetMapMode?: (enabled: boolean) => void
}): ClientHostBridge {
  return {
    hostKind: 'dsh',
    apiBaseUrl: '',
    sessionId: opts.sessionId,
    theme: opts.theme,
    locale: opts.locale,
    t: opts.t,
    onPrefillPrompt: opts.onPrefillPrompt,
    onSetMapMode: opts.onSetMapMode,
  }
}
