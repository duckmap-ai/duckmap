/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 中性本地「插件中心」弹窗（PluginCenterModal）：
 * - 支持拖入或选择本地 `.tgz` 插件包安装（遵守 Air-Gapped 离线可用）；
 * - 展示每个插件的免费/授权徽标、运行状态机与插件透传消息；
 * - 需激活时承载插件自备激活面板组件（由插件自行闭环激活，激活后回调刷新即刻热生效）。
 */
import { useRef, useState } from 'react'
import type { ClientUiExtension } from '../bridge/types.js'
import type { WebgisT } from '../i18n/keys.js'
import type { DuckmapTheme } from '../theme.js'
import { showFileEntryToast } from '../file-entry.js'
import { PluginErrorBoundary } from './host-sdk.js'
import {
  resolvePluginText,
  type RuntimePluginMenuEntry,
  type RuntimePluginSummary,
} from './runtime-loader.js'

export interface PluginCenterModalProps {
  open: boolean
  sessionId: string
  apiBaseUrl: string
  theme: DuckmapTheme
  t: WebgisT
  plugins: RuntimePluginSummary[]
  uiExtensions: readonly ClientUiExtension[]
  airGapped: boolean
  /** DSH 宿主 CSP/CJS 降级态：禁止浏览器运行时动态挂载 `.tgz` UI 扩展并提示用户。 */
  uiRuntimeDegraded?: boolean
  initialActivatePluginId?: string | null
  onClose: () => void
  onRefreshPlugins: () => Promise<void>
  onOpenPluginPanel: (plugin: RuntimePluginSummary, entry: RuntimePluginMenuEntry) => void
}

