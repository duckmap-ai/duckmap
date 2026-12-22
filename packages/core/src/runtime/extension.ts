/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 通用插件扩展槽契约（DuckMapExtension & ExtensionRegistry）。
 * 物理隔离规则：@duckmap/core 只声明中性接口，绝不反向依赖任何外部扩展包；
 * 外部插件通过 ExtensionRegistry 单向注入 HTTP 路由、跨宿主工具、UI 槽位声明与可选能力钩子。
 */
import type { CoreToolSpec } from './core-tool.js'
import type { HostRuntime } from './host-runtime.js'
import type { CoreRouteApi, RouteDef } from './route-types.js'
import type { DuckToolDef } from './tool-def.js'

/** 通用能力查询结果（仅表示能力是否可用）。 */
export interface CapabilityResult {
  allowed: boolean
  reason?: string
}

/** 通用前端 UI 槽位声明，供宿主前端渲染扩展入口或面板。 */
export interface ExtensionUiSlot {
  /** 槽位内唯一标识。 */
  id: string
  /** 槽位名（如 `map-panel` / `layer-panel-menu` / `settings-section`）。 */
  slot: string
  title?: string
  order?: number
}

export interface DuckMapCoreInitContext {
  readonly runtime: HostRuntime
  readonly registerRoutes: (routes: readonly RouteDef[]) => void
  readonly registerTools: (tools: readonly (DuckToolDef | CoreToolSpec)[]) => void
  /** 可选宿主核心领域服务（stateFor / getDuckDb / bumpActivateGis / dropLayerResources / config 等）。 */
  readonly services?: Record<string, unknown>
}

export interface DuckMapExtension {
  readonly id: string
  readonly version: string
  /** 可选能力查询钩子：外部插件可声明其提供的能力是否可用。 */
  checkCapability?(capability: string): CapabilityResult
  /** 注入额外 HTTP 路由。 */
  registerRoutes?(api: CoreRouteApi): RouteDef[]
  /** 注入额外跨宿主 Agent 工具（支持 CoreToolSpec 与 DuckToolDef）。 */
  registerTools?(ctx: DuckMapCoreInitContext): Array<DuckToolDef | CoreToolSpec>
  /** 声明前端 UI 槽位（可选）。 */
  registerUiSlots?(): ExtensionUiSlot[]
  /** 生命周期销毁回调。 */
  dispose?(): Promise<void> | void
}

export class ExtensionRegistry {
  private readonly extensions = new Map<string, DuckMapExtension>()

  register(ext: DuckMapExtension): void {
    if (this.extensions.has(ext.id)) {
      throw new Error(`Duplicate DuckMap extension: ${ext.id}`)
    }
    this.extensions.set(ext.id, ext)
  }

  list(): DuckMapExtension[] {
    return [...this.extensions.values()]
  }

  get(id: string): DuckMapExtension | undefined {
    return this.extensions.get(id)
  }

  /**
   * 查询能力是否可用：任一已注册扩展显式放行即返回 allowed=true；
   * 若扩展明确拒绝则返回第一个拒绝原因；未注册任何扩展时按默认拒绝降级。
   */
  checkCapability(capability: string): CapabilityResult {
    let firstDenied: CapabilityResult | null = null
    for (const ext of this.extensions.values()) {
      if (!ext.checkCapability) continue
      const res = ext.checkCapability(capability)
      if (res.allowed) return res
      if (!firstDenied) firstDenied = res
    }
    return (
      firstDenied ?? {
        allowed: false,
        reason: `Capability "${capability}" is not provided by any registered extension.`,
      }
    )
  }

  /** 汇总所有扩展声明的前端 UI 槽位。 */
  listUiSlots(): ExtensionUiSlot[] {
    const out: ExtensionUiSlot[] = []
    for (const ext of this.extensions.values()) {
      for (const slot of ext.registerUiSlots?.() ?? []) out.push(slot)
    }
    return out
  }

  async disposeAll(): Promise<void> {
    for (const ext of this.extensions.values()) {
      if (ext.dispose) await ext.dispose()
    }
    this.extensions.clear()
  }
}
