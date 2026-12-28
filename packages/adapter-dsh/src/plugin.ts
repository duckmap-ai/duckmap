/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 0.3 原生 Cordis Host 插件主入口（`packages/adapter-dsh/src/plugin.ts`）：
 * - 按 DSH 0.3 插件契约导出 `name = 'dsh-duckmap'`、`inject`、`Config`、`apply(ctx, config)`；
 * - 零 `@deepseek-ai/*` 编译期硬锁，通过 `ctx.get(...)` 可选服务探测规避 Cordis 4.0.2+ 护栏；
 * - 串联 Batch 1（tool-adapter / workdir / telemetry / plugin-guard）与 PR-1（assetDirs /
 *   hydratePersistedConfigs / HostRuntime.vision / enablePixelTools: false / 4 交互工具）；
 * - 完整托管工具、插件热同步、settings 命名空间、技能注册、路由、遥测观测器与 DuckDB 资源幂等释放。
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  AMAP_VEC_TILES,
  GIS_ASSISTANT_DESCRIPTION,
  GIS_ASSISTANT_DISPLAY_NAME,
  GIS_ASSISTANT_NAME,
  GIS_ASSISTANT_SKILL_CONTENT,
  GIS_ASSISTANT_WHEN_TO_USE,
  isPluginEnabled,
  type CoreToolExecContext,
  type DuckMapApp,
  type DuckMapConfig,
  type ExportImageRef,
  type VisionAnalyzeOptions,
  type VisionProvider,
} from '@duckmap/core'
import {
  mountDuckMapOnDsh,
  type DshBridgeOptions,
  type DshContextLike,
} from './host/dsh-bridge.js'
import { createDshToolWrapper } from './host/dsh-tool-adapter.js'
import {
  registerDshSettingsNamespace,
  type DshSettingsModuleLike,
} from './host/dsh-plugin-guard.js'
import { getOptionalDshService } from './host/dsh-workdir.js'

export const DSH_PLUGIN_ID = 'dsh-duckmap' as const

/** Cordis 插件标识（与 `cordis.patch.yml` 的 `id: dsh-duckmap` 严格一致）。 */
export const name = DSH_PLUGIN_ID

/**
 * Cordis 4.0.2+ 服务声明列表（DSH 0.3 宿主核心服务）。
 * 其余扩展服务（workspaceRegistry / sessions / agents / skills 等）均通过 `ctx.get(...)` 零护栏可选探测。
 */
export const inject = [
  'tools',
  'webServer',
  'attachments',
  'llm',
  'credentials',
  'settings',
] as const

export interface DshPluginConfig extends Partial<DuckMapConfig> {
  /** 多图层自动加载阈值（默认 10）。 */
  multiLayerThreshold?: number
  /** 默认界面语言（可选；缺省 zh）。 */
  locale?: 'zh' | 'en'
}

export interface DshLlmStreamChunkLike {
  type?: string
  text?: string
  reason?: { kind?: string }
}

export interface DshLlmServiceLike {
  resolveModelInfo?(
    provider: string,
    model: string,
  ): Promise<{ inputModalities?: readonly string[] } | null | undefined>
  stream?(opts: {
    provider: string
    model: string
    messages: unknown[]
    signal?: AbortSignal
    maxTokens?: number
    system?: string
  }): AsyncIterable<DshLlmStreamChunkLike>
}

export interface DshSkillsServiceLike {
  register?(skill: {
    name: string
    description: string
    whenToUse?: string
    content: string
  }): (() => void) | void
}

export interface DshPluginApplyOptions extends DshBridgeOptions {
  /** 可选覆盖静态资产目录链（默认 `[packages/adapter-dsh/assets]`，核心会自动回退 `packages/core/assets`）。 */
  assetDirs?: readonly string[]
  /** 可选：旧版 `@deepseek-ai/dsh-settings` 模块对象（零静态硬依赖）。 */
  settingsModule?: DshSettingsModuleLike | null
}

