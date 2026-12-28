/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 中性本地插件管理器（PluginManager）：
 * - 管理 `<dataDir>/plugins/` 不可变版本目录与原子 `registry.json`（0700/0600）；
 * - 安全校验并解压标准 `.tgz` 插件包（纯 Node 内置 zlib + POSIX TAR 解析，严防路径穿越与符号链接逃逸）；
 * - 统一调度插件 `init()` 状态机（ready / activation_required / degraded / disabled / error）；
 * - 未激活或已停用插件的业务 HTTP 路由与 MCP 工具严格拦截，仅放行插件自备公共/激活路由；
 * - 激活状态切换、首次安装与停用零重启即时热生效；覆盖升级与彻底卸载标记 `needsRestart`；
 * - 兼容 `DUCKMAP_EXTENSIONS` 同 ID 覆写（开发调试），支持安全静态托管 `/webgis/ext-ui/:id/*`。
 */
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, extname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { writeFileAtomic } from '../fs-atomic.js'
import * as extHelpers from '../ext-helpers.js'
import { jsonError } from '../http-utils.js'
import type { CoreToolSpec } from './core-tool.js'
import type {
  DuckMapCoreInitContext,
  DuckMapExtension,
  DuckMapPluginManifest,
  ExtensionAccessMode,
  ExtensionInitResult,
  ExtensionLifecycleContext,
  ExtensionLocalizedText,
  ExtensionMenuEntrySpec,
  ExtensionRegistry,
  ExtensionStatusCode,
  ExtensionStatusMessage,
} from './extension.js'
import type { HostRuntime } from './host-runtime.js'
import { loadExtensionModule } from './load-extensions.js'
import type { CoreRouteApi, RouteDef } from './route-types.js'
import type { DuckToolDef } from './tool-def.js'

export const PLUGIN_MANIFEST_FILENAME = 'duckmap-plugin.json'
export const PLUGIN_API_VERSION = 1
export const PLUGIN_MAX_TGZ_BYTES = 50 * 1024 * 1024
export const PLUGIN_MAX_EXTRACTED_BYTES = 120 * 1024 * 1024
export const PLUGIN_MAX_FILES = 2000

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i

const ASSET_MIME_BY_EXT: Record<string, string> = {
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
}

export interface InstalledPluginDiskEntry {
  id: string
  version: string
  installDir: string
  enabled: boolean
  sha256: string
  installedAt: number
  manifest: DuckMapPluginManifest
}

interface PluginDiskRegistry {
  version: 1
  plugins: Record<string, InstalledPluginDiskEntry>
}

export type ManagedPluginSource = 'installed' | 'env-override' | 'inline'

export interface ManagedPluginSummary {
  id: string
  version: string
  name: ExtensionLocalizedText
  description?: ExtensionLocalizedText
  author?: string
  homepage?: string
  accessMode: ExtensionAccessMode
  permissions: string[]
  source: ManagedPluginSource
  enabled: boolean
  status: ExtensionStatusCode
  message?: ExtensionStatusMessage
  badgeText?: string
  menuEntries: ExtensionMenuEntrySpec[]
  activationSlotId?: string
  frontendEntryUrl?: string
  needsRestart: boolean
  sha256?: string
  installedAt?: number
}

interface InternalPluginRecord {
  id: string
  version: string
  manifest: DuckMapPluginManifest
  source: ManagedPluginSource
  installDir?: string
  /**
   * 当前进程内已加载后端所对应的版本目录（覆盖升级后保持指向旧版本目录，重启后才切换）。
   * Install dir of the version whose backend is actually loaded in this process (stays on the old dir after an overwrite upgrade until restart).
   */
  activeInstallDir?: string
  /** 当前进程内已加载版本对应的前端入口（与 activeInstallDir 配套，确保重启前前端资源与内存后端同版本）。 */
  activeFrontendEntry?: string
  sha256?: string
  installedAt?: number
  enabled: boolean
  status: ExtensionStatusCode
  message?: ExtensionStatusMessage
  badgeText?: string
  menuEntries: ExtensionMenuEntrySpec[]
  activationSlotId?: string
  needsRestart: boolean
  extension?: DuckMapExtension
  publicRoutes: RouteDef[]
  businessRoutes: RouteDef[]
  registeredToolNames: string[]
  rawTools: Array<DuckToolDef | CoreToolSpec>
  loadedInProcess: boolean
}

export class PluginManagerError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = 'PluginManagerError'
    this.code = code
    this.status = status
  }
}

export interface PluginManagerDeps {
  readonly dataDir: string
  readonly runtime: HostRuntime
  readonly extensions: ExtensionRegistry
  readonly routeApi: CoreRouteApi
  readonly initContext: DuckMapCoreInitContext
  readonly registerTool: (tool: DuckToolDef | CoreToolSpec) => string | null
  readonly unregisterTool: (name: string) => void
  readonly isAirGapped: () => boolean
}

