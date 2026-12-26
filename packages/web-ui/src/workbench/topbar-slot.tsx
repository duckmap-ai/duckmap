/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 工作台顶栏地图菜单插槽：LayerPanel 持有地图级菜单状态（地图切换 / 自动保存 / 添加 / 分析 / 导出），
 * 通过 Portal 渲染到 DuckMapWorkbench 顶栏，使地图一级菜单与图层模块解耦。
 *
 * Workbench topbar map-menu slot: LayerPanel owns the map-level menu state (map switcher / auto-save /
 * Add / Analysis / Export) and portals it into the DuckMapWorkbench header so the map-level menu is
 * decoupled from the layer module.
 */
import { createContext, useContext, useMemo, useState, type Context, type ReactNode } from 'react'

export interface WorkbenchTopbarSlotValue {
  /** Portal target element in the workbench header; null when no header is rendered (fallback mode). */
  readonly slot: HTMLElement | null
  readonly setSlot: (node: HTMLElement | null) => void
  /** Portal target for right-side topbar actions (quick-start tutor trigger). */
  readonly tutorSlot: HTMLElement | null
  readonly setTutorSlot: (node: HTMLElement | null) => void
}

/**
 * 跨 8-chunk 安全单例 React Context：
 * 确保顶栏插槽 Provider（Shell / DshGisWorkbench）与 LayerPanel（gis.js）引用同一个 Context 对象。
 */
export function getWorkbenchTopbarSlotContext(): Context<WorkbenchTopbarSlotValue | null> {
  const g = globalThis as typeof globalThis & {
    __duckmapTopbarSlotContext?: Context<WorkbenchTopbarSlotValue | null>
  }
  if (!g.__duckmapTopbarSlotContext) {
    g.__duckmapTopbarSlotContext = createContext<WorkbenchTopbarSlotValue | null>(null)
  }
  return g.__duckmapTopbarSlotContext
}

const WorkbenchTopbarSlotContext = getWorkbenchTopbarSlotContext()

export function WorkbenchTopbarSlotProvider({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const [tutorSlot, setTutorSlot] = useState<HTMLElement | null>(null)
  const value = useMemo<WorkbenchTopbarSlotValue>(
    () => ({ slot, setSlot, tutorSlot, setTutorSlot }),
    [slot, tutorSlot],
  )
  return (
    <WorkbenchTopbarSlotContext.Provider value={value}>
      {children}
    </WorkbenchTopbarSlotContext.Provider>
  )
}

export function useWorkbenchTopbarSlot(): HTMLElement | null {
  return useContext(WorkbenchTopbarSlotContext)?.slot ?? null
}

export function useWorkbenchTutorSlot(): HTMLElement | null {
  return useContext(WorkbenchTopbarSlotContext)?.tutorSlot ?? null
}

/** Header-side portal target element; registers itself as the map-menu slot. */
export function WorkbenchTopbarSlotTarget({
  className,
  ...rest
}: {
  className?: string
  [key: `data-${string}`]: string | undefined
}) {
  const ctx = useContext(WorkbenchTopbarSlotContext)
  return <div ref={ctx?.setSlot} className={className} {...rest} />
}

/** Header-side portal target element for the quick-start tutor trigger. */
export function WorkbenchTutorSlotTarget({
  className,
  ...rest
}: {
  className?: string
  [key: `data-${string}`]: string | undefined
}) {
  const ctx = useContext(WorkbenchTopbarSlotContext)
  return <div ref={ctx?.setTutorSlot} className={className} {...rest} />
}