export interface DshPluginHandle {
  readonly app: DuckMapApp
  readonly dispose: () => Promise<void>
}

const DEFAULT_ADAPTER_ASSETS_DIR = fileURLToPath(new URL('../assets', import.meta.url))
const DEFAULT_SKILL_MD_PATH = fileURLToPath(new URL('../skills/gis-assistant/SKILL.md', import.meta.url))

const VISION_SETTINGS_SCHEMA_SPEC = {
  type: 'object',
  properties: {
    provider: { type: 'string', required: false },
    model: { type: 'string', required: false },
    baseURL: { type: 'string', required: false },
    apiKeyEnv: { type: 'string', required: false },
  },
} as const

export interface StandardSchemaV1Issue {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
}

export type StandardSchemaV1Result<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaV1Issue> }

export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1
  readonly vendor: string
  readonly validate: (value: unknown) => StandardSchemaV1Result<Output>
  readonly types?: { readonly input: Input; readonly output: Output }
}

/** 规范化 DSH 插件配置（同时可作为 Cordis Config normalizer 导出）。 */
export function normalizeDshPluginConfig(raw?: Partial<DshPluginConfig>): DshPluginConfig {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const baseTileUrl =
    typeof input.baseTileUrl === 'string' && input.baseTileUrl.trim().length > 0
      ? input.baseTileUrl.trim()
      : AMAP_VEC_TILES
  return {
    ...input,
    baseTileUrl,
    referenceOnImport: input.referenceOnImport !== false,
  }
}

/**
 * Cordis 插件配置声明（实现 Standard Schema v1 `~standard.validate` 契约，零 `@deepseek-ai/schemastery` 硬依赖）。
 * - 兼容 Cordis 4.2.x（DSH 0.3.0-rc.5）与 Cordis 4.3.x（DSH 0.4.0-rc.1）的 `resolveConfig`
 *   及 `cordis-plugin-loader` 的 `schema?.['~standard'].vendor` 判定；
 * - 刻意不暴露 `toJSON`，确保 `dsh-settings` `SettingsForms` 跳过自动表单生成，由 DuckMap 原生设置卡片承接。
 */
export const Config = Object.assign(normalizeDshPluginConfig, {
  default: {
    baseTileUrl: AMAP_VEC_TILES,
    referenceOnImport: true,
  } as DshPluginConfig,
  '~standard': {
    version: 1 as const,
    vendor: 'duckmap',
    validate(value: unknown): StandardSchemaV1Result<DshPluginConfig> {
      if (value === undefined || value === null) {
        return { value: normalizeDshPluginConfig(undefined) }
      }
      if (typeof value !== 'object' || Array.isArray(value)) {
        return {
          issues: [{ message: 'dsh-duckmap plugin config must be a plain object' }],
        }
      }
      return { value: normalizeDshPluginConfig(value as Partial<DshPluginConfig>) }
    },
  } satisfies StandardSchemaV1Props<Partial<DshPluginConfig> | undefined, DshPluginConfig>,
})

const MAX_MODEL_CAP_CACHE = 256

/**
 * 构造基于 DSH `ctx.llm` 的 `HostRuntime.vision` 实现：
 * - `hostSupportsToolImages`：经 `ctx.get('llm').resolveModelInfo(provider, model)` 异步探测多模态能力并缓存；
 * - `analyzeImageWithProvider`：经 `ctx.get('llm').stream(...)` 以原生 `{ type: 'image', attachment: ref }` 委派视觉解读。
 */
