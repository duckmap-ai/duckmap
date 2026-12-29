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
import type { WebgisT } from '@duckmap/web-ui/i18n/keys'
import { useWebgisMode, webgisModeStore } from '@duckmap/web-ui/webgisMode'
import styles from '@duckmap/web-ui/webgis.module.css'

export interface HeroGisEntrySlotProps {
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
 * DSH 新对话首页快捷入口（`conversation.hero.options` 槽位）：
 * - 当前会话已处于 GIS 模式时隐藏（避免与地图顶栏重复）；
 * - 否则渲染胶囊按钮，一键进入 DuckMap 地图工作台。
 *
 * Quick entry on the new-conversation hero (`conversation.hero.options` slot):
 * hidden while the session is already in GIS mode; otherwise a compact pill that enters DuckMap GIS.
 */
export function HeroGisEntry({ sessionId, t }: HeroGisEntrySlotProps): ReactNode {
  const mode = useWebgisMode(sessionId)
  if (mode === 'gis') return null
  const label = t('mode.heroEntry')
  const tip = t('mode.heroEntryTip')
  return (
    <button
      type="button"
      className={styles.heroGisEntry}
      title={tip}
      aria-label={tip}
      data-dsh-hero-gis-entry=""
      onClick={() => webgisModeStore.setMode(sessionId, 'gis')}
    >
      <MapGlyph />
      <span className={styles.heroGisEntryLabel}>{label}</span>
    </button>
  )
}
