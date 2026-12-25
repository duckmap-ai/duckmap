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
import { resolve } from 'node:path'
import {
  canShowCompareScaleBar,
  captureCompareSideSync,
  compareAttributionNote,
  composeCompareMapRaster,
  computeSideBySideCompositeRects,
  computeSwipeCompositeRects,
  isCanvasTaintedError,
  mergeCompareLegendRows,
  renderCompareViewportPngSync,
  runCompareCopyPng,
  runCompareQuickExportPng,
} from '../dist/compare-export.js'
import { createTranslator } from '../dist/i18n/dictionary.js'

const SRC = new URL('../src/', import.meta.url)
const readSrc = (rel) => readFileSync(resolve(SRC.pathname, rel), 'utf8')
const tZh = createTranslator('zh')

function createMockCanvas(width, height, opts = {}) {
  const ops = []
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save() { ops.push(['save']) },
    restore() { ops.push(['restore']) },
    beginPath() { ops.push(['beginPath']) },
    rect(x, y, w, h) { ops.push(['rect', x, y, w, h]) },
    roundRect(x, y, w, h, r) { ops.push(['roundRect', x, y, w, h, r]) },
    clip() { ops.push(['clip']) },
    fill() { ops.push(['fill', this.fillStyle]) },
    stroke() { ops.push(['stroke', this.strokeStyle]) },
    fillRect(x, y, w, h) { ops.push(['fillRect', x, y, w, h, this.fillStyle]) },
    drawImage(img, ...args) {
      if (opts.throwOnDraw) throw opts.throwOnDraw
      ops.push(['drawImage', img.tag ?? 'canvas', ...args])
    },
    measureText(text) { return { width: text.length * 7 } },
    fillText(text, x, y) { ops.push(['fillText', text, x, y]) },
    getImageData() {
      if (opts.throwOnRead) throw opts.throwOnRead
      return { data: new Uint8ClampedArray(4) }
    },
  }
  return {
    tag: opts.tag ?? 'out',
    width,
    height,
    ops,
    getContext() { return ctx },
  }
}

test('computeSwipeCompositeRects calculates exact split geometry and clamps splitPct', () => {
  const mid = computeSwipeCompositeRects(1200, 800, 1200, 800, 50)
  assert.equal(mid.outW, 1200)
  assert.equal(mid.outH, 800)
  assert.equal(mid.splitX, 600)
  assert.deepEqual(mid.leftClip, { x: 0, y: 0, w: 600, h: 800 })
  assert.deepEqual(mid.rightClip, { x: 600, y: 0, w: 600, h: 800 })
  assert.equal(mid.dividerX, 600)
  assert.ok(mid.dividerWidth >= 2 && mid.dividerWidth <= 6)

  const qtr = computeSwipeCompositeRects(1000, 600, 1000, 600, 25)
  assert.equal(qtr.splitX, 250)
  assert.deepEqual(qtr.leftClip, { x: 0, y: 0, w: 250, h: 600 })
  assert.deepEqual(qtr.rightClip, { x: 250, y: 0, w: 750, h: 600 })

  const zero = computeSwipeCompositeRects(800, 600, 800, 600, -10)
  assert.equal(zero.splitX, 0)
  assert.equal(zero.leftClip.w, 0)
  assert.equal(zero.rightClip.w, 800)

  const full = computeSwipeCompositeRects(800, 600, 800, 600, 120)
  assert.equal(full.splitX, 800)
  assert.equal(full.leftClip.w, 800)
  assert.equal(full.rightClip.w, 0)

  const fallback = computeSwipeCompositeRects(800, 600, 800, 600, Number.NaN)
  assert.equal(fallback.splitPct, 50)
  assert.equal(fallback.splitX, 400)
})

test('computeSideBySideCompositeRects lays out left pane, center seam and right pane', () => {
  const sbs = computeSideBySideCompositeRects(640, 480, 640, 480, 4)
  assert.equal(sbs.seamWidth, 4)
  assert.equal(sbs.outW, 1284)
  assert.equal(sbs.outH, 480)
  assert.deepEqual(sbs.leftRect, { x: 0, y: 0, w: 640, h: 480 })
  assert.deepEqual(sbs.seamRect, { x: 640, y: 0, w: 4, h: 480 })
  assert.deepEqual(sbs.rightRect, { x: 644, y: 0, w: 640, h: 480 })

  const noSeam = computeSideBySideCompositeRects(500, 300, 600, 400, 0)
  assert.equal(noSeam.seamWidth, 0)
  assert.equal(noSeam.outW, 1100)
  assert.equal(noSeam.outH, 400)
  assert.deepEqual(noSeam.rightRect, { x: 500, y: 0, w: 600, h: 400 })
})

