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
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const PKG_ROOT = resolve(import.meta.dirname, '..')

test('Claude, Codex, and DSH skills exist with valid YAML frontmatter and real MCP tool references', () => {
  const skills = [
    join(PKG_ROOT, 'claude/duckmap-spatial-analyst/SKILL.md'),
    join(PKG_ROOT, 'codex/duckmap-spatial-analyst/SKILL.md'),
    join(PKG_ROOT, 'dsh/gis-assistant/SKILL.md'),
  ]
  for (const file of skills) {
    assert.ok(existsSync(file), `Missing skill file: ${file}`)
    const raw = readFileSync(file, 'utf8')
    assert.match(raw, /^---\r?\nname:\s+\S+/, `Invalid frontmatter name in ${file}`)
    assert.match(raw, /description:\s+"/, `Missing frontmatter description in ${file}`)
    assert.match(raw, /webgis_load_dataset/, `Expected webgis_load_dataset reference in ${file}`)
  }

  const claudeRaw = readFileSync(skills[0], 'utf8')
  const codexRaw = readFileSync(skills[1], 'utf8')
  assert.match(claudeRaw, /webgis_open_workbench/)
  assert.match(claudeRaw, /webgis_get_export_image/)
  assert.match(codexRaw, /webgis_open_workbench/)
  assert.match(codexRaw, /Nominatim/)
})

test('install-skills.mjs installs Claude and Codex skills into custom target directories', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'duckmap-skills-install-'))
  const claudeDir = join(tmp, 'claude-skills')
  const codexDir = join(tmp, 'codex-skills')
  try {
    execFileSync(
      process.execPath,
      [
        join(PKG_ROOT, 'scripts/install-skills.mjs'),
        '--target',
        'all',
        '--claude-dir',
        claudeDir,
        '--codex-dir',
        codexDir,
      ],
      { stdio: 'pipe' },
    )
    assert.ok(existsSync(join(claudeDir, 'duckmap-spatial-analyst/SKILL.md')))
    assert.ok(existsSync(join(codexDir, 'duckmap-spatial-analyst/SKILL.md')))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
