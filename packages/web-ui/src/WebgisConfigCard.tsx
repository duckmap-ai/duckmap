/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { apiFetch } from './api-client.js'
import { useEffect, useState } from 'react'
import { ChevronDownIcon as IconChevronDownOutlineMedium } from './icons/ChevronDownIcon.js'
import type { WebgisLocale, WebgisT } from './i18n/keys.js'
import type { DuckmapTheme } from './theme.js'
import { VisionConfigSection } from './VisionConfigCard.js'
import { DatabaseSourcesSection } from './DatabaseSourcesSection.js'
import { BasemapSchemesSection } from './BasemapSchemesSection.js'
import { OnlineServicesConfigSection } from './OnlineServicesConfigSection.js'
import { TelemetryConfigSection } from './telemetry/TelemetryConfigSection.js'
import { RenderConfigSection } from './RenderConfigSection.js'
import styles from './webgis.module.css'

/**
 * 5 步向导事件名与进度存储键（与 QuickStartTutor.tsx 导出的同名常量保持一致）。
 * 这里刻意不直接 import QuickStartTutor，避免 DSH Shell 入口（DshConfigCard）把 gis 懒 chunk 的依赖打进主包。
 *
 * Tutor event names and localStorage key (kept in sync with the exports in QuickStartTutor.tsx).
 * Intentionally not importing QuickStartTutor here so the DSH shell entry (DshConfigCard) never pulls
 * gis lazy-chunk dependencies into the main bundle.
 */
const TUTOR_OPEN_EVENT = 'duckmap:open-quick-start-tutor'
const TUTOR_PROGRESS_EVENT = 'duckmap:quick-start-tutor-progress'
const TUTOR_PROGRESS_KEY = 'duckmap.quickStart.v1'
const TUTOR_TOTAL_STEPS = 5

interface TutorSummary {
  completedCount: number
  totalSteps: number
  allDone: boolean
  hiddenFromTopbar: boolean
}

