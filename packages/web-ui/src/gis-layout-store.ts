/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 地图全屏与主界面左侧任务栏（跨代码包共享，挂在 globalThis 单例上：地图层与图层面板各在自己的代码包里）。
 *
 * 左侧任务栏由 DSH 主程序管理，本插件只读取它的页面结构：
 * - 主程序在左侧栏收起时，才把「重新打开左侧栏」的按钮（data-sidebar-opener）显示在窗口左上角，
 *   它会被地图面板盖住，所以图层面板标题行里提供一个同样式的按钮，点击时触发原按钮；
 * - 左侧栏显示时，主程序的切换按钮是 data-sidebar-toggle。
 *
 * 右侧工作区栏（rightbar）同样由宿主管理：
 * - 主程序在 rightbar 收起时在 frame 上写 data-rightbar-collapsed，并显示「打开右侧边栏」按钮（data-sidebar-right-expand）；
 * - rightbar 展开时其标题栏提供收起按钮（data-sidebar-right-toggle）。
 *
 * 对话列在 GIS 模式下由本插件排版（地图为对话列让出宽度）。「对话最小化」就是把让出的宽度设为 0，
 * 地图铺满，对话内容仍在原处，恢复后回到原来的宽度。
 * 「最大化地图」在进入时记录并收起宿主左右侧栏，退出时按进入前的状态恢复。
 *
 * Fullscreen map and the host's left sidebar (shared across code packages via a globalThis singleton: the map layer and layer panel live in separate bundles).
 *
 * The sidebar is owned by the DSH host; this plugin only reads its page structure:
 * - When the sidebar is collapsed, the host shows its "reopen sidebar" button (data-sidebar-opener) at the top-left of the window.
 *   That button is covered by the map panel, so the layer panel header provides an identically styled button that clicks the original;
 * - When the sidebar is visible, the host's toggle button is data-sidebar-toggle.
 *
 * The host rightbar is also host-managed:
 * - When collapsed, the host frame carries data-rightbar-collapsed and shows a visible "open right sidebar" button (data-sidebar-right-expand);
 * - When expanded, the rightbar header exposes a collapse button (data-sidebar-right-toggle).
 *
 * In GIS mode this plugin lays out the chat column (the map yields width to it). "Chat minimized" means the yielded width is set to 0,
 * letting the map fill the screen while the chat content stays in place and returns to its previous width when restored.
 * "Map maximized" remembers and hides the host left/right columns on entry and restores them to their previous state on exit.
 */
import { useSyncExternalStore } from 'react'

const KEY_STORE = '__webgisGisLayoutStore'
const MAXIMIZED_ATTR = 'data-webgis-maximized'
const SIDEBAR_COLLAPSED_ATTR = 'data-webgis-sidebar-collapsed'

interface GisLayoutState {
  /** 对话列是否已最小化（地图全屏）。 / Whether the chat column is minimized (fullscreen map). */
  chatMinimized: boolean
  /** DSH 主程序的左侧任务栏是否处于收起状态。 / Whether the DSH host's left sidebar is collapsed. */
  sidebarCollapsed: boolean
  /** 是否处于地图最大化态（铺满整个窗口）。 / Whether the map is maximized (fills the whole window). */
  mapMaximized: boolean
}

interface GisLayoutStore {
  state: GisLayoutState
  /** 进入最大化前宿主的左侧栏状态。 / Host left sidebar state recorded on entering maximize. */
  prevSidebarCollapsed: boolean
  /** 进入最大化前宿主的右侧工作区栏状态。 / Host rightbar state recorded on entering maximize. */
  prevRightbarCollapsed: boolean
  listeners: Set<() => void>
  observer: MutationObserver | null
  observedFrame: Element | null
}

function getStore(): GisLayoutStore {
  const g = globalThis as unknown as Record<string, GisLayoutStore | undefined>
  if (!g[KEY_STORE]) {
    g[KEY_STORE] = {
      state: { chatMinimized: false, sidebarCollapsed: false, mapMaximized: false },
      prevSidebarCollapsed: false,
      prevRightbarCollapsed: true,
      listeners: new Set(),
      observer: null,
      observedFrame: null,
    }
  }
  return g[KEY_STORE]
}

function rootElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  return document.documentElement ?? null
}

function setRootMarker(name: string, on: boolean): void {
  const root = rootElement()
  if (!root) return
  try {
    if (on) root.setAttribute(name, '')
    else root.removeAttribute(name)
  } catch {
    // ignore read-only or partial DOM mocks
  }
}

/** 同步 `html[data-webgis-maximized]`（仅最大化且对话最小化时设置，供 CSS 兜底让地图铺满全窗）。 / Sync html[data-webgis-maximized] (only when maximized and chat minimized, for the full-window CSS fallback). */
function syncMaximizedRootAttr(): void {
  const { state } = getStore()
  setRootMarker(MAXIMIZED_ATTR, state.mapMaximized && state.chatMinimized)
}

