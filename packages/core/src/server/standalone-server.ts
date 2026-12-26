/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 独立本地 HTTP 服务器（零 DSH 依赖）。
 * - `/webgis/*`：直接转发给 `DuckMapApp.handleHttpRequest`；
 * - 其余路径：若提供 `spaDir`（如 `@duckmap/web-ui/dist-spa`），则以安全静态文件服务直接托管完整浏览器工作台。
 * 供 MCP Local Workbench、Electron DuckMap Studio 与本地脱离 DSH 开发调试直接复用。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, relative, resolve } from 'node:path'
import { createDuckMapApp, type CreateDuckMapAppOptions, type DuckMapApp } from '../app.js'

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
}

export type PreRequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  app: DuckMapApp,
) => boolean | Promise<boolean>

export interface StandaloneServerOptions extends CreateDuckMapAppOptions {
  host?: string
  port?: number
  /** 可选前端静态包目录（指向 `@duckmap/web-ui/dist-spa`）。 */
  spaDir?: string
  /**
   * 路由前置钩子：在 `/webgis/*` 会话白名单校验、脱水唤醒与启停门禁之前执行。
   * 返回 `true` 表示请求已被钩子完整处理，不再转交 `app.handleHttpRequest`；
   * 返回 `false`（或未提供）时保持原有路由行为完全不变。
   */
  preRequestHandler?: PreRequestHandler
}

export interface StandaloneDuckMapServer {
  readonly app: DuckMapApp
  readonly server: Server
  readonly host: string
  readonly port: number
  readonly url: string
  close(): Promise<void>
}

async function serveSpaAsset(
  spaRoot: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const rawPath = decodeURIComponent(url.pathname)
  const rel = normalize(rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, ''))
  const candidate = resolve(spaRoot, rel)
  const relCheck = relative(spaRoot, candidate)
  if (relCheck.startsWith('..') || relCheck.includes('..')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Forbidden')
    return
  }

  let filePath = candidate
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(spaRoot, 'index.html')
  }
  if (!existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('DuckMap Workbench SPA not built yet.')
    return
  }

  const data = await readFile(filePath)
  const ct = MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
  res.writeHead(200, {
    'Content-Type': ct,
    'Content-Length': data.byteLength,
    'Cache-Control': filePath.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable',
  })
  res.end(data)
}

export async function startStandaloneDuckMapServer(
  opts: StandaloneServerOptions = {},
): Promise<StandaloneDuckMapServer> {
  const host = opts.host ?? '127.0.0.1'
  const port = opts.port ?? 0
  const spaRoot = opts.spaDir ? resolve(opts.spaDir) : null
  const app = createDuckMapApp(opts)
  await app.plugins.initAll()

  const preRequestHandler = opts.preRequestHandler
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    const dispatch = () => {
      if (pathname === '/webgis' || pathname.startsWith('/webgis/')) {
        void app.handleHttpRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
          }
        })
        return
      }
      if (spaRoot) {
        void serveSpaAsset(spaRoot, req, res).catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end('Internal server error')
          }
        })
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, service: 'duckmap-core', apiPrefix: '/webgis' }))
    }
    if (!preRequestHandler) {
      dispatch()
      return
    }
    let early: boolean | Promise<boolean>
    try {
      early = preRequestHandler(req, res, pathname, app)
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      }
      return
    }
    if (early === true) return
    if (typeof early === 'boolean') {
      dispatch()
      return
    }
    void early.then((handled) => {
      if (!handled) dispatch()
    }).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      } else if (!res.writableEnded) {
        res.end()
      }
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const url = `http://${host}:${actualPort}`

  return {
    app,
    server,
    host,
    port: actualPort,
    url,
    async close() {
      await app.dispose()
      const closePromise = new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      const srvAny = server as Server & { closeIdleConnections?: () => void; closeAllConnections?: () => void }
      srvAny.closeIdleConnections?.()
      srvAny.closeAllConnections?.()
      await closePromise
    },
  }
}
