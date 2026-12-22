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
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const srcDir = resolve(__dirname, '../src')

function assertDualThemeCss(relPath, prefix) {
  const css = readFileSync(resolve(srcDir, relPath), 'utf8')
  const darkMarker = ':global(:root)'
  const lightMarker = ':global(:root[data-duckmap-theme="light"])'
  const darkIdx = css.indexOf(darkMarker)
  const lightIdx = css.indexOf(lightMarker)
  assert.ok(darkIdx >= 0, `${relPath} must define ${darkMarker} dark tokens`)
  assert.ok(lightIdx > darkIdx, `${relPath} must define ${lightMarker} light overrides after :root`)

  const lightEnd = css.indexOf('\n}\n', lightIdx)
  assert.ok(lightEnd > lightIdx, `${relPath} light block must close cleanly`)

  const darkBlock = css.slice(darkIdx, lightIdx)
  const lightBlock = css.slice(lightIdx, lightEnd + 3)
  const body = css.slice(lightEnd + 3)

  const tokenRe = new RegExp(`(${prefix}[a-z0-9-]+)\\s*:`, 'g')
  const darkVars = new Set([...darkBlock.matchAll(tokenRe)].map((m) => m[1]))
  const lightVars = new Set([...lightBlock.matchAll(tokenRe)].map((m) => m[1]))
  assert.ok(darkVars.size > 10, `${relPath} should define semantic ${prefix}* dark tokens`)
  assert.deepEqual([...darkVars].sort(), [...lightVars].sort(), `${relPath} dark and light token sets must match`)

  const useRe = new RegExp(`var\\((${prefix}[a-z0-9-]+)`, 'g')
  const usedVars = new Set([...body.matchAll(useRe)].map((m) => m[1]))
  for (const v of usedVars) {
    assert.ok(darkVars.has(v), `${relPath} uses undefined dark token ${v}`)
    assert.ok(lightVars.has(v), `${relPath} uses undefined light token ${v}`)
  }

  // Ensure no hardcoded light-only surface backgrounds leak into rules outside the token blocks
  const forbiddenLightBgs = [
    /background:\s*#ffffff\b/i,
    /background:\s*#f8fafc\b/i,
    /background:\s*#f1f5f9\b/i,
    /background:\s*#eff6ff\b/i,
    /background:\s*#fef2f2\b/i,
    /background:\s*#fffbeb\b/i,
  ]
  for (const re of forbiddenLightBgs) {
    assert.equal(re.test(body), false, `${relPath} rule body must not hardcode light background ${re}`)
  }
}

describe('SQL Console & Dashboard dual-theme CSS tokens', () => {
  it('defines matching dark/light token sets in sql-studio.module.css', () => {
    assertDualThemeCss('sql-studio/sql-studio.module.css', '--st-')
  })

  it('defines matching dark/light token sets in dash.module.css', () => {
    assertDualThemeCss('dash/dash.module.css', '--dm-dash-')
  })

  it('drives CodeMirror 6 syntax and editor chrome from --st-cm-* CSS variables', () => {
    const ts = readFileSync(resolve(srcDir, 'sql-studio/sql-language.ts'), 'utf8')
    assert.match(ts, /var\(--st-cm-keyword\b/)
    assert.match(ts, /var\(--st-cm-tooltip-bg\b/)
    assert.match(ts, /var\(--st-cm-active-line\b/)
    assert.match(ts, /var\(--st-cm-selection\b/)
  })
})
