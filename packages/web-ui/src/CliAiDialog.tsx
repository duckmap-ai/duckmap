/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 「命令行与 AI」弹窗（保持 `CliAiDialog` / `AgentConsoleDialog` 双导出兼容）：
 * - 上下双区彻底分离：
 *   1. 终端命令（DuckMap CLI）：独立管理本机 `duckmap` 命令安装/重装状态（Desktop 免 Node wrapper；非 Desktop 给出 npm 安装命令）；
 *   2. 本机 Agent 接入推荐：按运行环境自动分流默认推荐（Desktop → CLI + Skill「复制说明」；其他环境 → 本地 MCP「复制 JSON」），
 *      统一展示「轻量版 Lite (16) / 标准版 Standard (71)」，备选方案默认折叠；
 * - 中英文各精选 Top 8 主流 Agent（表格清爽呈现，零重复按钮，支持单行展开专属配置）；
 * - 底部附更多 Agent 与多 Agent 调度环境（如 Orca）通用接入说明；
 * - 严格保持 P0 安全红线：Desktop 模式下零 `npm` / `npx` / `workspace:` 输出，仅只读探测本机状态。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentsStatusResponse, AgentStatusEntry, LocalCliEnvironment } from '@duckmap/shared'
import { apiFetch } from './api-client.js'
import type { ClientHostKind } from './bridge/types.js'
import {
  DUCKMAP_CLI_INSTALL_CMD,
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

type FitKind = 'plugin' | 'cli' | 'mcp' | 'both'

interface CatalogAgentSpec {
  id: string
  displayName: string
  icon: string
  fit: FitKind
  /** Optional KnownAgentId matching `/webgis/agents/status` live detector results. */
  detectedId?: string
}

const ZH_TOP8_AGENTS: readonly CatalogAgentSpec[] = [
  { id: 'dsh', displayName: 'DSH', icon: 'D', fit: 'plugin' },
  { id: 'workbuddy', displayName: 'WorkBuddy', icon: 'W', fit: 'mcp' },
  { id: 'qwencode', displayName: 'QwenCode', icon: 'Q', fit: 'cli' },
  { id: 'doubao-work', displayName: '豆包工作', icon: '豆', fit: 'mcp' },
  { id: 'kimi-work', displayName: 'Kimi Work', icon: 'K', fit: 'both' },
  { id: 'baidu-dazi', displayName: '百度搭子', icon: '度', fit: 'mcp' },
  { id: 'claude-code', displayName: 'Claude Code', icon: 'C', fit: 'cli', detectedId: 'claude-code' },
  { id: 'codex', displayName: 'Codex CLI', icon: 'X', fit: 'cli', detectedId: 'codex' },
]

const EN_TOP8_AGENTS: readonly CatalogAgentSpec[] = [
  { id: 'claude-code', displayName: 'Claude Code', icon: 'C', fit: 'cli', detectedId: 'claude-code' },
  { id: 'cursor', displayName: 'Cursor', icon: '⌘', fit: 'both', detectedId: 'cursor' },
  { id: 'codex', displayName: 'Codex CLI', icon: 'X', fit: 'cli', detectedId: 'codex' },
  { id: 'antigravity', displayName: 'Antigravity', icon: 'AG', fit: 'both' },
  { id: 'gemini-desktop', displayName: 'Gemini Desktop', icon: 'G', fit: 'mcp', detectedId: 'gemini-desktop' },
  { id: 'claude-desktop', displayName: 'Claude Desktop', icon: 'A', fit: 'mcp', detectedId: 'claude-desktop' },
  { id: 'windsurf', displayName: 'Windsurf', icon: 'W', fit: 'both' },
  { id: 'vscode-copilot', displayName: 'VS Code Copilot', icon: 'V', fit: 'mcp' },
  { id: 'cline', displayName: 'Cline', icon: 'L', fit: 'both' },
]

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

function shortenPath(p: string): string {
  const normalized = p.trim()
  const parts = normalized.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 3) return normalized
  return `…/${parts.slice(-2).join('/')}`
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
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [resolvedWorkDir, setResolvedWorkDir] = useState<string | null>(() => workDirProp?.trim() || null)
  const [switchingWorkdir, setSwitchingWorkdir] = useState<boolean>(false)
  const [installingCli, setInstallingCli] = useState<boolean>(false)
  const [cliBannerNotice, setCliBannerNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [mcpProfile, setMcpProfile] = useState<'lite' | 'full'>('lite')
  const [altOpen, setAltOpen] = useState<boolean>(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null)
  const lastRefreshAtRef = useRef<number>(0)

  const isDesktop = String(hostKind).trim().toLowerCase() === 'desktop'
  const effectiveLocale: WebgisLocale = locale ?? (t('meta.lang') === 'en' ? 'en' : 'zh')
  const apiPrefix = apiBaseUrl.replace(/\/$/, '')

  useEffect(() => {
    if (workDirProp !== undefined) {
      setResolvedWorkDir(workDirProp?.trim() || null)
    }
  }, [workDirProp])

  useEffect(() => {
    if (initialStatus) {
      setStatus(initialStatus)
    }
  }, [initialStatus])

  const fetchAgentsStatus = useCallback(async (forceRefresh: boolean) => {
    lastRefreshAtRef.current = Date.now()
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
      // Keep previous snapshot gracefully
    } finally {
      setRefreshing(false)
    }
  }, [apiPrefix, onStatusUpdated])

  useEffect(() => {
    void fetchAgentsStatus(true)
  }, [fetchAgentsStatus])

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
    profile: mcpProfile,
    sessionId,
    workDir: resolvedWorkDir,
    locale: effectiveLocale,
  }), [effectiveCli, effectiveLocale, hostKind, mcpProfile, resolvedWorkDir, sessionId])

  const mcpJsonSnippet = useMemo(() => buildAgentMcpJsonSnippet(contentOptions), [contentOptions])
  const mcpJsonOneLine = useMemo(() => mcpJsonSnippet.replace(/\s+/g, ' ').trim(), [mcpJsonSnippet])
  const cliGuidePrompt = useMemo(() => buildAgentChatPrompt(contentOptions), [contentOptions])

  const detectedById = useMemo(() => {
    const map = new Map<string, AgentStatusEntry>()
    for (const entry of status?.agents ?? []) {
      map.set(entry.id, entry)
    }
    return map
  }, [status?.agents])

  const catalog = effectiveLocale === 'zh' ? ZH_TOP8_AGENTS : EN_TOP8_AGENTS

  const summaryCounts = useMemo(() => {
    let connected = 0
    let installed = 0
    for (const spec of catalog) {
      const entry = spec.detectedId ? detectedById.get(spec.detectedId) : undefined
      if (!entry) continue
      if (entry.state === 'online' || entry.state === 'configured') connected += 1
      else if (entry.state === 'installed') installed += 1
    }
    return { connected, installed }
  }, [catalog, detectedById])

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

  const wrapperInstalled = Boolean(effectiveCli?.wrapperExists)
  const wrapperPathLabel = effectiveCli?.wrapperPath
    ?? (effectiveCli?.platform === 'win32' ? '%LOCALAPPDATA%\\DuckMap\\bin\\duckmap.cmd' : '~/.local/bin/duckmap')

  const fitLabel = (fit: FitKind) => {
    if (fit === 'plugin') return t('cliAi.fitPlugin')
    if (fit === 'cli') return t('cliAi.fitCli')
    if (fit === 'mcp') return t('cliAi.fitMcp')
    return t('cliAi.fitBoth')
  }

  const renderProfileSeg = () => (
    <div className={styles.seg} role="group" aria-label={t('cliAi.colProfile')}>
      <button
        type="button"
        aria-pressed={mcpProfile === 'lite'}
        onClick={() => setMcpProfile('lite')}
      >
        {t('cliAi.profileLite')}
      </button>
      <button
        type="button"
        aria-pressed={mcpProfile === 'full'}
        onClick={() => setMcpProfile('full')}
      >
        {t('cliAi.profileStandard')}
      </button>
    </div>
  )

  const rowSnippetFor = (spec: CatalogAgentSpec, entry?: AgentStatusEntry): { text: string; copyable: boolean } => {
    if (spec.id === 'dsh') {
      return { text: t('cliAi.snippetDsh'), copyable: false }
    }
    if (spec.fit === 'cli') {
      const addCmd = entry?.supportsCliAdd ? buildAgentCliAddCommand(entry.id, contentOptions) : null
      return { text: addCmd ?? t('cliAi.snippetCliGuide'), copyable: Boolean(addCmd) }
    }
    return { text: mcpJsonOneLine, copyable: true }
  }

  const workdirLabel = resolvedWorkDir ? shortenPath(resolvedWorkDir) : t('cliAi.workdirUnbound')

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
            <span className={styles.brandDots} aria-hidden="true">
              <i />
              <i />
            </span>
            <h2 id="duckmap-agent-console-title" className={styles.title}>
              {t('cliAi.title')}
            </h2>
            <span className={styles.envChip}>
              {isDesktop ? t('cliAi.envDesktop') : t('cliAi.envOther')}
            </span>
          </div>
          <div className={styles.headerActions}>
            <button
              type="button"
              className={styles.iconBtn}
              disabled={refreshing}
              onClick={() => void fetchAgentsStatus(true)}
              title={refreshing ? t('cliAi.refreshing') : t('cliAi.refresh')}
              aria-label={t('cliAi.refresh')}
              data-agent-console-refresh=""
            >
              ↻
            </button>
            <button
              type="button"
              className={styles.iconBtn}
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

        <div className={styles.body}>
          {/* ===== Section 1: 终端命令（DuckMap CLI）—— 与 Agent 彻底分离 ===== */}
          <section className={styles.section} data-cli-section="">
            <div className={styles.sectionHead}>
              <h3 className={styles.sectionTitle}>{t('cliAi.cliSectionTitle')}</h3>
              {onSwitchWorkspace ? (
                <button
                  type="button"
                  className={styles.workdirPill}
                  disabled={switchingWorkdir}
                  onClick={() => void handleSwitchWorkspaceClick()}
                  title={resolvedWorkDir ?? t('cliAi.workdirUnbound')}
                  data-agent-console-switch-workdir=""
                >
                  {switchingWorkdir ? t('cliAi.workdirSwitching') : `${workdirLabel} ▾`}
                </button>
              ) : (
                <span
                  className={`${styles.workdirPill} ${styles.workdirStatic}`}
                  title={resolvedWorkDir ?? t('cliAi.workdirUnbound')}
                >
                  {workdirLabel}
                </span>
              )}
            </div>
            <p className={styles.sectionDesc}>
              {isDesktop ? t('cliAi.cliSectionDescDesktop') : t('cliAi.cliSectionDescOther')}
            </p>
            <div className={styles.kvRow}>
              {isDesktop ? (
                <>
                  <span className={wrapperInstalled ? styles.statusLine : `${styles.statusLine} ${styles.statusLineWarn}`}>
                    <span className={styles.checkCircle} aria-hidden="true">
                      {wrapperInstalled ? '✓' : '!'}
                    </span>
                    <span>
                      {wrapperInstalled ? t('cliAi.cliInstalledAt') : t('cliAi.cliNotInstalledAt')}{' '}
                      <code>{wrapperPathLabel}</code>
                    </span>
                  </span>
                  {onInstallCli && (
                    <button
                      type="button"
                      className={wrapperInstalled ? styles.btnOutline : styles.btnPrimary}
                      disabled={installingCli}
                      onClick={() => void handleInstallCliClick()}
                      data-desktop-cli-install-btn=""
                    >
                      {installingCli
                        ? t('cliAi.desktopCliEnabling')
                        : (wrapperInstalled ? t('cliAi.cliReinstallBtn') : t('cliAi.cliInstallBtn'))}
                    </button>
                  )}
                </>
              ) : (
                <>
                  <span className={`${styles.statusLine} ${styles.statusLineWarn}`}>
                    <code className={styles.cmdChip}>{DUCKMAP_CLI_INSTALL_CMD}</code>
                  </span>
                  <button
                    type="button"
                    className={copiedKey === 'npm-install' ? `${styles.btnOutline} ${styles.btnDone}` : styles.btnOutline}
                    onClick={() => void handleCopy('npm-install', DUCKMAP_CLI_INSTALL_CMD)}
                  >
                    {copiedKey === 'npm-install' ? t('cliAi.copied') : t('cliAi.cliCopyInstallBtn')}
                  </button>
                </>
              )}
            </div>
            {cliBannerNotice && (
              <div className={cliBannerNotice.kind === 'ok' ? styles.noticeOk : styles.noticeErr} role="status">
                {cliBannerNotice.text}
              </div>
            )}
          </section>

          {/* ===== Section 2: 本机 Agent 接入推荐（自动按 Desktop -> CLI / 其他 -> MCP 分流） ===== */}
          <section className={styles.section} data-agent-section="">
            <div className={styles.sectionHead}>
              <h3 className={styles.sectionTitle}>
                <span>{t('cliAi.consoleTitle')}</span>
                <span className={styles.recBadge}>
                  {isDesktop ? t('cliAi.recBadgeCli') : t('cliAi.recBadgeMcp')}
                </span>
              </h3>
            </div>
            <p className={styles.sectionDesc}>{t('cliAi.agentTagline')}</p>

            {isDesktop ? (
              <>
                <div className={styles.recActionRow}>
                  <div className={styles.recActionText}>
                    <span className={styles.recActionTitle}>
                      {t('cliAi.primaryCliTitle')}
                      <span className={`${styles.modeBadge} ${styles.modeCli}`}>CLI · Skill</span>
                    </span>
                    <span className={styles.recActionSub}>{t('cliAi.primaryCliDesc')}</span>
                  </div>
                  <button
                    type="button"
                    className={copiedKey === 'primary:cli' ? `${styles.btnPrimary} ${styles.btnDone}` : styles.btnPrimary}
                    onClick={() => void handleCopy('primary:cli', cliGuidePrompt)}
                  >
                    {copiedKey === 'primary:cli' ? t('cliAi.copied') : t('cliAi.copySkill')}
                  </button>
                </div>

                <button
                  type="button"
                  className={styles.altToggle}
                  aria-expanded={altOpen}
                  onClick={() => setAltOpen((v) => !v)}
                >
                  <span>{altOpen ? '▾' : '▸'}</span>
                  <span>{t('cliAi.altToggleToMcp')}</span>
                </button>
                {altOpen && (
                  <div className={styles.altBox}>
                    <div className={styles.altBoxHead}>
                      <span>{t('cliAi.altMcpHint')}</span>
                      {renderProfileSeg()}
                    </div>
                    <div className={styles.altCodeRow}>
                      <code className={styles.altCode}>{mcpJsonOneLine}</code>
                      <button
                        type="button"
                        className={styles.tinyBtn}
                        onClick={() => void handleCopy('alt:mcp', mcpJsonSnippet)}
                      >
                        {copiedKey === 'alt:mcp' ? t('cliAi.copied') : t('cliAi.copyMcpJson')}
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <>
                <div className={styles.recActionRow}>
                  <div className={styles.recActionText}>
                    <span className={styles.recActionTitle}>
                      {t('cliAi.primaryMcpTitle')}
                      <span className={`${styles.modeBadge} ${mcpProfile === 'lite' ? styles.modeLite : styles.modeStandard}`}>
                        {mcpProfile === 'lite' ? t('cliAi.profileLite') : t('cliAi.profileStandard')}
                      </span>
                    </span>
                    <span className={styles.recActionSub}>
                      {mcpProfile === 'lite' ? t('cliAi.primaryMcpDescLite') : t('cliAi.primaryMcpDescStd')}
                    </span>
                  </div>
                  <div className={styles.recActionControls}>
                    {renderProfileSeg()}
                    <button
                      type="button"
                      className={copiedKey === 'primary:mcp' ? `${styles.btnPrimary} ${styles.btnDone}` : styles.btnPrimary}
                      onClick={() => void handleCopy('primary:mcp', mcpJsonSnippet)}
                    >
                      {copiedKey === 'primary:mcp' ? t('cliAi.copied') : t('cliAi.copyMcpJson')}
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  className={styles.altToggle}
                  aria-expanded={altOpen}
                  onClick={() => setAltOpen((v) => !v)}
                >
                  <span>{altOpen ? '▾' : '▸'}</span>
                  <span>{t('cliAi.altToggleToCli')}</span>
                </button>
                {altOpen && (
                  <div className={styles.altBox}>
                    <div className={styles.altCodeRow}>
                      <code className={styles.altCode}>duckmap open --state</code>
                      <button
                        type="button"
                        className={styles.tinyBtn}
                        onClick={() => void handleCopy('alt:cli', cliGuidePrompt)}
                      >
                        {copiedKey === 'alt:cli' ? t('cliAi.copied') : t('cliAi.copySkill')}
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            <div className={styles.tableHeader}>
              <strong>{t('cliAi.tableTitle')}</strong>
              <span>{t('cliAi.tableSummary', { connected: summaryCounts.connected, installed: summaryCounts.installed })}</span>
            </div>

            <table className={styles.agentTable} data-agent-top8-table="">
              <thead>
                <tr>
                  <th>{t('cliAi.colAgent')}</th>
                  <th>{t('cliAi.colFit')}</th>
                  <th>{t('cliAi.colProfile')}</th>
                  <th>{t('cliAi.colStatus')}</th>
                  <th>{t('cliAi.colAction')}</th>
                </tr>
              </thead>
              <tbody>
                {catalog.map((spec) => {
                  const entry = spec.detectedId ? detectedById.get(spec.detectedId) : undefined
                  const stateKind = entry?.state ?? 'supported'
                  const stateClass = stateKind === 'online'
                    ? styles.stateOnline
                    : stateKind === 'configured'
                      ? styles.stateConfigured
                      : stateKind === 'installed'
                        ? styles.stateInstalled
                        : stateKind === 'not_detected'
                          ? styles.stateNotDetected
                          : styles.stateSupported
                  const stateLabel = stateKind === 'online'
                    ? t('cliAi.stateOnline')
                    : stateKind === 'configured'
                      ? t('cliAi.stateConfigured')
                      : stateKind === 'installed'
                        ? t('cliAi.stateInstalled')
                        : stateKind === 'not_detected'
                          ? t('cliAi.stateNotDetected')
                          : t('cliAi.stateSupported')
                  const isOpen = expandedRowId === spec.id
                  const snippet = rowSnippetFor(spec, entry)
                  const profileBadge = spec.fit === 'plugin'
                    ? <span className={`${styles.modeBadge} ${styles.modeStandard}`}>{t('cliAi.fitPlugin')}</span>
                    : spec.fit === 'cli'
                      ? <span className={`${styles.modeBadge} ${styles.modeCli}`}>CLI</span>
                      : <span className={`${styles.modeBadge} ${styles.modeLite}`}>{t('cliAi.profileLite')}</span>

                  return (
                    <Fragment key={spec.id}>
                      <tr data-agent-id={spec.id} data-agent-state={stateKind}>
                        <td>
                          <div className={styles.agentCell}>
                            <span className={styles.agentIcon} aria-hidden="true">{spec.icon}</span>
                            <span>{spec.displayName}</span>
                          </div>
                        </td>
                        <td><span className={styles.fitText}>{fitLabel(spec.fit)}</span></td>
                        <td>{profileBadge}</td>
                        <td>
                          <span className={`${styles.statePill} ${stateClass}`}>
                            <span className={styles.stateDot} aria-hidden="true" />
                            <span>{stateLabel}</span>
                          </span>
                        </td>
                        <td className={styles.actionCell}>
                          <button
                            type="button"
                            className={styles.rowLink}
                            aria-expanded={isOpen}
                            onClick={() => setExpandedRowId((cur) => (cur === spec.id ? null : spec.id))}
                          >
                            {isOpen ? t('cliAi.rowHide') : t('cliAi.rowView')}
                          </button>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr>
                          <td colSpan={5} className={styles.expandTd}>
                            <div className={styles.expandBox}>
                              <code className={styles.expandCode} title={snippet.text}>{snippet.text}</code>
                              {snippet.copyable && (
                                <button
                                  type="button"
                                  className={styles.tinyBtn}
                                  onClick={() => void handleCopy(`row:${spec.id}`, snippet.text === mcpJsonOneLine ? mcpJsonSnippet : snippet.text)}
                                >
                                  {copiedKey === `row:${spec.id}` ? t('cliAi.copied') : t('cliAi.copy')}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>

            <p className={styles.moreNote}>{t('cliAi.moreAgentsNote')}</p>
          </section>
        </div>

        <div className={styles.footer}>
          <span>{t('cliAi.footerNote')}</span>
        </div>
      </div>
    </div>
  )
}

export const AgentConsoleDialog = CliAiDialog
