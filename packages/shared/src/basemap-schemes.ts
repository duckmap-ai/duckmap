/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 基础底图方案（纯逻辑，零 Node 内置依赖，host 与 client 共用）。
 * Basemap scheme management (pure logic, zero Node built-in dependencies, shared by host and client).
 *
 * 规则： / Rules:
 * - 预设方案：中文默认方案（id='default'，与 BASE_MAPS 一致）与英文默认方案（id='global'，与 GLOBAL_BASE_MAPS 一致），只读不可修改/删除，可复制为新方案； / Preset schemes: Chinese Default (id='default', matching BASE_MAPS) and English Default (id='global', matching GLOBAL_BASE_MAPS), read-only and clonable;
 * - 用户方案：可增、删、改、拖动组合「在线地图服务」，每个方案内服务数量严格限制 1～10 个； / User schemes: CRUD & reorderable combinations of 1–10 online map services;
 * - 方案内第 1 项 = 新打开 DuckMap 时的默认底图； / First service in a scheme = default basemap when opening DuckMap;
 * - 确认启用某个方案（activeSchemeId）后，之后新打开的 DuckMap 的底图组合同步为该方案配置。 / Activating a scheme (activeSchemeId) syncs the basemap switcher for newly opened DuckMap views.
 */
import { BASE_MAPS, GLOBAL_BASE_MAPS, type BaseMapDef } from './basemaps.js'
import {
  BUILTIN_MAP_SERVICES,
  catalogServiceToBaseMapDef,
  type CatalogMapService,
} from './map-services-catalog.js'
import { pickLocalized, type DuckMapLocale } from './locale.js'

export const DEFAULT_SCHEME_ID = 'default'
export const DEFAULT_SCHEME_NAME = '中文默认方案'
export const GLOBAL_SCHEME_ID = 'global'
export const GLOBAL_SCHEME_NAME = 'English Default'
export const MIN_SCHEME_SERVICES = 1
export const MAX_SCHEME_SERVICES = 10

/** 预设方案 ID（中文 / 英文两套默认底图组合，只读不可修改/删除）。 / Preset scheme IDs (Chinese / English default basemap combinations, read-only). */
export const PRESET_SCHEME_IDS: readonly string[] = [DEFAULT_SCHEME_ID, GLOBAL_SCHEME_ID]

/** 默认（中文）方案服务 ID 顺序（3 矢量 + 3 影像，与 BASE_MAPS 一致）。 / Service ID order of the Chinese default scheme (3 vector + 3 imagery, matching BASE_MAPS). */
export const DEFAULT_SCHEME_SERVICE_IDS: readonly string[] = BASE_MAPS.map((m) => m.id)

/** 英文（海外）方案服务 ID 顺序（OSM Liberty / Positron / Bright + Esri 影像 + 高德底图）。 / Service ID order of the English global scheme. */
export const GLOBAL_SCHEME_SERVICE_IDS: readonly string[] = GLOBAL_BASE_MAPS.map((m) => m.id)

/** 是否为只读预设方案。 / Whether the ID belongs to a read-only preset scheme. */
export function isPresetSchemeId(id: string | undefined | null): boolean {
  return id === DEFAULT_SCHEME_ID || id === GLOBAL_SCHEME_ID
}

export interface BasemapScheme {
  id: string
  name: string
  /** 方案内有序地图服务 ID（1～10 个），第 1 项为默认底图。 / Ordered map service IDs (1–10 items); the first item is the default basemap. */
  serviceIds: string[]
  readonly?: boolean
  updatedAt?: number
}

export interface BasemapSchemesState {
  activeSchemeId: string
  schemes: BasemapScheme[]
}

export function defaultBasemapScheme(): BasemapScheme {
  return {
    id: DEFAULT_SCHEME_ID,
    name: DEFAULT_SCHEME_NAME,
    serviceIds: [...DEFAULT_SCHEME_SERVICE_IDS],
    readonly: true,
  }
}

export function globalBasemapScheme(): BasemapScheme {
  return {
    id: GLOBAL_SCHEME_ID,
    name: GLOBAL_SCHEME_NAME,
    serviceIds: [...GLOBAL_SCHEME_SERVICE_IDS],
    readonly: true,
  }
}

function presetSchemes(): BasemapScheme[] {
  return [defaultBasemapScheme(), globalBasemapScheme()]
}

export function emptyBasemapSchemesState(): BasemapSchemesState {
  return {
    activeSchemeId: DEFAULT_SCHEME_ID,
    schemes: presetSchemes(),
  }
}

