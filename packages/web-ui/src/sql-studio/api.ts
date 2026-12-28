/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * SQL Console HTTP 客户端：统一附加 session 参数、解析错误码与消息。
 * SQL Console HTTP client: attaches session parameter and normalizes error codes/messages.
 */
import { apiFetch } from '../api-client.js'
import { uiText } from '../ui-locale.js'
import { sessionUrl } from '../sessionUrl.js'
import type {
  CatalogExternalItem,
  CatalogServiceItem,
  FilesDeleteRequest,
  FilesDeleteResponse,
  FilesListResponse,
  FilesReadResponse,
  FilesRenameRequest,
  FilesRenameResponse,
  FilesStatResponse,
  FilesWriteRequest,
  FilesWriteResponse,
  FsListResponse,
  MountResultResponse,
  OpenHtmlPaneResponse,
  ProbeResponse,
  StudioCatalog,
  StudioProfileResponse,
  StudioQueryResponse,
  StudioRequestContext,
  StudioStatusResponse,
  StudioViewport,
  WmsQueryResponse,
} from './types.js'

export class StudioApiError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: unknown
  constructor(message: string, code: string, status: number, details?: unknown) {
    super(message)
    this.name = 'StudioApiError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

const BASE = '/webgis/sql-studio'

async function parseMaybeJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const data = (await res.json()) as unknown
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null
  } catch {
    return null
  }
}