test('mergeCompareLegendRows deduplicates shared headers/entries and strips stale overflow rows', () => {
  const sym = { kind: 'circle', fill: '#3b82f6' }
  const leftRows = [
    { kind: 'header', groupId: 'g1', text: 'Population' },
    { kind: 'entry', groupId: 'g1', entryId: 'g1:class:0', layerId: 'g1', role: 'class', text: 'Low', symbol: sym },
    { kind: 'entry', groupId: 'g1', entryId: 'g1:class:1', layerId: 'g1', role: 'class', text: 'High', symbol: sym },
    { kind: 'entry', groupId: 'g2', entryId: 'g2:single:0', layerId: 'g2', role: 'single', text: 'Roads', symbol: sym },
    { kind: 'overflow', hiddenCount: 2, text: '另有 2 项未显示' },
  ]
  const rightRows = [
    { kind: 'header', groupId: 'g1', text: 'Population' },
    { kind: 'entry', groupId: 'g1', entryId: 'g1:class:0', layerId: 'g1', role: 'class', text: 'Low', symbol: sym },
    { kind: 'entry', groupId: 'g1', entryId: 'g1:class:1', layerId: 'g1', role: 'class', text: 'High', symbol: sym },
    { kind: 'entry', groupId: 'g3', entryId: 'g3:single:0', layerId: 'g3', role: 'single', text: 'Rivers', symbol: sym },
  ]

  const shared = mergeCompareLegendRows(leftRows, rightRows, 'shared')
  assert.deepEqual(
    shared.map((r) => (r.kind === 'header' ? `H:${r.groupId}` : `E:${r.entryId}`)),
    ['H:g1', 'E:g1:class:0', 'E:g1:class:1', 'E:g2:single:0', 'E:g3:single:0'],
  )

  const leftOnly = mergeCompareLegendRows(leftRows, rightRows, 'left')
  assert.equal(leftOnly.length, 4)
  assert.equal(leftOnly.some((r) => r.kind === 'overflow'), false)

  const rightOnly = mergeCompareLegendRows(leftRows, rightRows, 'right')
  assert.equal(rightOnly.length, 4)
  assert.equal(rightOnly.at(-1).entryId, 'g3:single:0')
})

test('canShowCompareScaleBar, compareAttributionNote and isCanvasTaintedError behave accurately', () => {
  assert.equal(canShowCompareScaleBar(10, 12, 'swipe', false), true)
  assert.equal(canShowCompareScaleBar(10, 12, 'sideBySide', true), true)
  assert.equal(canShowCompareScaleBar(10, 10.02, 'sideBySide', false), true)
  assert.equal(canShowCompareScaleBar(10, 11.5, 'sideBySide', false), false)

  const amap = { id: 'default', name: 'Amap', category: '矢量', kind: 'raster', url: '', attribution: '© 高德地图' }
  const osm = { id: 'osm', name: 'OSM', category: '矢量', kind: 'style', url: '', attribution: '© OpenStreetMap' }
  assert.equal(compareAttributionNote({ baseMap: amap, showBasemap: true }, { baseMap: amap, showBasemap: true }), '© 高德地图')
  assert.equal(compareAttributionNote({ baseMap: amap, showBasemap: true }, { baseMap: osm, showBasemap: true }), '© 高德地图 | © OpenStreetMap')
  assert.equal(compareAttributionNote({ baseMap: amap, showBasemap: false }, { baseMap: osm, showBasemap: false }), '')

  assert.equal(isCanvasTaintedError(new DOMException('tainted', 'SecurityError')), true)
  assert.equal(isCanvasTaintedError({ name: 'SecurityError' }), true)
  assert.equal(isCanvasTaintedError(new Error('other')), false)
})

