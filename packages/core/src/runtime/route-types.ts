/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主无关 HTTP 路由契约（重构自 dsh-duckmap/src/route-shared.ts）。
 * 核心变化：彻底移除 Cordis `ctx: Context`，改由 `runtime: HostRuntime` 提供凭据/配置/工作区/视觉服务；
 * 保留纯 node:http 表驱动路由模型，使一套路由可直接挂载于 DSH webServer、MCP 本地服务或 Electron 主进程。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { BasemapSchemesState, CustomMapService } from '@duckmap/shared'
import type { HostRuntime } from './host-runtime.js'

/** 出图 / 导入 / 点选 / 导航 / 视口捕获 / 底图 / 工程引用的自增序号。 */
export interface Seqs {
  pickSeq: number
  captureSeq: number
  importSeq: number
  exportSeq: number
  navigateSeq: number
  basemapSeq: number
  referenceSeq: number
}

export function createInitialSeqs(): Seqs {
  return {
    pickSeq: 0,
    captureSeq: 0,
    importSeq: 0,
    exportSeq: 0,
    navigateSeq: 0,
    basemapSeq: 0,
    referenceSeq: 0,
  }
}

/** 轻量可变配置槽（内存态 + 落盘路径解耦）。 */
export interface ConfigCell<T> {
  get: () => T | null
  set: (val: T | null) => void
}

/**
 * 路由处理器共享上下文（CoreRouteApi）。
 * 在 Step A3/A4 迁入具体领域类（WebgisState / DbManager / SqlStudioManager 等）后，
 * 可通过泛型参数精确收敛类型，同时保持扩展包可插拔。
 */
export interface CoreRouteApi<
  TState = Record<string, unknown>,
  TConfig = Record<string, unknown>,
  TServices extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly runtime: HostRuntime
  readonly config: TConfig
  readonly baseTileUrl: string
  readonly seqs: Seqs
  readonly stateFor: (sessionId?: string) => TState
  readonly activateGisSessions: Map<string, number>
  readonly bumpActivateGis: (sessionId?: string) => void
  readonly customServicesCache: { get: () => CustomMapService[]; set: (v: CustomMapService[]) => void }
  readonly basemapSchemesCache: { get: () => BasemapSchemesState; set: (v: BasemapSchemesState) => void }
  readonly sseClients: Map<string, Set<ServerResponse>>
  readonly sseStateHash: Map<string, string>
  readonly stateFingerprint: (st: TState) => string
  /** 领域服务集合（db / datasources / sqlStudio / tileArchive / effective* 等）。 */
  readonly services: TServices
}

export type RouteHandler<
  TState = Record<string, unknown>,
  TConfig = Record<string, unknown>,
  TServices extends Record<string, unknown> = Record<string, unknown>,
> = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  sessionId: string | undefined,
  state: TState,
  api: CoreRouteApi<TState, TConfig, TServices>,
) => void | Promise<void>

export type RouteMatcher = (pathname: string, method: string) => boolean

export interface RouteDef<
  TState = Record<string, unknown>,
  TConfig = Record<string, unknown>,
  TServices extends Record<string, unknown> = Record<string, unknown>,
> {
  match: RouteMatcher
  h: RouteHandler<TState, TConfig, TServices>
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'

/** 构造精确 path 匹配的路由（method=null 表示任意方法）。 */
export const route = <
  TState = Record<string, unknown>,
  TConfig = Record<string, unknown>,
  TServices extends Record<string, unknown> = Record<string, unknown>,
>(
  method: HttpMethod | null,
  path: string,
  h: RouteHandler<TState, TConfig, TServices>,
): RouteDef<TState, TConfig, TServices> => ({
  match: (p, m) => p === path && (method === null || m === method),
  h,
})

/** 构造前缀匹配路由（用于 /webgis/tiles/*、/webgis/assets/* 等动态路径）。 */
export const routePrefix = <
  TState = Record<string, unknown>,
  TConfig = Record<string, unknown>,
  TServices extends Record<string, unknown> = Record<string, unknown>,
>(
  method: HttpMethod | null,
  prefix: string,
  h: RouteHandler<TState, TConfig, TServices>,
): RouteDef<TState, TConfig, TServices> => ({
  match: (p, m) => p.startsWith(prefix) && (method === null || m === method),
  h,
})

/** 路由表分发器：按注册顺序匹配第一条命中路由。 */
export async function dispatchRoute<
  TState = Record<string, unknown>,
  TConfig = Record<string, unknown>,
  TServices extends Record<string, unknown> = Record<string, unknown>,
>(
  routes: readonly RouteDef<TState, TConfig, TServices>[],
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessionId: string | undefined,
  api: CoreRouteApi<TState, TConfig, TServices>,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase()
  const pathname = url.pathname
  for (const def of routes) {
    if (def.match(pathname, method)) {
      const state = api.stateFor(sessionId)
      await def.h(req, res, url, pathname, sessionId, state, api)
      return true
    }
  }
  return false
}
