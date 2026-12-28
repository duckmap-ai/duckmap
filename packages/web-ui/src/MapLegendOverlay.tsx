/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 画布图例浮层：渲染统一 LegendModel 展平后的展示行；支持四角切换、折叠、空态自动隐藏与抽屉避让。
 * 点击条目的高亮/筛选回调为后续对比与筛选能力预留。
 *
 * On-canvas legend overlay: renders the flattened LegendDisplayRow list from the unified legend model.
 * Supports four-corner switching, collapsing, auto-hide when empty, and drawer avoidance.
 */
import type { CSSProperties, JSX } from 'react'
import { useState } from 'react'
import type { WebgisT } from './webgis-i18n.js'
import {
  LEGEND_COLLAPSED_STORAGE_KEY,
  LEGEND_CORNER_STORAGE_KEY,
  LEGEND_CORNERS,
  legendCornerLabel,
  type LegendCorner,
  type LegendDisplayRow,
  type LegendEntryRole,
  type LegendSymbol,
} from './legend-model.js'
import styles from './webgis.module.css'

export interface LegendEntryClick {
  groupId: string
  entryId: string
  layerId: string
  role: LegendEntryRole
  value?: string
  range?: [number | null, number | null]
  active: boolean
}

export interface MapLegendOverlayProps {
  rows: readonly LegendDisplayRow[]
  t: WebgisT
  corner: LegendCorner
  collapsed: boolean
  onCornerChange: (corner: LegendCorner) => void
  onCollapsedChange: (collapsed: boolean) => void
  /** 面板标题 / 折叠胶囊文字 / region aria-label；缺省回退 legend.title。 / Panel/pill title and region aria-label; defaults to legend.title. */
  title?: string
  /** 是否显示四角切换按钮（对比双图例传 false 固定锚点）。 / Whether to show the corner switch button (false keeps a fixed anchor). */
  allowCornerSwitch?: boolean
  /** 追加到根节点的额外类名。 / Extra class appended to the root node. */
  className?: string
  /** 右侧样式抽屉打开（320px）时避让。 / Avoid the right style drawer (320px) when open. */
  styleDrawerOpen?: boolean
  /** 底部抽屉打开时避让状态条/抽屉。 / Avoid the bottom drawer when open. */
  bottomDrawerOpen?: boolean
  /** 左侧图层面板展开时，左上角让出面板列。 / Avoid the layer panel column for the top-left corner. */
  layerPanelOpen?: boolean
  /** 预留：点击条目高亮/筛选；不传则条目为纯展示。 / Reserved: entry click for highlight/filter; omitted in read-only mode. */
  activeEntryIds?: ReadonlySet<string>
  onEntryClick?: (entry: LegendEntryClick) => void
}

function readCorner(): LegendCorner {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LEGEND_CORNER_STORAGE_KEY)
      if (raw && (LEGEND_CORNERS as readonly string[]).includes(raw)) return raw as LegendCorner
    }
  } catch { /* ignore storage failures */ }
  return 'bottom-left'
}

function readCollapsed(): boolean {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LEGEND_COLLAPSED_STORAGE_KEY)
      if (raw === '1' || raw === 'true') return true
    }
  } catch { /* ignore storage failures */ }
  return false
}

/** 图例位置/折叠偏好（localStorage 持久化）；MapView 持有，便于快速导出复用。 / Persisted legend position/collapse prefs. */
export function useLegendOverlayPrefs(): {
  corner: LegendCorner
  setCorner: (corner: LegendCorner) => void
  collapsed: boolean
  setCollapsed: (collapsed: boolean) => void
} {
  const [corner, setCornerState] = useState<LegendCorner>(() => readCorner())
  const [collapsed, setCollapsedState] = useState<boolean>(() => readCollapsed())

  const setCorner = (next: LegendCorner): void => {
    setCornerState(next)
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(LEGEND_CORNER_STORAGE_KEY, next) } catch { /* ignore */ }
  }
  const setCollapsed = (next: boolean): void => {
    setCollapsedState(next)
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(LEGEND_COLLAPSED_STORAGE_KEY, next ? '1' : '0') } catch { /* ignore */ }
  }
  return { corner, setCorner, collapsed, setCollapsed }
}

