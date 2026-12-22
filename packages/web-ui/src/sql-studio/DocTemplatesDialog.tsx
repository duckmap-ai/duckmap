/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 看板模板选择对话框（空白 / 城市设施概览 / 数据分布）。
 * Dashboard template picker dialog (blank / city facilities / data distribution).
 */
import type { JSX } from 'react'
import type { DashboardTemplateId } from '@duckmap/shared/studio-docs'
import type { StudioT } from './types.js'
import styles from './sql-studio.module.css'

export interface DocTemplatesDialogProps {
  t: StudioT
  onCancel: () => void
  onChoose: (id: DashboardTemplateId) => void
}

const TEMPLATES: Array<{ id: DashboardTemplateId; labelKey: 'studio.tabNewDashboardBlank' | 'studio.tabNewDashboardTemplate' | 'studio.tplDataDistribution'; descKey: 'studio.templateBlankDesc' | 'studio.templateCityDesc' | 'studio.templateDataDesc' }> = [
  { id: 'blank', labelKey: 'studio.tabNewDashboardBlank', descKey: 'studio.templateBlankDesc' },
  { id: 'cityFacilities', labelKey: 'studio.tabNewDashboardTemplate', descKey: 'studio.templateCityDesc' },
  { id: 'dataDistribution', labelKey: 'studio.tplDataDistribution', descKey: 'studio.templateDataDesc' },
]

export function DocTemplatesDialog({ t, onCancel, onChoose }: DocTemplatesDialogProps): JSX.Element {
  return (
    <div className={styles.modalOverlay} onMouseDown={onCancel} role="presentation">
      <div className={styles.modalDialog} onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={t('studio.templateDialogTitle')} data-templates-dialog="">
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>{t('studio.templateDialogTitle')}</span>
          <button type="button" className={styles.studioIconBtn} onClick={onCancel} aria-label={t('studio.close')}>×</button>
        </div>
        <div className={styles.templateGrid}>
          {TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              className={styles.templateCard}
              onClick={() => onChoose(tpl.id)}
              data-template-id={tpl.id}
            >
              <span className={styles.templateCardTitle}>{t(tpl.labelKey)}</span>
              <span className={styles.templateCardDesc}>{t(tpl.descKey)}</span>
              <span className={styles.templateCardAction}>{t('studio.templateChoose')} →</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
