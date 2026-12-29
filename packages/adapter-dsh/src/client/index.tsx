/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 0.3 客户端 Shell 主入口（打包产物：`lib/client.js`，模块 ID：`dsh-duckmap`）：
 * - 零静态引入 MapView / MapLibre / Deck.gl / CodeMirror / DuckMapWorkbench，保持 Shell 轻量；
 * - 依次装配主题同步、8-chunk 双通道懒加载器、草稿预填、唯一双语词典、对话文件入口与 opt-in 遥测观测器；
 * - 注册全部 5 个 DSH 槽位：`settings.section`、`shell.overlay`、`conversation.input.left`、`conversation.hero.options`、`conversation.view`。
 */
import { WEBGIS_NS } from '@duckmap/web-ui/i18n/dictionary'
import { webgisModeStore } from '@duckmap/web-ui/webgisMode'
import { DshConfigCard } from './DshConfigCard.js'
import { DshMessagesTab } from './DshMessagesTab.js'
import { GisSurface } from './GisSurface.js'
import { HeroGisEntry } from './HeroGisEntry.js'
import { ModeToggle } from './ModeToggle.js'
import { registerWebgisLocaleToDsh, type DshLocaleRuntimeLike } from './dsh-client-bridge.js'
import { installDshChunkLoader } from './dsh-chunk-loader.js'
import {
  ensureDshClientTelemetry,
  installDshClientTelemetryObserver,
} from './dsh-client-telemetry.js'
import { bindDshComposerPrefill, type DshComposerContextLike } from './dsh-composer-prefill.js'
import { installDshConversationFileEntry, type DshFileEntryContextLike } from './dsh-file-entry.js'
import { installDshThemeSync, type DshThemeContextLike } from './dsh-theme-sync.js'
import { PLUGIN_ID } from './plugin-id.js'

export interface DshSlotRegistrationSpec {
  name: string
  id: string
  order?: number
  label?: string | (() => string)
  locale?: string
}

export interface DshSlotsServiceLike {
  inject(slotName: string, fn: () => (() => void) | void): (() => void) | void
  register(spec: DshSlotRegistrationSpec, component: unknown): (() => void) | void
}

export interface DshClientContextLike
  extends DshThemeContextLike,
    DshComposerContextLike,
    DshFileEntryContextLike {
  slots?: DshSlotsServiceLike
  locale?: DshLocaleRuntimeLike
  effect?: (fn: () => (() => void) | void, label?: string) => void
}

export const inject = ['slots', 'locale'] as const

function resolveMessagesTabLabel(): string {
  try {
    if (typeof document !== 'undefined' && document.documentElement.lang?.toLowerCase().startsWith('en')) {
      return 'Messages'
    }
  } catch {
    // ignore
  }
  return '消息'
}

function getClientService<T>(ctx: DshClientContextLike, name: string): T | undefined {
  try {
    if (typeof ctx.get === 'function') {
      const hit = ctx.get(name)
      if (hit !== undefined && hit !== null) return hit as T
    }
  } catch {
    // fallback to property
  }
  return (ctx as Record<string, unknown>)[name] as T | undefined
}

