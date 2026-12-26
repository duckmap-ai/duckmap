/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * RustGIS (.rgis / .rgisx / .rgispkg) 工程导入/导出工具与会话态挂载逻辑。
 * RustGIS (.rgis / .rgisx / .rgispkg) project import/export tools and session state mounting logic.
 *
 * 供 HTTP 路由（routes-layers.ts）与 AI 工具（webgis_import_project / webgis_export_project）共用，
 * 保证 GUI 拖拽/右键打开、面板导入导出与 AI 对话指令行为完全一致。
 * Shared by HTTP routes (routes-layers.ts) and AI tools (webgis_import_project / webgis_export_project)
 * to ensure identical behavior across GUI drag-and-drop, panel import/export, and AI chat commands.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve as resolvePath } from 'node:path'
import type { CoreToolHost as Context } from './runtime/core-tool.js'
import { defineCoreTool as defineTool } from './runtime/core-tool.js'
import type { JsonValue } from './runtime/tool-def.js'
import {
  applyRgisProjectToState,
  isRgisFileName,
  isRgisZipBuffer,
  parseRgisProject,
  RGIS_MAX_BYTES,
  serializeRgisProject,
  buildSessionReferencePrompt,
  type RgisImportMode,
} from './rgis-project.js'
import {
  isPlainRgisFileName,
  rgisReadOnlyMigrationNotice,
} from '@duckmap/shared/dmap-project'
import {
  analyzeDmapExportPlan,
  applyDmapProjectToState,
  isDmapFileName,
  isDmapJsonBuffer,
  isDmapKgBuffer,
  isDmapKgFileName,
  isLegacyDuckmapFileName,
  isLegacyDuckmapZipBuffer,
  parseDmapProject,
  parseDmapProjectFromPath,
  writeDmapProjectFile,
  LEGACY_DMAP_UNSUPPORTED_MESSAGE,
} from './dmap-project.js'
import { ingestBigGeojson } from './duckdb-tools.js'
import { fetchData } from './http-fetch.js'
import { readServices } from './webgis-services-io.js'
import { readSessionTitleSafe, resolveSessionWorkDir } from './host-workdir.js'
import type { GisLayer } from './geo-processing.js'
import type { WebgisState } from './session-state.js'
import { text } from './wait-utils.js'

export { applyRgisProjectToState, type ApplyRgisDeps, type ApplyRgisResult, type RgisImportMode } from './rgis-project.js'

export interface RgisToolDeps {
  stateFor: (sessionId?: string) => WebgisState
  seqs: { importSeq: number; navigateSeq: number; referenceSeq: number; basemapSeq?: number }
  dropLayerResources: (layer: GisLayer) => void
  servicesFile: string
  getAmapKey: () => string
  /** 是否把「引用原会话」文本预填到输入框（默认开）。 / Whether to pre-fill the origin session reference prompt into the chat input (enabled by default). */
  referenceOnImport?: () => boolean
  bumpActivateGis: (sessionId?: string) => void
  /** 以 replace 模式打开 `.dmap` / `.dmapkg` 后恢复消息日志（由 app 注入）。 */
  onDmapProjectOpened?: (sessionId: string | undefined, projectPath: string, embeddedSidecarText?: string) => Promise<void> | void
  /** 将打开的地图工程绑定/复制到当前工作区 maps/（由 app 注入；无工作区时标记 no-workspace）。 */
  bindProjectToWorkspace?: (sessionId: string | undefined, opts?: { sourcePath?: string }) => Promise<void> | void
  /** 生成消息日志 sidecar 文本（`.dmapkg` 内嵌用，由 app 注入）。 */
  buildMessagesSidecarText?: (sessionId: string | undefined, projectName: string) => string
}

