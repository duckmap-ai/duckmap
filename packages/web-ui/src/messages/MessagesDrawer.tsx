/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 地图内消息与诊断抽屉：铃铛入口（带数量/错误徽标）、筛选计数、可展开消息卡片、
 * 复制诊断信息、清除、报告问题弹窗（可编辑诊断信息 + GitHub Issue 预填，目标 duckmap-ai/duckmap）。
 * In-map messages & diagnostics drawer with bell entry, filter counts, expandable cards,
 * copy diagnostics, clear, and report-issue modal targeting duckmap-ai/duckmap.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  DUCKMAP_REPO_SLUG,
  DUCKMAP_REPO_URL,
  type AnalysisActionStatus,
  type MessageCategory,
  type SessionMessageEntry,
  type SessionMessagesResponse,
} from '@duckmap/shared/messages'
import type { WebgisT } from '../i18n/keys.js'
import { readCachedSupportId } from '../telemetry/support-id.js'
import css from './messages.module.css'
import { useClientErrorCapture } from './client-capture.js'
import { copyTextToClipboard } from './messages-api.js'
import { useSessionMessages } from './use-session-messages.js'
import {
  MESSAGE_FILTERS,
  MESSAGE_SOURCE_FILTERS,
  analysisActionLabelKey,
  analysisHeadline,
  analysisLinkedRows,
  analysisStatusLabelKey,
  analysisSummaryRows,
  analysisSurfaceLabelKey,
  buildDiagnosticsText,
  buildIssueUrl,
  buildSingleEntryText,
  categoryLabelKey,
  countForFilter,
  countForSourceFilter,
  filterLabelKey,
  filterMessageEntries,
  formatMessageClock,
  formatMessageDuration,
  formatMessageDateTime,
  formatRepeatCount,
  sourceFilterLabelKey,
  type MessageFilter,
  type MessageSourceFilter,
} from './messages-utils.js'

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

const ICON_PATHS: Record<string, ReactNode> = {
  bell: (
    <>
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
      <path d="M10 21h4" />
    </>
  ),
  error: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m15 9-6 6M9 9l6 6" />
    </>
  ),
  warning: (
    <>
      <path d="M10.3 3.9 2.7 17a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4M12 17h.01" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </>
  ),
  network: (
    <>
      <path d="M2 2l20 20" />
      <path d="M8.5 16.5a5 5 0 0 1 7 0" />
      <path d="M5 12.9a10 10 0 0 1 4-2.4" />
      <path d="M15 10.5a10 10 0 0 1 4 2.4" />
      <path d="M2 8.8a15 15 0 0 1 4.2-2.7" />
      <path d="M12 20h.01" />
    </>
  ),
  data_loss: (
    <>
      <path d="M12 3 5 6v6c0 4.5 3 7.6 7 9 4-1.4 7-4.5 7-9V6l-7-3z" />
      <path d="M12 8v4M12 16h.01" />
    </>
  ),
  chevron: <path d="m6 9 6 6 6-6" />,
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3 5 6v6c0 4.5 3 7.6 7 9 4-1.4 7-4.5 7-9V6l-7-3z" />
      <path d="M12 8v4M12 16h.01" />
    </>
  ),
  trash: (
    <>
      <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6" />
    </>
  ),
  inbox: (
    <>
      <path d="M22 12h-6l-2 3h-4l-2-3H2" />
      <path d="M5.5 5h13L22 12v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-7l3.5-7z" />
    </>
  ),
  external: (
    <>
      <path d="M14 3h7v7M10 14 21 3M21 14v7H3V3h7" />
    </>
  ),
  check: <path d="M20 6 9 17l-5-5" />,
  close: <path d="M18 6 6 18M6 6l12 12" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
}

function Icon({ name, size = 14 }: { name: keyof typeof ICON_PATHS; size?: number }): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICON_PATHS[name]}
    </svg>
  )
}