function swatchStyleFor(symbol: LegendSymbol): CSSProperties {
  if (symbol.kind === 'fill') {
    return {
      background: symbol.fill,
      border: symbol.stroke ? `1px solid ${symbol.stroke}` : undefined,
      borderRadius: 2,
    }
  }
  if (symbol.kind === 'line') {
    const width = Math.max(1, Math.min(4, Math.round(symbol.strokeWidth ?? 2)))
    return {
      width: 16,
      height: 0,
      borderTop: `${width}px ${symbol.lineStyle === 'dashed' ? 'dashed' : symbol.lineStyle === 'dotted' ? 'dotted' : 'solid'} ${symbol.stroke}`,
    }
  }
  if (symbol.kind === 'circle') {
    const size = Math.max(6, Math.min(14, Math.round((symbol.radiusPx ?? 4) * 2)))
    return {
      width: size,
      height: size,
      borderRadius: '50%',
      background: symbol.fill,
      border: symbol.stroke ? `1px solid ${symbol.stroke}` : undefined,
    }
  }
  if (symbol.kind === 'gradient') {
    const colors = symbol.colors.length >= 2 ? symbol.colors : ['#e2e8f0', '#1e293b']
    return {
      width: 24,
      height: 10,
      borderRadius: 2,
      background: `linear-gradient(90deg, ${colors.join(', ')})`,
      border: `1px solid ${symbol.stroke ?? 'rgba(15,23,42,0.2)'}`,
    }
  }
  if (symbol.kind === 'icon') {
    return {
      background: symbol.fallbackFill,
      border: symbol.fallbackStroke ? `1px solid ${symbol.fallbackStroke}` : undefined,
      borderRadius: 3,
    }
  }
  return {}
}

function LegendSwatch({ symbol }: { symbol: LegendSymbol }): JSX.Element {
  if (symbol.kind === 'chart') {
    const series = symbol.chart.series
    if (symbol.chart.type === 'pie') {
      const stops: string[] = []
      if (series.length === 0) stops.push('#94a3b8 0 100%')
      else {
        const step = 100 / series.length
        series.forEach((s, i) => stops.push(`${s.color} ${i * step}% ${(i + 1) * step}%`))
      }
      return (
        <span
          className={styles.legendSwatch}
          aria-hidden="true"
          style={{
            background: `conic-gradient(${stops.join(', ')})`,
            borderRadius: '50%',
            border: `1px solid ${symbol.chart.outlineColor ?? '#475569'}`,
          }}
        />
      )
    }
    return (
      <span
        className={`${styles.legendSwatch} ${styles.legendSwatchChartBar}`}
        aria-hidden="true"
        style={{
          background: symbol.chart.backgroundColor ?? '#ffffff',
          border: `1px solid ${symbol.chart.outlineColor ?? '#475569'}`,
          padding: 2,
        }}
      >
        {series.slice(0, 4).map((s, i) => (
          <span
            key={`${s.field}-${i}`}
            style={{ flex: 1, background: s.color, borderRadius: 1, height: `${55 + ((i + 1) / Math.max(1, series.length)) * 35}%` }}
          />
        ))}
      </span>
    )
  }
  return <span className={styles.legendSwatch} aria-hidden="true" style={swatchStyleFor(symbol)} />
}

function rowNoteOf(row: LegendDisplayRow): string | undefined {
  if (row.kind === 'overflow') return undefined
  return row.note
}

/**
 * 画布图例浮层。rows 为空时返回 null（自动隐藏）。
 * On-canvas legend overlay; renders nothing when rows is empty.
 */
