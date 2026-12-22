/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 出图结果上传 / 最近一次出图下载：export-image（POST）/ attachment（GET）。
 * 拆分自 src/index.ts 的 HTTP 路由大 handler；行为零变化。
 * Map export upload & latest export download routes: export-image (POST) / attachment (GET).
 * Extracted from src/index.ts monolithic route handler with zero behavior changes.
 */
import {
  download, exportName, json, jsonError, MAX_PICK_BODY, notFound, readBody,
} from './http-utils.js'
import { decodeDataUrl } from './screenshot-utils.js'
import { fail, pickText, requestLocale, say } from './i18n.js'
import { localizedErrorTextOr } from './runtime-error-i18n.js'
import type { RouteApi, RouteHandler } from './route-shared.js'

export const handleExportImage: RouteHandler = (req, res, _url, _pathname, _sessionId, state, api) => {
  // 出图结果上传：客户端把合成好的 PNG dataUrl 传回 → 附件持久化 + 存最近一次出图。 / Upload exported map image: client posts composited PNG dataUrl -> persist as attachment and store latest export.
  // 带 seq（来自 exportRequest）则通知等待中的 webgis_export_map；不带（GUI 手动导出）也给 AI 用 get_export_map 取。 / If seq is present (from exportRequest), notify waiting webgis_export_map; otherwise (manual GUI export), store for AI retrieval via get_export_map.
  return void (async () => {
    try {
      const raw = await readBody(req, MAX_PICK_BODY)
      const data = JSON.parse(raw) as {
        seq?: unknown; title?: unknown; width?: unknown; height?: unknown; dataUrl?: unknown; cancelSeq?: unknown
      }
      // 用户关掉了出图弹窗：解除等待（只在 seq 对得上当前请求时才认，避免误取消后来的请求）。 / User closed export modal: unblock waiter (only if cancelSeq matches active request to avoid canceling a newer request).
      const cancelSeq = Number(data.cancelSeq)
      if (Number.isInteger(cancelSeq) && cancelSeq > 0) {
        if (state.exportRequest && state.exportRequest.seq === cancelSeq) {
          state.exportRequest = null
          state.exportError = pickText(requestLocale(req), '用户关闭了出图弹窗，本次出图已取消', 'Export dialog was closed; the export was cancelled')
        }
        return void json(res, { ok: true })
      }
      const b64 = typeof data.dataUrl === 'string' ? data.dataUrl : ''
      if (!b64) return void fail(req, res, 400, 'EXPORT_IMAGE_INVALID', '缺少 dataUrl', 'Missing dataUrl')
      const decoded = decodeDataUrl(b64)
      if (!decoded) return void fail(req, res, 400, 'EXPORT_IMAGE_INVALID', 'dataUrl 需为 image/png|jpeg|webp', 'dataUrl must be image/png|jpeg|webp')
      const title = typeof data.title === 'string' ? data.title.slice(0, 120) : undefined
      const seqNum = Number(data.seq)
      const seq = Number.isInteger(seqNum) && seqNum > 0 ? seqNum : ++api.seqs.exportSeq
      const width = Number.isFinite(Number(data.width)) ? Math.max(0, Math.round(Number(data.width))) : 0
      const height = Number.isFinite(Number(data.height)) ? Math.max(0, Math.round(Number(data.height))) : 0
      const delivered = await api.runtime.workspace.deliverExportImage(
        _sessionId,
        Buffer.from(decoded.bytes.buffer, decoded.bytes.byteOffset, decoded.bytes.byteLength),
        { width, height, mimeType: decoded.mediaType, title: 'webgis-export' },
      )
      const ref = delivered.ref
      if (!ref) return void fail(req, res, 500, 'EXPORT_IMAGE_FAILED', '导出图片存储失败', 'Failed to store exported image')
      state.exportImage = { id: seq, ref, width, height, title }
      if (state.exportRequest && state.exportRequest.seq === seq) state.exportRequest = null
      json(res, { ok: true, id: seq })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '出图上传失败', 'Export upload failed')
      fail(req, res, 400, 'EXPORT_IMAGE_FAILED', msg, msg)
    }
  })()
}

export const handleAttachment: RouteHandler = (req, res, _url, _pathname, _sessionId, state, api) => {
  // 最近一次出图 PNG 下载（取字节，走附件存储；给外部/AI 使用）。 / Download latest exported map PNG (reads bytes from attachment storage for external/AI use).
  return void (async () => {
    try {
      const img = state.exportImage
      if (!img) return void notFound(res, say(req, '还没有出图', 'No exported image yet'))
      const dataBuf = await api.runtime.workspace.readExportImage?.(img.ref)
      if (!dataBuf) return void notFound(res, say(req, '出图图片已失效', 'Exported image is no longer available'))
      const bytes = dataBuf
      const fn = exportName(img.title && img.title.trim() ? img.title.trim() : 'webgis-export', 'png')
      download(res, bytes, fn.ascii, fn.utf8enc, 'image/png')
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '读取出图失败', 'Failed to read exported image')
      fail(req, res, 500, 'EXPORT_IMAGE_READ_FAILED', msg, msg)
    }
  })()
}
