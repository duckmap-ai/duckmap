/**
 * 宿主无关草稿预填桥接（替代原绑定 DSH Cordis ctx 的 composer-prefill.ts）。
 * - 独立端 / Studio / DSH 适配层通过 `registerComposerPrefillHandler` 或 `<HostBridgeProvider>` 注册实现；
 * - 业务组件（MapView / LayerPanel）保持既有 `prefillComposerDraft(sessionId, text)` 调用方式，零入侵解耦。
 */

export type ComposerPrefillHandler = (sessionId: string | undefined, text: string) => boolean

let activeHandler: ComposerPrefillHandler | null = null

export function registerComposerPrefillHandler(handler: ComposerPrefillHandler | null): void {
  activeHandler = handler
}

export function prefillComposerDraft(sessionId: string | undefined, text: string): boolean {
  if (!activeHandler || text.trim() === '') return false
  return activeHandler(sessionId, text)
}
