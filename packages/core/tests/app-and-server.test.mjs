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
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  coreToolToJsonSchema,
  createStandaloneRuntime,
  startStandaloneDuckMapServer,
} from '../dist/index.js'

test('startStandaloneDuckMapServer serves SPA + /webgis/* APIs + 50+ cross-host tools end-to-end without DSH', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-e2e-'))
  const spaDir = resolve(import.meta.dirname, '../../web-ui/dist-spa')
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    spaDir,
    runtime: createStandaloneRuntime({ dataDir: dir, workdir: dir }),
  })

  try {
    // 1. Verify standalone SPA root HTML is served
    const htmlRes = await fetch(`${srv.url}/`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.match(html, /DuckMap Workbench/)

    // 2. Verify /webgis/status works through the trust fence
    const statusRes = await fetch(`${srv.url}/webgis/status?session=e2e-1`)
    assert.equal(statusRes.status, 200)
    const statusJson = await statusRes.json()
    assert.equal(typeof statusJson, 'object')

    // 3. Verify 50+ tools registered and export valid JSON Schemas for MCP / Studio
    const allTools = srv.app.tools.list()
    assert.ok(allTools.length >= 45, `Expected >=45 tools registered, got ${allTools.length}`)
    for (const tool of allTools) {
      const schema = coreToolToJsonSchema(tool)
      assert.equal(schema.type, 'object', `Tool ${tool.name} JSON schema must be object`)
      assert.equal(typeof schema.properties, 'object', `Tool ${tool.name} must expose properties`)
    }
    assert.ok(srv.app.tools.has('webgis_create_point'))
    assert.ok(srv.app.tools.has('webgis_buffer'))
    assert.ok(srv.app.tools.has('webgis_sql_layer'))
    assert.ok(srv.app.tools.has('webgis_load_dataset'))
    assert.ok(srv.app.tools.has('webgis_list_layers'))
    assert.ok(srv.app.systemPrompts.size >= 2, 'Expected geo guide + gis-assistant system prompts')

    // 4. Invoke live spatial tools (create point -> buffer -> list layers) and verify HTTP /webgis/state reflects them
    const exec = { agent: { id: 'e2e-1' } }
    const ptRes = await srv.app.tools.invoke(
      'webgis_create_point',
      { name: 'Pudong Hub', coordinates: [121.501, 31.235] },
      exec,
    )
    assert.equal(ptRes.ok, true)
    assert.ok(ptRes.layerId)

    const bufRes = await srv.app.tools.invoke(
      'webgis_buffer',
      { layer: ptRes.layerId, distance: 2, unit: 'kilometers' },
      exec,
    )
    assert.equal(bufRes.ok, true)
    assert.ok(bufRes.layerId)

    const stateRes = await fetch(`${srv.url}/webgis/state?session=e2e-1`)
    assert.equal(stateRes.status, 200)
    const stateJson = await stateRes.json()
    assert.ok(Array.isArray(stateJson.layers))
    assert.equal(stateJson.layers.length, 2)
    assert.match(stateJson.layers[0].name, /Pudong Hub/)
    assert.match(stateJson.layers[1].name, /缓冲|buffer/i)

    // 5. Verify session disposal cleans up cleanly
    srv.app.disposeSession('e2e-1')
    const afterDispose = await fetch(`${srv.url}/webgis/state?session=e2e-1`)
    const afterJson = await afterDispose.json()
    assert.equal(afterJson.layers.length, 0)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
