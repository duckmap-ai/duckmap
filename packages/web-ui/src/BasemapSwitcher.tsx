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
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { BASE_MAPS, needsCartoKey, needsTiandituKey, type BaseMapDef } from '@duckmap/shared/basemaps'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

/**
 * 底部工具栏最左侧的底图切换器：按钮显示当前底图，点击向上弹出当前生效方案的底图清单。
 * - 默认方案（schemeId === 'default'）：按「矢量 / 影像」分组展示；
 * - 用户自定义方案：严格按用户在方案中拖拽编排的顺序展示，并附带「矢量 / 影像」标签；
 * - 若当前底图来自 .rgis 工程且不在当前方案内，临时置底展示以免丢失当前项指示；
 * - 菜单通过 Portal 挂载到 body 并向上展开，宽度随地图名自适应，避免被底部状态条裁切。
 *
 * Basemap switcher at the far left of the bottom toolbar: the button shows the current basemap and opens the
 * basemap list of the active scheme upward.
 * - Default scheme (schemeId === 'default'): grouped into "Vector / Imagery";
 * - Custom schemes: shown strictly in the order the user arranged them, with a "Vector / Imagery" tag;
 * - If the current basemap came from a .rgis project and is not in the active scheme, it is appended at the end
 *   so the current selection indicator is never lost;
 * - The menu is portalled to body and opens upward with a width that adapts to the basemap names, so the
 *   bottom status bar cannot clip it.
 */