export function createDshVisionProvider(ctx: DshContextLike): VisionProvider {
  const imageCapabilityCache = new Map<string, boolean>()

  const getLlm = (): DshLlmServiceLike | undefined =>
    getOptionalDshService<DshLlmServiceLike>(ctx, 'llm')

  const analyzeImageWithProvider = async (
    provider: string,
    model: string,
    ref: ExportImageRef,
    prompt: string,
    opts?: Omit<VisionAnalyzeOptions, 'provider' | 'model' | 'ref'>,
  ): Promise<string> => {
    const llm = getLlm()
    if (!llm || typeof llm.stream !== 'function') {
      throw new Error('DSH ctx.llm.stream is unavailable for native vision delegation')
    }
    const userMessage = {
      role: 'user',
      content: [
        { type: 'image', attachment: ref },
        { type: 'text', text: prompt },
      ],
      source: { kind: 'webgis' },
    }
    const stream = llm.stream({
      provider,
      model,
      messages: [userMessage],
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      ...(opts?.system !== undefined ? { system: opts.system } : {}),
    })
    let textOut = ''
    let failed = false
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        textOut += chunk.text
      }
      if (chunk?.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted') failed = true
        break
      }
    }
    if (failed && !textOut.trim()) {
      throw new Error('DSH native vision stream finished with error/aborted')
    }
    return textOut
  }

  return {
    async hostSupportsToolImages(_sessionId?: string, exec?: CoreToolExecContext): Promise<boolean> {
      const provider = exec?.agent?.options?.provider?.trim()
      const model = exec?.agent?.options?.model?.trim()
      if (!provider || !model) return false
      const key = `${provider}:${model}`
      const cached = imageCapabilityCache.get(key)
      if (cached !== undefined) return cached
      const llm = getLlm()
      if (!llm || typeof llm.resolveModelInfo !== 'function') return false
      let supported = false
      try {
        const info = await llm.resolveModelInfo(provider, model)
        supported = Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
      } catch {
        supported = false
      }
      if (imageCapabilityCache.size >= MAX_MODEL_CAP_CACHE) {
        const oldest = imageCapabilityCache.keys().next().value
        if (oldest !== undefined) imageCapabilityCache.delete(oldest)
      }
      imageCapabilityCache.set(key, supported)
      return supported
    },
    analyzeImageWithProvider,
    async analyzeImage(
      _imageBase64: string,
      _mimeType: string,
      prompt: string,
      opts?: VisionAnalyzeOptions,
    ): Promise<string> {
      if (opts?.provider && opts?.model && opts?.ref) {
        return analyzeImageWithProvider(opts.provider, opts.model, opts.ref, prompt, opts)
      }
      throw new Error('DSH native vision provider requires provider, model, and attachment ref')
    },
  }
}

function readBundledSkillContent(): string {
  try {
    if (existsSync(DEFAULT_SKILL_MD_PATH)) {
      const raw = readFileSync(DEFAULT_SKILL_MD_PATH, 'utf8')
      const stripped = raw.replace(/^---[\s\S]*?---\s*/, '').trim()
      if (stripped) return stripped
    }
  } catch {
    // 回退 core 内置技能正文
  }
  return GIS_ASSISTANT_SKILL_CONTENT
}

function registerDshSkills(ctx: DshContextLike): () => void {
  const skills = getOptionalDshService<DshSkillsServiceLike>(ctx, 'skills')
  if (!skills || typeof skills.register !== 'function') return () => {}
  const content = readBundledSkillContent()
  const disposers: Array<() => void> = []
  for (const skillName of [GIS_ASSISTANT_NAME, GIS_ASSISTANT_DISPLAY_NAME]) {
    try {
      const off = skills.register({
        name: skillName,
        description: GIS_ASSISTANT_DESCRIPTION,
        whenToUse: GIS_ASSISTANT_WHEN_TO_USE,
        content,
      })
      if (typeof off === 'function') disposers.push(off)
    } catch {
      // 重复注册或宿主技能表不可用时不阻断插件启动
    }
  }
  return () => {
    for (const off of disposers) {
      try {
        off()
      } catch {
        // 忽略释放异常
      }
    }
    disposers.length = 0
  }
}

/**
 * 装配完整 DSH 原生插件并返回控制句柄（供单测与显式生命周期管理使用）。
 */
