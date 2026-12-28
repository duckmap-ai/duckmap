/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 前端宿主桥接契约（ClientHostBridge）。
 * 统一收敛 MapView / LayerPanel / ExportMapDialog / SqlStudio / SettingsCard 与宿主环境的全部交互，
 * 使同一套 React 工作台无缝运行于 DSH 插件、MCP 本地浏览器与 Electron Studio 桌面端。
 */
import type { ComponentType } from 'react'
import type { Map as MapLibreMap } from 'maplibre-gl'
import type { LayerSummary } from '../gis-types.js'
import type { WebgisLocale, WebgisT } from '../i18n/keys.js'
import type { DuckmapTheme } from '../theme.js'
import type { ConnectionState, SurfaceProfile } from './surface-profile.js'

export type ClientHostKind = 'dsh' | 'mcp' | 'studio' | 'desktop' | 'standalone'

export interface SendMapToAgentPayload {
  pngBlob: Blob
  title?: string
  summary?: string
  width?: number
  height?: number
}

export interface SendMapToAgentResult {
  delivered: boolean
  /** 若宿主未能直接把图片推入对话流，可返回轻提示引导文案。 */
  notice?: string
}

export type ClientUiExtensionSlot =
  | 'bottom-drawer-tab'
  | 'toolbar-action'
  | 'settings-section'
  /** Full map-docked panel rendered by MapView when opened from a panel/menu slot. */
  | 'map-panel'
  /** Activation view rendered inside Plugin Center when an extension requires activation. */
  | 'plugin-activation'
  /** Entry rendered in the layer panel's global menu. */
  | 'layer-panel-menu'
  /** Entry rendered in each vector layer's context menu. */
  | 'layer-panel-layer-menu'

export interface ClientUiExtensionComponentProps {
  sessionId: string
  t: WebgisT
  /** Optional owning plugin id when loaded by Plugin Center. */
  pluginId?: string
  /** Optional layers snapshot for map-aware slots. */
  layers?: LayerSummary[]
  /** Optional MapLibre map ref for map-aware slots. */
  mapRef?: { current: MapLibreMap | null }
  /** Optional theme snapshot (light/dark). */
  theme?: DuckmapTheme
  /** Optional suggested dock position derived from the active surface profile. */
  defaultDrawerDock?: 'right' | 'bottom'
  /** Optional layer id passed when the panel was opened from a per-layer menu. */
  initialLayerId?: string
  /** Register or clear custom deck.gl overlay layers owned by this extension (null clears). */
  setDeckOverlayLayers?: (sourceId: string, layers: readonly unknown[] | null) => void
  /** Request host to refresh state from the server. */
  onRefreshState?: () => void
  /** Request host to refresh plugin statuses (e.g. immediately after activation succeeds). */
  onRefreshPlugins?: () => Promise<void> | void
  /** Request host to open SQL Console with optional prefilled SQL. */
  onOpenInSqlStudio?: (sql?: string) => void
  /** Request host to fly the map to a WGS-84 coordinate. */
  onFlyTo?: (lng: number, lat: number, zoom?: number) => void
  /** Request host to fit the map to a WGS-84 bbox. */
  onFitBbox?: (bbox: [number, number, number, number]) => void
  /** Request host to close/hide the extension panel. */
  onClose?: () => void
  /** True while the host has minimized this map-panel extension; the component stays mounted to preserve state and should hide its own panel UI. */
  minimized?: boolean
  /** Request host to minimize this map-panel extension into the shared floating restore pill stack. */
  onMinimize?: () => void
}

export interface ClientUiExtension {
  readonly id: string
  readonly slot: ClientUiExtensionSlot
  readonly title: string
  /** Optional short label for menu entries (defaults to title). */
  readonly label?: string
  readonly order?: number
  readonly component: ComponentType<ClientUiExtensionComponentProps>
  /** Optional filter for layer-menu slots (e.g. restrict to vector layers). */
  readonly visibleForLayer?: (layer: LayerSummary) => boolean
}

/** Return UI extensions registered for a given slot, sorted by `order` then `id`. */
export function listUiExtensions(
  bridge: { readonly uiExtensions?: readonly ClientUiExtension[] } | null | undefined,
  slot: ClientUiExtensionSlot,
): ClientUiExtension[] {
  return (bridge?.uiExtensions ?? [])
    .filter((ext) => ext.slot === slot)
    .slice()
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id))
}

export interface ClientTelemetryBridge {
  track(eventName: string, props?: Record<string, unknown>, sessionId?: string): void
}

export interface ClientHostBridge {
  readonly hostKind: ClientHostKind
  /** 后端服务根地址：DSH 同源为 ''；MCP/Studio 为 'http://127.0.0.1:<port>'。 */
  readonly apiBaseUrl: string
  readonly sessionId: string
  readonly theme: DuckmapTheme
  readonly locale: WebgisLocale
  /** 翻译函数（DSH 传入 ctx.locale 注入的 t；独立端传入 createTranslator(locale)）。 */
  readonly t: WebgisT
  /** 「发给Agent」动作回调。 */
  onSendMapToAgent?(payload: SendMapToAgentPayload): Promise<SendMapToAgentResult>
  /** 向对话输入框预填草稿（DSH 走 composer-prefill；Studio 填右侧 Copilot；MCP 可选复制）。 */
  onPrefillPrompt?(text: string): boolean
  /** 切换宿主侧边栏显示状态（全屏地图模式使用；独立浏览器模式可省略）。 */
  onToggleHostSidebar?(visible: boolean): boolean
  /** 切换地图模式与常规模式（仅嵌入型宿主如 DSH 使用）。 */
  onSetMapMode?(enabled: boolean): void
  /** 可选主题与语言切换回调（独立端顶栏控件调用）。 */
  onThemeChange?(theme: DuckmapTheme): void
  onLocaleChange?(locale: WebgisLocale): void
  /** 可选匿名遥测上报通道（opt-in，未提供则静默忽略）。 */
  readonly telemetry?: ClientTelemetryBridge
  /** 外部扩展注入的前端 UI 槽位组件（通用中性槽位，核心不感知具体实现）。 */
  readonly uiExtensions?: readonly ClientUiExtension[]
  /** 运行态承载形态与浏览器能力画像（desktop / embedded / host-plugin）。 */
  readonly surface?: SurfaceProfile
  /** 当前后端连接状态（connected / reconnecting / disconnected）。 */
  readonly connectionState?: ConnectionState
  /** 由 MapView SSE/心跳轮询上报连接状态变化，驱动顶栏连接指示灯。 */
  onConnectionStateChange?(state: ConnectionState): void
}
