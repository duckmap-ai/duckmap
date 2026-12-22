/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { strToU8, unzipSync, zipSync } from 'fflate'
import {
  DMAP_FILE_MAX_BYTES,
  DMAP_INLINE_MAX_BYTES,
  DMAP_INLINE_MAX_FEATURES,
  DMAP_INLINE_TOTAL_MAX_BYTES,
  DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES,
  DMAP_SCHEMA_VERSION,
  isDmapZipBytes,
  isLegacyDuckmapZipBytes,
} from '@duckmap/shared/dmap-project'
import {
  DmapExportError,
  LEGACY_DMAP_UNSUPPORTED_MESSAGE,
  analyzeDmapExportPlan,
  applyDmapProjectToState,
  isDmapJsonBuffer,
  isDmapKgBuffer,
  isDmapFileName,
  isDmapKgFileName,
  isLegacyDuckmapFileName,
  isLegacyDuckmapZipBuffer,
  parseDmapProject,
  parseDmapProjectFromPath,
  saveDmapProjectToWorkspace,
  serializeDmapProject,
  writeDmapProjectFile,
} from '../dist/dmap-project.js'
import { emptyWebgisState } from '../dist/session-state.js'
import { makeResultLayer } from '../dist/geo-processing.js'
import { applyRgisProjectToState, parseRgisProject, serializeRgisProject } from '../dist/rgis-project.js'

function makePointsFc(n) {
  return {
    type: 'FeatureCollection',
    features: Array.from({ length: n }, (_, i) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [116.3 + (i % 100) * 0.001, 39.9 + Math.floor(i / 100) * 0.001] },
      properties: { id: i + 1, name: `P${i + 1}`, category: i % 2 === 0 ? 'A' : 'B', year: 2020 + (i % 5) },
    })),
  }
}

function makeLayer(id, name, fc, extra = {}) {
  return makeResultLayer({ id, name, geojson: fc, source: 'test', color: '#2563eb', ...extra })
}

function makeExactBytesLayer(id, name, targetBytes) {
  const layer = makeLayer(id, name, {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [116, 39] }, properties: { id: 1, pad: '' } }],
  })
  const baseBytes = Buffer.byteLength(JSON.stringify(layer.geojson), 'utf8')
  assert.ok(targetBytes > baseBytes)
  layer.geojson.features[0].properties = { id: 1, pad: 'a'.repeat(targetBytes - baseBytes) }
  assert.equal(Buffer.byteLength(JSON.stringify(layer.geojson), 'utf8'), targetBytes)
  return layer
}

function applyDeps(overrides = {}) {
  return {
    seqs: { importSeq: 0, navigateSeq: 0, referenceSeq: 0, basemapSeq: 0 },
    dropLayerResources: () => {},
    servicesFile: join(tmpdir(), 'nonexistent-dmap-services.json'),
    bumpActivateGis: () => {},
    ...overrides,
  }
}

