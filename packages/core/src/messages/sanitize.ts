/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 消息日志文本脱敏与截断（尽力而为，适用于服务端条目与持久化回读）。
 * Best-effort credential redaction and truncation for message-log text.
 */
import {
  SESSION_MESSAGE_CODE_MAX,
  SESSION_MESSAGE_DETAIL_MAX,
  SESSION_MESSAGE_REQUEST_MAX,
  SESSION_MESSAGE_SOURCE_MAX,
  SESSION_MESSAGE_TITLE_MAX,
  ANALYSIS_SUMMARY_STRING_MAX,
  cloneAnalysisActionInfo,
  normalizeAnalysisActionInfo,
  sanitizeAnalysisSummary,
  type AnalysisActionInfo,
  type AnalysisSummaryValue,
} from '@duckmap/shared/messages'

export interface SanitizedMessageText {
  text: string
  redactions: number
}

type RedactionRule = { pattern: RegExp; replacement: string }

const REDACTION_RULES: readonly RedactionRule[] = [
  // schema://user:password@host
  { pattern: /(\b[a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi, replacement: '$1<redacted>@' },
  // Authorization: Bearer <token>
  { pattern: /(\bBearer\s+)(?!<redacted>)[A-Za-z0-9._~+/=-]{8,}/g, replacement: '$1<redacted>' },
  // JSON secret fields
  {
    pattern: /("(?:password|passwd|pwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|authorization)"\s*:\s*")(?!<redacted>)([^"]{3,})(")/gi,
    replacement: '$1<redacted>$3',
  },
  // URL query credentials
  {
    pattern: /([?&](?:key|tk|token|access_token|api_key|apikey|secret|password|passwd|signature|sig)=)(?!<redacted>)([^&#\s"']+)/gi,
    replacement: '$1<redacted>',
  },
  // key=value / key: value credentials in free text
  {
    pattern: /(\b(?:api[_-]?key|apikey|access[_-]?token|token|secret|password|passwd|pwd|signature|amap[_-]?key|tianditu[_-]?key|cesium[_-]?ion[_-]?token|tk|key)\b\s*[=:]\s*["']?)(?!<redacted>)([^\s"'&,;]{3,})/gi,
    replacement: '$1<redacted>',
  },
  // Common token shapes (OpenAI/Anthropic-style, GitHub PAT, AWS access key, JWT)
  {
    pattern: /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
    replacement: '<redacted>',
  },
]

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

export function sanitizeMessageText(raw: unknown, maxLen: number): SanitizedMessageText {
  if (raw === undefined || raw === null) return { text: '', redactions: 0 }
  let text = typeof raw === 'string' ? raw : String(raw)
  text = text.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '')
  let redactions = 0
  for (const rule of REDACTION_RULES) {
    text = text.replace(rule.pattern, (...args: unknown[]) => {
      redactions += 1
      const match = args[0] as string
      let out = rule.replacement
      for (let i = 1; i <= 9; i += 1) {
        const value = args[i]
        out = out.replace(new RegExp(`\\$${i}`, 'g'), typeof value === 'string' ? value : '')
      }
      if (out === match) return match
      // replacement callbacks cannot use replacement patterns; handled above
      return out
    })
  }
  text = text.trim()
  if (text.length > maxLen) {
    text = maxLen > 1 ? `${text.slice(0, maxLen - 1)}…` : text.slice(0, maxLen)
  }
  return { text, redactions }
}

export function sanitizeTitle(raw: unknown): SanitizedMessageText {
  return sanitizeMessageText(raw, SESSION_MESSAGE_TITLE_MAX)
}

export function sanitizeDetail(raw: unknown): SanitizedMessageText {
  return sanitizeMessageText(raw, SESSION_MESSAGE_DETAIL_MAX)
}

export function sanitizeSource(raw: unknown): SanitizedMessageText {
  return sanitizeMessageText(raw, SESSION_MESSAGE_SOURCE_MAX)
}

export function sanitizeCode(raw: unknown): SanitizedMessageText {
  return sanitizeMessageText(raw, SESSION_MESSAGE_CODE_MAX)
}

export function sanitizeRequest(raw: unknown): SanitizedMessageText {
  return sanitizeMessageText(raw, SESSION_MESSAGE_REQUEST_MAX)
}

/** 生成单行摘要（用于卡片标题或 Issue 标题）。 */
export function sanitizeSingleLine(raw: unknown, maxLen: number): SanitizedMessageText {
  const res = sanitizeMessageText(raw, maxLen)
  const text = res.text.replace(/\s+/g, ' ').trim()
  return { text: text.length > maxLen ? `${text.slice(0, Math.max(0, maxLen - 1))}…` : text, redactions: res.redactions }
}

/**
 * 归一化 + 凭据脱敏分析动作信息（摘要字符串、origin、linked 一并清洗）。
 * 非法输入返回 `{ info: null, redactions: 0 }`。
 */
export function sanitizeAnalysisActionInfo(raw: unknown): { info: AnalysisActionInfo | null; redactions: number } {
  const normalized = normalizeAnalysisActionInfo(raw)
  if (!normalized) return { info: null, redactions: 0 }
  let redactions = 0
  const summary = sanitizeAnalysisSummary(normalized.summary)
  for (const [key, value] of Object.entries(summary)) {
    if (typeof value === 'string') {
      const res = sanitizeMessageText(value, ANALYSIS_SUMMARY_STRING_MAX)
      redactions += res.redactions
      summary[key] = res.text
    } else if (Array.isArray(value)) {
      summary[key] = value.map((item) => {
        if (typeof item !== 'string') return item
        const res = sanitizeMessageText(item, 120)
        redactions += res.redactions
        return res.text
      }) as AnalysisSummaryValue
    }
  }
  const info: AnalysisActionInfo = { ...normalized, summary }
  if (normalized.origin) {
    const res = sanitizeSingleLine(normalized.origin, 60)
    redactions += res.redactions
    if (res.text) info.origin = res.text
    else delete info.origin
  }
  if (normalized.linked) {
    const linked: NonNullable<AnalysisActionInfo['linked']> = {}
    for (const field of ['queryId', 'clientQueryId', 'layerId', 'sqlName', 'path'] as const) {
      const value = normalized.linked[field]
      if (!value) continue
      const res = sanitizeSingleLine(value, 240)
      redactions += res.redactions
      if (res.text) linked[field] = res.text
    }
    if (Object.keys(linked).length > 0) info.linked = linked
    else delete info.linked
  }
  return { info: cloneAnalysisActionInfo(info), redactions }
}
