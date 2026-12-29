/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * @duckmap/core 宿主无关运行时契约（HostRuntime）与默认本地/内存实现。
 * 彻底替代原分散在 src/index.ts 与各路由中的 Cordis `ctx`（credentials / settings / attachments / llm / workdir）。
 *
 * 三端实现方式：
 * - adapter-dsh：把 DSH 的 ctx.credentials / ctx.settings / ctx.attachments / ctx.llm 适配到本接口；
 * - adapter-mcp：直接使用本文件提供的 LocalFileConfigStore / LocalCredentialStore + MCP 原生 ImageContent；
 * - apps/studio：Electron 桌面端接入 OS Keychain + 本地项目工作区 + 内置 Copilot 视觉通道。
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { ExportImageRef } from '@duckmap/shared/wire-types'
import type { CoreToolExecContext } from './core-tool.js'
import { writeFileAtomic } from '../fs-atomic.js'
import { isInternalDshDir, type ResolvedWorkDir, type WorkDirSource } from '../host-workdir.js'

export type HostKind = 'dsh' | 'mcp' | 'studio' | 'desktop' | 'standalone'

export interface HostLogger {
  info?(...args: unknown[]): void
  warn?(...args: unknown[]): void
  debug?(...args: unknown[]): void
  error?(...args: unknown[]): void
}

/** 密钥凭据存储（绝不向日志/SQL 历史/前端明文回显）。 */
export interface CredentialStore {
  get(refName: string): Promise<string | null>
  set(refName: string, secret: string): Promise<void>
  delete(refName: string): Promise<void>
  has(refName: string): Promise<boolean>
}

/** 命名空间配置读写（替代 @deepseek-ai/dsh-settings）。 */
export interface ConfigStore {
  get<T>(namespace: string, fallback: T): Promise<T>
  set<T>(namespace: string, value: T): Promise<void>
}

export interface ExportImageMeta {
  title?: string
  width: number
  height: number
  mimeType?: 'image/png' | 'image/jpeg' | 'image/webp'
}

export interface DeliveredExportImage {
  delivered: boolean
  ref?: ExportImageRef
  localPath?: string
}

/** 会话工作区与附件交付桥接（替代 host-workdir.ts 与 ctx.attachments）。 */
export interface WorkspaceBridge {
  /** 解析当前会话工作区目录（保存 .rgis / .duckdb / 导出产物）。 */
  resolveWorkdir(sessionId?: string, clientCwd?: string): Promise<string | null>
  /** 返回带来源诊断信息的工作区目录解析结果。 */
  resolveWorkdirDetailed?(sessionId?: string, clientCwd?: string): Promise<ResolvedWorkDir | null>
  /**
   * 宿主动态绑定会话的当前工作区（如 DSH 桥接插件随 MCP 工具调用注入用户当前工作区）。
   * `sessionId` 为空时更新全局兜底绑定；传 `null` 解除绑定。显式 `clientCwd` 仍优先于该绑定。
   */
  setSessionWorkdir?(sessionId: string | undefined, dir: string | null): void
  /**
   * 可选：绑定会话工作区并显式记录来源（如 `session-explicit` / `mcp-roots`），
   * 使 `resolveWorkdirDetailed` 能准确回报来源；缺省实现可回退到 `setSessionWorkdir`。
   */
  setSessionWorkdirWithSource?(sessionId: string | undefined, dir: string | null, source: WorkDirSource): void
  /** 读取当前会话标题（用于导出工程默认文件名）。 */
  readSessionTitle?(sessionId?: string): Promise<string | null>
  /** 将地图截图或成图交付给当前会话（DSH 写入附件服务；MCP/Studio 落盘或转交会话）。 */
  deliverExportImage(
    sessionId: string | undefined,
    imageBuffer: Buffer,
    meta: ExportImageMeta,
  ): Promise<DeliveredExportImage>
  /** 读取已保存的导出图片二进制（供视觉链分析或下载路由复用）。 */
  readExportImage?(ref: ExportImageRef): Promise<Buffer | null>
}

