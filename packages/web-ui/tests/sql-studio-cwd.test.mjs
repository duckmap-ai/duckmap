/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * 回归：工作台把 URL 会话 cwd 同步到 api-client，所有 /webgis/*（含 SQL Console）请求自动携带 x-webgis-cwd。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const SRC = resolve(import.meta.dirname, '../src')
const read = (rel) => readFileSync(resolve(SRC, rel), 'utf8')

test('api-client injects x-webgis-cwd from sessionCwd; workbench syncs URL cwd', () => {
  const apiClient = read('api-client.ts')
  const workbench = read('workbench/DuckMapWorkbench.tsx')
  assert.match(apiClient, /export function setApiSessionCwd\(cwd\?: string \| null\): void/)
  assert.match(apiClient, /const CWD_HEADER = 'x-webgis-cwd'/)
  assert.match(apiClient, /headers\.set\(CWD_HEADER, activeSessionCwd\)/)
  assert.match(workbench, /import \{ apiFetch, setApiSessionCwd \} from '\.\.\/api-client\.js'/)
  assert.match(workbench, /setApiSessionCwd\(sessionCwd\)/)
})
