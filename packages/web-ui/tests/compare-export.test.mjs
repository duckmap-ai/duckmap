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
import { drawLegendOverlayOnCanvas } from '../dist/legend-draw.js'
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
    closePath() { ops.push(['closePath']) },
    rect(x, y, w, h) { ops.push(['rect', x, y, w, h]) },
    roundRect(x, y, w, h, r) { ops.push(['roundRect', x, y, w, h, r]) },
    moveTo(x, y) { ops.push(['moveTo', x, y]) },
    lineTo(x, y) { ops.push(['lineTo', x, y]) },
    arc(x, y, r, start, end) { ops.push(['arc', x, y, r, start, end]) },
    setLineDash(pattern) { ops.push(['setLineDash', pattern]) },
    createLinearGradient() { return { addColorStop() {} } },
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

test('drawLegendOverlayOnCanvas honors custom title and viewportRect (backwards compatible)', () => {
  const rows = [
    { kind: 'header', groupId: 'g1', text: '人口' },
    { kind: 'entry', groupId: 'g1', entryId: 'g1:single:0', layerId: 'g1', role: 'single', text: 'Low', symbol: { kind: 'circle', fill: '#3b82f6' } },
  ]
  const fullCanvas = createMockCanvas(800, 400)
  drawLegendOverlayOnCanvas(fullCanvas.getContext('2d'), 800, 400, { rows, corner: 'bottom-left' })
  assert.ok(fullCanvas.ops.some((op) => op[0] === 'fillText' && op[1] === '图例'))
  const fullRects = fullCanvas.ops.filter((op) => op[0] === 'roundRect')
  assert.ok(fullRects.some((op) => op[1] === 12), 'default viewport anchors bottom-left at x = margin')

  const rightCanvas = createMockCanvas(800, 400)
  drawLegendOverlayOnCanvas(rightCanvas.getContext('2d'), 800, 400, {
    rows,
    corner: 'bottom-left',
    title: '右侧图例',
    viewportRect: { x: 400, y: 0, w: 400, h: 400 },
  })
  const rightTexts = rightCanvas.ops.filter((op) => op[0] === 'fillText').map((op) => op[1])
  assert.ok(rightTexts.includes('右侧图例'))
  assert.ok(!rightTexts.includes('图例'))
  const rightRects = rightCanvas.ops.filter((op) => op[0] === 'roundRect')
  assert.ok(rightRects.some((op) => op[1] === 412), 'viewportRect offsets panel x by vr.x + margin')
  assert.ok(rightRects.every((op) => op[1] >= 400), 'panel stays inside the right viewport')
})

