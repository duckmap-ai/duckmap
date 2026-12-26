/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Pure formatting & argument parsing helpers for the `duckmap` CLI.
 * stdout receives ONLY structured JSON or Markdown tables; diagnostics belong on stderr.
 */

export type CliOutputFormat = 'json' | 'md'

export interface ParsedToolCallOutput {
  ok: boolean
  isError: boolean
  data: unknown
  rawText: string | null
  hasImage: boolean
}

export function isHttpUrl(raw: string): boolean {
  return /^https?:\/\//i.test(raw.trim())
}

export function sanitizeExportStem(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80)
  return cleaned || 'layer'
}

/** Extract structured JSON payload from an MCP `CallToolResult`-shaped response. */
export function unwrapToolContent(response: {
  ok?: boolean
  isError?: boolean
  content?: Array<Record<string, unknown>>
  code?: string
  message?: string
}): ParsedToolCallOutput {
  const content = Array.isArray(response.content) ? response.content : []
  const hasImage = content.some((b) => b && b.type === 'image')
  let rawText: string | null = null
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      rawText = block.text
      break
    }
  }
  let parsed: unknown = null
  if (rawText !== null) {
    try {
      parsed = JSON.parse(rawText)
    } catch {
      parsed = { text: rawText }
    }
  } else if (response.code || response.message) {
    parsed = {
      ok: Boolean(response.ok),
      ...(response.code ? { code: response.code } : {}),
      ...(response.message ? { message: response.message } : {}),
    }
  } else {
    parsed = { ok: Boolean(response.ok) }
  }

  const innerOk =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'ok' in parsed
      ? (parsed as Record<string, unknown>).ok !== false
      : true
  const isError = response.isError === true || response.ok === false || !innerOk
  return {
    ok: !isError,
    isError,
    data: parsed,
    rawText,
    hasImage,
  }
}

function mdCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  let text: string
  if (typeof value === 'string') text = value
  else if (typeof value === 'number' || typeof value === 'boolean') text = String(value)
  else text = JSON.stringify(value)
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 120)
}

function renderRecordsTable(rows: Array<Record<string, unknown>>, preferredCols?: string[]): string {
  if (rows.length === 0) return '_(empty)_'
  const colSet = new Set<string>()
  if (preferredCols) {
    for (const c of preferredCols) {
      if (rows.some((r) => c in r && r[c] !== undefined)) colSet.add(c)
    }
  }
  if (colSet.size === 0) {
    for (const r of rows) {
      for (const k of Object.keys(r)) colSet.add(k)
    }
  }
  const cols = [...colSet]
  const header = `| ${cols.join(' | ')} |`
  const sep = `| ${cols.map(() => '---').join(' | ')} |`
  const body = rows.map((r) => `| ${cols.map((c) => mdCell(r[c])).join(' | ')} |`)
  return [header, sep, ...body].join('\n')
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Format any CLI output payload as compact JSON or human-readable Markdown. */
export function formatCliOutput(data: unknown, format: CliOutputFormat): string {
  if (format === 'json') {
    return JSON.stringify(data, null, 2)
  }

  if (Array.isArray(data)) {
    const records = data.filter(isObjectRecord)
    if (records.length === data.length) return renderRecordsTable(records)
    return data.map((item) => `- ${mdCell(item)}`).join('\n')
  }

  if (!isObjectRecord(data)) {
    return String(data ?? '')
  }

  // Prefer tabular rendering for common DuckMap responses
  if (Array.isArray(data.sessions)) {
    const rows = data.sessions.filter(isObjectRecord).map((s) => ({
      id: s.id,
      active: s.active ? 'yes' : 'no',
      leased: s.leased ? 'yes' : 'no',
      dehydrated: s.dehydrated ? 'yes' : 'no',
      workdir: isObjectRecord(s.workspace) ? s.workspace.dir ?? '' : '',
      workbenchUrl: s.workbenchUrl ?? '',
    }))
    return renderRecordsTable(rows, ['id', 'active', 'leased', 'dehydrated', 'workdir', 'workbenchUrl'])
  }

  if (Array.isArray(data.tools)) {
    const rows = data.tools.filter(isObjectRecord).map((t) => ({
      name: t.name,
      description: t.description ?? '',
    }))
    return renderRecordsTable(rows, ['name', 'description'])
  }

  if (Array.isArray(data.layers)) {
    const rows = data.layers.filter(isObjectRecord)
    const table = renderRecordsTable(rows, ['id', 'name', 'geometryType', 'featureCount', 'visible'])
    const extras: string[] = []
    if (typeof data.workbenchUrl === 'string') extras.push(`workbench: ${data.workbenchUrl}`)
    if (isObjectRecord(data.workspace) && data.workspace.dir) extras.push(`workspace: ${String(data.workspace.dir)}`)
    return extras.length > 0 ? `${extras.join('\n')}\n\n${table}` : table
  }

  if (Array.isArray(data.rows) && data.rows.every(isObjectRecord)) {
    const cols = Array.isArray(data.columns) ? data.columns.map(String) : undefined
    const table = renderRecordsTable(data.rows as Array<Record<string, unknown>>, cols)
    const meta: string[] = []
    if (data.rowCount !== undefined) meta.push(`rows: ${String(data.rowCount)}`)
    if (data.count !== undefined) meta.push(`total: ${String(data.count)}`)
    if (data.truncated === true) meta.push('truncated: true')
    return meta.length > 0 ? `${meta.join(' | ')}\n\n${table}` : table
  }

  if (Array.isArray(data.sampleRows) && data.sampleRows.every(isObjectRecord)) {
    const lines: string[] = []
    if (data.format) lines.push(`format: ${String(data.format)}`)
    if (data.selectedSheet) lines.push(`sheet: ${String(data.selectedSheet)}`)
    if (data.rowCount !== undefined) lines.push(`rows: ${String(data.rowCount)}`)
    if (Array.isArray(data.headers)) lines.push(`headers: ${data.headers.map(String).join(', ')}`)
    if (data.coordColumns) lines.push(`coordColumns: ${JSON.stringify(data.coordColumns)}`)
    if (data.addressColumn) lines.push(`addressColumn: ${String(data.addressColumn)}`)
    const table = renderRecordsTable(data.sampleRows as Array<Record<string, unknown>>)
    return lines.length > 0 ? `${lines.join('\n')}\n\n${table}` : table
  }

  // Fallback: compact key-value Markdown table
  const kvRows = Object.entries(data).map(([key, value]) => ({ key, value }))
  return renderRecordsTable(kvRows, ['key', 'value'])
}
