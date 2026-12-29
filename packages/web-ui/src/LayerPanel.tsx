/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { apiFetch } from './api-client.js'
import { uiIsEn, uiText } from './ui-locale.js'
import type { JSX } from 'react'
import { type ChangeEvent, type ComponentType, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Map as MapLibreMap } from 'maplibre-gl'
import styles from './webgis.module.css'
import { sessionUrl } from './sessionUrl.js'
import { postLayerAction } from './layers-rev.js'
import { flushStylePersistence, trackStylePersist } from './style-persist.js'
import { ensure } from './chunk-loader.js'
import { hideFileEntryToast, importBrowserFileToGis, openLayerSelectionDialog, showFileEntryToast, summarizeLoadToast } from './file-entry.js'
import { detectClientMediaKind, iframePanesStore, type ServerHtmlPaneEntry } from './html-panes-store.js'
import { AddOnlineServiceModal } from './AddOnlineServiceModal.js'
import { AddDatabaseModal } from './AddDatabaseModal.js'
import { LayerExportModal } from './LayerExportModal.js'
import { LayerPropertiesModal } from './LayerPropertiesModal.js'
import { prefillComposerDraft } from './composer-prefill.js'
import { showHostSidebar, useHostSidebarCollapsed } from './gis-layout-store.js'
import { defaultVisualStyle, pickDefaultLabelField } from '@duckmap/shared/map-style-presets'
import { gcj02ToWgs84 } from '@duckmap/shared/crs-gcj02'
import type { BaseMapDef } from '@duckmap/shared/basemaps'
import type {
  DmapExportPlan,
  DmapPackageCandidate,
  DmapPackageCategory,
  ProjectExportFormat,
  ProjectPackageFormat,
  WorkspaceAutoSaveState,
  WorkspaceAutoSaveStatus,
  WorkspaceMapSummary,
} from '@duckmap/shared/dmap-project'
import type { DisplayMode, LayerGroup, LayerSummary, LayerVisualStyle } from './gis-types.js'
import { useOptionalHostBridge } from './bridge/context.js'
import { listUiExtensions } from './bridge/types.js'
import {
  resolvePluginText,
  type RuntimePluginMenuEntry,
  type RuntimePluginSummary,
} from './plugins/runtime-loader.js'
import { saveExportBlob } from './save-adapter.js'
import type { WebgisKey, WebgisT } from './webgis-i18n.js'
import { readMapTopInsetPx } from './map-top-inset.js'
import {
  useWorkbenchDocSlot,
  useWorkbenchHudTop,
  useWorkbenchTopbarSlot,
} from './workbench/topbar-slot.js'
import {
  AddMenuIcon,
  AnalysisMenuIcon,
  CompareMenuIcon,
  ExportMenuIcon,
  PluginsMenuIcon,
  SqlMenuIcon,
} from './icons/TopbarIcons.js'

/** DrawToolbar（draw 懒 chunk）的 props（镜像自 DrawToolbar.tsx 实际签名）。 / Props of DrawToolbar (draw lazy chunk), mirroring the actual signature in DrawToolbar.tsx. */
interface DrawToolbarProps {
  mapRef: { current: MapLibreMap | null }
  sessionId?: string
  t: WebgisT
  onActiveChange: (active: boolean) => void
  onDone: () => void
}

/** 立即翻转某图层在地图上的显隐（乐观生效，不等服务器回显/轮询；幂等，回显后一致）。
 *  只翻 maplibre 层（含其 source/hex source 与 dataset 的 data source）；deck 特效/raw 层仍走服务器轮询。
 *
 * Instantly flip a layer's map visibility (optimistic, without waiting for server echo/polling; idempotent and
 * consistent once echoed). Only flips MapLibre layers (including their source/hex source and the dataset's data
 * source); deck effects/raw layers still rely on server polling.
 */
function applyMapVisibilityNow(map: MapLibreMap | null, id: string, vis: boolean): void {
  if (!map) return
  const want = vis ? 'visible' : 'none'
  const srcs = new Set([`gis-${id}`, `gis-${id}-hex`, `gis-${id}-raster-src`, `gis-${id}-tile-src`])
  if (id === 'dataset') srcs.add('data')
  for (const l of map.getStyle().layers as Array<{ id: string; source?: string }>) {
    if (l.source && srcs.has(l.source)) {
      try {
        map.setLayoutProperty(l.id, 'visibility', want)
      } catch {
        // 个别层类型无 visibility 属性：忽略 / Some layer kinds have no visibility property: ignore
      }
    }
  }
}

/** 大数显示：zh ≥1 万用「x.x 万」、≥1 亿用「x 亿」，否则原样（与历史逐字一致）；
 *  en 用千分位全数字（GIS 计数需精确，不用 k/M）。
 *
 * Large-number display: zh uses "x.x 万" from 10,000 and "x 亿" from 100,000,000, otherwise the raw number
 * (byte-identical to history); en uses fully grouped digits (GIS counts must be exact, so no k/M).
 */
function fmtCount(n: number, t: WebgisT): string {
  if (t('meta.lang') === 'en') return n.toLocaleString('en-US')
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1).replace(/\.0$/, '')} 亿`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')} 万`
  return String(n)
}

/** 图层状态栏的几何类型：归并为点、线、面三类（按点线面排序、去重）；无法归类的类型原样保留。 / Geometry types in the layer status bar: collapsed into point/line/polygon (ordered and deduped); unrecognized types are kept as-is. */
function simpleGeometryTypes(types: string[], t: WebgisT): string {
  const out: string[] = []
  const add = (re: RegExp, key: 'layer.geomPoint' | 'layer.geomLine' | 'layer.geomPolygon'): void => {
    if (types.some((ty) => re.test(ty))) out.push(t(key))
  }
  add(/^Multi?Point$/, 'layer.geomPoint')
  add(/^Multi?LineString$/, 'layer.geomLine')
  add(/^Multi?Polygon$/, 'layer.geomPolygon')
  for (const ty of types) {
    if (!/^Multi?(Point|LineString|Polygon)$/.test(ty) && !out.includes(ty)) out.push(ty)
  }
  return out.join('/')
}

/** v0.4 导出/打包弹窗仅提供 2 种便携包格式（工作态 .dmap 由工作区自动保存）。 */
const SAVE_AS_FORMAT_OPTIONS: Array<{ value: ProjectPackageFormat; title: WebgisKey; hint: WebgisKey }> = [
  { value: 'dmapkg', title: 'project.formatDmapkgTitle', hint: 'project.formatDmapkgHint' },
  { value: 'rgispkg', title: 'project.formatRgispkgTitle', hint: 'project.formatRgispkgHint' },
]

/** .dmapkg 打包选项分类（① 数据库大图层 / ② 外部数据文件含 DuckDB / ③ 瓦片包）。 */
const PACK_CATEGORY_OPTIONS: Array<{ category: DmapPackageCategory; title: WebgisKey }> = [
  { category: 'db', title: 'project.packCategoryDb' },
  { category: 'external', title: 'project.packCategoryExternal' },
  { category: 'tile', title: 'project.packCategoryTile' },
]

/** 面板默认位置（位于左侧 36px 控件轨右侧 10px，顶边与 NavigationControl 严格 12px 齐平）。 / Default panel position (10px right of the 36px control rail on the left, top edge exactly 12px aligned with NavigationControl). */
const PANEL_POS_DEFAULT = { x: 58, y: 12 }

/** 主程序图标表里的图标名称。 / Icon names in the host icon table. */
type HostIconName = 'panel-left-outline'

/** 右键菜单「显示标注」可调整的三项标注设置。 / The three label settings adjustable from the "Show Labels" context menu. */
type LabelStylePatch = Partial<Pick<LayerVisualStyle, 'showLabels' | 'labelField' | 'labelSize'>>

const LABEL_PATCH_KEYS: Array<keyof LabelStylePatch> = ['showLabels', 'labelField', 'labelSize']

function labelPatchMatches(style: LayerVisualStyle, patch: LabelStylePatch): boolean {
  return LABEL_PATCH_KEYS.every((k) => patch[k] === undefined || style[k] === patch[k])
}

/** 图层当前的完整样式；没有样式时按图层默认色生成（与符号系统抽屉的初始值一致）。 / Full current style of the layer; when absent, generated from the layer's default color (matching the symbol drawer's initial value). */
function resolveLayerStyle(layer: LayerSummary): LayerVisualStyle {
  const detected = pickDefaultLabelField(layer.labelFields)
  if (layer.visualStyle) {
    return {
      ...layer.visualStyle,
      ...(layer.visualStyle.labelField ? {} : detected ? { labelField: detected } : {}),
    }
  }
  return defaultVisualStyle({
    strokeColor: layer.color,
    fillColor: layer.fillColor ?? layer.color,
    strokeWidth: layer.pointStrokeWidth,
    labelField: detected,
  })
}

/**
 * 主程序原生图标：直接引用主程序图标表里的符号（16 像素），与主界面左上角按钮里的图标相同。
 * 图标表尚未载入时，先用形状相近的线条代替。
 *
 * Host-native icon: references a symbol in the host icon table directly (16px), the same as the icons in the
 * host UI's top-left buttons. When the icon table is not loaded yet, fall back to similarly shaped line icons.
 */
function HostIcon({ name }: { name: HostIconName }): JSX.Element {
  const symbolId = `dsw-icon-${name}-regular`
  if (typeof document !== 'undefined' && document.getElementById(symbolId)) {
    return (
      <svg width="16" height="16" aria-hidden="true">
        <use href={`#${symbolId}`} />
      </svg>
    )
  }
  return name === 'panel-left-outline' ? (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <rect x="1.5" y="1.5" width="13" height="13" rx="1" />
      <path d="M5.5 1.5V14.5" />
    </svg>
  ) : (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <path d="M6.5 1.5H3.5A2 2 0 0 0 1.5 3.5V6.5" />
      <path d="M1.5 9.5V12.5A2 2 0 0 0 3.5 14.5H6.5" />
      <path d="M9.5 14.5H12.5A2 2 0 0 0 14.5 12.5V9.5" />
      <path d="M14.5 6.5V3.5A2 2 0 0 0 12.5 1.5H9.5" />
    </svg>
  )
}

/** DuckMap 标志（黄色定位标里有一只鸭子），与品牌图标 duckmap-mark.svg 相同。 / DuckMap mark (a duck inside a yellow location pin), identical to the brand icon duckmap-mark.svg. */
function DuckMapMark(): JSX.Element {
  return (
    <svg
      className={styles.duckMapMark}
      width="14"
      height="18"
      viewBox="0 0 240 300"
      aria-hidden="true"
    >
      <path
        fill="#FFC83D"
        fillRule="evenodd"
        d="M32.93,177.22 A110,110 0 1 1 207.07,177.22 L120,290 Z M142.5,96.3 A55,55 0 1 0 131.3,137.9 C154,144 178,145 198,142 C212,140 212,110 198,108 C178,104 158,99 142.5,96.3 Z M111,90 A9,9 0 1 0 93,90 A9,9 0 1 0 111,90 Z"
      />
    </svg>
  )
}

/** 图层折叠悬浮图标：三层堆叠的图层符号。 / Collapsed-panel floating icon: a three-layer stacked layers symbol. */
function LayersIcon(): JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 2 2 7l10 5 10-5-10-5z" fill="currentColor" opacity="0.9" />
      <path d="m2 12 10 5 10-5" stroke="currentColor" strokeWidth="1.6" fill="none" />
      <path d="m2 17 10 5 10-5" stroke="currentColor" strokeWidth="1.6" fill="none" />
    </svg>
  )
}

/** 图层模块标题栏的小号图层图标。 / Compact layers icon for the layer module header. */
function LayersMiniIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m12 3 9 5-9 5-9-5 9-5Z" />
      <path d="m3 12 9 5 9-5" />
      <path d="m3 16 9 5 9-5" />
    </svg>
  )
}

/** 顶栏快速导出快捷键展示文案（纯展示，mac 用 ⌘⇧E，其他用 Ctrl+Shift+E）。 / Topbar quick-export shortcut label for display only. */
function quickExportShortcutLabel(): string {
  const platform = typeof navigator !== 'undefined' ? (navigator.platform || '') : ''
  return /Mac|iPhone|iPad/.test(platform) ? '⌘⇧E' : 'Ctrl+Shift+E'
}

/** 快速下载 PNG 图标（相机/下载）。 / Quick-download PNG icon. */
function QuickExportIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.2l1.1-1.6A1.5 1.5 0 0 1 10 3.8h4a1.5 1.5 0 0 1 1.2.6L16.3 6h1.2A2.5 2.5 0 0 1 20 8.5v8A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5v-8Z" />
      <circle cx="12" cy="12.5" r="3.2" />
    </svg>
  )
}

/**
 * 图层面板：列出所有图层（dataset / result_* / db_* / import_*），支持显隐、右键菜单
 * （查看属性 / 导出 geojson|csv|shp / 删除）与文件导入（shp/zip/csv/geojson）。
 * 导出菜单（顶栏「导出 ▾」）提供快速下载 PNG / 复制 PNG / 排版出图 / 打包 .dmapkg；画布图例与出图图例共用 showLegend 语义；
 * 头部【出图】打开出图弹窗（MapView 持有，也可由 AI 工具 webgis_export_map 触发）；
 * 【创建】按钮按需展开绘图工具条（面板下方），创建要素保存为新图层。
 * 面板可收起为一个可拖动的悬浮图标；操作走 host 路由，变更由 MapView 的 1s 轮询回显。
 *
 * Layer panel: lists all layers (dataset / result_* / db_* / import_*), with visibility toggles, context menus
 * (view attributes / export geojson|csv|shp / delete), and file import (shp/zip/csv/geojson).
 * The header "Export Map" button opens the export dialog (owned by MapView, also triggered by AI tool
 * webgis_export_map); the "Create" button expands the drawing toolbar below the panel on demand, and created
 * features are saved as a new layer. The panel can collapse into a draggable floating icon; operations go through
 * host routes and changes echo back via MapView's 1s polling.
 */
