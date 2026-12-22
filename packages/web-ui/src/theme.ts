/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主无关的外观主题管理（浅色 / 深色）。
 * 统一维护根 DOM 属性 `data-duckmap-theme="light" | "dark"`，供所有 CSS Modules 的
 * `:global(:root[data-duckmap-theme="light"])` 毫秒级响应。
 *
 * DSH 专属的 `ctx.theme` + `data-ds-dark-theme` 同步监听在 Week 2 保留在 `adapter-dsh` 中，
 * 同步后直接调用本模块的 `applyDuckmapTheme(theme)` 即可。
 */
import { useEffect, useState } from 'react'

export type DuckmapTheme = 'light' | 'dark'

/** 跨 chunk 共享的根 DOM 主题属性名。 */
export const DUCKMAP_THEME_ATTR = 'data-duckmap-theme' as const

export function detectSystemTheme(): DuckmapTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'dark'
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

/** 读取当前生效的 DuckMap 主题（优先读根 DOM 属性，其次跟随系统）。 */
export function getDuckmapTheme(): DuckmapTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute(DUCKMAP_THEME_ATTR)
    if (attr === 'light' || attr === 'dark') return attr
  }
  return detectSystemTheme()
}

/** 将主题写入根 DOM 属性 `html[data-duckmap-theme]` 并返回写入后的值。 */
export function applyDuckmapTheme(theme: DuckmapTheme): DuckmapTheme {
  if (typeof document !== 'undefined') {
    const root = document.documentElement
    if (root.getAttribute(DUCKMAP_THEME_ATTR) !== theme) {
      root.setAttribute(DUCKMAP_THEME_ATTR, theme)
    }
  }
  return theme
}

/** React Hook：订阅 `html[data-duckmap-theme]` 变更并在主题切换时自动重渲染。 */
export function useDuckmapTheme(explicitTheme?: DuckmapTheme): DuckmapTheme {
  const [theme, setTheme] = useState<DuckmapTheme>(() => explicitTheme ?? getDuckmapTheme())

  useEffect(() => {
    if (explicitTheme) {
      applyDuckmapTheme(explicitTheme)
      setTheme(explicitTheme)
      return
    }
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const sync = () => setTheme(getDuckmapTheme())
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [DUCKMAP_THEME_ATTR],
    })
    return () => observer.disconnect()
  }, [explicitTheme])

  return explicitTheme ?? theme
}
