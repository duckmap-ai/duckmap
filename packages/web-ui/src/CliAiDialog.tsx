/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 「本机 Agent 接入控制台」（保持 `CliAiDialog` 导出兼容，同时导出别名 `AgentConsoleDialog`）：
 * - 顶部概况栏：已接入 / 在线 / 已安装未接入计数 + 当前工作目录（Desktop 支持原生切换）+ 手动刷新；
 * - Desktop 按需一键启用本地 `duckmap` 命令横幅（绝不在启动时静默写盘，未启用前自动用内置绝对路径回退）；
 * - 三态 Agent 列表：已接入（在线/已配置）· 已安装未接入（主推免写盘双复制）· 未检测到（默认折叠 + 通用配置）；
 * - 窗口 `focus` 节流自动刷新，接入 Agent 后切回窗口即时翻绿。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentsStatusResponse, AgentStatusEntry, LocalCliEnvironment } from '@duckmap/shared'
import { apiFetch } from './api-client.js'
import type { ClientHostKind } from './bridge/types.js'
import {
  buildAgentChatPrompt,
  buildAgentCliAddCommand,
  buildAgentMcpJsonSnippet,
  type CliContentOptions,
} from './cli-ai-content.js'
import type { WebgisLocale, WebgisT } from './i18n/keys.js'
import styles from './CliAiDialog.module.css'

const FOCUS_REFRESH_THROTTLE_MS = 2500

export interface DesktopCliInstallOutcome {
  ok: boolean
  installedPath?: string
  inPath?: boolean
  message?: string
}

export interface CliAiDialogProps {
  t: WebgisT
  locale?: WebgisLocale
  hostKind?: ClientHostKind | string
  apiBaseUrl?: string
  sessionId?: string
  workDir?: string | null
  /** Optional parent-cached snapshot to render immediately without flicker. */
  agentsStatus?: AgentsStatusResponse | null
  /** Desktop preload CLI runtime/wrapper metadata override (e.g., when reusing external MCP daemon). */
  cliOverride?: Partial<LocalCliEnvironment> | null
  /** Desktop-only: trigger native workspace directory selector and re-bind session workdir. */
  onSwitchWorkspace?: () => Promise<void> | void
  /** Desktop-only: on-demand install of local `duckmap` CLI wrapper (never auto-invoked). */
  onInstallCli?: () => Promise<DesktopCliInstallOutcome | null | void>
  /** Notify parent workbench whenever dialog refreshes `/webgis/agents/status`. */
  onStatusUpdated?: (status: AgentsStatusResponse) => void
  onClose: () => void
}

export type AgentConsoleDialogProps = CliAiDialogProps

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall back to execCommand below
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

function formatRelativeTime(ts: number | null, t: WebgisT): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 45) return t('cliAi.timeJustNow')
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return t('cliAi.timeMinutesAgo', { n: diffMin })
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return t('cliAi.timeHoursAgo', { n: diffHour })
  return t('cliAi.timeDaysAgo', { n: Math.floor(diffHour / 24) })
}

function mergeCliEnvironment(
  base: LocalCliEnvironment | null | undefined,
  override: Partial<LocalCliEnvironment> | null | undefined,
): LocalCliEnvironment | null {
  if (!base && !override) return null
  return {
    platform: override?.platform ?? base?.platform ?? 'darwin',
    cliOnPath: override?.cliOnPath ?? base?.cliOnPath ?? false,
    wrapperPath: override?.wrapperPath !== undefined ? override.wrapperPath : (base?.wrapperPath ?? null),
    wrapperExists: override?.wrapperExists ?? base?.wrapperExists ?? false,
    wrapperInPath: override?.wrapperInPath ?? base?.wrapperInPath ?? false,
    desktopRuntime: override?.desktopRuntime !== undefined ? override.desktopRuntime : (base?.desktopRuntime ?? null),
  }
}

