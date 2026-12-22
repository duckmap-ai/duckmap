/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 海外零 Key 地理编码引擎（OpenStreetMap Nominatim / 兼容自托管 Nominatim 实例）。
 *
 * 设计要点：
 * 1. 纯 WGS-84（EPSG:4326）坐标输出，零火星偏移；
 * 2. 遵循 Nominatim 公共服务使用规范：固定合规 `User-Agent` + 进程级礼貌限流（默认 1 req/s，支持自定义自托管实例放宽）+ LRU 缓存；
 * 3. 同时支持点位地理编码（Address → Point）、行政区边界多边形检索（Region → Polygon/MultiPolygon）与逆地理编码（Lng/Lat → Place）；
 * 4. 全部网络调用支持注入 `fetchImpl` 与 `minIntervalMs`，便于离线确定性单测与自建代理。
 */
import type { Geometry, Position } from 'geojson'

export const DEFAULT_NOMINATIM_BASE_URL = 'https://nominatim.openstreetmap.org'
export const DEFAULT_NOMINATIM_USER_AGENT = 'DuckMap/0.4 (+https://github.com/peterMaa/dsh-duckmap)'
export const DEFAULT_NOMINATIM_MIN_INTERVAL_MS = 1050

export type NominatimFetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface NominatimOptions {
  /** 自定义 Nominatim 根地址（默认读取 `process.env.DUCKMAP_NOMINATIM_URL` 或公共 Nominatim）。 */
  baseUrl?: string
  /** 合规 User-Agent（Nominatim 官方要求不可使用默认空白/浏览器伪装 UA）。 */
  userAgent?: string
  /** 期望返回地名语言（默认 `en`）。 */
  acceptLanguage?: string
  /** 两次真实网络请求最小间隔（毫秒，默认 1050ms 遵守公共实例 1 req/s 策略；单测/自托管可设为 0）。 */
  minIntervalMs?: number
  /** 请求超时（毫秒，默认 10000ms）。 */
  timeoutMs?: number
  /** 可注入 fetch 实现（便于单测与代理）。 */
  fetchImpl?: NominatimFetchLike
}

export interface NominatimPointResult {
  lng: number
  lat: number
  displayName: string
  category: string
  type: string
  importance: number
}

export interface NominatimPolygonResult {
  geom: Geometry
  displayName: string
  category: string
  type: string
}

export interface NominatimReverseResult {
  displayName: string
  country?: string
  countryCode?: string
  state?: string
  city?: string
  road?: string
}

const CACHE_LIMIT = 4000
const POINT_CACHE = new Map<string, NominatimPointResult>()
const POLY_CACHE = new Map<string, NominatimPolygonResult>()

function setBounded<V>(map: Map<string, V>, key: string, val: V): void {
  if (map.size >= CACHE_LIMIT) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, val)
}

export function clearNominatimCache(): void {
  POINT_CACHE.clear()
  POLY_CACHE.clear()
}

/** 串行礼貌限流队列（仅对真实网络请求计数，缓存命中 0 延迟）。 */
let rateQueue: Promise<void> = Promise.resolve()
let lastRequestAt = 0

async function waitRateLimit(minIntervalMs: number): Promise<void> {
  if (minIntervalMs <= 0) return
  const prev = rateQueue
  let release!: () => void
  rateQueue = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev
  try {
    const wait = lastRequestAt + minIntervalMs - Date.now()
    if (wait > 0) {
      await new Promise<void>((r) => setTimeout(r, wait))
    }
    lastRequestAt = Date.now()
  } finally {
    release()
  }
}

/** 检测文本是否包含中文汉字（用于双模地理编码自动路由：中文走高德/离线政区，海外拉丁文走 Nominatim）。 */
export function hasCjkText(text: string): boolean {
  return /[\u3400-\u9FFF\uF900-\uFAFF]/.test(text)
}

function resolveBaseUrl(opts?: NominatimOptions): string {
  const raw = opts?.baseUrl?.trim() || process.env.DUCKMAP_NOMINATIM_URL?.trim() || DEFAULT_NOMINATIM_BASE_URL
  return raw.replace(/\/+$/, '')
}

