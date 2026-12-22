/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * 回归：动态工作区模式下 SQL Console 文件读写通过 x-webgis-cwd 解析会话工作区。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createStandaloneRuntime, startStandaloneDuckMapServer } from '../dist/index.js'

test('SQL Console files/write uses x-webgis-cwd when runtime has no static/default workdir', async () => {
  const root = await mkdtemp(join(tmpdir(), 'duckmap-sqlstudio-cwd-'))
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const srv = await startStandaloneDuckMapServer({
    host: '127.0.0.1',
    port: 0,
    runtime: createStandaloneRuntime({ dataDir: join(root, '.data'), workdir: null }),
  })
  try {
    const res = await fetch(`${srv.url}/webgis/sql-studio/files/write?session=s-cwd`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webgis-cwd': workspace,
      },
      body: JSON.stringify({ path: 'queries/test.sql', content: 'SELECT 1;\n', kind: 'sql', createDirs: true }),
    })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    assert.equal(body.path, 'queries/test.sql')
    assert.equal(await readFile(join(workspace, 'queries', 'test.sql'), 'utf8'), 'SELECT 1;\n')

    // 没有请求 cwd 且运行时为动态工作区时，仍应返回结构化 WORKSPACE_NOT_FOUND
    const noCwd = await fetch(`${srv.url}/webgis/sql-studio/files/stat?session=s-no-cwd`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paths: ['queries/test.sql'] }),
    })
    const noCwdBody = await noCwd.json()
    assert.equal(noCwd.status, 400)
    assert.equal(noCwdBody.code, 'WORKSPACE_NOT_FOUND')
  } finally {
    await srv.close()
    await rm(root, { recursive: true, force: true })
  }
})
