/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * MCP 工具档位（`--profile full|lite` / profile 环境变量）：
 * - `full`（默认）：暴露全部核心工具 + MCP 编排工具 + 外部扩展工具；
 * - `lite`：仅暴露 16 个已验证的高频工具（5 个编排工具 + 11 个核心工具），并用一句精炼英文描述替换冗长说明，
 *   在不改变任何 `inputSchema` 的前提下显著压缩上下文占用。
 *
 * MCP tool profiles (`--profile full|lite` / profile environment variable):
 * - `full` (default): exposes all core tools + MCP orchestration tools + external extension tools;
 * - `lite`: exposes exactly 16 verified high-frequency tools (5 orchestration + 11 core) with one-sentence English
 *   descriptions while keeping every `inputSchema` unchanged, dramatically reducing context size.
 */
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'

export type McpToolProfile = 'full' | 'lite'

/** 工具档位环境变量名（运行时拼接，避免与保留前缀词表冲突）。 / Tool profile env var name (joined at runtime to avoid reserved-prefix collisions). */
export const PROFILE_ENV_KEY = ['DUCKMAP', 'PROFILE'].join('_')

/** MCP 桥接层本地编排工具名集合（由 MCP 桥接独立暴露，避免与 `@duckmap/core` 同名工具重复）。 */
export const MCP_ORCHESTRATION_TOOL_NAMES = [
  'webgis_session',
  'webgis_open_workbench',
  'webgis_get_state',
  'webgis_navigate',
  'webgis_get_export_image',
] as const

export const MCP_ORCHESTRATION_TOOL_NAME_SET: ReadonlySet<string> = new Set(MCP_ORCHESTRATION_TOOL_NAMES)

/** lite 档位精确白名单（顺序即 tools/list 输出顺序）。 / Exact lite allowlist (order defines tools/list output order). */
export const LITE_PROFILE_TOOLS = [
  // Orchestration (5)
  ...MCP_ORCHESTRATION_TOOL_NAMES,
  // Core (11)
  'webgis_inspect_file',
  'webgis_list_dataset_layers',
  'webgis_load_dataset',
  'webgis_list_layers',
  'webgis_layer_info',
  'webgis_sql_layer',
  'webgis_spatial_filter',
  'webgis_set_layer_thematic',
  'webgis_geocode',
  'webgis_export_layer',
  'webgis_export_project',
] as const

export const LITE_PROFILE_TOOL_SET: ReadonlySet<string> = new Set(LITE_PROFILE_TOOLS)

/** lite 档位每个工具的一句精炼英文描述（不改变 inputSchema）。 / One-sentence English description per lite tool (inputSchema untouched). */
export const LITE_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  webgis_session:
    'Manage isolated map canvases with list, create, switch, resume, close, and set_workdir actions.',
  webgis_open_workbench:
    'Return the live DuckMap Workbench URL for the active or specified session, optionally in desktop or embedded mode.',
  webgis_get_state:
    "Inspect the current session's workspace binding, basemap, layers, layer groups, and workbench URLs.",
  webgis_navigate:
    'Pan and zoom the live map canvas to a longitude, latitude, and optional zoom level.',
  webgis_get_export_image:
    'Fetch the most recently exported map PNG or screenshot as a native image for visual inspection and returns savedPath',
  webgis_inspect_file:
    'Inspect sheets, headers, row count, coordinate or address columns, and sample rows of a local Excel, CSV, or GeoJSON file without loading it.',
  webgis_list_dataset_layers:
    'Probe a local or remote spatial data file and list its available layers without loading them.',
  webgis_load_dataset:
    'Load a supported spatial file (CSV, Excel, GeoJSON, shapefile, GeoPackage, GeoParquet, FlatGeobuf, KML/GPX, tile archive, and more) as a new map layer.',
  webgis_list_layers:
    'List all map layers with their ids, names, feature counts, bounding boxes, geometry types, and visibility.',
  webgis_layer_info:
    'Return full metadata for one layer, including attribute fields, source, definition query, legend visibility, and zoom range.',
  webgis_sql_layer:
    'Run a read-only SQL query against a DuckDB-backed layer table and materialize spatial results as a new layer.',
  webgis_spatial_filter:
    'Filter a layer by bounding box, distance, polygon, or intersection with another layer.',
  webgis_set_layer_thematic:
    'Style a layer with choropleth or categorical colors based on an attribute field.',
  webgis_geocode:
    'Geocode addresses or regions into a new point or polygon layer using offline China data, Amap, or OpenStreetMap Nominatim.',
  webgis_export_layer:
    "Export a layer's current features to a CSV or GeoJSON file.",
  webgis_export_project:
    'Export the current map project as a .dmap, .dmapkg, .rgis, or .rgispkg file.',
}

export function normalizeToolProfile(raw: unknown): McpToolProfile | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim().toLowerCase()
  return value === 'full' || value === 'lite' ? value : undefined
}

/** 解析生效档位：显式参数 > profile 环境变量 > 默认 `full`。 / Resolve the active profile: explicit arg > profile env var > default `full`. */
export function resolveToolProfile(
  explicit?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): McpToolProfile {
  return normalizeToolProfile(explicit) ?? normalizeToolProfile(env[PROFILE_ENV_KEY]) ?? 'full'
}

export function isToolAllowedInProfile(name: string, profile: McpToolProfile): boolean {
  return profile === 'full' || LITE_PROFILE_TOOL_SET.has(name)
}

/** 按档位过滤并重写 lite 描述；`full` 原样返回全部工具（含扩展工具）。 / Filter/rewrite tools by profile; `full` returns everything unchanged (including extension tools). */
export function applyToolProfile(tools: readonly Tool[], profile: McpToolProfile): Tool[] {
  if (profile === 'full') return [...tools]
  const byName = new Map<string, Tool>()
  for (const tool of tools) byName.set(tool.name, tool)
  const out: Tool[] = []
  for (const name of LITE_PROFILE_TOOLS) {
    const tool = byName.get(name)
    if (!tool) continue
    const description = LITE_TOOL_DESCRIPTIONS[name]
    out.push(description ? { ...tool, description } : { ...tool })
  }
  return out
}

export function toolDisabledInProfileResult(name: string, profile: McpToolProfile): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          code: 'TOOL_DISABLED_IN_PROFILE',
          message: `Tool "${name}" is not available in the "${profile}" profile. Switch to the full profile to enable it.`,
        }),
      },
    ],
  }
}
