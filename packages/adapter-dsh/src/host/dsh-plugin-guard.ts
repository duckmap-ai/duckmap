/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 插件启停护栏（`ctx.tools.guard`）与 `dsh-settings` 双版本运行时探测封装：
 * 1. 插件关闭时通过 `ctx.tools.guard` 在分发前拒绝所有 `webgis_*` 工具，不影响其他插件工具；
 * 2. 兼容 `dsh-settings` 旧版顶层 `installSettingsSection(ctx, ns, ...)` 与 0.1.2-rc.1+ `ctx.settings.installSection(...)`
 *    两种 API，运行时探测失败仅告警不阻断插件启动。
 */
import { getOptionalDshService, type DshOptionalServiceContextLike } from './dsh-workdir.js'

export const WEBGIS_TOOL_DISABLED_MESSAGE_ZH =
  'WebGIS 插件已关闭：请到 设置→插件→DuckMap 插件配置 里开启后再使用'

export const WEBGIS_TOOL_DISABLED_MESSAGE_EN =
  'DuckMap plugin is disabled: please enable it in Settings -> Plugins -> DuckMap before using WebGIS tools.'

export const WEBGIS_TOOL_DISABLED_MESSAGE = WEBGIS_TOOL_DISABLED_MESSAGE_ZH

export interface DshToolGuardExecLike {
  name: string
  locale?: 'zh' | 'en'
}

export type DshToolGuardPredicate = (exec: DshToolGuardExecLike) => string | undefined

export interface DshToolGuardContextLike {
  tools?: {
    guard?: (predicate: DshToolGuardPredicate) => (() => void) | void
  }
  effect?: (fn: () => (() => void) | void, label?: string) => void
}

export interface CreateWebgisToolGuardOptions {
  /** 需要拦截的工具名前缀（默认 `'webgis_'`）。 */
  prefix?: string
  /** 自定义禁用提示文案（或函数，支持按语言返回）。 */
  disabledMessage?: string | ((exec: DshToolGuardExecLike) => string)
  /** 默认界面语言（未自定义文案时按 locale 返回中/英文提示）。 */
  locale?: 'zh' | 'en'
}

/** 构造 `ctx.tools.guard` 谓词：插件关闭且目标属于 `webgis_*` 工具时返回拒绝原因，其余放行。 */
export function createWebgisToolGuard(
  isPluginEnabled: () => boolean,
  opts: CreateWebgisToolGuardOptions = {},
): DshToolGuardPredicate {
  const prefix = opts.prefix ?? 'webgis_'
  return (exec: DshToolGuardExecLike): string | undefined => {
    if (isPluginEnabled()) return undefined
    if (!exec || typeof exec.name !== 'string' || !exec.name.startsWith(prefix)) {
      return undefined
    }
    if (typeof opts.disabledMessage === 'function') {
      return opts.disabledMessage(exec)
    }
    if (typeof opts.disabledMessage === 'string' && opts.disabledMessage.trim() !== '') {
      return opts.disabledMessage
    }
    const lang = exec.locale ?? opts.locale ?? 'zh'
    return lang === 'en' ? WEBGIS_TOOL_DISABLED_MESSAGE_EN : WEBGIS_TOOL_DISABLED_MESSAGE_ZH
  }
}

/** 将启停护栏挂载到 DSH `ctx.tools.guard`（支持 `ctx.effect` 托管清理），返回幂等释放函数。 */
export function installDshToolGuard(
  ctx: DshToolGuardContextLike,
  isPluginEnabled: () => boolean,
  opts: CreateWebgisToolGuardOptions = {},
): () => void {
  const guardFn = ctx.tools?.guard
  if (typeof guardFn !== 'function') {
    return () => {}
  }
  const predicate = createWebgisToolGuard(isPluginEnabled, opts)
  let disposed = false
  let rawDispose: (() => void) | void

  const cleanup = (): void => {
    if (disposed) return
    disposed = true
    if (typeof rawDispose === 'function') {
      try {
        rawDispose()
      } catch {
        // 忽略清理异常
      }
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      rawDispose = guardFn.call(ctx.tools, predicate)
      return cleanup
    }, 'webgis:tool-guard')
  } else {
    rawDispose = guardFn.call(ctx.tools, predicate)
  }

  return cleanup
}