async function fetchNominatimJson<T>(url: string, opts?: NominatimOptions): Promise<T | null> {
  const minInterval = opts?.minIntervalMs ?? DEFAULT_NOMINATIM_MIN_INTERVAL_MS
  const timeoutMs = opts?.timeoutMs ?? 10_000
  const fetchFn = opts?.fetchImpl ?? fetch
  const ua = opts?.userAgent?.trim() || DEFAULT_NOMINATIM_USER_AGENT
  const lang = opts?.acceptLanguage?.trim() || 'en'

  await waitRateLimit(minInterval)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await fetchFn(url, {
      headers: {
        'User-Agent': ua,
        Accept: 'application/json',
        'Accept-Language': lang,
      },
      signal: controller.signal,
    })
    if (!resp.ok) return null
    return (await resp.json()) as T
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

interface NominatimSearchHit {
  lat?: string
  lon?: string
  display_name?: string
  category?: string
  class?: string
  type?: string
  importance?: number
  geojson?: Geometry
  boundingbox?: [string, string, string, string]
}

/** Nominatim 地址/地名转点（WGS-84，零 API Key）。 */
export async function geocodeWithNominatim(
  query: string,
  opts?: NominatimOptions,
): Promise<NominatimPointResult | null> {
  const q = query.trim()
  if (!q) return null
  const cacheKey = `${resolveBaseUrl(opts)}|${q.toLowerCase()}`
  const hit = POINT_CACHE.get(cacheKey)
  if (hit) return hit

  const params = new URLSearchParams({
    q,
    format: 'jsonv2',
    limit: '1',
    addressdetails: '0',
  })
  const url = `${resolveBaseUrl(opts)}/search?${params.toString()}`
  const rows = await fetchNominatimJson<NominatimSearchHit[]>(url, opts)
  const first = Array.isArray(rows) ? rows[0] : undefined
  if (!first) return null

  const lng = Number(first.lon)
  const lat = Number(first.lat)
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || lng < -180 || lng > 180 || lat < -90 || lat > 90) {
    return null
  }

  const out: NominatimPointResult = {
    lng,
    lat,
    displayName: first.display_name || q,
    category: first.category || first.class || 'place',
    type: first.type || 'address',
    importance: Number.isFinite(Number(first.importance)) ? Number(first.importance) : 0,
  }
  setBounded(POINT_CACHE, cacheKey, out)
  return out
}

function bboxToPolygon(bb?: [string, string, string, string]): Geometry | null {
  if (!Array.isArray(bb) || bb.length !== 4) return null
  const south = Number(bb[0])
  const north = Number(bb[1])
  const west = Number(bb[2])
  const east = Number(bb[3])
  if (![south, north, west, east].every(Number.isFinite)) return null
  if (Math.abs(north - south) < 1e-6 || Math.abs(east - west) < 1e-6) return null
  const ring: Position[] = [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
    [west, south],
  ]
  return { type: 'Polygon', coordinates: [ring] }
}

/** Nominatim 行政区/城市/国家边界转多边形（WGS-84，零 API Key）。 */
export async function fetchPolygonWithNominatim(
  query: string,
  opts?: NominatimOptions,
): Promise<NominatimPolygonResult | null> {
  const q = query.trim()
  if (!q) return null
  const cacheKey = `${resolveBaseUrl(opts)}|poly|${q.toLowerCase()}`
  const hit = POLY_CACHE.get(cacheKey)
  if (hit) return hit

  const params = new URLSearchParams({
    q,
    format: 'jsonv2',
    limit: '1',
    polygon_geojson: '1',
    polygon_threshold: '0.001',
  })
  const url = `${resolveBaseUrl(opts)}/search?${params.toString()}`
  const rows = await fetchNominatimJson<NominatimSearchHit[]>(url, opts)
  const first = Array.isArray(rows) ? rows[0] : undefined
  if (!first) return null

  let geom: Geometry | null = null
  if (first.geojson && (first.geojson.type === 'Polygon' || first.geojson.type === 'MultiPolygon')) {
    geom = first.geojson
  } else {
    geom = bboxToPolygon(first.boundingbox)
  }
  if (!geom) return null

  const out: NominatimPolygonResult = {
    geom,
    displayName: first.display_name || q,
    category: first.category || first.class || 'boundary',
    type: first.type || 'administrative',
  }
  setBounded(POLY_CACHE, cacheKey, out)
  return out
}

/** Nominatim 逆地理编码（WGS-84 经纬度 → 地名/行政区）。 */
export async function reverseGeocodeWithNominatim(
  lng: number,
  lat: number,
  opts?: NominatimOptions,
): Promise<NominatimReverseResult | null> {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null
  const params = new URLSearchParams({
    lat: String(lat),
    lon: String(lng),
    format: 'jsonv2',
    addressdetails: '1',
  })
  const url = `${resolveBaseUrl(opts)}/reverse?${params.toString()}`
  const data = await fetchNominatimJson<{
    display_name?: string
    address?: {
      country?: string
      country_code?: string
      state?: string
      city?: string
      town?: string
      village?: string
      road?: string
    }
  }>(url, opts)
  if (!data?.display_name) return null
  return {
    displayName: data.display_name,
    country: data.address?.country,
    countryCode: data.address?.country_code,
    state: data.address?.state,
    city: data.address?.city ?? data.address?.town ?? data.address?.village,
    road: data.address?.road,
  }
}