export function LayerPanel(props: {
  layers: LayerSummary[]
  layerGroups?: LayerGroup[]
  /** 地图名称：打开的工程文件名或保存时输入的名称；未保存时为空。 / Map name: the opened project file name or the name entered on save; empty when unsaved. */
  mapName?: string | null
  /** 当前会话是否已关联工作区地图工程路径。 */
  projectBound?: boolean
  /** 当前绑定的工程格式（工作态自动保存为 dmap）。 */
  projectFormat?: ProjectExportFormat | null
  /** 当前工作区 `.dmap` 绝对路径。 */
  projectPath?: string | null
  /** 工作空间自动保存状态（idle / saving / saved / unsaved / external / no-workspace / error）。 */
  autoSave?: WorkspaceAutoSaveState | null
  layerClipboard?: { hasItem: boolean; name?: string; mode?: DisplayMode }
  selectionByLayer?: Record<string, { rowIndices?: number[]; rids?: number[]; serverSelectionId?: string; totalCount: number }>
  sessionId?: string
  sessionCwd?: string
  baseMap?: BaseMapDef
  isGcj02?: boolean
  selectedCount?: number
  /** 地图容器实时宽高（px），用于动态防压盖自动收起/拉宽自动展开与拖拽边界钳制。 / Live map container width/height (px), used for overlap-prevention auto-collapse, widen-to-expand, and drag boundary clamping. */
  mapWidth?: number
  mapHeight?: number
  t: WebgisT
  onShowAttributes: (l: LayerSummary) => void
  onShowStyle: (l: LayerSummary) => void
  onZoomToLayer?: (l: LayerSummary) => void
  mapRef: { current: MapLibreMap | null }
  onDrawingActive: (active: boolean) => void
  onExportMap?: () => void
  /** 快速下载当前地图视口 PNG。 / Quick-download the current map viewport as PNG. */
  onQuickExport?: () => void
  /** 复制当前地图视口 PNG 到剪贴板。 / Copy the current map viewport PNG to the clipboard. */
  onCopyPng?: () => void
  onAskProjectImportMode?: (fileName: string) => Promise<'merge' | 'replace' | null>
  onZoomToTile3D?: (layerId: string) => void
  onRefreshState?: () => void
  /** 打开 SQL Console（可带图层 id 聚焦/预选）。 / Open SQL Console (optionally focused on a layer id). */
  onOpenSqlStudio?: (layerId?: string) => void
  /** 顶栏直达 SQL 开关是否处于打开态。 / Whether the topbar SQL console toggle is active. */
  sqlStudioOpen?: boolean
  /** 关闭 SQL Console（顶栏 SQL 开关再次点击）。 / Close SQL Console (second click on the topbar SQL toggle). */
  onCloseSqlStudio?: () => void
  /** 打开对比图层选择弹窗（顶栏「对比」与面板内「调整图层」共用）。 / Open the compare layer selection modal. */
  onOpenCompare?: () => void
  /** 退出当前对比模式（顶栏「对比」激活态再次点击）。 / Exit the active compare mode. */
  onExitCompare?: () => void
  /** 打开外部扩展面板（由通用 UI 扩展槽声明；核心不感知具体实现）。 */
  onOpenExtensionPanel?: (extensionId: string, opts?: { layerId?: string }) => void
  /** 运行时已安装插件清单（驱动主菜单栏「插件 ▾」下拉）。 */
  runtimePlugins?: readonly RuntimePluginSummary[]
  /** 点击「插件 ▾」下拉中的插件业务入口（已就绪直达面板，未激活引导至激活页）。 */
  onOpenPluginEntry?: (plugin: RuntimePluginSummary, entry: RuntimePluginMenuEntry) => void
  /** 打开中性「插件中心」弹窗（可指定聚焦待激活的 pluginId）。 */
  onOpenPluginCenter?: (focusPluginId?: string) => void
  /** 内嵌或窄屏下当右侧抽屉打开时递增，触发左侧图层面板自动折叠防压盖。 */
  collapseRequestSeq?: number
  /** 退出对比后递增，请求自动展开图层面板（还原进入对比前的展开态）。 */
  expandRequestSeq?: number
  /** 内嵌/窄屏形态建议默认折叠图层面板，保留画布空间。 */
  preferCollapsed?: boolean
  /** 面板展开/收起状态变化（供画布图例避让等上层浮层使用）。 / Panel open/collapsed state changes (for overlay avoidance). */
  onOpenChange?: (open: boolean) => void
  /** 卷帘对比是否进行中（显示提示条；导出入口仍走 compare.exportBlocked 守卫）。 / Whether swipe compare is active (shows a banner; export entries still use the compare guard). */
  compareActive?: boolean
}): JSX.Element {
  const hostBridge = useOptionalHostBridge()
  const topbarMenuSlot = useWorkbenchTopbarSlot()
  const docSlot = useWorkbenchDocSlot()
  const hudTop = useWorkbenchHudTop()
  const defaultPanelPos = { x: PANEL_POS_DEFAULT.x, y: hudTop }
  const layerPanelMenuExtensions = listUiExtensions(hostBridge, 'layer-panel-menu')
  const layerLayerMenuExtensions = listUiExtensions(hostBridge, 'layer-panel-layer-menu')
  /** 新开会话默认收起为精致 36px 胶囊；数据加载成功（图层数增加）时自动展开（内嵌窄屏保持收起）。 / New sessions start collapsed as a compact 36px pill; expands automatically when data loads successfully (stays collapsed in embedded compact mode). */
  const [open, setOpen] = useState(() => !props.preferCollapsed && props.layers.length > 0)
  useEffect(() => {
    props.onOpenChange?.(open)
  }, [open, props.onOpenChange])
  /** 收起过渡态：先播放退出动画，结束后再切换为折叠胶囊，避免瞬间闪切。 / Closing transition: play the exit animation first, then swap to the collapsed pill to avoid an abrupt jump. */
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const closeTimerRef = useRef<number | null>(null)
  const openRef = useRef(open)
  openRef.current = open
  const lastCollapseSeqRef = useRef(props.collapseRequestSeq ?? 0)
  const lastExpandSeqRef = useRef(props.expandRequestSeq ?? 0)
  const prevSessionIdRef = useRef(props.sessionId)
  const prevLayerCountRef = useRef(props.layers.length)
  /** 是否因地图容器过窄而触发了自动收起（拉宽到足够容纳时自动恢复展开；用户手动切换立即清零）。 / Whether auto-collapse was triggered because the map container is too narrow (auto-restores once widened enough; any manual toggle clears it immediately). */
  const autoCollapsedByWidthRef = useRef(false)
  /** 用户在窄地图下主动点开面板的显式意图标记（地图再次变窄或拉宽达标后清零）。 / Explicit user-intent marker for opening the panel on a narrow map (cleared when the map narrows again or widens enough). */
  const manualOpenAtNarrowRef = useRef(false)
  const [busy, setBusy] = useState(false)
  /** 删除当前工作区地图文件二次确认弹框开关。 / Toggle for the delete-current-workspace-map confirmation dialog. */
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  /** DSH 主程序的左侧任务栏是否收起（收起时标题行才显示「显示左侧栏」按钮）。 / Whether the DSH host's left sidebar is collapsed (the title row shows "Show sidebar" only when collapsed). */
  const sidebarCollapsed = useHostSidebarCollapsed()
  /** 便携包导出弹窗状态、导出计划与 .dmapkg 打包勾选状态（仅 .dmapkg / .rgispkg）。 */
  const [saveDialogOpen, setSaveDialogOpen] = useState(false)
  const [saveProjectName, setSaveProjectName] = useState('')
  const [saveAsFormat, setSaveAsFormat] = useState<ProjectPackageFormat>('dmapkg')
  const [exportPlan, setExportPlan] = useState<DmapExportPlan | null>(null)
  const [exportPlanLoading, setExportPlanLoading] = useState(false)
  const [exportPlanError, setExportPlanError] = useState<string | null>(null)
  const [packSelection, setPackSelection] = useState<Record<string, boolean>>({})
  const exportPlanSeqRef = useRef(0)
  /** 标题栏工作区地图切换器状态。 */
  const [switcherPos, setSwitcherPos] = useState<{ x: number; y: number } | null>(null)
  const [workspaceMaps, setWorkspaceMaps] = useState<WorkspaceMapSummary[]>([])
  const [workspaceMapsLoading, setWorkspaceMapsLoading] = useState(false)
  const [workspaceWorkDir, setWorkspaceWorkDir] = useState<string | null>(null)
  const [workspaceMapsDir, setWorkspaceMapsDir] = useState<string | null>(null)
  const [workspaceLoaded, setWorkspaceLoaded] = useState(false)
  /** 运行时是否支持从工作台显式绑定工作区目录（宿主强托管工作区时为 false）。 / Whether runtime supports binding a workspace directory from the workbench. */
  const [canBindWorkdir, setCanBindWorkdir] = useState(false)
  const [bindWorkdirOpen, setBindWorkdirOpen] = useState(false)
  const [bindWorkdirValue, setBindWorkdirValue] = useState('')
  const [bindWorkdirError, setBindWorkdirError] = useState<string | null>(null)
  const [bindWorkdirBusy, setBindWorkdirBusy] = useState(false)
  /** 「添加」下拉菜单及「在线服务 / 数据库源」弹框状态。 */
  const [addMenuPos, setAddMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [onlineModalOpen, setOnlineModalOpen] = useState(false)
  const [dbModalOpen, setDbModalOpen] = useState(false)
  /** 绘图工具条是否展开（【新建】开关）。 / Whether the drawing toolbar is expanded (the "Create" toggle). */
  const [drawingOpen, setDrawingOpen] = useState(false)
  /** 面板自定义尺寸（null = 自适应：宽度由 CSS 决定、高度随内容）。 / Custom panel size (null = adaptive: width from CSS, height from content). */
  const [size, setSize] = useState<{ w?: number; h?: number } | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  /** 最小宽度：与 .layerPanel 默认宽（288px）对齐，保证 5 个等宽按钮在一行内舒适显示、不折行。 / Minimum width: matches the .layerPanel default (288px) so five equal-width buttons fit comfortably on one line without wrapping. */
  const PANEL_MIN_W = 288
  /** 面板右侧安全留白（px）。 / Safe padding on the right side of the panel (px). */
  const PANEL_RIGHT_SAFE = 12
  /** 底部安全区：避免拉到底把左下角底图切换器盖死。 / Bottom safe area: prevents dragging all the way down and covering the bottom-left basemap switcher. */
  const PANEL_BOTTOM_SAFE = 56
  /** 面板/悬浮图标的位置（拖拽更新；null = 默认位，面板与图标共用同一位置）。 / Position of the panel/floating icon (updated by dragging; null = default position, shared by panel and icon). */
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  /** 实时地图容器尺寸快照（供拖拽/缩放闭包读取，兜底 window 尺寸）。 / Live map container size snapshot (read by drag/resize closures, falling back to window dimensions). */
  const availSizeRef = useRef({ w: 1024, h: 768 })
  availSizeRef.current = {
    w: props.mapWidth && props.mapWidth > 0
      ? props.mapWidth
      : (typeof window !== 'undefined' ? window.innerWidth : 1024),
    h: props.mapHeight && props.mapHeight > 0
      ? props.mapHeight
      : (typeof window !== 'undefined' ? window.innerHeight : 768),
  }

  const onDrawingActiveRef = useRef(props.onDrawingActive)
  onDrawingActiveRef.current = props.onDrawingActive
  const panelWidthNow = size?.w ?? PANEL_MIN_W
  const minExpandMapW = PANEL_POS_DEFAULT.x + panelWidthNow + PANEL_RIGHT_SAFE
  /** 收起退场动画时长（与 CSS .layerStackClosing 保持一致）。 / Panel exit animation duration (kept in sync with CSS .layerStackClosing). */
  const PANEL_CLOSE_MS = 170

  /** 取消尚未结束的收起过渡（重新展开时调用）。 / Cancel an in-flight closing transition (called when expanding again). */
  const cancelPanelClose = (): void => {
    if (closeTimerRef.current != null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    if (closingRef.current) {
      closingRef.current = false
      setClosing(false)
    }
  }

  /** 平滑收起图层面板：先播放退场动画，结束后再切换为折叠胶囊。 / Smoothly collapse the layer panel: play the exit animation, then swap to the collapsed pill. */
  const closePanelSmooth = (): void => {
    if (!openRef.current || closingRef.current) return
    closingRef.current = true
    setClosing(true)
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      closingRef.current = false
      setClosing(false)
      setOpen(false)
    }, PANEL_CLOSE_MS)
  }

  useEffect(() => () => {
    if (closeTimerRef.current != null) window.clearTimeout(closeTimerRef.current)
  }, [])

  // 统一管理会话切换复位与数据加载成功自动展开（避免切换瞬间读到旧会话残余图层误展开）：
  // - 新开/切换会话：默认收起，清理绘制态/菜单/自适应标记；
  // - 同会话内图层数由少变多（0 → >0 拖入/打开/AI 上图/绘制保存）：若当前地图够宽则立即展开，
  //   若当前过窄则保持收起并置 autoCollapsedByWidthRef = true，拉宽后自动展开！
  // Session-switch resets and auto-expand on successful data load are handled together (prevents reading stale
  // layers from the previous session right after a switch):
  // - New/switched session: collapse by default and clear drawing state/menus/adaptive flags;
  // - Same session grows from few to many layers (0 -> >0 via drop/open/AI/created layer): expand immediately if
  //   the map is wide enough, otherwise stay collapsed with autoCollapsedByWidthRef = true and expand once widened.
  useEffect(() => {
    if (prevSessionIdRef.current !== props.sessionId) {
      prevSessionIdRef.current = props.sessionId
      onDrawingActiveRef.current(false)
      setDrawingOpen(false)
      setExportMenuPos(null)
      setSaveMenuPos(null)
      setPluginMenuPos(null)
      setMenu(null)
      setPos(null)
      closePanelSmooth()
      autoCollapsedByWidthRef.current = false
      manualOpenAtNarrowRef.current = false
      prevLayerCountRef.current = 0
      return
    }
    const prev = prevLayerCountRef.current
    const cur = props.layers.length
    prevLayerCountRef.current = cur
    if (cur > prev && cur > 0) {
      const mw = props.mapWidth ?? 0
      if (props.preferCollapsed || (mw > 0 && mw < minExpandMapW)) {
        autoCollapsedByWidthRef.current = true
      } else {
        autoCollapsedByWidthRef.current = false
        cancelPanelClose()
        setOpen(true)
      }
    }
  }, [props.sessionId, props.layers.length, props.mapWidth, minExpandMapW, props.preferCollapsed])

  // 窄屏 / 内嵌形态互斥展开：右侧打开样式/消息/扩展抽屉时自动折叠图层面板。
  useEffect(() => {
    const seq = props.collapseRequestSeq ?? 0
    if (seq > lastCollapseSeqRef.current) {
      lastCollapseSeqRef.current = seq
      closePanelSmooth()
    }
  }, [props.collapseRequestSeq])

  // 退出地图对比：若进入对比前图层面板处于展开态，则自动恢复展开 / Exit compare: restore the expanded layer panel if it was open before compare
  useEffect(() => {
    const seq = props.expandRequestSeq ?? 0
    if (seq <= lastExpandSeqRef.current) return
    lastExpandSeqRef.current = seq
    const mw = props.mapWidth ?? 0
    manualOpenAtNarrowRef.current = mw > 0 && mw < minExpandMapW
    autoCollapsedByWidthRef.current = false
    cancelPanelClose()
    setOpen(true)
  }, [props.expandRequestSeq, props.mapWidth, minExpandMapW])

  // 地图容器宽度动态变化防压盖：窄时自动收起（或先左移钳制），拉宽至足够容纳后自动恢复展开。 / Handle live map-container width changes against overlap: collapse when narrow (or clamp left first), and auto-expand once widened enough.
  const prevMapWidthRef = useRef(props.mapWidth ?? 0)
  useEffect(() => {
    const mw = props.mapWidth ?? 0
    const prevMw = prevMapWidthRef.current
    prevMapWidthRef.current = mw
    if (mw <= 0) return

    if (mw >= minExpandMapW) {
      manualOpenAtNarrowRef.current = false
      if (!open && autoCollapsedByWidthRef.current) {
        autoCollapsedByWidthRef.current = false
        if (pos && pos.x + panelWidthNow + PANEL_RIGHT_SAFE > mw) {
          const clampedX = Math.max(PANEL_POS_DEFAULT.x, mw - panelWidthNow - PANEL_RIGHT_SAFE)
          if (clampedX !== pos.x) setPos({ x: clampedX, y: pos.y })
        }
        cancelPanelClose()
        setOpen(true)
        return
      }
      // 展开态若用户曾把面板拖太靠右，随地图变窄自动向左钳制回地图内，杜绝压盖右侧对话窗 / Expanded state: if the user dragged the panel too far right, clamp it back left into the map as the map narrows so it never covers the chat column
      if (open && pos && pos.x + panelWidthNow + PANEL_RIGHT_SAFE > mw) {
        const clampedX = Math.max(PANEL_POS_DEFAULT.x, mw - panelWidthNow - PANEL_RIGHT_SAFE)
        if (clampedX !== pos.x) setPos({ x: clampedX, y: pos.y })
      }
      return
    }

    // mw < minExpandMapW：即使锚定在默认左位置也无法容纳展开面板 / mw < minExpandMapW: the expanded panel does not fit even when anchored at the default left position
    if (open) {
      // 若用户在当前窄宽度下手动点开，只有当地图继续被拖窄时才自动收起；常规变窄立即自动收起 / If the user manually opened the panel at the current narrow width, auto-collapse only when the map narrows further; otherwise narrow maps collapse immediately
      if (manualOpenAtNarrowRef.current && prevMw > 0 && mw >= prevMw) return
      manualOpenAtNarrowRef.current = false
      autoCollapsedByWidthRef.current = true
      onDrawingActiveRef.current(false)
      setDrawingOpen(false)
      setSwitcherPos(null)
      setExportMenuPos(null)
      setSaveMenuPos(null)
      setPluginMenuPos(null)
      setMenu(null)
      closePanelSmooth()
    }
  }, [props.mapWidth, open, pos, panelWidthNow, minExpandMapW])
  /** draw 懒 chunk 加载完成的绘图工具条组件（点「创建」才拉 terra-draw）。 / Drawing toolbar component once the draw lazy chunk has loaded (terra-draw is fetched only when "Create" is clicked). */
  const [DrawToolbarComp, setDrawToolbarComp] = useState<ComponentType<DrawToolbarProps> | null>(null)
  /** 首次展开绘图工具条时按需加载 draw chunk（幂等：已加载/加载中不重复触发）。 / Lazily load the draw chunk on first expansion of the drawing toolbar (idempotent: no repeat trigger while loaded/loading). */
  useEffect(() => {
    if (!drawingOpen || DrawToolbarComp) return
    let cancelled = false
    ensure('draw')
      .then((m) => {
        if (cancelled) return
        const C = m.DrawToolbar as ComponentType<DrawToolbarProps> | undefined
        if (C) setDrawToolbarComp(() => C)
      })
      .catch((err: unknown) => {
        if (!cancelled) console.warn('[webgis] draw chunk 加载失败', err)
      })
    return () => { cancelled = true }
  }, [drawingOpen, DrawToolbarComp])
  /** 右键菜单：目标图层 + 光标坐标。 / Context menu: target layer + cursor coordinates. */
  const [menu, setMenu] = useState<{ layer: LayerSummary; x: number; y: number } | null>(null)
  const [groupSubmenuOpen, setGroupSubmenuOpen] = useState(false)
  const groupSubmenuTimerRef = useRef<number | null>(null)
  const clearGroupSubmenuTimer = (): void => {
    if (groupSubmenuTimerRef.current != null) {
      window.clearTimeout(groupSubmenuTimerRef.current)
      groupSubmenuTimerRef.current = null
    }
  }
  useEffect(() => () => clearGroupSubmenuTimer(), [])
  /** 右键菜单「显示标注」子菜单是否展开。 / Whether the "Show Labels" submenu of the context menu is expanded. */
  const [labelsSubmenuOpen, setLabelsSubmenuOpen] = useState(false)
  /** 标注设置的乐观回显：点击后立即按意图显示，服务器回显一致后清除。 / Optimistic echo of label settings: show the intended state immediately after a click and clear once the server echo matches. */
  const [labelStyleOverride, setLabelStyleOverride] = useState<Record<string, LabelStylePatch>>({})
  const [groupMenu, setGroupMenu] = useState<{ group: LayerGroup; x: number; y: number } | null>(null)
  const [dropGroupId, setDropGroupId] = useState<string | null>(null)
  const [exportLayer, setExportLayer] = useState<LayerSummary | null>(null)
  const [propsLayer, setPropsLayer] = useState<LayerSummary | null>(null)
  const [nameModal, setNameModal] = useState<{
    kind: 'rename-layer' | 'new-group' | 'rename-group' | 'rename-map'
    targetId?: string
    value: string
  } | null>(null)
  /** 「分析 ▾」头部下拉菜单定位（null = 关闭）。 */
  const [exportMenuPos, setExportMenuPos] = useState<{ x: number; y: number } | null>(null)
  /** 「导出 ▾」头部下拉菜单定位（null = 关闭）。 */
  const [saveMenuPos, setSaveMenuPos] = useState<{ x: number; y: number } | null>(null)
  /** 「插件 ▾」头部下拉菜单定位（null = 关闭）。 */
  const [pluginMenuPos, setPluginMenuPos] = useState<{ x: number; y: number } | null>(null)
  /** 本地路径统一弹窗状态（自动识别空间数据与 .dmap / .dmapkg / .rgispkg 地图工程）。 */
  const [localPathOpen, setLocalPathOpen] = useState(false)
  const [localPathValue, setLocalPathValue] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  /** 拖拽是否发生位移（区分「拖动」与「点击」）。 / Whether a drag actually moved (distinguishes dragging from clicking). */
  const didDrag = useRef(false)
  /** 乐观显隐覆盖：用户点击 checkbox 后立即按意图显示（不等 1s 轮询回显），
   *  服务器确认后（l.visible === override）清除。避免受控 checkbox 被旧值拉回、需点多次。
   *
   * Optimistic visibility override: show the intended state immediately after the checkbox click (without waiting
   * for the 1s polling echo) and clear it once the server confirms (l.visible === override). Prevents the controlled
   * checkbox from snapping back to the old value and requiring multiple clicks.
   */
  const [visOverride, setVisOverride] = useState<Record<string, boolean>>({})
  /** 拖动排序的乐观顺序（服务器数组顺序，从下到上）；轮询回显一致后清除。 / Optimistic order for drag sorting (server array order, bottom to top); cleared once polling echoes the same order. */
  const [orderOverride, setOrderOverride] = useState<string[] | null>(null)
  /** 正在拖动的图层 id 与当前悬停的显示下标（拖拽提示用）。 / Layer id currently being dragged and the hovered display index (for the drag hint). */
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)

  const action = async (body: Record<string, unknown>): Promise<{ ok?: boolean; message?: string } | null> => {
    try {
      const req = postLayerAction(props.sessionId, body)
      // 图层操作（含标注样式等）也进入持久化屏障：保存/另存为前等待落盘 / Layer actions (incl. label styles) also enter the persistence barrier awaited before project saves
      trackStylePersist(req)
      const res = await req
      const out = (await res.json().catch(() => null)) as { ok?: boolean; message?: string } | null
      props.onRefreshState?.()
      return out
    } catch {
      return null
    }
  }

  // 轮询回显后，与服务器一致的乐观值移除（否则覆盖永远残留）。 / After the polling echo, drop optimistic values that match the server (otherwise overrides would linger forever).
  useEffect(() => {
    setVisOverride((prev) => {
      const next: Record<string, boolean> = {}
      for (const [id, v] of Object.entries(prev)) {
        const layer = props.layers.find((l) => l.id === id)
        if (!layer || layer.visible !== v) next[id] = v
      }
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
  }, [props.layers])

  // 标注设置的乐观值：服务器回显一致后移除；图层已不在列表里时也移除。 / Optimistic label values: cleared once the server echo matches; also cleared when the layer is no longer in the list.
  useEffect(() => {
    setLabelStyleOverride((prev) => {
      const next: Record<string, LabelStylePatch> = {}
      for (const [id, patch] of Object.entries(prev)) {
        const layer = props.layers.find((l) => l.id === id)
        if (layer && !labelPatchMatches(resolveLayerStyle(layer), patch)) next[id] = patch
      }
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
  }, [props.layers])

  // 服务端顺序追上乐观顺序后清除覆盖（否则拖动后的本地顺序会永久压住真实顺序）。 / Clear the override once the server order catches up with the optimistic order (otherwise the local order after a drag would permanently mask the real order).
  useEffect(() => {
    setOrderOverride((prev) => {
      if (!prev) return prev
      const ids = props.layers.map((l) => l.id)
      return ids.join('|') === prev.join('|') ? null : prev
    })
  }, [props.layers])

  /**
   * 面板显示顺序：**顶部 = 地图最上层**。
   * 服务端数组约定是从下到上（末尾 = 最上层），所以显示时反转。
   * orderOverride 只记录「数组里仍存在的 id」；新出现的图层追加到末尾（最上层）。
   *
   * Panel display order: **top = topmost map layer**. The server array is defined bottom-to-top (last = topmost),
   * so it is reversed for display. orderOverride records only ids still present in the array; newly appearing
   * layers are appended to the end (topmost).
   */
  const baseLayers = ((): LayerSummary[] => {
    if (!orderOverride) return props.layers
    const byId = new Map(props.layers.map((l) => [l.id, l]))
    const ordered = orderOverride
      .map((id) => byId.get(id))
      .filter((l): l is LayerSummary => l !== undefined)
    const rest = props.layers.filter((l) => !orderOverride.includes(l.id))
    return [...ordered, ...rest]
  })()
  const shownLayers = [...baseLayers].reverse()

  /** 把图层拖到某个显示位置：换算成服务端数组下标后 POST（乐观更新本地顺序）。 / Move a layer to a display position: convert to the server array index and POST (optimistically updating local order). */
  const moveToDisplayIndex = (id: string, displayIndex: number): void => {
    const ids = shownLayers.map((l) => l.id)
    const from = ids.indexOf(id)
    if (from < 0) return
    const to = Math.max(0, Math.min(ids.length - 1, displayIndex))
    if (from === to) return
    const nextDisplay = [...ids]
    nextDisplay.splice(from, 1)
    nextDisplay.splice(to, 0, id)
    const nextBase = [...nextDisplay].reverse() // 显示是从上到下，数组是从下到上 / Display order is top-to-bottom while the array is bottom-to-top
    setOrderOverride(nextBase)
    void action({ id, action: 'move', toIndex: nextBase.indexOf(id) })
  }

  /** 显隐切换：先乐观翻转本地覆盖 + 地图上立即生效（视觉即时，不再等服务器回显/轮询），
   *  再 POST set-visible（幂等、明确目标值；服务器确认后移除覆盖）。
   *
   * Visibility toggle: first flip the local override and apply it on the map immediately (instant visual feedback,
   * no waiting for server echo/polling), then POST set-visible (idempotent, explicit target value; the override is
   * removed once the server confirms).
   */
  const toggleVisible = (l: LayerSummary): void => {
    const next = !(visOverride[l.id] ?? l.visible)
    setVisOverride((o) => ({ ...o, [l.id]: next }))
    applyMapVisibilityNow(props.mapRef.current, l.id, next)
    void action({ id: l.id, action: 'set-visible', visible: next })
  }

  const openSingleHtmlOrMediaFile = async (f: File): Promise<void> => {
    const hostPath = (f as File & { path?: string }).path
    if (/\.dash$/i.test(f.name) || detectClientMediaKind(f.name) === 'dash') {
      if (!hostPath) {
        showFileEntryToast('fail', props.t('entry.dashWorkspaceOnly'), 4500)
        return
      }
      try {
        const res = await apiFetch(sessionUrl(props.sessionId, '/webgis/html-pane/open'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            path: hostPath,
            title: f.name,
            workspaceOnly: true,
            ...(props.sessionCwd ? { clientCwd: props.sessionCwd } : {}),
          }),
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          pane?: ServerHtmlPaneEntry
          panes?: ServerHtmlPaneEntry[]
          focusId?: string | null
          seq?: number
          htmlPanesSeq?: number
          message?: string
        }
        if (res.ok && body.ok !== false && (body.pane || Array.isArray(body.panes))) {
          const panes = Array.isArray(body.panes) ? body.panes : undefined
          const seq = body.seq ?? body.htmlPanesSeq ?? Date.now()
          if (body.pane) iframePanesStore.addOrFocusServerPane(body.pane, { ...(panes ? { panes } : {}), seq, focus: true })
          else if (panes) iframePanesStore.syncFromServer(panes, seq, body.focusId ?? null)
          iframePanesStore.openPanel()
          showFileEntryToast('ok', body.message ?? props.t('iframe.opened', { name: f.name }), 3200)
        } else {
          throw new Error(body.message ?? `HTTP ${res.status}`)
        }
      } catch (err) {
        showFileEntryToast('fail', (err instanceof Error ? err.message : String(err)) || props.t('entry.dashWorkspaceOnly'), 4500)
      }
      return
    }
    if (hostPath) {
      try {
        const res = await apiFetch(sessionUrl(props.sessionId, '/webgis/html-pane/open'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: hostPath, title: f.name, clientCwd: props.sessionCwd }),
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          panes?: ServerHtmlPaneEntry[]
          focusId?: string
          seq?: number
          message?: string
        }
        if (res.ok && body.ok && Array.isArray(body.panes)) {
          iframePanesStore.syncFromServer(body.panes, body.seq ?? Date.now(), body.focusId)
          showFileEntryToast('ok', body.message ?? props.t('iframe.opened', { name: f.name }), 3200)
          return
        }
      } catch {
        // fallback to local rendering
      }
    }
    try {
      const mk = detectClientMediaKind(f.name)
      if (mk === 'image' || mk === 'video') {
        iframePanesStore.addLocalMediaPane(f.name, URL.createObjectURL(f), mk)
      } else {
        const html = await f.text()
        iframePanesStore.addLocalPane(f.name, html)
      }
      showFileEntryToast('ok', props.t('iframe.opened', { name: f.name }), 3200)
    } catch {
      // ignore single read failure
    }
  }

  const onFileChange = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (/\.(html?|png|jpe?g|gif|webp|svg|mp4|dash)$/i.test(file.name)) {
      await openSingleHtmlOrMediaFile(file)
      return
    }
    setBusy(true)
    try {
      await importBrowserFileToGis(file, file.name, props.sessionId)
    } finally {
      setBusy(false)
    }
  }

  /** 调用本地路径加载路由并统一处理 HTTP 错误。 */
  const postLocalPath = async (endpoint: '/webgis/load-local' | '/webgis/load-map-local', payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const res = await apiFetch(sessionUrl(props.sessionId, endpoint), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(props.sessionCwd ? { 'x-webgis-cwd': props.sessionCwd } : {}),
      },
      body: JSON.stringify({
        ...payload,
        ...(props.sessionCwd && payload.clientCwd === undefined ? { clientCwd: props.sessionCwd } : {}),
      }),
    })
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok || body.ok === false) {
      throw new Error(typeof body.message === 'string' ? body.message : `HTTP ${res.status}`)
    }
    return body
  }

  const applyReferencePrompt = (body: Record<string, unknown>): void => {
    const promptText = (body.referencePrompt as { text?: string } | null | undefined)?.text
    if (typeof promptText === 'string' && promptText) {
      prefillComposerDraft(props.sessionId, promptText)
    }
  }

  /** Data → Load data from local：从本地路径加载数据图层（支持大文件与 .gdb 目录；>阈值弹选层框）。 */
  const loadDataFromLocalPath = async (rawPath: string): Promise<void> => {
    const path = rawPath.trim()
    if (!path) {
      showFileEntryToast('fail', props.t('layer.localPathRequired'), 3000)
      return
    }
    setBusy(true)
    showFileEntryToast('loading', uiText(`正在解析并上图：${path}…`, `Parsing and adding to map: ${path}…`))
    try {
      let body = await postLocalPath('/webgis/load-local', {
        path,
        ...(props.sessionCwd ? { clientCwd: props.sessionCwd } : {}),
      })
      if (body.status === 'needs_selection' && typeof body.runId === 'string' && Array.isArray(body.layers)) {
        const inspect = body as unknown as Parameters<typeof openLayerSelectionDialog>[0]['inspect']
        const out: { body: Record<string, unknown> | null } = { body: null }
        await openLayerSelectionDialog({
          inspect,
          submit: async (layers: string[]) => {
            showFileEntryToast('loading', uiText(`正在加载所选 ${layers.length} 个图层…`, `Loading selected ${layers.length} layers…`))
            try {
              out.body = await postLocalPath('/webgis/load-local', { runId: inspect.runId, layers })
            } catch (err) {
              showFileEntryToast('fail', uiText(`上图失败：${err instanceof Error ? err.message : String(err)}`, `Failed to add to map: ${err instanceof Error ? err.message : String(err)}`), 6500)
              throw err
            }
          },
        })
        if (!out.body) {
          hideFileEntryToast()
          return
        }
        body = out.body
      }
      applyReferencePrompt(body)
      const isProject = body.kind === 'project'
      const summary = summarizeLoadToast(
        body as unknown as Parameters<typeof summarizeLoadToast>[0],
        isProject ? uiText(`已打开地图：${path}`, `Opened map: ${path}`) : uiText(`已上图：${path}`, `Added to map: ${path}`),
      )
      const ws = body.workspace as { saved?: boolean; reason?: string; relativePath?: string } | undefined
      let toastText = summary.text
      if (isProject && ws?.saved && ws.relativePath) {
        toastText += ` · ${props.t('project.workspaceCopySaved', { path: ws.relativePath })}`
      } else if (isProject && ws?.reason === 'no-workspace') {
        toastText += ` · ${props.t('project.workspaceUnavailableShort')}`
      }
      showFileEntryToast(summary.kind, toastText, summary.kind === 'fail' ? 6500 : 4500)
      if (isProject) {
        void refreshWorkspaceMaps()
      }
      props.onRefreshState?.()
      setLocalPathOpen(false)
      setLocalPathValue('')
    } catch (err) {
      showFileEntryToast('fail', uiText(`上图失败：${err instanceof Error ? err.message : String(err)}`, `Failed to add to map: ${err instanceof Error ? err.message : String(err)}`), 6500)
    } finally {
      setBusy(false)
    }
  }

  const submitLocalPath = (): void => {
    void loadDataFromLocalPath(localPathValue)
  }

  /** 同步工作区地图接口返回的工作区元信息。 */
  const syncWorkspaceMeta = (body: {
    workDir?: string | null
    mapsDir?: string | null
    workspaceAvailable?: boolean
    canBindWorkdir?: boolean
    maps?: WorkspaceMapSummary[]
  } | null | undefined): void => {
    if (!body) return
    if ('workDir' in body) {
      setWorkspaceWorkDir(body.workDir ?? null)
      setWorkspaceLoaded(true)
    } else if ('workspaceAvailable' in body) {
      setWorkspaceLoaded(true)
    }
    if ('canBindWorkdir' in body) setCanBindWorkdir(Boolean(body.canBindWorkdir))
    if ('mapsDir' in body) setWorkspaceMapsDir(body.mapsDir ?? null)
    if (Array.isArray(body.maps)) setWorkspaceMaps(body.maps)
  }

  /** 拉取当前工作区 `<workdir>/maps/*.dmap` 地图列表（供标题栏切换器展示）。 */
  const refreshWorkspaceMaps = async (): Promise<void> => {
    setWorkspaceMapsLoading(true)
    try {
      const res = await apiFetch(sessionUrl(props.sessionId, '/webgis/workspace-maps'), {
        cache: 'no-store',
        headers: props.sessionCwd ? { 'x-webgis-cwd': props.sessionCwd } : undefined,
      })
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean
        workDir?: string | null
        mapsDir?: string | null
        workspaceAvailable?: boolean
        canBindWorkdir?: boolean
        maps?: WorkspaceMapSummary[]
      } | null
      if (res.ok && body?.ok) {
        syncWorkspaceMeta(body)
      }
    } catch {
      // 忽略列表拉取失败
    } finally {
      setWorkspaceMapsLoading(false)
    }
  }

  /** 打开「绑定工作区目录」弹窗。 / Open the "Bind Workspace Directory" dialog. */
  const openBindWorkdirModal = (): void => {
    setSwitcherPos(null)
    setBindWorkdirValue(workspaceWorkDir ?? '')
    setBindWorkdirError(null)
    setBindWorkdirOpen(true)
  }

  /** 提交绑定工作区目录（POST /webgis/workspace-maps { action: 'bind_workdir', dir }）。 / Bind the session workspace directory. */
  const submitBindWorkdir = async (): Promise<void> => {
    const dir = bindWorkdirValue.trim()
    if (!dir || bindWorkdirBusy) return
    setBindWorkdirBusy(true)
    setBindWorkdirError(null)
    try {
      await flushStylePersistence()
      const res = await apiFetch(sessionUrl(props.sessionId, '/webgis/workspace-maps'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'bind_workdir', dir }),
      })
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean
        code?: string
        message?: string
        error?: string
        workDir?: string | null
        mapsDir?: string | null
        workspaceAvailable?: boolean
        canBindWorkdir?: boolean
        maps?: WorkspaceMapSummary[]
      } | null
      if (!res.ok || !body?.ok) {
        setBindWorkdirError(body?.message || body?.error || props.t('project.bindWorkdirFailed'))
        return
      }
      syncWorkspaceMeta(body)
      setBindWorkdirOpen(false)
      setBindWorkdirValue('')
      showFileEntryToast('ok', props.t('project.bindWorkdirSuccess', { path: body.workDir || dir }), 4000)
      props.onRefreshState?.()
    } catch (err) {
      setBindWorkdirError(err instanceof Error && err.message ? err.message : props.t('project.bindWorkdirFailed'))
    } finally {
      setBindWorkdirBusy(false)
    }
  }

  /** 立即冲刷工作空间自动保存（点击状态胶囊或按 Cmd/Ctrl+S）。 */
  const flushWorkspaceAutoSaveNow = async (): Promise<void> => {
    if (props.layers.length === 0) {
      showFileEntryToast('ok', props.t('project.autoSaveFlushEmpty'), 3200)
      return
    }
    setBusy(true)
    try {
      await flushStylePersistence()
      const res = await apiFetch(sessionUrl(props.sessionId, '/webgis/workspace-maps'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(props.sessionCwd ? { 'x-webgis-cwd': props.sessionCwd } : {}),
        },
        body: JSON.stringify({ action: 'flush' }),
      })
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean
        saved?: boolean
        reason?: string
        relativePath?: string
        projectPath?: string
        message?: string
        error?: string
        workDir?: string | null
        mapsDir?: string | null
        workspaceAvailable?: boolean
        canBindWorkdir?: boolean
        maps?: WorkspaceMapSummary[]
      } | null
      if (!res.ok || !body?.ok) {
        showFileEntryToast('fail', body?.message || `HTTP ${res.status}`, 5000)
        return
      }
      syncWorkspaceMeta(body)
      if (!body.saved) {
        if (body.reason === 'no-workspace') {
          if (body.canBindWorkdir) {
            openBindWorkdirModal()
          } else {
            showFileEntryToast('info', props.t('project.autoSaveNoWorkspaceToast'), 4200)
          }
        } else if (body.reason === 'no-layers') {
          showFileEntryToast('ok', props.t('project.autoSaveFlushEmpty'), 3200)
        } else if (body.reason === 'disabled') {
          showFileEntryToast('info', props.t('project.autoSaveDisabledToast'), 3800)
        } else {
          showFileEntryToast('fail', body.error || body.message || props.t('project.autoSaveError'), 5000)
        }
        props.onRefreshState?.()
        return
      }
      const rel = body.relativePath || body.projectPath || props.autoSave?.relativePath || 'maps/'
      showFileEntryToast('ok', props.t('project.autoSaveFlushOk', { path: rel }), 3200)
      props.onRefreshState?.()
    } catch (err) {
      showFileEntryToast('fail', err instanceof Error ? err.message : String(err), 5000)
    } finally {
      setBusy(false)
    }
  }

  /** 在工作区 maps/ 中切换打开指定 `.dmap` 地图。 */
  const openWorkspaceMap = async (mapPath: string): Promise<void> => {
    setSwitcherPos(null)
    setBusy(true)
    try {
      await flushStylePersistence()
      const res = await apiFetch(sessionUrl(props.sessionId, '/webgis/workspace-maps'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(props.sessionCwd ? { 'x-webgis-cwd': props.sessionCwd } : {}),
        },
        body: JSON.stringify({ action: 'open', path: mapPath }),
      })
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean
        code?: string
        message?: string
        workDir?: string | null
        mapsDir?: string | null
        maps?: WorkspaceMapSummary[]
      } | null
      if (!res.ok || !body?.ok) {
        showFileEntryToast(body?.code === 'NO_WORKSPACE' ? 'info' : 'fail', body?.message || `HTTP ${res.status}`, 5500)
        return
      }
      syncWorkspaceMeta(body)
      showFileEntryToast('ok', body.message || uiText('已切换地图', 'Map switched'), 3500)
      props.onRefreshState?.()
    } catch (err) {
      showFileEntryToast('fail', err instanceof Error ? err.message : String(err), 5500)
    } finally {
      setBusy(false)
    }
  }

  /** 新建地图（同一会话 / 同一端口内切换工作区地图；先冲刷当前有图层地图，再切空，遵循严格懒创建不生成空文件）。 */
  const createNewWorkspaceMap = async (): Promise<void> => {
    setSwitcherPos(null)
    setBusy(true)
    try {
      await flushStylePersistence()
      const res = await apiFetch(sessionUrl(props.sessionId, '/webgis/workspace-maps'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(props.sessionCwd ? { 'x-webgis-cwd': props.sessionCwd } : {}),
        },
        body: JSON.stringify({ action: 'new' }),
      })
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean
        code?: string
        message?: string
        workDir?: string | null
        mapsDir?: string | null
        maps?: WorkspaceMapSummary[]
      } | null
      if (!res.ok || !body?.ok) {
        showFileEntryToast(body?.code === 'NO_WORKSPACE' ? 'info' : 'fail', body?.message || `HTTP ${res.status}`, 5000)
        return
      }
      syncWorkspaceMeta(body)
      props.onRefreshState?.()
    } catch (err) {
      showFileEntryToast('fail', err instanceof Error ? err.message : String(err), 5000)
    } finally {
      setBusy(false)
    }
  }

  // 接管 Cmd+S / Ctrl+S：立即冲刷工作空间自动保存，避免浏览器弹出「保存网页」
  const flushAutoSaveRef = useRef(flushWorkspaceAutoSaveNow)
  flushAutoSaveRef.current = flushWorkspaceAutoSaveNow
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        void flushAutoSaveRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  /** 关闭便携包导出弹窗并取消未完成的导出计划请求。 */
  const closeSaveDialog = (): void => {
    exportPlanSeqRef.current += 1
    setSaveDialogOpen(false)
    setExportPlan(null)
    setExportPlanError(null)
    setExportPlanLoading(false)
    setPackSelection({})
  }

  /** 读取当前地图视野参数（始终归一为标准 WGS-84 写入工程 camera，避免高德 GCJ-02 二次偏移）。 / Read current map view parameters (always normalized to standard WGS-84). */
  const currentViewportParams = (): { lng?: number; lat?: number; zoom?: number } => {
    const map = props.mapRef.current
    if (!map) return {}
    const c = map.getCenter()
    if (!Number.isFinite(c.lng) || !Number.isFinite(c.lat)) return {}
    const [wgsLng, wgsLat] = props.isGcj02 ? gcj02ToWgs84(c.lng, c.lat) : [c.lng, c.lat]
    return {
      lng: Number(wgsLng.toFixed(6)),
      lat: Number(wgsLat.toFixed(6)),
      zoom: Number(map.getZoom().toFixed(2)),
    }
  }

  /** 构造当前底图元数据（供工程保存与另存为持久化）。 / Build the current basemap metadata (persisted by project saves). */
  const currentBasemapPayload = (): Record<string, unknown> | undefined => {
    const bm = props.baseMap
    if (!bm) return undefined
    return {
      id: bm.id,
      name: bm.name,
      kind: bm.kind,
      url: bm.url,
      ...(bm.labelUrl ? { labelUrl: bm.labelUrl } : {}),
      ...(bm.crs ? { crs: bm.crs } : {}),
      ...(bm.tileSize ? { tileSize: bm.tileSize } : {}),
    }
  }

  const buildProjectPayload = (name: string, format?: ProjectExportFormat): Record<string, unknown> => {
    const vp = currentViewportParams()
    const basemap = currentBasemapPayload()
    return {
      name,
      ...(format ? { format } : {}),
      ...vp,
      ...(basemap ? { basemap, basemapId: props.baseMap?.id } : {}),
      ...(props.sessionCwd ? { clientCwd: props.sessionCwd } : {}),
    }
  }

  /** 拉取导出计划（格式推荐、.dmap 受影响图层、.dmapkg 打包候选与预估大小）。 */
  const fetchExportPlan = async (): Promise<DmapExportPlan> => {
    const params = new URLSearchParams()
    if (props.sessionCwd) params.set('clientCwd', props.sessionCwd)
    const qs = params.toString()
    const res = await apiFetch(sessionUrl(props.sessionId, `/webgis/project-export-options${qs ? `?${qs}` : ''}`), {
      cache: 'no-store',
      ...(props.sessionCwd ? { headers: { 'x-webgis-cwd': props.sessionCwd } } : {}),
    })
    const body = await res.json().catch(() => null) as { ok?: boolean; plan?: DmapExportPlan; message?: string } | null
    if (!res.ok || !body?.ok || !body.plan) {
      throw new Error(body?.message || `HTTP ${res.status}`)
    }
    return body.plan
  }

  const initialPackSelection = (plan: DmapExportPlan): Record<string, boolean> => {
    const next: Record<string, boolean> = {}
    for (const item of plan.items) next[item.id] = item.forced ? true : item.defaultSelected
    return next
  }

  const selectedPackLayerIds = (): string[] => {
    if (!exportPlan) return []
    return exportPlan.items
      .filter((item) => item.forced === true || packSelection[item.id] === true)
      .map((item) => item.id)
  }

  /** 打开便携包导出弹窗（仅 .dmapkg / .rgispkg 两种便携包格式）。 */
  const openPackageDialog = (
    preferredFormat: ProjectPackageFormat = 'dmapkg',
    nameOverride?: string,
  ): void => {
    const topName = nameOverride?.trim() || props.mapName?.trim() || props.layers[props.layers.length - 1]?.name?.trim()
    setSaveProjectName(topName || uiText('DuckMap项目', 'DuckMap Project'))
    setSaveAsFormat(preferredFormat)
    setSaveDialogOpen(true)
    exportPlanSeqRef.current += 1
    const seq = exportPlanSeqRef.current
    setExportPlan(null)
    setPackSelection({})
    setExportPlanError(null)
    setExportPlanLoading(true)
    void fetchExportPlan().then((plan) => {
      if (seq !== exportPlanSeqRef.current) return
      setExportPlan(plan)
      setPackSelection(initialPackSelection(plan))
      setExportPlanLoading(false)
    }).catch((err) => {
      if (seq !== exportPlanSeqRef.current) return
      setExportPlanError(err instanceof Error ? err.message : String(err))
      setExportPlanLoading(false)
    })
  }

  /** 导出便携包：仅支持 .dmapkg 与 .rgispkg，不影响工作区 .dmap 自动保存绑定。 */
  const exportProjectFile = async (exportFormat: ProjectPackageFormat): Promise<void> => {
    const rawName = saveProjectName.trim() || uiText('DuckMap项目', 'DuckMap Project')
    const safeName = rawName.replace(/[\\/:*?"<>|]/g, '_').replace(/\.(dmapkg|dmap|rgisx?|rgispkg)$/i, '').trim() || 'DuckMap_Project'
    const selectedIds = exportFormat === 'dmapkg' ? selectedPackLayerIds() : undefined
    closeSaveDialog()
    setBusy(true)
    try {
      // 另存为前同样先冲刷样式持久化队列，避免导出旧样式 / 旧聚合开关
      // Also flush the style persistence queue before Save As so the export never captures stale styles or cluster state
      await flushStylePersistence()
      const payload = buildProjectPayload(safeName, exportFormat)
      if (selectedIds) payload.selectedPackLayers = selectedIds
      const res = await apiFetch(sessionUrl(props.sessionId, '/webgis/project-export'), {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'content-type': 'application/json',
          ...(props.sessionCwd ? { 'x-webgis-cwd': props.sessionCwd } : {}),
        },
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { message?: string } | null
        showFileEntryToast('fail', uiText(`导出失败：${body?.message || `HTTP ${res.status}`}`, `Export failed: ${body?.message || `HTTP ${res.status}`}`), 6000)
        return
      }
      const blob = await res.blob()
      if (blob.size === 0) {
        showFileEntryToast('fail', uiText('导出内容为空，请重试', 'The export is empty. Please try again.'), 4500)
        return
      }
      const headerFormat = (res.headers.get('X-Dmap-Export-Format') || exportFormat).trim().toLowerCase()
      const actualFormat: ProjectPackageFormat = headerFormat === 'rgispkg' ? 'rgispkg' : 'dmapkg'
      const noticeRaw = res.headers.get('X-Dmap-Export-Notice')
      let noticeText = ''
      if (noticeRaw) {
        try { noticeText = decodeURIComponent(noticeRaw) } catch { noticeText = noticeRaw }
      }
      const embeddedLogs = res.headers.get('X-Dmap-Messages-Embedded') === '1'
      const suggestedName = `${safeName}.${actualFormat}`
      const extraNotes: string[] = []
      if (noticeText) extraNotes.push(noticeText)
      if (actualFormat === 'dmapkg' && embeddedLogs) extraNotes.push(props.t('project.sidecarEmbedded'))
      const noteSep = uiIsEn() ? '; ' : '；'
      const successText = extraNotes.length > 0
        ? uiText(`已导出 ${suggestedName}（${extraNotes.join(noteSep)}）`, `Exported ${suggestedName} (${extraNotes.join(noteSep)})`)
        : uiText(`已导出 ${suggestedName}`, `Exported ${suggestedName}`)

      const pickerType: { description: string; accept: Record<string, string[]> } = actualFormat === 'rgispkg'
        ? { description: 'RustGIS Package (.rgispkg)', accept: { 'application/zip': ['.rgispkg'] } }
        : { description: 'DuckMap Portable Package (.dmapkg)', accept: { 'application/zip': ['.dmapkg'] } }

      const saveResult = await saveExportBlob({
        blob,
        suggestedName,
        pickerTypes: [pickerType],
        surface: hostBridge?.surface,
        onWorkspaceSave: async () => {
          const saveRes = await apiFetch(sessionUrl(props.sessionId, '/webgis/project-save'), {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(props.sessionCwd ? { 'x-webgis-cwd': props.sessionCwd } : {}),
            },
            body: JSON.stringify({
              ...buildProjectPayload(safeName, actualFormat),
              overwrite: true,
              ...(actualFormat === 'dmapkg' ? { packLayerIds: selectedPackLayerIds() } : {}),
            }),
          })
          const saveBody = await saveRes.json().catch(() => null) as { ok?: boolean; filePath?: string; message?: string } | null
          if (!saveRes.ok || !saveBody?.ok) {
            return { ok: false, message: saveBody?.message || `HTTP ${saveRes.status}` }
          }
          return { ok: true, path: saveBody.filePath }
        },
      })
      if (saveResult.aborted) return
      props.onRefreshState?.()
      if (saveResult.tier === 'workspace-save' && saveResult.savedPath) {
        showFileEntryToast('ok', props.t('workbench.savedToWorkspace', { path: saveResult.savedPath }), 6500)
      } else if (saveResult.tier === 'picker') {
        showFileEntryToast('ok', successText, extraNotes.length > 0 ? 7500 : 4500)
      } else {
        showFileEntryToast('ok', uiText(extraNotes.length > 0 ? `已开始导出 ${suggestedName}（${extraNotes.join('；')}）` : `已开始导出 ${suggestedName}`, extraNotes.length > 0 ? `Exporting ${suggestedName} (${extraNotes.join('; ')})` : `Exporting ${suggestedName}`), extraNotes.length > 0 ? 7500 : 4000)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showFileEntryToast('fail', uiText(`导出失败：${msg}`, `Export failed: ${msg}`), 5500)
    } finally {
      setBusy(false)
    }
  }

  /** .dmapkg 打包选项单行：展示图层名、预估 MB、>128MB 默认不打包提示与“打包”勾选框。 */
  const renderPackItem = (item: DmapPackageCandidate): JSX.Element => {
    const checked = item.forced === true || packSelection[item.id] === true
    const estimate = item.estimatedMB !== null
      ? props.t('project.packEstimate', { mb: item.estimatedMB })
      : props.t('project.packEstimateUnknown')
    return (
      <div key={item.id} className={styles.savePackItem}>
        <span className={styles.savePackItemName}>{item.layerName}</span>
        <span className={styles.savePackItemMeta}>
          {estimate}
          {item.over128MB ? ` · ${props.t('project.packOver128')}` : ''}
          {item.forced ? ` · ${props.t('project.packForced')}` : ''}
        </span>
        {item.sourcePath && (
          <span className={styles.savePackItemPath} title={item.sourcePath}>{item.sourcePath}</span>
        )}
        {item.over128MB && (
          <span className={styles.savePackItemWarn}>{props.t('project.packOver128Hint')}</span>
        )}
        <label className={styles.savePackCheck}>
          <input
            type="checkbox"
            checked={checked}
            disabled={item.forced === true}
            onChange={(e) => setPackSelection((prev) => ({ ...prev, [item.id]: e.target.checked }))}
          />
          <span>{props.t('project.packAction')}</span>
          {item.over128MB && !checked && item.forced !== true && (
            <span className={styles.savePackBadge}>{props.t('project.packNotSelectedRecommended')}</span>
          )}
        </label>
      </div>
    )
  }

  /** 删除当前绑定的工作区 `.dmap` 地图文件（含消息日志、旧版日志与策略 A 隐藏数据），并重置为空白画布。 */
  const deleteCurrentMap = async (): Promise<void> => {
    setDeleteConfirmOpen(false)
    setSwitcherPos(null)
    setBusy(true)
    try {
      await flushStylePersistence()
      const res = await apiFetch(sessionUrl(props.sessionId, '/webgis/workspace-maps'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(props.sessionCwd ? { 'x-webgis-cwd': props.sessionCwd } : {}),
        },
        body: JSON.stringify({ action: 'delete' }),
      })
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean
        code?: string
        message?: string
        deleted?: boolean
        deletedRelativePath?: string
        deletedMapName?: string
        workDir?: string | null
        mapsDir?: string | null
        workspaceAvailable?: boolean
        maps?: WorkspaceMapSummary[]
      } | null
      if (!res.ok || !body?.ok) {
        syncWorkspaceMeta(body)
        showFileEntryToast(body?.code === 'NO_WORKSPACE' ? 'info' : 'fail', body?.message || `HTTP ${res.status}`, 5500)
        props.onRefreshState?.()
        return
      }
      syncWorkspaceMeta(body)
      if (body.deleted === false) {
        showFileEntryToast('info', props.t('layer.deleteMissing'), 4000)
      } else {
        const deletedPath = body.deletedRelativePath || body.deletedMapName || 'maps/'
        showFileEntryToast('ok', props.t('layer.deleteDone', { path: deletedPath }), 4200)
      }
      props.onRefreshState?.()
    } catch (err) {
      showFileEntryToast('fail', props.t('layer.deleteFailed', { msg: err instanceof Error ? err.message : String(err) }), 5500)
    } finally {
      setBusy(false)
    }
  }

  /** 拖动位置钳制在地图容器内（以实时 mapWidth / mapHeight 与 --dm-map-top-inset 为准，防止拖出右边界压盖对话列或拖入浮岛顶栏下方）。 / Clamp the dragged position inside the map container (using live mapWidth / mapHeight and --dm-map-top-inset so the panel cannot overlap floating chrome or the chat column). */
  const clampPos = (x: number, y: number, w: number): { x: number; y: number } => {
    const { w: aw, h: ah } = availSizeRef.current
    const minY = readMapTopInsetPx(panelRef.current) + PANEL_POS_DEFAULT.y
    return {
      x: Math.max(0, Math.min(x, Math.max(0, aw - w - PANEL_RIGHT_SAFE))),
      y: Math.max(minY, Math.min(y, Math.max(minY, ah - 80))),
    }
  }

  // ---- 拖拽定位（面板标题与折叠图标共用）：指针按下记录起点，窗级移动更新位置 ---- / ---- Drag positioning (shared by panel title and collapsed icon): record the start point on pointer down, update position on window-level move ----
  const startDrag = (e: ReactPointerEvent<HTMLElement>): void => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    didDrag.current = false
    const topInset = readMapTopInsetPx(panelRef.current)
    const defaultY = Math.max(hudTop, PANEL_POS_DEFAULT.y + topInset)
    const base = pos
      ? { x: pos.x, y: Math.max(pos.y, defaultY) }
      : { x: PANEL_POS_DEFAULT.x, y: defaultY }
    const w = size?.w ?? PANEL_MIN_W
    const sx = e.clientX
    const sy = e.clientY
    const onMove = (ev: PointerEvent): void => {
      const dx = ev.clientX - sx
      const dy = ev.clientY - sy
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) didDrag.current = true
      const next = clampPos(base.x + dx, base.y + dy, w)
      setPos({ x: next.x, y: Math.max(hudTop, next.y) })
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  /**
   * 调整面板大小：右边缘拉宽 / 下边缘拉高 / 右下角双向。
   * 指针事件全部 stopPropagation + pointer capture，防止滑出面板带动底层地图平移；
   * 宽度上限为地图可视宽的 70%，高度预留底部安全区。
   *
   * Resize the panel: right edge widens / bottom edge raises / bottom-right corner both.
   * All pointer events stopPropagation + pointer capture so dragging outside the panel does not pan the underlying map;
   * width is capped at 70% of the map viewport and height reserves the bottom safe area.
   */
  const startResize = (axis: 'x' | 'y' | 'both') => (e: ReactPointerEvent<HTMLSpanElement>): void => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const topInset = readMapTopInsetPx(panelRef.current)
    const defaultY = PANEL_POS_DEFAULT.y + topInset
    const base = pos
      ? { x: pos.x, y: Math.max(pos.y, defaultY) }
      : { x: PANEL_POS_DEFAULT.x, y: defaultY }
    const startW = size?.w ?? panelRef.current?.offsetWidth ?? PANEL_MIN_W
    const startH = size?.h ?? panelRef.current?.offsetHeight ?? 320
    const sx = e.clientX
    const sy = e.clientY
    const onMove = (ev: PointerEvent): void => {
      const { w: aw, h: ah } = availSizeRef.current
      const maxW = Math.max(PANEL_MIN_W, Math.min(aw * 0.72, aw - base.x - PANEL_RIGHT_SAFE))
      const maxH = Math.max(140, ah - base.y - PANEL_BOTTOM_SAFE)
      setSize((prev) => {
        const w = axis === 'y'
          ? (prev?.w ?? startW)
          : Math.round(Math.min(maxW, Math.max(PANEL_MIN_W, startW + ev.clientX - sx)))
        const h = axis === 'x'
          ? (prev?.h ?? startH)
          : Math.round(Math.min(maxH, Math.max(140, startH + ev.clientY - sy)))
        return { w, h }
      })
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  /** 双击边缘恢复自适应：右边缘只恢复宽度，下边缘只恢复高度。 / Double-click an edge to restore adaptive sizing: the right edge restores width only, the bottom edge height only. */
  const resetSize = (axis: 'x' | 'y' | 'both'): void => {
    setSize((prev) => {
      if (!prev) return prev
      if (axis === 'x') return prev.h === undefined ? null : { h: prev.h }
      if (axis === 'y') return prev.w === undefined ? null : { w: prev.w }
      return null
    })
  }

  /** 点击动作但拖动刚结束（拖动后的 click 不算点击）。 / Click action fired right after a drag ended (a click following a drag does not count as a click). */
  const clickIfNotDragged = (fn: () => void): void => {
    if (didDrag.current) {
      didDrag.current = false
      return
    }
    fn()
  }

  // ---- 图层行与分组文件夹右键菜单（自动钳制视口边界防溢出） ---- / ---- Layer row and group folder context menus (auto-clamped to the viewport to prevent overflow) ----
  const clampMenuPos = (cx: number, cy: number, estH = 360): { x: number; y: number } => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    return {
      x: Math.max(8, Math.min(cx, vw - 210)),
      y: Math.max(8, Math.min(cy, vh - estH)),
    }
  }
  const openMenu = (e: ReactMouseEvent<HTMLElement>, layer: LayerSummary): void => {
    e.preventDefault()
    e.stopPropagation()
    setGroupMenu(null)
    setGroupSubmenuOpen(false)
    const p = clampMenuPos(e.clientX, e.clientY, 370)
    setMenu({ layer, x: p.x, y: p.y })
  }
  const closeMenu = (): void => {
    setMenu(null)
    setGroupSubmenuOpen(false)
    setLabelsSubmenuOpen(false)
  }
  const openGroupMenu = (e: ReactMouseEvent<HTMLElement>, group: LayerGroup): void => {
    e.preventDefault()
    e.stopPropagation()
    closeMenu()
    const p = clampMenuPos(e.clientX, e.clientY, 160)
    setGroupMenu({ group, x: p.x, y: p.y })
  }
  const submitNameModal = async (): Promise<void> => {
    if (!nameModal) return
    const trimmed = nameModal.value.trim()
    if (!trimmed) return
    const cur = nameModal
    setNameModal(null)
    if (cur.kind === 'rename-layer' && cur.targetId) {
      await action({ id: cur.targetId, action: 'rename', name: trimmed })
    } else if (cur.kind === 'new-group') {
      await action({ action: 'group-create', name: trimmed, ...(cur.targetId ? { id: cur.targetId } : {}) })
    } else if (cur.kind === 'rename-group' && cur.targetId) {
      await action({ action: 'group-rename', groupId: cur.targetId, name: trimmed })
    } else if (cur.kind === 'rename-map') {
      setBusy(true)
      try {
        const res = await apiFetch(sessionUrl(props.sessionId, '/webgis/workspace-maps'), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(props.sessionCwd ? { 'x-webgis-cwd': props.sessionCwd } : {}),
          },
          body: JSON.stringify({ action: 'rename', name: trimmed }),
        })
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean
          code?: string
          message?: string
          relativePath?: string
          workDir?: string | null
          mapsDir?: string | null
          maps?: WorkspaceMapSummary[]
        } | null
        if (!res.ok || !body?.ok) {
          showFileEntryToast(body?.code === 'NO_WORKSPACE' ? 'info' : 'fail', body?.message || `HTTP ${res.status}`, 5000)
          return
        }
        syncWorkspaceMeta(body)
        showFileEntryToast('ok', props.t('project.switcherRenamed', { name: trimmed }), 3200)
        props.onRefreshState?.()
      } catch (err) {
        showFileEntryToast('fail', err instanceof Error ? err.message : String(err), 5000)
      } finally {
        setBusy(false)
      }
    }
  }

  /** 从 Content-Disposition 解析下载文件名（优先 filename* UTF-8，回退 ASCII filename）。 / Parse the download filename from Content-Disposition (prefer filename* UTF-8, fall back to ASCII filename). */
  const parseDispositionFilename = (header: string | null): string | null => {
    if (!header) return null
    const mStar = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header)
    if (mStar?.[1]) {
      try {
        return decodeURIComponent(mStar[1].trim().replace(/^"|"$/g, ''))
      } catch {
        // fall through
      }
    }
    const mPlain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(header)
    return (mPlain?.[1] ?? mPlain?.[2] ?? '').trim() || null
  }

  /**
   * 触发附件下载：统一走 fetch → Blob → ObjectURL，显式指定 download 文件名并校验 HTTP 状态与类型，
   * 避免 Electron / 浏览器直链 `<a download="">` 出现默认名错成 `project-export.json` 或静默吞错空下载。
   *
   * Trigger an attachment download: always via fetch -> Blob -> ObjectURL, explicitly setting the download filename
   * and validating HTTP status and content type, avoiding Electron/browser direct `<a download="">` links
   * defaulting to `project-export.json` or silently swallowing errors into an empty download.
   */
  const downloadUrl = async (url: string, fallbackName: string, expectKind?: 'zip'): Promise<void> => {
    setBusy(true)
    try {
      const res = await apiFetch(url, { cache: 'no-store' })
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      if (!res.ok) {
        let detail = `HTTP ${res.status}`
        if (contentType.includes('json')) {
          const body = await res.json().catch(() => null) as { message?: string } | null
          if (body?.message) detail = body.message
        } else {
          const txt = await res.text().catch(() => '')
          if (txt.trim()) detail = txt.trim().slice(0, 160)
        }
        showFileEntryToast('fail', uiText(`保存失败：${detail}`, `Save failed: ${detail}`), 5500)
        return
      }
      if (expectKind === 'zip' && !contentType.includes('zip') && !contentType.includes('octet-stream')) {
        showFileEntryToast('fail', uiText('后端插件进程尚未重载新版 .zip 导出接口，请重启 DSH 后再试', 'The backend plugin has not reloaded the new .zip export endpoint. Restart DSH and try again.'), 6000)
        return
      }
      const blob = await res.blob()
      if (blob.size === 0) {
        showFileEntryToast('fail', uiText('导出内容为空，请重试', 'The export is empty. Please try again.'), 4500)
        return
      }
      const filename = parseDispositionFilename(res.headers.get('content-disposition')) || fallbackName
      const blobUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showFileEntryToast('fail', uiText(`保存失败：${msg}`, `Save failed: ${msg}`), 5500)
    } finally {
      setBusy(false)
    }
  }

  const hasLayers = props.layers.length > 0
  // 绝不把未知/空状态美化成“已保存”：有图层但服务端未给出状态时，默认显示“未保存到工作区”
  const autoSaveStatus: WorkspaceAutoSaveStatus | null = hasLayers
    ? (props.autoSave?.status && props.autoSave.status !== 'idle' ? props.autoSave.status : 'unsaved')
    : null
  // 页面首次显示「无工作区」胶囊时立即拉取一次工作区元信息，及时拿到 canBindWorkdir 与正确 hover 提示（只自动探测一次）。
  // Probe workspace metadata once when the "no workspace" pill first appears so canBindWorkdir and the tooltip are ready before the first click.
  const initialWorkspaceMetaProbedRef = useRef(false)
  useEffect(() => {
    if (autoSaveStatus === 'no-workspace' && !workspaceLoaded && !workspaceMapsLoading) {
      if (initialWorkspaceMetaProbedRef.current) return
      initialWorkspaceMetaProbedRef.current = true
      void refreshWorkspaceMaps()
    }
  }, [autoSaveStatus, workspaceLoaded, workspaceMapsLoading])
  const autoSavePath = props.autoSave?.relativePath
  const autoSaveExternalPath = props.autoSave?.externalPath
  const autoSaveLabel = autoSaveStatus === 'saved'
    ? props.t('project.autoSaved')
    : autoSaveStatus === 'saving'
      ? props.t('project.autoSaving')
      : autoSaveStatus === 'error'
        ? props.t('project.autoSaveError')
        : autoSaveStatus === 'external'
          ? props.t('project.autoSaveExternal')
          : autoSaveStatus === 'no-workspace'
            ? props.t('project.autoSaveNoWorkspace')
            : autoSaveStatus === 'unsaved'
              ? props.t('project.autoSaveUnsaved')
              : null
  const autoSaveTitle = autoSaveStatus === 'error'
    ? (props.autoSave?.error || props.t('project.autoSaveError'))
    : autoSaveStatus === 'saved' && autoSavePath
      ? props.t('project.autoSaveTip', { path: autoSavePath })
      : autoSaveStatus === 'saving'
        ? props.t('project.autoSaveSavingTip')
        : autoSaveStatus === 'unsaved'
          ? props.t('project.autoSaveUnsavedTip')
          : autoSaveStatus === 'external'
            ? props.t('project.autoSaveExternalTip', { path: autoSaveExternalPath || '' })
            : autoSaveStatus === 'no-workspace'
              ? (canBindWorkdir
                  ? props.t('project.autoSaveNoWorkspaceBindTip')
                  : (autoSaveExternalPath
                      ? props.t('project.autoSaveExternalNoWorkspaceTip', { path: autoSaveExternalPath })
                      : props.t('project.autoSaveNoWorkspaceTip')))
              : props.t('project.autoSaveIdleTip')
  const mapSwitcherTitle = autoSaveStatus === 'saved' && autoSavePath
    ? props.t('project.autoSaveTip', { path: autoSavePath })
    : autoSaveTitle
  const currentMapNote = autoSaveStatus === 'no-workspace'
    ? props.t('project.switcherCurrentNoWorkspace')
    : autoSaveStatus === 'external'
      ? props.t('project.switcherCurrentExternal', { path: autoSaveExternalPath || '' })
      : autoSaveStatus === 'unsaved'
        ? props.t('project.switcherCurrentUnsaved')
        : null
  const renameDisabled = busy || !hasLayers || (workspaceLoaded && !workspaceWorkDir)
  const renameDisabledTitle = workspaceLoaded && !workspaceWorkDir
    ? props.t('project.switcherRenameNoWorkspace')
    : !hasLayers
      ? props.t('project.switcherRenameEmpty')
      : undefined
  const currentMapPath = props.projectPath?.trim() || ''
  const currentMapIsWorkspaceDmap = Boolean(
    currentMapPath
    && /\.dmap$/i.test(currentMapPath)
    && props.autoSave?.status !== 'external'
    && props.autoSave?.status !== 'no-workspace'
    && !(workspaceLoaded && !workspaceWorkDir),
  )
  const deleteDisabled = busy || !currentMapIsWorkspaceDmap
  const deleteDisabledTitle = workspaceLoaded && !workspaceWorkDir
    ? props.t('layer.deleteNoWorkspaceTitle')
    : !currentMapPath
      ? props.t('layer.deleteNoFileTitle')
      : props.t('layer.deleteDisabledTitle')
  const deleteTargetLabel = props.autoSave?.relativePath
    || (currentMapPath ? `maps/${currentMapPath.split(/[\\/]/).pop()}` : (props.mapName?.trim() || ''))

  const effPos = pos ? { x: pos.x, y: Math.max(hudTop, pos.y) } : defaultPanelPos
  const availPanelMaxW = props.mapWidth && props.mapWidth > 0
    ? Math.max(180, props.mapWidth - effPos.x - PANEL_RIGHT_SAFE)
    : undefined

  // 已启用的插件菜单项（按 order 排序）：无任何菜单项时顶栏「插件中心」一键直达弹窗 / Visible plugin menu entries (sorted); none -> Plugins opens Plugin Center directly
  const visiblePluginMenuItems: Array<{ plugin: RuntimePluginSummary; entry: RuntimePluginMenuEntry }> = []
  for (const plugin of props.runtimePlugins ?? []) {
    if (!plugin.enabled) continue
    for (const entry of plugin.menuEntries) {
      visiblePluginMenuItems.push({ plugin, entry })
    }
  }
  visiblePluginMenuItems.sort((a, b) => (a.entry.order ?? 0) - (b.entry.order ?? 0) || a.entry.id.localeCompare(b.entry.id))
  const hasPluginMenuItems = visiblePluginMenuItems.length > 0
  const closeHeaderMenus = (): void => {
    setSwitcherPos(null)
    setAddMenuPos(null)
    setExportMenuPos(null)
    setSaveMenuPos(null)
    setPluginMenuPos(null)
  }
  const isQuietSaveState = autoSaveStatus === 'saved' || autoSaveStatus === 'saving'

  // 地图一级菜单（文档切换 / 保存态 / 添加 / SQL / 对比 / 导出 / 插件中心）：优先 Portal 到工作台顶栏，
  // 顶栏被显式关闭时降级为图层模块上方的独立工具条（保持与图层列表分离）。
  // Map-level menu (document switcher / save state / Add / SQL / Compare / Export / Plugins): portaled into the workbench
  // topbar; falls back to a standalone toolbar above the layer module when the topbar is explicitly off.
  const mapDocControls = (
    <>
      <button
        type="button"
        className={styles.layerMapSwitcherBtn}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          clickIfNotDragged(() => {
            const opening = !switcherPos
            closeHeaderMenus()
            if (!opening) return
            void refreshWorkspaceMaps()
            setSwitcherPos({ x: Math.round(rect.left), y: Math.round(rect.bottom + 6) })
          })
        }}
        title={mapSwitcherTitle}
      >
        <span className={styles.layerPanelTitleName}>{props.mapName || props.t('layer.unsavedMap')}</span>
        <span className={styles.layerMapSwitcherChevron} aria-hidden="true">▾</span>
      </button>
      {hasLayers && autoSaveStatus && autoSaveLabel && (
        <button
          type="button"
          className={
            isQuietSaveState
              ? styles.autoSaveQuiet
              : `${styles.autoSavePill}${autoSaveStatus === 'error' ? ` ${styles.autoSavePillError}` : ` ${styles.autoSavePillWarn}`}`
          }
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => {
            if (autoSaveStatus === 'no-workspace' && canBindWorkdir) {
              openBindWorkdirModal()
              return
            }
            void flushWorkspaceAutoSaveNow()
          }}
          title={autoSaveTitle}
          data-workbench-autosave=""
        >
          <span className={isQuietSaveState ? styles.autoSaveQuietDot : styles.autoSavePillDot} aria-hidden="true" />
          <span className={styles.autoSavePillLabel}>{autoSaveLabel}</span>
        </button>
      )}
    </>
  )

  const mapMenuControls = (
    <div className={styles.mapMenuGroup} role="toolbar" aria-label={props.t('layer.layersLabel')}>
      {!docSlot && mapDocControls}
      {!docSlot && <span className={styles.mapMenuDivider} aria-hidden="true" />}
      <button
        type="button"
        className={`${styles.mapMenuTrigger}${drawingOpen ? ` ${styles.mapMenuTriggerActive}` : ''}`}
        data-map-menu-action="add"
        aria-haspopup="menu"
        aria-expanded={Boolean(addMenuPos)}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          clickIfNotDragged(() => {
            const opening = !addMenuPos
            closeHeaderMenus()
            if (opening) setAddMenuPos({ x: Math.round(rect.left), y: Math.round(rect.bottom + 6) })
          })
        }}
        disabled={busy}
        title={props.t('layer.addMenuTitle')}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <AddMenuIcon className={styles.mapMenuIcon} />
        <span>{busy ? props.t('layer.importBusy') : props.t('layer.addBtn')}</span>
        <span className={styles.mapMenuCaret} aria-hidden="true">▾</span>
      </button>
      {layerPanelMenuExtensions.length === 0 ? (
        <button
          type="button"
          className={`${styles.mapMenuTrigger}${props.sqlStudioOpen ? ` ${styles.mapMenuTriggerActive}` : ''}`}
          data-map-menu-action="sql"
          aria-pressed={Boolean(props.sqlStudioOpen)}
          title={props.t('layer.sqlMenuTitle')}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => {
            clickIfNotDragged(() => {
              closeHeaderMenus()
              if (props.sqlStudioOpen) props.onCloseSqlStudio?.()
              else props.onOpenSqlStudio?.()
            })
          }}
        >
          <SqlMenuIcon className={styles.mapMenuIcon} />
          <span>{props.t('layer.sqlBtn')}</span>
        </button>
      ) : (
        <button
          type="button"
          className={`${styles.mapMenuTrigger}${exportMenuPos ? ` ${styles.mapMenuTriggerActive}` : ''}`}
          data-map-menu-action="analysis"
          aria-haspopup="menu"
          aria-expanded={Boolean(exportMenuPos)}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect()
            clickIfNotDragged(() => {
              const opening = !exportMenuPos
              closeHeaderMenus()
              if (opening) setExportMenuPos({ x: Math.round(rect.left), y: Math.round(rect.bottom + 6) })
            })
          }}
          title={props.t('layer.analysisMenuTitle')}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <AnalysisMenuIcon className={styles.mapMenuIcon} />
          <span>{props.t('layer.analysisBtn')}</span>
          <span className={styles.mapMenuCaret} aria-hidden="true">▾</span>
        </button>
      )}
      <button
        type="button"
        className={`${styles.mapMenuTrigger}${props.compareActive ? ` ${styles.mapMenuTriggerActive}` : ''}`}
        data-map-menu-action="compare"
        aria-pressed={Boolean(props.compareActive)}
        onClick={() => {
          clickIfNotDragged(() => {
            closeHeaderMenus()
            if (props.compareActive) props.onExitCompare?.()
            else props.onOpenCompare?.()
          })
        }}
        title={props.compareActive ? props.t('compare.exitTip') : props.t('compare.toolbarTip')}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <CompareMenuIcon className={styles.mapMenuIcon} />
        <span>{props.t('layer.compareBtn')}</span>
      </button>
      <button
        type="button"
        className={`${styles.mapMenuTrigger}${saveMenuPos ? ` ${styles.mapMenuTriggerActive}` : ''}`}
        data-map-menu-action="export"
        aria-haspopup="menu"
        aria-expanded={Boolean(saveMenuPos)}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          clickIfNotDragged(() => {
            const opening = !saveMenuPos
            closeHeaderMenus()
            if (opening) setSaveMenuPos({ x: Math.round(rect.left), y: Math.round(rect.bottom + 6) })
          })
        }}
        disabled={busy}
        title={props.t('project.saveMenuTitle')}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <ExportMenuIcon className={styles.mapMenuIcon} />
        <span>{props.t('project.saveBtn')}</span>
        <span className={styles.mapMenuCaret} aria-hidden="true">▾</span>
      </button>
      <button
        type="button"
        className={`${styles.mapMenuTrigger}${pluginMenuPos ? ` ${styles.mapMenuTriggerActive}` : ''}`}
        data-map-menu-action="plugins"
        aria-haspopup={hasPluginMenuItems ? 'menu' : 'dialog'}
        aria-expanded={hasPluginMenuItems ? Boolean(pluginMenuPos) : undefined}
        onClick={(e) => {
          if (!hasPluginMenuItems) {
            clickIfNotDragged(() => {
              closeHeaderMenus()
              props.onOpenPluginCenter?.()
            })
            return
          }
          const rect = e.currentTarget.getBoundingClientRect()
          clickIfNotDragged(() => {
            const opening = !pluginMenuPos
            closeHeaderMenus()
            if (opening) setPluginMenuPos({ x: Math.round(rect.left), y: Math.round(rect.bottom + 6) })
          })
        }}
        title={props.t('plugins.menuTitle')}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <PluginsMenuIcon className={styles.mapMenuIcon} />
        <span>{props.t('plugins.menuBtn')}</span>
        {hasPluginMenuItems && <span className={styles.mapMenuCaret} aria-hidden="true">▾</span>}
      </button>
    </div>
  )

  return (
    <>
      {docSlot && createPortal(<div className={styles.islandDocGroup}>{mapDocControls}</div>, docSlot)}
      {topbarMenuSlot && createPortal(mapMenuControls, topbarMenuSlot)}
      <input
        ref={fileRef}
        type="file"
        accept=".xlsx,.xls,.shp,.zip,.csv,.geojson,.json,.geojsonl,.geojsonseq,.ndjson,.mbtiles,.pmtiles,.parquet,.geoparquet,.gpkg,.kml,.kmz,.gpx,.topojson,.fgb,.tab,.mif,.dmap,.dmapkg,.rgispkg"
        hidden
        onChange={(e) => void onFileChange(e)}
      />
      {!open ? (
        <>
          {!topbarMenuSlot && (
            <div className={`${styles.mapMenuFallbackCard} ${styles.mapMenuFallbackCardCollapsed}`}>
              {mapMenuControls}
            </div>
          )}
          <button
            type="button"
            className={topbarMenuSlot ? styles.layerPanelPill : `${styles.layerPanelPill} ${styles.layerPanelPillWithMenu}`}
            style={{ maxWidth: 'calc(100% - 70px)' }}
            onClick={() => {
              autoCollapsedByWidthRef.current = false
              const mw = props.mapWidth ?? 0
              manualOpenAtNarrowRef.current = mw > 0 && mw < minExpandMapW
              if (mw > 0 && pos && pos.x + panelWidthNow + PANEL_RIGHT_SAFE > mw) {
                setPos({ x: Math.max(PANEL_POS_DEFAULT.x, mw - panelWidthNow - PANEL_RIGHT_SAFE), y: pos.y })
              }
              cancelPanelClose()
              setOpen(true)
            }}
            title={props.t('layer.panelIconTitle')}
          >
            <DuckMapMark />
            <LayersIcon />
            <span>{props.t('layer.panelToggle', { n: String(props.layers.length) })}</span>
            <span className={styles.layerPanelPillArrow} aria-hidden="true">▸</span>
          </button>
        </>
      ) : (
      <div
        className={`${styles.layerStack}${closing ? ` ${styles.layerStackClosing}` : ''}`}
        style={{
          left: effPos.x,
          ...(pos
            ? { top: `max(${pos.y}px, calc(var(--dm-map-top-inset, 0px) + ${PANEL_POS_DEFAULT.y}px))` }
            : {}),
        }}
      >
        {!topbarMenuSlot && (
          <div className={styles.mapMenuFallbackCard}>
            {mapMenuControls}
          </div>
        )}
        <div
          ref={panelRef}
          className={styles.layerPanel}
          data-layer-panel=""
          onContextMenu={(e) => e.preventDefault()}
          style={{
            ...(size?.w !== undefined ? { width: size.w } : {}),
            ...(size?.h !== undefined ? { height: size.h } : {}),
            ...(availPanelMaxW !== undefined ? { maxWidth: availPanelMaxW } : {}),
          }}
        >
          <div className={styles.layerPanelHead} onPointerDown={startDrag} title={props.t('layer.panelDragTitle')}>
            <button
              type="button"
              className={styles.layerPanelCollapseBtn}
              onClick={() => {
                clickIfNotDragged(() => {
                  autoCollapsedByWidthRef.current = false
                  manualOpenAtNarrowRef.current = false
                  props.onDrawingActive(false)
                  setDrawingOpen(false)
                  closePanelSmooth()
                })
              }}
              title={props.t('layer.collapseIconTitle')}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <span className={styles.layerPanelToggleArrow} aria-hidden="true">▴</span>
            </button>
            <span className={styles.layerPanelHeadIcon} aria-hidden="true"><LayersMiniIcon /></span>
            <span className={styles.layerPanelHeadTitle}>{props.t('layer.layersLabel')}</span>
            <span className={styles.layerCountBadge}>{props.layers.length}</span>
            <span className={styles.layerPanelHeadSpacer} />
            {/* 显示左侧栏：只在 DSH 左侧任务栏收起时出现，样式与图标沿用主程序自己的按钮 / Show sidebar: appears only when the DSH left sidebar is collapsed; style and icon reuse the host's own button */}
            {sidebarCollapsed && (
              <button
                type="button"
                className={styles.layerChromeBtn}
                title={props.t('layer.showSidebar')}
                aria-label={props.t('layer.showSidebar')}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => {
                  if (!showHostSidebar()) showFileEntryToast('fail', props.t('layer.showSidebarFailed'), 4000)
                }}
              >
                <HostIcon name="panel-left-outline" />
              </button>
            )}
          </div>
          {props.compareActive && (
            <div className={styles.layerCompareBanner} role="status" data-compare-banner="" title={props.t('layer.compareBanner')}>
              <span className={styles.layerCompareBannerText}>{props.t('layer.compareBannerShort')}</span>
              <button
                type="button"
                className={styles.layerCompareBannerLink}
                onClick={() => props.onOpenCompare?.()}
              >
                {props.t('layer.compareAdjustLink')}
              </button>
            </div>
          )}
          <div
            className={styles.layerList}
            onDragOver={(e) => {
              if (!dragId) return
              e.preventDefault()
            }}
            onDrop={(e) => {
              if (!dragId) return
              // 拖到空白列表区：若原图层在分组内则移出分组 / Dropped onto the empty list area: if the original layer was in a group, remove it from the group
              const draggingLayer = shownLayers.find((x) => x.id === dragId)
              if (draggingLayer?.groupId) {
                e.preventDefault()
                void action({ id: dragId, action: 'set-group', groupId: null })
              }
              setDragId(null)
              setDropIndex(null)
              setDropGroupId(null)
            }}
          >
            {shownLayers.length === 0 && (props.layerGroups?.length ?? 0) === 0 && (
              <div className={styles.layerEmpty}>{props.t('layer.empty')}</div>
            )}
            {(() => {
              const groups = props.layerGroups ?? []
              const validGroupIds = new Set(groups.map((g) => g.id))
              const renderLayerRow = (l: LayerSummary, displayIndex: number, indented = false): JSX.Element => (
                <div
                  key={l.id}
                  className={`${styles.layerRow}${indented ? ` ${styles.layerRowIndented}` : ''}${dragId === l.id ? ` ${styles.layerRowDragging}` : ''}${dropIndex === displayIndex && dragId !== null ? ` ${styles.layerRowDropTarget}` : ''}`}
                  onContextMenu={(e) => {
                    if (dragId) e.preventDefault()
                    else openMenu(e, l)
                  }}
                  onDragOver={(e) => {
                    if (!dragId) return
                    e.preventDefault()
                    e.stopPropagation()
                    e.dataTransfer.dropEffect = 'move'
                    if (dropIndex !== displayIndex) setDropIndex(displayIndex)
                    if (dropGroupId !== null) setDropGroupId(null)
                  }}
                  onDragLeave={() => {
                    if (dropIndex === displayIndex) setDropIndex(null)
                  }}
                  onDrop={(e) => {
                    if (!dragId) return
                    e.preventDefault()
                    e.stopPropagation()
                    const id = dragId
                    const draggingLayer = shownLayers.find((x) => x.id === id)
                    setDragId(null)
                    setDropIndex(null)
                    setDropGroupId(null)
                    if (draggingLayer && (draggingLayer.groupId ?? null) !== (l.groupId ?? null)) {
                      void action({ id, action: 'set-group', groupId: l.groupId ?? null })
                    }
                    moveToDisplayIndex(id, displayIndex)
                  }}
                >
                  <span
                    className={styles.layerGrip}
                    title={props.t('layer.dragHint')}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move'
                      e.dataTransfer.setData('text/plain', l.id)
                      setDragId(l.id)
                    }}
                    onDragEnd={() => {
                      setDragId(null)
                      setDropIndex(null)
                      setDropGroupId(null)
                    }}
                  >⋮⋮</span>
                  <label className={styles.layerVis} title={(visOverride[l.id] ?? l.visible) ? props.t('layer.visOn') : props.t('layer.visOff')}>
                    <input
                      type="checkbox"
                      checked={visOverride[l.id] ?? l.visible}
                      onChange={() => toggleVisible(l)}
                    />
                  </label>
                  <div className={styles.layerRowMain}>
                    <div className={styles.layerRowName} title={l.name}>{l.name}</div>
                    <div className={styles.layerRowMeta}>
                      {l.mode === 'tile3d' ? (
                        <>
                          <span className={styles.layerModeBadge}>3D Tiles</span>
                          {' · '}{l.tile3d?.provider === 'cesium-ion' ? `Cesium #${l.tile3d.ionAssetId ?? ''}` : (l.tile3d?.provider ?? 'url')}
                        </>
                      ) : l.mode === 'raster' ? (
                        <>
                          <span className={styles.layerModeBadge}>{(l.raster?.kind ?? 'xyz').toUpperCase()}</span>
                          {' · '}{props.t('addOnline.rasterBadgeDesc')}
                        </>
                      ) : l.mode === 'tile' && l.tile ? (
                        <>
                          <span className={styles.layerModeBadge} title={l.tile.sourcePath ?? l.tile.title ?? l.name}>
                            {l.tile.provider === 'mbtiles' ? 'MBTiles' : 'PMTiles'}
                          </span>
                          {' · '}{String(l.tile.format ?? '').toUpperCase()}
                          {typeof l.tile.minzoom === 'number' || typeof l.tile.maxzoom === 'number' ? (
                            <>
                              {' · '}{props.t('tile.zoomRange', {
                                min: String(l.tile.minzoom ?? 0),
                                max: String(l.tile.maxzoom ?? 24),
                              })}
                            </>
                          ) : null}
                          {' · '}
                          {l.tile.tileKind === 'vector'
                            ? props.t('tile.sublayersCount', {
                                n: String((l.tile.sublayers ?? []).filter((sl) => sl.visible !== false).length),
                              })
                            : props.t('tile.badgeRaster')}
                          {!l.tile.token || !l.tile.urlTemplate ? (
                            <span className={styles.layerModeBadge} title={props.t('tile.unavailable')}>⚠ {props.t('tile.unavailable')}</span>
                          ) : null}
                        </>
                      ) : (
                        <>
                          {l.where && l.filteredCount != null
                            ? props.t('layer.featureCountFiltered', {
                                x: String(l.filteredCount),
                                y: String(l.totalCount ?? l.featureCount),
                              })
                            : <>
                                {props.t('layer.featureCount', { n: String(l.featureCount) })}
                                {l.materialized === false && l.totalCount != null ? props.t('layer.sampledMeta', { total: fmtCount(l.totalCount, props.t) }) : ''}
                              </>}
                          {/* 状态标记统一排在要素数量之后、图层类型之前；图层类型固定在最后 / Status badges are ordered after the feature count and before the layer type; the layer type stays last */}
                          {l.where && <span className={styles.layerModeBadge}>{props.t('layer.filtered')}</span>}
                          {l.zoomRange && (l.zoomRange.min != null || l.zoomRange.max != null) && (
                            <span className={styles.layerModeBadge}>
                              {props.t('layer.zoomRangeMeta', {
                                min: String(l.zoomRange.min ?? 0),
                                max: String(l.zoomRange.max ?? 24),
                              })}
                            </span>
                          )}
                          {l.mode === 'trips' && <span className={styles.layerModeBadge}>Trips</span>}
                          {l.selectable === false && <span className={styles.layerModeBadge}>{props.t('layer.selectableOff')}</span>}
                          {' · '}{simpleGeometryTypes(l.geometryTypes, props.t)}
                        </>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={styles.layerRowMore}
                    title={props.t('layer.rowMore')}
                    aria-label={props.t('layer.rowMore')}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => openMenu(e, l)}
                  >⋯</button>
                </div>
              )

              return (
                <>
                  {groups.map((grp) => {
                    const members = shownLayers
                      .map((l, idx) => ({ l, idx }))
                      .filter(({ l }) => l.groupId === grp.id)
                    const allVis = members.length > 0 && members.every(({ l }) => (visOverride[l.id] ?? l.visible))
                    const anyVis = members.some(({ l }) => (visOverride[l.id] ?? l.visible))
                    return (
                      <div key={grp.id} className={styles.layerGroupBlock}>
                        <div
                          className={`${styles.layerGroupRow}${dropGroupId === grp.id ? ` ${styles.layerRowDropTarget}` : ''}`}
                          onContextMenu={(e) => openGroupMenu(e, grp)}
                          onDragOver={(e) => {
                            if (!dragId) return
                            e.preventDefault()
                            e.stopPropagation()
                            if (dropGroupId !== grp.id) setDropGroupId(grp.id)
                          }}
                          onDragLeave={() => {
                            if (dropGroupId === grp.id) setDropGroupId(null)
                          }}
                          onDrop={(e) => {
                            if (!dragId) return
                            e.preventDefault()
                            e.stopPropagation()
                            const id = dragId
                            setDragId(null)
                            setDropIndex(null)
                            setDropGroupId(null)
                            void action({ id, action: 'set-group', groupId: grp.id })
                          }}
                        >
                          <button
                            type="button"
                            className={styles.layerGroupChevron}
                            onClick={() => void action({ action: 'group-toggle-collapse', groupId: grp.id, collapsed: !grp.collapsed })}
                            aria-label={grp.collapsed ? 'expand' : 'collapse'}
                          >
                            {grp.collapsed ? '▸' : '▾'}
                          </button>
                          <label className={styles.layerVis}>
                            <input
                              type="checkbox"
                              checked={allVis}
                              ref={(el) => {
                                if (el) el.indeterminate = !allVis && anyVis
                              }}
                              onChange={() => {
                                const nextVis = !allVis
                                setVisOverride((prev) => {
                                  const next = { ...prev }
                                  for (const { l } of members) {
                                    next[l.id] = nextVis
                                    applyMapVisibilityNow(props.mapRef.current, l.id, nextVis)
                                  }
                                  return next
                                })
                                void action({ action: 'group-set-visible', groupId: grp.id, visible: nextVis })
                              }}
                            />
                          </label>
                          <span className={styles.layerGroupFolder} aria-hidden="true">📁</span>
                          <span className={styles.layerGroupName} title={grp.name}>
                            {grp.name}
                            <span className={styles.layerGroupCount}>({members.length})</span>
                          </span>
                          <button
                            type="button"
                            className={styles.layerRowMore}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => openGroupMenu(e, grp)}
                          >⋯</button>
                        </div>
                        {!grp.collapsed && members.map(({ l, idx }) => renderLayerRow(l, idx, true))}
                      </div>
                    )
                  })}
                  {shownLayers.map((l, displayIndex) => (
                    l.groupId && validGroupIds.has(l.groupId) ? null : renderLayerRow(l, displayIndex, false)
                  ))}
                </>
              )
            })()}
          </div>
          <span
            className={`${styles.layerResizeHandle} ${styles.layerResizeRight}`}
            title={props.t('layer.panelResizeTitle')}
            onPointerDown={startResize('x')}
            onDoubleClick={() => resetSize('x')}
          />
          <span
            className={`${styles.layerResizeHandle} ${styles.layerResizeBottom}`}
            title={props.t('layer.panelResizeTitle')}
            onPointerDown={startResize('y')}
            onDoubleClick={() => resetSize('y')}
          />
          <span
            className={`${styles.layerResizeHandle} ${styles.layerResizeCorner}`}
            title={props.t('layer.panelResizeTitle')}
            onPointerDown={startResize('both')}
            onDoubleClick={() => resetSize('both')}
          />
        </div>
        {drawingOpen && (DrawToolbarComp ? (
          <DrawToolbarComp
            mapRef={props.mapRef}
            sessionId={props.sessionId}
            t={props.t}
            onActiveChange={props.onDrawingActive}
            onDone={() => setDrawingOpen(false)}
          />
        ) : (
          <div className={styles.layerEmpty}>{props.t('layer.drawLoading')}</div>
        ))}
      </div>
      )}
      {switcherPos && (
        <div
          className={styles.layerMenuOverlay}
          onPointerDown={() => setSwitcherPos(null)}
          onContextMenu={(e) => {
            e.preventDefault()
            setSwitcherPos(null)
          }}
        >
          <div
            className={styles.layerMenu}
            style={{ left: switcherPos.x, top: switcherPos.y, minWidth: 224 }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.layerMenuTitle} title={workspaceMapsDir ?? undefined}>{props.t('project.switcherTitle')}</div>
            {workspaceMapsLoading ? (
              <div className={styles.layerEmpty}>{props.t('layer.importBusy')}</div>
            ) : workspaceLoaded && !workspaceWorkDir ? (
              <>
                <div className={styles.layerEmpty}>{props.t('project.switcherNoWorkspace')}</div>
                {canBindWorkdir && (
                  <button
                    type="button"
                    className={styles.layerMenuItem}
                    onClick={() => openBindWorkdirModal()}
                  >
                    {props.t('project.bindWorkdir')}
                  </button>
                )}
              </>
            ) : workspaceMaps.length === 0 ? (
              <div className={styles.layerEmpty}>{props.t('project.switcherEmpty')}</div>
            ) : (
              workspaceMaps.map((m) => (
                <button
                  key={m.path}
                  type="button"
                  className={`${styles.layerMenuItem} ${styles.layerMenuItemSplit}`}
                  title={m.relativePath}
                  onClick={() => void openWorkspaceMap(m.fileName)}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.name}</span>
                  {m.active && <span aria-hidden="true">✓</span>}
                </button>
              ))
            )}
            {workspaceWorkDir && currentMapNote && (
              <div className={styles.layerMenuNote}>{currentMapNote}</div>
            )}
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={styles.layerMenuItem}
              disabled={renameDisabled}
              title={renameDisabledTitle}
              onClick={() => {
                setSwitcherPos(null)
                setNameModal({ kind: 'rename-map', value: props.mapName?.trim() || '' })
              }}
            >
              {props.t('project.switcherRename')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              disabled={busy}
              onClick={() => void createNewWorkspaceMap()}
            >
              {props.t('project.switcherNew')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              disabled={busy}
              onClick={() => {
                setSwitcherPos(null)
                setLocalPathValue('')
                setLocalPathOpen(true)
              }}
            >
              {props.t('project.switcherOpenExternal')}
            </button>
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={`${styles.layerMenuItem} ${styles.layerMenuItemDanger}`}
              disabled={deleteDisabled}
              title={deleteDisabled ? deleteDisabledTitle : props.t('layer.deleteTitle')}
              onClick={() => {
                setSwitcherPos(null)
                setDeleteConfirmOpen(true)
              }}
            >
              {props.t('layer.deleteBtn')}
            </button>
          </div>
        </div>
      )}
      {addMenuPos && (
        <div
          className={styles.layerMenuOverlay}
          onPointerDown={() => setAddMenuPos(null)}
          onContextMenu={(e) => {
            e.preventDefault()
            setAddMenuPos(null)
          }}
        >
          <div
            className={styles.layerMenu}
            style={{ left: addMenuPos.x, top: addMenuPos.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.addDataFileTip')}
              onClick={() => {
                setAddMenuPos(null)
                fileRef.current?.click()
              }}
            >
              {props.t('layer.addDataFile')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('project.loadFromLocalPathTip')}
              onClick={() => {
                setAddMenuPos(null)
                setLocalPathValue('')
                setLocalPathOpen(true)
              }}
            >
              {props.t('project.loadFromLocalPath')}
            </button>
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.addOnlineTip')}
              onClick={() => {
                setAddMenuPos(null)
                setOnlineModalOpen(true)
              }}
            >
              {props.t('layer.addOnline')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.addDbTip')}
              onClick={() => {
                setAddMenuPos(null)
                setDbModalOpen(true)
              }}
            >
              {props.t('layer.addDb')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.addGraphicsTip')}
              onClick={() => {
                setAddMenuPos(null)
                setDrawingOpen((v) => !v)
              }}
            >
              {drawingOpen ? `${props.t('layer.addGraphics')} (${props.t('layer.createBtnClose')})` : props.t('layer.addGraphics')}
            </button>
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('layer.openMediaTip')}
              onClick={() => {
                setAddMenuPos(null)
                iframePanesStore.openPanel()
              }}
            >
              {props.t('layer.openMedia')}
            </button>
          </div>
        </div>
      )}
      {exportMenuPos && (
        <div
          className={styles.layerMenuOverlay}
          onPointerDown={() => setExportMenuPos(null)}
          onContextMenu={(e) => {
            e.preventDefault()
            setExportMenuPos(null)
          }}
        >
          <div
            className={styles.layerMenu}
            style={{ left: exportMenuPos.x, top: exportMenuPos.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.layerMenuItem}
              title={props.t('studio.openTitle')}
              onClick={() => {
                setExportMenuPos(null)
                props.onOpenSqlStudio?.()
              }}
            >
              {props.t('studio.openBtn')}
            </button>
            {layerPanelMenuExtensions.map((ext) => (
              <button
                key={ext.id}
                type="button"
                className={styles.layerMenuItem}
                title={ext.title}
                onClick={() => {
                  setExportMenuPos(null)
                  props.onOpenExtensionPanel?.(ext.id)
                }}
              >
                {ext.label ?? ext.title}
              </button>
            ))}
          </div>
        </div>
      )}
      {saveMenuPos && (
        <div
          className={styles.layerMenuOverlay}
          onPointerDown={() => setSaveMenuPos(null)}
          onContextMenu={(e) => {
            e.preventDefault()
            setSaveMenuPos(null)
          }}
        >
          <div
            className={styles.layerMenu}
            style={{ left: saveMenuPos.x, top: saveMenuPos.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.layerMenuItem}
              disabled={!props.onQuickExport}
              aria-label={props.t('export.quickDownload')}
              title={props.t('export.quickDownloadTip', { shortcut: quickExportShortcutLabel() })}
              onClick={() => {
                setSaveMenuPos(null)
                props.onQuickExport?.()
              }}
            >
              <span className={styles.layerMenuRowLabel}>
                <span className={styles.mapMenuIconBtn} aria-hidden="true"><QuickExportIcon /></span>
                <span>{props.t('export.quickDownload')}</span>
              </span>
              <span className={styles.layerMenuShortcut}>{quickExportShortcutLabel()}</span>
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              disabled={!props.onCopyPng}
              title={props.t('export.copyPngTip')}
              onClick={() => {
                setSaveMenuPos(null)
                props.onCopyPng?.()
              }}
            >
              <span>{props.t('export.copyPng')}</span>
            </button>
            {props.onExportMap && (
              <>
                <div className={styles.layerMenuDivider} />
                <button
                  type="button"
                  className={styles.layerMenuItem}
                  title={props.t('project.exportMap')}
                  onClick={() => {
                    setSaveMenuPos(null)
                    props.onExportMap?.()
                  }}
                >
                  <span>{props.t('export.layoutExport')}</span>
                </button>
              </>
            )}
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={styles.layerMenuItem}
              disabled={busy}
              title={props.t('project.packageMapTip')}
              onClick={() => {
                setSaveMenuPos(null)
                openPackageDialog('dmapkg')
              }}
            >
              {props.t('project.packageMap')}
            </button>
            {props.projectPath && (
              <>
                <div className={styles.layerMenuDivider} />
                <button
                  type="button"
                  className={styles.layerMenuItem}
                  onClick={() => {
                    setSaveMenuPos(null)
                    const p = props.projectPath!
                    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                      void navigator.clipboard.writeText(p).then(() => {
                        showFileEntryToast('ok', props.t('project.copyDmapPathOk', { path: p }), 3200)
                      }).catch(() => {
                        showFileEntryToast('ok', p, 4500)
                      })
                    } else {
                      showFileEntryToast('ok', p, 4500)
                    }
                  }}
                >
                  {props.t('project.copyDmapPath')}
                </button>
              </>
            )}
          </div>
        </div>
      )}
      {pluginMenuPos && (() => {
        const isZh = props.t('meta.lang') !== 'en'
        return (
          <div
            className={styles.layerMenuOverlay}
            onPointerDown={() => setPluginMenuPos(null)}
            onContextMenu={(e) => {
              e.preventDefault()
              setPluginMenuPos(null)
            }}
          >
            <div
              className={styles.layerMenu}
              style={{ left: pluginMenuPos.x, top: pluginMenuPos.y, minWidth: 188 }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              {visiblePluginMenuItems.length > 0 ? (
                visiblePluginMenuItems.map(({ plugin, entry }) => {
                  const locked = plugin.status === 'activation_required'
                  const label = resolvePluginText(entry.label, isZh, entry.id)
                  return (
                    <button
                      key={`${plugin.id}:${entry.id}`}
                      type="button"
                      className={styles.layerMenuItem}
                      title={plugin.message?.title ?? label}
                      onClick={() => {
                        setPluginMenuPos(null)
                        props.onOpenPluginEntry?.(plugin, entry)
                      }}
                    >
                      <span>{label}</span>
                      {locked && (
                        <span
                          style={{
                            marginLeft: 8,
                            padding: '0 5px',
                            borderRadius: 4,
                            fontSize: 10,
                            fontWeight: 600,
                            background: 'rgba(255, 200, 61, 0.16)',
                            color: '#e7a21a',
                            border: '1px solid rgba(231, 162, 26, 0.42)',
                          }}
                        >
                          {props.t('plugins.lockedBadge')}
                        </span>
                      )}
                    </button>
                  )
                })
              ) : (
                <div
                  style={{
                    padding: '6px 12px',
                    fontSize: 11.5,
                    opacity: 0.62,
                    userSelect: 'none',
                  }}
                >
                  {props.t('plugins.emptyMenu')}
                </div>
              )}
              <div className={styles.layerMenuDivider} />
              <button
                type="button"
                className={styles.layerMenuItem}
                onClick={() => {
                  setPluginMenuPos(null)
                  props.onOpenPluginCenter?.()
                }}
              >
                {props.t('plugins.centerItem')}
              </button>
            </div>
          </div>
        )
      })()}
      {menu && (() => {
        // 取图层列表里的最新数据（菜单打开期间修改标注设置后，菜单里的控件要跟着更新） / Read the latest data from the layer list (after label settings change while the menu is open, the menu controls must update too)
        const l = props.layers.find((x) => x.id === menu.layer.id) ?? menu.layer
        const isTile3d = l.mode === 'tile3d'
        const isRaster = l.mode === 'raster'
        const isTile = l.mode === 'tile'
        const isVector = !isTile3d && !isRaster && !isTile
        const tileActionDisabledTitle = isTile ? props.t('tile.unsupportedAction') : undefined
        const canPaste = Boolean(props.layerClipboard?.hasItem)
        const groups = props.layerGroups ?? []

        // 「显示标注」：与原符号系统里的地名标签设置相同 / "Show Labels": same place-name label settings as in the original symbology
        const labelFields = l.labelFields ?? []
        const labelsDisabled = (l.renderer === 'deck' && l.dataFormat === 'arrow') || labelFields.length === 0
        const labelsHint = l.renderer === 'deck' && l.dataFormat === 'arrow'
          ? props.t('style.labelsDisabledBig')
          : labelFields.length === 0
            ? props.t('style.labelsNoFields')
            : ''
        const baseStyle = resolveLayerStyle(l)
        const labelOverride = labelStyleOverride[l.id]
        const labelStyle = labelOverride ? { ...baseStyle, ...labelOverride } : baseStyle
        const labelsOn = Boolean(labelStyle.showLabels) && !labelsDisabled
        const activeLabelField = labelStyle.labelField && labelFields.includes(labelStyle.labelField)
          ? labelStyle.labelField
          : (pickDefaultLabelField(labelFields) ?? '')
        const setLabelStyle = (patch: LabelStylePatch): void => {
          setLabelStyleOverride((prev) => ({ ...prev, [l.id]: { ...(prev[l.id] ?? {}), ...patch } }))
          void action({ id: l.id, action: 'set-style', visualStyle: { ...labelStyle, ...patch } })
        }
        const toggleLabels = (): void => {
          if (labelsDisabled) return
          const field = activeLabelField
          setLabelStyle({ showLabels: !labelsOn, ...(field ? { labelField: field } : {}) })
        }
        return (
          <div
            className={styles.layerMenuOverlay}
            onPointerDown={closeMenu}
            onContextMenu={(e) => {
              e.preventDefault()
              closeMenu()
            }}
          >
            <div
              className={styles.layerMenu}
              style={{ left: menu.x, top: menu.y }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div className={styles.layerMenuTitle} title={l.name}>
                {l.name}
              </div>

              {(isVector || isTile3d || isTile) && (
                <button
                  type="button"
                  className={styles.layerMenuItem}
                  disabled={(isVector || isTile) && !l.bbox}
                  title={(isVector || isTile) && !l.bbox ? props.t('layer.zoomToLayerDisabled') : undefined}
                  onClick={() => {
                    if (isTile3d) props.onZoomToTile3D?.(l.id)
                    else props.onZoomToLayer?.(l)
                    closeMenu()
                  }}
                >
                  {props.t('layer.zoomToLayer')}
                </button>
              )}

              {isTile && (
                <>
                  <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                    {props.t('layer.attrTable')}
                  </button>
                  <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                    {props.t('layer.symbology')}
                  </button>
                  <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                    {props.t('style.modeGraduated')}
                  </button>
                  <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                    {props.t('layer.chartSymbol')}
                  </button>
                  <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                    {props.t('layer.showLabels')}
                  </button>
                </>
              )}

              {isVector && (
                <>
                  <button
                    type="button"
                    className={styles.layerMenuItem}
                    onClick={() => {
                      props.onShowAttributes(l)
                      closeMenu()
                    }}
                  >
                    {props.t('layer.attrTable')}
                  </button>
                  <button
                    type="button"
                    className={styles.layerMenuItem}
                    onClick={() => {
                      props.onShowStyle(l)
                      closeMenu()
                    }}
                  >
                    {props.t('layer.symbology')}
                  </button>
                  <div
                    className={styles.layerMenuSubWrap}
                    onMouseEnter={() => {
                      setLabelsSubmenuOpen(true)
                      setGroupSubmenuOpen(false)
                    }}
                  >
                    <button
                      type="button"
                      className={`${styles.layerMenuItem} ${styles.layerMenuItemSplit}`}
                      aria-expanded={labelsSubmenuOpen}
                      onClick={() => setLabelsSubmenuOpen((v) => !v)}
                    >
                      <span className={styles.layerMenuItemSplit}>
                        <span>{props.t('layer.showLabels')}</span>
                        {labelsOn && <span aria-hidden="true">✓</span>}
                      </span>
                      <span aria-hidden="true">▸</span>
                    </button>
                    {labelsSubmenuOpen && (
                      <div className={`${styles.layerSubmenu} ${styles.layerSubmenuLabels}`}>
                        <div className={styles.styleRow}>
                          <span className={styles.styleRowLabel}>{props.t('style.showLabels')}</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={labelsOn}
                            disabled={labelsDisabled}
                            className={`${styles.styleSwitch}${labelsOn ? ` ${styles.styleSwitchOn}` : ''}`}
                            onClick={toggleLabels}
                          >
                            <span className={styles.styleSwitchThumb} />
                          </button>
                        </div>
                        {labelsHint && <div className={styles.styleHint}>{labelsHint}</div>}
                        <div className={styles.styleRow}>
                          <label className={styles.styleRowLabel} htmlFor={`layer-label-field-${l.id}`}>
                            {props.t('style.labelField')}
                          </label>
                          <select
                            id={`layer-label-field-${l.id}`}
                            className={styles.styleSelect}
                            value={activeLabelField}
                            disabled={labelsDisabled}
                            onChange={(e) => setLabelStyle({ labelField: e.target.value })}
                          >
                            {labelFields.map((f) => (
                              <option key={f} value={f}>{f}</option>
                            ))}
                          </select>
                        </div>
                        <div className={styles.styleRow}>
                          <span className={styles.styleRowLabel}>{props.t('style.labelSize')}</span>
                          <div className={styles.styleSegGroup} role="group" aria-label={props.t('style.labelSize')}>
                            {(['sm', 'md', 'lg'] as const).map((sz) => (
                              <button
                                key={sz}
                                type="button"
                                className={`${styles.styleSegBtn}${labelStyle.labelSize === sz ? ` ${styles.styleSegBtnActive}` : ''}`}
                                onClick={() => setLabelStyle({ labelSize: sz })}
                                aria-pressed={labelStyle.labelSize === sz}
                              >
                                {props.t(sz === 'sm' ? 'style.sizeSm' : sz === 'md' ? 'style.sizeMd' : 'style.sizeLg')}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}

              {!isTile3d && (
                <>
                  {isVector && <div className={styles.layerMenuDivider} />}
                  <button
                    type="button"
                    className={styles.layerMenuItem}
                    disabled={isTile}
                    title={tileActionDisabledTitle}
                    onClick={() => {
                      if (isTile) return
                      void action({ id: l.id, action: 'copy' }).then((r) => {
                        if (r?.ok) showFileEntryToast('ok', r.message ?? props.t('layer.copiedToast', { name: l.name }), 2500)
                      })
                      closeMenu()
                    }}
                  >
                    {props.t('layer.copyLayer')}
                  </button>
                  <button
                    type="button"
                    className={styles.layerMenuItem}
                    disabled={!canPaste}
                    onClick={() => {
                      if (!canPaste) return
                      void action({ id: l.id, afterLayerId: l.id, action: 'paste' }).then((r) => {
                        if (r?.ok) showFileEntryToast('ok', r.message ?? props.t('layer.pastedToast'), 2500)
                      })
                      closeMenu()
                    }}
                  >
                    {props.t('layer.pasteLayer')}
                  </button>
                </>
              )}

              <div className={styles.layerMenuDivider} />

              <button
                type="button"
                className={styles.layerMenuItem}
                onClick={() => {
                  setNameModal({ kind: 'rename-layer', targetId: l.id, value: l.name })
                  closeMenu()
                }}
              >
                {props.t('layer.renameLayer')}
              </button>

              <div
                className={styles.layerMenuSubWrap}
                onMouseEnter={() => {
                  clearGroupSubmenuTimer()
                  setGroupSubmenuOpen(true)
                  setLabelsSubmenuOpen(false)
                }}
                onMouseLeave={() => {
                  clearGroupSubmenuTimer()
                  groupSubmenuTimerRef.current = window.setTimeout(() => {
                    groupSubmenuTimerRef.current = null
                    setGroupSubmenuOpen(false)
                  }, 180)
                }}
              >
                <button
                  type="button"
                  className={`${styles.layerMenuItem} ${styles.layerMenuItemSplit}`}
                  onClick={() => setGroupSubmenuOpen((v) => !v)}
                >
                  <span>{props.t('layer.groupMenu')}</span>
                  <span aria-hidden="true">▸</span>
                </button>
                {groupSubmenuOpen && (
                  <div className={styles.layerSubmenu}>
                    <button
                      type="button"
                      className={styles.layerMenuItem}
                      onClick={() => {
                        setNameModal({ kind: 'new-group', targetId: l.id, value: '' })
                        closeMenu()
                      }}
                    >
                      + {props.t('layer.groupNew')}
                    </button>
                    {groups.length > 0 && <div className={styles.layerMenuDivider} />}
                    {groups.map((g) => (
                      <button
                        key={g.id}
                        type="button"
                        className={`${styles.layerMenuItem} ${styles.layerMenuItemSplit}`}
                        onClick={() => {
                          void action({ id: l.id, action: 'set-group', groupId: g.id })
                          closeMenu()
                        }}
                      >
                        <span>{g.name}</span>
                        {l.groupId === g.id && <span aria-hidden="true">✓</span>}
                      </button>
                    ))}
                    {l.groupId && (
                      <>
                        <div className={styles.layerMenuDivider} />
                        <button
                          type="button"
                          className={styles.layerMenuItem}
                          onClick={() => {
                            void action({ id: l.id, action: 'set-group', groupId: null })
                            closeMenu()
                          }}
                        >
                          {props.t('layer.groupRemoveFrom')}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>

              {isVector && props.onOpenSqlStudio && (
                <button
                  type="button"
                  className={styles.layerMenuItem}
                  onClick={() => {
                    closeMenu()
                    props.onOpenSqlStudio?.(l.id)
                  }}
                >
                  {props.t('studio.menuOpenLayer')}
                </button>
              )}
              {isVector && layerLayerMenuExtensions
                .filter((ext) => !ext.visibleForLayer || ext.visibleForLayer(l))
                .map((ext) => (
                  <button
                    key={ext.id}
                    type="button"
                    className={styles.layerMenuItem}
                    title={ext.title}
                    onClick={() => {
                      closeMenu()
                      props.onOpenExtensionPanel?.(ext.id, { layerId: l.id })
                    }}
                  >
                    {ext.label ?? ext.title}
                  </button>
                ))}
              {isVector && (
                <button
                  type="button"
                  className={styles.layerMenuItem}
                  onClick={() => {
                    setExportLayer(l)
                    closeMenu()
                  }}
                >
                  {props.t('layer.exportFeaturesDlg')}
                </button>
              )}
              {isTile && (
                <button type="button" className={styles.layerMenuItem} disabled title={tileActionDisabledTitle}>
                  {props.t('layer.exportFeaturesDlg')}
                </button>
              )}

              <div className={styles.layerMenuDivider} />
              <button
                type="button"
                className={`${styles.layerMenuItem} ${styles.layerMenuItemDanger}`}
                onClick={() => {
                  void action({ id: l.id, action: 'remove' })
                  closeMenu()
                }}
              >
                {props.t('layer.removeShort')}
              </button>

              <div className={styles.layerMenuDivider} />
              <button
                type="button"
                className={styles.layerMenuItem}
                onClick={() => {
                  setPropsLayer(l)
                  closeMenu()
                }}
              >
                {props.t('layer.properties')}
              </button>
            </div>
          </div>
        )
      })()}
      {groupMenu && (
        <div
          className={styles.layerMenuOverlay}
          onPointerDown={() => setGroupMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault()
            setGroupMenu(null)
          }}
        >
          <div
            className={styles.layerMenu}
            style={{ left: groupMenu.x, top: groupMenu.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.layerMenuTitle} title={groupMenu.group.name}>
              📁 {groupMenu.group.name}
            </div>
            <button
              type="button"
              className={styles.layerMenuItem}
              onClick={() => {
                void action({ action: 'group-move', groupId: groupMenu.group.id, direction: 'up' })
                setGroupMenu(null)
              }}
            >
              {props.t('layer.groupMoveUp')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              onClick={() => {
                void action({ action: 'group-move', groupId: groupMenu.group.id, direction: 'down' })
                setGroupMenu(null)
              }}
            >
              {props.t('layer.groupMoveDown')}
            </button>
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={styles.layerMenuItem}
              onClick={() => {
                setNameModal({ kind: 'rename-group', targetId: groupMenu.group.id, value: groupMenu.group.name })
                setGroupMenu(null)
              }}
            >
              {props.t('layer.groupRename')}
            </button>
            <button
              type="button"
              className={styles.layerMenuItem}
              onClick={() => {
                void action({ action: 'group-ungroup', groupId: groupMenu.group.id })
                setGroupMenu(null)
              }}
            >
              {props.t('layer.groupUngroup')}
            </button>
            <div className={styles.layerMenuDivider} />
            <button
              type="button"
              className={`${styles.layerMenuItem} ${styles.layerMenuItemDanger}`}
              onClick={() => {
                void action({ action: 'group-remove', groupId: groupMenu.group.id })
                setGroupMenu(null)
              }}
            >
              {props.t('layer.groupRemove')}
            </button>
          </div>
        </div>
      )}
      {nameModal && (
        <div
          className={styles.projectModalBackdrop}
          role="dialog"
          aria-modal="true"
          onPointerDown={() => setNameModal(null)}
        >
          <div
            className={styles.projectModalCard}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.saveModalHead}>
              <div className={styles.projectModalTitle}>
                {nameModal.kind === 'rename-layer'
                  ? props.t('layer.renameTitle')
                  : nameModal.kind === 'new-group'
                    ? props.t('layer.groupNewTitle')
                    : nameModal.kind === 'rename-map'
                      ? props.t('project.switcherRenameTitle')
                      : props.t('layer.groupRenameTitle')}
              </div>
              <button type="button" className={styles.attrDrawerClose} onClick={() => setNameModal(null)} aria-label={props.t('attr.close')}>
                ×
              </button>
            </div>
            <input
              type="text"
              className={styles.saveNameInput}
              value={nameModal.value}
              autoFocus
              maxLength={100}
              onChange={(e) => setNameModal((m) => (m ? { ...m, value: e.target.value } : m))}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setNameModal(null)
                // 输入法组字时的回车是确认候选词，不提交 / During IME composition, Enter confirms a candidate and does not submit
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                if (e.key === 'Enter' && nameModal.value.trim()) void submitNameModal()
              }}
            />
            <div className={styles.projectModalActions}>
              <button type="button" className={styles.projectModalBtn} onClick={() => setNameModal(null)}>
                {props.t('project.cancelBtn')}
              </button>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
                disabled={!nameModal.value.trim()}
                onClick={() => void submitNameModal()}
              >
                {props.t('project.confirmBtn')}
              </button>
            </div>
          </div>
        </div>
      )}
      <LayerExportModal
        layer={exportLayer}
        selectedRowIndices={exportLayer ? props.selectionByLayer?.[exportLayer.id]?.rowIndices : undefined}
        selectedRids={exportLayer ? props.selectionByLayer?.[exportLayer.id]?.rids : undefined}
        serverSelectionId={exportLayer ? props.selectionByLayer?.[exportLayer.id]?.serverSelectionId : undefined}
        selectedCount={exportLayer ? props.selectionByLayer?.[exportLayer.id]?.totalCount : undefined}
        sessionId={props.sessionId}
        sessionCwd={props.sessionCwd}
        t={props.t}
        onClose={() => setExportLayer(null)}
      />
      <LayerPropertiesModal
        layer={propsLayer}
        sessionId={props.sessionId}
        selectionByLayer={props.selectionByLayer}
        t={props.t}
        onClose={() => setPropsLayer(null)}
        onUpdated={() => props.onRefreshState?.()}
      />
      {bindWorkdirOpen && (
        <div
          className={styles.projectModalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={props.t('project.bindWorkdirTitle')}
          onPointerDown={() => { if (!bindWorkdirBusy) setBindWorkdirOpen(false) }}
        >
          <div
            className={`${styles.projectModalCard} ${styles.localPathModal}`}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.projectModalTitle}>
              {props.t('project.bindWorkdirTitle')}
            </div>
            <div className={styles.projectModalDesc}>
              {props.t('project.bindWorkdirDesc')}
            </div>
            <input
              className={styles.localPathInput}
              type="text"
              autoFocus
              value={bindWorkdirValue}
              placeholder={props.t('project.bindWorkdirPh')}
              disabled={bindWorkdirBusy}
              onChange={(e) => {
                setBindWorkdirValue(e.target.value)
                if (bindWorkdirError) setBindWorkdirError(null)
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                if (e.key === 'Enter' && !bindWorkdirBusy) void submitBindWorkdir()
                if (e.key === 'Escape' && !bindWorkdirBusy) setBindWorkdirOpen(false)
              }}
            />
            {bindWorkdirError && (
              <div className={styles.saveStatusError}>{bindWorkdirError}</div>
            )}
            <div className={styles.projectModalActions}>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnGhost}`}
                disabled={bindWorkdirBusy}
                onClick={() => setBindWorkdirOpen(false)}
              >
                {props.t('multiLayer.cancel')}
              </button>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
                disabled={bindWorkdirBusy || !bindWorkdirValue.trim()}
                onClick={() => void submitBindWorkdir()}
              >
                {bindWorkdirBusy ? props.t('project.bindWorkdirLoading') : props.t('project.bindWorkdirConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}
      {localPathOpen && (
        <div
          className={styles.projectModalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={props.t('project.loadFromLocalPath')}
          onPointerDown={() => { if (!busy) setLocalPathOpen(false) }}
        >
          <div
            className={`${styles.projectModalCard} ${styles.localPathModal}`}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.projectModalTitle}>
              {props.t('project.loadFromLocalPath')}
            </div>
            <div className={styles.projectModalDesc}>
              {props.t('project.loadFromLocalPathDesc')}
            </div>
            <input
              className={styles.localPathInput}
              type="text"
              autoFocus
              value={localPathValue}
              placeholder={props.t('project.loadFromLocalPathPh')}
              disabled={busy}
              onChange={(e) => setLocalPathValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy) submitLocalPath()
                if (e.key === 'Escape' && !busy) setLocalPathOpen(false)
              }}
            />
            <div className={styles.projectModalActions}>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnGhost}`}
                disabled={busy}
                onClick={() => setLocalPathOpen(false)}
              >
                {props.t('multiLayer.cancel')}
              </button>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
                disabled={busy}
                onClick={() => submitLocalPath()}
              >
                {busy ? props.t('multiLayer.loading') : props.t('layer.localPathLoad')}
              </button>
            </div>
          </div>
        </div>
      )}
      {saveDialogOpen && (
        <div
          className={styles.projectModalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={props.t('project.saveAsDialogTitle')}
          onPointerDown={() => { if (!busy) closeSaveDialog() }}
        >
          <div
            className={`${styles.projectModalCard} ${styles.saveProjectModal}`}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.saveModalHead}>
              <div className={styles.projectModalTitle}>
                {props.t('project.saveAsDialogTitle')}
              </div>
              <button
                type="button"
                className={styles.attrDrawerClose}
                onClick={closeSaveDialog}
                aria-label={props.t('attr.close')}
              >
                ×
              </button>
            </div>
            <label className={styles.saveNameField}>
              <span className={styles.saveNameLabel}>{props.t('project.saveNameLabel')}</span>
              <input
                type="text"
                className={styles.saveNameInput}
                value={saveProjectName}
                placeholder={props.t('project.saveNamePh')}
                autoFocus
                onChange={(e) => setSaveProjectName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') closeSaveDialog()
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                }}
              />
            </label>
            <div className={styles.saveOptionList} role="radiogroup" aria-label={props.t('project.formatLabel')}>
              {SAVE_AS_FORMAT_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={saveAsFormat === opt.value}
                  className={`${styles.saveOptionBtn}${saveAsFormat === opt.value ? ` ${styles.saveOptionBtnPrimary}` : ''}`}
                  onClick={() => setSaveAsFormat(opt.value)}
                >
                  <span className={styles.saveOptionTitle}>{props.t(opt.title)}</span>
                  <span className={styles.saveOptionDesc}>{props.t(opt.hint)}</span>
                </button>
              ))}
            </div>
            {exportPlanLoading && (
              <div className={styles.saveStatusText}>{props.t('project.exportOptionsLoading')}</div>
            )}
            {exportPlanError && !exportPlanLoading && (
              <div className={styles.saveStatusError}>
                <div>{props.t('project.exportOptionsFailed', { msg: exportPlanError })}</div>
                <button
                  type="button"
                  className={styles.saveLinkBtn}
                  onClick={() => openPackageDialog(saveAsFormat, saveProjectName.trim() || undefined)}
                >
                  {props.t('project.retry')}
                </button>
              </div>
            )}
            {saveAsFormat === 'dmapkg' && exportPlan && !exportPlanLoading && (
              <div className={styles.savePackSection}>
                <div className={styles.savePackHead}>{props.t('project.packOptionsTitle')}</div>
                <div className={styles.saveOptionDesc}>{props.t('project.packOptionsHint')}</div>
                {exportPlan.items.length === 0 && (
                  <div className={styles.savePackNone} style={{ marginTop: 6 }}>{props.t('project.packOptionsEmpty')}</div>
                )}
                {PACK_CATEGORY_OPTIONS.map(({ category, title }) => {
                  const items = exportPlan.items.filter((item) => item.category === category)
                  return (
                    <div key={category} className={styles.savePackGroup}>
                      <div className={styles.savePackGroupTitle}>{props.t(title)}</div>
                      {items.length === 0
                        ? <div className={styles.savePackNone}>{props.t('project.packCategoryNone')}</div>
                        : items.map((item) => renderPackItem(item))}
                    </div>
                  )
                })}
                {(() => {
                  const memoryItems = exportPlan.items.filter((item) => item.category === 'memory')
                  if (memoryItems.length === 0) return null
                  return (
                    <div className={styles.savePackGroup}>
                      <div className={styles.savePackGroupTitle}>{props.t('project.packCategoryMemory')}</div>
                      {memoryItems.map((item) => renderPackItem(item))}
                    </div>
                  )
                })()}
              </div>
            )}
            {saveAsFormat === 'dmapkg' && exportPlan && !exportPlanLoading && (
              <div className={styles.saveSidecarNote}>{props.t('project.sidecarDmapkgNote')}</div>
            )}
            {(() => {
              const requiresPlan = saveAsFormat === 'dmapkg'
              const planReady = !requiresPlan || Boolean(exportPlan) && !exportPlanLoading && !exportPlanError
              const canConfirm = !busy && planReady && saveProjectName.trim().length > 0
              return (
                <div className={styles.saveModalActions}>
                  <button
                    type="button"
                    className={`${styles.projectModalBtn} ${styles.projectModalBtnGhost}`}
                    disabled={busy}
                    onClick={closeSaveDialog}
                  >
                    {props.t('project.cancelBtn')}
                  </button>
                  <button
                    type="button"
                    className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
                    disabled={!canConfirm}
                    onClick={() => {
                      if (canConfirm) void exportProjectFile(saveAsFormat)
                    }}
                  >
                    {props.t('project.confirmSaveAs')}
                  </button>
                </div>
              )
            })()}
          </div>
        </div>
      )}
      <AddOnlineServiceModal
        open={onlineModalOpen}
        sessionId={props.sessionId}
        sessionCwd={props.sessionCwd}
        t={props.t}
        onClose={() => setOnlineModalOpen(false)}
        onAdded={() => props.onRefreshState?.()}
      />
      <AddDatabaseModal
        open={dbModalOpen}
        sessionId={props.sessionId}
        t={props.t}
        onClose={() => setDbModalOpen(false)}
        onAdded={() => props.onRefreshState?.()}
      />
      {deleteConfirmOpen && (
        <div
          className={styles.projectModalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={props.t('layer.deleteConfirmTitle')}
          onPointerDown={() => setDeleteConfirmOpen(false)}
        >
          <div
            className={styles.projectModalCard}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className={styles.projectModalTitle}>{props.t('layer.deleteConfirmTitle')}</div>
            <div className={styles.projectModalDesc}>
              {props.t('layer.deleteConfirmDesc', { path: deleteTargetLabel || props.t('layer.deleteBtn') })}
            </div>
            <div className={styles.projectModalActions}>
              <button
                type="button"
                className={styles.projectModalBtn}
                disabled={busy}
                onClick={() => setDeleteConfirmOpen(false)}
              >
                {props.t('layer.deleteCancelBtn')}
              </button>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnDanger}`}
                disabled={busy || deleteDisabled}
                onClick={() => void deleteCurrentMap()}
              >
                {props.t('layer.deleteConfirmBtn')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
