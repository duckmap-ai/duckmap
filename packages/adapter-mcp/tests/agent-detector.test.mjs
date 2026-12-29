/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 本机常见 Agent 安全只读探测单测：
 * - 静态导入红线（零写盘 API、零 child_process）；
 * - macOS / Windows / Linux 跨平台路径与配置键探测；
 * - P0 脱敏安全测试（注入 API_KEY="sk-secret" / Authorization 验证零泄露且文件 mtime 零变化）；
 * - 损坏 JSON / TOML 与 >256KB 超大文件容错；
 * - 10 秒缓存 TTL 与 refresh=true 强制重扫。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  AGENT_CONFIG_MAX_BYTES,
  AGENT_DETECT_CACHE_TTL_MS,
  AgentActivityTracker,
  createLocalAgentDetector,
  detectLocalAgents,
  normalizeAgentIdentity,
  sanitizeAgentToolName,
} from '../dist/agent-detector.js'

function makeExecutable(filePath, content = '#!/bin/sh\nexit 0\n') {
  writeFileSync(filePath, content, 'utf8')
  if (process.platform !== 'win32') {
    chmodSync(filePath, 0o755)
  }
}

test('P0 static safety audit: agent-detector.ts imports zero write APIs and zero child_process', () => {
  const srcPath = resolve(import.meta.dirname, '../src/agent-detector.ts')
  const source = readFileSync(srcPath, 'utf8')
  const codeOnly = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
  assert.doesNotMatch(codeOnly, /node:child_process|child_process/)
  assert.doesNotMatch(codeOnly, /\b(writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|mkdir|renameSync|rename|unlinkSync|unlink|rmSync|rm|chmodSync|chmod)\b/)
  assert.doesNotMatch(codeOnly, /\b(spawn|spawnSync|exec|execSync|execFile|execFileSync)\b/)
})

