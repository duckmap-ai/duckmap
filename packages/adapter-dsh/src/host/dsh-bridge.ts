/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 薄壳 DSH Host 桥接器（将 DSH 0.3 Cordis Context 适配为 @duckmap/core 的 HostRuntime）。
 * 通过结构类型（structural typing）避免对私有/特定 RC 版本 @deepseek-ai/* 产生编译期硬锁，
 * 宿主启动时将真实 Cordis `ctx` 直接传入 `mountDuckMapOnDsh(ctx, config)` 即可完成全部 60+ 路由与 50+ 工具挂载。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  createDuckMapApp,
  LocalFileConfigStore,
  type CoreToolSpec,
  type DuckMapApp,
  type DuckMapConfig,
  type HostRuntime,
  type TelemetryContextResolverLike,
  type VisionProvider,
} from '@duckmap/core'
import { createDshToolWrapper, type DshDefineToolFn } from './dsh-tool-adapter.js'
import {
  readDshSessionTitle,
  resolveDshSessionWorkDir,
  resolveDshSessionWorkDirDetailed,
} from './dsh-workdir.js'
import {
  DshTelemetryContextResolver,
  installDshTelemetryObservers,
} from './dsh-telemetry.js'
import { installDshToolGuard, type DshToolGuardPredicate } from './dsh-plugin-guard.js'

export interface DshContextLike {
  get?(serviceName: string): unknown
  logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
    debug?: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
  }
  credentials?: {
    resolve(ref: unknown): Promise<{ value?: string } | null>
    set(ref: unknown, secret: string): Promise<void>
    delete?(ref: unknown): Promise<void>
  }
  attachments?: {
    saveImage(opts: { data: Uint8Array; mediaType: string; name?: string }): Promise<{
      attachmentId: string
      mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
      width: number
      height: number
      bytes: number
      name?: string
    }>
    readImage(ref: unknown): Promise<{ data: Uint8Array; mediaType: string } | null>
  }
  webServer?: {
    register(opts: {
      kind: 'prefix'
      path: string
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    }): () => void
  }
  tools?: {
    register(tool: unknown): () => void
    guard?(predicate: DshToolGuardPredicate): (() => void) | void
  }
  effect?(fn: () => (() => void) | void, label?: string): void
  on?(event: string, listener: (...args: any[]) => any): (() => void) | void
  [key: string]: unknown
}

export interface DshBridgeOptions {
  /** 可选自定义凭据引用包装器（DSH 侧传入 `credentialRef`）。 */
  wrapCredentialRef?: (refName: string) => unknown
  /** 可选宿主 DSH `defineTool` 函数（若未传 `wrapTool`，自动经 `createDshToolWrapper(defineTool)` 转换）。 */
  defineTool?: DshDefineToolFn
  /** 可选自定义 DSH 工具包装器（优先级高于 `defineTool`）。 */
  wrapTool?: (spec: CoreToolSpec) => unknown
  /** 可选自定义 DSH 会话工作区目录解析器（默认使用完整 8 级 DSH 工作区解析）。 */
  resolveWorkdir?: (sessionId?: string, clientCwd?: string) => Promise<string | null>
  /** 可选自定义遥测上下文解析器（默认使用 `DshTelemetryContextResolver`）。 */
  telemetryContextResolver?: TelemetryContextResolverLike
  /** 可选插件启停状态探针（提供时自动挂载 `ctx.tools.guard` 护栏）。 */
  isPluginEnabled?: () => boolean
  /** 数据目录（默认 `~/.dsh` 兼容历史配置文件路径）。 */
  dataDir?: string
  /** 可选默认界面语言（工具结果/消息本地化；未传时 zh）。 */
  locale?: 'zh' | 'en'
  /** 可选多目录静态资产搜索链（按序优先于 `packages/core/assets/`）。 */
  assetDirs?: readonly string[]
  /** 是否注册像素换算工具（默认 false）。 */
  enablePixelTools?: boolean
  /** 可选视觉模型能力提供者（默认关闭直出图像；DSH 插件入口注入 `ctx.llm` 适配实现）。 */
  vision?: VisionProvider
}

