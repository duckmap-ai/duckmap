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
import type { WebgisMode } from '@duckmap/web-ui/webgisMode'
import styles from '@duckmap/web-ui/webgis.module.css'

export interface ModeSelectorProps {
  onPick: (mode: WebgisMode) => void
  t: WebgisT
}

/** 新对话空白页的模式选择器（root 可点击穿透，仅卡片可交互）。 */
export function ModeSelector({ onPick, t }: ModeSelectorProps): ReactNode {
  return (
    <div className={styles.modeSelectorRoot}>
      <div className={styles.modeSelectorCard}>
        <h2 className={styles.modeSelectorTitle}>{t('mode.chooseTitle')}</h2>
        <p className={styles.modeSelectorSub}>{t('mode.chooseSub')}</p>
        <div className={styles.modeSelectorOptions}>
          <button
            type="button"
            className={styles.modeOption}
            onClick={() => onPick('traditional')}
          >
            <span className={styles.modeOptionTitle}>{t('mode.traditional')}</span>
            <span className={styles.modeOptionDesc}>{t('mode.traditionalDesc')}</span>
          </button>
          <button
            type="button"
            className={styles.modeOption}
            onClick={() => onPick('gis')}
          >
            <span className={styles.modeOptionTitle}>{t('mode.gis')}</span>
            <span className={styles.modeOptionDesc}>{t('mode.gisDesc')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
