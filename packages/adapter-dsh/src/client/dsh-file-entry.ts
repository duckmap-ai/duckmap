/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 对话区右键菜单与工作区文件树拖拽集成（dsh-file-entry.ts）：
 * - 层 1：经 `ctx.get('contextMenus')` / `ctx.inject(['contextMenus'], ...)` 注册原生右键菜单项；
 * - 层 2：对话文件胶囊与工作区树节点（`li[data-files-entry][data-files-path]`）拖拽赋能、
 *   右键菜单 DOM 兜底与 DSH 桌面端原生图片拖拽遮罩拦截；
 * - 底层文件加载与格式识别（含 `.dmap` / `.dmapkg` / `.rgispkg` / 只读 `.rgis` / `.rgisx` 与全部空间格式）
 *   完全复用 `@duckmap/web-ui/file-entry`。
 */
import {
  DuckMap_DRAG_MIME,
  isDashFile,
  isGisSupportedFile,
  isHtmlFile,
  openConversationFileInGis,
  openConversationHtmlInPane,
  type ConversationFileRef,
} from '@duckmap/web-ui/file-entry'

const DSH_FILE_DRAG_MIME = 'application/x-dsh-file'

export interface DshFileEntryContextLike {
  get?: (name: string) => unknown
  inject?: (deps: string[], cb: (scoped: Record<string, unknown>) => void) => void
  effect?: (fn: () => (() => void) | void, label?: string) => void
}

interface ContextMenuService {
  registeredKinds?: { getSnapshot?: () => ReadonlySet<string> | readonly string[] }
  register: (spec: {
    id: string
    target: string
    order?: number
    resolve: (value: unknown) => unknown
  }) => () => void
}

function isGisOrHtmlFile(nameOrPath: string | null | undefined): boolean {
  return isGisSupportedFile(nameOrPath) || isHtmlFile(nameOrPath) || isDashFile(nameOrPath)
}

/** 从 DSH 右键菜单目标值提取可上图/分屏打开的文件引用。 */
export function extractFileRefFromTarget(val: unknown): ConversationFileRef | null {
  if (!val) return null
  if (typeof val === 'string') {
    return isGisOrHtmlFile(val) ? { name: val.split(/[\\/]/).pop() ?? val, path: val } : null
  }
  if (typeof val !== 'object') return null
  const rec = val as Record<string, unknown>
  const candidates = [
    rec.path,
    rec.filePath,
    rec.workspacePath,
    rec.resourceAddress,
    rec.targetPath,
    rec.href,
    rec.url,
    rec.name,
    rec.title,
  ]
  let foundPath: string | undefined
  let foundUrl: string | undefined
  let foundName: string | undefined
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue
    const s = c.trim()
    if (!isGisOrHtmlFile(s)) continue
    if (/^https?:\/\//i.test(s)) foundUrl = foundUrl ?? s
    else foundPath = foundPath ?? s
    foundName = foundName ?? (s.split(/[\\/]/).pop() ?? s)
  }
  if (!foundPath && !foundUrl) {
    for (const subKey of ['file', 'resource', 'item', 'entry', 'attachment']) {
      if (rec[subKey] && typeof rec[subKey] === 'object') {
        const nested = extractFileRefFromTarget(rec[subKey])
        if (nested) return nested
      }
    }
    return null
  }
  return {
    name: foundName ?? 'dataset',
    ...(foundPath ? { path: foundPath } : {}),
    ...(foundUrl ? { url: foundUrl } : {}),
  }
}

function findWorkspaceFileRow(target: EventTarget | null): { el: HTMLElement; ref: ConversationFileRef } | null {
  if (!(target instanceof HTMLElement)) return null
  const li = target.closest<HTMLElement>('li[data-files-entry][data-files-path]')
  if (!li) return null
  const entryType = li.getAttribute('data-files-entry')
  const rawPath = li.getAttribute('data-files-path')?.trim() ?? ''
  if (!rawPath) return null
  if ((entryType === 'dir' || entryType === 'directory') && !/\.gdb$/i.test(rawPath.replace(/[\\/]+$/, ''))) return null
  if (!isGisOrHtmlFile(rawPath)) return null
  const cleanName = rawPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? rawPath
  return {
    el: li,
    ref: {
      name: cleanName,
      path: rawPath,
      workspaceOnly: true,
    },
  }
}