export function PluginCenterModal({
  open,
  sessionId,
  apiBaseUrl,
  theme,
  t,
  plugins,
  uiExtensions,
  airGapped,
  uiRuntimeDegraded = false,
  initialActivatePluginId,
  onClose,
  onRefreshPlugins,
  onOpenPluginPanel,
}: PluginCenterModalProps) {
  const isLight = theme === 'light'
  const isZh = t('meta.lang') !== 'en'
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [installing, setInstalling] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [activatingId, setActivatingId] = useState<string | null>(initialActivatePluginId ?? null)
  const [prevInitialId, setPrevInitialId] = useState<string | null>(initialActivatePluginId ?? null)

  if ((initialActivatePluginId ?? null) !== prevInitialId) {
    setPrevInitialId(initialActivatePluginId ?? null)
    setActivatingId(initialActivatePluginId ?? null)
  }

  if (!open) return null

  const base = apiBaseUrl.replace(/\/$/, '')
  const activatingPlugin = activatingId ? plugins.find((p) => p.id === activatingId) ?? null : null
  const activationExt = activatingPlugin?.activationSlotId
    ? uiExtensions.find((e) => e.id === activatingPlugin.activationSlotId && e.slot === 'plugin-activation') ?? null
    : null
  const ActivationComponent = activationExt?.component ?? null

  const palette = isLight
    ? {
        bg: '#ffffff',
        subtle: '#f8f9fa',
        border: '#dadce0',
        text: '#202124',
        text2: '#5f6368',
        cyan: '#0e9e96',
        cyanBg: 'rgba(14, 158, 150, 0.12)',
        cyanBorder: 'rgba(14, 158, 150, 0.36)',
        gold: '#9e6b00',
        goldBg: 'rgba(231, 162, 26, 0.14)',
        goldBorder: 'rgba(201, 143, 0, 0.36)',
        err: '#c5221f',
        errBg: '#fce8e6',
        errBorder: '#fad2cf',
      }
    : {
        bg: '#15171c',
        subtle: '#1b1e25',
        border: '#2c313d',
        text: '#e8eaed',
        text2: '#9aa0a6',
        cyan: '#2ed3c6',
        cyanBg: 'rgba(46, 211, 198, 0.15)',
        cyanBorder: 'rgba(46, 211, 198, 0.42)',
        gold: '#ffc83d',
        goldBg: 'rgba(255, 200, 61, 0.14)',
        goldBorder: 'rgba(255, 200, 61, 0.38)',
        err: '#f28b82',
        errBg: 'rgba(242, 139, 130, 0.12)',
        errBorder: 'rgba(242, 139, 130, 0.32)',
      }

  const installFile = async (file: File) => {
    setInstalling(true)
    try {
      const buf = await file.arrayBuffer()
      const res = await fetch(`${base}/webgis/plugins/install`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Filename': encodeURIComponent(file.name),
        },
        body: buf,
      })
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        error?: string
        plugin?: RuntimePluginSummary
      }
      if (!res.ok || !data.ok || !data.plugin) {
        showFileEntryToast('fail', t('plugins.installFailed', { reason: data.error || `HTTP ${res.status}` }), 5500)
        return
      }
      const pName = resolvePluginText(data.plugin.name, isZh, data.plugin.id)
      showFileEntryToast('ok', t('plugins.installSuccess', { name: pName }), 3500)
      await onRefreshPlugins()
      if (data.plugin.status === 'activation_required') {
        setActivatingId(data.plugin.id)
      }
    } catch (err) {
      showFileEntryToast(
        'fail',
        t('plugins.installFailed', { reason: err instanceof Error ? err.message : String(err) }),
        5500,
      )
    } finally {
      setInstalling(false)
    }
  }

  const runPluginAction = async (id: string, action: 'enable' | 'disable' | 'refresh' | 'uninstall') => {
    setBusyId(id)
    try {
      const res = await fetch(`${base}/webgis/plugins/${encodeURIComponent(id)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }
      if (!res.ok || !data.ok) {
        showFileEntryToast('fail', data.error || `HTTP ${res.status}`, 4500)
      } else if (action === 'uninstall' && activatingId === id) {
        setActivatingId(null)
      }
      await onRefreshPlugins()
    } catch (err) {
      showFileEntryToast('fail', err instanceof Error ? err.message : String(err), 4500)
    } finally {
      setBusyId(null)
    }
  }

  const statusMeta = (status: RuntimePluginSummary['status']) => {
    switch (status) {
      case 'ready':
        return { label: t('plugins.statusReady'), color: palette.cyan, bg: palette.cyanBg, border: palette.cyanBorder }
      case 'activation_required':
        return { label: t('plugins.statusActivationRequired'), color: palette.gold, bg: palette.goldBg, border: palette.goldBorder }
      case 'degraded':
        return { label: t('plugins.statusDegraded'), color: palette.gold, bg: palette.goldBg, border: palette.goldBorder }
      case 'disabled':
        return { label: t('plugins.statusDisabled'), color: palette.text2, bg: palette.subtle, border: palette.border }
      default:
        return { label: t('plugins.statusError'), color: palette.err, bg: palette.errBg, border: palette.errBorder }
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('plugins.centerTitle')}
      onPointerDown={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 70,
        background: 'rgba(5, 8, 15, 0.56)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
    >
      <div
        onPointerDown={(e) => e.stopPropagation()}
        style={{
          width: 'min(680px, 100%)',
          maxHeight: 'min(82vh, 720px)',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 10,
          border: `1px solid ${palette.border}`,
          background: palette.bg,
          color: palette.text,
          boxShadow: '0 16px 48px rgba(0, 0, 0, 0.45)',
          overflow: 'hidden',
          fontSize: 12.5,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '12px 16px',
            borderBottom: `1px solid ${palette.border}`,
          }}
        >
          <div>
            <div style={{ fontSize: 14, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
              <span>{activatingPlugin ? t('plugins.activationTitle', { name: resolvePluginText(activatingPlugin.name, isZh, activatingPlugin.id) }) : t('plugins.centerTitle')}</span>
              {!activatingPlugin && (
                <span
                  style={{
                    padding: '1px 7px',
                    borderRadius: 999,
                    background: palette.cyan,
                    color: '#0b1220',
                    fontSize: 11,
                    fontWeight: 700,
                  }}
                >
                  {plugins.length}
                </span>
              )}
            </div>
            <div style={{ fontSize: 11.5, color: palette.text2, marginTop: 2 }}>{t('plugins.centerSubtitle')}</div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {activatingPlugin && (
              <button
                type="button"
                onClick={() => setActivatingId(null)}
                style={{
                  padding: '4px 10px',
                  borderRadius: 5,
                  border: `1px solid ${palette.border}`,
                  background: 'transparent',
                  color: palette.text,
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                ← {t('plugins.backToList')}
              </button>
            )}
            <button
              type="button"
              onClick={() => void onRefreshPlugins()}
              style={{
                padding: '4px 10px',
                borderRadius: 5,
                border: `1px solid ${palette.border}`,
                background: 'transparent',
                color: palette.text,
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              {t('plugins.refreshBtn')}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              style={{
                width: 28,
                height: 28,
                borderRadius: 5,
                border: `1px solid ${palette.border}`,
                background: 'transparent',
                color: palette.text2,
                fontSize: 16,
                cursor: 'pointer',
              }}
            >
              ×
            </button>
          </div>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {airGapped && (
            <div
              style={{
                padding: '8px 12px',
                borderRadius: 6,
                border: `1px solid ${palette.goldBorder}`,
                background: palette.goldBg,
                color: palette.gold,
                fontSize: 12,
              }}
            >
              {t('plugins.airGappedNotice')}
            </div>
          )}

          {uiRuntimeDegraded && (
            <div
              data-plugins-dsh-degraded-notice=""
              style={{
                padding: '8px 12px',
                borderRadius: 6,
                border: `1px solid ${palette.cyanBorder}`,
                background: palette.cyanBg,
                color: palette.text,
                fontSize: 12,
                lineHeight: 1.5,
              }}
            >
              {t('plugins.dshUiDegradedNotice')}
            </div>
          )}

          {activatingPlugin ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {activatingPlugin.message && (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 6,
                    border: `1px solid ${activatingPlugin.message.level === 'error' ? palette.errBorder : palette.goldBorder}`,
                    background: activatingPlugin.message.level === 'error' ? palette.errBg : palette.goldBg,
                    color: activatingPlugin.message.level === 'error' ? palette.err : palette.gold,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>{activatingPlugin.message.title}</div>
                  {activatingPlugin.message.detail && (
                    <div style={{ marginTop: 4, fontSize: 12, opacity: 0.92 }}>{activatingPlugin.message.detail}</div>
                  )}
                </div>
              )}
              {ActivationComponent ? (
                <PluginErrorBoundary
                  pluginId={activatingPlugin.id}
                  fallbackText={(reason) => t('plugins.renderError', { reason })}
                >
                  <ActivationComponent
                    sessionId={sessionId}
                    t={t}
                    theme={theme}
                    pluginId={activatingPlugin.id}
                    onRefreshPlugins={async () => {
                      await onRefreshPlugins()
                    }}
                    onClose={() => setActivatingId(null)}
                  />
                </PluginErrorBoundary>
              ) : (
                <div
                  style={{
                    padding: 14,
                    borderRadius: 8,
                    border: `1px solid ${palette.border}`,
                    background: palette.subtle,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div style={{ color: palette.text2 }}>{t('plugins.activationFallback')}</div>
                  <div>
                    <button
                      type="button"
                      disabled={busyId === activatingPlugin.id}
                      onClick={() => void runPluginAction(activatingPlugin.id, 'refresh')}
                      style={{
                        padding: '6px 12px',
                        borderRadius: 5,
                        border: 'none',
                        background: palette.cyan,
                        color: '#0b1220',
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      {t('plugins.actionRetry')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept=".tgz,.tar.gz,application/gzip"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  e.target.value = ''
                  if (f) void installFile(f)
                }}
              />
              <div
                onDragOver={(e) => {
                  e.preventDefault()
                  setDragOver(true)
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setDragOver(false)
                  const f = e.dataTransfer.files?.[0]
                  if (f) void installFile(f)
                }}
                onClick={() => !installing && fileInputRef.current?.click()}
                style={{
                  padding: '14px 16px',
                  borderRadius: 8,
                  border: `1.5px dashed ${dragOver ? palette.cyan : palette.border}`,
                  background: dragOver ? palette.cyanBg : palette.subtle,
                  cursor: installing ? 'wait' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap',
                }}
              >
                <div>
                  <div style={{ fontWeight: 600 }}>{t('plugins.installDropHint')}</div>
                  <div style={{ fontSize: 11.5, color: palette.text2, marginTop: 3 }}>{t('plugins.installTrustWarn')}</div>
                </div>
                <button
                  type="button"
                  disabled={installing}
                  style={{
                    padding: '6px 12px',
                    borderRadius: 5,
                    border: 'none',
                    background: palette.cyan,
                    color: '#0b1220',
                    fontWeight: 600,
                    fontSize: 12,
                    cursor: installing ? 'wait' : 'pointer',
                  }}
                >
                  {installing ? '…' : t('plugins.installBtn')}
                </button>
              </div>

              {plugins.length === 0 ? (
                <div
                  style={{
                    padding: '28px 16px',
                    textAlign: 'center',
                    borderRadius: 8,
                    border: `1px solid ${palette.border}`,
                    background: palette.subtle,
                    color: palette.text2,
                  }}
                >
                  <div style={{ fontWeight: 600, color: palette.text }}>{t('plugins.noInstalled')}</div>
                  <div style={{ marginTop: 4, fontSize: 12 }}>{t('plugins.noInstalledHint')}</div>
                </div>
              ) : (
                plugins.map((p) => {
                  const st = statusMeta(p.status)
                  const title = resolvePluginText(p.name, isZh, p.id)
                  const desc = resolvePluginText(p.description, isZh, '')
                  const isBusy = busyId === p.id
                  const firstEntry = p.menuEntries[0]
                  return (
                    <div
                      key={p.id}
                      style={{
                        padding: '12px 14px',
                        borderRadius: 8,
                        border: `1px solid ${palette.border}`,
                        background: palette.subtle,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 600, fontSize: 13 }}>{title}</span>
                          <span style={{ fontSize: 11, color: palette.text2 }}>v{p.version}</span>
                          <span
                            style={{
                              padding: '1px 6px',
                              borderRadius: 4,
                              fontSize: 10.5,
                              fontWeight: 600,
                              border: `1px solid ${p.accessMode === 'licensed' ? palette.goldBorder : palette.cyanBorder}`,
                              background: p.accessMode === 'licensed' ? palette.goldBg : palette.cyanBg,
                              color: p.accessMode === 'licensed' ? palette.gold : palette.cyan,
                            }}
                          >
                            {t(p.accessMode === 'licensed' ? 'plugins.accessLicensed' : 'plugins.accessFree')}
                          </span>
                          <span
                            style={{
                              padding: '1px 6px',
                              borderRadius: 4,
                              fontSize: 10.5,
                              fontWeight: 600,
                              border: `1px solid ${st.border}`,
                              background: st.bg,
                              color: st.color,
                            }}
                          >
                            {st.label}
                          </span>
                          {p.badgeText && (
                            <span style={{ fontSize: 11, color: palette.text2 }}>· {p.badgeText}</span>
                          )}
                          {p.source === 'env-override' && (
                            <span style={{ fontSize: 10.5, color: palette.text2, border: `1px solid ${palette.border}`, borderRadius: 4, padding: '1px 5px' }}>
                              {t('plugins.sourceDev')}
                            </span>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {(p.status === 'ready' || p.status === 'degraded') && firstEntry && (
                            <button
                              type="button"
                              onClick={() => {
                                onClose()
                                onOpenPluginPanel(p, firstEntry)
                              }}
                              style={{
                                padding: '4px 10px',
                                borderRadius: 5,
                                border: 'none',
                                background: palette.cyan,
                                color: '#0b1220',
                                fontWeight: 600,
                                fontSize: 11.5,
                                cursor: 'pointer',
                              }}
                            >
                              {t('plugins.actionOpen')}
                            </button>
                          )}
                          {(p.status === 'activation_required' || p.activationSlotId) && p.enabled && (
                            <button
                              type="button"
                              onClick={() => setActivatingId(p.id)}
                              style={{
                                padding: '4px 10px',
                                borderRadius: 5,
                                border: `1px solid ${palette.goldBorder}`,
                                background: palette.goldBg,
                                color: palette.gold,
                                fontWeight: 600,
                                fontSize: 11.5,
                                cursor: 'pointer',
                              }}
                            >
                              {t('plugins.actionActivate')}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void runPluginAction(p.id, p.enabled ? 'disable' : 'enable')}
                            style={{
                              padding: '4px 9px',
                              borderRadius: 5,
                              border: `1px solid ${palette.border}`,
                              background: 'transparent',
                              color: palette.text,
                              fontSize: 11.5,
                              cursor: isBusy ? 'wait' : 'pointer',
                            }}
                          >
                            {t(p.enabled ? 'plugins.actionDisable' : 'plugins.actionEnable')}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void runPluginAction(p.id, 'refresh')}
                            style={{
                              padding: '4px 9px',
                              borderRadius: 5,
                              border: `1px solid ${palette.border}`,
                              background: 'transparent',
                              color: palette.text2,
                              fontSize: 11.5,
                              cursor: isBusy ? 'wait' : 'pointer',
                            }}
                          >
                            {t('plugins.actionRetry')}
                          </button>
                          {p.source === 'installed' && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void runPluginAction(p.id, 'uninstall')}
                              style={{
                                padding: '4px 9px',
                                borderRadius: 5,
                                border: `1px solid ${palette.errBorder}`,
                                background: 'transparent',
                                color: palette.err,
                                fontSize: 11.5,
                                cursor: isBusy ? 'wait' : 'pointer',
                              }}
                            >
                              {t('plugins.actionUninstall')}
                            </button>
                          )}
                        </div>
                      </div>

                      {desc && <div style={{ fontSize: 12, color: palette.text2 }}>{desc}</div>}

                      {p.message && (
                        <div
                          style={{
                            padding: '7px 10px',
                            borderRadius: 6,
                            border: `1px solid ${
                              p.message.level === 'error'
                                ? palette.errBorder
                                : p.message.level === 'warning'
                                  ? palette.goldBorder
                                  : palette.border
                            }`,
                            background:
                              p.message.level === 'error'
                                ? palette.errBg
                                : p.message.level === 'warning'
                                  ? palette.goldBg
                                  : palette.bg,
                            color:
                              p.message.level === 'error'
                                ? palette.err
                                : p.message.level === 'warning'
                                  ? palette.gold
                                  : palette.text,
                            fontSize: 11.5,
                          }}
                        >
                          <div style={{ fontWeight: 600 }}>{p.message.title}</div>
                          {p.message.detail && <div style={{ marginTop: 2, opacity: 0.9 }}>{p.message.detail}</div>}
                        </div>
                      )}

                      {p.needsRestart && (
                        <div style={{ fontSize: 11.5, color: palette.gold }}>{t('plugins.needsRestartHint')}</div>
                      )}
                    </div>
                  )
                })
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