/** 读取当前 5 步向导进度摘要（与 QuickStartTutor.readQuickStartTutorSummary 语义一致）。 */
function readTutorSummary(): TutorSummary {
  let completedCount = 0
  let dontAutoOpen = false
  try {
    if (typeof window === 'undefined') {
      return { completedCount: 0, totalSteps: TUTOR_TOTAL_STEPS, allDone: false, hiddenFromTopbar: false }
    }
    const raw = window.localStorage.getItem(TUTOR_PROGRESS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { completed?: unknown; dontAutoOpen?: unknown }
      if (Array.isArray(parsed.completed)) {
        completedCount = new Set(
          parsed.completed.filter(
            (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < TUTOR_TOTAL_STEPS,
          ),
        ).size
      }
      dontAutoOpen = parsed.dontAutoOpen === true
    }
  } catch { /* ignore storage failures */ }
  const allDone = completedCount === TUTOR_TOTAL_STEPS
  return {
    completedCount,
    totalSteps: TUTOR_TOTAL_STEPS,
    allDone,
    hiddenFromTopbar: allDone || dontAutoOpen,
  }
}

export interface WebgisConfigCardProps {
  t: WebgisT
  /**
   * 展示形态：
   * - `card`（默认）：保留外层可折叠卡片，适配 DSH 设置页插件列表；
   * - `drawer`：独立/MCP 工作台右侧设置抽屉形态，直接展开、去掉重复外框与宿主遗留开关。
   */
  variant?: 'card' | 'drawer'
  /** 是否显示「启动 / 关闭」总开关（默认仅 `card` 模式显示）。 */
  showEnableToggle?: boolean
  /** 是否显示「视觉模型」子区（默认仅 `card` 模式显示；MCP/现代多模态宿主无需重复配置）。 */
  showVisionSection?: boolean
  /** 当前界面语言（仅工作台设置抽屉传入，用于显示语言偏好切换）。 */
  locale?: WebgisLocale
  /** 当前外观主题（仅工作台设置抽屉传入，用于显示外观偏好切换）。 */
  theme?: DuckmapTheme
  /** 切换界面语言（未提供时不在设置项中显示语言切换）。 */
  onLocaleChange?: (locale: WebgisLocale) => void
  /** 切换外观主题（未提供时不在设置项中显示外观切换）。 */
  onThemeChange?: (theme: DuckmapTheme) => void
  /** 当前宿主标识（仅用于双保险门禁：DSH 端绝不展示本机 Agent 接入入口）。 */
  hostKind?: string
  /** 本机已接入 Agent 数量（仅非 DSH 设置抽屉顶部展示紧凑摘要）。 */
  connectedAgentCount?: number
  /** 打开「本机 Agent 接入控制台」回调（仅 `variant === 'drawer'` 且 `hostKind !== 'dsh'` 时渲染）。 */
  onOpenAgentConsole?: () => void
  /** `drawer` 形态下的关闭回调。 */
  onClose?: () => void
}

/**
 * DuckMap 设置面板 / DSH 插件配置卡片：
 * - 独立/MCP 工作台（`variant="drawer"`）：直接展开渲染渲染阈值、基础底图、在线服务、数据库源、帮助改进；
 * - DSH 插件列表（`variant="card"`）：保留外层折叠壳，按需保留启停开关与视觉模型子区。
 * 后端 `/webgis/plugin-config` 与 `/webgis/vision-config` 路由保持兼容不变。
 */
export function WebgisConfigCard({
  t,
  variant = 'card',
  showEnableToggle = variant === 'card',
  showVisionSection = variant === 'card',
  locale,
  theme,
  onLocaleChange,
  onThemeChange,
  hostKind,
  connectedAgentCount = 0,
  onOpenAgentConsole,
  onClose,
}: WebgisConfigCardProps) {
  const isDrawer = variant === 'drawer'
  const [open, setOpen] = useState(isDrawer)
  const [enabled, setEnabled] = useState(true)
  const [loading, setLoading] = useState(showEnableToggle)
  const [toggling, setToggling] = useState(false)
  const [error, setError] = useState('')
  const [catalogVersion, setCatalogVersion] = useState(0)
  const [tutorSummary, setTutorSummary] = useState<TutorSummary>(() => readTutorSummary())

  // 同步向导进度（完成步骤、重置或跨标签页存储变更） / Sync tutor progress (completion, reset, or storage events)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const refresh = (): void => setTutorSummary(readTutorSummary())
    window.addEventListener(TUTOR_PROGRESS_EVENT, refresh)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener(TUTOR_PROGRESS_EVENT, refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])

  useEffect(() => {
    if (!showEnableToggle) return
    let cancelled = false
    apiFetch('/webgis/status', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((s: { enabled: boolean }) => {
        if (cancelled) return
        setEnabled(!!s.enabled)
        setError('')
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [showEnableToggle])

  const toggle = async (): Promise<void> => {
    setToggling(true)
    setError('')
    try {
      const next = !enabled
      const res = await apiFetch('/webgis/plugin-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      })
      const body = (await res.json().catch(() => ({}))) as { message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      setEnabled(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setToggling(false)
    }
  }

  const content = (
    <>
      {isDrawer && onOpenAgentConsole && hostKind !== 'dsh' && (
        <div className={styles.settingsAgentCard} data-settings-agent-entry="">
          <div className={styles.settingsTutorText}>
            <span className={styles.settingsTutorTitle}>{t('settings.agentsTitle')}</span>
            <span className={styles.settingsTutorState}>
              {connectedAgentCount > 0
                ? t('settings.agentsConnectedSummary', { count: connectedAgentCount })
                : t('settings.agentsNoneConnected')}
            </span>
          </div>
          <button
            type="button"
            className={styles.settingsTutorBtn}
            onClick={() => {
              onClose?.()
              onOpenAgentConsole()
            }}
            data-settings-agent-open=""
          >
            {t('settings.agentsManageBtn')}
          </button>
        </div>
      )}
      {(onLocaleChange || onThemeChange) && (
        <div className={styles.settingsPrefs}>
          <div className={styles.settingsSectionLabel}>{t('settings.displaySection')}</div>
          {onLocaleChange && (
            <div className={styles.settingsPrefRow}>
              <span className={styles.settingsPrefLabel}>{t('settings.languageLabel')}</span>
              <div className={styles.settingsSeg} role="group" aria-label={t('settings.languageLabel')}>
                <button
                  type="button"
                  className={locale === 'zh' ? `${styles.settingsSegBtn} ${styles.settingsSegBtnActive}` : styles.settingsSegBtn}
                  aria-pressed={locale === 'zh'}
                  onClick={() => onLocaleChange('zh')}
                >
                  {t('settings.langZh')}
                </button>
                <button
                  type="button"
                  className={locale === 'en' ? `${styles.settingsSegBtn} ${styles.settingsSegBtnActive}` : styles.settingsSegBtn}
                  aria-pressed={locale === 'en'}
                  onClick={() => onLocaleChange('en')}
                >
                  {t('settings.langEn')}
                </button>
              </div>
            </div>
          )}
          {onThemeChange && (
            <div className={styles.settingsPrefRow}>
              <span className={styles.settingsPrefLabel}>{t('settings.appearanceLabel')}</span>
              <div className={styles.settingsSeg} role="group" aria-label={t('settings.appearanceLabel')}>
                <button
                  type="button"
                  className={theme === 'light' ? `${styles.settingsSegBtn} ${styles.settingsSegBtnActive}` : styles.settingsSegBtn}
                  aria-pressed={theme === 'light'}
                  onClick={() => onThemeChange('light')}
                >
                  {t('settings.themeLight')}
                </button>
                <button
                  type="button"
                  className={theme === 'dark' ? `${styles.settingsSegBtn} ${styles.settingsSegBtnActive}` : styles.settingsSegBtn}
                  aria-pressed={theme === 'dark'}
                  onClick={() => onThemeChange('dark')}
                >
                  {t('settings.themeDark')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {showEnableToggle && (
        <div className={styles.settingsToggleRow}>
          <span className={styles.settingsToggleText}>
            <span className={styles.settingsToggleLabel}>{t('settings.enableLabel')}</span>
            <span className={styles.settingsHint}>{t('settings.enableHint')}</span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            data-on={enabled}
            className={styles.settingsSwitch}
            disabled={loading || toggling}
            onClick={toggle}
            aria-label={enabled ? t('settings.pluginAriaDisable') : t('settings.pluginAriaEnable')}
          />
        </div>
      )}
      {error && <p className={styles.settingsFailed}>{error}</p>}
      <RenderConfigSection t={t} />
      <BasemapSchemesSection t={t} catalogVersion={catalogVersion} />
      <OnlineServicesConfigSection t={t} onCatalogChanged={() => setCatalogVersion((v) => v + 1)} />
      <DatabaseSourcesSection t={t} />
      {showVisionSection && <VisionConfigSection t={t} />}
      <TelemetryConfigSection t={t} />
      <div className={styles.settingsTutorCard} data-settings-tutor="">
        <div className={styles.settingsTutorText}>
          <span className={styles.settingsTutorTitle}>{t('settings.tutorTitle')}</span>
          <span className={styles.settingsTutorState}>
            {tutorSummary.allDone
              ? t('settings.tutorDone', { done: tutorSummary.completedCount, total: tutorSummary.totalSteps })
              : tutorSummary.hiddenFromTopbar
                ? t('settings.tutorHidden', { done: tutorSummary.completedCount, total: tutorSummary.totalSteps })
                : t('settings.tutorProgress', { done: tutorSummary.completedCount, total: tutorSummary.totalSteps })}
          </span>
        </div>
        <button
          type="button"
          className={styles.settingsTutorBtn}
          onClick={() => {
            onClose?.()
            window.dispatchEvent(new CustomEvent(TUTOR_OPEN_EVENT))
          }}
        >
          {tutorSummary.allDone ? t('settings.tutorReopenBtn') : t('settings.tutorOpenBtn')}
        </button>
      </div>
      <div className={styles.settingsAbout}>
        <span>{t('settings.author', { name: 'DuckMap' })}</span>
        <a href="https://github.com/duckmap-ai/duckmap/issues" target="_blank" rel="noopener noreferrer">
          {t('settings.feedback', { link: 'GitHub Issues' })}
        </a>
      </div>
    </>
  )

  if (isDrawer) {
    return (
      <div className={styles.settingsDrawer}>
        <div className={styles.settingsDrawerHead}>
          <div className={styles.settingsDrawerTitleWrap}>
            <span className={styles.settingsDrawerTitle}>{t('workbench.settings')}</span>
            <span className={styles.settingsDrawerSub}>{t('settings.cardName')}</span>
          </div>
          {onClose && (
            <button
              type="button"
              className={styles.settingsDrawerClose}
              onClick={onClose}
              aria-label={t('settings.collapse')}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          )}
        </div>
        <div className={styles.settingsDrawerBody}>{content}</div>
      </div>
    )
  }

  return (
    <li className={open ? `${styles.settingsCard} ${styles.settingsCardOpen}` : styles.settingsCard}>
      <button
        type="button"
        className={styles.settingsHeader}
        aria-expanded={open}
        aria-label={`${open ? t('settings.collapse') : t('settings.expand')}: ${t('settings.cardName')}`}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.settingsHeadText}>
          <span className={styles.settingsName}>{t('settings.cardName')}</span>
          <span className={styles.settingsDesc}>{t('settings.cardDesc')}</span>
        </span>
        <IconChevronDownOutlineMedium
          className={open ? `${styles.settingsChevron} ${styles.settingsChevronOpen}` : styles.settingsChevron}
        />
      </button>
      {open && <div className={styles.settingsBody}>{content}</div>}
    </li>
  )
}