export function nextSchemeId(): string {
  return `scheme_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

/** 校验并归一化一个用户方案输入（拒绝修改默认方案、强制 1~10 个去重服务 ID）。 / Validate and normalize a user basemap scheme input (rejects default scheme edits, enforces 1–10 deduplicated service IDs). */
export function validateBasemapSchemeInput(
  input: unknown,
  validServiceIds?: ReadonlySet<string>,
  locale: DuckMapLocale = 'zh',
): { ok: true; scheme: BasemapScheme } | { ok: false; message: string } {
  const raw = (input ?? {}) as Record<string, unknown>
  const rawId = typeof raw.id === 'string' ? raw.id.trim().slice(0, 80) : ''
  if (isPresetSchemeId(rawId)) {
    return {
      ok: false,
      message: pickLocalized(
        locale,
        '预设方案不可修改，请复制为新方案后再编辑',
        'Preset schemes are read-only. Duplicate this scheme to edit it.',
      ),
    }
  }
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : ''
  if (!name) return { ok: false, message: pickLocalized(locale, '方案名称不能为空', 'Scheme name is required') }

  const rawIds = Array.isArray(raw.serviceIds) ? raw.serviceIds : []
  const seen = new Set<string>()
  const serviceIds: string[] = []
  for (const item of rawIds) {
    if (typeof item !== 'string') continue
    const sid = item.trim()
    if (!sid || seen.has(sid)) continue
    if (validServiceIds && !validServiceIds.has(sid)) continue
    seen.add(sid)
    serviceIds.push(sid)
  }

  if (serviceIds.length < MIN_SCHEME_SERVICES) {
    return {
      ok: false,
      message: pickLocalized(
        locale,
        `方案至少需要包含 ${MIN_SCHEME_SERVICES} 个地图服务`,
        `A scheme must include at least ${MIN_SCHEME_SERVICES} map service(s)`,
      ),
    }
  }
  if (serviceIds.length > MAX_SCHEME_SERVICES) {
    return {
      ok: false,
      message: pickLocalized(
        locale,
        `每个方案最多只能组合 ${MAX_SCHEME_SERVICES} 个地图服务`,
        `A scheme can include at most ${MAX_SCHEME_SERVICES} map services`,
      ),
    }
  }

  return {
    ok: true,
    scheme: {
      id: rawId || nextSchemeId(),
      name,
      serviceIds,
      readonly: false,
      updatedAt: Date.now(),
    },
  }
}

/** 解析磁盘 JSON 为合法的方案状态（始终保证默认方案在首位且只读）。 / Parse persisted JSON into a valid schemes state (always keeps the read-only default scheme first). */
export function parseBasemapSchemes(raw: string): BasemapSchemesState {
  try {
    const parsed = JSON.parse(raw) as { activeSchemeId?: unknown; schemes?: unknown }
    const list = Array.isArray(parsed?.schemes) ? parsed.schemes : []
    const userSchemes: BasemapScheme[] = []
    const seen = new Set<string>([...PRESET_SCHEME_IDS])
    for (const item of list) {
      const v = validateBasemapSchemeInput(item)
      if (!v.ok || seen.has(v.scheme.id)) continue
      seen.add(v.scheme.id)
      const updatedAt = typeof (item as { updatedAt?: unknown })?.updatedAt === 'number'
        ? (item as { updatedAt: number }).updatedAt
        : v.scheme.updatedAt
      userSchemes.push({ ...v.scheme, updatedAt })
    }
    const schemes = [...presetSchemes(), ...userSchemes]
    const activeRaw = typeof parsed?.activeSchemeId === 'string' ? parsed.activeSchemeId.trim() : DEFAULT_SCHEME_ID
    const activeSchemeId = schemes.some((s) => s.id === activeRaw) ? activeRaw : DEFAULT_SCHEME_ID
    return { activeSchemeId, schemes }
  } catch {
    return emptyBasemapSchemesState()
  }
}

export function upsertBasemapScheme(state: BasemapSchemesState, scheme: BasemapScheme): BasemapSchemesState {
  if (isPresetSchemeId(scheme.id)) return state
  const existing = state.schemes.filter((s) => !isPresetSchemeId(s.id))
  const idx = existing.findIndex((s) => s.id === scheme.id)
  const nextUsers = existing.slice()
  if (idx < 0) nextUsers.push({ ...scheme, readonly: false })
  else nextUsers[idx] = { ...scheme, readonly: false }
  return {
    activeSchemeId: state.activeSchemeId,
    schemes: [...presetSchemes(), ...nextUsers],
  }
}

export function removeBasemapScheme(state: BasemapSchemesState, id: string): BasemapSchemesState {
  if (!id || isPresetSchemeId(id)) return state
  const nextSchemes = state.schemes.filter((s) => isPresetSchemeId(s.id) || s.id !== id)
  const activeSchemeId = state.activeSchemeId === id ? DEFAULT_SCHEME_ID : state.activeSchemeId
  return { activeSchemeId, schemes: nextSchemes }
}

export function setActiveBasemapScheme(state: BasemapSchemesState, id: string): BasemapSchemesState {
  if (!state.schemes.some((s) => s.id === id)) return state
  return { ...state, activeSchemeId: id }
}

/**
 * 将当前激活方案解析为按顺序排列的 `BaseMapDef[]`，供新打开的 DuckMap 使用。
 * 若用户自定义方案引用的自定义服务全部被删除，则自动兜底回默认方案（BASE_MAPS）。
 * Resolve the active scheme into an ordered `BaseMapDef[]` for newly opened DuckMap instances,
 * falling back to the default scheme (`BASE_MAPS`) if all referenced custom services were deleted.
 */
export function resolveActiveSchemeBaseMaps(
  state: BasemapSchemesState,
  catalog: CatalogMapService[],
): { schemeId: string; schemeName: string; maps: BaseMapDef[] } {
  const active = state.schemes.find((s) => s.id === state.activeSchemeId) ?? defaultBasemapScheme()
  const byId = new Map<string, CatalogMapService>()
  for (const s of BUILTIN_MAP_SERVICES) byId.set(s.id, s)
  for (const s of catalog) byId.set(s.id, s)

  const maps: BaseMapDef[] = []
  for (const sid of active.serviceIds) {
    const svc = byId.get(sid)
    if (!svc) continue
    maps.push(catalogServiceToBaseMapDef(svc))
  }
  if (maps.length === 0) {
    return {
      schemeId: DEFAULT_SCHEME_ID,
      schemeName: DEFAULT_SCHEME_NAME,
      maps: [...BASE_MAPS],
    }
  }
  return {
    schemeId: active.id,
    schemeName: active.name,
    maps,
  }
}