describe('.dmap / .dmapkg protocol constants and MapLibre Style v8 codec', () => {
  it('centralizes normative limits and format helpers', () => {
    assert.equal(DMAP_INLINE_MAX_FEATURES, 2_000)
    assert.equal(DMAP_INLINE_MAX_BYTES, 4 * 1024 * 1024)
    assert.equal(DMAP_INLINE_TOTAL_MAX_BYTES, 16 * 1024 * 1024)
    assert.equal(DMAP_FILE_MAX_BYTES, 32 * 1024 * 1024)
    assert.equal(DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES, 128 * 1024 * 1024)
    assert.equal(DMAP_SCHEMA_VERSION, 2)
    assert.equal(isDmapFileName('a.dmap'), true)
    assert.equal(isDmapKgFileName('a.dmapkg'), true)
    assert.equal(isLegacyDuckmapFileName('a.duckmap'), true)
    assert.equal(isLegacyDuckmapFileName('a.duckmap.zip'), true)
    assert.equal(isDmapFileName('a.duckmap'), false)
    assert.equal(isDmapKgFileName('a.duckmap.zip'), false)
  })

  it('round-trips small inline layers, thematic styling, groups, basemap, and Phase 2 state/bindings', async () => {
    const state = emptyWebgisState()
    const layer = makeLayer('layer_parks', '城市公园', makePointsFc(25), { color: '#10b981' })
    layer.where = "category = 'A'"
    layer.opacity = 0.85
    layer.groupId = 'grp_1'
    layer.thematic = {
      method: 'unique',
      field: 'category',
      categories: ['A', 'B'],
      colors: ['#2563eb', '#f59e0b'],
      breaks: [],
      missing: 0,
      ramp: 'Set1',
    }
    state.layers.push(layer)
    state.layerGroups.push({ id: 'grp_1', name: '规划专题' })
    state.basemap = {
      seq: 1,
      id: 'openfreemap-liberty',
      name: 'OpenFreeMap Liberty',
      kind: 'style',
      url: 'https://tiles.openfreemap.org/styles/liberty',
      crs: 'wgs84',
      source: 'client',
    }
    state.projectDocState = {
      state: { yearRange: [2021, 2024], activeCategories: ['A'] },
      bindings: [
        { id: 'b-year', stateKey: 'yearRange', targetLayerIds: ['layer_parks-circle'], mode: 'filter', field: 'year', op: 'between' },
      ],
      ui: { timeline: { enabled: true, bindState: 'yearRange', min: 2020, max: 2025, step: 1 } },
    }

    const out = await serializeDmapProject(state, {
      projectName: '北京公园分布',
      mode: 'dmap',
      viewport: { lng: 116.397, lat: 39.908, zoom: 11.5 },
    })
    assert.equal(out.format, 'dmap')
    assert.equal(out.doc.version, 8)
    assert.equal(out.doc.name, '北京公园分布')
    assert.deepEqual(out.doc.center, [116.397, 39.908])
    assert.equal(out.doc.zoom, 11.5)
    assert.equal(out.doc.metadata.duckmap.schemaVersion, 2)
    assert.equal(out.doc.metadata.duckmap.datasets.layer_parks.kind, 'inline')
    assert.equal(isDmapJsonBuffer(Buffer.from(out.dmapJson, 'utf8')), true)

    const circleLayer = out.doc.layers.find((l) => l.type === 'circle')
    assert.ok(circleLayer)
    assert.ok(Array.isArray(circleLayer.paint['circle-color']))
    assert.equal(circleLayer.paint['circle-color'][0], 'match')

    const parsed = await parseDmapProject(Buffer.from(out.dmapJson, 'utf8'))
    assert.equal(parsed.projectName, '北京公园分布')
    assert.equal(parsed.layers.length, 1)
    assert.equal(parsed.layers[0].geojson.features.length, 25)
    assert.deepEqual(parsed.projectDocState?.state, { yearRange: [2021, 2024], activeCategories: ['A'] })
    assert.equal(parsed.projectDocState?.bindings?.length, 1)

    const target = emptyWebgisState()
    const applied = await applyDmapProjectToState(parsed, target, 'sess-1', 'replace', applyDeps({
      resolvedProjectPath: '/tmp/北京公园分布.dmap',
    }))
    assert.equal(applied.layerCount, 1)
    assert.equal(target.layers[0].name, '城市公园')
    assert.equal(target.layers[0].where, "category = 'A'")
    assert.equal(target.layers[0].groupId, 'grp_1')
    assert.equal(target.layerGroups[0].name, '规划专题')
    assert.equal(target.projectPath, '/tmp/北京公园分布.dmap')
    assert.equal(target.projectFormat, 'dmap')
    assert.deepEqual(target.projectDocState?.state, { yearRange: [2021, 2024], activeCategories: ['A'] })
  })

  it('imports plain MapLibre Style v8 without DuckMap metadata', async () => {
    const plainStyle = {
      version: 8,
      name: 'External MapLibre Map',
      center: [121.47, 31.23],
      zoom: 12,
      sources: { pts: { type: 'geojson', data: makePointsFc(3) } },
      layers: [{ id: 'pts-circle', type: 'circle', source: 'pts', paint: { 'circle-color': '#ef4444' } }],
    }
    const parsed = await parseDmapProject(Buffer.from(JSON.stringify(plainStyle), 'utf8'))
    assert.equal(parsed.projectName, 'External MapLibre Map')
    assert.equal(parsed.sourceFormat, 'dmap')
    assert.equal(parsed.layers.length, 1)
    assert.equal(parsed.layers[0].geojson.features.length, 3)
    assert.equal(isDmapZipBytes(zipSync({ 'x.dmap': strToU8(JSON.stringify(plainStyle)) })), true)
    assert.equal(isDmapZipBytes(zipSync({ 'shape.shp': strToU8('x') })), false)
  })
})

