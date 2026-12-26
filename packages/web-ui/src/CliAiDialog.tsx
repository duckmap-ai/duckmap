/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { useEffect, useState } from 'react'
import {
  buildCliQuickCommand,
  DUCKMAP_CLI_INSTALL_CMD,
  DUCKMAP_CLI_SKILL_SNIPPET,
  DUCKMAP_MCP_LITE_CMD,
} from './cli-ai-content.js'
import type { WebgisT } from './i18n/keys.js'
import styles from './CliAiDialog.module.css'

export interface CliAiDialogProps {
  t: WebgisT
  sessionId?: string
  onClose: () => void
}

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

export function CliAiDialog({ t, sessionId, onClose }: CliAiDialogProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const quickCmd = buildCliQuickCommand(sessionId)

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

  const handleCopy = async (key: string, value: string): Promise<void> => {
    const ok = await copyText(value)
    if (ok) setCopiedKey(key)
  }

  const copyLabel = (key: string, fallback: string) =>
    copiedKey === key ? t('cliAi.copied') : fallback

  const copyClass = (key: string) =>
    copiedKey === key ? `${styles.copyBtn} ${styles.copyBtnDone}` : styles.copyBtn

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
        aria-labelledby="duckmap-cli-ai-title"
      >
        <div className={styles.header}>
          <h2 id="duckmap-cli-ai-title" className={styles.title}>
            {t('cliAi.title')}
          </h2>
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

        <div className={styles.body}>
          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>{t('cliAi.terminalTitle')}</h3>
            <p className={styles.sectionDesc}>{t('cliAi.terminalDesc')}</p>
            <div className={styles.cmdRow}>
              <code className={styles.cmdCode}>{DUCKMAP_CLI_INSTALL_CMD}</code>
              <button
                type="button"
                className={copyClass('install')}
                onClick={() => void handleCopy('install', DUCKMAP_CLI_INSTALL_CMD)}
              >
                {copyLabel('install', t('cliAi.copy'))}
              </button>
            </div>
            <div className={styles.cmdRow}>
              <code className={styles.cmdCode}>{quickCmd}</code>
              <button
                type="button"
                className={copyClass('quick')}
                onClick={() => void handleCopy('quick', quickCmd)}
              >
                {copyLabel('quick', t('cliAi.copy'))}
              </button>
            </div>
          </section>

          <div className={styles.divider} />

          <section className={styles.section}>
            <div className={styles.skillHeader}>
              <div className={styles.skillText}>
                <h3 className={styles.sectionTitle}>{t('cliAi.skillTitle')}</h3>
                <p className={styles.sectionDesc}>{t('cliAi.skillDesc')}</p>
              </div>
              <button
                type="button"
                className={copyClass('skill')}
                onClick={() => void handleCopy('skill', DUCKMAP_CLI_SKILL_SNIPPET)}
              >
                {copyLabel('skill', t('cliAi.copySkill'))}
              </button>
            </div>
            <pre className={styles.skillPre}>{DUCKMAP_CLI_SKILL_SNIPPET}</pre>
          </section>

          <div className={styles.divider} />

          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>{t('cliAi.mcpTitle')}</h3>
            <p className={styles.sectionDesc}>{t('cliAi.mcpDesc')}</p>
            <div className={styles.cmdRow}>
              <code className={styles.cmdCode}>{DUCKMAP_MCP_LITE_CMD}</code>
              <button
                type="button"
                className={copyClass('mcp')}
                onClick={() => void handleCopy('mcp', DUCKMAP_MCP_LITE_CMD)}
              >
                {copyLabel('mcp', t('cliAi.copy'))}
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