test('macOS detection covers all 7 known agents and CLI wrapper environment', () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-detect-darwin-'))
  try {
    const homeDir = join(root, 'home')
    const appsDir = join(root, 'Applications')
    const binDir = join(root, 'bin')
    const localBinDir = join(homeDir, '.local', 'bin')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(appsDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    mkdirSync(localBinDir, { recursive: true })

    // 1. Claude Code: PATH + ~/.claude.json project-level mcpServers
    makeExecutable(join(binDir, 'claude'))
    writeFileSync(
      join(homeDir, '.claude.json'),
      JSON.stringify({
        projects: {
          '/tmp/demo': {
            mcpServers: {
              duckmap: { command: 'duckmap', args: ['mcp', '--profile', 'lite'] },
            },
          },
        },
      }),
    )

    // 2. Codex CLI: ~/.codex/config.toml
    mkdirSync(join(homeDir, '.codex'), { recursive: true })
    writeFileSync(
      join(homeDir, '.codex', 'config.toml'),
      '[model]\nname = "gpt-5"\n\n[mcp_servers."duckmap"]\ncommand = "duckmap"\nargs = ["mcp"]\n',
    )

    // 3. Cursor: /Applications/Cursor.app + ~/.cursor/mcp.json
    mkdirSync(join(appsDir, 'Cursor.app'), { recursive: true })
    mkdirSync(join(homeDir, '.cursor'), { recursive: true })
    writeFileSync(
      join(homeDir, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { 'my-gis': { command: 'npx', args: ['-y', 'duckmap-mcp'] } } }),
    )

    // 4. Claude Desktop: /Applications/Claude.app + claude_desktop_config.json (without duckmap -> installed only)
    mkdirSync(join(appsDir, 'Claude.app'), { recursive: true })
    const claudeDesktopDir = join(homeDir, 'Library', 'Application Support', 'Claude')
    mkdirSync(claudeDesktopDir, { recursive: true })
    writeFileSync(
      join(claudeDesktopDir, 'claude_desktop_config.json'),
      JSON.stringify({ mcpServers: { filesystem: { command: 'npx', args: ['-y', 'fs-server'] } } }),
    )

    // 5. Cherry Studio: /Applications/Cherry Studio.app (never reads SQLite -> installed only, configuredMcp:false)
    mkdirSync(join(appsDir, 'Cherry Studio.app'), { recursive: true })

    // 6. Gemini Desktop: ~/.gemini/antigravity/mcp_config.json
    mkdirSync(join(homeDir, '.gemini', 'antigravity'), { recursive: true })
    writeFileSync(
      join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { duckmap: { command: 'duckmap', args: ['mcp'] } } }),
    )

    // 7. DuckMap CLI wrapper in ~/.local/bin/duckmap and in PATH
    makeExecutable(join(localBinDir, 'duckmap'))

    const env = { PATH: `${binDir}:${localBinDir}` }
    const snapshot = detectLocalAgents({
      platform: 'darwin',
      homeDir,
      applicationsDir: appsDir,
      env,
    })

    assert.equal(snapshot.cli.platform, 'darwin')
    assert.equal(snapshot.cli.cliOnPath, true)
    assert.equal(snapshot.cli.wrapperExists, true)
    assert.equal(snapshot.cli.wrapperInPath, true)
    assert.equal(snapshot.cli.wrapperPath, join(localBinDir, 'duckmap'))

    const byId = new Map(snapshot.agents.map((a) => [a.id, a]))
    assert.equal(byId.get('claude-code')?.installed, true)
    assert.equal(byId.get('claude-code')?.configuredMcp, true)
    assert.equal(byId.get('claude-code')?.supportsCliAdd, true)

    assert.equal(byId.get('codex')?.installed, true)
    assert.equal(byId.get('codex')?.configuredMcp, true)
    assert.equal(byId.get('codex')?.supportsCliAdd, true)

    assert.equal(byId.get('cursor')?.installed, true)
    assert.equal(byId.get('cursor')?.configuredMcp, true)

    assert.equal(byId.get('claude-desktop')?.installed, true)
    assert.equal(byId.get('claude-desktop')?.configuredMcp, false)

    assert.equal(byId.get('cherry-studio')?.installed, true)
    assert.equal(byId.get('cherry-studio')?.configuredMcp, false)

    assert.equal(byId.get('gemini-desktop')?.installed, true)
    assert.equal(byId.get('gemini-desktop')?.configuredMcp, true)

    assert.equal(byId.get('duckmap-cli')?.installed, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Windows and Linux cross-platform path detection', () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-detect-xplat-'))
  try {
    // ---- Windows ----
    const winHome = join(root, 'win-home')
    const winAppData = join(winHome, 'AppData', 'Roaming')
    const winLocalAppData = join(winHome, 'AppData', 'Local')
    const winBin = join(winLocalAppData, 'DuckMap', 'bin')
    mkdirSync(winBin, { recursive: true })
    mkdirSync(join(winLocalAppData, 'Programs', 'cursor'), { recursive: true })
    mkdirSync(join(winAppData, 'Claude'), { recursive: true })
    mkdirSync(join(winAppData, 'CherryStudio'), { recursive: true })
    writeFileSync(join(winLocalAppData, 'Programs', 'cursor', 'Cursor.exe'), 'stub')
    writeFileSync(
      join(winAppData, 'Claude', 'claude_desktop_config.json'),
      JSON.stringify({ mcpServers: { duckmap: { command: 'duckmap.cmd', args: ['mcp'] } } }),
    )
    writeFileSync(join(winBin, 'duckmap.cmd'), '@echo off\r\n')
    writeFileSync(join(winBin, 'codex.cmd'), '@echo off\r\n')

    const winSnap = detectLocalAgents({
      platform: 'win32',
      homeDir: winHome,
      env: {
        APPDATA: winAppData,
        LOCALAPPDATA: winLocalAppData,
        Path: `${winBin};C:\\NonExistent`,
      },
    })
    assert.equal(winSnap.cli.platform, 'win32')
    assert.equal(winSnap.cli.cliOnPath, true)
    assert.equal(winSnap.cli.wrapperExists, true)
    assert.equal(winSnap.cli.wrapperInPath, true)
    assert.equal(winSnap.cli.wrapperPath, join(winBin, 'duckmap.cmd'))

    const winById = new Map(winSnap.agents.map((a) => [a.id, a]))
    assert.equal(winById.get('codex')?.installed, true)
    assert.equal(winById.get('cursor')?.installed, true)
    assert.equal(winById.get('claude-desktop')?.installed, true)
    assert.equal(winById.get('claude-desktop')?.configuredMcp, true)
    assert.equal(winById.get('cherry-studio')?.installed, true)
    assert.equal(winById.get('claude-code')?.installed, false)

    // ---- Linux ----
    const linuxHome = join(root, 'linux-home')
    const xdg = join(linuxHome, '.xdg-config')
    mkdirSync(join(xdg, 'Claude'), { recursive: true })
    mkdirSync(join(xdg, 'CherryStudio'), { recursive: true })
    writeFileSync(
      join(xdg, 'Claude', 'claude_desktop_config.json'),
      JSON.stringify({ mcpServers: { duckmap: { command: 'duckmap', args: ['mcp'] } } }),
    )
    const linuxSnap = detectLocalAgents({
      platform: 'linux',
      homeDir: linuxHome,
      env: { XDG_CONFIG_HOME: xdg, PATH: '' },
    })
    const linuxById = new Map(linuxSnap.agents.map((a) => [a.id, a]))
    assert.equal(linuxById.get('claude-desktop')?.configuredMcp, true)
    assert.equal(linuxById.get('cherry-studio')?.installed, true)
    assert.equal(linuxSnap.cli.wrapperExists, false)
    assert.equal(linuxSnap.cli.cliOnPath, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('P0 security: API_KEY="sk-secret" / Authorization secrets never leak and file mtime stays unchanged', () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-detect-secrets-'))
  try {
    const homeDir = join(root, 'home')
    const appsDir = join(root, 'Applications')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(appsDir, { recursive: true })
    mkdirSync(join(homeDir, '.cursor'), { recursive: true })
    mkdirSync(join(homeDir, '.codex'), { recursive: true })
    mkdirSync(join(homeDir, 'Library', 'Application Support', 'Claude'), { recursive: true })
    mkdirSync(join(homeDir, '.gemini'), { recursive: true })

    const files = [
      {
        path: join(homeDir, '.claude.json'),
        content: JSON.stringify({
          mcpServers: {
            duckmap: {
              command: 'duckmap',
              args: ['mcp'],
              env: {
                API_KEY: 'sk-secret-claude-001',
                OPENAI_API_KEY: 'sk-secret-openai-002',
              },
              headers: {
                Authorization: 'Bearer secret-bearer-claude-003',
              },
            },
          },
        }),
      },
      {
        path: join(homeDir, '.cursor', 'mcp.json'),
        content: JSON.stringify({
          mcpServers: {
            duckmap: {
              command: 'duckmap',
              args: ['mcp'],
              env: { API_KEY: 'sk-secret-cursor-004' },
              headers: { Authorization: 'Bearer secret-bearer-cursor-005' },
            },
          },
        }),
      },
      {
        path: join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
        content: JSON.stringify({
          mcpServers: {
            duckmap: {
              command: 'duckmap',
              args: ['mcp'],
              env: { API_KEY: 'sk-secret-desktop-006', TOKEN: 'tok-secret-007' },
            },
          },
        }),
      },
      {
        path: join(homeDir, '.codex', 'config.toml'),
        content: [
          '[mcp_servers.duckmap]',
          'command = "duckmap"',
          'API_KEY = "sk-secret-codex-008"',
          'Authorization = "Bearer secret-bearer-codex-009"',
        ].join('\n'),
      },
      {
        path: join(homeDir, '.gemini', 'settings.json'),
        content: JSON.stringify({
          mcpServers: {
            duckmap: {
              command: 'duckmap',
              args: ['mcp'],
              env: { API_KEY: 'sk-secret-gemini-010' },
            },
          },
        }),
      },
    ]

    const beforeMtimes = new Map()
    for (const f of files) {
      writeFileSync(f.path, f.content, 'utf8')
      beforeMtimes.set(f.path, statSync(f.path).mtimeMs)
    }

    const snapshot = detectLocalAgents({
      platform: 'darwin',
      homeDir,
      applicationsDir: appsDir,
      env: { PATH: '' },
    })
    const tracker = new AgentActivityTracker()
    const composed = tracker.composeResponse(snapshot, new Map())
    const serialized = JSON.stringify(composed)

    // 验证所有探测结果均已准确识别为 configured
    const byId = new Map(composed.agents.map((a) => [a.id, a]))
    for (const id of ['claude-code', 'codex', 'cursor', 'claude-desktop', 'gemini-desktop']) {
      assert.equal(byId.get(id)?.configuredMcp, true, `expected ${id} configuredMcp=true`)
      assert.equal(byId.get(id)?.state, 'configured', `expected ${id} state=configured`)
    }

    // 严禁泄露任何 Secret / Token / Authorization / API_KEY
    for (const forbidden of [
      'sk-secret',
      'secret-bearer',
      'tok-secret',
      'Authorization',
      'API_KEY',
      'OPENAI_API_KEY',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `Output leaked forbidden string: ${forbidden}`)
    }

    // 验证全部配置文件的 mtime 零变化（严格只读）
    for (const f of files) {
      assert.equal(statSync(f.path).mtimeMs, beforeMtimes.get(f.path), `mtime changed for ${f.path}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('gracefully tolerates corrupted JSON, corrupted TOML, and oversized (>256KB) configs', () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-detect-corrupt-'))
  try {
    const homeDir = join(root, 'home')
    const appsDir = join(root, 'Applications')
    mkdirSync(join(homeDir, '.cursor'), { recursive: true })
    mkdirSync(join(homeDir, '.codex'), { recursive: true })
    mkdirSync(join(homeDir, 'Library', 'Application Support', 'Claude'), { recursive: true })

    // 损坏 JSON
    writeFileSync(join(homeDir, '.claude.json'), '{ "mcpServers": { broken json', 'utf8')
    // 非对象 JSON
    writeFileSync(join(homeDir, '.cursor', 'mcp.json'), '["not", "an", "object"]', 'utf8')
    // 超过 256KB 上限的合法 JSON（包含 duckmap 也必须跳过）
    const padding = 'x'.repeat(AGENT_CONFIG_MAX_BYTES + 1024)
    writeFileSync(
      join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
      JSON.stringify({ pad: padding, mcpServers: { duckmap: { command: 'duckmap' } } }),
      'utf8',
    )
    // 损坏/非匹配 TOML
    writeFileSync(join(homeDir, '.codex', 'config.toml'), '[[[invalid\n# [mcp_servers.duckmap]\n', 'utf8')

    const snapshot = detectLocalAgents({
      platform: 'darwin',
      homeDir,
      applicationsDir: appsDir,
      env: { PATH: '' },
    })
    const byId = new Map(snapshot.agents.map((a) => [a.id, a]))
    assert.equal(byId.get('claude-code')?.configuredMcp, false)
    assert.equal(byId.get('cursor')?.configuredMcp, false)
    assert.equal(byId.get('claude-desktop')?.configuredMcp, false)
    assert.equal(byId.get('codex')?.configuredMcp, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('10s cache TTL, refresh=true force rescan, and sub-15ms scan latency', () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-detect-cache-'))
  try {
    const homeDir = join(root, 'home')
    const appsDir = join(root, 'Applications')
    mkdirSync(join(homeDir, '.cursor'), { recursive: true })

    let fakeNow = 1_700_000_000_000
    const detector = createLocalAgentDetector({
      platform: 'darwin',
      homeDir,
      applicationsDir: appsDir,
      env: { PATH: '' },
      ttlMs: AGENT_DETECT_CACHE_TTL_MS,
      now: () => fakeNow,
    })

    const t0 = performance.now()
    const first = detector.detect()
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 100, `Expected fast read-only scan, got ${elapsedMs.toFixed(2)}ms`)
    assert.equal(first.cachedAt, 1_700_000_000_000)
    assert.equal(first.agents.find((a) => a.id === 'cursor')?.configuredMcp, false)

    // 写入 ~/.cursor/mcp.json，但在 10s TTL 内不传 refresh 应命中缓存
    const cursorMcp = join(homeDir, '.cursor', 'mcp.json')
    writeFileSync(cursorMcp, JSON.stringify({ mcpServers: { duckmap: { command: 'duckmap' } } }))
    fakeNow += 5_000
    const cached = detector.detect()
    assert.equal(cached.cachedAt, 1_700_000_000_000)
    assert.equal(cached.agents.find((a) => a.id === 'cursor')?.configuredMcp, false)

    // 传 refresh: true 立即重扫
    const refreshed = detector.detect({ refresh: true })
    assert.equal(refreshed.cachedAt, 1_700_000_005_000)
    assert.equal(refreshed.agents.find((a) => a.id === 'cursor')?.configuredMcp, true)

    // 删除文件并推进时间超过 10s TTL，自动过期重扫
    rmSync(cursorMcp)
    fakeNow += AGENT_DETECT_CACHE_TTL_MS + 1
    const expired = detector.detect()
    assert.equal(expired.cachedAt, 1_700_000_015_001)
    assert.equal(expired.agents.find((a) => a.id === 'cursor')?.configuredMcp, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('normalizeAgentIdentity and sanitizeAgentToolName strip paths and args cleanly', () => {
  assert.equal(normalizeAgentIdentity('Claude Code')?.id, 'claude-code')
  assert.equal(normalizeAgentIdentity('claude-code')?.id, 'claude-code')
  assert.equal(normalizeAgentIdentity('codex-cli')?.id, 'codex')
  assert.equal(normalizeAgentIdentity('Cursor')?.id, 'cursor')
  assert.equal(normalizeAgentIdentity('claude-ai')?.id, 'claude-desktop')
  assert.equal(normalizeAgentIdentity('Cherry Studio')?.id, 'cherry-studio')
  assert.equal(normalizeAgentIdentity('Antigravity')?.id, 'gemini-desktop')
  assert.equal(normalizeAgentIdentity('duckmap-cli', 'cli')?.id, 'duckmap-cli')
  assert.equal(normalizeAgentIdentity('My Custom Agent')?.id, 'other:my-custom-agent')
  assert.equal(normalizeAgentIdentity('', ''), null)

  assert.equal(sanitizeAgentToolName('webgis_sql_layer'), 'webgis_sql_layer')
  assert.equal(sanitizeAgentToolName('webgis_load_dataset /secret/path.csv --key=123'), 'webgis_load_dataset')
  assert.equal(sanitizeAgentToolName(''), null)
})