function findGisFileElementInConversation(
  target: EventTarget | null,
): { el: HTMLElement; ref: ConversationFileRef } | null {
  if (!(target instanceof HTMLElement)) return null
  const inConv = target.closest('[data-slot="main.conversation"], [data-slot="conversation"]')
  if (!inConv) return null

  let cur: HTMLElement | null = target
  for (let depth = 0; cur && cur !== inConv && depth < 6; depth++, cur = cur.parentElement) {
    const attrs = [
      cur.getAttribute('data-path'),
      cur.getAttribute('data-file-path'),
      cur.getAttribute('data-workspace-path'),
      cur.getAttribute('data-resource-address'),
      cur.getAttribute('title'),
      cur instanceof HTMLAnchorElement ? cur.getAttribute('href') : null,
    ]
    for (const a of attrs) {
      if (a && isGisOrHtmlFile(a)) {
        const isHttp = /^https?:\/\//i.test(a)
        return {
          el: cur,
          ref: {
            name: a.split(/[\\/]/).pop() ?? a,
            ...(isHttp ? { url: a } : { path: a }),
          },
        }
      }
    }
    const txt = (cur.textContent ?? '').trim()
    if (txt.length > 0 && txt.length <= 180 && !txt.includes('\n') && isGisOrHtmlFile(txt)) {
      const cleaned = txt.replace(/^.*·\s*/, '').replace(/^@/, '').trim()
      if (isGisOrHtmlFile(cleaned)) {
        return {
          el: cur,
          ref: {
            name: cleaned.split(/[\\/]/).pop() ?? cleaned,
            path: cleaned,
          },
        }
      }
    }
  }
  return null
}