/** DSH 0.3 客户端插件入口 `apply(ctx)`。 */
export function apply(ctx: DshClientContextLike): () => void {
  const disposers: Array<() => void> = []

  // 1) 外观主题同步（首帧前写入 html[data-duckmap-theme]）
  const disposeTheme = installDshThemeSync(ctx)
  disposers.push(disposeTheme)
  ctx.effect?.(() => disposeTheme, 'webgis: dsh theme sync')

  // 2) 安装 DSH 8-chunk 双通道懒加载策略到 PR-2 globalThis chunk-loader
  installDshChunkLoader({ pluginId: PLUGIN_ID })

  // 3) 绑定输入框草稿预填到 PR-2 globalThis composer-prefill
  const disposePrefill = bindDshComposerPrefill(ctx)
  disposers.push(disposePrefill)
  ctx.effect?.(() => disposePrefill, 'webgis: composer prefill')

  console.info('[webgis] client apply: begin')

  // 4) 注册唯一双语词典至 DSH ctx.locale（防重复注册抛错带崩后续槽位）
  const localeSvc = getClientService<DshLocaleRuntimeLike>(ctx, 'locale')
  if (localeSvc && typeof localeSvc.register === 'function') {
    try {
      const disposeLocale = registerWebgisLocaleToDsh(localeSvc)
      if (typeof disposeLocale === 'function') {
        disposers.push(disposeLocale)
        ctx.effect?.(() => disposeLocale, 'webgis: locale')
      }
      console.info('[webgis] locale registered')
    } catch (err) {
      console.warn('[webgis] locale registration skipped (possibly already registered):', err)
    }
  }

  // 5) 安装对话区右键菜单与工作区文件树拖拽
  const disposeFileEntry = installDshConversationFileEntry(ctx)
  disposers.push(disposeFileEntry)

  // 6) 安装客户端 opt-in 遥测旁路观测器（默认关闭、零系统探测）
  const telemetryBridge = ensureDshClientTelemetry()
  const disposeTelemetry = installDshClientTelemetryObserver({
    bridge: telemetryBridge,
    modeStore: {
      subscribe: webgisModeStore.subscribe,
      getSnapshot: () => ({ modes: webgisModeStore.getSnapshot().modes }),
    },
  })
  disposers.push(disposeTelemetry)
  ctx.effect?.(() => disposeTelemetry, 'webgis: client telemetry')

  // 7) 注册全部 5 个 DSH 槽位（模式入口接管 DSH 0.3 原生输入栏与首页槽位，不再占用会话标题栏）
  const slots = getClientService<DshSlotsServiceLike>(ctx, 'slots')
  if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
    const offSettings = slots.inject('settings.section', () => {
      console.info('[webgis] settings section registered')
      return slots.register(
        {
          name: 'settings.section',
          id: PLUGIN_ID,
          order: 30,
          label: 'DuckMap',
          locale: WEBGIS_NS,
        },
        DshConfigCard,
      )
    })
    if (typeof offSettings === 'function') disposers.push(offSettings)

    const offOverlay = slots.inject('shell.overlay', () => {
      console.info('[webgis] overlay slot registered (map surface)')
      return slots.register(
        {
          name: 'shell.overlay',
          id: `${PLUGIN_ID}-surface`,
          locale: WEBGIS_NS,
        },
        GisSurface,
      )
    })
    if (typeof offOverlay === 'function') disposers.push(offOverlay)

    const offModeToggle = slots.inject('conversation.input.left', () => {
      console.info('[webgis] input mode toggle registered')
      return slots.register(
        {
          name: 'conversation.input.left',
          id: 'webgis-mode-toggle',
          order: 20,
          locale: WEBGIS_NS,
        },
        ModeToggle,
      )
    })
    if (typeof offModeToggle === 'function') disposers.push(offModeToggle)

    const offHeroEntry = slots.inject('conversation.hero.options', () => {
      console.info('[webgis] hero gis entry registered')
      return slots.register(
        {
          name: 'conversation.hero.options',
          id: 'webgis-hero-entry',
          order: 20,
          locale: WEBGIS_NS,
        },
        HeroGisEntry,
      )
    })
    if (typeof offHeroEntry === 'function') disposers.push(offHeroEntry)

    const offMessagesTab = slots.inject('conversation.view', () => {
      console.info('[webgis] conversation messages tab registered')
      return slots.register(
        {
          name: 'conversation.view',
          id: 'duckmap-messages',
          order: 30,
          label: resolveMessagesTabLabel,
          locale: WEBGIS_NS,
        },
        DshMessagesTab,
      )
    })
    if (typeof offMessagesTab === 'function') disposers.push(offMessagesTab)
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const fn of disposers.splice(0)) {
      try {
        fn()
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export { DshConfigCard } from './DshConfigCard.js'
export { DshMessagesTab } from './DshMessagesTab.js'
export { GisSurface } from './GisSurface.js'
export { HeroGisEntry } from './HeroGisEntry.js'
export { ModeSelector } from './ModeSelector.js'
export { ModeToggle } from './ModeToggle.js'
export { PLUGIN_ID } from './plugin-id.js'
