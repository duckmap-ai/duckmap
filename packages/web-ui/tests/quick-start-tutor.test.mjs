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
import { createTranslator } from '../dist/i18n/dictionary.js'
import {
  TUTOR_CITY_IDS,
  TUTOR_SAMPLE_CITIES,
  buildTutorSampleFeatureCollection,
  computeTutorSampleBbox,
  defaultTutorCityForLocale,
} from '../dist/quick-start-samples.js'

const SRC = new URL('../src/', import.meta.url)
const read = (rel) => readFileSync(resolve(SRC.pathname, rel), 'utf8')

const tutor = read('QuickStartTutor.tsx')
const workbench = read('workbench/DuckMapWorkbench.tsx')
const mapView = read('MapView.tsx')
const configCard = read('WebgisConfigCard.tsx')

test('quick-start tutor implements the 5-step prototype flow with real workbench actions', () => {
  assert.match(tutor, /const TOTAL_STEPS = 5/)
  assert.match(tutor, /duckmap\.quickStart\.v1/)
  assert.match(tutor, /useWorkbenchTutorSlot\(\)/)
  assert.match(tutor, /createPortal\(trigger, tutorSlot\)/)
  assert.match(tutor, /\/webgis\/import/)
  assert.match(tutor, /prefillComposerDraft\(sessionId, prompt\)/)
  assert.match(tutor, /onOpenSqlStudio\?\.\(\{ sql: SAMPLE_SQL \}\)/)
  assert.match(tutor, /postLayerAction\(sessionId, \{ id: targetId, action: 'set-style', visualStyle \}\)/)
  assert.match(tutor, /\/webgis\/workspace-maps/)
  assert.match(tutor, /action: 'flush'/)
  assert.match(tutor, /tutor\.dontAuto/)
  assert.match(tutor, /tutor\.doneTitle/)
})

test('quick-start tutor is mounted in MapView and its trigger is hosted in the workbench topbar', () => {
  assert.match(mapView, /import \{ QuickStartTutor \} from '\.\/QuickStartTutor\.js'/)
  assert.match(mapView, /<QuickStartTutor/)
  assert.match(workbench, /WorkbenchTutorSlotTarget/)
  assert.match(workbench, /data-workbench-tutor-slot/)
})

test('quick-start tutor i18n keys render in both languages', () => {
  const zh = createTranslator('zh')
  const en = createTranslator('en')
  assert.equal(zh('tutor.trigger'), '向导')
  assert.equal(en('tutor.trigger'), 'Tutor')
  assert.equal(zh('tutor.panelTitle'), '5 步快速上手')
  assert.equal(en('tutor.panelTitle'), '5-Step Quick Start')
  assert.equal(zh('tutor.step5.action').includes('保存'), true)
  assert.equal(en('tutor.step5.action').includes('save'), true)
})

test('quick-start tutor hides the topbar trigger when all 5 steps are done and exports open/progress events', () => {
  assert.match(tutor, /export const TUTOR_OPEN_EVENT = 'duckmap:open-quick-start-tutor'/)
  assert.match(tutor, /export const TUTOR_PROGRESS_EVENT = 'duckmap:quick-start-tutor-progress'/)
  assert.match(tutor, /export function readQuickStartTutorSummary\(\): QuickStartTutorSummary/)
  assert.match(tutor, /hiddenFromTopbar: allDone \|\| progress\.dontAutoOpen/)
  assert.match(tutor, /const showTopbarTrigger = !allDone && !dontAutoOpen/)
  assert.match(tutor, /tutorSlot && showTopbarTrigger \? createPortal\(trigger, tutorSlot\) : null/)
  assert.match(tutor, /window\.addEventListener\(TUTOR_OPEN_EVENT, onOpenRequest\)/)
  assert.match(tutor, /window\.dispatchEvent\(new CustomEvent<QuickStartTutorSummary>\(TUTOR_PROGRESS_EVENT/)
  // 「不再显示」状态变化时也广播进度摘要；TUTOR_OPEN_EVENT 仅打开浮层、不改写 dontAutoOpen
  assert.match(tutor, /\}, \[completed, dontAutoOpen\]\)/)
  assert.match(tutor, /hiddenFromTopbar: allDone \|\| dontAutoOpen,/)
  assert.match(tutor, /const onOpenRequest = \(\): void => \{\s*setOpen\(true\)\s*setPulseNav\(false\)\s*\}/)
  const openHandler = /const onOpenRequest = \(\): void => \{[\s\S]*?\n\s*\}/.exec(tutor)?.[0] ?? ''
  assert.ok(openHandler.length > 0, 'missing TUTOR_OPEN_EVENT handler')
  assert.doesNotMatch(openHandler, /setDontAutoOpen|dontAutoOpen/)
})