async function requestRaw<T>(
  sessionId: string | undefined,
  fullPath: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  let res: Response
  try {
    res = await apiFetch(sessionUrl(sessionId, fullPath), {
      method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
      ...(init.body !== undefined
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }
        : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new StudioApiError(uiText('请求已取消', 'Request cancelled'), 'ABORTED', 499)
    }
    throw new StudioApiError(uiText(`网络请求失败：${err instanceof Error ? err.message : String(err)}`, `Network request failed: ${err instanceof Error ? err.message : String(err)}`), 'NETWORK_ERROR', 0)
  }
  const data = await parseMaybeJson(res)
  if (!res.ok) {
    const message = typeof data?.message === 'string' ? data.message : `HTTP ${res.status}`
    const code = typeof data?.code === 'string' ? data.code : `HTTP_${res.status}`
    throw new StudioApiError(message, code, res.status, data?.details)
  }
  if (!data) throw new StudioApiError(uiText('响应不是合法 JSON', 'Response is not valid JSON'), 'BAD_RESPONSE', res.status)
  return data as T
}

async function request<T>(
  sessionId: string | undefined,
  path: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  return requestRaw<T>(sessionId, `${BASE}${path}`, init)
}

function withContext<T extends Record<string, unknown>>(
  body: T,
  context?: StudioRequestContext,
): T & { context?: StudioRequestContext } {
  return context ? { ...body, context } : body
}

export const studioApi = {
  catalog: (sessionId?: string) => request<StudioCatalog>(sessionId, '/catalog'),
  status: (sessionId?: string) => request<StudioStatusResponse>(sessionId, '/status'),
  query: (
    sessionId: string | undefined,
    body: { sql: string; maxRows?: number; viewport?: StudioViewport; clientQueryId?: string; context?: StudioRequestContext },
    signal?: AbortSignal,
  ) => request<StudioQueryResponse>(sessionId, '/query', { method: 'POST', body, ...(signal ? { signal } : {}) }),
  cancel: (sessionId: string | undefined, queryId: string, context?: StudioRequestContext) =>
    request<{ cancelled: boolean }>(sessionId, '/cancel', { method: 'POST', body: withContext({ queryId }, context) }),
  filesList: (sessionId: string | undefined, body: { dir?: string; maxDepth?: number; limit?: number } = {}) =>
    request<FilesListResponse>(sessionId, '/files/list', { method: 'POST', body }),
  filesRead: (sessionId: string | undefined, path: string) =>
    request<FilesReadResponse>(sessionId, '/files/read', { method: 'POST', body: { path } }),
  filesWrite: (sessionId: string | undefined, body: FilesWriteRequest) =>
    request<FilesWriteResponse>(sessionId, '/files/write', { method: 'POST', body }),
  filesRename: (sessionId: string | undefined, body: FilesRenameRequest) =>
    request<FilesRenameResponse>(sessionId, '/files/rename', { method: 'POST', body }),
  filesDelete: (sessionId: string | undefined, body: FilesDeleteRequest) =>
    request<FilesDeleteResponse>(sessionId, '/files/delete', { method: 'POST', body }),
  filesStat: (sessionId: string | undefined, paths: string[]) =>
    request<FilesStatResponse>(sessionId, '/files/stat', { method: 'POST', body: { paths } }),
  openHtmlPane: (sessionId: string | undefined, body: { path: string; title?: string; clientCwd?: string }) =>
    requestRaw<OpenHtmlPaneResponse>(sessionId, '/webgis/html-pane/open', { method: 'POST', body }),
  profile: (
    sessionId: string | undefined,
    target: { kind: 'relation'; sqlName: string } | { kind: 'sql'; sql: string },
    context?: StudioRequestContext,
  ) => request<StudioProfileResponse>(sessionId, '/profile', { method: 'POST', body: withContext({ target }, context) }),
  mountResult: (sessionId: string | undefined, body: { sql: string; name?: string }, context?: StudioRequestContext) =>
    request<MountResultResponse>(sessionId, '/mount-result', { method: 'POST', body: withContext(body, context) }),
  syncLayer: (sessionId: string | undefined, layerId: string, context?: StudioRequestContext) =>
    request<{ layerId: string; sqlName: string; status: string; columns?: unknown[]; rowCount?: number; error?: string }>(
      sessionId,
      '/layers/sync',
      { method: 'POST', body: withContext({ layerId }, context) },
    ),
  fsList: (sessionId: string | undefined, dir?: string) =>
    request<FsListResponse>(sessionId, '/fs/list', { method: 'POST', body: { dir: dir ?? '' } }),
  mountsAdd: (sessionId: string | undefined, body: { path: string; sheet?: string }, context?: StudioRequestContext) =>
    request<{ ok: boolean; mount?: CatalogExternalItem; mounts?: CatalogExternalItem[]; warnings?: string[] }>(
      sessionId,
      '/mounts/add',
      { method: 'POST', body: withContext(body, context) },
    ),
  mountsRemove: (sessionId: string | undefined, mountId: string) =>
    request<{ ok: boolean }>(sessionId, '/mounts/remove', { method: 'POST', body: { mountId } }),
  mountsRefresh: (sessionId: string | undefined, mountId: string, context?: StudioRequestContext) =>
    request<{ ok: boolean; mount: CatalogExternalItem }>(sessionId, '/mounts/refresh', { method: 'POST', body: withContext({ mountId }, context) }),
  databasesAttach: (sessionId: string | undefined, body: { path?: string; url?: string; alias?: string; cwdHint?: string }, context?: StudioRequestContext) =>
    request<import('./types.js').AttachDatabaseResponse>(sessionId, '/databases/attach', { method: 'POST', body: withContext(body, context) }),
  databasesDetach: (sessionId: string | undefined, alias: string, context?: StudioRequestContext) =>
    request<{ ok: boolean; databases: import('./types.js').CatalogAttachedDatabase[] }>(sessionId, '/databases/detach', { method: 'POST', body: withContext({ alias }, context) }),
  databasesRefresh: (sessionId: string | undefined, alias: string, context?: StudioRequestContext) =>
    request<import('./types.js').AttachDatabaseResponse>(sessionId, '/databases/refresh', { method: 'POST', body: withContext({ alias }, context) }),
  saveDatabase: (sessionId: string | undefined, body: { path: string; overwrite?: boolean; cwdHint?: string }, context?: StudioRequestContext) =>
    request<import('./types.js').SaveDatabaseResponse>(sessionId, '/databases/save', { method: 'POST', body: withContext(body, context) }),
  servicesProbe: (sessionId: string | undefined, body: { url: string; kind?: string; version?: string }, context?: StudioRequestContext) =>
    request<ProbeResponse>(sessionId, '/services/probe', { method: 'POST', body: withContext(body, context) }),
  servicesAdd: (
    sessionId: string | undefined,
    body: { url: string; kind: string; layerId: string; name?: string; rowCap?: number; version?: string },
    context?: StudioRequestContext,
  ) => request<{ ok: boolean; service: CatalogServiceItem }>(sessionId, '/services/add', { method: 'POST', body: withContext(body, context) }),
  servicesRemove: (sessionId: string | undefined, serviceId: string) =>
    request<{ ok: boolean }>(sessionId, '/services/remove', { method: 'POST', body: { serviceId } }),
  servicesLoad: (
    sessionId: string | undefined,
    body: { serviceId: string; bbox: [number, number, number, number]; zoom?: number },
    context?: StudioRequestContext,
  ) => request<{ ok: boolean; service: CatalogServiceItem }>(sessionId, '/services/load', { method: 'POST', body: withContext(body, context) }),
  wmsQuery: (
    sessionId: string | undefined,
    body: {
      serviceId: string
      mapViewport3857: [number, number, number, number]
      width: number
      height: number
      pixel: { x: number; y: number }
      infoFormat?: string
    },
    context?: StudioRequestContext,
  ) => request<WmsQueryResponse>(sessionId, '/wms/query', { method: 'POST', body: withContext(body, context) }),
  itemsGeometry: (
    sessionId: string | undefined,
    body: { item: { kind: 'layer' | 'service' | 'external' | 'memory'; id?: string; sqlName?: string }; limit?: number },
    context?: StudioRequestContext,
  ) => request<{ featureCollection: import('geojson').FeatureCollection; bbox?: number[]; truncated: boolean }>(
    sessionId,
    '/items/geometry',
    { method: 'POST', body: withContext(body, context) },
  ),
}
