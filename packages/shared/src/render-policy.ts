/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 渲染路由策略（借鉴开源方案 §八：什么时候用 deck.gl、什么时候用 maplibre）。
 *
 * 硬规则（优先级最高）：
 * - 数据已是 Arrow → 只能 deck（maplibre-native 吃不了）；
 * - deck 特效模式（arc/trips/wall/radial）→ 恒 deck；
 * - supercluster 计数气泡 UI → 绑定 maplibre GeoJSON source（恒 maplibre）。
 * 其余按真实行数分档：>10 万强制 deck 原始点（GPU instancing 到 10^6~10^7 才吃力）；
 * 5万~10万交用户选择（默认存 maplibre，由工具层的 need_confirm 承担询问）；≤5 万 maplibre。
 *
 * Rendering-route policy (borrowing from the open-source plan, section 8: when to use deck.gl and when to use maplibre).
 * Hard rules (highest priority):
 * - Data already in Arrow -> deck only (maplibre-native cannot consume it);
 * - deck effect modes (arc/trips/wall/radial) -> always deck;
 * - supercluster count-bubble UI -> bound to a maplibre GeoJSON source (always maplibre).
 * Everything else is tiered by actual row count: >100k forces deck raw points (GPU instancing only struggles at 10^6-10^7);
 * 50k-100k is left to the user (defaults to maplibre; the tool layer's need_confirm asks); <=50k uses maplibre.
 */
import type { DisplayMode } from './wire-types.js'

export type Renderer = 'maplibre' | 'deck' | 'user-choice'

export interface RenderSpec {
  /** 展示方式（DisplayMode）。 / Display mode (DisplayMode). */
  mode: DisplayMode
  /** 真实行数（duckTable 总行数；不是 geojson.featureCount——未物化图层 geojson 只是抽样）。 / Actual row count (duckTable total rows; not geojson.featureCount -- for unmaterialized layers geojson is only a sample). */
  actualCount: number
  /** 是否已全量物化（有 duckTable → false：geojson 是抽样，真数据在内存表/Arrow 路由）。 / Whether fully materialized (duckTable present -> false: geojson is a sample and the real data lives in the in-memory table / Arrow route). */
  materialized: boolean
  /** 数据形态：arrow=有 Arrow 二进制路由（大文件图层）；geojson=只有 GeoJSON。 / Data form: arrow = an Arrow binary route exists (large-file layers); geojson = only GeoJSON is available. */
  dataFormat: 'geojson' | 'arrow'
  /** 是否必须 supercluster 聚合（用户显式 cluster:'on' 等）。 / Whether supercluster aggregation is mandatory (e.g., the user explicitly set cluster:'on'). */
  needSupercluster?: boolean
}

/** 缩放分级密度阈值表：zoom ≤ 各档 → 对应抽样条数；高于最后一档 → 全量。
 *  支持用户自定义初始抽样阈值 `baseTier`（默认 50,000）：低缩放按 `baseTier`，
 *  zoom 15 按 `max(200_000, baseTier * 2)`，zoom 16 按 `max(600_000, baseTier * 4)`，17+ 全量。
 */
function resolveZoomArrowTiers(baseTier = CHOICE_FROM): Array<[maxZoom: number, count: number]> {
  const t1 = Math.max(RENDER_THRESHOLD_MIN, Math.min(RENDER_THRESHOLD_MAX, Math.round(baseTier)))
  const t2 = Math.max(200_000, t1 * 2)
  const t3 = Math.max(600_000, t1 * 4)
  return [
    [14, t1],
    [15, t2],
    [16, t3],
  ]
}

/** arrow 点图层按 zoom 的目标条数（min 收敛：小图层自然返回全量）。 / Target count for arrow point layers at a given zoom (min-converged: small layers naturally return everything). */
export function arrowCountForZoom(zoom: number, totalCount: number, baseTier = CHOICE_FROM): number {
  for (const [maxZoom, count] of resolveZoomArrowTiers(baseTier)) {
    if (zoom <= maxZoom) return Math.min(count, totalCount)
  }
  return totalCount
}

/** 当前分档的下一档（用于预取预热）；当前已是全量返回 null。 / The tier after the current one (used for prefetch warm-up); null when already at full data. */
export function nextArrowCount(current: number, totalCount: number, baseTier = CHOICE_FROM): number | null {
  if (current >= totalCount) return null
  for (const [, count] of resolveZoomArrowTiers(baseTier)) {
    if (count > current && count < totalCount) return count
  }
  return totalCount
}

/** 超过此真实行数强制 deck 原始点。 / Above this actual row count, force deck raw points. */
export const DECK_FROM = 100_000
/** 超过此真实行数进入「用户选择」灰色地带（默认存 maplibre）。 / Above this actual row count, enter the "user choice" gray zone (defaults to maplibre). */
export const CHOICE_FROM = 50_000

/** 用户可配置的大图层抽样与渲染阈值边界。 */
export const RENDER_THRESHOLD_MIN = 5_000
export const RENDER_THRESHOLD_MAX = 500_000
export const DECK_THRESHOLD_MAX = 1_000_000
export const RENDER_THRESHOLD_PRESETS = [20_000, 50_000, 100_000, 200_000] as const

export type SamplingStrategy = 'spatial-grid' | 'uniform'

/** 用户可在设置面板动态调整的渲染与抽样配置。 */
export interface RenderConfig {
  /** 要素抽样阈值（默认 50,000）：≤ 该值全量渲染，> 该值自动抽样展示（底层全量仍保留在 DuckDB 中）。 */
  sampleThreshold: number
  /** Deck.gl GPU 渲染自动切换阈值（默认 100,000，始终 ≥ sampleThreshold）。 */
  deckThreshold: number
  /** 超阈值抽样策略：'spatial-grid'（默认：2D 空间网格分层轮询，杜绝空白）| 'uniform'（均匀随机）。 */
  samplingStrategy: SamplingStrategy
}

export const DEFAULT_RENDER_CONFIG: Readonly<RenderConfig> = Object.freeze({
  sampleThreshold: CHOICE_FROM,
  deckThreshold: DECK_FROM,
  samplingStrategy: 'spatial-grid',
})

/** 校验并归一化渲染配置（自动钳制边界并保证 deckThreshold >= sampleThreshold）。 */
export function normalizeRenderConfig(
  raw: unknown,
  fallback: RenderConfig = DEFAULT_RENDER_CONFIG,
): RenderConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const sRaw = Number(obj.sampleThreshold)
  const sampleThreshold = Number.isFinite(sRaw)
    ? Math.max(RENDER_THRESHOLD_MIN, Math.min(RENDER_THRESHOLD_MAX, Math.round(sRaw)))
    : fallback.sampleThreshold

  const dRaw = Number(obj.deckThreshold)
  const deckBase = Number.isFinite(dRaw)
    ? Math.max(RENDER_THRESHOLD_MIN, Math.min(DECK_THRESHOLD_MAX, Math.round(dRaw)))
    : fallback.deckThreshold
  const deckThreshold = Math.max(sampleThreshold, deckBase)

  const samplingStrategy: SamplingStrategy =
    obj.samplingStrategy === 'uniform'
      ? 'uniform'
      : obj.samplingStrategy === 'spatial-grid'
        ? 'spatial-grid'
        : fallback.samplingStrategy

  return { sampleThreshold, deckThreshold, samplingStrategy }
}