function cardCategoryClass(category: MessageCategory): string {
  switch (category) {
    case 'error': return css.catError ?? ''
    case 'warning': return css.catWarning ?? ''
    case 'info': return css.catInfo ?? ''
    case 'network': return css.catNetwork ?? ''
    case 'data_loss': return css.catDataLoss ?? ''
  }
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

function dotCategoryClass(filter: MessageFilter): string {
  switch (filter) {
    case 'error': return css.dotError ?? ''
    case 'warning': return css.dotWarning ?? ''
    case 'info': return css.dotInfo ?? ''
    case 'network': return css.dotNetwork ?? ''
    case 'data_loss': return css.dotDataLoss ?? ''
    default: return ''
  }
}

function statusClass(status: AnalysisActionStatus): string {
  switch (status) {
    case 'running': return css.statusRunning ?? ''
    case 'ok': return css.statusOk ?? ''
    case 'error': return css.statusError ?? ''
    case 'cancelled': return css.statusCancelled ?? ''
    case 'timeout': return css.statusTimeout ?? ''
    case 'interrupted': return css.statusInterrupted ?? ''
  }
}

function EntryCard({
  entry,
  expanded,
  copied,
  acknowledging,
  onToggle,
  onCopy,
  onAcknowledge,
  t,
}: {
  entry: SessionMessageEntry
  expanded: boolean
  copied: 'ok' | 'fail' | null
  acknowledging: boolean
  onToggle: () => void
  onCopy: (includeSql?: boolean) => void
  onAcknowledge: () => void
  t: WebgisT
}): ReactNode {
  const analysis = entry.analysis
  const isRunning = analysis?.status === 'running'
  const [nowTick, setNowTick] = useState(() => Date.now())
  useEffect(() => {
    if (!isRunning) return
    setNowTick(Date.now())
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [isRunning])

  const repeat = formatRepeatCount(entry, t)
  const expandedId = `msg-detail-${entry.seq}`
  const actionLabel = analysis ? t(analysisActionLabelKey(analysis.action)) : ''
  const statusLabel = analysis ? t(analysisStatusLabelKey(analysis.status)) : ''
  const domainLabel = analysis
    ? analysis.surface === 'client'
      ? t('messages.analysis.domain.client')
      : t(analysis.domain === 'spatial-bigdata' ? 'messages.analysis.domain.spatialBigData' : 'messages.analysis.domain.sqlStudio')
    : ''
  const surfaceLabel = analysis ? t(analysisSurfaceLabelKey(analysis.surface)) : ''
  const durationMs = entry.durationMs ?? (analysis?.finishedAt !== undefined && analysis
    ? Math.max(0, analysis.finishedAt - analysis.startedAt)
    : undefined)
  const liveDurationMs = isRunning && analysis ? Math.max(0, nowTick - analysis.startedAt) : durationMs
  const duration = formatMessageDuration(liveDurationMs, t)
  const headline = analysis ? analysisHeadline(analysis, t) : ''
  const summaryRows = analysis ? analysisSummaryRows(analysis, t) : []
  const linkedRows = analysis ? analysisLinkedRows(analysis, t) : []
  const sqlPreview = analysis && typeof analysis.summary.sqlPreview === 'string' ? analysis.summary.sqlPreview : ''
  const showStoredTitle = Boolean(analysis) && (!headline || (analysis!.status !== 'ok' && analysis!.status !== 'running'))
  const iconName = isRunning ? 'clock' : entry.category
  return (
    <div
      className={`${css.card} ${cardCategoryClass(entry.category)}${expanded ? ` ${css.cardOpen ?? ''}` : ''}${analysis ? ` ${css.cardAnalysis ?? ''}` : ''}${isRunning ? ` ${css.cardRunning ?? ''}` : ''}`}
      data-message-analysis={analysis ? analysis.action : undefined}
      data-message-analysis-status={analysis?.status}
    >
      <button
        type="button"
        className={css.cardHead}
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={expandedId}
        title={expanded ? t('messages.collapse') : t('messages.expand')}
      >
        <span className={css.msgIcon}>
          <Icon name={iconName} size={13} />
        </span>
        <span className={css.msgMain}>
          {analysis ? (
            <>
              <span className={css.msgTitle}>
                <span className={css.analysisActionName}>{actionLabel}</span>
                <span className={`${css.statusPill} ${statusClass(analysis.status)}`}>{statusLabel}</span>
                {repeat && <span className={css.msgRepeat}>{repeat}</span>}
              </span>
              {headline && <span className={css.analysisHeadline}>{headline}</span>}
              {showStoredTitle && <span className={css.analysisTitleText}>{entry.title}</span>}
              <span className={css.msgMeta}>
                <span className={css.badge}>{domainLabel}</span>
                <span className={css.badge}>{surfaceLabel}</span>
                {analysis.origin && (
                  <span className={`${css.badge} ${css.badgeMono ?? ''}`} title={analysis.origin}>
                    {analysis.origin}
                  </span>
                )}
                <span title={formatMessageDateTime(entry.ts)}>{formatMessageClock(entry.ts)}</span>
                {duration && <span>{duration}</span>}
                {entry.acknowledged && <span className={css.ackBadge}>{t('messages.acknowledged')}</span>}
              </span>
            </>
          ) : (
            <>
              <span className={css.msgTitle}>
                {entry.title}
                {repeat && <span className={css.msgRepeat}>{repeat}</span>}
              </span>
              <span className={css.msgMeta}>
                <span className={`${css.badge} ${css.catBadge ?? ''}`}>{t(categoryLabelKey(entry.category))}</span>
                <span className={`${css.badge} ${css.badgeMono ?? ''}`} title={entry.source}>{entry.source}</span>
                <span title={formatMessageDateTime(entry.ts)}>{formatMessageClock(entry.ts)}</span>
                {duration && <span>{duration}</span>}
                {entry.acknowledged && <span className={css.ackBadge}>{t('messages.acknowledged')}</span>}
              </span>
            </>
          )}
        </span>
        <span className={css.chevron}>
          <Icon name="chevron" size={14} />
        </span>
      </button>
      {expanded && (
        <div className={css.detail} id={expandedId}>
          {analysis ? (
            <>
              {summaryRows.length > 0 && (
                <div className={css.analysisSection}>
                  <div className={css.analysisSectionTitle}>{t('messages.analysis.summaryHeading')}</div>
                  <dl className={css.kvGrid}>
                    {summaryRows.map((row) => (
                      <div key={row.field} className={css.kvItem}>
                        <dt>{row.label}</dt>
                        <dd>{row.text}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
              {sqlPreview && (
                <details className={css.sqlDetails} data-messages-sql-preview="">
                  <summary>{t('messages.analysis.field.sqlPreview')}</summary>
                  <pre className={css.sqlPreview}>{sqlPreview}</pre>
                </details>
              )}
              {linkedRows.length > 0 && (
                <div className={css.analysisSection}>
                  <div className={css.analysisSectionTitle}>{t('messages.analysis.linkedHeading')}</div>
                  <dl className={css.kvGrid}>
                    {linkedRows.map((row) => (
                      <div key={row.field} className={css.kvItem}>
                        <dt>{row.label}</dt>
                        <dd>{row.text}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
              <div className={css.detailExtra}>
                <span className={css.codeChip}>{analysis.action}</span>
                {entry.code && <span className={css.codeChip}>{entry.code}</span>}
                {entry.request && <span className={css.codeChip}>{entry.request}</span>}
                {durationMs !== undefined && <span className={css.codeChip}>{duration}</span>}
                <span className={css.codeChip} title={analysis.actionId}>{analysis.actionId}</span>
              </div>
              {entry.detail && (
                <details className={css.rawDetail}>
                  <summary>{t('messages.analysis.rawDetail')}</summary>
                  <div className={css.detailText}>{entry.detail}</div>
                </details>
              )}
              <div className={css.detailActions}>
                <button
                  type="button"
                  className={`${css.ackBtn}${entry.acknowledged ? ` ${css.ackBtnDone ?? ''}` : ''}`}
                  onClick={onAcknowledge}
                  disabled={entry.acknowledged || acknowledging}
                  title={entry.acknowledged ? t('messages.acknowledgedTip') : t('messages.acknowledgeTip')}
                  data-messages-ack-entry=""
                >
                  <Icon name="check" size={11} />
                  <span>{entry.acknowledged ? t('messages.acknowledged') : acknowledging ? t('messages.acknowledging') : t('messages.acknowledge')}</span>
                </button>
                <button type="button" className={css.copyBtn} onClick={() => onCopy(false)} data-messages-copy-entry="">
                  <Icon name="copy" size={11} />
                  <span>
                    {copied === 'ok'
                      ? t('messages.analysis.copied')
                      : copied === 'fail'
                        ? t('messages.analysis.copyFailed')
                        : t('messages.analysis.copyNoSql')}
                  </span>
                </button>
                {sqlPreview && (
                  <button type="button" className={css.copyBtn} onClick={() => onCopy(true)} data-messages-copy-entry-sql="">
                    <Icon name="copy" size={11} />
                    <span>{t('messages.analysis.copyWithSql')}</span>
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              {entry.detail && <div className={css.detailText}>{entry.detail}</div>}
              <div className={css.detailExtra}>
                {entry.code && <span className={css.codeChip}>{entry.code}</span>}
                {entry.request && <span className={css.codeChip}>{entry.request}</span>}
                {entry.durationMs !== undefined && <span className={css.codeChip}>{duration}</span>}
                {entry.count > 1 && (
                  <span className={css.codeChip}>
                    {t('messages.repeat', { n: entry.count })} · {formatMessageDateTime(entry.lastTs ?? entry.ts)}
                  </span>
                )}
              </div>
              <div className={css.detailActions}>
                <button
                  type="button"
                  className={`${css.ackBtn}${entry.acknowledged ? ` ${css.ackBtnDone ?? ''}` : ''}`}
                  onClick={onAcknowledge}
                  disabled={entry.acknowledged || acknowledging}
                  title={entry.acknowledged ? t('messages.acknowledgedTip') : t('messages.acknowledgeTip')}
                  data-messages-ack-entry=""
                >
                  <Icon name="check" size={11} />
                  <span>{entry.acknowledged ? t('messages.acknowledged') : acknowledging ? t('messages.acknowledging') : t('messages.acknowledge')}</span>
                </button>
                <button type="button" className={css.copyBtn} onClick={() => onCopy(false)}>
                  <Icon name="copy" size={11} />
                  <span>
                    {copied === 'ok'
                      ? t('messages.entryCopied')
                      : copied === 'fail'
                        ? t('messages.copyEntryFailed')
                        : t('messages.copyEntry')}
                  </span>
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

function ReportIssueModal({
  view,
  initialIncludeSql,
  onClose,
  t,
}: {
  view: SessionMessagesResponse
  initialIncludeSql: boolean
  onClose: () => void
  t: WebgisT
}): ReactNode {
  const [includeSql, setIncludeSql] = useState(initialIncludeSql)
  const buildAuto = useCallback(
    (withSql: boolean) =>
      buildDiagnosticsText({
        view,
        meta: view.meta,
        t,
        includeSql: withSql,
        supportId: readCachedSupportId(),
      }),
    [view, t],
  )
  const [text, setText] = useState(() => buildAuto(initialIncludeSql))
  const [status, setStatus] = useState<{ kind: 'ok' | 'warn'; text: string } | null>(null)
  const [notice, setNotice] = useState<{ text: string; warn: boolean } | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const handleCopy = async (): Promise<void> => {
    const ok = await copyTextToClipboard(text)
    setStatus({ kind: ok ? 'ok' : 'warn', text: t(ok ? 'messages.report.copied' : 'messages.report.copyFailed') })
  }

  const handleGithub = async (): Promise<void> => {
    const built = buildIssueUrl({
      diagText: text,
      entries: view.entries,
      counts: view.counts,
      total: view.total,
      version: view.meta.version,
      t,
    })
    if (built.trimmed) {
      const copied = await copyTextToClipboard(text)
      setNotice({ text: t(copied ? 'messages.report.trimNotice' : 'messages.report.trimNoticeCopyFailed'), warn: !copied })
    } else {
      setNotice(null)
    }
    let opened = false
    try {
      const win = window.open(built.url, '_blank')
      if (win) {
        try { win.opener = null } catch { /* ignore */ }
        opened = true
      }
    } catch {
      opened = false
    }
    setStatus({ kind: opened ? 'ok' : 'warn', text: t(opened ? 'messages.report.githubOpened' : 'messages.report.githubBlocked') })
  }

  const handleReset = (): void => {
    setText(buildAuto(includeSql))
    setStatus(null)
    setNotice(null)
  }

  const handleIncludeSqlChange = (checked: boolean): void => {
    setIncludeSql(checked)
    setText(buildAuto(checked))
    setStatus(null)
    setNotice(null)
  }

  return (
    <div
      className={css.modalBackdrop}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className={css.modalDialog} role="dialog" aria-modal="true" aria-labelledby="duckmap-report-title">
        <div className={css.modalHead}>
          <span id="duckmap-report-title">{t('messages.report.title')}</span>
          <button type="button" className={css.modalClose} onClick={onClose} title={t('messages.report.closeTip')} aria-label={t('messages.report.closeTip')}>
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className={css.modalBody}>
          <p className={css.reportDesc}>{t('messages.report.desc')}</p>
          <div className={css.reportToolbar}>
            <button type="button" className={css.btn} onClick={() => { void handleCopy() }}>
              <Icon name="copy" size={13} />
              <span>{t('messages.report.copy')}</span>
            </button>
            <button type="button" className={`${css.btn} ${css.btnPrimary ?? ''}`} onClick={() => { void handleGithub() }}>
              <Icon name="external" size={13} />
              <span>{t('messages.report.github')}</span>
            </button>
            {status && (
              <span
                className={`${css.reportStatus}${status.kind === 'ok' ? ` ${css.reportStatusOk ?? ''}` : ` ${css.reportStatusWarn ?? ''}`}`}
                role="status"
                aria-live="polite"
              >
                {status.text}
              </span>
            )}
            <label className={css.inlineCheck} title={t('messages.report.includeSql')}>
              <input
                type="checkbox"
                checked={includeSql}
                onChange={(e) => handleIncludeSqlChange(e.target.checked)}
                data-report-include-sql=""
              />
              <span>{t('messages.report.includeSql')}</span>
            </label>
            <button type="button" className={css.reportReset} onClick={handleReset}>
              {t('messages.report.reset')}
            </button>
          </div>
          <textarea
            ref={textareaRef}
            className={css.reportTextarea}
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
            aria-label={t('messages.report.textareaAria')}
          />
          <div className={css.reportMeta}>
            <span>
              {t('messages.report.targetRepo')}
              <a className={css.reportLink} href={`${DUCKMAP_REPO_URL}/issues`} target="_blank" rel="noopener noreferrer">
                {DUCKMAP_REPO_SLUG}
              </a>
              {t('messages.report.targetRepoNote')}
            </span>
            <span>{t('messages.report.redactNote')}</span>
          </div>
          {notice && (
            <div
              className={`${css.reportNotice}${notice.warn ? ` ${css.reportNoticeWarn ?? ''}` : ''}`}
              role="status"
              aria-live="polite"
            >
              {notice.text}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function MessagesLayer({ sessionId, open, onOpenChange, onBeforeOpen, entrySlot, t }: MessagesLayerProps): ReactNode {
  useClientErrorCapture(sessionId)
  const state = useSessionMessages(sessionId, open)
  const {
    view,
    counts,
    analysis,
    total,
    cap,
    dropped,
    pendingProblems,
    pendingProblemCategory,
    persisted,
    loading,
    error,
    refresh,
    clear,
    acknowledge,
  } = state

  const [filter, setFilter] = useState<MessageFilter>('all')
  const [sourceFilter, setSourceFilter] = useState<MessageSourceFilter>('all')
  const [includeSqlDiag, setIncludeSqlDiag] = useState(false)
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())
  const [diagCopy, setDiagCopy] = useState<'ok' | 'fail' | null>(null)
  const [copiedEntry, setCopiedEntry] = useState<{ seq: number; ok: boolean } | null>(null)
  const [acknowledgingSeq, setAcknowledgingSeq] = useState<number | null>(null)
  const [clearing, setClearing] = useState(false)
  const [reportOpen, setReportOpen] = useState(false)
  const diagTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const entryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    setExpanded(new Set())
    setFilter('all')
    setSourceFilter('all')
    setIncludeSqlDiag(false)
    setDiagCopy(null)
    setCopiedEntry(null)
    setAcknowledgingSeq(null)
  }, [sessionId])

  useEffect(() => {
    if (!open) setReportOpen(false)
  }, [open])

  useEffect(() => () => {
    if (diagTimer.current) clearTimeout(diagTimer.current)
    if (entryTimer.current) clearTimeout(entryTimer.current)
  }, [])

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

  const filteredEntries = useMemo(() => {
    const entries = view?.entries ?? []
    return filterMessageEntries(entries, filter, sourceFilter)
  }, [view, filter, sourceFilter])

  const handleBell = (): void => {
    if (!open) onBeforeOpen?.()
    onOpenChange(!open)
  }

  const toggleEntry = (seq: number): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(seq)) next.delete(seq)
      else next.add(seq)
      return next
    })
  }

  const handleCopyEntry = async (entry: SessionMessageEntry, includeSql = false): Promise<void> => {
    const ok = await copyTextToClipboard(buildSingleEntryText(entry, t, { includeSql }))
    setCopiedEntry({ seq: entry.seq, ok })
    if (entryTimer.current) clearTimeout(entryTimer.current)
    entryTimer.current = setTimeout(() => setCopiedEntry(null), 1800)
  }

  const handleAcknowledge = async (entry: SessionMessageEntry): Promise<void> => {
    if (entry.acknowledged || acknowledgingSeq !== null) return
    setAcknowledgingSeq(entry.seq)
    try {
      await acknowledge(entry.seq)
    } finally {
      setAcknowledgingSeq(null)
    }
  }

  const handleCopyDiagnostics = async (): Promise<void> => {
    if (!view) return
    const ok = await copyTextToClipboard(
      buildDiagnosticsText({
        view,
        meta: view.meta,
        t,
        includeSql: includeSqlDiag,
        supportId: readCachedSupportId(),
      }),
    )
    setDiagCopy(ok ? 'ok' : 'fail')
    if (diagTimer.current) clearTimeout(diagTimer.current)
    diagTimer.current = setTimeout(() => setDiagCopy(null), 2000)
  }

  const handleClear = async (): Promise<void> => {
    if (clearing) return
    setClearing(true)
    await clear()
    setExpanded(new Set())
    setClearing(false)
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
      <span className={css.entryIcon}><Icon name="bell" size={13} /></span>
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
          <div className={css.drawerHead}>
            <span className={css.drawerTitle}>
              <Icon name="bell" size={14} />
              <span>{t('messages.title')}</span>
            </span>
            <button
              type="button"
              className={css.closeBtn}
              onClick={() => onOpenChange(false)}
              title={t('messages.closeTip')}
              aria-label={t('messages.closeTip')}
            >
              <Icon name="close" size={15} />
            </button>
          </div>
          <div className={css.description}>{t('messages.description')}</div>
          <div className={css.filterRow} role="group" aria-label={t('messages.title')}>
            {MESSAGE_FILTERS.map((key) => {
              const active = filter === key
              return (
                <button
                  key={key}
                  type="button"
                  className={`${css.filterChip}${active ? ` ${css.filterChipActive ?? ''}` : ''}`}
                  onClick={() => setFilter(key)}
                  aria-pressed={active}
                  data-message-filter={key}
                >
                  {key !== 'all' && <span className={`${css.filterDot} ${dotCategoryClass(key)}`} />}
                  <span>{t(filterLabelKey(key))}</span>
                  <span className={css.filterCount}>({countForFilter(counts, key)})</span>
                </button>
              )
            })}
          </div>
          <div className={css.sourceFilterRow} role="group" aria-label={t('messages.filter.sourceAria')}>
            {MESSAGE_SOURCE_FILTERS.map((key) => {
              const active = sourceFilter === key
              const entries = view?.entries ?? []
              return (
                <button
                  key={key}
                  type="button"
                  className={`${css.filterChip}${active ? ` ${css.filterChipActive ?? ''}` : ''}`}
                  onClick={() => setSourceFilter(key)}
                  aria-pressed={active}
                  data-message-source-filter={key}
                >
                  <span>{t(sourceFilterLabelKey(key))}</span>
                  <span className={css.filterCount}>({countForSourceFilter(entries, key)})</span>
                </button>
              )
            })}
          </div>
          <div className={css.actionRow}>
            <button
              type="button"
              className={css.btn}
              onClick={() => { void handleCopyDiagnostics() }}
              disabled={!view}
              data-messages-copy-diagnostics=""
            >
              <Icon name="copy" size={13} />
              <span>
                {diagCopy === 'ok'
                  ? t('messages.copied')
                  : diagCopy === 'fail'
                    ? t('messages.copyFailed')
                    : t('messages.copyDiagnostics')}
              </span>
            </button>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary ?? ''}`}
              onClick={() => setReportOpen(true)}
              disabled={!view}
              data-messages-report=""
            >
              <Icon name="shield" size={13} />
              <span>{t('messages.reportIssue')}</span>
            </button>
            <button
              type="button"
              className={`${css.btn} ${css.btnDanger ?? ''}`}
              onClick={() => { void handleClear() }}
              disabled={clearing || total === 0}
              data-messages-clear=""
            >
              <Icon name="trash" size={13} />
              <span>{clearing ? t('messages.clearing') : t('messages.clear')}</span>
            </button>
            <label className={css.inlineCheck} title={t('messages.diag.includeSql')}>
              <input
                type="checkbox"
                checked={includeSqlDiag}
                onChange={(e) => setIncludeSqlDiag(e.target.checked)}
                data-messages-include-sql=""
              />
              <span>{t('messages.diag.includeSql')}</span>
            </label>
          </div>
          <div className={css.scroll}>
            {!view && loading && (
              <div className={css.loadingState}>{t('messages.loading')}</div>
            )}
            {!view && !loading && error && (
              <div className={css.errorState}>
                <span>{t('messages.loadFailed', { message: error })}</span>
                <button type="button" className={css.btn} onClick={refresh}>{t('messages.retry')}</button>
              </div>
            )}
            {view && filteredEntries.length === 0 && (
              <div className={css.emptyState} data-messages-empty="">
                <Icon name="inbox" size={30} />
                <div>{t('messages.empty')}</div>
                {total === 0 && <div className={css.emptySub}>{t('messages.emptyAllSub')}</div>}
              </div>
            )}
            {view && filteredEntries.map((entry) => (
              <EntryCard
                key={entry.seq}
                entry={entry}
                expanded={expanded.has(entry.seq)}
                copied={copiedEntry && copiedEntry.seq === entry.seq ? (copiedEntry.ok ? 'ok' : 'fail') : null}
                acknowledging={acknowledgingSeq === entry.seq}
                onToggle={() => toggleEntry(entry.seq)}
                onCopy={(includeSql) => { void handleCopyEntry(entry, includeSql) }}
                onAcknowledge={() => { void handleAcknowledge(entry) }}
                t={t}
              />
            ))}
          </div>
          <div className={css.footer}>
            <span className={css.footerLeft}>
              <span>{t('messages.footer.count', { n: total, cap: cap || 500 })}</span>
              {dropped > 0 && <span>{t('messages.footer.dropped', { n: dropped })}</span>}
            </span>
            {persisted && (
              <span className={css.persistedBadge} title={persisted.path} data-messages-persisted="">
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
                <span>{t('messages.footer.persisted')}</span>
              </span>
            )}
          </div>
        </aside>
      )}

      {reportOpen && view && typeof document !== 'undefined' && createPortal(
        <ReportIssueModal view={view} initialIncludeSql={includeSqlDiag} onClose={() => setReportOpen(false)} t={t} />,
        document.body,
      )}
    </>
  )
}
