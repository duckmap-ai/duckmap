/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import type { JSX } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { isGcj02Basemap, type BaseMapDef } from '@duckmap/shared/basemaps'
import type { LayerSummary } from './gis-types.js'
import type { WebgisT } from './webgis-i18n.js'
import {
  compareIneligibleReason,
  detectCompareCrsMismatch,
  effectiveCompareSyncView,
  isCompareEligibleLayer,
  type CompareIneligibleReason,
  type CompareMode,
} from './compare-logic.js'
import styles from './webgis.module.css'

export interface CompareSelectionValue {
  leftIds: string[]
  rightIds: string[]
  showBasemap: boolean
  showLegend?: boolean
  exportLegend?: boolean
  mode?: CompareMode
  syncView?: boolean
  leftBaseMapId?: string | null
  rightBaseMapId?: string | null
}

export interface CompareLayersModalProps {
  open: boolean
  layers: LayerSummary[]
  initialLeftIds?: string[]
  initialRightIds?: string[]
  initialShowBasemap?: boolean
  initialShowLegend?: boolean
  initialExportLegend?: boolean
  initialMode?: CompareMode
  initialSyncView?: boolean
  initialLeftBaseMapId?: string | null
  initialRightBaseMapId?: string | null
  baseMaps?: readonly BaseMapDef[]
  mainBaseMap?: BaseMapDef
  baseTileUrl?: string
  allowDeck?: boolean
  t?: WebgisT
  onClose: () => void
  onApply: (value: CompareSelectionValue) => void
}

function ineligibleLabel(reason: CompareIneligibleReason, t: WebgisT | undefined, isEn: boolean): string {
  if (reason === 'tile3d') {
    return t?.('compare.ineligibleTile3d') ?? (isEn ? '3D Tiles not supported' : '3D Tiles 暂不支持对比')
  }
  if (reason === 'tile') {
    return t?.('compare.ineligibleTile') ?? (isEn ? 'Offline tiles not supported' : '离线瓦片暂不支持对比')
  }
  return t?.('compare.ineligible') ?? (isEn ? 'Not supported' : '暂不支持对比')
}