describe('.dmap inline thresholds (2000 features / 4 MiB / 16 MiB)', () => {
  it('inlines at 2,000 features and 4 MiB exactly, but not at 2,001 features or 4 MiB + 1 byte', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-dmap-boundary-'))
    try {
      const bigFile = join(dir, 'points_2001.geojson')
      await writeFile(bigFile, JSON.stringify(makePointsFc(2001)), 'utf8')

      const state = emptyWebgisState()
      state.layers.push(makeLayer('l2000', '两千点', makePointsFc(2000)))
      const l2001 = makeLayer('l2001', '两千零一点', makePointsFc(2001))
      l2001.sourcePath = bigFile
      l2001.totalCount = 2001
      state.layers.push(l2001)
      state.layers.push(makeExactBytesLayer('l4m', '刚好四兆', 4 * 1024 * 1024))
      state.layers.push(makeExactBytesLayer('l4m1', '四兆多一字节', 4 * 1024 * 1024 + 1))

      const out = await serializeDmapProject(state, { projectName: '边界测试', mode: 'dmap', baseDir: dir })
      const ds = out.doc.metadata.duckmap.datasets
      assert.equal(ds.l2000.kind, 'inline')
      assert.equal(ds.l2001.kind, 'file')
      assert.match(ds.l2001.path, /points_2001\.geojson$/)
      assert.equal(ds.l4m.kind, 'inline')
      assert.equal(ds.l4m1.kind, 'memory-placeholder')
      assert.equal(ds.l4m1.totalCount, 1)
      assert.ok(out.notices.some((n) => n.includes('四兆多一字节') && n.includes('元数据占位')))
      assert.ok(out.impacts.some((i) => i.layerId === 'l2001' && i.action === 'file-ref'))
      assert.ok(out.impacts.some((i) => i.layerId === 'l4m1' && i.action === 'memory-placeholder'))

      const parsed = await parseDmapProject(Buffer.from(out.dmapJson, 'utf8'), { baseDir: dir })
      const p2000 = parsed.layers.find((l) => l.meta.id === 'l2000')
      const p2001 = parsed.layers.find((l) => l.meta.id === 'l2001')
      const p4m1 = parsed.layers.find((l) => l.meta.id === 'l4m1')
      assert.equal(p2000.geojson.features.length, 2000)
      assert.equal(p2001.geojson.features.length, 2001)
      assert.equal(p4m1.geojson.features.length, 0, 'memory-placeholder must not silently sample data')
      assert.equal(p4m1.dataset.totalCount, 1)
      assert.ok(parsed.notices.some((n) => n.includes('元数据占位')))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('blocks .dmap when total inline data exceeds 16 MiB and recommends .dmapkg', async () => {
    const state = emptyWebgisState()
    for (let i = 0; i < 5; i++) {
      state.layers.push(makeExactBytesLayer(`big_${i}`, `大图层${i}`, 3_500_000))
    }
    // 5 × 3.5 MB = 17.5 MB inline-eligible > 16 MiB
    const plan = await analyzeDmapExportPlan(state)
    assert.equal(plan.canSaveDmap, false)
    assert.match(plan.dmapBlockedReason, /16 MiB/)
    assert.equal(plan.recommendedFormat, 'dmapkg')

    await assert.rejects(
      () => serializeDmapProject(state, { projectName: '超限', mode: 'dmap' }),
      (err) => err instanceof DmapExportError && err.code === 'DMAP_INLINE_TOTAL_EXCEEDED',
    )

    // .dmapkg still succeeds: first layers inline up to the 16 MiB budget, overflow is packaged.
    const pkg = await serializeDmapProject(state, { projectName: '超限打包', mode: 'dmapkg' })
    assert.equal(pkg.format, 'dmapkg')
    assert.ok(pkg.packagedLayerIds.length >= 1)
    assert.ok(pkg.dataFiles.length >= 1)
    assert.equal(pkg.notices.some((n) => n.includes('16 MiB')), false)
  })
})

describe('.dmapkg packaging plan (categories, 128 MB recommendation, memory forced)', () => {
  it('groups DB / external / tile / memory candidates with estimated MB and honors default selections', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-dmapkg-plan-'))
    try {
      const extFile = join(dir, 'external_2001.geojson')
      await writeFile(extFile, JSON.stringify(makePointsFc(2001)), 'utf8')
      const tileFile = join(dir, 'tiles.mbtiles')
      await writeFile(tileFile, Buffer.alloc(4096, 1))

      const state = emptyWebgisState()
      state.layers.push(makeLayer('small', '小图层', makePointsFc(10)))
      const dbBig = makeLayer('dbBig', '数据库大图层', makePointsFc(2001), { totalCount: 2001 })
      dbBig.reload = { kind: 'db', sourceId: 'pg_prod', table: 'public.parcels', geometryColumn: 'geom' }
      state.layers.push(dbBig)
      const extBig = makeLayer('extBig', '外部大文件', makePointsFc(2001), { totalCount: 2001 })
      extBig.sourcePath = extFile
      state.layers.push(extBig)
      const tileLayer = makeLayer('tile1', '离线瓦片', { type: 'FeatureCollection', features: [] })
      tileLayer.mode = 'tile'
      tileLayer.tile = {
        provider: 'mbtiles',
        tileKind: 'raster',
        archiveId: 'a1',
        token: 't1',
        urlTemplate: '/webgis/tiles/t1/{z}/{x}/{y}.png',
        format: 'png',
        tileSize: 256,
        scheme: 'xyz',
        sourcePath: tileFile,
      }
      state.layers.push(tileLayer)
      state.layers.push(makeLayer('memBig', '内存大图层', makePointsFc(2001), { totalCount: 2001 }))

      const plan = await analyzeDmapExportPlan(state, { baseDir: dir })
      assert.equal(plan.recommendedFormat, 'dmapkg')
      assert.equal(plan.hasBigLayers, true)
      assert.equal(plan.hasNoDataLayers, true)
      assert.equal(plan.canSaveDmap, true)
      const byCat = (c) => plan.items.filter((x) => x.category === c)
      assert.equal(byCat('db').length, 1)
      assert.equal(byCat('external').length, 1)
      assert.equal(byCat('tile').length, 1)
      assert.equal(byCat('memory').length, 1)
      for (const item of plan.items) {
        assert.equal(typeof item.estimatedMB, 'number')
        assert.ok(item.estimatedMB > 0)
        assert.equal(item.defaultSelected, true, `${item.category} <=128MB should default checked`)
      }
      const mem = byCat('memory')[0]
      assert.equal(mem.forced, true)
      assert.equal(plan.bigLayers.some((i) => i.action === 'db-link'), true)
      assert.equal(plan.bigLayers.some((i) => i.action === 'file-ref'), true)
      assert.equal(plan.bigLayers.some((i) => i.action === 'tile-path'), true)
      assert.equal(plan.bigLayers.some((i) => i.action === 'memory-placeholder'), true)

      const pkg = await serializeDmapProject(state, {
        projectName: '打包测试',
        mode: 'dmapkg',
        baseDir: dir,
        messagesSidecarText: '{"schema":"duckmap.messages.v1","entries":[]}',
      })
      assert.equal(pkg.format, 'dmapkg')
      assert.equal(isDmapKgBuffer(pkg.pkgBytes), true)
      const zipEntries = Object.keys(unzipSync(pkg.pkgBytes))
      assert.ok(zipEntries.includes('打包测试.dmap'))
      assert.ok(zipEntries.includes('打包测试.dmap.logs/messages.json'))
      assert.ok(zipEntries.some((k) => k.startsWith('data/') && k.endsWith('.mbtiles')))
      assert.ok(pkg.packagedLayerIds.includes('dbBig'))
      assert.ok(pkg.packagedLayerIds.includes('extBig'))
      assert.ok(pkg.packagedLayerIds.includes('tile1'))
      assert.ok(pkg.packagedLayerIds.includes('memBig'))

      const parsed = await parseDmapProject(pkg.pkgBytes)
      try {
        assert.equal(parsed.sourceFormat, 'dmapkg')
        assert.equal(parsed.messagesSidecarText, '{"schema":"duckmap.messages.v1","entries":[]}')
        assert.equal(parsed.packageMeta.messagesIncluded, true)
        assert.equal(parsed.layers.find((l) => l.meta.id === 'dbBig').geojson.features.length, 2001)
        assert.equal(parsed.layers.find((l) => l.meta.id === 'extBig').geojson.features.length, 2001)
        assert.equal(parsed.layers.find((l) => l.meta.id === 'memBig').geojson.features.length, 2001)
        const tileParsed = parsed.layers.find((l) => l.meta.id === 'tile1')
        assert.equal(tileParsed.dataset.kind, 'tile-archive')
        assert.equal(tileParsed.dataset.packaged, true)
        assert.ok(tileParsed.resolvedTilePath && existsSync(tileParsed.resolvedTilePath))
      } finally {
        if (parsed.extractedDir) await rm(parsed.extractedDir, { recursive: true, force: true })
      }

      // Explicit user selection: uncheck DB/external/tile, memory stays forced; unselected become external dependencies.
      const pkg2 = await serializeDmapProject(state, {
        projectName: '选择打包',
        mode: 'dmapkg',
        baseDir: dir,
        selectedPackLayers: [],
      })
      assert.deepEqual(pkg2.packagedLayerIds, ['memBig'])
      assert.equal(pkg2.externalDependencies.map((d) => d.layerId).sort().join(','), 'dbBig,extBig,tile1')
      const ds2 = pkg2.doc.metadata.duckmap.datasets
      assert.equal(ds2.dbbig.packaged, undefined)
      assert.equal(ds2.extbig.external, true)
      assert.equal(ds2.tile1.external, true)
      assert.equal(pkg2.doc.metadata.duckmap.package.messagesIncluded, false)
      const zipEntries2 = Object.keys(unzipSync(pkg2.pkgBytes))
      assert.equal(zipEntries2.some((k) => k.endsWith('.mbtiles')), false)
      assert.ok(zipEntries2.some((k) => k.startsWith('data/') && k.endsWith('.geojson')))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('deduplicates package candidates sharing one external file and packages the file once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-dmapkg-dedupe-'))
    try {
      const shared = join(dir, 'shared_2001.geojson')
      await writeFile(shared, JSON.stringify(makePointsFc(2001)), 'utf8')
      const state = emptyWebgisState()
      for (const id of ['layerA', 'layerB']) {
        const layer = makeLayer(id, `共享图层${id}`, makePointsFc(2001), { totalCount: 2001 })
        layer.sourcePath = shared
        state.layers.push(layer)
      }
      const plan = await analyzeDmapExportPlan(state, { baseDir: dir })
      const external = plan.items.filter((x) => x.category === 'external')
      assert.equal(external.length, 1, 'shared external file should be listed once')
      assert.deepEqual(external[0].layerIds, ['layerA', 'layerB'])
      assert.equal(external[0].sourcePath, shared)

      // Selecting the deduped candidate packages both layers with a single ZIP data entry.
      const pkg = await serializeDmapProject(state, {
        projectName: '共享文件',
        mode: 'dmapkg',
        baseDir: dir,
        selectedPackLayers: [external[0].id],
      })
      assert.deepEqual(pkg.packagedLayerIds.sort(), ['layerA', 'layerB'])
      const zipEntries = Object.keys(unzipSync(pkg.pkgBytes))
      assert.equal(zipEntries.filter((k) => k.startsWith('data/')).length, 1)

      // Selecting by any shared layer id also reflects the shared group selection.
      const pkg2 = await serializeDmapProject(state, {
        projectName: '共享文件2',
        mode: 'dmapkg',
        baseDir: dir,
        selectedPackLayers: ['layerB'],
      })
      assert.deepEqual(pkg2.packagedLayerIds.sort(), ['layerA', 'layerB'])
      const ds = pkg2.doc.metadata.duckmap.datasets
      assert.equal(ds.layera.path, pkg2.doc.metadata.duckmap.datasets.layerb.path)
      assert.equal(ds.layera.packaged, true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('leaves external files over 128 MiB unchecked by default and keeps them as external deps unless opted in', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-dmapkg-128-'))
    try {
      const huge = join(dir, 'huge.geojson')
      await writeFile(huge, '', 'utf8')
      await truncate(huge, 128 * 1024 * 1024 + 1)
      const state = emptyWebgisState()
      const layer = makeLayer('huge', '超大文件', makePointsFc(2001), { totalCount: 2001 })
      layer.sourcePath = huge
      state.layers.push(layer)

      const plan = await analyzeDmapExportPlan(state, { baseDir: dir })
      const item = plan.items.find((x) => x.layerId === 'huge')
      assert.ok(item)
      assert.equal(item.over128MB, true)
      assert.equal(item.defaultSelected, false)
      assert.equal(item.estimatedMB, 128)
      assert.match(item.reason, /128 MB/)

      const pkg = await serializeDmapProject(state, { projectName: '超大', mode: 'dmapkg', baseDir: dir })
      assert.equal(pkg.packagedLayerIds.length, 0)
      assert.equal(pkg.externalDependencies[0].layerId, 'huge')
      assert.equal(pkg.doc.metadata.duckmap.datasets.huge.external, true)
      assert.ok(pkg.notices.some((n) => n.includes('128 MB')))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('saving, binding and atomic overwrite habits', () => {
  it('saves recommended .dmap to workspace without creating data/, and rewrites in place', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'duckmap-ws-'))
    try {
      const state = emptyWebgisState()
      state.layers.push(makeLayer('l1', '测试图层', makePointsFc(10)))

      const saved1 = await saveDmapProjectToWorkspace(state, workDir, { projectName: '城市分析' })
      assert.equal(saved1.format, 'dmap')
      assert.equal(saved1.fileName, '城市分析.dmap')
      assert.equal(saved1.overwritten, false)
      assert.equal(existsSync(saved1.projectPath), true)
      assert.equal(saved1.projectPath, join(workDir, 'maps', '城市分析.dmap'))
      const entries = await readdir(workDir)
      assert.deepEqual(entries, ['maps'])
      assert.deepEqual(await readdir(join(workDir, 'maps')), ['城市分析.dmap'])
      assert.equal(existsSync(join(workDir, 'data')), false)

      const saved2 = await saveDmapProjectToWorkspace(state, workDir, {
        projectName: '城市分析',
        targetPath: saved1.projectPath,
      })
      assert.equal(saved2.overwritten, true)
      assert.equal(saved2.projectPath, saved1.projectPath)
      assert.equal(saved2.format, 'dmap')
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('auto-recommends .dmapkg for big memory layers and overwrites .dmapkg via streaming ZIP', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'duckmap-ws-pkg-'))
    try {
      const state = emptyWebgisState()
      state.layers.push(makeLayer('memBig', '内存大表', makePointsFc(2001), { totalCount: 2001 }))
      const saved = await saveDmapProjectToWorkspace(state, workDir, {
        projectName: '大表工程',
        messagesSidecarText: '{"schema":"duckmap.messages.v1","savedAt":"2026-01-01T00:00:00.000Z","entries":[]}',
      })
      assert.equal(saved.format, 'dmapkg')
      assert.equal(saved.fileName, '大表工程.dmapkg')
      assert.equal(existsSync(saved.projectPath), true)
      assert.equal(saved.messagesEmbedded, true)
      assert.equal(isDmapKgBuffer(await (await import('node:fs/promises')).readFile(saved.projectPath)), true)

      // Parse from local path (streaming central-directory read), not whole-file unzip
      const parsed = await parseDmapProjectFromPath(saved.projectPath)
      try {
        assert.equal(parsed.sourceFormat, 'dmapkg')
        assert.equal(parsed.layers.length, 1)
        assert.equal(parsed.layers[0].geojson.features.length, 2001)
        assert.ok(parsed.messagesSidecarText)
        assert.ok(parsed.extractedDir && existsSync(parsed.extractedDir))
      } finally {
        if (parsed.extractedDir) await rm(parsed.extractedDir, { recursive: true, force: true })
      }

      // Overwrite in place (repack) keeps path, marks overwritten
      const saved2 = await writeDmapProjectFile(state, saved.projectPath, { projectName: '大表工程' })
      assert.equal(saved2.format, 'dmapkg')
      assert.equal(saved2.overwritten, true)
      assert.equal(saved2.projectPath, saved.projectPath)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('rejects legacy targets, invalid extensions, legacy buffers and schema versions', async () => {
    const state = emptyWebgisState()
    state.layers.push(makeLayer('l1', '点', makePointsFc(2)))
    const dir = await mkdtemp(join(tmpdir(), 'duckmap-dmap-legacy-'))
    try {
      await assert.rejects(
        () => writeDmapProjectFile(state, join(dir, 'old.duckmap')),
        (err) => err instanceof DmapExportError && err.code === 'LEGACY_FORMAT_UNSUPPORTED',
      )
      await assert.rejects(
        () => writeDmapProjectFile(state, join(dir, 'old.duckmap.zip')),
        (err) => err instanceof DmapExportError && err.code === 'LEGACY_FORMAT_UNSUPPORTED',
      )
      await assert.rejects(
        () => writeDmapProjectFile(state, join(dir, 'bad.rgis')),
        (err) => err instanceof DmapExportError && err.code === 'INVALID_TARGET_EXT',
      )
      await assert.rejects(
        () => parseDmapProject(Buffer.from('{}'), { fileName: 'old.duckmap' }),
        (err) => err instanceof DmapExportError && err.code === 'LEGACY_FORMAT_UNSUPPORTED',
      )
      await assert.rejects(
        () => parseDmapProject(Buffer.from('{}'), { fileName: 'old.duckmap.zip' }),
        (err) => err instanceof DmapExportError && err.code === 'LEGACY_FORMAT_UNSUPPORTED',
      )
      const legacyZip = zipSync({ 'old.duckmap': strToU8(JSON.stringify({ version: 8, sources: {}, layers: [] })) })
      assert.equal(isLegacyDuckmapZipBytes(legacyZip), true)
      assert.equal(isDmapZipBytes(legacyZip), false)
      assert.equal(isLegacyDuckmapZipBuffer(legacyZip), true)
      await assert.rejects(
        () => parseDmapProject(legacyZip),
        (err) => err instanceof DmapExportError && err.code === 'LEGACY_FORMAT_UNSUPPORTED',
      )
      await assert.rejects(
        () => parseDmapProjectFromPath(join(dir, 'old.duckmap')),
        (err) => err instanceof DmapExportError && err.code === 'LEGACY_FORMAT_UNSUPPORTED',
      )

      const docWithSchema = (schemaVersion) => JSON.stringify({
        version: 8,
        sources: {},
        layers: [],
        metadata: { duckmap: { schemaVersion, projectName: 'x', savedAt: new Date().toISOString(), datasets: {}, layers: [] } },
      })
      await assert.rejects(
        () => parseDmapProject(Buffer.from(docWithSchema(1)), { fileName: 'old-schema.dmap' }),
        /旧版地图文件协议/,
      )
      await assert.rejects(
        () => parseDmapProject(Buffer.from(docWithSchema(3)), { fileName: 'future.dmap' }),
        /更新版本/,
      )
      const docWithoutSchema = JSON.stringify({
        version: 8,
        sources: {},
        layers: [],
        metadata: { duckmap: { projectName: 'x', savedAt: new Date().toISOString(), datasets: {}, layers: [] } },
      })
      await assert.rejects(
        () => parseDmapProject(Buffer.from(docWithoutSchema), { fileName: 'no-schema.dmap' }),
        /缺少 schemaVersion/,
      )

      // .dmap over 32 MiB must be rejected rather than parsed
      const big = Buffer.alloc(DMAP_FILE_MAX_BYTES + 1, 0x20)
      await assert.rejects(() => parseDmapProject(big), /32 MiB/)
      assert.equal(LEGACY_DMAP_UNSUPPORTED_MESSAGE.includes('.duckmap'), true)
      const oldNameJson = Buffer.from(JSON.stringify({ version: 8, sources: {}, layers: [] }))
      assert.equal(isDmapJsonBuffer(oldNameJson), true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('保存/另存为保真：图层样式与聚合开关持久化', () => {
  const coincidentFc = () => ({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', geometry: { type: 'Point', coordinates: [121.5, 31.2] }, properties: { id: 1, name: 'A' } },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [121.5, 31.2] }, properties: { id: 2, name: 'B' } },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [121.51, 31.21] }, properties: { id: 3, name: 'C' } },
    ],
  })

  function makeStyledLayers() {
    // 新建纯点图层时重合点会自动开启聚合；用户随后切到单一符号（cluster=false）并改配色
    const single = makeLayer('single_symbol', '单一符号点', coincidentFc(), { color: '#ea580c' })
    assert.equal(single.cluster, true)
    single.cluster = false
    single.clusterTolerance = 100
    single.visualStyle = {
      presetId: 'custom',
      showBorder: true,
      showLabels: false,
      labelSize: 'sm',
      fillOpacity: 0.9,
      strokeWidth: 2,
      strokeColor: '#ea580c',
      fillColor: '#f97316',
      labelColor: '#0f172a',
      labelHaloColor: '#ffffff',
    }
    const clustered = makeLayer('cluster_on', '聚合点', coincidentFc())
    clustered.cluster = true
    clustered.clusterTolerance = 250
    return { single, clustered }
  }

  it('.dmap / .dmapkg 保存 cluster 开关（含显式 false）与 visualStyle，重新打开不被自动聚合覆盖', async () => {
    const { single, clustered } = makeStyledLayers()
    const state = emptyWebgisState()
    state.layers.push(single, clustered)

    const out = await serializeDmapProject(state, { projectName: '样式聚合持久化', mode: 'dmap' })
    const metas = out.doc.metadata.duckmap.layers
    const metaSingle = metas.find((m) => m.name === '单一符号点')
    const metaCluster = metas.find((m) => m.name === '聚合点')
    assert.equal(metaSingle.cluster, false)
    assert.equal(metaSingle.clusterTolerance, 100)
    assert.equal(metaSingle.visualStyle.fillColor, '#f97316')
    assert.equal(metaSingle.visualStyle.strokeColor, '#ea580c')
    assert.equal(metaCluster.cluster, true)
    assert.equal(metaCluster.clusterTolerance, 250)

    const parsed = await parseDmapProject(Buffer.from(out.dmapJson, 'utf8'))
    const target = emptyWebgisState()
    await applyDmapProjectToState(parsed, target, 'sess-style', 'replace', applyDeps())
    const restoredSingle = target.layers.find((l) => l.name === '单一符号点')
    assert.ok(restoredSingle)
    assert.equal(restoredSingle.cluster, false)
    assert.equal(restoredSingle.clusterTolerance, 100)
    assert.equal(restoredSingle.visualStyle.fillColor, '#f97316')
    assert.equal(restoredSingle.visualStyle.strokeColor, '#ea580c')
    assert.equal(restoredSingle.clusterStats?.total, 3)
    assert.ok(restoredSingle.clusterStats?.coincident >= 2)

    const restoredCluster = target.layers.find((l) => l.name === '聚合点')
    assert.ok(restoredCluster)
    assert.equal(restoredCluster.cluster, true)
    assert.equal(restoredCluster.clusterTolerance, 250)
    assert.equal(restoredCluster.clusterStats?.total, 3)
    assert.ok(restoredCluster.clusterStats?.coincident >= 2)
  })

  it('旧 .dmap 未记录 cluster 字段时按单一符号还原，不再被创建期自动检测改回聚合', async () => {
    const { single } = makeStyledLayers()
    const state = emptyWebgisState()
    state.layers.push(single)
    const out = await serializeDmapProject(state, { projectName: '旧文件兼容', mode: 'dmap' })
    const legacyDoc = JSON.parse(out.dmapJson)
    for (const meta of legacyDoc.metadata.duckmap.layers) delete meta.cluster
    const parsed = await parseDmapProject(Buffer.from(JSON.stringify(legacyDoc), 'utf8'))
    const target = emptyWebgisState()
    await applyDmapProjectToState(parsed, target, 'sess-legacy', 'replace', applyDeps())
    const restored = target.layers[0]
    assert.equal(restored.cluster, false)
    assert.equal(restored.clusterTolerance, 100)
    assert.equal(restored.visualStyle.fillColor, '#f97316')
  })

  it('RustGIS .rgis 导出显式写入 dsh_cluster=false / true 并保真还原', async () => {
    const { single, clustered } = makeStyledLayers()
    const out = await serializeRgisProject({ layers: [single, clustered] }, { projectName: '样式聚合', format: 'rgis' })
    const doc = JSON.parse(out.rgisJson)
    const byName = new Map(doc.maps[0].layers.map((l) => [l.name, l]))
    assert.equal(byName.get('单一符号点').dsh_cluster, false)
    assert.equal(byName.get('单一符号点').dsh_cluster_tolerance, 100)
    assert.equal(byName.get('聚合点').dsh_cluster, true)
    assert.equal(byName.get('聚合点').dsh_cluster_tolerance, 250)

    const parsed = await parseRgisProject(out.rgisJson)
    const target = emptyWebgisState()
    await applyRgisProjectToState(parsed, target, undefined, 'replace', applyDeps())
    const restoredSingle = target.layers.find((l) => l.name === '单一符号点')
    const restoredCluster = target.layers.find((l) => l.name === '聚合点')
    assert.equal(restoredSingle.cluster, false)
    assert.equal(restoredSingle.clusterTolerance, 100)
    assert.equal(restoredCluster.cluster, true)
    assert.equal(restoredCluster.clusterTolerance, 250)
  })
})