export interface DshSettingsHooksLike<TConfig = unknown> {
  setSource: (read: () => TConfig) => void
  onChange: () => void
}

export interface DshSettingsModuleLike {
  installSettingsSection?: (
    owner: unknown,
    namespace: string,
    schema: unknown,
    defaults: unknown,
    hooks: DshSettingsHooksLike<any>,
  ) => (() => void) | void
  settingsNamespace?: (value: string) => string
}

export interface DshSettingsProviderLike {
  installSection?: (
    owner: unknown,
    namespace: string,
    schema: unknown,
    defaults: unknown,
    hooks: DshSettingsHooksLike<any>,
  ) => (() => void) | void
}

export interface DshSettingsContextLike extends DshOptionalServiceContextLike {
  settings?: DshSettingsProviderLike
  logger?: {
    warn?: (...args: unknown[]) => void
  }
}

export interface RegisterDshSettingsOptions<TConfig = Record<string, unknown>> {
  /** 命名空间名称（默认 `'webgis'`）。 */
  namespace?: string
  /** 设置项 Schema（由 DSH schemastery 或结构化 schema 提供）。 */
  schema: unknown
  /** 默认配置值。 */
  defaults: TConfig
  /** 可选：旧版 `@deepseek-ai/dsh-settings` 模块命名空间对象（零静态硬依赖）。 */
  settingsModule?: DshSettingsModuleLike | null
  /** 可选配置变更回调。 */
  onChange?: () => void
}

export interface RegisterDshSettingsResult<TConfig = Record<string, unknown>> {
  registered: boolean
  mode: 'module-legacy' | 'ctx-provider' | 'unavailable' | 'failed'
  readSource: () => TConfig
  dispose: () => void
  error?: string
}

/**
 * 双版本运行时探测注册 DSH `settings` 命名空间：
 * 1. 旧版 `dsh-settings`（顶层 `installSettingsSection` + 可选 `settingsNamespace`）；
 * 2. 新版 `dsh-settings >= 0.1.2-rc.1`（`ctx.get('settings').installSection` / `ctx.settings.installSection`）；
 * 注册失败仅告警（Fail-Open），不阻断插件主流程启动。
 */
export function registerDshSettingsNamespace<TConfig = Record<string, unknown>>(
  ctx: DshSettingsContextLike,
  opts: RegisterDshSettingsOptions<TConfig>,
): RegisterDshSettingsResult<TConfig> {
  const namespace = opts.namespace ?? 'webgis'
  let currentSource: () => TConfig = () => opts.defaults
  const hooks: DshSettingsHooksLike<TConfig> = {
    setSource(read: () => TConfig): void {
      if (typeof read === 'function') currentSource = read
    },
    onChange(): void {
      opts.onChange?.()
    },
  }

  const readSource = (): TConfig => {
    try {
      return currentSource()
    } catch {
      return opts.defaults
    }
  }

  try {
    const mod = opts.settingsModule
    if (mod && typeof mod.installSettingsSection === 'function') {
      const ns = typeof mod.settingsNamespace === 'function' ? mod.settingsNamespace(namespace) : namespace
      const off = mod.installSettingsSection(ctx, ns, opts.schema, opts.defaults, hooks)
      return {
        registered: true,
        mode: 'module-legacy',
        readSource,
        dispose: typeof off === 'function' ? off : () => {},
      }
    }

    const provider = getOptionalDshService<DshSettingsProviderLike>(ctx, 'settings')
    if (provider && typeof provider.installSection === 'function') {
      const off = provider.installSection(ctx, namespace, opts.schema, opts.defaults, hooks)
      return {
        registered: true,
        mode: 'ctx-provider',
        readSource,
        dispose: typeof off === 'function' ? off : () => {},
      }
    }

    return {
      registered: false,
      mode: 'unavailable',
      readSource,
      dispose: () => {},
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.logger?.warn?.('[webgis] settings namespace registration skipped: %s', message)
    return {
      registered: false,
      mode: 'failed',
      readSource,
      dispose: () => {},
      error: message,
    }
  }
}
