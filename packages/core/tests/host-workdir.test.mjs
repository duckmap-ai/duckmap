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
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStandaloneRuntime, isUnsafeDefaultWorkdir } from '../dist/index.js'

test('isUnsafeDefaultWorkdir rejects roots, home, ~/.duckmap, DSH internals, empty and relative paths', () => {
  const home = homedir()
  const unsafeCandidates = [
    '',
    '   ',
    'relative/project',
    '/',
    'C:\\',
    'C:/',
    home,
    join(home, '.duckmap'),
    join(home, '.duckmap', 'sub'),
    '~/.duckmap',
    '~/.duckmap/sub',
    join(home, '.dsh', 'sessions', 'abc'),
    '~/.dsh/sessions/abc',
  ]
  for (const candidate of unsafeCandidates) {
    assert.equal(isUnsafeDefaultWorkdir(candidate), true, `Expected unsafe default workdir: ${JSON.stringify(candidate)}`)
  }

  const safeDir = mkdtempSync(join(tmpdir(), 'duckmap-safe-workdir-'))
  try {
    assert.equal(isUnsafeDefaultWorkdir(safeDir), false, `Expected safe workdir: ${safeDir}`)
    assert.equal(isUnsafeDefaultWorkdir(join(safeDir, 'my-project')), false)
  } finally {
    rmSync(safeDir, { recursive: true, force: true })
  }
})

test('isUnsafeDefaultWorkdir rejects OS temp roots but allows temp subdirectories', () => {
  const unsafeTempRoots = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', tmpdir(), '/tmp/', '/private/tmp/']
  for (const candidate of unsafeTempRoots) {
    assert.equal(isUnsafeDefaultWorkdir(candidate), true, `Expected unsafe temp root: ${JSON.stringify(candidate)}`)
  }

  assert.equal(isUnsafeDefaultWorkdir('/tmp/some-project'), false)
  const safeDir = mkdtempSync(join(tmpdir(), 'duckmap-safe-temp-subdir-'))
  try {
    assert.equal(isUnsafeDefaultWorkdir(safeDir), false, `Expected safe temp subdir: ${safeDir}`)
    assert.equal(isUnsafeDefaultWorkdir(join(safeDir, 'my-project')), false)
  } finally {
    rmSync(safeDir, { recursive: true, force: true })
  }
})

test('createStandaloneRuntime setSessionWorkdirWithSource reports accurate per-session source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-workdir-source-'))
  try {
    const rt = createStandaloneRuntime({ dataDir: dir, workdir: dir })
    rt.workspace.setSessionWorkdirWithSource?.('s1', dir, 'session-explicit')
    assert.deepEqual(await rt.workspace.resolveWorkdirDetailed('s1'), {
      dir,
      source: 'session-explicit',
    })
    // Other sessions keep the static fallback (no cross-session leakage).
    assert.deepEqual(await rt.workspace.resolveWorkdirDetailed('s2'), {
      dir,
      source: 'default-directory',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