export function mountDshDuckMapPlugin(
  ctx: DshContextLike,
  rawConfig?: Partial<DshPluginConfig>,
  opts: DshPluginApplyOptions = {},
): DshPluginHandle {
  const config = normalizeDshPluginConfig(rawConfig)
  const assetDirs = opts.assetDirs ?? [DEFAULT_ADAPTER_ASSETS_DIR]
  const locale = opts.locale ?? config.locale
  const vision = opts.vision ?? createDshVisionProvider(ctx)

  const localDisposers: Array<() => void> = []

  // 1) 注册 DSH `webgis` settings 命名空间（双版本探测，失败告警不阻断）
  const settingsRes = registerDshSettingsNamespace(ctx, {
    namespace: 'webgis',
    schema: VISION_SETTINGS_SCHEMA_SPEC,
    defaults: config.vision ?? {},
    settingsModule: opts.settingsModule,
  })
  localDisposers.push(settingsRes.dispose)

  // 2) 挂载 @duckmap/core 应用（资产多目录搜索、启动配置水合、enablePixelTools: false、工具护栏、遥测旁路观测）
  const app = mountDuckMapOnDsh(ctx, config, {
    ...opts,
    assetDirs,
    enablePixelTools: false,
    vision,
    isPluginEnabled: opts.isPluginEnabled ?? isPluginEnabled,
    ...(locale ? { locale } : {}),
  })

  // 3) 动态同步外部插件中心安装/启停产生的工具变化到 DSH `ctx.tools`
  const wrapTool =
    opts.wrapTool ?? createDshToolWrapper(opts.defineTool, { defaultLocale: locale })
  const baseToolNames = new Set(app.tools.list().map((t) => t.name))
  const dynamicToolDisposers = new Map<string, () => void>()

  const syncDynamicPluginTools = (): void => {
    const toolsSvc = getOptionalDshService<DshContextLike['tools']>(ctx, 'tools')
    if (!toolsSvc) return
    const currentTools = app.tools.list()
    const currentNames = new Set(currentTools.map((t) => t.name))
    for (const [toolName, disposeFn] of dynamicToolDisposers.entries()) {
      if (!currentNames.has(toolName)) {
        try {
          disposeFn()
        } catch {
          // ignore
        }
        dynamicToolDisposers.delete(toolName)
      }
    }
    for (const tool of currentTools) {
      if (baseToolNames.has(tool.name) || dynamicToolDisposers.has(tool.name)) continue
      try {
        const off = toolsSvc.register(wrapTool(tool))
        dynamicToolDisposers.set(tool.name, typeof off === 'function' ? off : () => {})
      } catch (err) {
        ctx.logger?.warn?.('[webgis] failed to register dynamic plugin tool %s: %s', tool.name, err)
      }
    }
  }
  const offPluginsChange = app.plugins.onChange(syncDynamicPluginTools)
  localDisposers.push(() => {
    offPluginsChange()
    for (const disposeFn of dynamicToolDisposers.values()) {
      try {
        disposeFn()
      } catch {
        // ignore
      }
    }
    dynamicToolDisposers.clear()
  })

  // 4) 注册 GIS小助手 / gis-assistant 技能
  localDisposers.push(registerDshSkills(ctx))

  // 5) 幂等全资源释放（路由、工具、护栏、遥测、DuckDB、SQL Console、GeoJobs、临时目录）
  let disposed = false
  let disposePromise: Promise<void> | null = null
  const dispose = (): Promise<void> => {
    if (disposePromise) return disposePromise
    disposed = true
    for (const fn of localDisposers.splice(0)) {
      try {
        fn()
      } catch {
        // ignore cleanup error
      }
    }
    disposePromise = app.dispose().catch(() => {})
    return disposePromise
  }

  ctx.effect?.(() => () => {
    if (!disposed) {
      void dispose()
    }
  }, 'webgis:plugin-dispose')

  return { app, dispose }
}

/** Cordis 插件标准入口函数 `apply(ctx, config)`。 */
export function apply(ctx: DshContextLike, config?: Partial<DshPluginConfig>): void {
  mountDshDuckMapPlugin(ctx, config)
}
