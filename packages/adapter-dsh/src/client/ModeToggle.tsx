/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */
import type { ReactNode } from 'react'
import { resetGisLayout } from '@duckmap/web-ui/gis-layout-store'
import type { WebgisT } from '@duckmap/web-ui/i18n/keys'
import { useWebgisMode, webgisModeStore } from '@duckmap/web-ui/webgisMode'
import styles from '@duckmap/web-ui/webgis.module.css'

export interface ModeToggleSlotProps {
  sessionId?: string
  t: WebgisT
}

function MapGlyph(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2Z" />
      <path d="M9 4v14" />
      <path d="M15 6v14" />
    </svg>
  )
}

/**
 * 输入框左下角模式切换按钮（`conversation.input.left`）。
 * 消费 `globalThis` 单例 `webgisModeStore`，在 DSH 8-chunk 下与 `GisSurface` 共享同一状态。
 * 紧凑图标 + 极短文案（地图 / Map），避免挤占输入栏；切回常规模式时同步重置 GIS 布局。
 *
 * Compact mode toggle in the composer's bottom-left toolbar (`conversation.input.left`).
 * Shares the globalThis `webgisModeStore` singleton with `GisSurface` across DSH chunks, and resets
 * the GIS layout when returning to Standard mode.
 */
export function ModeToggle({ sessionId, t }: ModeToggleSlotProps): ReactNode {
  const mode = useWebgisMode(sessionId)
  const isGis = mode === 'gis'
  const title = isGis ? t('mode.toggleToTraditional') : t('mode.toggleToGis')
  const label = t('mode.toggleMapShort')
  return (
    <button
      type="button"
      className={`${styles.inputModeToggle}${isGis ? ` ${styles.inputModeToggleActive}` : ''}`}
      title={title}
      aria-label={title}
      aria-pressed={isGis}
      data-dsh-mode-toggle=""
      onClick={() => {
        if (isGis) {
          webgisModeStore.setMode(sessionId, 'traditional')
          resetGisLayout()
        } else {
          webgisModeStore.setMode(sessionId, 'gis')
        }
      }}
    >
      <MapGlyph />
      <span className={styles.inputModeToggleLabel}>{label}</span>
    </button>
  )
}