export interface ExtractedTarEntry {
  path: string
  data: Buffer
}

/** 安全解析 POSIX/USTAR tar 字节流：禁止绝对路径、`..` 穿越、符号链接/硬链接与超限炸弹。 */
export function parseSafeTarBuffer(tarBuf: Buffer): ExtractedTarEntry[] {
  const entries: ExtractedTarEntry[] = []
  let offset = 0
  let totalBytes = 0
  let nextLongPath: string | null = null

  const readCString = (start: number, length: number): string => {
    const slice = tarBuf.subarray(start, start + length)
    const nul = slice.indexOf(0)
    return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8')
  }

  const parseOctal = (start: number, length: number): number => {
    const raw = readCString(start, length).trim()
    if (!raw) return 0
    const parsed = parseInt(raw, 8)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
  }

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    let allZero = true
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break

    const namePart = readCString(offset, 100)
    const size = parseOctal(offset + 124, 12)
    const typeFlag = String.fromCharCode(header[156] || 0)
    const prefixPart = readCString(offset + 345, 155)
    offset += 512

    if (offset + size > tarBuf.length) {
      throw new PluginManagerError('INVALID_ARCHIVE', '插件压缩包数据不完整或已损坏', 400)
    }
    const content = Buffer.from(tarBuf.subarray(offset, offset + size))
    const padded = Math.ceil(size / 512) * 512
    offset += padded

    // GNU LongLink filename ('L')
    if (typeFlag === 'L') {
      nextLongPath = content.toString('utf8').replace(/\0+$/, '')
      continue
    }
    // PAX extended header ('x' / 'g')
    if (typeFlag === 'x' || typeFlag === 'g') {
      const paxText = content.toString('utf8')
      const m = /\d+ path=([^\n]+)\n/.exec(paxText)
      if (m?.[1]) nextLongPath = m[1]
      continue
    }
    // Reject symlinks ('2') and hardlinks ('1') unconditionally to block symlink escape
    if (typeFlag === '1' || typeFlag === '2') {
      throw new PluginManagerError('UNSAFE_ARCHIVE_LINK', '出于安全限制，插件包不允许包含符号链接或硬链接', 400)
    }
    // Skip directories ('5')
    if (typeFlag === '5') {
      nextLongPath = null
      continue
    }
    // Only regular files ('0' or '\0')
    if (typeFlag !== '0' && typeFlag !== '\0') {
      nextLongPath = null
      continue
    }

    const rawPath = (nextLongPath ?? (prefixPart ? `${prefixPart}/${namePart}` : namePart)).replace(/\\/g, '/')
    nextLongPath = null

    if (!rawPath || rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
      throw new PluginManagerError('UNSAFE_ARCHIVE_PATH', `插件包包含非法绝对路径：${rawPath}`, 400)
    }
    const cleaned = rawPath.replace(/^\.\//, '')
    const parts = cleaned.split('/').filter(Boolean)
    if (parts.length === 0 || parts.some((p) => p === '..' || p === '.')) {
      throw new PluginManagerError('UNSAFE_ARCHIVE_PATH', `插件包包含非法路径穿越片段：${rawPath}`, 400)
    }

    if (entries.length >= PLUGIN_MAX_FILES) {
      throw new PluginManagerError('ARCHIVE_TOO_MANY_FILES', '插件包内文件数量超出安全上限', 400)
    }
    totalBytes += content.byteLength
    if (totalBytes > PLUGIN_MAX_EXTRACTED_BYTES) {
      throw new PluginManagerError('ARCHIVE_TOO_LARGE', '插件包解压后体积超出安全上限', 400)
    }
    entries.push({ path: parts.join('/'), data: content })
  }

  // 若所有条目共享同一个顶层目录（如 npm pack 常见的 `package/`），自动剥离该顶层目录
  if (entries.length > 0) {
    const firstRoot = entries[0]!.path.split('/')[0]
    const hasTopLevelManifest = entries.some((e) => e.path === PLUGIN_MANIFEST_FILENAME)
    if (
      !hasTopLevelManifest
      && firstRoot
      && entries.every((e) => e.path.startsWith(`${firstRoot}/`))
    ) {
      return entries.map((e) => ({
        path: e.path.slice(firstRoot.length + 1),
        data: e.data,
      }))
    }
  }
  return entries
}

function normalizeSafeRelEntry(rel: unknown, fieldName: string): string | undefined {
  if (rel === undefined || rel === null || rel === '') return undefined
  if (typeof rel !== 'string') {
    throw new PluginManagerError('INVALID_MANIFEST', `清单字段 ${fieldName} 必须是字符串`, 400)
  }
  const clean = rel.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!clean || isAbsolute(clean) || clean.split('/').some((p) => p === '..')) {
    throw new PluginManagerError('INVALID_MANIFEST', `清单字段 ${fieldName} 包含非法路径：${rel}`, 400)
  }
  return clean
}