/** DSH 主程序的三栏网格容器：左侧栏的收起状态写在它的 data-sidebar-collapsed 属性上，右侧栏写在 data-rightbar-collapsed 上。 / The DSH host's three-column grid container: its data-sidebar-collapsed attribute records the sidebar's collapsed state, and data-rightbar-collapsed records the rightbar's. */
function hostFrame(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const overlay = document.querySelector('[data-shell-overlay]')
  return overlay ? (overlay.parentElement as HTMLElement | null) : null
}

function readSidebarCollapsed(): boolean {
  return hostFrame()?.hasAttribute('data-sidebar-collapsed') ?? false
}

/** 左侧栏收起状态变化时通知订阅者；容器可能晚于首次订阅才出现，每次通知时都确认已在监听。 / Notify subscribers when the sidebar collapsed state changes; the container may appear after the first subscribe, so re-check the observer on every notify. */
function syncSidebarObserver(): void {
  const store = getStore()
  const frame = hostFrame()
  if (!frame || store.observedFrame === frame || typeof MutationObserver === 'undefined') return
  store.observer?.disconnect()
  const update = (): void => {
    const collapsed = readSidebarCollapsed()
    setRootMarker(SIDEBAR_COLLAPSED_ATTR, collapsed)
    if (collapsed !== store.state.sidebarCollapsed) {
      store.state.sidebarCollapsed = collapsed
      notify()
    }
  }
  store.observer = new MutationObserver(update)
  store.observer.observe(frame, {
    attributes: true,
    attributeFilter: ['data-sidebar-collapsed', 'data-rightbar-collapsed'],
  })
  store.observedFrame = frame
  update()
}

function notify(): void {
  syncSidebarObserver()
  for (const listener of getStore().listeners) listener()
}

function subscribe(listener: () => void): () => void {
  const store = getStore()
  store.listeners.add(listener)
  syncSidebarObserver()
  return () => {
    store.listeners.delete(listener)
  }
}

/** 第一个在页面上占位的元素（同一类按钮可能同时存在收起态和展开态两份）。 / First element that occupies space on the page (the same button may exist in both collapsed and expanded copies). */
function firstVisible(selector: string): HTMLElement | null {
  if (typeof document === 'undefined') return null
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
    let r: DOMRect
    try {
      r = el.getBoundingClientRect()
    } catch {
      continue
    }
    if (r.width > 0 && r.height > 0) return el
  }
  return null
}

/** DSH 主程序的左侧任务栏当前是否收起。 / Whether the DSH host's left sidebar is currently collapsed. */
export function isHostSidebarCollapsed(): boolean {
  syncSidebarObserver()
  return getStore().state.sidebarCollapsed
}

/** 显示左侧任务栏：触发主程序自己的「重新打开左侧栏」按钮。返回是否找到了该按钮。 / Show the left sidebar by clicking the host's own "reopen sidebar" button. Returns whether that button was found. */
export function showHostSidebar(): boolean {
  if (!isHostSidebarCollapsed()) return true
  const opener = firstVisible('[data-sidebar-opener]') ?? firstVisible('[data-sidebar-toggle]')
  if (!opener) return false
  opener.click()
  return true
}

/** 隐藏左侧任务栏：触发主程序自己的左侧栏切换按钮。返回是否找到了该按钮。 / Hide the left sidebar by clicking the host's own sidebar toggle. Returns whether that button was found. */
export function hideHostSidebar(): boolean {
  if (isHostSidebarCollapsed()) return true
  const toggle = firstVisible('[data-sidebar-toggle]')
  if (!toggle) return false
  toggle.click()
  return true
}

/**
 * DSH 主程序的右侧工作区栏（rightbar）当前是否收起。
 * 优先读取宿主 frame 上的 data-rightbar-collapsed；缺少该标记时回退检查 --webgis-rightbar-width 或 [data-rightbar-col] 宽度。
 * 无 DOM 时安全返回 true 不抛错。
 *
 * Whether the DSH host's right workspace bar (rightbar) is currently collapsed.
 * Prefers data-rightbar-collapsed on the host frame; falls back to --webgis-rightbar-width or the [data-rightbar-col] width.
 * Safely returns true without throwing when there is no DOM.
 */
export function isHostRightbarCollapsed(): boolean {
  if (typeof document === 'undefined') return true
  const frame = hostFrame()
  if (!frame) return true
  if (frame.hasAttribute('data-rightbar-collapsed')) return true
  const rb = document.querySelector('[data-rightbar-col]') as HTMLElement | null
  if (rb) {
    try {
      return rb.getBoundingClientRect().width <= 0
    } catch {
      // fall through to measured CSS variable
    }
  }
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--webgis-rightbar-width').trim()
    if (raw) {
      const px = Number.parseFloat(raw)
      if (Number.isFinite(px)) return px <= 0
    }
  } catch {
    // ignore missing getComputedStyle or partial DOM mocks
  }
  return false
}