export function MapLegendOverlay(props: MapLegendOverlayProps): JSX.Element | null {
  const {
    rows,
    t,
    corner,
    collapsed,
    onCornerChange,
    onCollapsedChange,
    styleDrawerOpen = false,
    bottomDrawerOpen = false,
    layerPanelOpen = false,
    title,
    allowCornerSwitch = true,
    className,
    activeEntryIds,
    onEntryClick,
  } = props

  if (rows.length === 0) return null
  const entryCount = rows.reduce((n, row) => n + (row.kind === 'entry' ? 1 : 0), 0)
  const cornerLabel = legendCornerLabel(corner, t)
  const nextCorner = LEGEND_CORNERS[(LEGEND_CORNERS.indexOf(corner) + 1) % LEGEND_CORNERS.length]!
  const resolvedTitle = title ?? t('legend.title')
  const rootClass = [
    styles.mapLegendOverlay,
    collapsed ? styles.mapLegendCollapsed : '',
    corner === 'top-right' ? styles.mapLegendTopRight : '',
    corner === 'bottom-right' ? styles.mapLegendBottomRight : '',
    corner === 'bottom-left' ? styles.mapLegendBottomLeft : '',
    corner === 'top-left' ? styles.mapLegendTopLeft : '',
    className ?? '',
  ].filter(Boolean).join(' ')

  return (
    <div
      className={rootClass}
      data-legend-corner={corner}
      data-style-drawer={styleDrawerOpen ? 'true' : 'false'}
      data-bottom-drawer={bottomDrawerOpen ? 'true' : 'false'}
      data-layer-panel={layerPanelOpen ? 'true' : 'false'}
      role="region"
      aria-label={resolvedTitle}
    >
      {collapsed ? (
        <button
          type="button"
          className={styles.legendPill}
          onClick={() => onCollapsedChange(false)}
          title={t('legend.expand')}
          aria-label={t('legend.expand')}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className={styles.legendPillIcon}>
            <rect x="1" y="1.5" width="10" height="2" rx="1" fill="currentColor" opacity="0.75" />
            <rect x="1" y="5" width="7" height="2" rx="1" fill="currentColor" opacity="0.55" />
            <rect x="1" y="8.5" width="9" height="2" rx="1" fill="currentColor" opacity="0.55" />
          </svg>
          <span className={styles.legendPillTitle}>{resolvedTitle}</span>
          <span className={styles.legendCountBadge}>{entryCount}</span>
        </button>
      ) : (
        <div className={styles.legendPanel}>
          <div className={styles.legendHead}>
            <span className={styles.legendHeadTitle}>{resolvedTitle}</span>
            <span className={styles.legendHeadActions}>
              {allowCornerSwitch && (
                <button
                  type="button"
                  className={styles.legendIconBtn}
                  onClick={() => onCornerChange(nextCorner)}
                  title={t('legend.cornerLabel', { corner: cornerLabel })}
                  aria-label={t('legend.corner')}
                >
                  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                    <rect x="1" y="1" width="10" height="10" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
                    <rect x="2.5" y="2.5" width="4" height="4" rx="0.8" fill="currentColor" />
                  </svg>
                </button>
              )}
              <button
                type="button"
                className={styles.legendIconBtn}
                onClick={() => onCollapsedChange(true)}
                title={t('legend.collapse')}
                aria-label={t('legend.collapse')}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <path d="M2 6h8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              </button>
            </span>
          </div>
          <div className={styles.legendBody}>
            {rows.map((row, idx) => {
              if (row.kind === 'header') {
                return (
                  <div key={`h-${row.groupId}-${idx}`} className={`${styles.legendRow} ${styles.legendRowHeader}`}>
                    <span className={styles.legendRowText}>{row.text}</span>
                    {row.note && <span className={styles.legendRowNote}>{row.note}</span>}
                  </div>
                )
              }
              if (row.kind === 'overflow') {
                return (
                  <div key={`o-${idx}`} className={`${styles.legendRow} ${styles.legendRowOverflow}`}>
                    <span className={styles.legendRowText}>{row.text}</span>
                  </div>
                )
              }
              const active = Boolean(activeEntryIds?.has(row.entryId))
              const content = (
                <>
                  <LegendSwatch symbol={row.symbol} />
                  <span className={styles.legendRowMain}>
                    <span className={styles.legendRowText}>{row.text}</span>
                    {rowNoteOf(row) && <span className={styles.legendRowNote}>{rowNoteOf(row)}</span>}
                  </span>
                </>
              )
              return onEntryClick ? (
                <button
                  key={row.entryId}
                  type="button"
                  className={`${styles.legendRow} ${styles.legendEntryBtn}${active ? ` ${styles.legendEntryActive}` : ''}`}
                  aria-pressed={active}
                  onClick={() => onEntryClick({
                    groupId: row.groupId,
                    entryId: row.entryId,
                    layerId: row.layerId,
                    role: row.role,
                    ...(row.value !== undefined ? { value: row.value } : {}),
                    ...(row.range !== undefined ? { range: row.range } : {}),
                    active,
                  })}
                >
                  {content}
                </button>
              ) : (
                <div key={row.entryId} className={styles.legendRow}>{content}</div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
