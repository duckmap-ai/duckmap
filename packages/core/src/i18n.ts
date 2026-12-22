/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Host 侧请求语言解析与双语消息辅助：
 * - 优先读取显式 `X-DuckMap-Locale`，其次 `?lang=`，最后 `Accept-Language`；
 * - 所有面向用户的 HTTP 消息应通过 `say` / `fail` 输出，并携带稳定错误码。
 *
 * Request locale resolution and bilingual message helpers for the host:
 * - `X-DuckMap-Locale` > `?lang=` > `Accept-Language`;
 * - User-facing HTTP messages go through `say` / `fail` and carry stable error codes.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  DUCK_MAP_LOCALE_HEADER,
  formatLocaleTemplate,
  normalizeDuckMapLocale,
  pickLocalized,
  resolveRequestLocale,
  type DuckMapLocale,
  type LocaleTemplateParams,
} from '@duckmap/shared/locale'
import { jsonError, jsonErrorWithDetails } from './http-utils.js'

export type CoreLocale = DuckMapLocale
export { DUCK_MAP_LOCALE_HEADER }

export function requestLocale(req?: IncomingMessage | null, url?: URL): CoreLocale {
  if (!req) return 'zh'
  let query: URLSearchParams | undefined
  try {
    const rawUrl = url ?? (req.url ? new URL(req.url, 'http://localhost') : undefined)
    if (rawUrl) query = rawUrl.searchParams
  } catch {
    query = undefined
  }
  return resolveRequestLocale({
    headers: req.headers as Record<string, string | string[] | undefined>,
    query,
  })
}

export function pickText(locale: CoreLocale, zhText: string, enText: string): string {
  return pickLocalized(locale, zhText, enText)
}

/** 读取请求语言并返回双语文案。 / Resolve the request locale and return localized copy. */
export function say(req: IncomingMessage | null | undefined, zhText: string, enText: string, url?: URL): string {
  return pickLocalized(requestLocale(req, url), zhText, enText)
}

/** 读取请求语言并返回插值后的双语文案。 / Resolve the request locale and return interpolated localized copy. */
export function sayT(
  req: IncomingMessage | null | undefined,
  zhTemplate: string,
  enTemplate: string,
  params?: LocaleTemplateParams,
  url?: URL,
): string {
  const locale = requestLocale(req, url)
  return formatLocaleTemplate(pickLocalized(locale, zhTemplate, enTemplate), params)
}

/** 发送带错误码与本地化 message 的 JSON 错误响应。 / Send a JSON error with a stable code and localized message. */
export function fail(
  req: IncomingMessage | null | undefined,
  res: ServerResponse,
  status: number,
  code: string | undefined,
  zhText: string,
  enText: string,
  details?: unknown,
): void {
  const message = say(req, zhText, enText)
  if (details !== undefined) jsonErrorWithDetails(res, status, message, code, details)
  else jsonError(res, status, message, code)
}

/** 发送带错误码与本地化 message 的成功/业务 JSON 响应（用于 `{ ok:false }` 业务失败）。 / Send a business failure payload with localized message. */
export function localizeErrorBody<T extends Record<string, unknown>>(
  req: IncomingMessage | null | undefined,
  body: T,
  zhText: string,
  enText: string,
): T & { message: string } {
  return { ...body, message: say(req, zhText, enText) }
}

/** 从各种异常中提取适合展示的本地化 message（保持原始技术错误原文）。 / Normalize an unknown error into localizable fields. */
export function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

export function normalizeLocaleHeaderValue(value: unknown): CoreLocale | null {
  return normalizeDuckMapLocale(value)
}