/** 视觉读图调用参数（供原生适配器与宿主自定义视觉通道透传）。 */
export interface VisionAnalyzeOptions {
  provider?: string
  model?: string
  system?: string
  maxTokens?: number
  signal?: AbortSignal
  ref?: ExportImageRef
}

/** 视觉读图能力（替代 ctx.llm 视觉委派链）。 */
export interface VisionProvider {
  /** 当主对话模型不支持图片时，委派外部/宿主视觉模型解读地图截图。 */
  analyzeImage?(
    imageBase64: string,
    mimeType: string,
    prompt: string,
    opts?: VisionAnalyzeOptions,
  ): Promise<string>
  /**
   * 可选的宿主原生流式/直连视觉委派（如 DSH `ctx.llm.stream` 直接消费图片附件引用，无需重复编码）。
   * 若实现该方法，`vision-chain` 优先走此通道，否则回退 `analyzeImage`。
   */
  analyzeImageWithProvider?(
    provider: string,
    model: string,
    ref: ExportImageRef,
    prompt: string,
    opts?: Omit<VisionAnalyzeOptions, 'provider' | 'model' | 'ref'>,
  ): Promise<string>
  /** 当前宿主主模型本身是否支持接收工具返回的图片内容（支持异步探测；MCP 下通常为 true）。 */
  hostSupportsToolImages(sessionId?: string, exec?: CoreToolExecContext): boolean | Promise<boolean>
}

/** @duckmap/core 唯一依赖的宿主运行时契约。 */
export interface HostRuntime {
  readonly hostKind: HostKind
  /** 全局插件/应用数据目录（默认 ~/.duckmap；DSH 适配层可兼容历史目录）。 */
  readonly dataDir: string
  readonly logger: HostLogger
  readonly credentials: CredentialStore
  readonly config: ConfigStore
  readonly workspace: WorkspaceBridge
  readonly vision: VisionProvider
  /** 通知前端打开或聚焦地图画布（DSH 切 Web地图模式；MCP 自动唤起浏览器）。 */
  onActivateMapSurface?(sessionId?: string): void
}

/** 内存凭据存储（供单元测试与无持久化场景使用）。 */
export class MemoryCredentialStore implements CredentialStore {
  private readonly secrets = new Map<string, string>()

  async get(refName: string): Promise<string | null> {
    return this.secrets.get(refName) ?? null
  }

  async set(refName: string, secret: string): Promise<void> {
    this.secrets.set(refName, secret)
  }

  async delete(refName: string): Promise<void> {
    this.secrets.delete(refName)
  }

  async has(refName: string): Promise<boolean> {
    return this.secrets.has(refName)
  }
}

/** 本地 JSON 文件配置存储（供 MCP / Studio / 独立服务复用）。 */
export class LocalFileConfigStore implements ConfigStore {
  constructor(private readonly baseDir: string) {}

  private fileFor(namespace: string): string {
    const safe = namespace.replace(/[^a-zA-Z0-9._-]/g, '_')
    return join(this.baseDir, 'config', `${safe}.json`)
  }

  async get<T>(namespace: string, fallback: T): Promise<T> {
    try {
      const raw = await readFile(this.fileFor(namespace), 'utf8')
      return JSON.parse(raw) as T
    } catch {
      return fallback
    }
  }

  async set<T>(namespace: string, value: T): Promise<void> {
    const path = this.fileFor(namespace)
    await writeFileAtomic(path, JSON.stringify(value, null, 2))
  }
}

