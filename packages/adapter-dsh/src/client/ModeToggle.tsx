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

export interface ModeToggleSlotProps {
  sessionId?: string
  t: WebgisT
}

/**
 * 会话标题栏模式切换按钮（`conversation.session.header.actions`）。
 * 消费 `globalThis` 单例 `webgisModeStore`，在 DSH 8-chunk 下与 `GisSurface` 共享同一状态。
 */
export function ModeToggle({ sessionId, t }: ModeToggleSlotProps): ReactNode {
  const mode = useWebgisMode(sessionId)
  const isGis = mode === 'gis'
  const label = isGis ? t('mode.shortTraditional') : t('mode.shortGis')
  const title = isGis ? t('mode.toTraditional') : t('mode.toGis')
  return (
    <button
      type="button"
      className={`${styles.headerModeToggle}${isGis ? ` ${styles.headerModeToggleActive}` : ''}`}
      title={title}
      aria-label={title}
      aria-pressed={isGis}
      onClick={() => webgisModeStore.setMode(sessionId, isGis ? 'traditional' : 'gis')}
    >
      {label}
    </button>
  )
}
