/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 客户端外观主题同步（浅色 / 深色 / 跟随系统）：
 * - 优先读取 DSH Cordis `ctx.theme`（`ctx.get('theme')?.getTheme()?.active?.colorScheme`）并订阅 `theme/change`；
 * - 同步监听 `body[data-ds-dark-theme]`、`html[data-ds-theme-source]`、`html/body` 主题属性（MutationObserver）
 *   与 `window.matchMedia('(prefers-color-scheme: dark)')`；
 * - 统一写入 `html[data-duckmap-theme="light" | "dark"]`，并提供完整、幂等的 `dispose()` 清理所有监听。
 */
import {
  applyDuckmapTheme,
  DUCKMAP_THEME_ATTR,
  type DuckmapTheme,
} from '@duckmap/web-ui/theme'

export interface DshThemeSnapshotLike {
  active?: { colorScheme?: unknown }
  preference?: unknown
}

export interface DshThemeServiceLike {
  getTheme?: () => DshThemeSnapshotLike | undefined
}

export interface DshThemeContextLike {
  get?: (name: string) => unknown
  theme?: DshThemeServiceLike
  on?: (event: string, listener: (snapshot: DshThemeSnapshotLike) => void) => (() => void) | void
}

export interface InstallDshThemeSyncOptions {
  /** 主题发生变更时的可选回调（首次同步与后续变更均按变化触发）。 */
  onChange?: (theme: DuckmapTheme) => void
}

function parseColorScheme(raw: unknown): DuckmapTheme | null {
  if (raw === 'light' || raw === 'dark') return raw
  if (typeof raw === 'string') {
    const low = raw.trim().toLowerCase()
    if (low === 'light' || low === 'dark') return low
  }
  return null
}

/** 根据 CSS rgb()/rgba() 背景色亮度推断浅色或深色；透明或无法解析时返回 null。 */
function themeFromBgColor(bg: string): DuckmapTheme | null {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(bg)
  if (!m) return null
  const r = Number(m[1])
  const g = Number(m[2])
  const b = Number(m[3])
  const a = m[4] === undefined ? 1 : Number(m[4])
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) return null
  if (a < 0.1) return null
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b
  return luminance > 140 ? 'light' : 'dark'
}

function readThemeFromDshContext(ctx?: DshThemeContextLike): DuckmapTheme | null {
  if (!ctx) return null
  try {
    const svc = (
      typeof ctx.get === 'function' ? ctx.get('theme') : ctx.theme
    ) as DshThemeServiceLike | undefined
    return parseColorScheme(svc?.getTheme?.()?.active?.colorScheme)
  } catch {
    return null
  }
}

/**
 * 探测当前 DSH 外观模式（`'light' | 'dark'`）：
 * 1. DSH Cordis `ctx.theme.getTheme().active.colorScheme`；
 * 2. DSH DOM 协议：`body[data-ds-dark-theme]` + `html[data-ds-theme-source]` + `html.style.colorScheme`；
 * 3. 通用 DOM 标记（`data-theme` / `.dark` / `.light`）；
 * 4. 计算样式（`colorScheme` / `body` 背景亮度）；
 * 5. `window.matchMedia('(prefers-color-scheme: dark)')`（兜底 `'dark'`）。
 */
