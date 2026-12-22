/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  mapClipboardError,
  canvasToBlob,
  copyCanvasToClipboard,
  renderViewportPng,
  runQuickExportPng,
  runCopyPng,
} from '../dist/quick-export.js'
import { createTranslator } from '../dist/i18n/dictionary.js'

const tZh = createTranslator('zh')
const QUICK_SRC = readFileSync(
  fileURLToPath(new URL('../src/quick-export.ts', import.meta.url)),
  'utf8',
)

test('mapClipboardError maps DOM exceptions, TypeError and unknown errors', () => {
  assert.equal(mapClipboardError(new DOMException('no', 'NotAllowedError'), null), 'denied')
  assert.equal(mapClipboardError(new DOMException('no', 'SecurityError'), null), 'tainted')
  assert.equal(mapClipboardError(new TypeError('unsupported'), null), 'unsupported')
  assert.equal(mapClipboardError(new DOMException('bad', 'DataError'), null), 'failed')
  assert.equal(mapClipboardError(new Error('generic'), null), 'failed')
  assert.equal(mapClipboardError('not an error', null), 'failed')
  assert.equal(mapClipboardError(null, null), 'failed')
  // blob failure wins over clipboard error mapping.
  assert.equal(mapClipboardError(new DOMException('no', 'NotAllowedError'), 'tainted'), 'tainted')
  assert.equal(mapClipboardError(new TypeError('x'), 'blob-null'), 'blob-null')
  assert.equal(mapClipboardError(new DOMException('no', 'SecurityError'), 'blob-null'), 'blob-null')
  assert.equal(mapClipboardError(new DOMException('no', 'SecurityError'), 'tainted'), 'tainted')
  // A non-priority blobFailure does not override clipboard error mapping.
  assert.equal(mapClipboardError(new DOMException('no', 'NotAllowedError'), 'failed'), 'denied')
})

test('canvasToBlob resolves the callback blob, null, and synchronous throws', async () => {
  const blob = { size: 42 }
  let seenType = null
  const ok = await canvasToBlob({
    toBlob(cb, type) {
      seenType = type
      cb(blob)
    },
  })
  assert.equal(ok, blob)
  assert.equal(seenType, 'image/png')

  let seenType2 = null
  assert.equal(await canvasToBlob({
    toBlob(cb, type) {
      seenType2 = type
      cb(null)
    },
  }, 'image/webp'), null)
  assert.equal(seenType2, 'image/webp')

  assert.equal(await canvasToBlob({
    toBlob() {
      throw new DOMException('tainted', 'SecurityError')
    },
  }), null)
})

function withClipboardEnv({ navigatorValue, ClipboardItemValue }, fn) {
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const ciDesc = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem')
  Object.defineProperty(globalThis, 'navigator', { value: navigatorValue, configurable: true, writable: true })
  if (ClipboardItemValue === undefined) delete globalThis.ClipboardItem
  else Object.defineProperty(globalThis, 'ClipboardItem', { value: ClipboardItemValue, configurable: true, writable: true })
  const restore = () => {
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
    else delete globalThis.navigator
    if (ciDesc) Object.defineProperty(globalThis, 'ClipboardItem', ciDesc)
    else delete globalThis.ClipboardItem
  }
  let out
  try {
    out = fn()
  } catch (err) {
    restore()
    throw err
  }
  if (out && typeof out.then === 'function') {
    return out.finally(restore)
  }
  restore()
  return out
}

test('copyCanvasToClipboard returns unsupported when APIs are missing', async () => {
  const canvas = { toBlob(cb) { cb({ size: 1 }) } }
  const r1 = await withClipboardEnv({ navigatorValue: {}, ClipboardItemValue: undefined }, () => copyCanvasToClipboard(canvas))
  assert.deepEqual(r1, { ok: false, reason: 'unsupported' })

  class FakeItem { constructor(items) { this.items = items } }
  const r2 = await withClipboardEnv({ navigatorValue: {}, ClipboardItemValue: FakeItem }, () => copyCanvasToClipboard(canvas))
  assert.deepEqual(r2, { ok: false, reason: 'unsupported' })

  const r3 = await withClipboardEnv({
    navigatorValue: { clipboard: { write: () => Promise.resolve() } },
    ClipboardItemValue: undefined,
  }, () => copyCanvasToClipboard(canvas))
  assert.deepEqual(r3, { ok: false, reason: 'unsupported' })
})