test('renderCompareViewportPngSync supports dual, none and shared legend modes', () => {
  const prevDoc = globalThis.document
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas')
      return createMockCanvas(1, 1, { tag: 'out' })
    },
  }
  try {
    const fakeMap = (tag) => {
      const canvas = createMockCanvas(400, 300, { tag })
      return {
        getCanvas: () => canvas,
        getContainer: () => ({ querySelectorAll: () => [canvas] }),
      }
    }
    const leftMap = fakeMap('left')
    const rightMap = fakeMap('right')
    const sharedEntry = {
      kind: 'entry',
      groupId: 'g1',
      entryId: 'g1:shared',
      layerId: 'g1',
      role: 'single',
      text: '共享图层',
      symbol: { kind: 'circle', fill: '#22c55e' },
    }
    const leftRows = [
      sharedEntry,
      { kind: 'entry', groupId: 'g2', entryId: 'g2:left', layerId: 'g2', role: 'single', text: 'Left only', symbol: { kind: 'circle', fill: '#3b82f6' } },
    ]
    const rightRows = [
      sharedEntry,
      { kind: 'entry', groupId: 'g3', entryId: 'g3:right', layerId: 'g3', role: 'single', text: 'Right only', symbol: { kind: 'circle', fill: '#f97316' } },
    ]
    const base = {
      leftMap,
      rightMap,
      mode: 'sideBySide',
      splitPct: 50,
      leftRows,
      rightRows,
      corner: 'top-right',
      collapsed: true,
      dpr: 1,
      t: tZh,
    }

    const dual = renderCompareViewportPngSync({ ...base, legendMode: 'dual' })
    assert.ok(dual.canvas)
    assert.equal(dual.canvas.width, 802)
    const dualTexts = dual.canvas.ops.filter((op) => op[0] === 'fillText').map((op) => op[1])
    assert.ok(dualTexts.includes('左侧图例'))
    assert.ok(dualTexts.includes('右侧图例'))
    assert.ok(dualTexts.includes('Left only'))
    assert.ok(dualTexts.includes('Right only'))
    assert.equal(dualTexts.filter((text) => text === '共享图层').length, 2, 'each side draws its own copy in dual mode')
    const dualRects = dual.canvas.ops.filter((op) => op[0] === 'roundRect')
    assert.ok(dualRects.some((op) => op[1] === 12), 'left legend inside left half')
    assert.ok(dualRects.some((op) => op[1] === 413), 'right legend inside right half (halfW + margin)')
    assert.ok(dualRects.every((op) => op[1] >= 0 && op[1] + op[3] <= 802), 'dual legends stay within the composite')

    const none = renderCompareViewportPngSync({ ...base, legendMode: 'none', collapsed: false })
    assert.ok(none.canvas)
    assert.equal(none.canvas.ops.filter((op) => op[0] === 'fillText').length, 0)
    assert.equal(none.canvas.ops.filter((op) => op[0] === 'roundRect').length, 0)

    const shared = renderCompareViewportPngSync({ ...base, collapsed: false })
    assert.ok(shared.canvas)
    const sharedTexts = shared.canvas.ops.filter((op) => op[0] === 'fillText').map((op) => op[1])
    assert.ok(sharedTexts.includes('图例'))
    assert.ok(!sharedTexts.includes('左侧图例'))
    assert.ok(!sharedTexts.includes('右侧图例'))
    assert.equal(sharedTexts.filter((text) => text === '共享图层').length, 1, 'shared mode dedupes common legend entries')
    assert.ok(sharedTexts.includes('Left only'))
    assert.ok(sharedTexts.includes('Right only'))

    const collapsedShared = renderCompareViewportPngSync({ ...base, collapsed: true })
    assert.ok(collapsedShared.canvas)
    assert.equal(collapsedShared.canvas.ops.filter((op) => op[0] === 'fillText').length, 0)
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

test('compare-export legendMode, exportLegend mapping and dual-mode plumbing source locks', () => {
  const compareExport = readSrc('compare-export.ts')
  const legendDraw = readSrc('legend-draw.ts')

  // legend-draw backwards-compatible opts
  assert.match(legendDraw, /title\?: string/)
  assert.match(legendDraw, /viewportRect\?: \{ x: number; y: number; w: number; h: number \}/)
  assert.match(legendDraw, /const vr = opts\.viewportRect \?\? \{ x: 0, y: 0, w: canvasW, h: canvasH \}/)
  assert.match(legendDraw, /const title = opts\.title \?\? \(opts\.t \? opts\.t\('legend\.title'\) : '图例'\)/)

  // CompareQuickActionContext.legendMode + renderCompareViewportPngSync branches
  assert.match(compareExport, /legendMode\?: 'none' \| 'dual' \| 'shared'/)
  assert.match(compareExport, /const legendMode = ctx\.legendMode \?\? 'shared'/)
  assert.match(compareExport, /const outCtx = legendMode === 'none' \? null : composite\.getContext\('2d'\)/)
  assert.match(compareExport, /outCtx && legendMode === 'dual'/)
  assert.match(compareExport, /const halfW = composite\.width \/ 2/)
  assert.match(compareExport, /title: ctx\.t\('compare\.leftLegendTitle'\)/)
  assert.match(compareExport, /title: ctx\.t\('compare\.rightLegendTitle'\)/)
  assert.match(compareExport, /viewportRect: \{ x: 0, y: 0, w: halfW, h: composite\.height \}/)
  assert.match(compareExport, /viewportRect: \{ x: halfW, y: 0, w: composite\.width - halfW, h: composite\.height \}/)
  assert.match(compareExport, /corner: 'bottom-left'/)

  // Download and clipboard copy both go through renderCompareViewportPngSync.
  assert.match(compareExport, /export async function runCompareQuickExportPng\(ctx: CompareQuickActionContext\): Promise<void> \{\s*const rendered = renderCompareViewportPngSync\(ctx\)/)
  assert.match(compareExport, /export async function runCompareCopyPng\(ctx: CompareQuickActionContext\): Promise<void> \{\s*const rendered = renderCompareViewportPngSync\(ctx\)/)

  // CompareExportActionInput flags and legendMode mapping
  assert.match(compareExport, /showLegend\?: boolean/)
  assert.match(compareExport, /exportLegend\?: boolean/)
  assert.match(compareExport, /const useDualLegend = input\.exportLegend === true && input\.showLegend !== false/)
  assert.match(compareExport, /input\.exportLegend === false\s*\?\s*'none'/)
  assert.match(compareExport, /useDualLegend\s*\?\s*'dual'/)
  assert.match(compareExport, /legendMode,\s*corner: input\.corner,\s*collapsed: useDualLegend \? false : input\.collapsed,/)
})
