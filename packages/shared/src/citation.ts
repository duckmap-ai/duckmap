/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Structured factual citation metadata for tool results and audit entries.
 * Zero Node / zero DOM / zero React dependencies.
 */

export const CITATION_SOURCE_MAX = 160
export const CITATION_TOOL_MAX = 80
export const CITATION_QUERY_MAX = 240
export const CITATION_CRS_MAX = 40

export interface ResultCitation {
  /** Sanitized basename, relative workspace path, or redacted host/table label (no absolute home paths or URL credentials). */
  source: string
  /** Tool identifier that produced the result. */
  tool: string
  /** Optional single-line redacted SQL/parameter summary (<= 240 chars). */
  query?: string
  /** Row / feature count returned or exported by this step. */
  rowCount?: number
  /** Full underlying row count when known (differs from rowCount on sampled previews). */
  totalCount?: number
  /** True when the operation ran over a preview sample instead of the full dataset. */
  sampled?: boolean
  /** True when the result was truncated by a row cap or display limit. */
  truncated?: boolean
  /** Coordinate reference system identifier if known (e.g. EPSG:4326). */
  crs?: string
  /** ISO 8601 UTC timestamp when the result was computed. */
  computedAt: string
}

const URL_RE = /^([a-z][a-z0-9+.-]*):\/\//i
const SECRET_PARAM_RE = /([?&](?:key|token|access_token|api_key|apikey|secret|password|sig|signature|auth)=)[^&#\s]*/gi
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi

/** Sanitize a file path or remote URL into a compact, leak-free source label. */
export function sanitizeCitationSource(raw: string | undefined | null): string {
  const input = typeof raw === 'string' ? raw.trim() : ''
  if (!input) return 'session-layer'

  if (URL_RE.test(input)) {
    const stripped = input
      .replace(/:\/\/[^/@\s]+@/, '://')
      .replace(/[#?].*$/, '')
      .replace(SECRET_PARAM_RE, '$1***')
    return stripped.slice(0, CITATION_SOURCE_MAX)
  }

  // Strip local absolute directory prefixes (keep only the filename/last segment).
  const normalized = input.replace(/\\/g, '/').replace(/\/+$/, '')
  const segments = normalized.split('/').filter(Boolean)
  const leaf = segments.length > 0 ? segments[segments.length - 1]! : normalized
  return leaf.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, CITATION_SOURCE_MAX) || 'session-layer'
}

/** Collapse whitespace and redact common secrets from a query summary string. */
export function sanitizeCitationQuery(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined
  const collapsed = raw
    .replace(BEARER_RE, 'Bearer ***')
    .replace(SECRET_PARAM_RE, '$1***')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!collapsed) return undefined
  return collapsed.length > CITATION_QUERY_MAX
    ? `${collapsed.slice(0, CITATION_QUERY_MAX - 1)}…`
    : collapsed
}

export function buildResultCitation(input: {
  source?: string | null
  tool: string
  query?: string | null
  rowCount?: number
  totalCount?: number
  sampled?: boolean
  truncated?: boolean
  crs?: string | null
  computedAt?: string
}): ResultCitation {
  const tool = input.tool.trim().slice(0, CITATION_TOOL_MAX) || 'duckmap'
  const query = sanitizeCitationQuery(input.query)
  const rowCount = typeof input.rowCount === 'number' && Number.isFinite(input.rowCount) && input.rowCount >= 0
    ? Math.floor(input.rowCount)
    : undefined
  const totalCount = typeof input.totalCount === 'number' && Number.isFinite(input.totalCount) && input.totalCount >= 0
    ? Math.floor(input.totalCount)
    : undefined
  const crs = typeof input.crs === 'string' && input.crs.trim()
    ? input.crs.trim().slice(0, CITATION_CRS_MAX)
    : undefined
  const computedAt = typeof input.computedAt === 'string' && !Number.isNaN(Date.parse(input.computedAt))
    ? input.computedAt
    : new Date().toISOString()

  return {
    source: sanitizeCitationSource(input.source),
    tool,
    ...(query ? { query } : {}),
    ...(rowCount !== undefined ? { rowCount } : {}),
    ...(totalCount !== undefined ? { totalCount } : {}),
    ...(input.sampled === true ? { sampled: true } : {}),
    ...(input.truncated === true ? { truncated: true } : {}),
    ...(crs ? { crs } : {}),
    computedAt,
  }
}

export function normalizeResultCitation(raw: unknown): ResultCitation | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (typeof o.tool !== 'string' || !o.tool.trim()) return undefined
  if (typeof o.source !== 'string' || !o.source.trim()) return undefined
  if (typeof o.computedAt !== 'string' || Number.isNaN(Date.parse(o.computedAt))) return undefined
  return buildResultCitation({
    source: o.source,
    tool: o.tool,
    query: typeof o.query === 'string' ? o.query : undefined,
    rowCount: typeof o.rowCount === 'number' ? o.rowCount : undefined,
    totalCount: typeof o.totalCount === 'number' ? o.totalCount : undefined,
    sampled: o.sampled === true,
    truncated: o.truncated === true,
    crs: typeof o.crs === 'string' ? o.crs : undefined,
    computedAt: o.computedAt,
  })
}

export function cloneResultCitation(citation: ResultCitation): ResultCitation {
  return { ...citation }
}

function formatUtcShort(iso: string): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')
}

/** Format a compact, paste-ready Markdown factual footnote for reports and answers. */
export function formatCitationMarkdown(citation: ResultCitation): string {
  const parts: string[] = [
    `\`${citation.source}\``,
    `\`${citation.tool}\``,
  ]
  if (citation.query) parts.push(`\`${citation.query}\``)
  if (citation.rowCount !== undefined) {
    const scope = citation.sampled
      ? (citation.totalCount !== undefined ? `sample of ${citation.totalCount.toLocaleString('en-US')}` : 'sample')
      : 'full'
    const trunc = citation.truncated ? ', truncated' : ''
    parts.push(`${citation.rowCount.toLocaleString('en-US')} rows (${scope}${trunc})`)
  } else if (citation.totalCount !== undefined) {
    parts.push(`${citation.totalCount.toLocaleString('en-US')} rows`)
  }
  if (citation.crs) parts.push(citation.crs)
  parts.push(formatUtcShort(citation.computedAt))
  return `> Source: ${parts.join(' · ')}`
}