export function CliAiDialog({
  t,
  locale,
  hostKind = 'standalone',
  apiBaseUrl = '',
  sessionId,
  workDir: workDirProp,
  agentsStatus: initialStatus = null,
  cliOverride = null,
  onSwitchWorkspace,
  onInstallCli,
  onStatusUpdated,
  onClose,
}: CliAiDialogProps) {
  const [status, setStatus] = useState<AgentsStatusResponse | null>(initialStatus)
  const [loading, setLoading] = useState<boolean>(!initialStatus)
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [resolvedWorkDir, setResolvedWorkDir] = useState<string | null>(() => workDirProp?.trim() || null)
  const [switchingWorkdir, setSwitchingWorkdir] = useState<boolean>(false)
  const [installingCli, setInstallingCli] = useState<boolean>(false)
  const [cliBannerNotice, setCliBannerNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [expandedPreviewId, setExpandedPreviewId] = useState<string | null>(null)
  const [notDetectedExpanded, setNotDetectedExpanded] = useState<boolean>(false)
  const lastRefreshAtRef = useRef<number>(0)

  const isDesktop = String(hostKind).trim().toLowerCase() === 'desktop'
  const apiPrefix = apiBaseUrl.replace(/\/$/, '')

  useEffect(() => {
    if (workDirProp !== undefined) {
      setResolvedWorkDir(workDirProp?.trim() || null)
    }
  }, [workDirProp])

  useEffect(() => {
    if (initialStatus) {
      setStatus(initialStatus)
      setLoading(false)
    }
  }, [initialStatus])

  const fetchAgentsStatus = useCallback(async (forceRefresh: boolean) => {
    const now = Date.now()
    lastRefreshAtRef.current = now
    if (forceRefresh) setRefreshing(true)
    try {
      const url = `${apiPrefix}/webgis/agents/status${forceRefresh ? '?refresh=1' : ''}`
      const res = await apiFetch(url, { cache: 'no-store' })
      if (!res.ok) return
      const data = (await res.json()) as AgentsStatusResponse
      if (data && data.ok) {
        setStatus(data)
        onStatusUpdated?.(data)
      }
    } catch {
      // Keep previous snapshot or fall back gracefully to generic snippets
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [apiPrefix, onStatusUpdated])

  useEffect(() => {
    void fetchAgentsStatus(true)
  }, [fetchAgentsStatus])

  // If parent did not supply a workDir (e.g. MCP browser opened without ?cwd=), probe current session workDir once
  useEffect(() => {
    if (workDirProp?.trim()) return
    let cancelled = false
    const query = sessionId?.trim() ? `?session=${encodeURIComponent(sessionId.trim())}` : ''
    void apiFetch(`${apiPrefix}/webgis/workspace-maps${query}`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ok?: boolean; workDir?: string | null } | null) => {
        if (!cancelled && data?.ok && typeof data.workDir === 'string' && data.workDir.trim()) {
          setResolvedWorkDir(data.workDir.trim())
        }
      })
      .catch(() => { /* ignore */ })
    return () => {
      cancelled = true
    }
  }, [apiPrefix, sessionId, workDirProp])

  // Throttled auto-refresh when user returns to DuckMap after connecting an Agent
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onFocus = () => {
      if (Date.now() - lastRefreshAtRef.current < FOCUS_REFRESH_THROTTLE_MS) return
      void fetchAgentsStatus(true)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [fetchAgentsStatus])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  useEffect(() => {
    if (!copiedKey) return
    const timer = window.setTimeout(() => setCopiedKey(null), 1800)
    return () => window.clearTimeout(timer)
  }, [copiedKey])

  const effectiveCli = useMemo(
    () => mergeCliEnvironment(status?.cli ?? null, cliOverride),
    [cliOverride, status?.cli],
  )

  const contentOptions = useMemo<CliContentOptions>(() => ({
    hostKind,
    cli: effectiveCli,
    profile: 'lite',
    sessionId,
    workDir: resolvedWorkDir,
    locale: locale ?? (t('meta.lang') === 'en' ? 'en' : 'zh'),
  }), [effectiveCli, hostKind, locale, resolvedWorkDir, sessionId, t])

  const genericMcpJson = useMemo(() => buildAgentMcpJsonSnippet(contentOptions), [contentOptions])
  const genericChatPrompt = useMemo(() => buildAgentChatPrompt(contentOptions), [contentOptions])

  const { connectedAgents, installedAgents, notDetectedAgents } = useMemo(() => {
    const all = status?.agents ?? []
    const connected: AgentStatusEntry[] = []
    const installed: AgentStatusEntry[] = []
    const notDetected: AgentStatusEntry[] = []
    for (const entry of all) {
      if (entry.state === 'online' || entry.state === 'configured') {
        connected.push(entry)
      } else if (entry.state === 'installed') {
        installed.push(entry)
      } else {
        notDetected.push(entry)
      }
    }
    connected.sort((a, b) => {
      if (a.state !== b.state) return a.state === 'online' ? -1 : 1
      return (b.runtime.lastSeenAt ?? 0) - (a.runtime.lastSeenAt ?? 0)
    })
    return {
      connectedAgents: connected,
      installedAgents: installed,
      notDetectedAgents: notDetected,
    }
  }, [status?.agents])

  const handleCopy = async (key: string, value: string): Promise<void> => {
    const ok = await copyText(value)
    if (ok) setCopiedKey(key)
  }

  const handleSwitchWorkspaceClick = async (): Promise<void> => {
    if (!onSwitchWorkspace || switchingWorkdir) return
    setSwitchingWorkdir(true)
    try {
      await onSwitchWorkspace()
    } finally {
      setSwitchingWorkdir(false)
    }
  }

  const handleInstallCliClick = async (): Promise<void> => {
    if (!onInstallCli || installingCli) return
    setInstallingCli(true)
    setCliBannerNotice(null)
    try {
      const outcome = await onInstallCli()
      if (outcome && outcome.ok === false) {
        setCliBannerNotice({
          kind: 'err',
          text: t('cliAi.desktopCliEnableFailed', { reason: outcome.message || 'unknown error' }),
        })
      } else if (outcome) {
        setCliBannerNotice({
          kind: 'ok',
          text: outcome.installedPath
            ? t('cliAi.desktopCliEnabledOk', { path: outcome.installedPath })
            : (outcome.message || t('cliAi.desktopCliEnabledOk', { path: 'duckmap' })),
        })
      }
      await fetchAgentsStatus(true)
    } catch (err) {
      setCliBannerNotice({
        kind: 'err',
        text: t('cliAi.desktopCliEnableFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      })
    } finally {
      setInstallingCli(false)
    }
  }

  const showDesktopCliBanner = isDesktop && Boolean(onInstallCli) && !effectiveCli?.wrapperExists

  const copyLabel = (key: string, fallback: string) =>
    copiedKey === key ? t('cliAi.copied') : fallback

  const copyClass = (key: string, variant: 'default' | 'primary' | 'ghost' = 'default') => {
    const parts = [styles.copyBtn]
    if (variant === 'primary') parts.push(styles.copyBtnPrimary)
    if (variant === 'ghost') parts.push(styles.copyBtnGhost)
    if (copiedKey === key) parts.push(styles.copyBtnDone)
    return parts.join(' ')
  }

  const renderAgentCard = (agent: AgentStatusEntry, emphasizeConnect: boolean) => {
    const cliCmd = agent.supportsCliAdd || agent.id === 'duckmap-cli'
      ? buildAgentCliAddCommand(agent.id, contentOptions)
      : null
    const primaryCopyText = cliCmd ?? genericMcpJson
    const primaryCopyLabel = cliCmd ? t('cliAi.copyCliCmd') : t('cliAi.copyMcpJson')
    const primaryKey = `primary:${agent.id}`
    const promptKey = `prompt:${agent.id}`
    const previewOpen = expandedPreviewId === agent.id

    const isOnline = agent.state === 'online'
    const isConfigured = agent.state === 'configured'
    const dotClass = isOnline
      ? `${styles.statusDot} ${styles.statusDotOnline}`
      : isConfigured
        ? `${styles.statusDot} ${styles.statusDotConfigured}`
        : agent.state === 'installed'
          ? `${styles.statusDot} ${styles.statusDotInstalled}`
          : `${styles.statusDot} ${styles.statusDotNone}`

    const statePillClass = isOnline
      ? `${styles.stateBadge} ${styles.stateBadgeOnline}`
      : isConfigured
        ? `${styles.stateBadge} ${styles.stateBadgeConfigured}`
        : `${styles.stateBadge} ${styles.stateBadgeMuted}`

    const statePillText = isOnline
      ? [
          t('cliAi.stateOnline'),
          agent.runtime.sessionIds.length > 0 ? t('cliAi.statsSessions', { count: agent.runtime.sessionIds.length }) : null,
          t('cliAi.statsCalls', { count: agent.runtime.callCount }),
        ].filter(Boolean).join(' · ')
      : isConfigured
        ? t('cliAi.stateConfigured')
        : agent.state === 'installed'
          ? t('cliAi.stateInstalled')
          : t('cliAi.stateNotDetected')

    const relativeTime = formatRelativeTime(agent.runtime.lastSeenAt, t)
    const hintText = agent.id === 'duckmap-cli'
      ? t('cliAi.hintCliDirect')
      : cliCmd
        ? t('cliAi.hintCliAdd')
        : t('cliAi.hintMcpJson')

    return (
      <div
        key={agent.id}
        className={isOnline ? `${styles.agentCard} ${styles.agentCardOnline}` : styles.agentCard}
        data-agent-id={agent.id}
        data-agent-state={agent.state}
      >
        <div className={styles.agentRow}>
          <div className={styles.agentIdentity}>
            <span className={dotClass} aria-hidden="true" />
            <span className={styles.agentName}>{agent.displayName}</span>
            {agent.runtime.clientVersion && (
              <span className={styles.versionPill}>v{agent.runtime.clientVersion.replace(/^v/i, '')}</span>
            )}
          </div>
          <span className={statePillClass}>{statePillText}</span>
        </div>

        <div className={styles.agentMetaRow}>
          <div className={styles.agentMeta}>
            {isOnline ? (
              <>
                {relativeTime && <span>{t('cliAi.lastActive', { time: relativeTime })}</span>}
                {agent.runtime.lastToolName && (
                  <>
                    {relativeTime ? ' · ' : ''}
                    <span>
                      {t('cliAi.lastTool', { tool: '' })}
                      <code className={styles.agentMetaCode}>{agent.runtime.lastToolName}</code>
                    </span>
                  </>
                )}
              </>
            ) : isConfigured ? (
              <span>{t('cliAi.waitingForCalls')}</span>
            ) : (
              <span>{hintText}</span>
            )}
          </div>

          <div className={styles.actionRow}>
            {emphasizeConnect && (
              <button
                type="button"
                className={copyClass(primaryKey, 'primary')}
                onClick={() => void handleCopy(primaryKey, primaryCopyText)}
              >
                {copyLabel(primaryKey, primaryCopyLabel)}
              </button>
            )}
            <button
              type="button"
              className={copyClass(promptKey, 'default')}
              onClick={() => void handleCopy(promptKey, genericChatPrompt)}
            >
              {copyLabel(promptKey, t('cliAi.copyForAgent'))}
            </button>
            <button
              type="button"
              className={copyClass(`toggle:${agent.id}`, 'ghost')}
              aria-expanded={previewOpen}
              onClick={() => setExpandedPreviewId((cur) => (cur === agent.id ? null : agent.id))}
            >
              {previewOpen ? t('cliAi.hideConfig') : t('cliAi.showConfig')}
            </button>
          </div>
        </div>

        {previewOpen && (
          <div>
            <pre className={styles.previewPre}>{primaryCopyText}</pre>
            {!emphasizeConnect && (
              <div className={styles.actionRow} style={{ marginTop: 6 }}>
                <button
                  type="button"
                  className={copyClass(primaryKey, 'default')}
                  onClick={() => void handleCopy(primaryKey, primaryCopyText)}
                >
                  {copyLabel(primaryKey, primaryCopyLabel)}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  const connectedCount = status?.summary.connectedCount ?? connectedAgents.length
  const onlineCount = status?.summary.onlineCount ?? connectedAgents.filter((a) => a.state === 'online').length
  const installedCount = status?.summary.installedOnlyCount ?? installedAgents.length

  return (
    <div
      className={styles.backdrop}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="duckmap-agent-console-title"
        data-agent-console-dialog=""
      >
        <div className={styles.header}>
          <div className={styles.headerTitleWrap}>
            <h2 id="duckmap-agent-console-title" className={styles.title}>
              {t('cliAi.consoleTitle')}
            </h2>
          </div>
          <div className={styles.headerActions}>
            <button
              type="button"
              className={styles.refreshBtn}
              disabled={refreshing}
              onClick={() => void fetchAgentsStatus(true)}
              data-agent-console-refresh=""
            >
              {refreshing ? t('cliAi.refreshing') : t('cliAi.refresh')}
            </button>
            <button
              type="button"
              className={styles.closeBtn}
              onClick={onClose}
              aria-label={t('cliAi.close')}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
        </div>

        <div className={styles.summaryBar} data-agent-console-summary="">
          <div className={styles.summaryCounts}>
            <span>{t('cliAi.summaryConnected', { count: connectedCount })}</span>
            {onlineCount > 0 && (
              <span className={styles.summaryOnlineTag}>({t('cliAi.summaryOnline', { count: onlineCount })})</span>
            )}
            <span className={styles.summaryDot} aria-hidden="true">·</span>
            <span>{t('cliAi.summaryInstalled', { count: installedCount })}</span>
          </div>
          <div className={styles.workdirWrap}>
            <span
              className={styles.workdirPath}
              title={resolvedWorkDir ?? t('cliAi.workdirUnbound')}
            >
              {t('cliAi.workdirLabel')}: {resolvedWorkDir ?? t('cliAi.workdirUnbound')}
            </span>
            {onSwitchWorkspace && (
              <button
                type="button"
                className={styles.inlineActionBtn}
                disabled={switchingWorkdir}
                onClick={() => void handleSwitchWorkspaceClick()}
                data-agent-console-switch-workdir=""
              >
                {switchingWorkdir ? t('cliAi.workdirSwitching') : t('cliAi.workdirSwitch')}
              </button>
            )}
          </div>
        </div>

        <div className={styles.body}>
          {showDesktopCliBanner && (
            <div className={styles.desktopBanner} data-desktop-cli-banner="">
              <div className={styles.desktopBannerText}>
                <span className={styles.desktopBannerTitle}>{t('cliAi.desktopCliBannerTitle')}</span>
                <span className={styles.desktopBannerDesc}>{t('cliAi.desktopCliBannerDesc')}</span>
              </div>
              <button
                type="button"
                className={styles.desktopBannerBtn}
                disabled={installingCli}
                onClick={() => void handleInstallCliClick()}
                data-desktop-cli-install-btn=""
              >
                {installingCli ? t('cliAi.desktopCliEnabling') : t('cliAi.desktopCliEnableBtn')}
              </button>
            </div>
          )}

          {cliBannerNotice && (
            <div className={cliBannerNotice.kind === 'ok' ? styles.noticeOk : styles.noticeErr} role="status">
              {cliBannerNotice.text}
            </div>
          )}

          {loading ? (
            <p className={styles.emptyHint}>{t('cliAi.loadingStatus')}</p>
          ) : (
            <>
              <section className={styles.groupSection} data-agent-group="connected">
                <div className={styles.groupHead}>
                  <h3 className={styles.groupTitle}>
                    <span>{t('cliAi.groupConnected')}</span>
                    <span className={styles.groupCount}>({connectedAgents.length})</span>
                  </h3>
                </div>
                {connectedAgents.length > 0 ? (
                  <div className={styles.agentList}>
                    {connectedAgents.map((agent) => renderAgentCard(agent, false))}
                  </div>
                ) : (
                  <p className={styles.emptyHint}>{t('cliAi.emptyConnected')}</p>
                )}
              </section>

              {installedAgents.length > 0 && (
                <section className={styles.groupSection} data-agent-group="installed">
                  <div className={styles.groupHead}>
                    <h3 className={styles.groupTitle}>
                      <span>{t('cliAi.groupInstalled')}</span>
                      <span className={styles.groupCount}>({installedAgents.length})</span>
                    </h3>
                    <p className={styles.groupHint}>{t('cliAi.groupInstalledHint')}</p>
                  </div>
                  <div className={styles.agentList}>
                    {installedAgents.map((agent) => renderAgentCard(agent, true))}
                  </div>
                </section>
              )}

              <section className={styles.groupSection} data-agent-group="not-detected">
                <button
                  type="button"
                  className={styles.collapseToggle}
                  aria-expanded={notDetectedExpanded}
                  onClick={() => setNotDetectedExpanded((v) => !v)}
                  data-agent-not-detected-toggle=""
                >
                  <span>
                    {notDetectedExpanded ? '▾ ' : '▸ '}
                    {t('cliAi.groupNotDetectedToggle', { count: notDetectedAgents.length })}
                  </span>
                </button>

                {notDetectedExpanded && (
                  <div className={styles.agentList}>
                    {notDetectedAgents.map((agent) => renderAgentCard(agent, true))}
                    <div className={styles.agentCard} data-agent-generic-setup="">
                      <div className={styles.agentRow}>
                        <span className={styles.agentName}>{t('cliAi.genericTitle')}</span>
                        <div className={styles.actionRow}>
                          <button
                            type="button"
                            className={copyClass('generic:mcp', 'primary')}
                            onClick={() => void handleCopy('generic:mcp', genericMcpJson)}
                          >
                            {copyLabel('generic:mcp', t('cliAi.copyMcpJson'))}
                          </button>
                          <button
                            type="button"
                            className={copyClass('generic:prompt', 'default')}
                            onClick={() => void handleCopy('generic:prompt', genericChatPrompt)}
                          >
                            {copyLabel('generic:prompt', t('cliAi.copyForAgent'))}
                          </button>
                        </div>
                      </div>
                      <span className={styles.agentMeta}>{t('cliAi.genericDesc')}</span>
                      <pre className={styles.previewPre}>{genericMcpJson}</pre>
                    </div>
                  </div>
                )}
              </section>
            </>
          )}
        </div>

        <div className={styles.footer}>{t('cliAi.footerNote')}</div>
      </div>
    </div>
  )
}

export const AgentConsoleDialog = CliAiDialog