test('composeCompareMapRaster draws swipe clip regions + divider and side-by-side panes + seam', () => {
  const left = createMockCanvas(800, 600, { tag: 'left' })
  const right = createMockCanvas(800, 600, { tag: 'right' })

  const swipeOut = composeCompareMapRaster(left, right, {
    mode: 'swipe',
    splitPct: 40,
    leftLabel: 'Left: A',
    rightLabel: 'Right: B',
    createCanvasFn: (w, h) => createMockCanvas(w, h),
  })
  assert.equal(swipeOut.width, 800)
  assert.equal(swipeOut.height, 600)
  const swipeClips = swipeOut.ops.filter((op) => op[0] === 'rect')
  assert.deepEqual(swipeClips[0], ['rect', 0, 0, 320, 600])
  assert.deepEqual(swipeClips[1], ['rect', 320, 0, 480, 600])
  const swipeDraws = swipeOut.ops.filter((op) => op[0] === 'drawImage')
  assert.equal(swipeDraws[0][1], 'left')
  assert.equal(swipeDraws[1][1], 'right')
  const whiteDivider = swipeOut.ops.find((op) => op[0] === 'fillRect' && op[5] === '#ffffff')
  assert.ok(whiteDivider, 'expected bright divider line')

  const sbsOut = composeCompareMapRaster(left, right, {
    mode: 'sideBySide',
    splitPct: 50,
    seamWidthPx: 4,
    leftLabel: 'Left: A',
    rightLabel: 'Right: B',
    createCanvasFn: (w, h) => createMockCanvas(w, h),
  })
  assert.equal(sbsOut.width, 1604)
  assert.equal(sbsOut.height, 600)
  const sbsDraws = sbsOut.ops.filter((op) => op[0] === 'drawImage')
  assert.deepEqual(sbsDraws[0], ['drawImage', 'left', 0, 0, 800, 600])
  assert.deepEqual(sbsDraws[1], ['drawImage', 'right', 804, 0, 800, 600])
})

test('captureCompareSideSync composites sibling non-interleaved canvases and surfaces tainted canvases honestly', () => {
  const prevDoc = globalThis.document
  const created = []
  let mockCreateOpts = {}
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas')
      const c = createMockCanvas(1, 1, mockCreateOpts)
      created.push(c)
      return c
    },
  }
  try {
    const primary = createMockCanvas(400, 300, { tag: 'maplibre' })
    const deckOverlay = createMockCanvas(400, 300, { tag: 'deck-sibling' })
    const zeroCanvas = createMockCanvas(0, 0, { tag: 'zero' })
    const fakeMap = {
      getCanvas: () => primary,
      getContainer: () => ({ querySelectorAll: () => [primary, deckOverlay, zeroCanvas] }),
    }
    const okRes = captureCompareSideSync(fakeMap)
    assert.ok(okRes.canvas)
    const draws = okRes.canvas.ops.filter((op) => op[0] === 'drawImage')
    assert.equal(draws.length, 2)
    assert.equal(draws[0][1], 'maplibre')
    assert.equal(draws[1][1], 'deck-sibling')

    mockCreateOpts = { throwOnRead: new DOMException('tainted', 'SecurityError') }
    const taintedRes = captureCompareSideSync(fakeMap)
    assert.equal(taintedRes.canvas, null)
    assert.equal(taintedRes.reason, 'tainted')
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})

test('runCompareQuickExportPng & runCompareCopyPng report missing maps without crashing', async () => {
  const res = renderCompareViewportPngSync({
    leftMap: null,
    rightMap: null,
    mode: 'swipe',
    splitPct: 50,
    leftRows: [],
    rightRows: [],
    corner: 'top-right',
    collapsed: false,
    t: tZh,
  })
  assert.deepEqual(res, { canvas: null, reason: 'missing-maps' })

  const notes = []
  const ctx = {
    leftMap: null,
    rightMap: null,
    mode: 'sideBySide',
    splitPct: 50,
    leftRows: [],
    rightRows: [],
    corner: 'top-right',
    collapsed: false,
    t: tZh,
    notify: (kind, msg) => notes.push({ kind, msg }),
  }
  await runCompareQuickExportPng(ctx)
  assert.equal(notes.at(-1).kind, 'fail')
  assert.equal(notes.at(-1).msg, tZh('export.captureFailed'))

  await runCompareCopyPng(ctx)
  assert.equal(notes.at(-1).kind, 'fail')
  assert.equal(notes.at(-1).msg, tZh('export.captureFailed'))
})

test('compare-export & lazy export chunk source locks', () => {
  const compareExport = readSrc('compare-export.ts')
  const exportChunk = readSrc('chunks/export.ts')

  assert.match(compareExport, /export async function exportCompareImage/)
  assert.match(compareExport, /CompareExportRequest/)
  assert.match(compareExport, /composeExportImage/)
  assert.match(compareExport, /drawLegendOverlayOnCanvas/)
  assert.match(compareExport, /copyCanvasToClipboard/)
  assert.match(compareExport, /downloadCanvasBlob/)
  assert.match(compareExport, /compositeSiblingCanvases/)
  assert.match(exportChunk, /runCompareExportAction/)
  assert.match(exportChunk, /exportCompareImage/)
  assert.match(exportChunk, /runCompareQuickExportPng/)
  assert.match(exportChunk, /runCompareCopyPng/)
})
