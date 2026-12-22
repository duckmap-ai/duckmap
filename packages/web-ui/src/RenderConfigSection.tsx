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
import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import {
  DEFAULT_RENDER_CONFIG,
  DECK_THRESHOLD_MAX,
  RENDER_THRESHOLD_MAX,
  RENDER_THRESHOLD_MIN,
  RENDER_THRESHOLD_PRESETS,
  type RenderConfig,
  type SamplingStrategy,
} from '@duckmap/shared/render-policy'
import { ChevronDownIcon as IconChevronDownOutlineMedium } from './icons/ChevronDownIcon.js'
import type { WebgisT } from './i18n/keys.js'
import { sessionUrl } from './sessionUrl.js'
import styles from './webgis.module.css'

/**
 * 设置面板内的「渲染与抽样设置」子区（同时复用于独立工作台设置抽屉与 DSH 插件设置页）：
 * - 可视化配置大图层抽样触发阈值（默认 50,000，支持 2万/5万/10万/20万 快捷预设与自定义输入）；
 * - 可配置 Deck.gl GPU 渲染自动切换阈值（默认 100,000）；
 * - 可切换超阈值抽样策略（2D 空间网格分层轮询 vs 均匀随机）；
 * - 保存后写入 `<dataDir>/webgis-render.json` 并立即生效（无需重启）。
 */