export function detectDshTheme(ctx?: DshThemeContextLike): DuckmapTheme {
  const fromCtx = readThemeFromDshContext(ctx)
  if (fromCtx) return fromCtx

  if (typeof document === 'undefined') return 'dark'
  const root = document.documentElement
  const body = document.body

  // DSH ThemePresenter 官方 DOM 协议
  if (body?.hasAttribute?.('data-ds-dark-theme')) return 'dark'
  if (root?.hasAttribute?.('data-ds-theme-source')) {
    const inlineScheme = parseColorScheme(root.style?.colorScheme)
    if (inlineScheme) return inlineScheme
    const sourceAttr = parseColorScheme(root.getAttribute?.('data-ds-theme-source'))
    if (sourceAttr) return sourceAttr
    return 'light'
  }

  // 通用显式 DOM 属性 / class 兼容
  const explicit =
    parseColorScheme(root?.style?.colorScheme)
    ?? parseColorScheme(root?.dataset?.theme)
    ?? parseColorScheme(body?.dataset?.theme)
  if (explicit) return explicit

  if (root?.classList?.contains('dark') || body?.classList?.contains('dark')) return 'dark'
  if (root?.classList?.contains('light') || body?.classList?.contains('light')) return 'light'

  // 计算样式兜底
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    if (root) {
      try {
        const rootCs = parseColorScheme(window.getComputedStyle(root).colorScheme)
        if (rootCs) return rootCs
      } catch {
        // 忽略样式计算异常
      }
    }
    if (body) {
      try {
        const bgTheme = themeFromBgColor(window.getComputedStyle(body).backgroundColor)
        if (bgTheme) return bgTheme
      } catch {
        // 忽略样式计算异常
      }
    }
  }

  // 跟随系统媒体查询兜底
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    } catch {
      // 忽略
    }
  }

  return 'dark'
}

/** 读取当前已同步的 DuckMap 主题（优先读 `html[data-duckmap-theme]`，未初始化时实时探测）。 */
export function readSyncedDshTheme(ctx?: DshThemeContextLike): DuckmapTheme {
  if (typeof document !== 'undefined') {
    const attr = parseColorScheme(document.documentElement?.getAttribute?.(DUCKMAP_THEME_ATTR))
    if (attr) return attr
  }
  return detectDshTheme(ctx)
}

/**
 * 安装 DSH 外观主题同步器：
 * - 立即同步写入 `html[data-duckmap-theme]`；
 * - 监听 Cordis `theme/change`、`html`/`body` 属性突变与系统 `matchMedia` 变化；
 * - 返回幂等 `dispose()`，彻底断开所有监听器与 Observer。
 */
export function installDshThemeSync(
  ctx?: DshThemeContextLike,
  opts: InstallDshThemeSyncOptions = {},
): () => void {
  let disposed = false
  let lastTheme: DuckmapTheme | null = null

  const sync = (explicit?: DuckmapTheme | null): void => {
    if (disposed) return
    const next = explicit ?? detectDshTheme(ctx)
    applyDuckmapTheme(next)
    if (next !== lastTheme) {
      lastTheme = next
      try {
        opts.onChange?.(next)
      } catch {
        // Fail-Open
      }
    }
  }

  // 首次同步在首帧前落地，避免主题闪烁
  sync()

  const cleanups: Array<() => void> = []

  // 1) Cordis `theme/change` 事件
  if (ctx && typeof ctx.on === 'function') {
    try {
      const off = ctx.on('theme/change', (snapshot: DshThemeSnapshotLike) => {
        sync(parseColorScheme(snapshot?.active?.colorScheme))
      })
      if (typeof off === 'function') cleanups.push(off)
    } catch {
      // 宿主无 theme/change 事件时静默由 DOM / matchMedia 兜底
    }
  }

  // 2) MutationObserver（不监听 data-duckmap-theme，避免自触发循环）
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    const observer = new MutationObserver(() => {
      sync()
    })
    if (document.documentElement) {
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['style', 'class', 'data-theme', 'data-ds-theme-source'],
      })
    }
    if (document.body) {
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-ds-dark-theme', 'class', 'data-theme', 'style'],
      })
    }
    cleanups.push(() => observer.disconnect())
  }

  // 3) prefers-color-scheme 媒体查询（覆盖跟随系统模式）
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      const onMediaChange = (): void => {
        sync()
      }
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onMediaChange)
        cleanups.push(() => mq.removeEventListener('change', onMediaChange))
      } else if (typeof mq.addListener === 'function') {
        mq.addListener(onMediaChange)
        cleanups.push(() => mq.removeListener(onMediaChange))
      }
    } catch {
      // 忽略
    }
  }

  return () => {
    if (disposed) return
    disposed = true
    for (const fn of cleanups) {
      try {
        fn()
      } catch {
        // 忽略清理异常
      }
    }
    cleanups.length = 0
  }
}