async function resolveWorkspacePath(
  ctx: Context,
  sessionId: string | undefined,
  rawPath: string,
  mustExist: boolean,
): Promise<string> {
  const cleaned = decodeURIComponent(rawPath.trim().replace(/^file:\/\//i, '').replace(/^@/, ''))
  if (!cleaned) throw new Error('文件路径不能为空')
  if (isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned)) {
    if (mustExist && !existsSync(cleaned)) throw new Error(`文件不存在：${cleaned}`)
    return cleaned
  }
  const workDir = await resolveSessionWorkDir(ctx, sessionId)
  if (workDir) {
    const candidate = resolvePath(workDir, cleaned)
    if (!mustExist || existsSync(candidate)) return candidate
  }
  const fromCwd = resolvePath(process.cwd(), cleaned)
  if (mustExist && !existsSync(fromCwd)) throw new Error(`找不到本地文件：${cleaned}`)
  return fromCwd
}

export function registerRgisProjectTools(ctx: Context, deps: RgisToolDeps): void {
  ctx.tools.register(defineTool({
    name: 'webgis_import_project',
    description:
      '【打开地图文件】支持导入 .dmap（MapLibre Style JSON v8 轻量地图）、.dmapkg（DuckMap ZIP 便携包）、.rgispkg（RustGIS 便携包）以及只读迁移兼容的 .rgis / .rgisx 到当前 GIS 会话。'
      + '还原图层几何、属性、专题符号、图层显隐与叠放顺序、底图、叠加瓦片服务、视野及声明式状态绑定。'
      + '旧版 .duckmap / .duckmap.zip 文件不支持打开；.rgis / .rgisx 导入不会改写原文件，后续保存升级为 .dmap；mode="replace"（清空当前图层并重新打开）或 mode="merge"（保留当前图层并追加）。'
      + ' / English: Open a .dmap / .dmapkg / .rgispkg (and read-only legacy .rgis / .rgisx) project into the current GIS session; legacy .duckmap files remain unsupported.',
    parameters: {
      path: { type: 'string', required: true, description: '本地 .dmap / .dmapkg / .rgispkg / .rgis 路径或公网 http(s) URL / English: Local .dmap/.dmapkg/.rgispkg/.rgis path or http(s) URL' },
      mode: { type: 'string', description: "加载方式：'replace'（清空并重新打开，默认）或 'merge'（追加到当前地图） / English: Import mode: 'replace' (clear & open, default) or 'merge' (append to current map)" },
      mapIndex: { type: 'integer', description: '多地图 .rgispkg 工程中指定加载第几张地图（从 0 开始，默认取 active_map） / English: Zero-based map index in multi-map .rgispkg projects' },
      mapName: { type: 'string', description: '多地图 .rgispkg 工程中按地图名称选择要加载的地图 / English: Select map by name in multi-map .rgispkg projects' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          projectName: { type: 'string' },
          mapName: { type: 'string' },
          mode: { type: 'string' },
          layerIds: { type: 'json' },
          layerCount: { type: 'integer' },
          totalFeatures: { type: 'integer' },
          notices: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    timeoutMs: 120_000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      try {
        const rawPath = args.path.trim()
        if (!rawPath) throw new Error('缺少工程文件路径 path')
        const remote = /^https?:\/\//i.test(rawPath)
        const mode: RgisImportMode = args.mode === 'merge' ? 'merge' : 'replace'
        const st = deps.stateFor(exec.agent?.id)
        let bytes: Uint8Array
        let baseDir: string | undefined
        let resolvedLocalPath: string | undefined
        let parsedDmap: Awaited<ReturnType<typeof parseDmapProject>> | null = null
        let isPlainRgis = false

        const isRgisJsonBytes = (u8: Uint8Array): boolean => {
          const head = new TextDecoder('utf-8', { fatal: false })
            .decode(u8.subarray(0, Math.min(u8.byteLength, 64 * 1024)))
            .replace(/^\uFEFF/, '')
            .trimStart()
          return head.startsWith('{') && (
            (/"format"\s*:\s*\d+/.test(head) && (/"requires"\s*:/.test(head) || /"maps"\s*:\s*\[/.test(head)))
            || (/"requires"\s*:/.test(head) && /"maps"\s*:\s*\[/.test(head))
          )
        }

        if (remote) {
          const fetched = await fetchData(rawPath, { maxBytes: Math.min(RGIS_MAX_BYTES, 256 * 1024 * 1024) })
          bytes = new Uint8Array(fetched.buffer.buffer, fetched.buffer.byteOffset, fetched.buffer.byteLength)
        } else {
          const resolved = await resolveWorkspacePath(ctx, exec.agent?.id, rawPath, true)
          resolvedLocalPath = resolved
          if (isLegacyDuckmapFileName(resolved)) throw new Error(LEGACY_DMAP_UNSUPPORTED_MESSAGE)
          if (isDmapKgFileName(resolved)) {
            const parsed = await parseDmapProjectFromPath(resolved)
            const applied = await applyDmapProjectToState(parsed, st, exec.agent?.id, mode, {
              ...deps,
              ingestBig: ingestBigGeojson,
              fileName: resolved,
              resolvedProjectPath: resolved,
              locale: exec.locale ?? 'zh',
            })
            if (mode === 'replace') {
              await deps.onDmapProjectOpened?.(exec.agent?.id, resolved, parsed.messagesSidecarText)
              await deps.bindProjectToWorkspace?.(exec.agent?.id, { sourcePath: resolved })
            }
            return {
              ok: true,
              projectName: applied.projectName,
              mapName: applied.mapName,
              mode: applied.mode,
              layerIds: applied.layerIds as unknown as JsonValue,
              layerCount: applied.layerCount,
              totalFeatures: applied.totalFeatures,
              notices: applied.notices as unknown as JsonValue,
              message: applied.message,
            }
          }
          const buf = await readFile(resolved)
          if (/\.zip$/i.test(resolved) && isLegacyDuckmapZipBuffer(buf)) throw new Error(LEGACY_DMAP_UNSUPPORTED_MESSAGE)
          const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
          const isDmap = isDmapFileName(resolved) || isDmapKgFileName(resolved)
            || (/\.zip$/i.test(resolved) && isDmapKgBuffer(buf))
            || (/\.json$/i.test(resolved) && isDmapJsonBuffer(buf))
          const isRgispkg = /\.rgispkg$/i.test(resolved) || (/\.zip$/i.test(resolved) && isRgisZipBuffer(buf))
          isPlainRgis = !isRgispkg && (isPlainRgisFileName(resolved) || (!isDmap && isRgisJsonBytes(u8)))
          if (!isDmap && !isRgispkg && !isPlainRgis) {
            throw new Error(`不支持的工程扩展名（支持 .dmap / .dmapkg / .rgispkg / .rgis；旧 .duckmap 不支持）：${resolved}`)
          }
          bytes = u8
          baseDir = dirname(resolved)
          if (isDmap && !isRgisJsonBytes(u8)) {
            parsedDmap = await parseDmapProject(bytes, { baseDir, fileName: resolved })
          } else if (isDmap && isRgisJsonBytes(u8)) {
            isPlainRgis = true
          }
        }

        if (!parsedDmap) {
          if (isLegacyDuckmapFileName(rawPath) || isLegacyDuckmapZipBuffer(bytes)) throw new Error(LEGACY_DMAP_UNSUPPORTED_MESSAGE)
          if (!isPlainRgis && !isRgisZipBuffer(bytes) && (isPlainRgisFileName(rawPath) || isRgisJsonBytes(bytes))) {
            isPlainRgis = true
          }
          if (!isPlainRgis && (isDmapFileName(rawPath) || isDmapKgFileName(rawPath) || isDmapKgBuffer(bytes) || isDmapJsonBuffer(bytes))) {
            parsedDmap = await parseDmapProject(bytes, { ...(baseDir ? { baseDir } : {}), fileName: rawPath })
          } else if (!isRgisZipBuffer(bytes) && !isPlainRgis) {
            throw new Error(`不支持的工程文件格式（支持 .dmap / .dmapkg / .rgispkg / .rgis；旧 .duckmap 不支持）：${rawPath}`)
          }
        }

        if (parsedDmap) {
          const applied = await applyDmapProjectToState(parsedDmap, st, exec.agent?.id, mode, {
            ...deps,
            ingestBig: ingestBigGeojson,
            fileName: rawPath,
            ...(resolvedLocalPath ? { resolvedProjectPath: resolvedLocalPath } : {}),
            locale: exec.locale ?? 'zh',
          })
          if (mode === 'replace') {
            await deps.onDmapProjectOpened?.(exec.agent?.id, resolvedLocalPath ?? '', parsedDmap.messagesSidecarText)
            await deps.bindProjectToWorkspace?.(
              exec.agent?.id,
              resolvedLocalPath ? { sourcePath: resolvedLocalPath } : undefined,
            )
          }
          return {
            ok: true,
            projectName: applied.projectName,
            mapName: applied.mapName,
            mode: applied.mode,
            layerIds: applied.layerIds as unknown as JsonValue,
            layerCount: applied.layerCount,
            totalFeatures: applied.totalFeatures,
            notices: applied.notices as unknown as JsonValue,
            message: applied.message,
          }
        }

        const parsed = await parseRgisProject(bytes, {
          baseDir,
          mapIndex: typeof args.mapIndex === 'number' ? args.mapIndex : undefined,
          mapName: typeof args.mapName === 'string' ? args.mapName : undefined,
          amapKey: deps.getAmapKey(),
        })
        const applied = await applyRgisProjectToState(parsed, st, exec.agent?.id, mode, {
          ...deps,
          ingestBig: ingestBigGeojson,
          fileName: rawPath,
          locale: exec.locale ?? 'zh',
        })
        if (mode === 'replace') {
          // .rgispkg 便携包只读打开，不绑定原压缩包路径；后续编辑自动保存到工作区 .dmap
          st.projectPath = null
          st.projectFormat = null
        }
        if (deps.referenceOnImport?.() !== false) {
          st.referencePrompt = buildSessionReferencePrompt(parsed.dsh, exec.agent?.id, deps.seqs.referenceSeq + 1, exec.locale ?? 'zh')
          if (st.referencePrompt) deps.seqs.referenceSeq += 1
        } else {
          st.referencePrompt = null
        }
        if (mode === 'replace') {
          await deps.bindProjectToWorkspace?.(
            exec.agent?.id,
            resolvedLocalPath ? { sourcePath: resolvedLocalPath } : undefined,
          )
        }
        const notices = isPlainRgis
          ? [...applied.notices, rgisReadOnlyMigrationNotice(exec.locale ?? 'zh')]
          : applied.notices
        return {
          ok: true,
          projectName: applied.projectName,
          mapName: applied.mapName,
          mode: applied.mode,
          layerIds: applied.layerIds as unknown as JsonValue,
          layerCount: applied.layerCount,
          totalFeatures: applied.totalFeatures,
          notices: notices as unknown as JsonValue,
          message: applied.message,
        }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : '导入工程失败' }
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'webgis_export_project',
    description:
      '【导出当前地图为地图文件】支持 4 种格式：format="dmap"（默认推荐，轻量 MapLibre Style JSON v8：单层 >2000 要素或 >4 MiB 不内联、总内联 ≤16 MiB、文件 ≤32 MiB，仅保存路径引用/数据库关联）、'
      + '"dmapkg"（ZIP 便携地图包，不限制整包大小；单层 >128 MiB 默认不打包，内存派生大图层强制打包，内嵌消息日志）、'
      + '以及 RustGIS 兼容格式 "rgis"（单文件，RustGIS 未物化 DuckDB 大图层阈值 100,000 行）/"rgispkg"（RustGIS 离线包）。'
      + '旧 .duckmap 导出已不再支持。 / English: Export the current map as .dmap (default lightweight), .dmapkg (portable package), or RustGIS-compatible .rgis / .rgispkg.',
    parameters: {
      path: { type: 'string', description: '目标保存路径（可省略，默认保存到当前工作目录下 <name>.<format>） / English: Destination file path (optional; defaults to <name>.<format> in workspace)' },
      name: { type: 'string', description: '工程名称（缺省用 "DuckMap Project"） / English: Project name (defaults to "DuckMap Project")' },
      format: { type: 'string', description: "导出格式：'dmap' | 'dmapkg' | 'rgis' | 'rgispkg'（省略时按导出计划自动推荐，或按 path 扩展名推断） / English: Export format: 'dmap' | 'dmapkg' | 'rgis' | 'rgispkg'" },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          path: { type: 'string' },
          format: { type: 'string' },
          layerCount: { type: 'integer' },
          tableCount: { type: 'integer' },
          bytes: { type: 'integer' },
          notices: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    timeoutMs: 120_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      try {
        const st = deps.stateFor(exec.agent?.id)
        const services = await readServices(deps.servicesFile).catch(() => [])
        const rawFmt = typeof args.format === 'string' ? args.format.trim().toLowerCase() : ''
        const name = (typeof args.name === 'string' && args.name.trim()) ? args.name.trim() : 'DuckMap Project'
        const sessionId = exec.agent?.id
        const sessionName = await readSessionTitleSafe(ctx, sessionId)
        const pathArg = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : ''
        const workDir = (await resolveSessionWorkDir(ctx, sessionId)) ?? undefined

        if (rawFmt === 'duckmap' || rawFmt === 'duckmap-package' || rawFmt === 'duckmap-zip') {
          throw new Error(LEGACY_DMAP_UNSUPPORTED_MESSAGE)
        }
        if (rawFmt && rawFmt !== 'dmap' && rawFmt !== 'dmapkg' && rawFmt !== 'rgis' && rawFmt !== 'rgispkg') {
          throw new Error(`不支持的导出格式 ${rawFmt}（支持 dmap / dmapkg / rgis / rgispkg）`)
        }

        const inferredFromPath = !rawFmt && pathArg
          ? (/\.dmapkg$/i.test(pathArg) ? 'dmapkg' : /\.dmap$/i.test(pathArg) ? 'dmap' : /\.rgispkg$/i.test(pathArg) ? 'rgispkg' : /\.(rgis|rgisx)$/i.test(pathArg) ? 'rgis' : '')
          : ''
        let format: 'dmap' | 'dmapkg' | 'rgis' | 'rgispkg'
        if (rawFmt === 'rgis' || rawFmt === 'rgispkg' || inferredFromPath === 'rgis' || inferredFromPath === 'rgispkg') {
          format = rawFmt === 'rgispkg' || inferredFromPath === 'rgispkg' ? 'rgispkg' : 'rgis'
        } else if (rawFmt === 'dmap' || rawFmt === 'dmapkg' || inferredFromPath === 'dmap' || inferredFromPath === 'dmapkg') {
          format = rawFmt === 'dmapkg' || inferredFromPath === 'dmapkg' ? 'dmapkg' : 'dmap'
        } else {
          const plan = await analyzeDmapExportPlan(st, workDir ? { baseDir: workDir } : {})
          format = plan.recommendedFormat === 'dmap' && !plan.canSaveDmap ? 'dmapkg' : plan.recommendedFormat
        }

        if (format === 'dmap' || format === 'dmapkg') {
          const safeName = name.replace(/[\\/:*?"<>|]/g, '_') || 'DuckMap_Project'
          const rawOut = pathArg || `${safeName}.${format}`
          let outPath = await resolveWorkspacePath(ctx, exec.agent?.id, rawOut, false)
          if (!new RegExp(`\\.${format}$`, 'i').test(outPath)) {
            outPath = outPath.replace(/\.(dmapkg|dmap|rgispkg|rgisx|rgis|zip)$/i, '') + `.${format}`
          }
          const sidecarText = format === 'dmapkg'
            ? deps.buildMessagesSidecarText?.(sessionId, name)
            : undefined
          const saved = await writeDmapProjectFile(st, outPath, {
            projectName: name,
            baseDir: dirname(outPath) || workDir,
            overlayServices: services,
            ...(st.basemap ? { basemap: st.basemap } : {}),
            session: sessionId ? { id: sessionId, name: sessionName } : undefined,
            ...(sidecarText ? { messagesSidecarText: sidecarText } : {}),
          })
          // 导出是便携副本，不改变当前工作区自动保存绑定
          const noteText = saved.notices.length > 0 ? `（${saved.notices.join('；')}）` : ''
          return {
            ok: true,
            path: outPath,
            format: saved.format,
            layerCount: saved.layerCount,
            tableCount: 0,
            bytes: saved.bytes,
            notices: saved.notices as unknown as JsonValue,
            message: `已导出 ${saved.format.toUpperCase()} 地图文件至 ${outPath}（${saved.layerCount} 个图层，${Math.max(1, Math.round(saved.bytes / 1024))} KB）${noteText}`,
          }
        }

        const workDirForZip = format === 'rgispkg' ? workDir : undefined
        const serialized = await serializeRgisProject(st, {
          projectName: name,
          format,
          locale: exec.locale ?? 'zh',
          ...(workDirForZip ? { workDir: workDirForZip } : {}),
          overlayServices: services,
          ...(st.basemap ? { basemap: st.basemap } : {}),
          session: sessionId ? { id: sessionId, name: sessionName } : undefined,
        })

        const ext = serialized.format
        const rawOut = pathArg || `${name.replace(/[\\/:*?"<>|]/g, '_')}.${ext}`
        let outPath = await resolveWorkspacePath(ctx, exec.agent?.id, rawOut, false)
        if (!new RegExp(`\\.${ext}$`, 'i').test(outPath)) {
          outPath = outPath.replace(/\.(rgis|rgisx|rgispkg|zip)$/i, '') + `.${ext}`
        }
        await mkdir(dirname(outPath), { recursive: true })
        const payload = (serialized.format === 'rgispkg') && serialized.pkgBytes
          ? serialized.pkgBytes
          : Buffer.from(serialized.rgisJson, 'utf8')
        await writeFile(outPath, payload)
        // 导出是便携副本，不改变当前工作区自动保存绑定
        const noteText = serialized.notices.length > 0 ? `（${serialized.notices.join('；')}）` : ''
        return {
          ok: true,
          path: outPath,
          format: serialized.format,
          layerCount: serialized.layerCount,
          tableCount: serialized.tableCount,
          bytes: payload.byteLength,
          notices: serialized.notices as unknown as JsonValue,
          message: `已导出 ${serialized.format.toUpperCase()} 工程至 ${outPath}（${serialized.layerCount} 个图层，${Math.round(payload.byteLength / 1024)} KB）${noteText}`,
        }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : '导出工程失败' }
      }
    },
  }))
}
