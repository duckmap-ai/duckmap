/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Desktop 首次启动工作目录轻引导弹窗：
 * - 默认推荐 `~/DuckMapWorkspace`，支持一键开始或通过原生目录选择器挑选目录；
 * - 支持「记住此目录」开关，下次启动零弹窗直进工作台；
 * - 展示期间工作台暂不挂载，自然抑制 `QuickStartTutor` 自动展开，避免双弹窗叠加。
 */
import type { JSX } from 'react'

export interface WorkspaceOnboardingModalProps {
  locale: 'zh' | 'en'
  theme: 'dark' | 'light'
  defaultDir: string
  selectedDir: string
  remember: boolean
  missingPreviousDir?: string | null
  busy?: boolean
  error?: string | null
  onSelectedDirChange: (dir: string) => void
  onRememberChange: (remember: boolean) => void
  onPickDir: () => void | Promise<void>
  onConfirm: () => void | Promise<void>
}

export function WorkspaceOnboardingModal({
  locale,
  theme,
  defaultDir,
  selectedDir,
  remember,
  missingPreviousDir,
  busy = false,
  error,
  onSelectedDirChange,
  onRememberChange,
  onPickDir,
  onConfirm,
}: WorkspaceOnboardingModalProps): JSX.Element {
  const isZh = locale === 'zh'
  const isLight = theme === 'light'

  const surfaceBg = isLight ? '#f4f6f9' : '#0b0e13'
  const cardBg = isLight ? '#ffffff' : '#131820'
  const border = isLight ? 'rgba(15, 23, 42, 0.12)' : 'rgba(255, 255, 255, 0.12)'
  const textPrimary = isLight ? '#0f172a' : '#f1f5f9'
  const textSecondary = isLight ? '#475569' : '#94a3b8'
  const inputBg = isLight ? '#f8fafc' : '#0c1016'
  const accent = '#10b981'
  const accentHover = '#059669'

  const showResetDefault = Boolean(defaultDir) && selectedDir.trim() !== defaultDir

  return (
    <div
      data-desktop-workspace-onboarding=""
      role="dialog"
      aria-modal="true"
      aria-labelledby="duckmap-onboarding-title"
      style={{
        position: 'fixed',
        inset: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        background: surfaceBg,
        color: textPrimary,
        zIndex: 100,
      }}
    >
      <div
        style={{
          width: 'min(540px, 100%)',
          borderRadius: 16,
          border: `1px solid ${border}`,
          background: cardBg,
          boxShadow: isLight
            ? '0 20px 50px rgba(15, 23, 42, 0.12)'
            : '0 24px 64px rgba(0, 0, 0, 0.55)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            padding: '22px 24px 18px',
            borderBottom: `1px solid ${border}`,
            display: 'flex',
            alignItems: 'flex-start',
            gap: 14,
          }}
        >
          <div
            aria-hidden="true"
            style={{
              width: 38,
              height: 38,
              borderRadius: 10,
              flexShrink: 0,
              background: 'linear-gradient(135deg, #10b981 0%, #0ea5e9 100%)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#04120c',
              fontWeight: 700,
              fontSize: 17,
            }}
          >
            D
          </div>
          <div style={{ minWidth: 0 }}>
            <h1
              id="duckmap-onboarding-title"
              style={{
                margin: 0,
                fontSize: 18,
                fontWeight: 600,
                lineHeight: 1.35,
                color: textPrimary,
              }}
            >
              {isZh ? '欢迎使用 DuckMap Desktop' : 'Welcome to DuckMap Desktop'}
            </h1>
            <p
              style={{
                margin: '6px 0 0',
                fontSize: 13,
                lineHeight: 1.55,
                color: textSecondary,
              }}
            >
              {isZh
                ? '选择一个工作目录，用于保存地图工程、导出数据并与本机 AI Agent 共享。'
                : 'Choose a workspace directory to store map projects, export data, and share with your local AI Agents.'}
            </p>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!busy) void onConfirm()
          }}
          style={{ padding: '20px 24px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          {missingPreviousDir && (
            <div
              role="status"
              style={{
                padding: '10px 12px',
                borderRadius: 10,
                border: '1px solid rgba(245, 158, 11, 0.35)',
                background: 'rgba(245, 158, 11, 0.1)',
                color: isLight ? '#92400e' : '#fcd34d',
                fontSize: 12.5,
                lineHeight: 1.5,
              }}
            >
              {isZh
                ? `上次记住的工作目录已不存在（${missingPreviousDir}），请重新选择目录或使用默认目录。`
                : `Your previous workspace directory no longer exists (${missingPreviousDir}). Choose another folder or use the default.`}
            </div>
          )}

          <div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: 8,
              }}
            >
              <label
                htmlFor="duckmap-workspace-dir-input"
                style={{ fontSize: 13, fontWeight: 500, color: textPrimary }}
              >
                {isZh ? '工作目录' : 'Workspace Directory'}
              </label>
              {showResetDefault && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onSelectedDirChange(defaultDir)}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: accent,
                    fontSize: 12,
                    cursor: busy ? 'not-allowed' : 'pointer',
                    padding: 0,
                  }}
                >
                  {isZh ? '恢复默认目录' : 'Use default folder'}
                </button>
              )}
            </div>

            <div style={{ display: 'flex', gap: 8 }}>
              <input
                id="duckmap-workspace-dir-input"
                type="text"
                value={selectedDir}
                disabled={busy}
                onChange={(e) => onSelectedDirChange(e.target.value)}
                spellCheck={false}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 38,
                  padding: '0 12px',
                  borderRadius: 9,
                  border: `1px solid ${border}`,
                  background: inputBg,
                  color: textPrimary,
                  fontSize: 13,
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                  outline: 'none',
                }}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => { void onPickDir() }}
                data-desktop-pick-dir=""
                style={{
                  height: 38,
                  padding: '0 14px',
                  borderRadius: 9,
                  border: `1px solid ${border}`,
                  background: isLight ? '#f1f5f9' : '#1c2430',
                  color: textPrimary,
                  fontSize: 13,
                  fontWeight: 500,
                  cursor: busy ? 'not-allowed' : 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                {isZh ? '选择目录...' : 'Browse...'}
              </button>
            </div>

            <p style={{ margin: '8px 0 0', fontSize: 12, lineHeight: 1.5, color: textSecondary }}>
              {isZh
                ? '✓ 如目录不存在将自动创建；不会修改你的原始数据文件。'
                : '✓ Created automatically if missing; your original data files are never modified.'}
            </p>
          </div>

          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 13,
              color: textPrimary,
              cursor: busy ? 'not-allowed' : 'pointer',
              userSelect: 'none',
            }}
          >
            <input
              type="checkbox"
              checked={remember}
              disabled={busy}
              onChange={(e) => onRememberChange(e.target.checked)}
              style={{ width: 15, height: 15, accentColor: accent }}
            />
            <span>
              {isZh
                ? '记住此目录，下次启动自动打开（随时可切换）'
                : 'Remember this folder and open automatically next time'}
            </span>
          </label>

          {error && (
            <div
              role="alert"
              style={{
                padding: '10px 12px',
                borderRadius: 9,
                border: '1px solid rgba(239, 68, 68, 0.35)',
                background: 'rgba(239, 68, 68, 0.1)',
                color: isLight ? '#b91c1c' : '#fca5a5',
                fontSize: 12.5,
                lineHeight: 1.45,
              }}
            >
              {error}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 6 }}>
            <button
              type="submit"
              disabled={busy || !selectedDir.trim()}
              data-desktop-onboarding-confirm=""
              style={{
                height: 40,
                padding: '0 20px',
                borderRadius: 10,
                border: 'none',
                background: busy ? accentHover : accent,
                color: '#04120c',
                fontSize: 13.5,
                fontWeight: 600,
                cursor: busy || !selectedDir.trim() ? 'not-allowed' : 'pointer',
                opacity: busy || !selectedDir.trim() ? 0.65 : 1,
              }}
            >
              {busy
                ? (isZh ? '正在准备工作区...' : 'Preparing workspace...')
                : (isZh ? '开始使用 DuckMap →' : 'Start Using DuckMap →')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
