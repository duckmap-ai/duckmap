/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主无关草稿预填桥接（替代原绑定 DSH Cordis ctx 的 composer-prefill.ts）。
 * - 独立端 / Studio / DSH 适配层通过 `registerComposerPrefillHandler` 或 `<HostBridgeProvider>` 注册实现；
 * - 业务组件（MapView / LayerPanel）保持既有 `prefillComposerDraft(sessionId, text)` 调用方式，零入侵解耦。
 */

export type ComposerPrefillHandler = (sessionId: string | undefined, text: string) => boolean

interface ComposerPrefillSingleton {
  activeHandler: ComposerPrefillHandler | null
}

function getComposerPrefillSingleton(): ComposerPrefillSingleton {
  const g = globalThis as typeof globalThis & {
    __duckmapComposerPrefill?: ComposerPrefillSingleton
  }
  if (!g.__duckmapComposerPrefill) {
    g.__duckmapComposerPrefill = { activeHandler: null }
  }
  return g.__duckmapComposerPrefill
}

export function registerComposerPrefillHandler(handler: ComposerPrefillHandler | null): void {
  getComposerPrefillSingleton().activeHandler = handler
}

export function prefillComposerDraft(sessionId: string | undefined, text: string): boolean {
  const handler = getComposerPrefillSingleton().activeHandler
  if (!handler || text.trim() === '') return false
  return handler(sessionId, text)
}