export function BasemapSwitcher({
  baseMap,
  maps,
  schemeId = 'default',
  onSwitch,
  tiandituKey = '',
  cartoKey = '',
  tiandituServices,
  defaultCustom = false,
  t,
}: {
  baseMap: BaseMapDef
  /** 当前生效方案解析出的底图列表（缺省回退 BASE_MAPS）。 / Basemap list resolved from the active scheme (falls back to BASE_MAPS). */
  maps?: BaseMapDef[]
  schemeId?: string
  onSwitch: (def: BaseMapDef) => void
  /** 默认项（default）的瓦片被配置成非高德地址时，显示「自定义底图」。 / Show "Custom basemap" when the default item's tiles are configured to a non-Amap URL. */
  defaultCustom?: boolean
  /** 天地图密钥（/webgis/state 下发）；空串 = 未配置。 / Tianditu key (delivered by /webgis/state); empty string = not configured. */
  tiandituKey?: string
  /** CartoDB API Key（/webgis/state 下发）；空串 = 未配置。 / CartoDB API Key (delivered by /webgis/state); empty string = not configured. */
  cartoKey?: string
  /** 设置页选择启用的天地图服务；默认都启用，兼容尚未下发该字段的旧 host。 / Tianditu services enabled in settings; both default to enabled for older hosts that do not send this field. */
  tiandituServices?: { vector: boolean; imagery: boolean }
  t: WebgisT
}): JSX.Element {
  const [open, setOpen] = useState(false)
  /** 弹出菜单的视口定位（fixed：left + bottom，向上展开）。 / Viewport position of the popup (fixed: left + bottom, opens upward). */
  const [panelPos, setPanelPos] = useState<{ left: number; bottom: number } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const baseLeftRef = useRef(0)
  const groups = ['矢量', '影像'] as const

  const toggle = (): void => {
    if (open) {
      setOpen(false)
      return
    }
    const rect = btnRef.current?.getBoundingClientRect()
    if (!rect) return
    baseLeftRef.current = rect.left
    setPanelPos({ left: rect.left, bottom: window.innerHeight - rect.top + 8 })
    setOpen(true)
  }

  // 打开后按菜单实际宽度做水平视口钳制，避免溢出屏幕 / Clamp horizontally against the viewport using the menu's real width once opened
  useLayoutEffect(() => {
    if (!open || !panelPos || !panelRef.current) return
    const w = panelRef.current.offsetWidth
    const maxLeft = Math.max(8, window.innerWidth - w - 8)
    const left = Math.min(Math.max(8, baseLeftRef.current), maxLeft)
    if (left !== panelPos.left) setPanelPos({ ...panelPos, left })
  }, [open, panelPos])

  // 外部点击 / Esc / 窗口尺寸变化时关闭菜单 / Close on outside pointerdown, Escape, or window resize
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node | null
      if (!target) return
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      setOpen(false)
      btnRef.current?.focus()
    }
    const onResize = (): void => setOpen(false)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onResize)
    }
  }, [open])
  const enabledVector = tiandituServices?.vector ?? true
  const enabledImagery = tiandituServices?.imagery ?? true

  const sourceMaps = maps && maps.length > 0 ? maps : BASE_MAPS
  const displayMaps = sourceMaps.some((d) => d.id === baseMap.id)
    ? sourceMaps
    : [...sourceMaps, baseMap]

  const groupLabel = (g: string): string => (g === '矢量' ? t('basemap.groupVector') : t('basemap.groupImagery'))

  const baseName = (d: BaseMapDef): string => (
    d.id === 'default' ? (defaultCustom ? t('basemap.customDefault') : t('basemap.default'))
      : d.id === 'amap-img' ? t('basemap.amapImg')
        : d.id === 'esri-imagery' ? t('basemap.esriImagery')
          : d.id === 'tianditu-vec' ? t('basemap.tiandituVec')
            : d.id === 'tianditu-img' ? t('basemap.tiandituImg')
              : d.id === 'openfreemap-liberty' ? t('basemap.osmLiberty')
                : d.name
  )

  const serviceEnabled = (d: BaseMapDef): boolean => (
    d.id !== 'tianditu-vec' || enabledVector
  ) && (d.id !== 'tianditu-img' || enabledImagery)

  const isCustomScheme = schemeId !== 'default'

  const renderItem = (d: BaseMapDef, showTag = false): JSX.Element => {
    const needTdt = needsTiandituKey(d) && !tiandituKey
    const needCarto = needsCartoKey(d) && !cartoKey
    const locked = needTdt || needCarto
    return (
      <button
        key={d.id}
        type="button"
        className={`${styles.baseSwitcherItem}${d.id === baseMap.id ? ` ${styles.baseSwitcherItemActive}` : ''}`}
        disabled={locked}
        title={locked ? (needTdt ? t('basemap.needTiandituKey') : t('basemap.needCartoKey')) : undefined}
        onClick={() => {
          if (locked) return
          onSwitch(d)
          setOpen(false)
        }}
      >
        <span>{baseName(d)}{locked ? ' 🔒' : ''}</span>
        {showTag && (
          <span className={styles.baseSwitcherTag}>
            {groupLabel(d.category)}
          </span>
        )}
      </button>
    )
  }

  const panel = open && panelPos && typeof document !== 'undefined'
    ? createPortal(
      <div
        ref={panelRef}
        className={styles.baseSwitcherPanel}
        role="menu"
        style={{ left: panelPos.left, bottom: panelPos.bottom }}
      >
        {isCustomScheme ? (
          displayMaps.filter(serviceEnabled).map((d) => renderItem(d, true))
        ) : (
          groups.map((g) => {
            const items = displayMaps.filter((d) => d.category === g && serviceEnabled(d))
            if (items.length === 0) return null
            return (
              <div key={g}>
                <div className={styles.baseSwitcherGroupLabel}>{groupLabel(g)}</div>
                {items.map((d) => renderItem(d, false))}
              </div>
            )
          })
        )}
      </div>,
      document.body,
    )
    : null

  return (
    <div ref={rootRef} className={styles.baseSwitcher}>
      <button
        ref={btnRef}
        type="button"
        className={styles.baseSwitcherBtn}
        onClick={toggle}
        onDoubleClick={(e) => e.stopPropagation()}
        title={t('basemap.switchTitle')}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span>{baseName(baseMap)}</span>
        <span
          className={`${styles.baseSwitcherCaret}${open ? ` ${styles.baseSwitcherCaretOpen}` : ''}`}
          aria-hidden="true"
        >
          ▾
        </span>
      </button>
      {panel}
    </div>
  )
}
