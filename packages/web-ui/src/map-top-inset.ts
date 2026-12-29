/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 地图顶部安全区内边距单源契约（--dm-map-top-inset）：
 * - 当顶栏为普通文档流（独立 Web / MCP / DSH / Desktop unified）时，不覆盖地图画布，值为 0px（不留多余白边）；
 * - 当顶栏为悬浮覆盖在地图画布上沿的浮岛（如 Desktop islands / 全画布最大化浮岛）时，值为浮岛底边相对画布上沿的实测像素偏移，
 *   所有以地图上沿为锚点的组件（MapLibre 控件、CompareView 标牌、LayerPanel、MapLegendOverlay、Toast/Banner/抽屉）统一据此自动避让。
 *
 * Single source of truth for map top safe-area inset (--dm-map-top-inset):
 * - 0px when the topbar sits in normal flex flow above the map canvas (Web / MCP / DSH / Desktop unified);
 * - Measured bottom offset (in px) when floating chrome overlays the top edge of the map canvas (e.g. Desktop floating islands),
 *   so every top-anchored map overlay clears it automatically in lockstep.
 */

export const MAP_TOP_INSET_VAR = '--dm-map-top-inset' as const

/** Default inset (px) for floating-island chrome (top: 10px + height: 38px) before dynamic ResizeObserver measurement. */
export const DEFAULT_ISLANDS_TOP_INSET_PX = 48

export interface TopOverlayContainerRect {
  readonly top: number
}

export interface TopOverlayRect {
  readonly bottom: number
  readonly height: number
}

/**
 * Pure calculation of the top obstruction inset (px) caused by a floating top overlay relative to its map/workbench container.
 * Returns 0 when no visible overlay is present.
 */
export function computeTopOverlayInsetPx(
  containerRect: TopOverlayContainerRect,
  overlayRect: TopOverlayRect | null | undefined,
): number {
  if (!overlayRect || !Number.isFinite(overlayRect.height) || overlayRect.height <= 0) return 0
  if (!Number.isFinite(containerRect.top) || !Number.isFinite(overlayRect.bottom)) return 0
  const raw = overlayRect.bottom - containerRect.top
  return raw > 0 ? Math.ceil(raw) : 0
}

/**
 * Read the resolved pixel value of `--dm-map-top-inset` from an element's computed style (falling back to `:root`).
 * Always returns a finite non-negative number (0 in SSR / non-DOM environments).
 */
export function readMapTopInsetPx(el: Element | null | undefined): number {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return 0
  const target = el ?? (typeof document !== 'undefined' ? document.documentElement : null)
  if (!target) return 0
  try {
    const raw = window.getComputedStyle(target).getPropertyValue(MAP_TOP_INSET_VAR).trim()
    const parsed = Number.parseFloat(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  } catch {
    return 0
  }
}

/**
 * Dynamically measure a floating top overlay inside `container` using ResizeObserver + window resize
 * and sync `--dm-map-top-inset` onto `container`. Returns a cleanup function.
 */
export function observeTopOverlayInset(
  container: HTMLElement | null,
  overlay: HTMLElement | null,
): () => void {
  if (!container) return () => {}
  if (!overlay) {
    container.style.removeProperty(MAP_TOP_INSET_VAR)
    return () => {}
  }

  let lastPx = -1
  const sync = (): void => {
    const px = computeTopOverlayInsetPx(
      container.getBoundingClientRect(),
      overlay.getBoundingClientRect(),
    )
    if (px !== lastPx) {
      lastPx = px
      container.style.setProperty(MAP_TOP_INSET_VAR, `${px}px`)
    }
  }

  sync()
  let ro: ResizeObserver | null = null
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => sync())
    ro.observe(overlay)
    ro.observe(container)
  }
  const onResize = (): void => sync()
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', onResize)
  }

  return () => {
    ro?.disconnect()
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', onResize)
    }
    container.style.removeProperty(MAP_TOP_INSET_VAR)
  }
}
