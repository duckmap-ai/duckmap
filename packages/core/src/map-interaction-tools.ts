/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 跨宿主地图交互工具：`webgis_navigate`、`webgis_get_pick`、`webgis_export_map`、`webgis_get_export_map`。
 * Cross-host map interaction tools: `webgis_navigate`, `webgis_get_pick`, `webgis_export_map`, and `webgis_get_export_map`.
 */
import type { CoreToolHost as Context, CoreToolOutputBlock } from './runtime/core-tool.js'
import { defineCoreTool as defineTool } from './runtime/core-tool.js'
import type { JsonValue } from './runtime/tool-def.js'
import type { Seqs } from './runtime/route-types.js'
import {
  digestLine,
  layerDigest,
  modelSupportsImage,
  rememberScreenshot,
  screenshotMeta,
  type LayerDigest,
  type ScreenshotMeta,
} from './screenshot-utils.js'
import type { WebgisState } from './session-state.js'
import {
  analyzeScreenshotChain,
  type VisionAnalysisResult,
  type VisionConfig,
} from './vision-chain.js'
import {
  awaitCurrentViewCapture,
  awaitExportCompletion,
  text,
} from './wait-utils.js'

export interface MapInteractionToolDeps {
  stateFor: (sessionId?: string) => WebgisState
  seqs: Pick<Seqs, 'navigateSeq' | 'captureSeq' | 'exportSeq'>
  effectiveVision: () => VisionConfig | null
  anonPolledAt: () => number | null
  bumpActivateGis: (sessionId?: string) => void
  notifyStateChanged?: (sessionId?: string, opts?: { bumpRev?: boolean }) => number
  /** 可选覆盖等待超时（单测用）。 */
  captureWaitMs?: number
  exportWaitMs?: number
}

function renderExportMap(_args: unknown, value: unknown): CoreToolOutputBlock[] {
  const v = value as {
    ok?: boolean
    message?: string
    width?: number
    height?: number
    title?: string
    attachImage?: boolean
    image?: { ref?: unknown } | null
  }
  if (!v.ok || !v.image?.ref) return text(JSON.stringify(value))
  const size = v.width && v.height ? `（${v.width}×${v.height}px）` : ''
  const title = v.title ? `「${v.title}」` : ''
  const body = `出图完成${size}${title}。${v.message ?? ''}`
  if (!v.attachImage) {
    return text(`${body} 当前模型不支持图像输入，出图已保存（可直接下载）；接入视觉模型后即可直接看图。`)
  }
  return [{ type: 'image', source: v.image.ref }, ...text(body)]
}

/**
 * 注册 4 个跨宿主核心地图交互工具：
 * `webgis_navigate`、`webgis_get_pick`、`webgis_export_map`、`webgis_get_export_map`。
 */