export function validatePluginManifest(raw: unknown): DuckMapPluginManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PluginManagerError('INVALID_MANIFEST', 'duckmap-plugin.json 必须是合法 JSON 对象', 400)
  }
  const obj = raw as Record<string, unknown>
  if (obj.manifestVersion !== 1) {
    throw new PluginManagerError('INVALID_MANIFEST', `不支持的插件清单版本：${String(obj.manifestVersion)}`, 400)
  }
  const id = typeof obj.id === 'string' ? obj.id.trim() : ''
  if (!PLUGIN_ID_RE.test(id)) {
    throw new PluginManagerError('INVALID_MANIFEST', `插件 id 非法（仅允许字母/数字/._-）：${id}`, 400)
  }
  const version = typeof obj.version === 'string' ? obj.version.trim() : ''
  if (!version || version.length > 64 || /[\\/\s]/.test(version)) {
    throw new PluginManagerError('INVALID_MANIFEST', `插件 version 非法：${version}`, 400)
  }
  const compat = obj.compatibility && typeof obj.compatibility === 'object'
    ? (obj.compatibility as Record<string, unknown>)
    : undefined
  if (compat?.apiVersion !== undefined && compat.apiVersion !== PLUGIN_API_VERSION) {
    throw new PluginManagerError(
      'INCOMPATIBLE_API_VERSION',
      `插件要求 apiVersion=${String(compat.apiVersion)}，当前宿主支持 apiVersion=${PLUGIN_API_VERSION}`,
      400,
    )
  }
  const nameRaw = obj.name
  let name: ExtensionLocalizedText
  if (typeof nameRaw === 'string' && nameRaw.trim()) {
    name = nameRaw.trim()
  } else if (
    nameRaw && typeof nameRaw === 'object'
    && typeof (nameRaw as Record<string, unknown>).zh === 'string'
    && typeof (nameRaw as Record<string, unknown>).en === 'string'
  ) {
    name = {
      zh: ((nameRaw as Record<string, unknown>).zh as string).trim(),
      en: ((nameRaw as Record<string, unknown>).en as string).trim(),
    }
  } else {
    name = id
  }
  const descRaw = obj.description
  let description: ExtensionLocalizedText | undefined
  if (typeof descRaw === 'string' && descRaw.trim()) {
    description = descRaw.trim()
  } else if (
    descRaw && typeof descRaw === 'object'
    && typeof (descRaw as Record<string, unknown>).zh === 'string'
    && typeof (descRaw as Record<string, unknown>).en === 'string'
  ) {
    description = {
      zh: ((descRaw as Record<string, unknown>).zh as string).trim(),
      en: ((descRaw as Record<string, unknown>).en as string).trim(),
    }
  }

  const accessMode: ExtensionAccessMode = obj.accessMode === 'licensed' ? 'licensed' : 'free'
  const entriesObj = obj.entries && typeof obj.entries === 'object'
    ? (obj.entries as Record<string, unknown>)
    : {}
  const backend = normalizeSafeRelEntry(entriesObj.backend, 'entries.backend')
  const frontend = normalizeSafeRelEntry(entriesObj.frontend, 'entries.frontend')
  const permissions = Array.isArray(obj.permissions)
    ? obj.permissions.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
    : []

  const uiObj = obj.ui && typeof obj.ui === 'object' ? (obj.ui as Record<string, unknown>) : undefined
  const menuEntries: ExtensionMenuEntrySpec[] = []
  if (Array.isArray(uiObj?.menuEntries)) {
    for (const item of uiObj.menuEntries) {
      if (!item || typeof item !== 'object') continue
      const m = item as Record<string, unknown>
      if (typeof m.id !== 'string' || !m.id.trim() || typeof m.slotId !== 'string' || !m.slotId.trim()) continue
      const lbl = m.label
      let label: ExtensionLocalizedText = m.id.trim()
      if (typeof lbl === 'string' && lbl.trim()) label = lbl.trim()
      else if (
        lbl && typeof lbl === 'object'
        && typeof (lbl as Record<string, unknown>).zh === 'string'
        && typeof (lbl as Record<string, unknown>).en === 'string'
      ) {
        label = {
          zh: ((lbl as Record<string, unknown>).zh as string).trim(),
          en: ((lbl as Record<string, unknown>).en as string).trim(),
        }
      }
      menuEntries.push({
        id: m.id.trim(),
        slotId: m.slotId.trim(),
        label,
        ...(typeof m.order === 'number' && Number.isFinite(m.order) ? { order: m.order } : {}),
      })
    }
  }
  const activationSlotId = typeof uiObj?.activationSlotId === 'string' && uiObj.activationSlotId.trim()
    ? uiObj.activationSlotId.trim()
    : undefined

  return {
    manifestVersion: 1,
    id,
    version,
    name,
    ...(description ? { description } : {}),
    ...(typeof obj.author === 'string' && obj.author.trim() ? { author: obj.author.trim() } : {}),
    ...(typeof obj.homepage === 'string' && obj.homepage.trim() ? { homepage: obj.homepage.trim() } : {}),
    accessMode,
    ...(compat
      ? {
          compatibility: {
            ...(typeof compat.coreVersion === 'string' ? { coreVersion: compat.coreVersion } : {}),
            ...(typeof compat.apiVersion === 'number' ? { apiVersion: compat.apiVersion } : {}),
          },
        }
      : {}),
    entries: {
      ...(backend ? { backend } : {}),
      ...(frontend ? { frontend } : {}),
    },
    permissions,
    ...(menuEntries.length > 0 || activationSlotId
      ? {
          ui: {
            ...(menuEntries.length > 0 ? { menuEntries } : {}),
            ...(activationSlotId ? { activationSlotId } : {}),
          },
        }
      : {}),
  }
}