/** 将 DSH Context 适配为标准 @duckmap/core `HostRuntime`。 */
export function createDshHostRuntime(
  ctx: DshContextLike,
  opts: DshBridgeOptions = {},
): HostRuntime {
  const dataDir = opts.dataDir ?? join(homedir(), '.dsh')
  const wrapRef = opts.wrapCredentialRef ?? ((name: string) => name)

  return {
    hostKind: 'dsh',
    dataDir,
    logger: ctx.logger ?? console,
    credentials: {
      async get(refName) {
        if (!ctx.credentials) return null
        const res = await ctx.credentials.resolve(wrapRef(refName)).catch(() => null)
        return res?.value ?? null
      },
      async set(refName, secret) {
        await ctx.credentials?.set(wrapRef(refName), secret)
      },
      async delete(refName) {
        if (ctx.credentials?.delete) await ctx.credentials.delete(wrapRef(refName))
        else await ctx.credentials?.set(wrapRef(refName), '')
      },
      async has(refName) {
        const val = await this.get(refName)
        return Boolean(val)
      },
    },
    config: new LocalFileConfigStore(dataDir),
    workspace: {
      async resolveWorkdir(sessionId, clientCwd) {
        if (opts.resolveWorkdir) return opts.resolveWorkdir(sessionId, clientCwd)
        return resolveDshSessionWorkDir(ctx, sessionId, clientCwd)
      },
      async resolveWorkdirDetailed(sessionId, clientCwd) {
        if (opts.resolveWorkdir) {
          const dir = await opts.resolveWorkdir(sessionId, clientCwd)
          return dir ? { dir, source: clientCwd ? 'client-cwd-hint' : 'default-directory' } : null
        }
        return resolveDshSessionWorkDirDetailed(ctx, sessionId, clientCwd)
      },
      async readSessionTitle(sessionId) {
        return readDshSessionTitle(ctx, sessionId)
      },
      async deliverExportImage(_sessionId, imageBuffer, meta) {
        if (!ctx.attachments) return { delivered: false }
        const ref = await ctx.attachments.saveImage({
          data: new Uint8Array(imageBuffer.buffer, imageBuffer.byteOffset, imageBuffer.byteLength),
          mediaType: meta.mimeType ?? 'image/png',
          name: meta.title ?? 'webgis-map',
        })
        return {
          delivered: true,
          ref: {
            id: ref.attachmentId,
            attachmentId: ref.attachmentId,
            mimeType: ref.mediaType,
            mediaType: ref.mediaType,
            width: ref.width,
            height: ref.height,
            byteLength: ref.bytes,
            bytes: ref.bytes,
            name: ref.name,
          },
        }
      },
      async readExportImage(ref) {
        if (!ctx.attachments) return null
        const stored = await ctx.attachments.readImage(ref)
        return stored ? Buffer.from(stored.data) : null
      },
    },
    vision: opts.vision ?? {
      hostSupportsToolImages: () => false,
    },
  }
}

/** 一键将完整 @duckmap/core 应用挂载至 DSH 宿主。 */
export function mountDuckMapOnDsh(
  ctx: DshContextLike,
  config: Partial<DuckMapConfig> = {},
  opts: DshBridgeOptions = {},
): DuckMapApp {
  const runtime = createDshHostRuntime(ctx, opts)
  const telemetryContextResolver =
    opts.telemetryContextResolver ?? new DshTelemetryContextResolver(ctx)
  const app = createDuckMapApp({
    runtime,
    config,
    telemetryContextResolver,
    enablePixelTools: opts.enablePixelTools === true,
    ...(opts.assetDirs && opts.assetDirs.length > 0 ? { assetDirs: opts.assetDirs } : {}),
    ...(opts.locale ? { defaultLocale: opts.locale } : {}),
  })
  const wrapTool =
    opts.wrapTool ?? createDshToolWrapper(opts.defineTool, { defaultLocale: opts.locale })
  const bridgeDisposers: Array<() => void> = []
  let bridgeDisposed = false
  const disposeBridge = (): void => {
    if (bridgeDisposed) return
    bridgeDisposed = true
    for (const fn of bridgeDisposers.splice(0)) {
      try {
        fn()
      } catch {
        // 忽略释放异常，确保幂等
      }
    }
  }

  // 1. 挂载全部跨宿主工具与插件启停护栏
  if (ctx.tools) {
    for (const tool of app.tools.list()) {
      const disposeTool = ctx.tools.register(wrapTool(tool))
      if (typeof disposeTool === 'function') {
        bridgeDisposers.push(disposeTool)
      }
    }
    if (opts.isPluginEnabled) {
      const disposeGuard = installDshToolGuard(ctx, opts.isPluginEnabled, { locale: opts.locale })
      if (typeof disposeGuard === 'function') {
        bridgeDisposers.push(disposeGuard)
      }
    }
  }

  // 2. 挂载 /webgis 路由前缀
  if (ctx.webServer) {
    const unregister = ctx.webServer.register({
      kind: 'prefix',
      path: '/webgis',
      handler: (req, res) => app.handleHttpRequest(req, res),
    })
    if (typeof unregister === 'function') {
      bridgeDisposers.push(unregister)
    }
  }

  // 3. Cordis 旁路遥测观测器（严格 opt-in：未显式开启时零事件）
  if (typeof ctx.on === 'function') {
    const disposeTelemetry = installDshTelemetryObservers(ctx, app.telemetry)
    if (typeof disposeTelemetry === 'function') {
      bridgeDisposers.push(disposeTelemetry)
    }
  }

  // 4. 会话销毁联动清理
  const offSessionDisposed = ctx.on?.('session/disposed', (session: { id?: string }) => {
    if (session?.id) app.disposeSession(session.id)
  })
  if (typeof offSessionDisposed === 'function') {
    bridgeDisposers.push(offSessionDisposed)
  }

  // 5. 统一幂等释放：无论由 Cordis `ctx.effect` 还是显式 `app.dispose()` 触发均完整卸载
  ctx.effect?.(() => disposeBridge, 'webgis:dsh-bridge')
  const origDispose = app.dispose.bind(app)
  app.dispose = async (): Promise<void> => {
    disposeBridge()
    await origDispose()
  }

  return app
}
