/**
 * 符号系统「展示方式」纯工具：按几何类型过滤可用模式，并清洗各模式的 3D 参数。
 *
 * 关键设计：
 * - 点数据：points / plane / hex / radial
 * - 线数据：arc / trips（另保留 points 作为 2D 回退，避免只能选 3D 模式而无法还原）
 * - 面数据：wall（另保留 points 作为 2D 回退）
 * - 参数键按模式白名单过滤，布尔开关统一用 0/1 传给后端
 */
import type { DisplayMode } from './gis-types.js'
import type { WebgisKey } from './i18n/keys.js'

export type SymbolDisplayMode = 'points' | 'plane' | 'hex' | 'radial' | 'arc' | 'trips' | 'wall'

export type ModeParamKey =
  | 'radius'
  | 'height'
  | 'width'
  | 'speed'
  | 'trail'
  | 'fadeTrail'
  | 'basePath'
  | 'greatCircle'
  | 'flow'

export const SYMBOL_DISPLAY_MODES: readonly SymbolDisplayMode[] = [
  'points',
  'plane',
  'hex',
  'radial',
  'arc',
  'trips',
  'wall',
]

/** 每个展示方式允许携带的参数键（顺序即表单顺序）。 */
export const MODE_PARAM_KEYS: Record<SymbolDisplayMode, readonly ModeParamKey[]> = {
  points: [],
  plane: [],
  hex: [],
  radial: ['radius'],
  arc: ['width', 'greatCircle', 'flow'],
  trips: ['width', 'speed', 'trail', 'fadeTrail', 'basePath'],
  wall: ['height', 'width'],
}

export interface ModeParamLimit {
  min: number
  max: number
  step?: number
  flag?: boolean
}

export const MODE_PARAM_LIMITS: Record<ModeParamKey, ModeParamLimit> = {
  radius: { min: 1, max: 5_000_000, step: 100 },
  height: { min: 1, max: 100_000, step: 10 },
  width: { min: 0, max: 50, step: 0.5 },
  speed: { min: 0.001, max: 10, step: 0.02 },
  trail: { min: 0, max: 100_000_000, step: 1 },
  fadeTrail: { min: 0, max: 1, flag: true },
  basePath: { min: 0, max: 1, flag: true },
  greatCircle: { min: 0, max: 1, flag: true },
  flow: { min: 0, max: 1, flag: true },
}

export const SYMBOL_MODE_LABEL_KEYS: Record<SymbolDisplayMode, WebgisKey> = {
  points: 'style.modePoints',
  plane: 'style.modePlane',
  hex: 'style.modeHex',
  radial: 'style.modeRadial',
  arc: 'style.modeArc',
  trips: 'style.modeTrips',
  wall: 'style.modeWall',
}

export const SYMBOL_MODE_HINT_KEYS: Record<SymbolDisplayMode, WebgisKey> = {
  points: 'style.modeHintPoints',
  plane: 'style.modeHintPlane',
  hex: 'style.modeHintHex',
  radial: 'style.modeHintRadial',
  arc: 'style.modeHintArc',
  trips: 'style.modeHintTrips',
  wall: 'style.modeHintWall',
}

export const MODE_PARAM_LABEL_KEYS: Record<ModeParamKey, WebgisKey> = {
  radius: 'style.paramRadius',
  height: 'style.paramHeight',
  width: 'style.paramWidth',
  speed: 'style.paramSpeed',
  trail: 'style.paramTrail',
  fadeTrail: 'style.paramFadeTrail',
  basePath: 'style.paramBasePath',
  greatCircle: 'style.paramGreatCircle',
  flow: 'style.paramFlow',
}

function hasGeometry(geometryTypes: readonly string[] | undefined, token: string): boolean {
  return (geometryTypes ?? []).some((g) => g.includes(token))
}

/** 仅返回白名单内的展示方式；未知/空几何类型按点数据处理。 */
export function availableDisplayModes(geometryTypes: readonly string[] | undefined): SymbolDisplayMode[] {
  const hasPoint = hasGeometry(geometryTypes, 'Point')
  const hasLine = hasGeometry(geometryTypes, 'LineString')
  const hasPolygon = hasGeometry(geometryTypes, 'Polygon')

  if (hasPoint && !hasLine && !hasPolygon) {
    return ['points', 'plane', 'hex', 'radial']
  }

  const modes: SymbolDisplayMode[] = []
  const needsFallback = hasLine || hasPolygon
  if (needsFallback || (!hasPoint && !hasLine && !hasPolygon)) modes.push('points')
  if (hasLine) modes.push('arc', 'trips')
  if (hasPolygon) modes.push('wall')
  if (!hasLine && !hasPolygon && hasPoint) modes.push('plane', 'hex', 'radial')
  return modes.length > 0 ? modes : ['points']
}

/** 把任意图层/服务端 mode 收敛到符号系统支持的范围，其它（tile3d/raster 等）按 points 处理。 */
export function toSymbolDisplayMode(mode: DisplayMode | string | undefined): SymbolDisplayMode {
  return (SYMBOL_DISPLAY_MODES as readonly string[]).includes(mode ?? '')
    ? (mode as SymbolDisplayMode)
    : 'points'
}

export function isModeParamFlag(key: ModeParamKey): boolean {
  return MODE_PARAM_LIMITS[key].flag === true
}

export function defaultModeParamFlag(key: ModeParamKey): boolean {
  return key === 'fadeTrail'
}

export function isModeParamEnabled(key: ModeParamKey, draft: Record<string, string>): boolean {
  const raw = draft[key]
  if (raw === undefined || raw.trim() === '') return defaultModeParamFlag(key)
  const v = raw.trim().toLowerCase()
  return v === '1' || v === 'true'
}

/** 保留目标模式白名单内的参数，其它模式的参数丢弃。 */
export function filterModeParams(
  mode: SymbolDisplayMode,
  params: Record<string, number> | undefined | null,
): Record<string, number> {
  const source = params ?? {}
  const out: Record<string, number> = {}
  for (const key of MODE_PARAM_KEYS[mode]) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
  }
  return out
}

/** 参数转输入框草稿（数字转字符串；布尔开关仍用 '0'/'1'）。 */
export function formatModeParamDraft(
  params: Record<string, number> | undefined | null,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(params ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = String(value)
  }
  return out
}

/** 从草稿构建可提交参数：按模式白名单 + 数值范围钳制 + 开关转 0/1。 */
export function buildModeParamsFromDraft(
  mode: SymbolDisplayMode,
  draft: Record<string, string>,
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const key of MODE_PARAM_KEYS[mode]) {
    const raw = draft[key]
    if (raw === undefined) continue
    const trimmed = raw.trim()
    if (trimmed === '') continue
    const limit = MODE_PARAM_LIMITS[key]
    if (limit.flag) {
      const lower = trimmed.toLowerCase()
      out[key] = lower === '1' || lower === 'true' ? 1 : 0
      continue
    }
    const n = Number(trimmed)
    if (!Number.isFinite(n)) continue
    out[key] = Math.min(limit.max, Math.max(limit.min, n))
  }
  return out
}
