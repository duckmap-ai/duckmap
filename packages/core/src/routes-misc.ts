/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 杂项路由：services 清单（GET/POST/remove/visibility）、白名单静态资源、SSE /events 推送订阅。
 * 拆分自 src/index.ts 的 HTTP 路由大 handler；行为零变化。
 * Miscellaneous routes: overlay services list (GET/POST/remove/visibility), allowlisted static assets, and SSE /events push subscription.
 * Extracted from src/index.ts monolithic route handler with zero behavior changes.
 */
import { json, jsonError, notFound, readBody, serveAsset } from './http-utils.js'
import { fail, requestLocale } from './i18n.js'
import { localizedErrorTextOr } from './runtime-error-i18n.js'
import { readServices, writeServices } from './webgis-services-io.js'
import { removeService, setServiceVisibility, upsertService, validateService } from '@duckmap/shared/webgis-services'
import type { RouteApi, RouteHandler } from './route-shared.js'

export const handleServicesGet: RouteHandler = async (_req, res, _url, _pathname, _sessionId, _state, api) => {
  // 叠加地图服务清单（全局，无 session）。 / Overlay map services list (global, session-independent).
  json(res, { services: await readServices(api.servicesFile) })
}

export const handleServicesPost: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  // 新增/更新一条叠加服务。 / Add or update an overlay map service.
  return void (async () => {
    try {
      const raw = await readBody(req, 16 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      const v = validateService(data, requestLocale(req))
      if (!v.ok) return void fail(req, res, 400, 'service.invalid', v.message, v.message)
      const list = await readServices(api.servicesFile)
      await writeServices(upsertService(list, v.svc), api.servicesFile)
      json(res, { ok: true, services: await readServices(api.servicesFile) })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '请求体无效', 'Invalid request body')
      fail(req, res, 400, 'BAD_REQUEST', msg, msg)
    }
  })()
}

export const handleServicesRemove: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 4 * 1024)
      const data = JSON.parse(raw) as { id?: unknown }
      const id = typeof data.id === 'string' ? data.id : ''
      if (!id) return void fail(req, res, 400, 'BAD_REQUEST', '缺少服务 id', 'Missing service id')
      await writeServices(removeService(await readServices(api.servicesFile), id), api.servicesFile)
      json(res, { ok: true, services: await readServices(api.servicesFile) })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '请求体无效', 'Invalid request body')
      fail(req, res, 400, 'BAD_REQUEST', msg, msg)
    }
  })()
}

export const handleServicesVisibility: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 4 * 1024)
      const data = JSON.parse(raw) as { id?: unknown; visible?: unknown }
      const id = typeof data.id === 'string' ? data.id : ''
      if (!id) return void fail(req, res, 400, 'BAD_REQUEST', '缺少服务 id', 'Missing service id')
      await writeServices(setServiceVisibility(await readServices(api.servicesFile), id, data.visible === true), api.servicesFile)
      json(res, { ok: true, services: await readServices(api.servicesFile) })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '请求体无效', 'Invalid request body')
      fail(req, res, 400, 'BAD_REQUEST', msg, msg)
    }
  })()
}

export const handleStaticAsset: RouteHandler = async (req, res, _url, pathname, _sessionId, _state, api) => {
  // 白名单静态资源：文件名固定，路径剥离防穿越（earcut-worker.js → earcut-worker.min.js 实际文件） / Allowlisted static assets: fixed filenames with path stripping against traversal (maps earcut-worker.js -> earcut-worker.min.js).
  const file = pathname.split('/').pop()!
  await serveAsset(req, res, file === 'earcut-worker.js' ? 'earcut-worker.min.js' : file, api.assetDirs)
}

/** 单会话最大 SSE 并发连接数（防多标签页或异常重连打满句柄；超限时淘汰最旧连接）。 */
const MAX_SSE_CLIENTS_PER_SESSION = 16
/** SSE 保活心跳间隔（ms），避免空闲代理/本地浏览器静默断开连接。 */
const SSE_HEARTBEAT_INTERVAL_MS = 15_000

export const handleEvents: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  // SSE：状态变更即时推送（MapView 订阅；收到 `state` 即拉 /webgis/state）。连接保持，带心跳与上限，close/会话销毁主动清理。 / SSE: real-time state change push with heartbeat, cap, and active cleanup on close/session disposal.
  const sKey = sessionId ?? 'anon'
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  res.write(
    `event: ready\ndata: ${JSON.stringify({
      sessionId: sKey,
      instanceId: api.instanceId ?? null,
      layersRev: state.layersRev ?? 0,
      ts: Date.now(),
    })}\n\n`,
  )
  let subs = api.sseClients.get(sKey)
  if (!subs) {
    subs = new Set()
    api.sseClients.set(sKey, subs)
  }
  // 超出单会话连接上限时主动关闭最旧连接，避免僵尸标签页堆积
  while (subs.size >= MAX_SSE_CLIENTS_PER_SESSION) {
    const oldest = subs.values().next().value
    if (!oldest) break
    subs.delete(oldest)
    try {
      oldest.write(`event: session_replaced\ndata: ${JSON.stringify({ sessionId: sKey, reason: 'max_connections' })}\n\n`)
      oldest.end()
    } catch { /* ignore */ }
  }
  subs.add(res)
  // 以当前状态作指纹基线：之后的变更才会触发推送（避免订阅瞬间把旧状态当“变更”再推一次）。 / Seed fingerprint baseline with current state so only subsequent changes trigger a push (avoids redundant push on initial subscribe).
  api.sseStateHash.set(sKey, api.stateFingerprint(state))

  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      cleanup()
      return
    }
    try {
      res.write(': ping\n\n')
    } catch {
      cleanup()
    }
  }, SSE_HEARTBEAT_INTERVAL_MS)
  heartbeat.unref?.()

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    clearInterval(heartbeat)
    subs.delete(res)
    if (subs.size === 0) {
      api.sseClients.delete(sKey)
      api.sseStateHash.delete(sKey)
    }
  }
  req.on('close', cleanup)
  res.on('close', cleanup)
}