/** 构造用于单测与独立本地服务的默认 HostRuntime。 */
export function createStandaloneRuntime(opts: {
  hostKind?: HostKind
  dataDir?: string
  workdir?: string | null
  logger?: HostLogger
  credentials?: CredentialStore
  config?: ConfigStore
  vision?: VisionProvider
  onActivateMapSurface?: (sessionId?: string) => void
} = {}): HostRuntime {
  const dataDir = opts.dataDir ?? join(homedir(), '.duckmap')
  const fixedWorkdir = opts.workdir === undefined ? process.cwd() : opts.workdir
  const imageStore = new Map<string, Buffer>()
  const sessionWorkdirs = new Map<string, string>()
  const sessionWorkdirSources = new Map<string, WorkDirSource>()
  let boundWorkdir: string | null = null
  let boundWorkdirSource: WorkDirSource = 'host-session-workdir'
  let imgSeq = 0

  const normalizeBoundWorkdir = (dir: string | null | undefined): string | null => {
    const trimmed = dir?.trim()
    if (!trimmed) return null
    if (!isAbsolute(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) return null
    if (isInternalDshDir(trimmed)) return null
    return trimmed
  }
  const applySessionWorkdir = (
    sessionId: string | undefined,
    dir: string | null,
    source: WorkDirSource,
  ): void => {
    const sid = sessionId?.trim()
    if (dir === null) {
      if (sid) {
        sessionWorkdirs.delete(sid)
        sessionWorkdirSources.delete(sid)
      } else {
        boundWorkdir = null
        boundWorkdirSource = 'host-session-workdir'
      }
      return
    }
    const clean = normalizeBoundWorkdir(dir)
    if (!clean) return
    if (sid) {
      sessionWorkdirs.set(sid, clean)
      sessionWorkdirSources.set(sid, source)
    } else {
      boundWorkdir = clean
      boundWorkdirSource = source
    }
  }

  return {
    hostKind: opts.hostKind ?? 'standalone',
    dataDir,
    logger: opts.logger ?? {
      info: (...a) => console.info(...a),
      warn: (...a) => console.warn(...a),
      debug: (...a) => console.debug(...a),
      error: (...a) => console.error(...a),
    },
    credentials: opts.credentials ?? new MemoryCredentialStore(),
    config: opts.config ?? new LocalFileConfigStore(dataDir),
    workspace: {
      setSessionWorkdir(sessionId, dir) {
        applySessionWorkdir(sessionId, dir, 'host-session-workdir')
      },
      setSessionWorkdirWithSource(sessionId, dir, source) {
        applySessionWorkdir(sessionId, dir, source)
      },
      async resolveWorkdir(sessionId, clientCwd) {
        const clientHint = normalizeBoundWorkdir(clientCwd)
        if (clientHint) return clientHint
        const sid = sessionId?.trim()
        const perSession = sid ? sessionWorkdirs.get(sid) : undefined
        if (perSession) return perSession
        if (boundWorkdir) return boundWorkdir
        return fixedWorkdir
      },
      async resolveWorkdirDetailed(sessionId, clientCwd) {
        const clientHint = normalizeBoundWorkdir(clientCwd)
        if (clientHint) {
          return { dir: clientHint, source: 'client-cwd-hint' }
        }
        const sid = sessionId?.trim()
        const perSession = sid ? sessionWorkdirs.get(sid) : undefined
        if (perSession) {
          return { dir: perSession, source: sessionWorkdirSources.get(sid!) ?? 'host-session-workdir' }
        }
        if (boundWorkdir) return { dir: boundWorkdir, source: boundWorkdirSource }
        return fixedWorkdir ? { dir: fixedWorkdir, source: 'default-directory' } : null
      },
      async readSessionTitle() {
        return null
      },
      async deliverExportImage(_sessionId, imageBuffer, meta) {
        const id = `img_${Date.now().toString(36)}_${++imgSeq}`
        const mimeType = meta.mimeType ?? 'image/png'
        imageStore.set(id, imageBuffer)
        return {
          delivered: true,
          ref: {
            id,
            attachmentId: id,
            mimeType,
            mediaType: mimeType,
            width: meta.width,
            height: meta.height,
            byteLength: imageBuffer.byteLength,
            bytes: imageBuffer.byteLength,
            name: meta.title,
          },
        }
      },
      async readExportImage(ref) {
        const key = ref.id ?? ref.attachmentId
        return key ? (imageStore.get(key) ?? null) : null
      },
    },
    vision: opts.vision ?? {
      hostSupportsToolImages: () => true,
    },
    onActivateMapSurface: opts.onActivateMapSurface,
  }
}