export function RenderConfigSection({ t }: { t: WebgisT }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [saved, setSaved] = useState<RenderConfig>({ ...DEFAULT_RENDER_CONFIG })
  const [sampleInput, setSampleInput] = useState(String(DEFAULT_RENDER_CONFIG.sampleThreshold))
  const [deckInput, setDeckInput] = useState(String(DEFAULT_RENDER_CONFIG.deckThreshold))
  const [strategy, setStrategy] = useState<SamplingStrategy>(DEFAULT_RENDER_CONFIG.samplingStrategy)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const applyView = (cfg: RenderConfig): void => {
    setSaved(cfg)
    setSampleInput(String(cfg.sampleThreshold))
    setDeckInput(String(cfg.deckThreshold))
    setStrategy(cfg.samplingStrategy)
  }

  useEffect(() => {
    let cancelled = false
    apiFetch(sessionUrl(undefined, '/webgis/render-config'), { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((cfg: Partial<RenderConfig>) => {
        if (cancelled) return
        applyView({
          sampleThreshold: typeof cfg.sampleThreshold === 'number' ? cfg.sampleThreshold : DEFAULT_RENDER_CONFIG.sampleThreshold,
          deckThreshold: typeof cfg.deckThreshold === 'number' ? cfg.deckThreshold : DEFAULT_RENDER_CONFIG.deckThreshold,
          samplingStrategy: cfg.samplingStrategy === 'uniform' ? 'uniform' : 'spatial-grid',
        })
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
  }, [])

  const parsedSample = Number(sampleInput)
  const parsedDeck = Number(deckInput)
  const dirty =
    String(saved.sampleThreshold) !== sampleInput.trim() ||
    String(saved.deckThreshold) !== deckInput.trim() ||
    saved.samplingStrategy !== strategy

  const isDefault =
    saved.sampleThreshold === DEFAULT_RENDER_CONFIG.sampleThreshold &&
    saved.deckThreshold === DEFAULT_RENDER_CONFIG.deckThreshold &&
    saved.samplingStrategy === DEFAULT_RENDER_CONFIG.samplingStrategy

  const save = async (reset = false): Promise<void> => {
    setSaving(true)
    setError('')
    setNotice('')
    try {
      if (!reset) {
        if (!Number.isFinite(parsedSample) || parsedSample < RENDER_THRESHOLD_MIN || parsedSample > RENDER_THRESHOLD_MAX) {
          throw new Error(
            t('render.sampleRangeErr', {
              min: RENDER_THRESHOLD_MIN.toLocaleString(),
              max: RENDER_THRESHOLD_MAX.toLocaleString(),
            }),
          )
        }
        if (!Number.isFinite(parsedDeck) || parsedDeck < parsedSample || parsedDeck > DECK_THRESHOLD_MAX) {
          throw new Error(
            t('render.deckRangeErr', {
              min: Math.round(parsedSample).toLocaleString(),
              max: DECK_THRESHOLD_MAX.toLocaleString(),
            }),
          )
        }
      }
      const res = await apiFetch(sessionUrl(undefined, '/webgis/render-config'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          reset
            ? { reset: true }
            : {
                sampleThreshold: Math.round(parsedSample),
                deckThreshold: Math.round(parsedDeck),
                samplingStrategy: strategy,
              },
        ),
      })
      const body = (await res.json().catch(() => ({}))) as Partial<RenderConfig> & { message?: string }
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`)
      applyView({
        sampleThreshold: typeof body.sampleThreshold === 'number' ? body.sampleThreshold : DEFAULT_RENDER_CONFIG.sampleThreshold,
        deckThreshold: typeof body.deckThreshold === 'number' ? body.deckThreshold : DEFAULT_RENDER_CONFIG.deckThreshold,
        samplingStrategy: body.samplingStrategy === 'uniform' ? 'uniform' : 'spatial-grid',
      })
      setNotice(reset ? t('render.resetOk') : t('render.savedOk'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const discard = (): void => {
    applyView(saved)
    setError('')
    setNotice('')
  }

  const blocked = !dirty || saving || loading
  const isZh = t('meta.lang').toLowerCase().startsWith('zh')
  const formatPreset = (v: number): string => (isZh ? `${Math.round(v / 10000)}万` : `${Math.round(v / 1000)}k`)

  return (
    <div className={styles.settingsSubsection}>
      <button
        type="button"
        className={styles.settingsHeader}
        aria-expanded={open}
        aria-label={`${open ? t('settings.collapse') : t('settings.expand')}: ${t('render.cardName')}`}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.settingsHeadText}>
          <span className={styles.settingsName}>{t('render.cardName')}</span>
          <span className={styles.settingsDesc}>
            {t('render.cardDesc', { n: saved.sampleThreshold.toLocaleString() })}
          </span>
        </span>
        {dirty && <span className={styles.settingsPending}>{t('settings.unsaved')}</span>}
        <IconChevronDownOutlineMedium
          className={open ? `${styles.settingsChevron} ${styles.settingsChevronOpen}` : styles.settingsChevron}
        />
      </button>
      {open && (
        <div className={styles.settingsBody}>
          <div className={styles.settingsField}>
            <div className={styles.settingsFieldHead}>
              <label className={styles.settingsFieldLabel} htmlFor="webgis-render-sample-threshold">
                {t('render.sampleThresholdLabel')}
              </label>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
              {RENDER_THRESHOLD_PRESETS.map((preset) => {
                const active = Number(sampleInput) === preset
                return (
                  <button
                    key={preset}
                    type="button"
                    disabled={loading || saving}
                    onClick={() => {
                      setSampleInput(String(preset))
                      if (Number(deckInput) < preset) setDeckInput(String(Math.min(DECK_THRESHOLD_MAX, preset * 2)))
                      setNotice('')
                    }}
                    style={{
                      padding: '3px 8px',
                      borderRadius: 6,
                      border: active
                        ? '1px solid var(--dm-accent-border, rgba(10, 132, 255, 0.45))'
                        : '1px solid var(--dm-border-strong, rgba(148,163,184,0.3))',
                      background: active
                        ? 'var(--dm-accent-soft, rgba(10, 132, 255, 0.22))'
                        : 'var(--dm-btn-bg, transparent)',
                      color: active
                        ? 'var(--dm-accent-text, #60a5fa)'
                        : 'inherit',
                      fontSize: 11,
                      fontWeight: active ? 600 : 400,
                      cursor: 'pointer',
                    }}
                  >
                    {formatPreset(preset)}
                    {preset === DEFAULT_RENDER_CONFIG.sampleThreshold ? ` (${t('render.defaultTag')})` : ''}
                  </button>
                )
              })}
            </div>
            <input
              id="webgis-render-sample-threshold"
              className={styles.settingsFieldInput}
              type="number"
              min={RENDER_THRESHOLD_MIN}
              max={RENDER_THRESHOLD_MAX}
              step={5000}
              value={sampleInput}
              disabled={loading}
              onChange={(e) => {
                setSampleInput(e.target.value)
                setNotice('')
              }}
            />
            <p className={styles.settingsHint}>{t('render.sampleThresholdHint')}</p>
          </div>

          <div className={styles.settingsField}>
            <div className={styles.settingsFieldHead}>
              <label className={styles.settingsFieldLabel} htmlFor="webgis-render-deck-threshold">
                {t('render.deckThresholdLabel')}
              </label>
            </div>
            <input
              id="webgis-render-deck-threshold"
              className={styles.settingsFieldInput}
              type="number"
              min={RENDER_THRESHOLD_MIN}
              max={DECK_THRESHOLD_MAX}
              step={10000}
              value={deckInput}
              disabled={loading}
              onChange={(e) => {
                setDeckInput(e.target.value)
                setNotice('')
              }}
            />
            <p className={styles.settingsHint}>{t('render.deckThresholdHint')}</p>
          </div>

          <div className={styles.settingsField}>
            <div className={styles.settingsFieldHead}>
              <label className={styles.settingsFieldLabel} htmlFor="webgis-render-strategy">
                {t('render.strategyLabel')}
              </label>
            </div>
            <select
              id="webgis-render-strategy"
              className={styles.settingsFieldInput}
              value={strategy}
              disabled={loading}
              onChange={(e) => {
                setStrategy(e.target.value === 'uniform' ? 'uniform' : 'spatial-grid')
                setNotice('')
              }}
            >
              <option value="spatial-grid">{t('render.strategySpatialGrid')}</option>
              <option value="uniform">{t('render.strategyUniform')}</option>
            </select>
            <p className={styles.settingsHint}>{t('render.strategyHint')}</p>
          </div>

          <div className={styles.settingsFooter}>
            {error && <p className={styles.settingsFailed}>{error}</p>}
            {notice && !error && (
              <p className={styles.settingsHint} style={{ color: 'var(--dm-success)', margin: 0 }}>
                {notice}
              </p>
            )}
            {!isDefault && (
              <button
                type="button"
                className={styles.settingsDiscard}
                disabled={saving || loading}
                onClick={() => void save(true)}
              >
                {t('render.resetBtn')}
              </button>
            )}
            <button type="button" className={styles.settingsDiscard} disabled={blocked} onClick={discard}>
              {t('settings.discard')}
            </button>
            <button type="button" className={styles.settingsSave} disabled={blocked} onClick={() => void save(false)}>
              {saving ? t('settings.saving') : t('settings.save')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
