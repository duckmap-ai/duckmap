/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Pure content builders for the "CLI & AI" workbench dialog.
 * Mirrors `packages/adapter-mcp/skills/duckmap/SKILL.md` (zero React deps).
 */

export const DUCKMAP_CLI_INSTALL_CMD = 'npm install -g duckmap-mcp@next'
export const DUCKMAP_MCP_LITE_CMD = 'duckmap mcp --profile lite'

/** 10-line open-source agent instructions (copy-paste into any AI assistant). */
export const DUCKMAP_CLI_SKILL_SNIPPET = [
  'DuckMap is installed on this machine. Its command, `duckmap`, runs local DuckDB spatial analytics and renders interactive maps in the DuckMap window.',
  '',
  '- Start with `duckmap --help` for commands and options.',
  '- Inspect local data before mapping or writing SQL: `duckmap inspect ./data.csv` (use `--layers` for multi-layer spatial files).',
  '- Check the active map window and workspace: `duckmap open --state`.',
  '- Load data, list layers, or run read-only SQL: `duckmap load <file>`, `duckmap layers`, `duckmap sql "SELECT ... FROM __layer__" --layer <id>`.',
  '- Call any registered tool directly when needed: `duckmap tools` and `duckmap call <tool> \'{"...":...}\'`.',
  '- Export open formats: `duckmap export csv|geojson --layer <id>` or `duckmap export dmap|dmapkg|rgis|rgispkg`. (PNG export requires a connected browser workbench.)',
  '- Compute totals in SQL, not from sample rows; check `truncated` and exit status in JSON output.',
  '- Source files are read-only by default; map projects and default layer exports save under `<cwd>/maps/`.',
  '- Use `--format md` for tables shown to the user, and default JSON when parsing output.',
  '- Answer from returned values and state which command or query produced them.',
].join('\n')

function isSafeSessionToken(raw: string): boolean {
  return /^[A-Za-z0-9._:-]+$/.test(raw)
}

/** Build a ready-to-run CLI command to inspect the current live session. */
export function buildCliQuickCommand(sessionId?: string | null): string {
  const trimmed = sessionId?.trim() ?? ''
  if (trimmed && isSafeSessionToken(trimmed)) {
    return `duckmap open --state --session ${trimmed}`
  }
  return 'duckmap open --state'
}