/** 安装 DSH 对话区右键「用 GIS 窗口打开」与工作区文件拖拽集成。 */
export function installDshConversationFileEntry(ctx: DshFileEntryContextLike): () => void {
  const cleanups: Array<() => void> = []
  let disposed = false

  const getLabel = (isHtml = false): string => {
    try {
      const lang = document.documentElement.lang?.toLowerCase() ?? 'zh'
      if (isHtml) return lang.startsWith('en') ? 'Open in Map Pane' : '在地图分屏打开'
      return lang.startsWith('en') ? 'Open in GIS Window' : '用 GIS 窗口打开'
    } catch {
      return isHtml ? '在地图分屏打开' : '用 GIS 窗口打开'
    }
  }

  const bindContextMenus = (cm: ContextMenuService): (() => void) => {
    const disposers: Array<() => void> = []
    const registeredTargets = new Set<string>()
    const tryRegisterTarget = (kind: string): void => {
      if (registeredTargets.has(kind)) return
      if (kind === 'sessionHeader' || kind === 'session' || kind === 'message') return
      try {
        const dispose = cm.register({
          id: `dsh-duckmap:open-in-gis:${kind}`,
          target: kind,
          order: 25,
          resolve: (targetValue: unknown) => {
            const ref = extractFileRefFromTarget(targetValue)
            if (!ref) return null
            const html = isHtmlFile(ref.path || ref.url || ref.name) || isDashFile(ref.path || ref.url || ref.name)
            return {
              id: html ? 'dsh-duckmap:open-in-map-pane' : 'dsh-duckmap:open-in-gis',
              label: getLabel(html),
              run: () => {
                if (html) void openConversationHtmlInPane(ref)
                else void openConversationFileInGis(ref)
              },
            }
          },
        })
        registeredTargets.add(kind)
        disposers.push(dispose)
      } catch {
        // 单个目标受限时静默跳过
      }
    }

    const commonFileTargets = [
      'file',
      'workspacePath',
      'fileReference',
      'resource',
      'deliverable',
      'documentPreview',
      'attachment',
    ]
    for (const k of commonFileTargets) tryRegisterTarget(k)
    const snap = cm.registeredKinds?.getSnapshot?.()
    if (snap) {
      for (const k of snap) tryRegisterTarget(k)
    }
    return () => {
      for (const d of disposers) {
        try { d() } catch { /* ignore */ }
      }
    }
  }

  let existingCm: ContextMenuService | undefined
  try {
    existingCm = ctx.get?.('contextMenus') as ContextMenuService | undefined
  } catch {
    existingCm = undefined
  }
  if (existingCm && typeof existingCm.register === 'function') {
    const off = bindContextMenus(existingCm)
    cleanups.push(off)
    ctx.effect?.(() => off, 'webgis:context-menus')
  } else if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['contextMenus'], (scoped) => {
        const cm = scoped.contextMenus as ContextMenuService | undefined
        const eff = scoped.effect as ((fn: () => () => void) => void) | undefined
        if (cm && typeof cm.register === 'function') {
          const off = bindContextMenus(cm)
          cleanups.push(off)
          if (typeof eff === 'function') eff(() => off)
        }
      })
    } catch {
      // 未安装 contextMenus 服务时不阻断客户端
    }
  }

  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    const installDom = (): (() => void) => {
      let lastContextRef: { ref: ConversationFileRef; at: number } | null = null
      let pressedWorkspaceRow: HTMLElement | null = null

      const clearWorkspaceRow = (): void => {
        if (!pressedWorkspaceRow) return
        pressedWorkspaceRow.removeAttribute('draggable')
        pressedWorkspaceRow = null
      }

      const onPointerDown = (e: PointerEvent): void => {
        if (e.button !== 0) return
        const wsHit = findWorkspaceFileRow(e.target)
        if (pressedWorkspaceRow && (!wsHit || pressedWorkspaceRow !== wsHit.el)) clearWorkspaceRow()
        if (wsHit) {
          pressedWorkspaceRow = wsHit.el
          if (!wsHit.el.hasAttribute('draggable')) wsHit.el.setAttribute('draggable', 'true')
          return
        }
        const hit = findGisFileElementInConversation(e.target)
        if (hit && !hit.el.hasAttribute('draggable')) {
          hit.el.setAttribute('draggable', 'true')
        }
      }

      const onDragStart = (e: DragEvent): void => {
        const wsHit = findWorkspaceFileRow(e.target)
        if (wsHit && e.dataTransfer) {
          pressedWorkspaceRow = wsHit.el
          e.dataTransfer.effectAllowed = 'copy'
          e.dataTransfer.setData(DuckMap_DRAG_MIME, JSON.stringify(wsHit.ref))
          if (!e.dataTransfer.getData('text/plain')) {
            e.dataTransfer.setData('text/plain', wsHit.ref.path ?? wsHit.ref.name)
          }
          return
        }
        const hit = findGisFileElementInConversation(e.target)
        if (!hit || !e.dataTransfer) return
        e.dataTransfer.effectAllowed = 'copyMove'
        e.dataTransfer.setData(DuckMap_DRAG_MIME, JSON.stringify(hit.ref))
        if (!e.dataTransfer.getData('text/plain')) {
          e.dataTransfer.setData('text/plain', hit.ref.path ?? hit.ref.url ?? hit.ref.name)
        }
      }

      const injectMenuEntryIfNeeded = (menuEl: HTMLElement, ref: ConversationFileRef): void => {
        if (menuEl.querySelector('[data-duckmap-open-gis="true"]')) return
        const items = Array.from(menuEl.querySelectorAll<HTMLElement>('[role="menuitem"], button'))
        if (items.length === 0) return
        const html = isHtmlFile(ref.path || ref.url || ref.name) || isDashFile(ref.path || ref.url || ref.name)
        const label = getLabel(html)
        if (items.some((it) => (it.textContent ?? '').includes(label))) return

        const anchorItem = items.find((it) => /浮窗|侧边栏|floating|sidebar/i.test(it.textContent ?? '')) ?? items[0]!
        const clone = anchorItem.cloneNode(true) as HTMLElement
        clone.setAttribute('data-duckmap-open-gis', 'true')
        const svg = clone.querySelector('svg')
        if (svg) {
          svg.innerHTML = '<path d="M3 6.5 9 4l6 2.5 6-2.5v13l-6 2.5-6-2.5-6 2.5v-13Z" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/><path d="M9 4v13M15 6.5v13" stroke="currentColor" stroke-width="1.4"/>'
          svg.setAttribute('viewBox', '0 0 24 24')
        }
        const textWalker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT)
        let replaced = false
        let node = textWalker.nextNode()
        while (node) {
          if ((node.nodeValue ?? '').trim()) {
            if (!replaced) {
              node.nodeValue = label
              replaced = true
            } else {
              node.nodeValue = ''
            }
          }
          node = textWalker.nextNode()
        }
        if (!replaced) clone.textContent = label

        clone.onclick = (ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
          if (html) void openConversationHtmlInPane(ref)
          else void openConversationFileInGis(ref)
        }
        anchorItem.insertAdjacentElement('afterend', clone)
      }

      const onContextMenu = (e: MouseEvent): void => {
        const hit = findGisFileElementInConversation(e.target)
        if (!hit) {
          lastContextRef = null
          return
        }
        lastContextRef = { ref: hit.ref, at: Date.now() }
        requestAnimationFrame(() => {
          if (!lastContextRef || Date.now() - lastContextRef.at > 800) return
          const menus = Array.from(document.querySelectorAll<HTMLElement>('[role="menu"]'))
          const topMenu = menus[menus.length - 1]
          if (topMenu) injectMenuEntryIfNeeded(topMenu, hit.ref)
        })
      }

      let menuObserver: MutationObserver | null = null
      if (typeof MutationObserver !== 'undefined' && document.body) {
        menuObserver = new MutationObserver((mutations) => {
          if (!lastContextRef || Date.now() - lastContextRef.at > 1000) return
          for (const m of mutations) {
            for (const added of Array.from(m.addedNodes)) {
              if (!(added instanceof HTMLElement)) continue
              const menu = added.matches('[role="menu"]') ? added : added.querySelector<HTMLElement>('[role="menu"]')
              if (menu) injectMenuEntryIfNeeded(menu, lastContextRef.ref)
            }
          }
        })
        menuObserver.observe(document.body, { childList: true, subtree: true })
      }

      const NATIVE_DRAG_START_GRACE_MS = 3000
      const NATIVE_DRAG_IDLE_MS = 2000
      let nativeDragDeadline = 0
      const isPlainFileDrag = (dt: DataTransfer | null): boolean => {
        const types = Array.from(dt?.types ?? [])
        return types.includes('Files') && !types.includes(DuckMap_DRAG_MIME) && !types.includes(DSH_FILE_DRAG_MIME)
      }
      const onDragStartBubble = (e: DragEvent): void => {
        if (e.defaultPrevented && e.target instanceof Element) {
          nativeDragDeadline = performance.now() + NATIVE_DRAG_START_GRACE_MS
        }
      }
      const onNativeDragEnter = (e: DragEvent): void => {
        if (performance.now() >= nativeDragDeadline || !isPlainFileDrag(e.dataTransfer)) return
        e.stopPropagation()
      }
      const onNativeDragOver = (e: DragEvent): void => {
        if (performance.now() < nativeDragDeadline && isPlainFileDrag(e.dataTransfer)) {
          nativeDragDeadline = performance.now() + NATIVE_DRAG_IDLE_MS
        }
      }
      const endNativeDrag = (): void => {
        nativeDragDeadline = 0
      }

      document.addEventListener('pointerdown', onPointerDown, true)
      document.addEventListener('dragstart', onDragStart, true)
      document.addEventListener('dragstart', onDragStartBubble, false)
      document.addEventListener('contextmenu', onContextMenu, true)
      window.addEventListener('dragenter', onNativeDragEnter, true)
      window.addEventListener('dragover', onNativeDragOver, true)
      window.addEventListener('drop', endNativeDrag, true)
      window.addEventListener('dragend', endNativeDrag, true)
      window.addEventListener('dragend', clearWorkspaceRow, true)

      return () => {
        clearWorkspaceRow()
        menuObserver?.disconnect()
        document.removeEventListener('pointerdown', onPointerDown, true)
        document.removeEventListener('dragstart', onDragStart, true)
        document.removeEventListener('dragstart', onDragStartBubble, false)
        document.removeEventListener('contextmenu', onContextMenu, true)
        window.removeEventListener('dragenter', onNativeDragEnter, true)
        window.removeEventListener('dragover', onNativeDragOver, true)
        window.removeEventListener('drop', endNativeDrag, true)
        window.removeEventListener('dragend', endNativeDrag, true)
        window.removeEventListener('dragend', clearWorkspaceRow, true)
      }
    }

    const disposeDom = installDom()
    cleanups.push(disposeDom)
    ctx.effect?.(() => disposeDom, 'webgis:conversation-file-entry')
  }

  return () => {
    if (disposed) return
    disposed = true
    for (const fn of cleanups.splice(0)) {
      try { fn() } catch { /* ignore */ }
    }
  }
}
