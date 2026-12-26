/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 宿主专用 GIS 工作台入口（DshGisWorkbench）：
 * - 封装 `HostBridgeProvider` + `WorkbenchTopbarSlotProvider` + 紧凑顶栏 + `MapView`；
 * - **严禁引用 `DuckMapWorkbench` 或 `registerStandaloneChunkImporters`**，
 *   确保 DSH 8-chunk 构建（`codeSplitting: false`）下不会把 7 个懒 chunk 反向吸入入口包；
 * - 独立浏览器 / MCP / Studio 构建继续使用 `DuckMapWorkbench`，行为 100% 兼容。
 */
import { useEffect, useMemo, type ReactNode } from 'react'
import { setApiSessionCwd } from '../api-client.js'
import { HostBridgeProvider } from '../bridge/context.js'
import { useSurfaceProfile, type ConnectionState } from '../bridge/surface-profile.js'
import type { ClientHostBridge } from '../bridge/types.js'
import { syncActiveSessionForFileEntry } from '../file-entry.js'
import type { WebgisLocale, WebgisT } from '../i18n/keys.js'
import { MapView } from '../MapView.js'
import { getDuckmapTheme, type DuckmapTheme } from '../theme.js'
import styles from '../webgis.module.css'
import {
  WorkbenchTopbarSlotProvider,
  WorkbenchTopbarSlotTarget,
  WorkbenchTutorSlotTarget,
} from './topbar-slot.js'

const fallbackTranslate: WebgisT = (key) => String(key)

export interface DshGisWorkbenchProps {
  /** 可选外部桥接覆盖（未传字段由下方 props 与 DSH 默认值补齐）。 */
  bridge?: Partial<ClientHostBridge>
  sessionId: string
  sessionCwd?: string
  apiBaseUrl?: string
  locale?: WebgisLocale
  theme?: DuckmapTheme
  /** 宿主传入的翻译函数（避免懒 chunk 重复内联大词典）。 */
  t?: WebgisT
  /** 是否显示紧凑型 DSH 地图顶栏（默认 true）。 */
  showTopBar?: boolean
  /** 顶栏左侧宿主扩展槽（如左侧栏重开按钮）。 */
  topBarLeft?: ReactNode
  /** 顶栏右侧宿主扩展槽（如全屏切换按钮）。 */
  topBarRight?: ReactNode
  onPrefillPrompt?: (text: string) => boolean
  onConnectionStateChange?: (state: ConnectionState) => void
}

export function DshGisWorkbench({
  bridge: bridgeOverride,
  sessionId,
  sessionCwd,
  apiBaseUrl = '',
  locale: localeProp,
  theme: themeProp,
  t: tProp,
  showTopBar = true,
  topBarLeft,
  topBarRight,
  onPrefillPrompt,
  onConnectionStateChange,
}: DshGisWorkbenchProps): ReactNode {
  setApiSessionCwd(sessionCwd)

  const effectiveSessionId = bridgeOverride?.sessionId ?? sessionId
  const effectiveHostKind = bridgeOverride?.hostKind ?? 'dsh'
  const effectiveLocale: WebgisLocale = bridgeOverride?.locale ?? localeProp ?? 'zh'
  const effectiveTheme: DuckmapTheme = bridgeOverride?.theme ?? themeProp ?? getDuckmapTheme()
  const effectiveT: WebgisT = bridgeOverride?.t ?? tProp ?? fallbackTranslate
  const detectedSurface = useSurfaceProfile(effectiveHostKind, showTopBar)
  const surface = bridgeOverride?.surface ?? detectedSurface

  useEffect(() => {
    syncActiveSessionForFileEntry(effectiveSessionId, sessionCwd)
  }, [effectiveSessionId, sessionCwd])

  const effectiveBridge = useMemo<ClientHostBridge>(() => ({
    hostKind: effectiveHostKind,
    apiBaseUrl: bridgeOverride?.apiBaseUrl ?? apiBaseUrl,
    sessionId: effectiveSessionId,
    theme: effectiveTheme,
    locale: effectiveLocale,
    t: effectiveT,
    uiExtensions: bridgeOverride?.uiExtensions ?? [],
    surface,
    connectionState: bridgeOverride?.connectionState,
    onConnectionStateChange: bridgeOverride?.onConnectionStateChange ?? onConnectionStateChange,
    onPrefillPrompt: bridgeOverride?.onPrefillPrompt ?? onPrefillPrompt,
    onThemeChange: bridgeOverride?.onThemeChange,
    onLocaleChange: bridgeOverride?.onLocaleChange,
  }), [
    apiBaseUrl,
    bridgeOverride,
    effectiveHostKind,
    effectiveLocale,
    effectiveSessionId,
    effectiveT,
    effectiveTheme,
    onConnectionStateChange,
    onPrefillPrompt,
    surface,
  ])

  const renderTopBar = showTopBar && surface.showTopBar

  return (
    <HostBridgeProvider bridge={effectiveBridge}>
      <WorkbenchTopbarSlotProvider>
        <div
          className={styles.workbenchRoot}
          data-theme={effectiveBridge.theme}
          data-surface-mode={surface.mode}
          data-dsh-gis-workbench=""
          style={{
            position: 'relative',
            width: '100%',
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            background: 'var(--dm-app-bg)',
            color: 'var(--dm-app-text)',
            overflow: 'hidden',
          }}
        >
          {renderTopBar && (
            <header
              data-surface-mode={surface.mode}
              data-dsh-gis-topbar=""
              className={`${styles.workbenchHeader} ${styles.workbenchHeaderCompact}`}
            >
              {topBarLeft}
              <WorkbenchTopbarSlotTarget
                className={styles.workbenchMapMenuSlot}
                data-workbench-map-menu-slot=""
              />
              <div className={styles.workbenchSpacer} />
              <div className={styles.workbenchActions}>
                {topBarRight}
                <WorkbenchTutorSlotTarget
                  className={styles.workbenchTutorSlot}
                  data-workbench-tutor-slot=""
                />
              </div>
            </header>
          )}
          <main style={{ position: 'relative', flex: 1, minHeight: 0 }}>
            <MapView
              sessionId={effectiveBridge.sessionId}
              sessionCwd={sessionCwd}
              t={effectiveBridge.t}
            />
          </main>
        </div>
      </WorkbenchTopbarSlotProvider>
    </HostBridgeProvider>
  )
}