/** 隐藏右侧工作区栏：触发宿主 rightbar 标题栏的收起按钮（或兼容旧选择器）。找不到宿主按钮时返回 false，由 CSS 兜底。 / Hide the right workspace bar via the host's collapse button (or legacy selectors). Returns false when no host button is found so CSS can take over. */
export function hideHostRightbar(): boolean {
  if (isHostRightbarCollapsed()) return true
  const toggle = firstVisible('[data-sidebar-right-toggle]') ?? firstVisible('[data-rightbar-toggle]')
  if (!toggle) return false
  toggle.click()
  return true
}

/** 显示右侧工作区栏：触发宿主在收起态显示的「打开右侧边栏」按钮（或兼容旧选择器）。返回是否找到了该按钮。 / Show the right workspace bar via the host's visible "open right sidebar" button (or legacy selectors). Returns whether that button was found. */
export function showHostRightbar(): boolean {
  if (!isHostRightbarCollapsed()) return true
  const opener =
    firstVisible('[data-sidebar-right-expand]')
    ?? firstVisible('[data-rightbar-expand]')
    ?? firstVisible('[data-rightbar-toggle]')
  if (!opener) return false
  opener.click()
  return true
}

/** 对话列是否已最小化（地图全屏）。 / Whether the chat column is minimized (fullscreen map). */
export function useChatMinimized(): boolean {
  return useSyncExternalStore(subscribe, () => getStore().state.chatMinimized)
}

/** DSH 主程序的左侧任务栏是否收起。 / Whether the DSH host's left sidebar is collapsed. */
export function useHostSidebarCollapsed(): boolean {
  return useSyncExternalStore(subscribe, () => getStore().state.sidebarCollapsed)
}

/** 是否处于地图最大化态。 / Whether the map is maximized. */
export function useMapMaximized(): boolean {
  return useSyncExternalStore(subscribe, () => getStore().state.mapMaximized)
}

export function setChatMinimized(minimized: boolean): void {
  const store = getStore()
  if (store.state.chatMinimized === minimized) return
  store.state.chatMinimized = minimized
  syncMaximizedRootAttr()
  notify()
}

/** 进入地图最大化：记录宿主左右侧栏当前状态，收起两侧栏，让地图铺满整个窗口。 / Enter map maximize: record the host side columns' current state, hide both, and let the map fill the whole window. */
export function enterMapMaximize(): void {
  const store = getStore()
  if (store.state.mapMaximized) return
  store.prevSidebarCollapsed = store.state.sidebarCollapsed
  store.prevRightbarCollapsed = isHostRightbarCollapsed()
  store.state.mapMaximized = true
  store.state.chatMinimized = true
  hideHostSidebar()
  hideHostRightbar()
  syncMaximizedRootAttr()
  notify()
}

/** 退出地图最大化：恢复进入前的宿主左右侧栏，并退出对话最小化。 / Exit map maximize: restore the host side columns recorded on entry and un-minimize the chat column. */
export function exitMapMaximize(): void {
  const store = getStore()
  store.state.mapMaximized = false
  store.state.chatMinimized = false
  if (!store.prevSidebarCollapsed) showHostSidebar()
  if (!store.prevRightbarCollapsed) showHostRightbar()
  syncMaximizedRootAttr()
  notify()
}

/** 切换地图最大化态。 / Toggle map maximize. */
export function toggleMapMaximize(): void {
  if (getStore().state.mapMaximized) exitMapMaximize()
  else enterMapMaximize()
}

/** 最大化态下展开 / 收起右侧 AI 会话框（保持地图最大化与左侧栏隐藏不变）。 / Toggle the right AI chat panel while maximized (keeps the map maximized and the left sidebar hidden). */
export function toggleChatInMaximize(): void {
  const store = getStore()
  if (!store.state.mapMaximized) return
  store.state.chatMinimized = !store.state.chatMinimized
  syncMaximizedRootAttr()
  notify()
}

/** 重置 GIS 布局状态（退出 GIS 模式或插件禁用时调用，防止 --webgis-chat-width 残留 0px）。 / Reset GIS layout state (called when leaving GIS mode or disabling the plugin so --webgis-chat-width never stays at 0px). */
export function resetGisLayout(): void {
  const store = getStore()
  const wasMaximized = store.state.mapMaximized
  const prevSidebar = store.prevSidebarCollapsed
  const prevRightbar = store.prevRightbarCollapsed
  store.state.mapMaximized = false
  store.state.chatMinimized = false
  syncMaximizedRootAttr()
  notify()
  if (wasMaximized) {
    if (!prevSidebar) showHostSidebar()
    if (!prevRightbar) showHostRightbar()
  }
}
