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
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const readSrc = (rel) => readFileSync(join(HERE, '..', 'src', rel), 'utf8')

test('AttachDatabaseDialog, CatalogPanel, SqlStudio, and dictionary wire remote HTTPS attach UI cleanly', () => {
  const dialog = readSrc('sql-studio/AttachDatabaseDialog.tsx')
  assert.match(dialog, /data-attach-db-mode="local"/)
  assert.match(dialog, /data-attach-db-mode="remote"/)
  assert.match(dialog, /data-attach-database-url=""/)
  assert.match(dialog, /data-attach-database-alias=""/)
  assert.match(dialog, /onAttached\(res\.database,\s*res\.warnings\)/)

  const catalog = readSrc('sql-studio/CatalogPanel.tsx')
  assert.match(catalog, /db\.sourceType === 'remote'/)
  assert.match(catalog, /studio\.remoteHttps/)
  assert.match(catalog, /db\.remoteUrl/)

  const studio = readSrc('sql-studio/SqlStudio.tsx')
  assert.match(studio, /onAttached=\{\(db,\s*warnings\)/)

  const api = readSrc('sql-studio/api.ts')
  assert.match(api, /databasesAttach:[\s\S]*url\?: string[\s\S]*alias\?: string/)

  const dict = readSrc('i18n/dictionary.ts')
  for (const key of [
    'studio.attachDbModeLocal',
    'studio.attachDbModeRemote',
    'studio.attachDatabaseRemoteDesc',
    'studio.attachDatabaseUrlPh',
    'studio.attachDatabaseAliasPh',
    'studio.attachDatabaseRemoteHint',
    'studio.remoteHttps',
  ]) {
    const matches = dict.match(new RegExp(`'${key.replace('.', '\\.')}':`, 'g')) ?? []
    assert.equal(matches.length, 2, `Expected zh+en entries for ${key}, got ${matches.length}`)
  }
})
