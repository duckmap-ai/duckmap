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

/** 插件运行状态机（开源核心只认中性状态，不耦合任何具体授权/计费逻辑）。 */
export type ExtensionStatusCode =
  | 'ready'
  | 'activation_required'
  | 'degraded'
  | 'disabled'
  | 'error'

/** 插件清单声明的访问模式（仅作 UI 徽标提示，实际放行由 init() 返回状态决定）。 */
export type ExtensionAccessMode = 'free' | 'licensed'

export type ExtensionLocalizedText = string | { zh: string; en: string }

/** 插件透传给用户的状态消息（直接展示在插件中心卡片、未激活菜单点击与消息中心）。 */
export interface ExtensionStatusMessage {
  level: 'info' | 'warning' | 'error'
  title: string
  detail?: string
  actionLabel?: string
  actionKind?: 'activate' | 'open-url' | 'retry'
  actionUrl?: string
}

/** 插件声明的功能菜单入口（显示在主菜单栏「插件 ▾」下拉中）。 */
export interface ExtensionMenuEntrySpec {
  id: string
  slotId: string
  label: ExtensionLocalizedText
  order?: number
}

/** 统一插件包清单（duckmap-plugin.json，v1）。 */
export interface DuckMapPluginManifest {
  manifestVersion: 1
  id: string
  version: string
  name: ExtensionLocalizedText
  description?: ExtensionLocalizedText
  author?: string
  homepage?: string
  accessMode?: ExtensionAccessMode
  compatibility?: {
    coreVersion?: string
    apiVersion?: number
  }
  entries?: {
    backend?: string
    frontend?: string
  }
  permissions?: string[]
  ui?: {
    menuEntries?: ExtensionMenuEntrySpec[]
    activationSlotId?: string
  }
}

/** 插件 init() 初始化返回结果。 */
export interface ExtensionInitResult {
  status: ExtensionStatusCode
  message?: ExtensionStatusMessage
  menuEntries?: ExtensionMenuEntrySpec[]
  activationSlotId?: string
  badgeText?: string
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

export interface ExtensionLifecycleContext extends DuckMapCoreInitContext {
  /** 插件自有数据持久化目录（`<dataDir>/plugins-data/<id>/`），供插件自存配置或激活凭证。 */
  readonly pluginDataDir: string
  /** 通知插件中心重新执行 init() 并热更新路由/工具/前端菜单状态。 */
  readonly refreshStatus: () => Promise<ExtensionInitResult>
  /** 查询当前宿主是否处于 Air-Gapped 离线硬锁状态。 */
  readonly isAirGapped: () => boolean
}

export interface DuckMapExtension {
  readonly id: string
  readonly version: string
  /** 可选内联清单元数据（当插件通过环境变量或代码注入而非 .tgz 安装时用于展示）。 */
  readonly manifest?: Partial<DuckMapPluginManifest>
  /** 生命周期初始化与状态自检（未实现时默认视为 ready）。 */
  init?(ctx: ExtensionLifecycleContext): Promise<ExtensionInitResult> | ExtensionInitResult
  /** 可选能力查询钩子：外部插件可声明其提供的能力是否可用。 */
  checkCapability?(capability: string): CapabilityResult
  /** 公共路由（不受 activation_required 拦截，供插件自备激活流程与状态查询使用）。 */
  registerPublicRoutes?(api: CoreRouteApi): RouteDef[]
  /** 注入额外业务 HTTP 路由（仅在 status 为 ready/degraded 且已启用时放行）。 */
  registerRoutes?(api: CoreRouteApi): RouteDef[]
  /** 注入额外跨宿主 Agent 工具（仅在 status 为 ready/degraded 且已启用时暴露）。 */
  registerTools?(ctx: DuckMapCoreInitContext): Array<DuckToolDef | CoreToolSpec>
  /** 声明前端 UI 槽位（可选）。 */
  registerUiSlots?(): ExtensionUiSlot[]
  /** 会话销毁或脱水休眠回调（供扩展清理按会话隔离的临时对象）。 */
  onSessionDisposed?(sessionId: string): Promise<void> | void
  /** 返回扩展当前仍在使用中的内存表/视图名（供孤儿表回收器避让）。 */
  getActiveTableNames?(): Iterable<string>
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

  unregister(id: string): boolean {
    return this.extensions.delete(id)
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

  /** 汇总所有已注册扩展声明的活跃内存表/视图名（单个扩展异常相互隔离）。 */
  collectActiveTableNames(): Set<string> {
    const active = new Set<string>()
    for (const ext of this.extensions.values()) {
      if (!ext.getActiveTableNames) continue
      try {
        for (const name of ext.getActiveTableNames()) {
          if (typeof name === 'string' && name) active.add(name)
        }
      } catch {
        // 单个扩展枚举失败不得影响其余保护集合 / Single extension error must not disrupt remaining active set
      }
    }
    return active
  }

  async disposeSession(sessionId: string, timeoutMs = 5_000): Promise<void> {
    for (const ext of this.extensions.values()) {
      if (!ext.onSessionDisposed) continue
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const result = ext.onSessionDisposed(sessionId)
        if (result && typeof (result as PromiseLike<void>).then === 'function') {
          await Promise.race([
            result,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, timeoutMs)
              timer.unref?.()
            }),
          ])
        }
      } catch {
        // 单个扩展的会话清理失败不得阻断其余清理流程 / Single extension cleanup failure must not block remaining cleanup
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }

  async disposeAll(): Promise<void> {
    for (const ext of this.extensions.values()) {
      if (ext.dispose) await ext.dispose()
    }
    this.extensions.clear()
  }
}
