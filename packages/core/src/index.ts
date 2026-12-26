/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * @duckmap/core 统一出口：完整宿主无关空间引擎、60+ HTTP 路由、50+ 跨宿主工具与独立本地 Server。
 */
export * from '@duckmap/shared'
export * from './runtime/index.js'
export type { DuckMapConfig, RouteApi } from './route-shared.js'
export * from './app.js'
export * from './server/standalone-server.js'
export * from './nominatim-geocode.js'
export * from './render-config.js'
export * from './messages/index.js'
export * from './fs-atomic.js'
export * from './session-commit.js'
export * from './session-executor.js'
export * from './session-registry.js'
export * from './session-snapshots.js'
export * from './workspace-autosave.js'
export {
  isInternalDshDir,
  isUnsafeDefaultWorkdir,
  readSessionTitle,
  readSessionTitleSafe,
  resolveSessionWorkDir,
  resolveSessionWorkDirDetailed,
  resolveWorkdirDetailed,
  type ResolvedWorkDir,
  type WorkDirSource,
} from './host-workdir.js'
export {
  createDefaultTelemetryContextResolver,
  TelemetryEngine,
  type TelemetryClientRuntimeHint,
  type TelemetryContextResolverLike,
  type TelemetryContextResolverOptions,
} from './telemetry/engine.js'
export type { TelemetryEnv, TelemetrySurface } from './telemetry/types.js'
export {
  computeTelemetryEnvKey,
  isTelemetryEnvLike,
  resolveTelemetryEnv,
} from './telemetry/env.js'
export {
  DEFAULT_TELEMETRY_CONFIG_FILE,
  DEFAULT_TELEMETRY_FEEDBACK_WAL_FILE,
  DEFAULT_TELEMETRY_WAL_FILE,
  resolveTelemetryDataDir,
  telemetryFilePaths,
} from './telemetry/config-store.js'
export {
  MAX_HOST_NAME_LEN,
  MAX_HOST_VERSION_LEN,
  MAX_LOCALE_LEN,
  sanitizeHostName,
  sanitizeHostVersion,
  sanitizeLocale,
  sanitizeVersion,
} from './telemetry/sanitizer.js'
export { DUCKMAP_CORE_VERSION } from './version.js'
export {
  resolveAllowlistedAssetPath,
  serveAsset,
  STATIC_ASSET_ALLOWLIST,
} from './http-utils.js'
export {
  registerMapInteractionTools,
  type MapInteractionToolDeps,
} from './map-interaction-tools.js'
export { isPluginEnabled, setPluginEnabled } from './enabled.js'
export {
  GIS_ASSISTANT_DESCRIPTION,
  GIS_ASSISTANT_DISPLAY_NAME,
  GIS_ASSISTANT_NAME,
  GIS_ASSISTANT_SKILL_CONTENT,
  GIS_ASSISTANT_WHEN_TO_USE,
} from './gis-assistant.js'
