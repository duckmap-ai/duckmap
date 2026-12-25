import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  buildCliQuickCommand,
  DUCKMAP_CLI_INSTALL_CMD,
  DUCKMAP_CLI_SKILL_SNIPPET,
  DUCKMAP_MCP_LITE_CMD,
} from '../dist/cli-ai-content.js'

test('CLI & AI dialog snippet matches SKILL.md boundaries and stays P0-1 clean', () => {
  assert.match(DUCKMAP_CLI_INSTALL_CMD, /^npm install -g duckmap-mcp@next$/)
  assert.equal(DUCKMAP_MCP_LITE_CMD, 'duckmap mcp --profile lite')

  const skillFile = readFileSync(
    new URL('../../adapter-mcp/skills/duckmap/SKILL.md', import.meta.url),
    'utf8',
  )
  const bodyOnly = skillFile.replace(/^---[\s\S]*?---\s*/, '').trim()
  assert.equal(DUCKMAP_CLI_SKILL_SNIPPET.trim(), bodyOnly)

  assert.doesNotMatch(DUCKMAP_CLI_SKILL_SNIPPET, /parquet/i)
  assert.match(DUCKMAP_CLI_SKILL_SNIPPET, /PNG export requires a connected browser workbench/)
})

test('buildCliQuickCommand safely includes valid session ids and drops unsafe tokens', () => {
  assert.equal(buildCliQuickCommand(), 'duckmap open --state')
  assert.equal(buildCliQuickCommand(''), 'duckmap open --state')
  assert.equal(
    buildCliQuickCommand('mcp-abc123def456'),
    'duckmap open --state --session mcp-abc123def456',
  )
  assert.equal(
    buildCliQuickCommand('bad; rm -rf /'),
    'duckmap open --state',
  )
})
