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
import type { JSX } from 'react'
/**
 * 地图底部多图层属性表浮窗：
 * - 多图层 Tab 切换（打开状态下同时支持多个 layer 的属性）：
 *   · 从底部「所选要素」/ 按属性选择进入：仅列出有选中要素的图层，默认「仅所选」并显示过滤后的要素；
 *   · 从图层右键「属性表」进入：列出全部支持属性表的矢量图层，默认显示全部要素；
 * - 每个 Tab 独立保存「仅所选」、搜索过滤与分页状态；
 * - 顶部标签栏最右侧：全部取消（清空所有选中并保持属性表打开）+ 导出 GeoJSON + 关闭；
 * - 第二行工具栏：图层摘要 + 按属性选择 + 缩放至选中 + 清除当前图层选中 + 仅所选 + 筛选行；
 * - 导出 GeoJSON：导出多 Tab 各图层选中要素为 GeoJSON（导出弹窗可逐层勾选、命名，以及可选是否上图）；
 * - 表格：要素 ID + 属性列，选中行高亮；单击行选中并 pan 地图中心到该要素，双击行 zoom 到该要素。
 *
 * Bottom multi-layer attribute table drawer:
 * - Multi-layer tab switcher (multiple layers available while open):
 *   · Opened from bottom "Selected features" / select-by-attributes: only selected layers, selected-only by default;
 *   · Opened from layer context menu "Attribute Table": all attribute-capable vector layers, all rows by default;
 * - Per-tab state for selected-only toggle, search filter, and pagination;
 * - Top tab bar right side: Deselect All (clears all selections while keeping the table open) + Export GeoJSON + Close;
 * - Secondary toolbar: layer summary + select-by-attributes + zoom + clear + selected-only + search;
 * - Export GeoJSON: opens the export dialog for selected features across layers (per-layer selection/name and optional add-to-map);
 * - Table: feature ID + attribute columns, selected rows highlighted; single-click a row to select it and pan the map center to the feature, double-click to zoom to the feature.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Feature } from 'geojson'
import type { LayerSummary } from './gis-types.js'
import type { WebgisT } from './webgis-i18n.js'
import { sessionUrl } from './sessionUrl.js'
import type { MapSelectionState } from './use-map-selection.js'
import {
  attributeLayerFeatureCount,
  attributeTabBadgeCount,
  defaultAttributeTabFilter,
  resolveAttributeTabs,
  type AttributeDrawerSource,
  type AttributeTabFilter,
} from './attribute-table-utils.js'
import styles from './selection.module.css'

const PAGE_SIZE = 200
const MAX_CELL = 72
const INTERNAL_KEYS = new Set(['__i', '__layer', '__rid'])

export interface SelectionBottomDrawerProps {
  open: boolean
  layers: LayerSummary[]
  selection: MapSelectionState
  activeLayerId?: string | null
  /** 打开来源：`selection`（所选要素 / 按属性选择：仅选中图层、默认仅所选）或 `layer`（图层右键属性表：全部矢量图层、默认全部）。 / Open source: `selection` or `layer`. */
  source?: AttributeDrawerSource
  /** 外部打开请求自增序号：变化时重置各 Tab 过滤状态并按来源初始化。 / Monotonic external open request sequence: resets per-tab filters using the source on change. */
  openRequestSeq?: number
  onActiveLayerChange?: (layerId: string) => void
  /** 读取客户端已缓存的物化图层要素（用于完整显示属性与点击定位，减少往返请求）。 / Read client-cached materialized layer features (for full attributes and row-click zoom without extra round-trips). */
  getCachedFeatures?: (layerId: string) => Feature[] | null
  /** 解析单行几何（用于无完整属性缓存的轻量/远端分页表行点击定位）。 / Resolve a single row's geometry for light/remote paginated rows on click. */
  getRowFeature?: (layerId: string, rowIndex: number) => Feature | null
  sessionId?: string
  t?: WebgisT
  onClose: () => void
  onOpenAttrSelect: (layerId: string) => void
  onZoomToSelection: (layerId?: string) => void
  /** 双击属性表行：缩放到该要素（改变 zoom）。 / Double-click a table row: zoom to the feature (changes zoom). */
  onZoomToFeature: (layerId: string, feature: Feature, rowIndex?: number) => void
  /** 单击属性表行：地图中心平移到该要素（保持当前 zoom）。 / Single-click a table row: pan the map center to the feature (keeps current zoom). */
  onPanToFeature: (layerId: string, feature: Feature, rowIndex?: number) => void
  /** 清除属性表行点选对应的亮蓝地图高亮（Tab/筛选/翻页/关闭清空行选中时调用）。 / Clear the bright map highlight for the active table row (called when tab/filter/page/close resets the active row). */
  onClearRowHighlight?: () => void
  onOpenExportFeatures: () => void
  onClearSelection: () => void
  /** 单图层工具栏「清除选中」：仅清除指定图层的选中要素，不影响其他图层；未提供时退回 onClearSelection。 / Per-layer toolbar "Clear Selection": clear only the given layer's selection; falls back to onClearSelection. */
  onClearLayerSelection?: (layerId: string) => void
  /** 顶部「全部取消」：清空所有选中但保持属性表打开；未提供时退回 onClearSelection。 / Header "Deselect All": clear all selections while keeping the table open; falls back to onClearSelection. */
  onDeselectAll?: () => void
}

