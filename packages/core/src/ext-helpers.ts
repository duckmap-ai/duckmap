/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 供扩展包复用的稳定核心辅助函数集合。
 * 保持单向依赖：@duckmap/core 不反向引用任何扩展包。
 */
export {
  makeResultLayer,
  RESULT_COLORS,
  summarize,
  type GisLayer,
} from './geo-processing.js'
export {
  buildThematic,
  type ThematicOptions,
  type ThematicResult,
} from './thematic.js'
export {
  json,
  jsonError,
  notFound,
  readBody,
} from './http-utils.js'
export {
  fail,
  pickText,
  requestLocale,
  say,
  sayT,
} from './i18n.js'
export {
  localizedErrorText,
  localizedErrorTextOr,
  localizeRuntimeList,
  localizeRuntimeText,
} from './runtime-error-i18n.js'
export {
  resolveSessionWorkDirDetailed,
} from './host-workdir.js'
export {
  DUCK_RID,
  DuckDbEngine,
  getDuckDb,
  quoteIdent,
  normalizeValue,
  rowsToGeoJSON,
  buildSpatialSampleQuery,
  adaptiveGridSize,
  fastGeometryAnchor,
  StreamingSpatialSampler,
  type BuildSpatialSampleOptions,
  type SpatialSampleBboxCovering,
  type DuckColumn,
  type DuckDbRow,
} from './duckdb.js'
export { decodeWkb as wkbToGeometry } from './formats/parsers/shared.js'
export type { WebgisState } from './session-state.js'
export type { DuckMapConfig, RouteApi, RouteDef, RouteHandler } from './route-shared.js'
export { route } from './route-shared.js'
export {
  defineCoreTool,
  coreToolToJsonSchema,
  type CoreToolSpec,
  type CoreToolExecContext,
  type CoreToolParamSchema,
} from './runtime/core-tool.js'
export {
  isPluginEnabled,
} from './enabled.js'
export {
  AnalysisActionRecorder,
  analysisActionLabel,
  analysisDomainLabel,
  buildAnalysisDetail,
  classifyAnalysisError,
  filterActionSummary,
  formatAnalysisDuration,
  parseClientAnalysisReport,
  type AnalysisActionHandle,
  type AnalysisBeginInput,
  type AnalysisOutcomeInput,
} from './messages/actions.js'
export {
  markResponseLogged,
  isResponseLogged,
  classifyHttpFailure,
  classifyToolOutcome,
} from './messages/classify.js'
export {
  sanitizeAnalysisActionInfo,
  sanitizeMessageText,
  sanitizeSingleLine,
} from './messages/sanitize.js'
export type {
  AnalysisActionInfo,
  AnalysisActionKey,
  AnalysisActionLinked,
  AnalysisActionStatus,
  AnalysisActionSummary,
  AnalysisActionSurface,
  AnalysisDomain,
  MessageCategory,
  MessageSourceKind,
  SessionMessageEntry,
} from '@duckmap/shared/messages'
