/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 地图表面级浮层：上图/保存通知条、工程导入方式确认弹框、超阈值选层弹框。
 * 这些状态来自 file-entry 的共享 store（在 GIS 懒 chunk 中也会经同一 store 写入），
 * 必须由常驻地图组件统一渲染，否则打开工程 / 大文件导入会无声挂起，保存结果也无处显示。
 *
 * Map-surface overlays: import/save toast, project import-mode prompt, and multi-layer selection dialog.
 * Backed by the shared file-entry store so lazy-chunk callers share the same state; without a renderer,
 * opening a project or importing a large file hangs silently and save results are never shown.
 */
import { MultiLayerSelectDialog } from './MultiLayerSelectDialog.js'
import {
  resolveLayerSelection,
  resolveProjectImportMode,
  useFileEntryToast,
  usePendingLayerSelection,
  usePendingProjectImport,
} from './file-entry.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

export function SurfaceOverlays({ t }: { t: WebgisT }) {
  const pendingProject = usePendingProjectImport()
  const pendingLayerSelection = usePendingLayerSelection()
  const entryToast = useFileEntryToast()

  return (
    <>
      {entryToast && (
        <div
          className={`${styles.entryToast} ${
            entryToast.kind === 'fail'
              ? styles.entryToastFail
              : entryToast.kind === 'ok'
                ? styles.entryToastOk
                : entryToast.kind === 'info'
                  ? styles.entryToastInfo
                  : styles.entryToastLoading
          }`}
          role="status"
          aria-live="polite"
          data-webgis-toast={entryToast.kind}
        >
          {entryToast.text}
        </div>
      )}
      {pendingProject && (
        <div
          className={styles.projectModalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={t('project.openTitle')}
          data-pending-project-prompt=""
          onClick={() => resolveProjectImportMode(null)}
        >
          <div className={styles.projectModalCard} onClick={(e) => e.stopPropagation()}>
            <div className={styles.projectModalTitle}>{t('project.openTitle')}</div>
            <div className={styles.projectModalDesc}>{t('project.openDesc', { name: pendingProject.name })}</div>
            <div className={styles.projectModalActions}>
              <button
                type="button"
                className={styles.projectModalBtn}
                onClick={() => resolveProjectImportMode('merge')}
                data-project-import-mode="merge"
              >
                {t('project.appendBtn')}
              </button>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
                onClick={() => resolveProjectImportMode('replace')}
                data-project-import-mode="replace"
              >
                {t('project.replaceBtn')}
              </button>
              <button
                type="button"
                className={`${styles.projectModalBtn} ${styles.projectModalBtnGhost}`}
                onClick={() => resolveProjectImportMode(null)}
                data-project-import-mode="cancel"
              >
                {t('project.cancelBtn')}
              </button>
            </div>
          </div>
        </div>
      )}
      <MultiLayerSelectDialog pending={pendingLayerSelection} t={t} onCancel={() => resolveLayerSelection()} />
    </>
  )
}