/** deck.gl 专属特效模式（maplibre 做不了），恒走 deck。 / deck.gl-only effect modes (maplibre cannot do them); always use deck. */
export const DECK_EFFECT_MODES: ReadonlySet<DisplayMode> = new Set(['arc', 'trips', 'wall', 'radial', 'tile3d'])

export function pickRenderer(
  spec: RenderSpec,
  thresholds?: { choiceFrom?: number; deckFrom?: number },
): Renderer {
  const choiceFrom = thresholds?.choiceFrom ?? CHOICE_FROM
  const deckFrom = Math.max(choiceFrom, thresholds?.deckFrom ?? DECK_FROM)
  if (spec.dataFormat === 'arrow') return 'deck' // 硬规则：Arrow 只能 deck / Hard rule: Arrow can only use deck
  if (DECK_EFFECT_MODES.has(spec.mode)) return 'deck' // 硬规则：deck 专属效果 / Hard rule: deck-only effects
  if (spec.needSupercluster) return 'maplibre' // 硬规则：supercluster 绑定 maplibre GeoJSON source / Hard rule: supercluster binds to a maplibre GeoJSON source
  if (spec.actualCount > deckFrom) return 'deck' // >deckFrom 强制 deck 原始点 / >deckFrom forces deck raw points
  if (spec.actualCount > choiceFrom) return 'user-choice' // choiceFrom~deckFrom 交用户 / choiceFrom-deckFrom left to the user
  return 'maplibre' // 默认 / Default
}