test('copyCanvasToClipboard calls clipboard.write synchronously with a Promise-valued ClipboardItem before awaiting toBlob', async () => {
  const calls = []
  let resolveBlobCb = null
  class FakeItem {
    constructor(items) {
      calls.push(['item', this])
      this.items = items
    }
  }
  const canvas = {
    toBlob(cb, type) {
      calls.push(['toBlob', type])
      resolveBlobCb = () => cb({ size: 7 })
    },
  }
  const nav = {
    clipboard: {
      write(items) {
        calls.push(['write', items.length])
        return Promise.resolve()
      },
    },
  }
  const result = await withClipboardEnv({ navigatorValue: nav, ClipboardItemValue: FakeItem }, async () => {
    const p = copyCanvasToClipboard(canvas)
    // Both toBlob and clipboard.write already ran synchronously before any microtask/await.
    assert.equal(calls[0][0], 'toBlob')
    assert.equal(calls[1][0], 'item')
    assert.equal(calls[2][0], 'write')
    assert.equal(calls.length, 3)
    const item = calls[1][1]
    assert.ok(item instanceof FakeItem)
    assert.ok(item.items['image/png'] instanceof Promise)
    resolveBlobCb()
    return p
  })
  assert.deepEqual(result, { ok: true })
  assert.equal(calls[2][1], 1)
})

test('copyCanvasToClipboard maps write failures and prioritizes blob failures', async () => {
  class FakeItem { constructor(items) { this.items = items } }

  const run = async (canvas, write) => withClipboardEnv(
    { navigatorValue: { clipboard: { write } }, ClipboardItemValue: FakeItem },
    async () => copyCanvasToClipboard(canvas),
  )

  const denied = await run(
    { toBlob(cb) { cb({ size: 1 }) } },
    () => Promise.reject(new DOMException('denied', 'NotAllowedError')),
  )
  assert.deepEqual(denied, { ok: false, reason: 'denied' })

  const taintedWrite = await run(
    { toBlob(cb) { cb({ size: 1 }) } },
    () => Promise.reject(new DOMException('sec', 'SecurityError')),
  )
  assert.deepEqual(taintedWrite, { ok: false, reason: 'tainted' })

  const unsupported = await run(
    { toBlob(cb) { cb({ size: 1 }) } },
    () => Promise.reject(new TypeError('not supported')),
  )
  assert.deepEqual(unsupported, { ok: false, reason: 'unsupported' })

  const generic = await run(
    { toBlob(cb) { cb({ size: 1 }) } },
    () => Promise.reject(new Error('boom')),
  )
  assert.deepEqual(generic, { ok: false, reason: 'failed' })

  const blobNull = await run(
    { toBlob(cb) { cb(null) } },
    () => Promise.reject(new DOMException('denied', 'NotAllowedError')),
  )
  assert.deepEqual(blobNull, { ok: false, reason: 'blob-null' })

  const taintedBlob = await run(
    { toBlob() { throw new DOMException('tainted', 'SecurityError') } },
    () => Promise.reject(new DOMException('denied', 'NotAllowedError')),
  )
  assert.deepEqual(taintedBlob, { ok: false, reason: 'tainted' })

  let writeCalled = 0
  class ThrowingItem {
    constructor() {
      throw new TypeError('ClipboardItem unsupported')
    }
  }
  const ctorFail = await withClipboardEnv(
    { navigatorValue: { clipboard: { write() { writeCalled += 1; return Promise.resolve() } } }, ClipboardItemValue: ThrowingItem },
    async () => copyCanvasToClipboard({ toBlob(cb) { cb({ size: 1 }) } }),
  )
  assert.deepEqual(ctorFail, { ok: false, reason: 'unsupported' })
  assert.equal(writeCalled, 0)
})

test('renderViewportPng and quick actions fail gracefully without a map', async () => {
  assert.equal(await renderViewportPng(null, { rows: [], corner: 'top-right', collapsed: false, t: tZh }), null)

  const notes = []
  const notify = (kind, msg, dur) => notes.push({ kind, msg, dur })
  const ctx = {
    map: null,
    rows: [],
    corner: 'top-right',
    collapsed: false,
    layers: [],
    t: tZh,
    notify,
  }
  await runQuickExportPng(ctx)
  assert.equal(notes.at(-1).kind, 'fail')
  assert.equal(notes.at(-1).msg, tZh('export.captureFailed'))

  await runCopyPng(ctx)
  assert.equal(notes.at(-1).kind, 'fail')
  assert.equal(notes.at(-1).msg, tZh('export.captureFailed'))
})

test('quick-export source locks: fast-path capture, synchronous clipboard write, shared legend overlay, no host reporting', () => {
  assert.match(QUICK_SRC, /captureMapRaster\(map,\s*1\)/)
  assert.match(QUICK_SRC, /navigator\.clipboard\.write\s*\(/)
  assert.match(QUICK_SRC, /new ClipboardItem\s*\(/)
  // No await on toBlob before clipboard.write (Safari gesture preservation).
  assert.equal(/await[^\n]*toBlob/.test(QUICK_SRC), false)
  assert.equal(/onExported\s*\(/.test(QUICK_SRC), false)
  assert.match(QUICK_SRC, /exportFilename\s*\(/)
  assert.match(QUICK_SRC, /!opts\.collapsed\s*&&\s*opts\.rows\.length\s*>\s*0/)
  assert.match(QUICK_SRC, /drawLegendOverlayOnCanvas\s*\(/)
  assert.match(QUICK_SRC, /hasVisibleTile3D\s*\(/)
  assert.match(QUICK_SRC, /t\('export\.tile3dShortHint'\)/)
})