export class PluginManager {
  private readonly deps: PluginManagerDeps
  private readonly pluginsRoot: string
  private readonly pluginsDataRoot: string
  private readonly registryFile: string
  private readonly records = new Map<string, InternalPluginRecord>()
  private readonly listeners = new Set<() => void>()
  private initialized = false
  private initPromise: Promise<void> | null = null

  constructor(deps: PluginManagerDeps) {
    this.deps = deps
    this.pluginsRoot = join(deps.dataDir, 'plugins')
    this.pluginsDataRoot = join(deps.dataDir, 'plugins-data')
    this.registryFile = join(this.pluginsRoot, 'registry.json')
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitChange(): void {
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        // listener failure must never break plugin manager
      }
    }
  }

  private async readDiskRegistry(): Promise<PluginDiskRegistry> {
    if (!existsSync(this.registryFile)) {
      return { version: 1, plugins: {} }
    }
    try {
      const raw = await readFile(this.registryFile, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PluginDiskRegistry>
      if (parsed && typeof parsed === 'object' && parsed.plugins && typeof parsed.plugins === 'object') {
        return { version: 1, plugins: { ...parsed.plugins } }
      }
    } catch {
      // fall back to empty registry on corrupt file
    }
    return { version: 1, plugins: {} }
  }

  private async writeDiskRegistry(reg: PluginDiskRegistry): Promise<void> {
    await mkdir(this.pluginsRoot, { recursive: true, mode: 0o700 })
    await writeFileAtomic(this.registryFile, JSON.stringify(reg, null, 2))
    await chmod(this.registryFile, 0o600).catch(() => {})
  }

  private manifestFromExtension(ext: DuckMapExtension): DuckMapPluginManifest {
    const partial = ext.manifest ?? {}
    return {
      manifestVersion: 1,
      id: ext.id,
      version: ext.version,
      name: partial.name ?? ext.id,
      ...(partial.description ? { description: partial.description } : {}),
      ...(partial.author ? { author: partial.author } : {}),
      ...(partial.homepage ? { homepage: partial.homepage } : {}),
      accessMode: partial.accessMode ?? 'free',
      permissions: partial.permissions ?? [],
      ...(partial.entries ? { entries: partial.entries } : {}),
      ...(partial.ui ? { ui: partial.ui } : {}),
    }
  }

  /** 注册由宿主直接传入或通过 DUCKMAP_EXTENSIONS 环境变量挂载的扩展（同 ID 覆写已安装版本）。 */
  registerInlineExtension(ext: DuckMapExtension, source: 'inline' | 'env-override' = 'inline'): void {
    const existing = this.records.get(ext.id)
    if (existing) {
      this.detachBusinessTools(existing)
      this.deps.extensions.unregister(ext.id)
    }
    const manifest = this.manifestFromExtension(ext)
    const rec: InternalPluginRecord = {
      id: ext.id,
      version: ext.version,
      manifest,
      source,
      enabled: true,
      status: 'ready',
      menuEntries: manifest.ui?.menuEntries ? [...manifest.ui.menuEntries] : [],
      activationSlotId: manifest.ui?.activationSlotId,
      needsRestart: false,
      extension: ext,
      publicRoutes: [],
      businessRoutes: [],
      registeredToolNames: [],
      rawTools: [],
      loadedInProcess: true,
    }
    this.records.set(ext.id, rec)
    this.attachExtensionArtifacts(rec)
  }

  private attachExtensionArtifacts(rec: InternalPluginRecord): void {
    const ext = rec.extension
    if (!ext) return
    if (!this.deps.extensions.get(ext.id)) {
      this.deps.extensions.register(ext)
    }
    rec.publicRoutes = ext.registerPublicRoutes?.(this.deps.routeApi) ?? []
    rec.businessRoutes = ext.registerRoutes?.(this.deps.routeApi) ?? []
    rec.rawTools = ext.registerTools?.(this.deps.initContext) ?? []
    if (this.isBusinessActive(rec.id)) {
      this.attachBusinessTools(rec)
    }
  }

  private attachBusinessTools(rec: InternalPluginRecord): void {
    if (rec.registeredToolNames.length > 0 || rec.rawTools.length === 0) return
    for (const tool of rec.rawTools) {
      const name = this.deps.registerTool(tool)
      if (name) rec.registeredToolNames.push(name)
    }
  }

  private detachBusinessTools(rec: InternalPluginRecord): void {
    for (const name of rec.registeredToolNames) {
      this.deps.unregisterTool(name)
    }
    rec.registeredToolNames = []
  }

  private buildLifecycleContext(rec: InternalPluginRecord): ExtensionLifecycleContext {
    const pluginDataDir = join(this.pluginsDataRoot, rec.id)
    return {
      ...this.deps.initContext,
      pluginDataDir,
      refreshStatus: async () => this.runPluginInit(rec),
      isAirGapped: () => this.deps.isAirGapped(),
    }
  }

  private async runPluginInit(rec: InternalPluginRecord): Promise<ExtensionInitResult> {
    if (!rec.enabled) {
      rec.status = 'disabled'
      this.detachBusinessTools(rec)
      this.emitChange()
      return { status: 'disabled' }
    }
    const ext = rec.extension
    if (!ext) {
      // 纯前端插件无后端模块时默认 ready
      rec.status = 'ready'
      rec.message = undefined
      this.emitChange()
      return { status: 'ready' }
    }
    if (!ext.init) {
      rec.status = 'ready'
      rec.message = undefined
      this.attachBusinessTools(rec)
      this.emitChange()
      return { status: 'ready' }
    }
    try {
      await mkdir(join(this.pluginsDataRoot, rec.id), { recursive: true, mode: 0o700 })
      const res = await ext.init(this.buildLifecycleContext(rec))
      rec.status = res.status
      rec.message = res.message
      rec.badgeText = res.badgeText
      if (res.menuEntries) rec.menuEntries = [...res.menuEntries]
      if (res.activationSlotId !== undefined) rec.activationSlotId = res.activationSlotId
      if (this.isBusinessActive(rec.id)) {
        this.attachBusinessTools(rec)
      } else if (rec.source !== 'inline') {
        this.detachBusinessTools(rec)
      }
      this.emitChange()
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      rec.status = 'error'
      rec.message = {
        level: 'error',
        title: 'Plugin initialization failed',
        detail: msg,
        actionKind: 'retry',
        actionLabel: 'Retry',
      }
      this.detachBusinessTools(rec)
      this.emitChange()
      return { status: 'error', message: rec.message }
    }
  }

  private async loadBackendFromInstallDir(rec: InternalPluginRecord): Promise<void> {
    const backendRel = rec.manifest.entries?.backend
    if (!backendRel || !rec.installDir) return
    const backendPath = resolve(rec.installDir, backendRel)
    const rel = relative(rec.installDir, backendPath)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new PluginManagerError('UNSAFE_BACKEND_ENTRY', '插件后端入口越界', 400)
    }
    if (!existsSync(backendPath)) {
      throw new PluginManagerError('MISSING_BACKEND_ENTRY', `未找到插件后端入口：${backendRel}`, 400)
    }
    // 向动态加载的本地插件暴露宿主核心辅助函数（共享单一 DuckDB 实例，无需在插件目录重复携带 node_modules）
    ;(globalThis as unknown as { __DUCKMAP_CORE_SDK__?: { apiVersion: 1; extHelpers: typeof extHelpers } }).__DUCKMAP_CORE_SDK__ = {
      apiVersion: 1,
      extHelpers,
    }
    const ext = await loadExtensionModule(backendPath)
    rec.extension = ext
    rec.loadedInProcess = true
    rec.activeInstallDir = rec.installDir
    rec.activeFrontendEntry = rec.manifest.entries?.frontend
    this.attachExtensionArtifacts(rec)
  }

  /** 启动时加载磁盘已安装插件并对所有插件（含内联/环境变量覆写）执行 init() 状态自检。 */
  async initAll(): Promise<void> {
    if (this.initialized) return
    if (this.initPromise) return this.initPromise
    this.initPromise = (async () => {
      const diskReg = await this.readDiskRegistry()
      for (const entry of Object.values(diskReg.plugins)) {
        // 若同 ID 已被环境变量 / 内联覆写，保留覆写来源优先
        if (this.records.has(entry.id)) {
          const existing = this.records.get(entry.id)!
          existing.source = 'env-override'
          continue
        }
        const rec: InternalPluginRecord = {
          id: entry.id,
          version: entry.version,
          manifest: entry.manifest,
          source: 'installed',
          installDir: entry.installDir,
          sha256: entry.sha256,
          installedAt: entry.installedAt,
          enabled: entry.enabled,
          status: entry.enabled ? 'ready' : 'disabled',
          menuEntries: entry.manifest.ui?.menuEntries ? [...entry.manifest.ui.menuEntries] : [],
          activationSlotId: entry.manifest.ui?.activationSlotId,
          needsRestart: false,
          publicRoutes: [],
          businessRoutes: [],
          registeredToolNames: [],
          rawTools: [],
          loadedInProcess: false,
        }
        this.records.set(entry.id, rec)
        if (rec.enabled) {
          try {
            await this.loadBackendFromInstallDir(rec)
          } catch (err) {
            rec.status = 'error'
            rec.message = {
              level: 'error',
              title: 'Failed to load plugin backend',
              detail: err instanceof Error ? err.message : String(err),
              actionKind: 'retry',
            }
          }
        }
      }

      for (const rec of this.records.values()) {
        if (rec.status === 'error') continue
        await this.runPluginInit(rec)
      }
      this.initialized = true
      this.emitChange()
    })()
    return this.initPromise
  }

  isBusinessActive(id: string): boolean {
    const rec = this.records.get(id)
    if (!rec || !rec.enabled) return false
    return rec.status === 'ready' || rec.status === 'degraded'
  }

  /** 安装本地 `.tgz` 插件包：首次安装零重启即时热加载；覆盖升级同已加载 ID 写入新版本目录并标记 needsRestart。 */
  async installFromTgzBuffer(tgzBuffer: Buffer): Promise<ManagedPluginSummary> {
    if (!Buffer.isBuffer(tgzBuffer) || tgzBuffer.byteLength === 0) {
      throw new PluginManagerError('EMPTY_ARCHIVE', '上传的插件包为空', 400)
    }
    if (tgzBuffer.byteLength > PLUGIN_MAX_TGZ_BYTES) {
      throw new PluginManagerError('ARCHIVE_TOO_LARGE', '插件包大小超过 50MB 上限', 413)
    }
    let tarBuf: Buffer
    try {
      tarBuf = gunzipSync(tgzBuffer)
    } catch {
      throw new PluginManagerError('INVALID_GZIP', '无法解压插件包（需要有效的 .tgz / .tar.gz 文件）', 400)
    }
    const entries = parseSafeTarBuffer(tarBuf)
    const manifestEntry = entries.find((e) => e.path === PLUGIN_MANIFEST_FILENAME)
    if (!manifestEntry) {
      throw new PluginManagerError('MISSING_MANIFEST', `插件包根目录缺少 ${PLUGIN_MANIFEST_FILENAME}`, 400)
    }
    let manifestJson: unknown
    try {
      manifestJson = JSON.parse(manifestEntry.data.toString('utf8'))
    } catch {
      throw new PluginManagerError('INVALID_MANIFEST', `${PLUGIN_MANIFEST_FILENAME} 不是合法 JSON`, 400)
    }
    const manifest = validatePluginManifest(manifestJson)

    const sha256 = createHash('sha256').update(tgzBuffer).digest('hex')
    const installDir = join(this.pluginsRoot, manifest.id, `${manifest.version}-${sha256.slice(0, 8)}`)
    await mkdir(installDir, { recursive: true, mode: 0o700 })
    for (const file of entries) {
      const dest = resolve(installDir, file.path)
      const rel = relative(installDir, dest)
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new PluginManagerError('UNSAFE_ARCHIVE_PATH', `解压路径越界：${file.path}`, 400)
      }
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, file.data)
    }

    const installedAt = Date.now()
    const diskEntry: InstalledPluginDiskEntry = {
      id: manifest.id,
      version: manifest.version,
      installDir,
      enabled: true,
      sha256,
      installedAt,
      manifest,
    }
    const diskReg = await this.readDiskRegistry()
    diskReg.plugins[manifest.id] = diskEntry
    await this.writeDiskRegistry(diskReg)

    const existing = this.records.get(manifest.id)
    if (existing && existing.loadedInProcess) {
      // 同 ID 覆盖升级：Node ESM 无法真正释放旧模块内存引用，先停用旧业务入口并标记重启生效。
      // 重启前必须把可访问的前端静态资源固定在进程内已加载后端的旧版本目录，避免新版前端调用旧版后端路由造成版本撕裂。
      if (!existing.activeInstallDir && existing.installDir) {
        existing.activeInstallDir = existing.installDir
      }
      if (existing.activeFrontendEntry === undefined) {
        existing.activeFrontendEntry = existing.manifest.entries?.frontend
      }
      this.detachBusinessTools(existing)
      existing.version = manifest.version
      existing.manifest = manifest
      existing.installDir = installDir
      existing.sha256 = sha256
      existing.installedAt = installedAt
      existing.needsRestart = true
      existing.status = 'degraded'
      existing.message = {
        level: 'info',
        title: `Updated to v${manifest.version}`,
        detail: 'Restart DuckMap service to load the new plugin version.',
      }
      this.emitChange()
      return this.toSummary(existing)
    }

    const rec: InternalPluginRecord = {
      id: manifest.id,
      version: manifest.version,
      manifest,
      source: 'installed',
      installDir,
      sha256,
      installedAt,
      enabled: true,
      status: 'ready',
      menuEntries: manifest.ui?.menuEntries ? [...manifest.ui.menuEntries] : [],
      activationSlotId: manifest.ui?.activationSlotId,
      needsRestart: false,
      publicRoutes: [],
      businessRoutes: [],
      registeredToolNames: [],
      rawTools: [],
      loadedInProcess: false,
    }
    this.records.set(manifest.id, rec)
    try {
      await this.loadBackendFromInstallDir(rec)
      await this.runPluginInit(rec)
    } catch (err) {
      rec.status = 'error'
      rec.message = {
        level: 'error',
        title: 'Failed to initialize installed plugin',
        detail: err instanceof Error ? err.message : String(err),
        actionKind: 'retry',
      }
      this.emitChange()
    }
    return this.toSummary(rec)
  }

  async installFromFilePath(filePath: string): Promise<ManagedPluginSummary> {
    const abs = resolve(filePath.trim())
    if (!existsSync(abs)) {
      throw new PluginManagerError('FILE_NOT_FOUND', `找不到插件包文件：${abs}`, 404)
    }
    const buf = await readFile(abs)
    return this.installFromTgzBuffer(buf)
  }

  async enable(id: string): Promise<ManagedPluginSummary> {
    const rec = this.records.get(id)
    if (!rec) throw new PluginManagerError('PLUGIN_NOT_FOUND', `未找到插件：${id}`, 404)
    rec.enabled = true
    const diskReg = await this.readDiskRegistry()
    if (diskReg.plugins[id]) {
      diskReg.plugins[id]!.enabled = true
      await this.writeDiskRegistry(diskReg)
    }
    if (!rec.loadedInProcess && rec.manifest.entries?.backend && rec.installDir) {
      await this.loadBackendFromInstallDir(rec)
    }
    await this.runPluginInit(rec)
    return this.toSummary(rec)
  }

  async disable(id: string): Promise<ManagedPluginSummary> {
    const rec = this.records.get(id)
    if (!rec) throw new PluginManagerError('PLUGIN_NOT_FOUND', `未找到插件：${id}`, 404)
    rec.enabled = false
    rec.status = 'disabled'
    this.detachBusinessTools(rec)
    const diskReg = await this.readDiskRegistry()
    if (diskReg.plugins[id]) {
      diskReg.plugins[id]!.enabled = false
      await this.writeDiskRegistry(diskReg)
    }
    this.emitChange()
    return this.toSummary(rec)
  }

  async refresh(id: string): Promise<ManagedPluginSummary> {
    const rec = this.records.get(id)
    if (!rec) throw new PluginManagerError('PLUGIN_NOT_FOUND', `未找到插件：${id}`, 404)
    await this.runPluginInit(rec)
    return this.toSummary(rec)
  }

  async uninstall(id: string): Promise<{ ok: true; id: string; needsRestart: boolean }> {
    const rec = this.records.get(id)
    if (!rec) throw new PluginManagerError('PLUGIN_NOT_FOUND', `未找到插件：${id}`, 404)
    if (rec.source !== 'installed') {
      throw new PluginManagerError('PLUGIN_MANAGED_EXTERNALLY', '环境变量或内联挂载的扩展无法从插件中心卸载', 400)
    }
    this.detachBusinessTools(rec)
    this.deps.extensions.unregister(id)
    const diskReg = await this.readDiskRegistry()
    delete diskReg.plugins[id]
    await this.writeDiskRegistry(diskReg)
    const needsRestart = rec.loadedInProcess
    this.records.delete(id)
    this.emitChange()
    return { ok: true, id, needsRestart }
  }

  /** 计算已启用插件清单指纹（供 Doc 13 本地 Daemon 按扩展指纹分命名空间）。 */
  fingerprint(): string {
    const parts = [...this.records.values()]
      .filter((r) => r.enabled)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => `${r.id}@${r.version}:${r.sha256 ?? r.source}`)
    if (parts.length === 0) return 'core-only'
    return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16)
  }

  private toSummary(rec: InternalPluginRecord): ManagedPluginSummary {
    // 覆盖升级且尚未重启时，继续下发进程内已加载版本的前端入口，与 serveAsset 的实际服务目录保持一致
    const frontendRel =
      rec.needsRestart && rec.activeInstallDir
        ? (rec.activeFrontendEntry ?? rec.manifest.entries?.frontend)
        : rec.manifest.entries?.frontend
    const frontendEntryUrl = frontendRel && rec.installDir
      ? `/webgis/ext-ui/${encodeURIComponent(rec.id)}/${frontendRel.replace(/^\/+/, '')}`
      : undefined
    return {
      id: rec.id,
      version: rec.version,
      name: rec.manifest.name,
      ...(rec.manifest.description ? { description: rec.manifest.description } : {}),
      ...(rec.manifest.author ? { author: rec.manifest.author } : {}),
      ...(rec.manifest.homepage ? { homepage: rec.manifest.homepage } : {}),
      accessMode: rec.manifest.accessMode ?? 'free',
      permissions: rec.manifest.permissions ?? [],
      source: rec.source,
      enabled: rec.enabled,
      status: rec.status,
      ...(rec.message ? { message: rec.message } : {}),
      ...(rec.badgeText ? { badgeText: rec.badgeText } : {}),
      menuEntries: rec.menuEntries,
      ...(rec.activationSlotId ? { activationSlotId: rec.activationSlotId } : {}),
      ...(frontendEntryUrl ? { frontendEntryUrl } : {}),
      needsRestart: rec.needsRestart,
      ...(rec.sha256 ? { sha256: rec.sha256 } : {}),
      ...(rec.installedAt ? { installedAt: rec.installedAt } : {}),
    }
  }

  list(): ManagedPluginSummary[] {
    return [...this.records.values()]
      .map((r) => this.toSummary(r))
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  get(id: string): ManagedPluginSummary | undefined {
    const rec = this.records.get(id)
    return rec ? this.toSummary(rec) : undefined
  }

  /** 匹配插件路由：公共路由直接放行；业务路由按插件状态门禁严格校验。 */
  matchRoute(pathname: string, method: string): {
    pluginId: string
    allowed: boolean
    route?: RouteDef
    blockedStatus?: ExtensionStatusCode
    blockedMessage?: ExtensionStatusMessage
  } | null {
    for (const rec of this.records.values()) {
      for (const r of rec.publicRoutes) {
        if (r.match(pathname, method)) {
          if (!rec.enabled) {
            return {
              pluginId: rec.id,
              allowed: false,
              blockedStatus: 'disabled',
              blockedMessage: { level: 'warning', title: `Plugin "${rec.id}" is disabled.` },
            }
          }
          return { pluginId: rec.id, allowed: true, route: r }
        }
      }
      for (const r of rec.businessRoutes) {
        if (r.match(pathname, method)) {
          if (!this.isBusinessActive(rec.id)) {
            return {
              pluginId: rec.id,
              allowed: false,
              blockedStatus: rec.status,
              blockedMessage: rec.message,
            }
          }
          return { pluginId: rec.id, allowed: true, route: r }
        }
      }
    }
    return null
  }

  /** 安全托管插件前端静态模块与资源（`/webgis/ext-ui/:id/*`）。 */
  async serveAsset(pluginId: string, relPath: string, _req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rec = this.records.get(pluginId)
    if (!rec || !rec.installDir) {
      jsonError(res, 404, `Plugin UI asset not found for "${pluginId}"`, 'PLUGIN_ASSET_NOT_FOUND')
      return
    }
    const cleaned = normalize(relPath.replace(/^\/+/, '')).replace(/\\/g, '/')
    if (!cleaned || cleaned.startsWith('..') || cleaned.includes('/../') || isAbsolute(cleaned)) {
      jsonError(res, 403, 'forbidden', 'FORBIDDEN')
      return
    }
    // 覆盖升级重启前：服务目录锁定为进程内已加载后端对应的版本目录；纯前端/首次安装回退到最新解压目录
    const serveRoot = rec.activeInstallDir ?? rec.installDir
    const target = resolve(serveRoot, cleaned)
    const rel = relative(serveRoot, target)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      jsonError(res, 403, 'forbidden', 'FORBIDDEN')
      return
    }
    if (!existsSync(target) || !statSync(target).isFile()) {
      jsonError(res, 404, 'asset not found', 'PLUGIN_ASSET_NOT_FOUND')
      return
    }
    const data = await readFile(target)
    const ct = ASSET_MIME_BY_EXT[extname(target).toLowerCase()] ?? 'application/octet-stream'
    res.writeHead(200, {
      'Content-Type': ct,
      'Content-Length': data.byteLength,
      'Cache-Control': 'no-cache',
    })
    res.end(data)
  }

  collectActiveTableNames(): Set<string> {
    return this.deps.extensions.collectActiveTableNames()
  }

  async disposeSession(sessionId: string): Promise<void> {
    await this.deps.extensions.disposeSession(sessionId)
  }

  async disposeAll(): Promise<void> {
    for (const rec of this.records.values()) {
      this.detachBusinessTools(rec)
    }
    await this.deps.extensions.disposeAll()
    this.records.clear()
    this.listeners.clear()
  }
}
