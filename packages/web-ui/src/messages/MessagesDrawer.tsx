/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 地图内消息与诊断抽屉：铃铛入口（带数量/错误徽标）+ 复用 `MessagesPanelContent` 承载消息列表、
 * 复制诊断信息、清除与报告问题弹窗（目标 duckmap-ai/duckmap）。
 * In-map messages & diagnostics drawer: bell trigger + shared `MessagesPanelContent`.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { MessageCategory } from '@duckmap/shared/messages'
import type { WebgisT } from '../i18n/keys.js'
import css from './messages.module.css'
import { useClientErrorCapture } from './client-capture.js'
import { useSessionMessages } from './use-session-messages.js'
import { MessageIcon, MessagesPanelContent } from './MessagesPanelContent.js'

export { MessagesPanelContent, type MessagesPanelContentProps } from './MessagesPanelContent.js'

export interface MessagesLayerProps {
  sessionId: string | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 打开抽屉前由地图关闭其它右侧抽屉（样式 / 大数据 / 对比等）。 */
  onBeforeOpen?: () => void
  /** 底部坐标条最右侧的入口挂载点；挂载后入口渲染到状态条内。 / Mount point at the right end of the bottom coordinate bar. */
  entrySlot?: HTMLElement | null
  t: WebgisT
}

function entryCategoryClass(category: MessageCategory): string {
  switch (category) {
    case 'error': return css.entryError ?? ''
    case 'warning': return css.entryWarning ?? ''
    case 'info': return css.entryInfo ?? ''
    case 'network': return css.entryNetwork ?? ''
    case 'data_loss': return css.entryDataLoss ?? ''
  }
}

export function MessagesLayer({ sessionId, open, onOpenChange, onBeforeOpen, entrySlot, t }: MessagesLayerProps): ReactNode {
  useClientErrorCapture(sessionId)
  const state = useSessionMessages(sessionId, open)
  const {
    analysis,
    total,
    pendingProblems,
    pendingProblemCategory,
  } = state
  const [reportOpen, setReportOpen] = useState(false)

  useEffect(() => {
    if (!open) setReportOpen(false)
  }, [open])

  // Esc 关闭抽屉（弹窗打开时由弹窗自己处理）
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || reportOpen) return
      onOpenChange(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, reportOpen, onOpenChange])

  const handleBell = (): void => {
    if (!open) onBeforeOpen?.()
    onOpenChange(!open)
  }

  const pendingCategory: MessageCategory | null = pendingProblems > 0
    ? (pendingProblemCategory ?? 'warning')
    : null
  const entryClass = [
    css.entryButton ?? '',
    open ? css.entryOpen ?? '' : '',
    pendingCategory ? entryCategoryClass(pendingCategory) : '',
    total > 0 ? css.entryHasMessages ?? '' : '',
  ].filter(Boolean).join(' ')

  const entryButton = (
    <button
      type="button"
      className={entryClass}
      onClick={handleBell}
      title={total > 0
        ? `${t('messages.entryCountsTip', { problems: pendingProblems, total })} · ${t('messages.openTip')}`
        : t('messages.openTip')}
      aria-label={t('messages.bellTitle', { n: total })}
      aria-expanded={open}
      aria-controls="duckmap-messages-drawer"
      onDoubleClick={(e) => e.stopPropagation()}
      data-duckmap-messages-bell=""
      data-messages-entry-category={pendingCategory ?? undefined}
      data-messages-pending={pendingProblems}
      data-messages-total={total}
    >
      <span className={css.entryIcon}><MessageIcon name="bell" size={13} /></span>
      {total > 0 && (
        <span className={css.entrySummary}>
          <span className={css.entryCount}>({pendingProblems}/{total})</span>
        </span>
      )}
      {analysis.running > 0 && (
        <span className={css.entryRunning} title={t('messages.analysis.entryRunning', { n: analysis.running })} data-messages-running={analysis.running}>
          <span className={css.runningDot} />
          <span>{t('messages.analysis.entryRunning', { n: analysis.running })}</span>
        </span>
      )}
    </button>
  )

  return (
    <>
      {entrySlot && createPortal(entryButton, entrySlot)}

      {open && (
        <aside
          id="duckmap-messages-drawer"
          className={css.drawer}
          role="dialog"
          aria-label={t('messages.title')}
          data-duckmap-messages-drawer=""
        >
          <MessagesPanelContent
            sessionId={sessionId}
            t={t}
            active={open}
            historyEnabled
            messagesState={state}
            captureClientErrors={false}
            onReportOpenChange={setReportOpen}
            header={(
              <div className={css.drawerHead}>
                <span className={css.drawerTitle}>
                  <MessageIcon name="bell" size={14} />
                  <span>{t('messages.title')}</span>
                </span>
                <button
                  type="button"
                  className={css.closeBtn}
                  onClick={() => onOpenChange(false)}
                  title={t('messages.closeTip')}
                  aria-label={t('messages.closeTip')}
                >
                  <MessageIcon name="close" size={15} />
                </button>
              </div>
            )}
          />
        </aside>
      )}
    </>
  )
}
