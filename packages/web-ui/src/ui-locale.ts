/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * 轻量界面语言读取与双语文案选择（无词典依赖，可安全用于任意懒加载 chunk）。
 * Lightweight UI locale access and bilingual copy picker (dictionary-free, safe in any lazy chunk).
 */
import { pickLocalized, type DuckMapLocale } from '@duckmap/shared/locale'
import { getApiLocale } from './api-client.js'

export function uiLocale(): DuckMapLocale {
  return getApiLocale()
}

export function uiIsEn(): boolean {
  return getApiLocale() === 'en'
}

export function uiText(zh: string, en: string): string {
  return pickLocalized(getApiLocale(), zh, en)
}