export function registerMapInteractionTools(ctx: Context, deps: MapInteractionToolDeps): void {
  const captureView = (sessionId: string | undefined, signal?: AbortSignal) => {
    const st = deps.stateFor(sessionId)
    const promise = awaitCurrentViewCapture(
      st,
      ++deps.seqs.captureSeq,
      deps.captureWaitMs,
      deps.anonPolledAt(),
      signal,
    )
    deps.notifyStateChanged?.(sessionId)
    return promise
  }

  // ---- 工具 1：导航 ----
  ctx.tools.register(defineTool({
    name: 'webgis_navigate',
    description:
      '驱动地图飞到指定位置。提供经度 longitude（或 lng，-180~180）、纬度 latitude（或 lat，-90~90），'
      + '可选 zoom（地图缩放级别 0~22）。地图会平滑飞行到该坐标。'
      + ' / English: Pan and zoom the live map canvas to a target longitude/latitude (supports longitude/latitude or lng/lat) and optional zoom (0-22).',
    parameters: {
      longitude: { type: 'number', description: '目标经度（WGS-84，-180~180；亦兼容 lng） / Target longitude (-180 to 180; alias: lng)' },
      latitude: { type: 'number', description: '目标纬度（WGS-84，-90~90；亦兼容 lat） / Target latitude (-90 to 90; alias: lat)' },
      lng: { type: 'number', description: '目标经度别名（与 longitude 等价） / Alias for longitude' },
      lat: { type: 'number', description: '目标纬度别名（与 latitude 等价） / Alias for latitude' },
      zoom: { type: 'number', description: '目标缩放级别，0~22 / Optional zoom level (0 to 22)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          longitude: { type: 'number' },
          latitude: { type: 'number' },
          zoom: { type: 'number' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => text(JSON.stringify(value)),
    },
    isConcurrencySafe: () => false,
    execute(args, exec) {
      const rawLng = args.longitude !== undefined ? args.longitude : args.lng
      const rawLat = args.latitude !== undefined ? args.latitude : args.lat
      const lng = typeof rawLng === 'number' ? rawLng : Number(rawLng)
      const lat = typeof rawLat === 'number' ? rawLat : Number(rawLat)
      const zoom = args.zoom !== undefined ? Number(args.zoom) : undefined
      if (!Number.isFinite(lng) || !Number.isFinite(lat) || lng < -180 || lng > 180 || lat < -90 || lat > 90) {
        return { ok: false, message: '坐标越界', messageEn: 'Coordinates out of range' }
      }
      if (zoom !== undefined && (!Number.isFinite(zoom) || zoom < 0 || zoom > 24)) {
        return { ok: false, message: '缩放级别越界（应为 0~24）', messageEn: 'Zoom level out of range (expected 0 to 24)' }
      }
      const st = deps.stateFor(exec.agent?.id)
      st.navigate = {
        id: ++deps.seqs.navigateSeq,
        lng,
        lat,
        ...(zoom !== undefined ? { zoom } : {}),
      }
      // 视图移动后上次点击/捕获记录失效，避免后续 webgis_get_pick 读到旧视图坐标。
      st.pick = null
      deps.bumpActivateGis(exec.agent?.id)
      return {
        ok: true,
        longitude: lng,
        latitude: lat,
        ...(zoom !== undefined ? { zoom } : {}),
        message: `已导航到 (${lng}, ${lat})`,
        messageEn: `Navigated to (${lng}, ${lat})`,
      }
    },
  }))

  // ---- 工具 2：获取地图当前位置 / 截图 / 视觉分析 ----
  ctx.tools.register(defineTool({
    name: 'webgis_get_pick',
    description:
      '获取地图上当前被关注的位置/要素。两种来源：'
      + '1) 用户最近一次点击地图：返回该次点击经纬度 longitude/latitude、命中要素 features（含其全部属性）、'
      + '当前视图范围 bbox（[west,south,east,north]）与截图（**图中红点即用户点击位置**）；'
      + '点击空白处则标记该点位置，features 为空。'
      + '2) 若尚无点击记录，则捕获当前地图视图（画面中心），返回中心坐标、中心命中要素、bbox 与截图；'
      + '此时图为干净的视野捕获、**图上没有红点**。'
      + '两种来源都会附上当前画面上的可见图层清单 layers（名称/几何类型/要素数/颜色/展示方式/是否在视野内）。'
      + 'webgis_navigate / webgis_load_dataset 会自动使上次点击记录失效；仅当用户手动拖动/缩放地图后才需传 refresh: true；'
      + '要定位当前截图上的目标，先传 refresh:true、describe:false 拍图，再把截图编号传给 webgis_locate_map_points。'
      + ' / English: Retrieve the latest clicked map feature/location or capture the current viewport center along with visible layer summary and optional screenshot/vision analysis.',
    parameters: {
      refresh: { type: 'boolean', description: 'true = 忽略上次点击/捕获记录，重新捕获当前地图视图 / Re-capture current map view' },
      describe: { type: 'boolean', description: 'false = 只交付截图和元信息，跳过委托模型描述；默认 true / Skip delegated vision description when false' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          id: { type: 'integer' },
          screenshotId: { type: 'integer' },
          longitude: { type: 'number' },
          latitude: { type: 'number' },
          bbox: { type: 'json' },
          features: { type: 'json' },
          layers: { type: 'json' },
          screenshot: { type: 'json' },
          attachImage: { type: 'boolean' },
          vision: { type: 'string' },
          visionNote: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const v = value as {
          ok?: boolean
          screenshotId?: number
          longitude?: number
          latitude?: number
          features?: unknown
          layers?: LayerDigest[]
          screenshot?: ScreenshotMeta | null
          attachImage?: boolean
          vision?: string
          visionNote?: string
        }
        if (!v.ok || !v.screenshot) return text(JSON.stringify(value))
        const shot = v.screenshot
        const pin = `(${Math.round(shot.pin.x)}, ${Math.round(shot.pin.y)})`
        const ll = `(经度 ${Number(v.longitude).toFixed(5)}, 纬度 ${Number(v.latitude).toFixed(5)})`
        const feat = Array.isArray(v.features) && v.features.length > 0
          ? `，命中要素: ${JSON.stringify(v.features).slice(0, 500)}`
          : '，无命中要素'
        const ext = shot.extent
        const range = `截图覆盖范围：经度 ${ext.west.toFixed(4)}~${ext.east.toFixed(4)}，纬度 ${ext.south.toFixed(4)}~${ext.north.toFixed(4)}。`
        const head = shot.pinned
          ? `地图截图已生成（${shot.width}×${shot.height}px）。红点即用户点击的关注位置，位于截图像素 ${pin}，对应 ${ll}。${range}${feat}。`
          : `地图截图已生成（${shot.width}×${shot.height}px）。图为当前视野捕获、**图上没有任何标记**：`
            + `画面中心位于截图像素 ${pin}，对应 ${ll}。${range}${feat}。`
        const items = v.layers ?? []
        const layersText = items.length > 0
          ? '当前画面上的可见图层（按「视野内、要素多」排序）：\n'
            + items.map((l) => `- ${digestLine(l)}`).join('\n')
          : '当前画面上没有可见图层。'
        const screenshotIdText = v.screenshotId === undefined ? '' : `\n截图编号 screenshotId=${v.screenshotId}。`
        const body = `${head}${screenshotIdText}\n${layersText}`
        if (!v.attachImage) {
          const visionText = v.vision
            ? `\n视觉模型分析：${v.vision}`
            : v.visionNote
              ? `\n${v.visionNote}`
              : v.screenshotId === undefined
                ? ' 当前模型不支持图像输入，未附截图。'
                : ' 当前模型不支持图像输入，截图已保存，可按截图编号交给视觉定位工具。'
          return text(body + visionText)
        }
        return [{ type: 'image', source: shot.ref }, ...text(body)]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const st = deps.stateFor(exec.agent?.id)
      let fromCapture = false
      let pick = st.pick
      if (!pick || args.refresh === true) {
        const result = await captureView(exec.agent?.id, exec.signal)
        if (!result.ok) return { ok: false, message: result.message }
        pick = result.pick
        fromCapture = true
      }
      const shot = pick.screenshot ? screenshotMeta(pick.screenshot) : null
      const shotRef = pick.screenshot?.ref ?? null
      if (pick.screenshot) rememberScreenshot(st, pick.id, pick.screenshot)
      const bbox = shot ? [shot.extent.west, shot.extent.south, shot.extent.east, shot.extent.north] : null
      const digest = layerDigest(st.layers, bbox)
      const mainSupportsImage = shot
        ? await modelSupportsImage(ctx.runtime.vision, exec.agent?.id, exec)
        : false
      let vision = ''
      let visionNote = ''
      if (shot && shotRef && !mainSupportsImage && args.describe !== false) {
        const result: VisionAnalysisResult = await analyzeScreenshotChain(
          ctx.runtime,
          deps.effectiveVision(),
          pick,
          shotRef,
          shot,
          exec.locale ?? 'zh',
        )
        if (result.ok && result.text) {
          vision = result.text
        } else if (result.attempted.length > 0) {
          visionNote = `（视觉分析失败：${result.reason ?? result.code ?? '未知错误'}，本回合勿再重试）`
        }
      }
      return {
        ok: true,
        id: pick.id,
        ...(shot ? { screenshotId: pick.id } : {}),
        longitude: pick.lng,
        latitude: pick.lat,
        bbox: bbox as unknown as JsonValue,
        features: pick.features as unknown as JsonValue,
        layers: digest.items as unknown as JsonValue,
        screenshot: shot as unknown as JsonValue,
        attachImage: mainSupportsImage,
        vision,
        visionNote,
        message: (() => {
          const base = fromCapture
            ? '已捕获当前地图视图（图框中心）'
            : '已获取最近一次地图点击位置'
          if (!shot) return `${base}（截图缺失）`
          if (mainSupportsImage) return `${base}与截图`
          if (vision) return `${base}（已委托视觉模型分析）`
          if (visionNote) return `${base}${visionNote}`
          return `${base}，已保存截图。`
        })(),
      }
    },
  }))

  // ---- 工具 3：地图出图 ----
  ctx.tools.register(defineTool({
    name: 'webgis_export_map',
    description:
      '【导出地图为图片】把当前地图导出成一张带版式的图片（可带标题/图例/指北针/比例尺）。'
      + '⚠ 三个「导出」别混：本工具产**图片**；用户要**数据文件**（CSV/GeoJSON）用 webgis_export_layer；'
      + '用户要**当前视野的底图数据**（河流/道路/建筑等）用 webgis_export_basemap（那个不产文件，是新建图层）。'
      + '会在用户的出图弹窗里预填这些参数并等待用户确认导出（用户点「发给 Agent」），'
      + '完成后本工具把出图 PNG 作为图片返回（能看图模型直接看到；文本模型返回文字说明）。'
      + ' / English: Open the pre-filled map export dialog (title, legend, north arrow, scale bar, paper/DPI) and wait for the exported map PNG.',
    parameters: {
      title: { type: 'string', description: '图片标题（留空则不画标题）' },
      subtitle: { type: 'string', description: '副标题，显示在标题下方（留空则不画）' },
      layers: { type: 'json', description: '要包含的图层 id 数组（缺省=全部可见图层）' },
      legend: { type: 'boolean', description: '是否带图例，缺省 true' },
      north: { type: 'boolean', description: '是否带指北针，缺省 true' },
      scale: { type: 'boolean', description: '是否带比例尺，缺省 true' },
      note: { type: 'string', description: '底部注记/版权文字' },
      extent: { type: 'string', description: "'view'=当前视野（缺省）；'all'=覆盖全部所选图层范围" },
      paper: { type: 'string', description: "纸张：'A4'（缺省）、'A5'、'A3'、'A2'、'A1'、'A0'、'letter'、'legal'、'tabloid'；'fhd'=1920×1080，'uhd'=4K，'window'=跟随地图窗口" },
      orientation: { type: 'string', description: "方向：'portrait'（纵向，缺省）或 'landscape'（横向）" },
      dpi: { type: 'integer', description: '分辨率（DPI）：96 / 150（缺省）/ 300' },
      style: { type: 'string', description: "布局样式：'classic'（经典，缺省）、'editorial'（社论）、'mapRight'（右图）、'mapLeft'（左图）" },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          width: { type: 'integer' },
          height: { type: 'integer' },
          title: { type: 'string' },
          attachImage: { type: 'boolean' },
          image: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: renderExportMap,
    },
    timeoutMs: 90000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const st = deps.stateFor(exec.agent?.id)
      const layers = Array.isArray(args.layers)
        ? args.layers.filter((x: unknown): x is string => typeof x === 'string')
        : undefined
      const seq = ++deps.seqs.exportSeq
      st.exportRequest = {
        seq,
        params: {
          title: typeof args.title === 'string' && args.title ? args.title : undefined,
          subtitle: typeof args.subtitle === 'string' && args.subtitle ? args.subtitle : undefined,
          layerIds: layers && layers.length ? layers : undefined,
          legend: args.legend !== false,
          north: args.north !== false,
          scale: args.scale !== false,
          note: typeof args.note === 'string' && args.note ? args.note : undefined,
          extent: args.extent === 'all' ? 'all' : 'view',
          paper: typeof args.paper === 'string' ? args.paper : undefined,
          orientation: args.orientation === 'landscape' ? 'landscape' : args.orientation === 'portrait' ? 'portrait' : undefined,
          dpi: typeof args.dpi === 'number' ? args.dpi : undefined,
          style: typeof args.style === 'string' ? args.style : undefined,
        },
      }
      deps.notifyStateChanged?.(exec.agent?.id)
      const waited = await awaitExportCompletion(st, seq, deps.exportWaitMs, deps.anonPolledAt())
      if (!waited.ok) return { ok: false, message: waited.message }
      const img = waited.image
      const supports = await modelSupportsImage(ctx.runtime.vision, exec.agent?.id, exec)
      return {
        ok: true,
        width: img.width,
        height: img.height,
        title: img.title,
        attachImage: supports,
        image: { ref: img.ref } as unknown as JsonValue,
        message: '已在出图弹窗完成导出。',
        messageEn: 'Map export completed in the export dialog.',
      }
    },
  }))

  // ---- 工具 4：获取最近一次地图出图 ----
  ctx.tools.register(defineTool({
    name: 'webgis_get_export_map',
    description:
      '获取本会话最近一次地图出图（用户在出图弹窗导出，或 webgis_export_map 生成的那张）。'
      + '把出图 PNG 作为图片返回。用户手动出图后问「刚才出的那张图/看看效果」时调用；还没有出图返回错误。'
      + ' / English: Retrieve the most recently exported map PNG in this session.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          width: { type: 'integer' },
          height: { type: 'integer' },
          title: { type: 'string' },
          attachImage: { type: 'boolean' },
          image: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: renderExportMap,
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const st = deps.stateFor(exec.agent?.id)
      const img = st.exportImage
      if (!img) {
        return {
          ok: false,
          message: '还没有出图（先在出图弹窗导出，或让 AI 调 webgis_export_map 出一张）',
          messageEn: 'No exported map image yet (export in the map dialog or call webgis_export_map first).',
        }
      }
      const supports = await modelSupportsImage(ctx.runtime.vision, exec.agent?.id, exec)
      return {
        ok: true,
        width: img.width,
        height: img.height,
        title: img.title,
        attachImage: supports,
        image: { ref: img.ref } as unknown as JsonValue,
        message: '最近一次出图。',
        messageEn: 'Latest exported map image.',
      }
    },
  }))
}