/** 左右图层多选弹窗：勾选对比图层（含 Deck.gl）、切换卷帘/并排双屏、同步开关、独立底图与互换左右。 / Multi-select modal for compare layers, layout mode, camera sync, per-side basemaps, and side swap. */
export function CompareLayersModal({
  open,
  layers,
  initialLeftIds,
  initialRightIds,
  initialShowBasemap = true,
  initialShowLegend = false,
  initialExportLegend = false,
  initialMode = 'swipe',
  initialSyncView = true,
  initialLeftBaseMapId = null,
  initialRightBaseMapId = null,
  baseMaps,
  mainBaseMap,
  baseTileUrl = '',
  allowDeck = true,
  t,
  onClose,
  onApply,
}: CompareLayersModalProps): JSX.Element | null {
  const isEn = t?.('meta.lang') === 'en'
  const [left, setLeft] = useState<Set<string>>(new Set())
  const [right, setRight] = useState<Set<string>>(new Set())
  const [showBasemap, setShowBasemap] = useState(true)
  const [showLegend, setShowLegend] = useState(initialShowLegend)
  const [exportLegend, setExportLegend] = useState(initialExportLegend)
  const [mode, setMode] = useState<CompareMode>(initialMode)
  const [syncView, setSyncView] = useState(initialSyncView)
  const [leftBaseMapId, setLeftBaseMapId] = useState<string | null>(initialLeftBaseMapId)
  const [rightBaseMapId, setRightBaseMapId] = useState<string | null>(initialRightBaseMapId)
  const [error, setError] = useState('')
  const wasOpenRef = useRef(false)

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (wasOpenRef.current) return
    wasOpenRef.current = true
    setError('')
    setShowBasemap(initialShowBasemap)
    setShowLegend(initialShowLegend)
    setExportLegend(initialExportLegend)
    setMode(initialMode)
    setSyncView(effectiveCompareSyncView(initialMode, initialSyncView))
    setLeftBaseMapId(initialLeftBaseMapId ?? null)
    setRightBaseMapId(initialRightBaseMapId ?? null)
    const eligible = layers.filter((l) => isCompareEligibleLayer(l, { allowDeck }))
    const valid = new Set(eligible.map((l) => l.id))
    const initLeft = (initialLeftIds ?? []).filter((id) => valid.has(id))
    const initRight = (initialRightIds ?? []).filter((id) => valid.has(id))
    if (initLeft.length > 0 || initRight.length > 0) {
      setLeft(new Set(initLeft))
      setRight(new Set(initRight))
      return
    }
    const visible = eligible.filter((l) => l.visible)
    const picks = visible.length >= 2 ? visible : eligible
    setLeft(new Set(picks[0] ? [picks[0].id] : []))
    setRight(new Set(picks[1] ? [picks[1].id] : []))
  }, [
    open,
    layers,
    initialLeftIds,
    initialRightIds,
    initialShowBasemap,
    initialShowLegend,
    initialExportLegend,
    initialMode,
    initialSyncView,
    initialLeftBaseMapId,
    initialRightBaseMapId,
    allowDeck,
  ])

  const crsMismatch = useMemo(() => {
    if (!showBasemap || !mainBaseMap) {
      return { mixed: false, leftCrs: 'WGS84' as const, rightCrs: 'WGS84' as const, swipeDistortionWarning: false }
    }
    const leftDef = (leftBaseMapId ? baseMaps?.find((b) => b.id === leftBaseMapId) : undefined) ?? mainBaseMap
    const rightDef = (rightBaseMapId ? baseMaps?.find((b) => b.id === rightBaseMapId) : undefined) ?? mainBaseMap
    return detectCompareCrsMismatch(
      isGcj02Basemap(leftDef, baseTileUrl),
      isGcj02Basemap(rightDef, baseTileUrl),
      mode,
      showBasemap,
    )
  }, [showBasemap, mainBaseMap, baseMaps, leftBaseMapId, rightBaseMapId, baseTileUrl, mode])

  if (!open) return null

  const toggle = (side: 'left' | 'right', id: string): void => {
    setError('')
    if (side === 'left') {
      setLeft((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    } else {
      setRight((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    }
  }

  const swap = (): void => {
    setError('')
    setLeft(new Set(right))
    setRight(new Set(left))
    setLeftBaseMapId(rightBaseMapId)
    setRightBaseMapId(leftBaseMapId)
  }

  const apply = (): void => {
    if (left.size === 0 || right.size === 0) {
      setError(t?.('compare.needBothSides') ?? (isEn ? 'Select at least one layer for each side' : '左侧和右侧至少各选择 1 个图层'))
      return
    }
    onApply({
      leftIds: layers.filter((l) => left.has(l.id)).map((l) => l.id),
      rightIds: layers.filter((l) => right.has(l.id)).map((l) => l.id),
      showBasemap,
      showLegend,
      exportLegend: showLegend && exportLegend,
      mode,
      syncView: effectiveCompareSyncView(mode, syncView),
      leftBaseMapId,
      rightBaseMapId,
    })
  }

  const eligibleCount = layers.filter((l) => isCompareEligibleLayer(l, { allowDeck })).length
  const hasBaseMaps = Boolean(baseMaps && baseMaps.length > 0)
  const effectiveSync = effectiveCompareSyncView(mode, syncView)

  return (
    <div
      className={styles.compareModalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t?.('compare.selectTitle') ?? (isEn ? 'Choose Layers to Compare' : '选择对比图层')}
      onClick={onClose}
    >
      <div className={styles.compareModalCard} onClick={(e) => e.stopPropagation()}>
        <div className={styles.compareModalHead}>
          <div className={styles.compareModalTitle}>
            {t?.('compare.selectTitle') ?? (isEn ? 'Choose Layers to Compare' : '选择对比图层')}
          </div>
          <button type="button" className={styles.compareModalX} aria-label={t?.('compare.cancel') ?? 'Cancel'} onClick={onClose}>
            ×
          </button>
        </div>
        <div className={styles.compareModalDesc}>
          {t?.('compare.selectDesc') ?? (isEn
            ? 'Select layers for the left and right sides (multiple allowed); unselected layers are hidden during compare.'
            : '分别勾选左侧与右侧要显示的图层（可多选）；未选中的图层在对比期间隐藏。')}
        </div>

        <div className={styles.compareModalModeRow}>
          <div className={styles.compareModeGroup} role="group" aria-label={t?.('compare.title') ?? (isEn ? 'Compare mode' : '对比模式')}>
            <button
              type="button"
              className={`${styles.compareModeBtn}${mode === 'swipe' ? ` ${styles.compareModeBtnActive}` : ''}`}
              aria-pressed={mode === 'swipe'}
              onClick={() => setMode('swipe')}
            >
              {t?.('compare.modeSwipe') ?? (isEn ? 'Swipe' : '卷帘')}
            </button>
            <button
              type="button"
              className={`${styles.compareModeBtn}${mode === 'sideBySide' ? ` ${styles.compareModeBtnActive}` : ''}`}
              aria-pressed={mode === 'sideBySide'}
              onClick={() => setMode('sideBySide')}
            >
              {t?.('compare.modeSideBySide') ?? (isEn ? 'Side by Side' : '并排双屏')}
            </button>
          </div>
          <div className={styles.compareModalModeChecks}>
            <label className={styles.compareBasemapCheck}>
              <input
                type="checkbox"
                checked={showBasemap}
                onChange={(e) => setShowBasemap(e.target.checked)}
              />
              <span>{t?.('compare.basemapLabel') ?? (isEn ? 'Basemap' : '底图')}</span>
            </label>
            <label
              className={`${styles.compareBasemapCheck}${mode === 'swipe' ? ` ${styles.compareOptionMuted}` : ''}`}
              title={mode === 'swipe'
                ? (t?.('compare.syncViewSwipeLocked') ?? (isEn ? 'Swipe mode always keeps both views synchronized' : '卷帘模式下左右视图始终保持同步'))
                : (t?.('compare.syncViewTip') ?? (isEn ? 'Synchronize pan, zoom and rotation across both panes' : '同步左右两侧地图的平移、缩放与旋转'))}
            >
              <input
                type="checkbox"
                checked={effectiveSync}
                disabled={mode === 'swipe'}
                onChange={(e) => setSyncView(e.target.checked)}
              />
              <span>{t?.('compare.syncView') ?? (isEn ? 'Sync view' : '联动视图')}</span>
            </label>
          </div>
        </div>

        {eligibleCount === 0 ? (
          <div className={styles.compareModalEmpty}>
            {t?.('compare.noEligible') ?? (isEn ? 'No layers available for compare' : '当前没有可参与对比的图层')}
          </div>
        ) : (
          <div className={styles.compareModalColumns}>
            {(['left', 'right'] as const).map((side) => {
              const selected = side === 'left' ? left : right
              const sideBmId = side === 'left' ? leftBaseMapId : rightBaseMapId
              return (
                <div key={side} className={styles.compareCol}>
                  <div className={styles.compareColTitle}>
                    <span>
                      {side === 'left'
                        ? (t?.('compare.leftCol') ?? (isEn ? 'Left layers' : '左侧图层'))
                        : (t?.('compare.rightCol') ?? (isEn ? 'Right layers' : '右侧图层'))}
                    </span>
                    <span className={styles.compareColCount}>{selected.size}</span>
                  </div>
                  {showBasemap && hasBaseMaps && (
                    <div className={styles.compareColBaseMap}>
                      <select
                        className={styles.compareModalSelect}
                        aria-label={side === 'left'
                          ? (t?.('compare.leftBaseMap') ?? (isEn ? 'Left basemap' : '左侧底图'))
                          : (t?.('compare.rightBaseMap') ?? (isEn ? 'Right basemap' : '右侧底图'))}
                        value={sideBmId ?? ''}
                        onChange={(e) => {
                          const val = e.target.value || null
                          if (side === 'left') setLeftBaseMapId(val)
                          else setRightBaseMapId(val)
                        }}
                      >
                        <option value="">
                          {t?.('compare.followMainBaseMap') ?? (isEn ? 'Follow main' : '跟随主底图')}
                          {mainBaseMap ? ` (${mainBaseMap.name})` : ''}
                        </option>
                        {baseMaps!.map((bm) => (
                          <option key={bm.id} value={bm.id}>{bm.name}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className={styles.compareList}>
                    {layers.map((layer) => {
                      const reason = compareIneligibleReason(layer, { allowDeck })
                      const eligible = reason === null
                      const checked = selected.has(layer.id)
                      const reasonText = reason ? ineligibleLabel(reason, t, isEn) : ''
                      return (
                        <label
                          key={layer.id}
                          className={`${styles.compareRow}${eligible ? '' : ` ${styles.compareRowDisabled}`}`}
                          title={eligible ? layer.name : reasonText}
                        >
                          <input
                            type="checkbox"
                            className={styles.compareCheck}
                            checked={checked}
                            disabled={!eligible}
                            onChange={() => { if (eligible) toggle(side, layer.id) }}
                          />
                          <span className={styles.compareSwatch} style={{ background: layer.fillColor ?? layer.color }} aria-hidden="true" />
                          <span className={styles.compareRowName}>{layer.name}</span>
                          {!eligible && (
                            <span className={styles.compareRowReason}>{reasonText}</span>
                          )}
                        </label>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {crsMismatch.mixed && (
          <div className={styles.compareModalWarn} role="status">
            {crsMismatch.swipeDistortionWarning
              ? (t?.('compare.crsMismatchSwipe', { left: crsMismatch.leftCrs, right: crsMismatch.rightCrs })
                ?? (isEn
                  ? `Mixed basemap CRS (${crsMismatch.leftCrs} / ${crsMismatch.rightCrs}): centers align automatically, but minor offset may appear across the swipe line.`
                  : `左右底图坐标系不同（${crsMismatch.leftCrs} / ${crsMismatch.rightCrs}），中心已自动对齐，卷帘分割线附近可能存在细微偏移`))
              : (t?.('compare.crsMismatchSideBySide', { left: crsMismatch.leftCrs, right: crsMismatch.rightCrs })
                ?? (isEn
                  ? `Mixed basemap CRS (${crsMismatch.leftCrs} / ${crsMismatch.rightCrs}): coordinates and synced centers are auto-converted.`
                  : `左右底图坐标系不同（${crsMismatch.leftCrs} / ${crsMismatch.rightCrs}），已自动进行坐标与联动中心换算`))}
          </div>
        )}

        <div className={styles.compareModalOptions}>
          <div className={styles.compareModalOptionsChecks}>
            <label className={styles.compareBasemapCheck}>
              <input
                type="checkbox"
                checked={showLegend}
                onChange={(e) => {
                  const next = e.target.checked
                  setShowLegend(next)
                  if (!next) setExportLegend(false)
                }}
              />
              <span>{t?.('compare.legendLabel') ?? (isEn ? 'Legend' : '图例')}</span>
            </label>
            <label
              className={`${styles.compareBasemapCheck}${!showLegend ? ` ${styles.compareOptionMuted}` : ''}`}
              title={showLegend
                ? (t?.('compare.exportLegendTip') ?? (isEn ? 'Include both compare legends in the exported PNG and clipboard image' : '导出 PNG 或复制到剪贴板时一并导出左右两侧图例'))
                : (t?.('compare.exportLegendNeedLegend') ?? (isEn ? 'Enable Legend first to export legends' : '请先勾选「图例」后再导出图例'))}
            >
              <input
                type="checkbox"
                checked={showLegend && exportLegend}
                disabled={!showLegend}
                onChange={(e) => setExportLegend(e.target.checked)}
              />
              <span>{t?.('compare.exportLegend') ?? (isEn ? 'Legend Export' : '导出图例')}</span>
            </label>
          </div>
          <button type="button" className={styles.compareBtn} onClick={swap}>
            ⇄ {t?.('compare.swapSides') ?? (isEn ? 'Swap sides' : '左右互换')}
          </button>
        </div>

        {error && <div className={styles.compareModalError} role="alert">{error}</div>}

        <div className={styles.compareModalActions}>
          <button type="button" className={styles.compareBtn} onClick={onClose}>
            {t?.('compare.cancel') ?? (isEn ? 'Cancel' : '取消')}
          </button>
          <button
            type="button"
            className={`${styles.compareBtn} ${styles.compareBtnPrimary}`}
            disabled={eligibleCount === 0}
            onClick={apply}
          >
            {t?.('compare.start') ?? (isEn ? 'Start Compare' : '开始对比')}
          </button>
        </div>
      </div>
    </div>
  )
}
