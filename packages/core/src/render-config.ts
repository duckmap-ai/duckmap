/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 用户可配置的渲染与抽样阈值管理（运行态 + `<dataDir>/webgis-render.json` 持久化）。
 *
 * 修改后立即生效（无需重启服务）：
 * - 同步更新全局 `DuckDbEngine.setThreshold(sampleThreshold)`；
 * - `makeResultLayer` / `handleArrow` / `geometrySampleRows` / `loadCsvSourceData` / `loadJsVectorLayer`
 *   实时读取 `getRenderConfig()` 的 `sampleThreshold`、`deckThreshold` 与 `samplingStrategy`；
 * - `/webgis/state` 下发 `renderConfig`，前端 Deck.gl 分级密度自动同步。
 */
import { readFile } from 'node:fs/promises'
import { writeFileAtomic } from './fs-atomic.js'
import {
  DEFAULT_RENDER_CONFIG,
  normalizeRenderConfig,
  type RenderConfig,
} from '@duckmap/shared/render-policy'

let current: RenderConfig = { ...DEFAULT_RENDER_CONFIG }

export function getRenderConfig(): RenderConfig {
  return { ...current }
}

export function setRenderConfig(patch: Partial<RenderConfig>): RenderConfig {
  current = normalizeRenderConfig({ ...current, ...patch }, current)
  return { ...current }
}

export function resetRenderConfig(): RenderConfig {
  current = { ...DEFAULT_RENDER_CONFIG }
  return { ...current }
}

export async function readRenderConfigFile(file: string): Promise<RenderConfig> {
  try {
    const raw = await readFile(file, 'utf8')
    return normalizeRenderConfig(JSON.parse(raw), DEFAULT_RENDER_CONFIG)
  } catch {
    return { ...DEFAULT_RENDER_CONFIG }
  }
}

export async function loadRenderConfig(
  file: string,
  onApplied?: (cfg: RenderConfig) => void,
): Promise<RenderConfig> {
  current = await readRenderConfigFile(file)
  onApplied?.(current)
  return { ...current }
}

export async function saveRenderConfig(cfg: RenderConfig, file: string): Promise<RenderConfig> {
  current = normalizeRenderConfig(cfg, current)
  await writeFileAtomic(file, JSON.stringify(current, null, 2))
  return { ...current }
}