interface TableRowItem {
  id: number
  selected: boolean
  props: Record<string, unknown>
  feature: Feature | null
}

interface RemotePage {
  layerId: string
  page: number
  mode: 'all' | 'selected'
  selectionId?: string
  rows: Array<Record<string, unknown>>
  keys: string[]
  total: number
}

function fmtCell(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

function TableSmallIcon(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="1.6" stroke="currentColor" strokeWidth="1.6" />
      <path d="M3 9h18M9 9v11M3 14.5h18" stroke="currentColor" strokeWidth="1.3" />
      <path d="M3 5.6A1.6 1.6 0 0 1 4.6 4h14.8A1.6 1.6 0 0 1 21 5.6V9H3V5.6Z" fill="#3b82f6" />
    </svg>
  )
}

function FunnelSmallIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M3 5h18l-7 8v6l-4-2v-4L3 5Z" stroke="#60a5fa" strokeWidth="1.7" fill="rgba(59,130,246,0.22)" strokeLinejoin="round" />
    </svg>
  )
}

function ZoomSmallIcon(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="11" cy="11" r="6" stroke="currentColor" strokeWidth="1.8" />
      <path d="m15.8 15.8 4.4 4.4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

function ClearSmallIcon(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3.5" y="4" width="13.5" height="13.5" rx="1.5" stroke="currentColor" strokeWidth="1.6" strokeDasharray="3 2.2" />
      <circle cx="17.2" cy="17.2" r="4.5" fill="#ef4444" />
      <path d="m15.5 15.5 3.4 3.4m0-3.4-3.4 3.4" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

export function SelectionBottomDrawer(props: SelectionBottomDrawerProps): JSX.Element | null {
  const {
    open,
    layers,
    selection,
    activeLayerId: controlledLayerId,
    source = 'selection',
    openRequestSeq = 0,
    onActiveLayerChange,
    getCachedFeatures,
    getRowFeature,
    sessionId,
    t,
    onClose,
    onOpenAttrSelect,
    onZoomToSelection,
    onZoomToFeature,
    onPanToFeature,
    onClearRowHighlight,
    onOpenExportFeatures,
    onClearSelection,
    onClearLayerSelection,
    onDeselectAll,
  } = props

  const isEn = t?.('meta.lang') === 'en'

  // 多图层标签页：selection 来源为有选中要素的图层（无选中时回退全部矢量图层）；layer 来源为全部矢量图层。 / Tabs: selection source = selected layers (fallback all vector layers); layer source = all vector layers.
  const tabs = useMemo(() => resolveAttributeTabs(layers, selection, source), [layers, selection, source])
  const tabsKey = tabs.map((tab) => tab.layerId).join('|')

  const [internalLayerId, setInternalLayerId] = useState<string>('')
  const [tabFilters, setTabFilters] = useState<Record<string, AttributeTabFilter>>({})
  const [remote, setRemote] = useState<RemotePage | null>(null)
  const [remoteLoading, setRemoteLoading] = useState(false)
  const [activeRowId, setActiveRowId] = useState<number | null>(null)
  const fetchSeqRef = useRef(0)

  // 每次外部请求打开时，按来源重置所有 Tab 的过滤状态并回到有效默认图层。 / Reset all tab filters from the open source whenever an external open request fires.
  useEffect(() => {
    if (!open) return
    const next: Record<string, AttributeTabFilter> = {}
    for (const tab of resolveAttributeTabs(layers, selection, source)) {
      next[tab.layerId] = defaultAttributeTabFilter(source, tab.selection)
    }
    setTabFilters(next)
    setInternalLayerId('')
    setRemote(null)
    setRemoteLoading(false)
    setActiveRowId(null)
    fetchSeqRef.current += 1
    // 仅在打开/外部请求序号变化时重置；打开期间选中集变化由下方「补充新 Tab」逻辑处理。 / Reset only on open/request seq; selection changes while open are handled by the missing-tab effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, openRequestSeq])

  // 打开状态下新增的 Tab（如选中了另一个图层）补上默认过滤状态，不覆盖已有 Tab 的用户设置。 / Initialize filters for tabs added while open without overwriting existing tab settings.
  useEffect(() => {
    if (!open) return
    setTabFilters((prev) => {
      let changed = false
      const next = { ...prev }
      for (const tab of tabs) {
        if (!(tab.layerId in next)) {
          next[tab.layerId] = defaultAttributeTabFilter(source, tab.selection)
          changed = true
        }
      }
      return changed ? next : prev
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tabsKey, source])

  // 选中集变化后回到每个 Tab 的第一页，避免页码越界。 / Return every tab to page 1 after selection changes so pages never overflow.
  useEffect(() => {
    if (!open) return
    setTabFilters((prev) => {
      let changed = false
      const next: Record<string, AttributeTabFilter> = {}
      for (const [id, f] of Object.entries(prev)) {
        if (f.page !== 0) {
          next[id] = { ...f, page: 0 }
          changed = true
        } else {
          next[id] = f
        }
      }
      return changed ? next : prev
    })
  }, [selection.rev, open])

  const resolvedLayerId = useMemo(() => {
    if (controlledLayerId && tabs.some((tab) => tab.layerId === controlledLayerId)) return controlledLayerId
    if (internalLayerId && tabs.some((tab) => tab.layerId === internalLayerId)) return internalLayerId
    return tabs[0]?.layerId ?? ''
  }, [controlledLayerId, internalLayerId, tabs])

  const activeTab = tabs.find((tab) => tab.layerId === resolvedLayerId) ?? null
  const activeLayer = activeTab?.layer ?? null
  const activeSel = activeTab?.selection ?? (resolvedLayerId ? selection.byLayer[resolvedLayerId] ?? null : null)
  const activeFilter = resolvedLayerId
    ? tabFilters[resolvedLayerId] ?? defaultAttributeTabFilter(source, activeSel)
    : defaultAttributeTabFilter(source, null)
  const { onlySelected, search, page } = activeFilter

  // 图层 Tab、筛选、搜索或翻页变化后清除行选中态，避免高亮不存在的行；同时清掉地图上的亮蓝行高亮 / Clear active-row highlight when tab, filters, search, or page change so a stale row is never highlighted, and clear the bright map highlight for that row
  useEffect(() => {
    setActiveRowId(null)
    onClearRowHighlight?.()
  }, [resolvedLayerId, onlySelected, search, page])

  // 同步解析出的当前图层给上层（按属性选择等工具栏入口据此定位默认图层）。 / Sync resolved active layer upward (used by toolbar select-by-attributes defaults).
  useEffect(() => {
    if (open && resolvedLayerId) onActiveLayerChange?.(resolvedLayerId)
  }, [open, resolvedLayerId, onActiveLayerChange])

  const updateActiveFilter = (patch: Partial<AttributeTabFilter>): void => {
    if (!resolvedLayerId) return
    setTabFilters((prev) => {
      const cur = prev[resolvedLayerId] ?? defaultAttributeTabFilter(source, activeSel)
      return { ...prev, [resolvedLayerId]: { ...cur, ...patch } }
    })
  }

  const switchLayer = (id: string): void => {
    setInternalLayerId(id)
    onActiveLayerChange?.(id)
  }

  // 当「仅所选」关闭且本地没有完整缓存（或轻量层/大层），分页拉取 /webgis/layer-attrs / Paginate /webgis/layer-attrs when "Selected only" is off and full features are not cached locally
  const cachedFeatures = useMemo(
    () => (open && resolvedLayerId && getCachedFeatures ? getCachedFeatures(resolvedLayerId) : null),
    [open, resolvedLayerId, getCachedFeatures, selection.rev],
  )

  const needRemoteAllRows = open && !onlySelected && !!resolvedLayerId && !cachedFeatures
  // 「仅所选」超过本地预览上限（如 2 万+ 选中要素）且服务端持有选中集令牌：按页从 DuckDB 读取选中行属性。
  // Selected-only above the local preview cap (e.g. 20k+ selected) with a server selection token: page selected rows from DuckDB.
  const selectedPreviewLen = activeSel?.previewFeatures?.length ?? 0
  const needRemoteSelectedRows = open && onlySelected && !!resolvedLayerId
    && !!activeSel?.serverSelectionId
    && (activeSel.totalCount ?? 0) > selectedPreviewLen
  const remoteSelectionId = needRemoteSelectedRows ? activeSel?.serverSelectionId : undefined

  useEffect(() => {
    if ((!needRemoteAllRows && !needRemoteSelectedRows) || !resolvedLayerId) return
    const layerId = resolvedLayerId
    const requestPage = page
    const mode: 'all' | 'selected' = needRemoteSelectedRows ? 'selected' : 'all'
    const selId = mode === 'selected' ? remoteSelectionId : undefined
    const seq = ++fetchSeqRef.current
    setRemoteLoading(true)
    const q = `id=${encodeURIComponent(layerId)}&offset=${requestPage * PAGE_SIZE}&limit=${PAGE_SIZE}`
      + (selId ? `&selectionId=${encodeURIComponent(selId)}` : '')
    apiFetch(sessionUrl(sessionId, `/webgis/layer-attrs?${q}`), { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((d: { total?: number; keys?: string[]; rows?: Array<Record<string, unknown>> } | null) => {
        if (fetchSeqRef.current !== seq) return
        setRemote({
          layerId,
          page: requestPage,
          mode,
          ...(selId ? { selectionId: selId } : {}),
          total: typeof d?.total === 'number' ? d.total : (mode === 'selected' ? (activeSel?.totalCount ?? 0) : (activeLayer?.featureCount ?? 0)),
          keys: Array.isArray(d?.keys) ? d.keys.filter((k) => !INTERNAL_KEYS.has(k)) : [],
          rows: Array.isArray(d?.rows) ? d.rows : [],
        })
      })
      .catch(() => {
        if (fetchSeqRef.current !== seq) return
        setRemote({ layerId, page: requestPage, mode, ...(selId ? { selectionId: selId } : {}), total: 0, keys: [], rows: [] })
      })
      .finally(() => {
        if (fetchSeqRef.current === seq) setRemoteLoading(false)
      })
  }, [needRemoteAllRows, needRemoteSelectedRows, remoteSelectionId, resolvedLayerId, sessionId, page, activeLayer?.featureCount, activeSel?.totalCount])

  const selectedIndexSet = useMemo(() => {
    const set = new Set<number>()
    if (activeSel?.rowIndices) {
      for (const idx of activeSel.rowIndices) set.add(idx)
    }
    if (activeSel?.rids) {
      for (const rid of activeSel.rids) set.add(rid)
    }
    return set
  }, [activeSel])

  const remoteReady = remote
    && remote.layerId === resolvedLayerId
    && remote.page === page
    && remote.mode === (onlySelected ? 'selected' : 'all')
    && (onlySelected ? remote.selectionId === activeSel?.serverSelectionId : true)
    ? remote
    : null

  // 构造当前表格数据行与列头 / Build current table rows and column headers
  const { rows, keys, totalRows, waitingRemote } = useMemo<{
    rows: TableRowItem[]
    keys: string[]
    totalRows: number
    waitingRemote: boolean
  }>(() => {
    if (!open || !resolvedLayerId) return { rows: [], keys: [], totalRows: 0, waitingRemote: false }

    const keySet = new Set<string>()
    const collectKeys = (p: Record<string, unknown> | null | undefined): void => {
      if (!p) return
      for (const k of Object.keys(p)) {
        if (!INTERNAL_KEYS.has(k)) keySet.add(k)
      }
    }

    let rawItems: TableRowItem[] = []

    if (onlySelected) {
      if (needRemoteSelectedRows) {
        // 服务端选中集分页（超过本地预览上限时）：每页从 /webgis/layer-attrs?selectionId=... 拉取
        // Server-side selection paging (when selection exceeds local preview cap): fetch each page via /webgis/layer-attrs?selectionId=...
        const remoteRows = remoteReady?.rows ?? []
        const remoteKeys = remoteReady?.keys ?? []
        const items: TableRowItem[] = remoteRows.map((p, i) => ({
          id: typeof p.__rid === 'number' ? p.__rid : page * PAGE_SIZE + i,
          selected: true,
          props: p,
          feature: null,
        }))
        const q = search.trim().toLowerCase()
        const filtered = q
          ? items.filter((r) => String(r.id).includes(q) || remoteKeys.some((k) => fmtCell(r.props[k]).toLowerCase().includes(q)))
          : items
        return {
          rows: filtered,
          keys: remoteKeys,
          totalRows: remoteReady?.total ?? (activeSel?.totalCount ?? 0),
          waitingRemote: !remoteReady,
        }
      }
      if (activeSel?.previewFeatures && activeSel.previewFeatures.length > 0) {
        rawItems = activeSel.previewFeatures.map((f, i) => {
          const p = (f.properties ?? {}) as Record<string, unknown>
          collectKeys(p)
          const id = typeof p.__rid === 'number'
            ? p.__rid
            : typeof p.__i === 'number'
              ? p.__i
              : (activeSel.rowIndices?.[i] ?? activeSel.rids?.[i] ?? i)
          return { id, selected: true, props: p, feature: f }
        })
      } else if (activeSel?.rowIndices && cachedFeatures) {
        rawItems = activeSel.rowIndices
          .map((idx): TableRowItem | null => {
            const f = cachedFeatures[idx]
            if (!f) return null
            const p = (f.properties ?? {}) as Record<string, unknown>
            collectKeys(p)
            return { id: idx, selected: true, props: p, feature: f }
          })
          .filter((item): item is TableRowItem => item !== null)
      }
    } else if (cachedFeatures) {
      rawItems = cachedFeatures.map((f, idx) => {
        const p = (f.properties ?? {}) as Record<string, unknown>
        collectKeys(p)
        return {
          id: idx,
          selected: selectedIndexSet.has(idx),
          props: p,
          feature: f,
        }
      })
    } else {
      // 远端分页模式 / Remote pagination mode
      const wait = !remoteReady
      const remoteRows = remoteReady?.rows ?? []
      const remoteKeys = remoteReady?.keys ?? []
      const items: TableRowItem[] = remoteRows.map((p, i) => {
        // DuckDB 图层行带 __rid：行 id 直接用 __rid，便于回查几何与选中匹配；普通图层退回页序下标
        // DuckDB layer rows carry __rid: use it as the row id for geometry lookup / selection matching; regular layers fall back to page-order index
        const idx = typeof p.__rid === 'number' ? p.__rid : page * PAGE_SIZE + i
        return {
          id: idx,
          selected: selectedIndexSet.has(idx),
          props: p,
          feature: null,
        }
      })
      const q = search.trim().toLowerCase()
      const filtered = q
        ? items.filter((r) => String(r.id).includes(q) || remoteKeys.some((k) => fmtCell(r.props[k]).toLowerCase().includes(q)))
        : items
      return {
        rows: filtered,
        keys: remoteKeys,
        totalRows: remoteReady?.total ?? (activeLayer?.featureCount ?? 0),
        waitingRemote: wait,
      }
    }

    const allKeys = [...keySet]
    const q = search.trim().toLowerCase()
    const filtered = q
      ? rawItems.filter((r) => String(r.id).includes(q) || allKeys.some((k) => fmtCell(r.props[k]).toLowerCase().includes(q)))
      : rawItems
    return {
      rows: filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
      keys: allKeys,
      totalRows: filtered.length,
      waitingRemote: false,
    }
  }, [open, resolvedLayerId, onlySelected, search, page, activeSel, cachedFeatures, selectedIndexSet, remoteReady, activeLayer?.featureCount, needRemoteSelectedRows])

  if (!open) return null

  const layerTotalCount = activeLayer ? attributeLayerFeatureCount(activeLayer) : 0
  const layerSelectedCount = activeSel?.totalCount ?? 0
  const pages = Math.max(1, Math.ceil(totalRows / PAGE_SIZE))
  const curPage = Math.min(page + 1, pages)
  const truncatedPreview = onlySelected && layerSelectedCount > totalRows && !search.trim()

  /** 顶部「全部取消」：取消各 Tab 的「仅所选」并清空所有选中；父级负责在 selection 视图下保持浮窗打开。 / Header "Deselect All": turn off per-tab selected-only and clear all selections; parent keeps the drawer open in selection view. */
  const handleDeselectAll = (): void => {
    setTabFilters((prev) => {
      let changed = false
      const next: Record<string, AttributeTabFilter> = {}
      for (const [id, f] of Object.entries(prev)) {
        if (f.onlySelected) {
          next[id] = { ...f, onlySelected: false, page: 0 }
          changed = true
        } else {
          next[id] = f
        }
      }
      return changed ? next : prev
    })
    if (onDeselectAll) onDeselectAll()
    else onClearSelection()
  }

  return (
    <div
      className={styles.bottomDrawer}
      role="region"
      aria-label={t?.('attrTable.title') ?? (isEn ? 'Attribute Table' : '属性表')}
      data-attribute-drawer=""
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* 顶部标签栏 + 最右侧全局操作（全部取消 / 导出 GeoJSON 并上图 / 关闭） / Top tab bar + far-right global actions (Deselect All / Export GeoJSON & Add to Map / Close) */}
      <div className={styles.bottomTabBar}>
        <div className={styles.bottomTabsScroll} role="tablist" aria-label={isEn ? 'Layer attribute tabs' : '图层属性标签页'}>
          {tabs.map((tab) => {
            const tabFilter = tabFilters[tab.layerId] ?? defaultAttributeTabFilter(source, tab.selection)
            const active = tab.layerId === resolvedLayerId
            const tabSelectedCount = tab.selection?.totalCount ?? 0
            const tabBadgeCount = attributeTabBadgeCount(tab, tabFilter)
            return (
              <button
                key={tab.layerId}
                type="button"
                role="tab"
                aria-selected={active}
                data-attribute-tab={tab.layerId}
                className={`${styles.bottomTab}${active ? ` ${styles.bottomTabActive}` : ''}`}
                title={tab.layerName}
                onClick={() => switchLayer(tab.layerId)}
              >
                <span>{tab.layerName}</span>
                {tabSelectedCount > 0 && tabBadgeCount > 0 && (
                  <span className={styles.bottomTabCount}>{tabBadgeCount}</span>
                )}
              </button>
            )
          })}
        </div>
        <div className={styles.bottomTabActions}>
          <button
            type="button"
            className={styles.bottomHeaderBtn}
            disabled={selection.totalSelected === 0}
            title={t?.('attrTable.deselectAllTip') ?? (isEn ? 'Deselect all features across layers while keeping the attribute table open' : '取消所有图层的要素选中，并保持属性表打开')}
            data-attribute-deselect-all=""
            onClick={handleDeselectAll}
          >
            {t?.('attrTable.deselectAll') ?? (isEn ? 'Deselect All' : '全部取消')}
          </button>
          <button
            type="button"
            className={`${styles.bottomHeaderBtn} ${styles.bottomHeaderPrimaryBtn}`}
            disabled={selection.totalSelected === 0}
            title={t?.('attrTable.exportAddToMapTip') ?? (isEn ? 'Export selected features across tabs as GeoJSON and add them to the map' : '将选中要素导出为 GeoJSON 并作为新图层加载到地图（支持多图层）')}
            data-attribute-export=""
            onClick={onOpenExportFeatures}
          >
            {t?.('attrTable.exportAddToMap') ?? (isEn ? 'Export GeoJSON & Add to Map' : '导出 GeoJSON 并上图')}
          </button>
          <button
            type="button"
            className={styles.bottomHeaderBtn}
            title={isEn ? 'Close' : '关闭'}
            data-attribute-close=""
            onClick={onClose}
          >
            {t?.('attrTable.close') ?? (isEn ? 'Close' : '关闭')}
          </button>
        </div>
      </div>

      {/* 顶部工具栏（严格对齐 RustGIS 截屏） / Top toolbar (aligned with RustGIS layout) */}
      <div className={styles.bottomBar}>
        <div className={styles.bottomLayerSummary}>
          <TableSmallIcon />
          <span className={styles.bottomLayerName} title={activeLayer?.name ?? activeSel?.layerName ?? ''}>
            {activeLayer?.name ?? activeSel?.layerName ?? (isEn ? 'No Layer' : '未选择图层')}
          </span>
          <span className={styles.bottomCountText}>
            {isEn
              ? `${layerSelectedCount} selected, ${layerTotalCount} total`
              : `已选择 ${layerSelectedCount} 项，共 ${layerTotalCount} 项`}
          </span>
        </div>

        <button
          type="button"
          className={styles.bottomToolBtn}
          disabled={!resolvedLayerId}
          title={isEn ? 'Select by Attributes' : '按属性选择'}
          onClick={() => { if (resolvedLayerId) onOpenAttrSelect(resolvedLayerId) }}
        >
          <FunnelSmallIcon />
          <span>{isEn ? 'Select by Attributes' : '按属性选择'}</span>
        </button>

        <button
          type="button"
          className={`${styles.bottomToolBtn} ${styles.bottomToolIconBtn}`}
          disabled={selection.totalSelected === 0}
          title={isEn ? 'Zoom to Selection' : '缩放至选中要素'}
          aria-label={isEn ? 'Zoom to Selection' : '缩放至选中'}
          onClick={() => onZoomToSelection(resolvedLayerId || undefined)}
        >
          <ZoomSmallIcon />
        </button>

        <button
          type="button"
          className={`${styles.bottomToolBtn} ${styles.bottomToolIconBtn}`}
          disabled={!resolvedLayerId || layerSelectedCount === 0}
          title={isEn ? 'Clear selection in this layer' : '清除当前图层的选中要素'}
          aria-label={isEn ? 'Clear Layer Selection' : '清除当前图层选中'}
          data-attribute-clear-layer=""
          onClick={() => {
            if (!resolvedLayerId) return
            if (onClearLayerSelection) onClearLayerSelection(resolvedLayerId)
            else onClearSelection()
          }}
        >
          <ClearSmallIcon />
        </button>

        <label className={styles.bottomOnlySelected}>
          <input
            type="checkbox"
            checked={onlySelected}
            onChange={(e) => updateActiveFilter({ onlySelected: e.target.checked, page: 0 })}
          />
          <span>{isEn ? 'Selected only' : '仅所选'}</span>
        </label>

        <input
          type="search"
          className={styles.bottomSearchInput}
          value={search}
          placeholder={isEn ? 'Filter rows...' : '筛选行...'}
          onChange={(e) => updateActiveFilter({ search: e.target.value, page: 0 })}
        />

      </div>

      {/* 属性表格主体 / Attribute table body */}
      <div className={styles.bottomTableWrap}>
        {tabs.length === 0 ? (
          <div className={styles.bottomEmpty}>
            {isEn ? 'No layers with attribute tables' : '当前没有可显示属性的图层'}
          </div>
        ) : waitingRemote || ((needRemoteAllRows || needRemoteSelectedRows) && remoteLoading && rows.length === 0) ? (
          <div className={styles.bottomEmpty}>{isEn ? 'Loading attributes…' : '正在加载属性…'}</div>
        ) : rows.length === 0 ? (
          <div className={styles.bottomEmpty}>
            {onlySelected
              ? (isEn ? 'No selected features in this layer' : '当前图层暂无选中要素')
              : (isEn ? 'No matching rows' : '暂无匹配记录')}
          </div>
        ) : (
          <table className={styles.bottomTable}>
            <thead>
              <tr>
                <th className={styles.bottomRowIdCell}>{isEn ? 'Feature ID' : '要素 ID'}</th>
                {keys.map((k) => (
                  <th key={k} title={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const active = activeRowId === row.id
                return (
                <tr
                  key={row.id}
                  className={`${styles.bottomRow}${row.selected ? ` ${styles.bottomRowSelected}` : ''}${active ? ` ${styles.bottomRowActive}` : ''}`}
                  data-attribute-row-active={active ? '' : undefined}
                  aria-selected={active}
                  title={isEn ? 'Click to pan to feature; double-click to zoom' : '单击平移至该要素，双击缩放到该要素'}
                  onClick={(e) => {
                    // 双击会先触发两次 click，只在首次 click 处理平移 / Double-click fires click twice first; only handle pan on the first click
                    if (e.detail > 1) return
                    setActiveRowId(row.id)
                    const feat = row.feature ?? (resolvedLayerId ? getRowFeature?.(resolvedLayerId, row.id) : null)
                    if (feat && resolvedLayerId) {
                      onPanToFeature(resolvedLayerId, feat, row.id)
                    }
                  }}
                  onDoubleClick={(e) => {
                    e.preventDefault()
                    setActiveRowId(row.id)
                    const feat = row.feature ?? (resolvedLayerId ? getRowFeature?.(resolvedLayerId, row.id) : null)
                    if (feat && resolvedLayerId) {
                      onZoomToFeature(resolvedLayerId, feat, row.id)
                    }
                  }}
                >
                  <td className={styles.bottomRowIdCell}>{row.id + 1}</td>
                  {keys.map((k) => {
                    const full = fmtCell(row.props[k])
                    const display = full.length > MAX_CELL ? `${full.slice(0, MAX_CELL)}…` : full
                    return (
                      <td key={k} title={full.length > MAX_CELL ? full : undefined}>
                        {display}
                      </td>
                    )
                  })}
                </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* 底部翻页/截断提示条 / Footer pagination & truncation notice bar */}
      {(totalRows > PAGE_SIZE || truncatedPreview) && (
        <div className={styles.bottomPager}>
          <span>
            {truncatedPreview
              ? (isEn
                ? `Showing preview of ${totalRows} / ${layerSelectedCount} selected features (download includes all)`
                : `预览前 ${totalRows} / ${layerSelectedCount} 个选中要素（下载将包含全部）`)
              : (isEn ? `Page ${curPage} / ${pages} (${totalRows} rows)` : `第 ${curPage} / ${pages} 页（共 ${totalRows} 行）`)}
          </span>
          {totalRows > PAGE_SIZE && (
            <div className={styles.bottomPagerActions}>
              <button
                type="button"
                className={styles.bottomPagerBtn}
                disabled={curPage <= 1}
                onClick={() => updateActiveFilter({ page: Math.max(0, page - 1) })}
              >
                {isEn ? 'Prev' : '上一页'}
              </button>
              <button
                type="button"
                className={styles.bottomPagerBtn}
                disabled={curPage >= pages}
                onClick={() => updateActiveFilter({ page: page + 1 })}
              >
                {isEn ? 'Next' : '下一页'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