test('quick-start tutor "Don\'t show again" hides the topbar trigger while Settings reopen keeps it hidden', () => {
  const zh = createTranslator('zh')
  const en = createTranslator('en')
  assert.equal(zh('tutor.dontAuto'), '不再显示')
  assert.equal(en('tutor.dontAuto'), "Don't show again")
  assert.equal(zh('settings.tutorHidden', { done: 1, total: 5 }), '已完成 1/5 步 · 已从顶栏隐藏')
  assert.equal(en('settings.tutorHidden', { done: 1, total: 5 }), '1/5 completed · Hidden from topbar')
  // 设置页读取 dontAutoOpen 并在隐藏态展示专用副标题，打开按钮仍只派发 TUTOR_OPEN_EVENT
  assert.match(configCard, /dontAutoOpen = parsed\.dontAutoOpen === true/)
  assert.match(configCard, /hiddenFromTopbar: allDone \|\| dontAutoOpen/)
  assert.match(configCard, /tutorSummary\.hiddenFromTopbar/)
  assert.match(configCard, /settings\.tutorHidden/)
  assert.match(configCard, /window\.dispatchEvent\(new CustomEvent\(TUTOR_OPEN_EVENT\)\)/)
})

test('step 4 palette falls back to existing layers or auto-loads the sample layer instead of requiring step 1', () => {
  // 目标选择：示例图层 → 可见矢量图层 → 任意非 tile3d/首个图层 → 空地图自动载入示例 / Target order: sample -> visible vector -> non-tile3d/first -> auto-load sample on empty map
  assert.match(tutor, /function pickPaletteTargetLayer\(list: readonly LayerSummary\[\]\): LayerSummary \| null/)
  assert.match(tutor, /const vectorLayers = list\.filter\(\(layer\) => !isNonStylableBase\(layer\)\)/)
  assert.match(tutor, /const visibleVector = vectorLayers\.find\(\(layer\) => layer\.visible\)/)
  assert.match(tutor, /const nonTile3D = list\.find\(\(layer\) => layer\.mode !== 'tile3d' && !layer\.tile3d\)/)
  assert.match(tutor, /const loadSample = async \(cityId: TutorCityId\): Promise<string \| null> => \{/)
  assert.match(tutor, /if \(existing\) \{[\s\S]*?return existing\.id/)
  // 目标顺序：当前城市示例图层 → 任意已载入示例图层 → 可用矢量图层 → 空地图自动载入当前城市示例
  // Target order: selected city sample -> any loaded tutor sample -> stylable layer -> auto-load selected city on empty map
  assert.match(tutor, /let targetId: string \| null = selectedCityLayer\?\.id \?\? anyLoadedTutorLayer\?\.id \?\? null/)
  assert.match(tutor, /if \(layers\.length === 0\) \{\s*targetId = await loadSample\(selectedCity\)\s*if \(!targetId\) return/)
  assert.match(tutor, /targetId = pickPaletteTargetLayer\(layers\)\?\.id \?\? null/)
  // 不再强绑定第 1 步的样例行 id / No longer bound to the Step 1 sample layer id
  assert.doesNotMatch(tutor, /const targetId = sampleLayer\?\.id \?\? sampleLayerId/)
  // 保持 set-style 契约不变 / Existing set-style contract preserved
  assert.match(tutor, /postLayerAction\(sessionId, \{ id: targetId, action: 'set-style', visualStyle \}\)/)
  // 文案去除硬前置 / Copy no longer demands completing Step 1 first
  const zh = createTranslator('zh')
  const en = createTranslator('en')
  assert.equal(zh('tutor.step4.tip'), '点击上方色带，实时为当前地图图层换色。')
  assert.equal(en('tutor.step4.tip'), 'Click any ramp above to recolor a map layer live.')
  assert.equal(zh('tutor.step4.needData'), '请先在地图中添加至少一个图层，再尝试换色。')
  assert.equal(en('tutor.step4.needData'), 'Add at least one layer to the map to preview palettes.')
  assert.doesNotMatch(zh('tutor.step4.tip') + zh('tutor.step4.needData'), /第 1 步/)
  assert.doesNotMatch(en('tutor.step4.tip') + en('tutor.step4.needData'), /Step 1/)
})

test('workbench settings card exposes the tutor row and reopens the wizard without importing the tutor chunk', () => {
  assert.match(configCard, /data-settings-tutor=""/)
  assert.match(configCard, /styles\.settingsTutorCard/)
  assert.match(configCard, /settings\.tutorTitle/)
  assert.match(configCard, /settings\.tutorDone/)
  assert.match(configCard, /settings\.tutorProgress/)
  assert.match(configCard, /settings\.tutorHidden/)
  assert.match(configCard, /settings\.tutorOpenBtn/)
  assert.match(configCard, /settings\.tutorReopenBtn/)
  assert.match(configCard, /onClose\?\.\(\)\s*window\.dispatchEvent\(new CustomEvent\(TUTOR_OPEN_EVENT\)\)/)
  // 不静态导入 QuickStartTutor，避免 gis chunk 依赖泄漏进 DSH shell / No static import of QuickStartTutor so gis deps never leak into the DSH shell chunk
  assert.doesNotMatch(configCard, /from '\.\/QuickStartTutor\.js'/)
  assert.equal(createTranslator('zh')('settings.tutorTitle'), '5 步快速上手')
  assert.equal(createTranslator('en')('settings.tutorTitle'), '5-Step Quick Start')
  assert.equal(createTranslator('zh')('settings.tutorDone', { done: 5, total: 5 }), '已完成 5/5')
  assert.equal(createTranslator('en')('settings.tutorProgress', { done: 3, total: 5 }), 'Progress 3/5')
})

const EXPECTED_CITY_IDS = [
  'new-york',
  'shanghai',
  'london',
  'singapore',
  'dubai',
  'sydney',
  'sao-paulo',
  'cape-town',
]

/** 每座城市合理的 WGS-84 经纬度范围（防止跨城市坐标串台）。 / Plausible WGS-84 bounds per city (guards against cross-city mixups). */
const CITY_BOUNDS = {
  'new-york': { minLng: -75, maxLng: -73, minLat: 40, maxLat: 41 },
  shanghai: { minLng: 121, maxLng: 122, minLat: 30, maxLat: 32 },
  london: { minLng: -1, maxLng: 0.5, minLat: 51, maxLat: 52 },
  singapore: { minLng: 103, maxLng: 105, minLat: 1, maxLat: 2 },
  dubai: { minLng: 54, maxLng: 56, minLat: 24, maxLat: 26 },
  sydney: { minLng: 150, maxLng: 152, minLat: -35, maxLat: -33 },
  'sao-paulo': { minLng: -47.5, maxLng: -45.5, minLat: -24.5, maxLat: -22.5 },
  'cape-town': { minLng: 17.5, maxLng: 19.5, minLat: -35, maxLat: -32.5 },
}

/** 每城首尾门店坐标快照（与 verified_tutor_stores.json 精确一致）。 / First/last store coordinate snapshots matching the verified dataset exactly. */
const CITY_STORE_SNAPSHOTS = {
  'new-york': {
    first: { lng: -73.985687, lat: 40.748185, name: 'Starbucks · Empire State Building Reserve' },
    last: { lng: -73.958947, lat: 40.708918, name: "McDonald's · 267 Broadway (Williamsburg)" },
  },
  shanghai: {
    first: { lng: 121.470958, lat: 31.236462, name: 'Starbucks · Nanjing Rd Reserve (人民广场臻选)' },
    last: { lng: 121.506855, lat: 31.263935, name: "McDonald's · Dalian Rd (大连路)" },
  },
  london: {
    first: { lng: -0.121607, lat: 51.512256, name: 'Starbucks · 10 Russell St (Covent Garden)' },
    last: { lng: -0.108489, lat: 51.533327, name: "McDonald's · 65-67 Chapel Market (Angel)" },
  },
  singapore: {
    first: { lng: 103.849795, lat: 1.290098, name: 'Starbucks · 25 North Bridge Rd' },
    last: { lng: 103.827299, lat: 1.319573, name: "McDonald's · Alocassia (383 Bukit Timah Rd)" },
  },
  dubai: {
    first: { lng: 55.234919, lat: 25.180516, name: 'Starbucks · Al Wasl Rd (Jumeirah)' },
    last: { lng: 55.243884, lat: 25.091888, name: "McDonald's · Umm Suqeim Rd (Dubai Hills)" },
  },
  sydney: {
    first: { lng: 151.206616, lat: -33.871880, name: 'Starbucks · Queen Victoria Building' },
    last: { lng: 151.203355, lat: -33.906042, name: "McDonald's · Green Square (305a Botany Rd)" },
  },
  'sao-paulo': {
    first: { lng: -46.653016, lat: -23.565918, name: 'Starbucks · 1054 Alameda Santos (Paulista)' },
    last: { lng: -46.619423, lat: -23.589623, name: "McDonald's · Ipiranga" },
  },
  'cape-town': {
    first: { lng: 18.420166, lat: -33.903733, name: 'Starbucks · V&A Waterfront (Victoria Wharf)' },
    last: { lng: 18.549413, lat: -33.926232, name: "McDonald's · Viking Way (Epping)" },
  },
}

test('quick-start samples define 8 ordered cities with 12 verified real stores each', () => {
  assert.deepEqual([...TUTOR_CITY_IDS], EXPECTED_CITY_IDS)
  assert.deepEqual(Object.keys(TUTOR_SAMPLE_CITIES), EXPECTED_CITY_IDS)

  for (const cityId of EXPECTED_CITY_IDS) {
    const city = TUTOR_SAMPLE_CITIES[cityId]
    assert.ok(city, `missing sample city ${cityId}`)
    assert.equal(city.labelKey, `tutor.city.${cityId}`)
    assert.equal(city.stores.length, 12, `${cityId} should have 12 stores`)

    const bounds = CITY_BOUNDS[cityId]
    const brands = city.stores.map((store) => store.brand)
    assert.equal(brands.filter((b) => b === 'Starbucks').length, 6, `${cityId} should have 6 Starbucks`)
    assert.equal(brands.filter((b) => b === "McDonald's").length, 6, `${cityId} should have 6 McDonald's`)
    assert.ok(brands.every((b) => b === 'Starbucks' || b === "McDonald's"))
    assert.ok(city.stores.filter((s) => s.brand === 'Starbucks' && s.core).length >= 1, `${cityId} Starbucks needs a core store`)
    assert.ok(city.stores.filter((s) => s.brand === "McDonald's" && s.core).length >= 1, `${cityId} McDonald's needs a core store`)

    const coordKeys = new Set()
    for (const store of city.stores) {
      assert.equal(typeof store.lng, 'number')
      assert.equal(typeof store.lat, 'number')
      assert.ok(Number.isFinite(store.lng) && Number.isFinite(store.lat), `${cityId} has non-finite coordinates`)
      assert.ok(store.lng >= -180 && store.lng <= 180, `${cityId} lng out of WGS-84 range: ${store.lng}`)
      assert.ok(store.lat >= -90 && store.lat <= 90, `${cityId} lat out of WGS-84 range: ${store.lat}`)
      assert.ok(
        store.lng >= bounds.minLng && store.lng <= bounds.maxLng
        && store.lat >= bounds.minLat && store.lat <= bounds.maxLat,
        `${cityId} store out of plausible city bounds: ${store.name} (${store.lng}, ${store.lat})`,
      )
      assert.equal(typeof store.name, 'string')
      assert.ok(store.name.trim().length > 0, `${cityId} has empty store name`)
      assert.ok(store.name.startsWith(`${store.brand} · `), `${cityId} store name should start with brand: ${store.name}`)
      assert.equal(typeof store.core, 'boolean')
      coordKeys.add(`${store.lng},${store.lat}`)
    }
    assert.equal(coordKeys.size, 12, `${cityId} has duplicate coordinates`)

    const snapshot = CITY_STORE_SNAPSHOTS[cityId]
    const first = city.stores[0]
    const last = city.stores[11]
    assert.deepEqual({ lng: first.lng, lat: first.lat, name: first.name }, snapshot.first)
    assert.deepEqual({ lng: last.lng, lat: last.lat, name: last.name }, snapshot.last)
  }

  // 保留源数据 6 位小数精度（不四舍五入） / Preserve 6-decimal source precision (no rounding)
  assert.equal(TUTOR_SAMPLE_CITIES['new-york'].stores[10].lat, 40.765900)
  assert.equal(TUTOR_SAMPLE_CITIES.shanghai.stores[5].lat, 31.256690)
  assert.equal(TUTOR_SAMPLE_CITIES['new-york'].stores[0].lng, -73.985687)
})

test('quick-start samples pick the default city by UI locale', () => {
  assert.equal(defaultTutorCityForLocale('zh'), 'shanghai')
  assert.equal(defaultTutorCityForLocale('en'), 'new-york')
})

test('buildTutorSampleFeatureCollection emits valid GeoJSON features with id/name/brand/city/core properties', () => {
  for (const cityId of TUTOR_CITY_IDS) {
    const city = TUTOR_SAMPLE_CITIES[cityId]
    const cityLabel = `label:${cityId}`
    const fc = buildTutorSampleFeatureCollection(cityId, cityLabel)
    assert.equal(fc.type, 'FeatureCollection')
    assert.equal(fc.features.length, 12)
    fc.features.forEach((feature, index) => {
      const store = city.stores[index]
      assert.equal(feature.type, 'Feature')
      assert.equal(feature.geometry.type, 'Point')
      assert.deepEqual(feature.geometry.coordinates, [store.lng, store.lat])
      assert.deepEqual(Object.keys(feature.properties), ['id', 'name', 'brand', 'city', 'core'])
      assert.equal(feature.properties.id, index + 1)
      assert.equal(feature.properties.name, store.name)
      assert.equal(feature.properties.brand, store.brand)
      assert.equal(feature.properties.city, cityLabel)
      assert.equal(feature.properties.core, store.core)
    })
    // JSON 可序列化且不丢失坐标精度 / JSON-serializable without losing coordinate precision
    const roundTrip = JSON.parse(JSON.stringify(fc))
    assert.deepEqual(roundTrip, fc)
  }
})

test('computeTutorSampleBbox returns valid [minLng, minLat, maxLng, maxLat] for every city', () => {
  for (const cityId of TUTOR_CITY_IDS) {
    const stores = TUTOR_SAMPLE_CITIES[cityId].stores
    const bbox = computeTutorSampleBbox(cityId)
    assert.equal(bbox.length, 4)
    assert.ok(bbox.every((n) => Number.isFinite(n)))
    const [minLng, minLat, maxLng, maxLat] = bbox
    assert.ok(minLng < maxLng, `${cityId} bbox needs minLng < maxLng`)
    assert.ok(minLat < maxLat, `${cityId} bbox needs minLat < maxLat`)
    assert.equal(minLng, Math.min(...stores.map((s) => s.lng)))
    assert.equal(maxLng, Math.max(...stores.map((s) => s.lng)))
    assert.equal(minLat, Math.min(...stores.map((s) => s.lat)))
    assert.equal(maxLat, Math.max(...stores.map((s) => s.lat)))
  }
})

test('quick-start sample module stays dictionary-free and tree-shakeable', () => {
  const src = read('quick-start-samples.ts')
  assert.match(src, /SPDX-License-Identifier: MIT/)
  assert.match(src, /import type \{ WebgisKey \} from '\.\/i18n\/keys\.js'/)
  assert.doesNotMatch(src, /from '\.\/i18n\/dictionary\.js'/)
  const compiled = readFileSync(new URL('../dist/quick-start-samples.js', import.meta.url), 'utf8')
  assert.doesNotMatch(compiled, /dictionary/)
  assert.doesNotMatch(compiled, /^import /m)
})

test('quick-start tutor city i18n keys and parameterized Step 1 / Step 2 copy render in both languages', () => {
  const zh = createTranslator('zh')
  const en = createTranslator('en')
  const expectedLabels = {
    'new-york': ['纽约', 'New York'],
    shanghai: ['上海', 'Shanghai'],
    london: ['伦敦', 'London'],
    singapore: ['新加坡', 'Singapore'],
    dubai: ['迪拜', 'Dubai'],
    sydney: ['悉尼', 'Sydney'],
    'sao-paulo': ['圣保罗', 'São Paulo'],
    'cape-town': ['开普敦', 'Cape Town'],
  }
  for (const [cityId, [zhLabel, enLabel]] of Object.entries(expectedLabels)) {
    assert.equal(zh(`tutor.city.${cityId}`), zhLabel)
    assert.equal(en(`tutor.city.${cityId}`), enLabel)
    for (const [t, label] of [[zh, zhLabel], [en, enLabel]]) {
      const layerName = t('tutor.sampleLayerName', { city: label })
      assert.ok(layerName.includes(label))
      assert.doesNotMatch(layerName, /\{/)
      assert.doesNotMatch(t('tutor.step1.action', { city: label, count: 12 }), /\{/)
      assert.ok(t('tutor.step1.action', { city: label, count: 12 }).includes(label))
      assert.ok(t('tutor.step1.action', { city: label, count: 12 }).includes('12'))
      assert.doesNotMatch(t('tutor.step1.doneAction', { city: label }), /\{/)
      assert.ok(t('tutor.step1.doneAction', { city: label }).includes(label))
      assert.doesNotMatch(t('tutor.step1.toast', { layer: layerName, count: 12 }), /\{/)
      assert.ok(t('tutor.step1.toast', { layer: layerName, count: 12 }).includes(layerName))
    }
  }

  assert.equal(zh('tutor.step1.cityHint'), '选择示例城市 · 零售门店')
  assert.equal(en('tutor.step1.cityHint'), 'Pick a city · Retail Stores')
  assert.equal(zh('tutor.sampleLayerName', { city: '上海' }), '上海示例门店')
  assert.equal(en('tutor.sampleLayerName', { city: 'São Paulo' }), 'São Paulo Sample Stores')
  assert.equal(zh('tutor.step1.action', { city: '上海', count: 12 }), '载入上海示例门店（12 点）')
  assert.equal(en('tutor.step1.action', { city: 'New York', count: 12 }), 'Load New York sample stores (12 pts)')
  assert.equal(zh('tutor.step1.doneAction', { city: '伦敦' }), '✓ 已载入伦敦示例门店')
  assert.equal(en('tutor.step1.doneAction', { city: 'London' }), '✓ London sample loaded')
  assert.equal(zh('tutor.step1.toast', { layer: '上海示例门店', count: 12 }), '已载入示例图层：上海示例门店（12 个要素）')
  assert.equal(en('tutor.step1.toast', { layer: 'New York Sample Stores', count: 12 }), 'Loaded sample layer: New York Sample Stores (12 features)')
  assert.equal(zh('tutor.step2.prompt'), '帮我为核心门店生成 1km 服务覆盖圈，并标记潜在缺口区域。')
  assert.equal(en('tutor.step2.prompt'), 'Build 1 km service buffers around the core stores and highlight coverage gaps.')
  assert.doesNotMatch(zh('tutor.step2.prompt') + en('tutor.step2.prompt'), /上海|Shanghai|\{city\}/)
})

test('quick-start tutor Step 1 renders an 8-city selector and supports loading additional cities after completion', () => {
  const samples = read('quick-start-samples.ts')
  assert.match(samples, /export const TUTOR_CITY_IDS = \[[\s\S]*?'new-york'[\s\S]*?'shanghai'[\s\S]*?'london'[\s\S]*?'singapore'[\s\S]*?'dubai'[\s\S]*?'sydney'[\s\S]*?'sao-paulo'[\s\S]*?'cape-town'[\s\S]*?\] as const/)

  // 4×2 城市选择器替换旧格式 chips，并标注已载入城市 / 4×2 city grid replaces the old format chips and marks loaded cities
  assert.match(tutor, /import \{[\s\S]*?TUTOR_CITY_IDS[\s\S]*?\} from '\.\/quick-start-samples\.js'/)
  assert.match(tutor, /import \{ uiLocale \} from '\.\/ui-locale\.js'/)
  assert.match(tutor, /const \[selectedCity, setSelectedCity\] = useState<TutorCityId>\(\(\) => defaultTutorCityForLocale\(uiLocale\(\)\)\)/)
  assert.match(tutor, /TUTOR_CITY_IDS\.map\(\(cityId\) => \{/)
  assert.match(tutor, /onClick=\{\(\) => setSelectedCity\(cityId\)\}/)
  assert.match(tutor, /aria-pressed=\{selectedCity === cityId\}/)
  assert.match(tutor, /data-tutor-city=\{cityId\}/)
  assert.match(tutor, /data-tutor-city-loaded=\{loaded \? 'true' : 'false'\}/)
  assert.match(tutor, /styles\.cityHint/)
  assert.match(tutor, /styles\.cityGrid/)
  assert.match(tutor, /styles\.cityBtn/)
  assert.match(tutor, /styles\.cityLoadedDot/)
  assert.match(tutor, /t\('tutor\.step1\.cityHint'\)/)
  assert.doesNotMatch(tutor, /styles\.formats/)
  assert.doesNotMatch(tutor, /\.dmapkg'/)

  // 多城市 sessionStorage JSON map（忽略旧版纯字符串） / Multi-city sessionStorage JSON map (ignores legacy plain string)
  assert.match(tutor, /type LoadedCityLayers = Partial<Record<TutorCityId, string>>/)
  assert.match(tutor, /function readLoadedCityLayers\(sessionId\?: string\): LoadedCityLayers/)
  assert.match(tutor, /function writeLoadedCityLayers\(sessionId: string \| undefined, layers: LoadedCityLayers\): void/)
  assert.match(tutor, /JSON\.parse\(raw\)/)
  assert.match(tutor, /typeof parsed !== 'object' \|\| parsed === null \|\| Array\.isArray\(parsed\)/)
  assert.match(tutor, /JSON\.stringify\(layers\)/)

  // 每城独立完成态：已载入其他城市后，切换到未载入城市按钮仍可点击 / Per-city completion keeps the button enabled for unloaded cities
  assert.match(tutor, /const step0Done = completed\.has\(0\) && Boolean\(selectedCityLayer\)/)
  assert.match(tutor, /const stepDone = step === 0 \? step0Done : completed\.has\(step\)/)
  assert.match(tutor, /disabled=\{busy \|\| stepDone\}/)
  assert.match(tutor, /if \(busy \|\| stepDone\) return/)

  // 载入逻辑：按城市复用（记录 id 或图层名前缀）或导入并记录层 id / Load logic: reuse per city (recorded id or layer name prefix) or import and record layer id
  assert.match(tutor, /const loadSample = async \(cityId: TutorCityId\): Promise<string \| null> => \{/)
  assert.match(tutor, /const existing = findCitySampleLayer\(cityId\)/)
  assert.match(tutor, /onFitBbox\?\.\(existing\.bbox \?\? computeTutorSampleBbox\(cityId\)\)/)
  assert.match(tutor, /const fc = buildTutorSampleFeatureCollection\(cityId, cityLabel\)/)
  assert.match(tutor, /onFitBbox\?\.\(computeTutorSampleBbox\(cityId\)\)/)
  assert.match(tutor, /writeLoadedCityLayers\(sessionId, nextLoaded\)/)
  assert.match(tutor, /await loadSample\(selectedCity\)/)

  // Reset 恢复当前语言默认城市 / Reset restores the locale default city
  assert.match(tutor, /setSelectedCity\(defaultTutorCityForLocale\(uiLocale\(\)\)\)/)

  // Step 2 提示词与具体城市解绑，在预览/复制/预填/气泡四处直接使用通用指令 / Step 2 prompt is city-agnostic across preview, copy, prefill, and bubble
  const promptCalls = tutor.match(/t\('tutor\.step2\.prompt'\)/g) ?? []
  assert.ok(promptCalls.length >= 4, `Expected >=4 city-agnostic tutor.step2.prompt calls, got ${promptCalls.length}`)
  assert.doesNotMatch(tutor, /t\('tutor\.step2\.prompt',/)
  assert.match(tutor, /step === 0 \? \{ city: selectedCityLabel, count: selectedCityCount \} : undefined/)
  assert.match(tutor, /step === 0 \? \{ city: selectedCityLabel \} : undefined/)
  assert.match(tutor, /t\('tutor\.step1\.toast', \{ layer: layerName, count: cityCount \}\)/)
})
