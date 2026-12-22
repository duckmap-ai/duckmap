#!/usr/bin/env node
/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DuckMap 跨平台 Skill 一键安装器（支持 Claude Code / Claude Desktop / Codex CLI）。
 *
 * 用法：
 *   node scripts/install-skills.mjs --target claude   # 安装至 ~/.claude/skills/duckmap-spatial-analyst
 *   node scripts/install-skills.mjs --target codex    # 安装至 ~/.codex/skills/duckmap-spatial-analyst
 *   node scripts/install-skills.mjs --target all      # 同时安装 Claude 与 Codex Skill
 *   node scripts/install-skills.mjs --target all --dry-run
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

function parseArgs(argv) {
  let target = 'all'
  let dryRun = false
  let claudeDir = join(homedir(), '.claude', 'skills')
  let codexDir = join(homedir(), '.codex', 'skills')

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') continue
    if (a === '--dry-run') dryRun = true
    else if (a === '--target' && argv[i + 1]) target = argv[++i]
    else if (a === '--claude-dir' && argv[i + 1]) claudeDir = resolve(argv[++i])
    else if (a === '--codex-dir' && argv[i + 1]) codexDir = resolve(argv[++i])
  }
  return { target, dryRun, claudeDir, codexDir }
}

const { target, dryRun, claudeDir, codexDir } = parseArgs(process.argv.slice(2))

const plans = []
if (target === 'claude' || target === 'all') {
  plans.push({
    name: 'Claude (duckmap-spatial-analyst)',
    src: join(PKG_ROOT, 'claude', 'duckmap-spatial-analyst'),
    dst: join(claudeDir, 'duckmap-spatial-analyst'),
  })
}
if (target === 'codex' || target === 'all') {
  plans.push({
    name: 'Codex (duckmap-spatial-analyst)',
    src: join(PKG_ROOT, 'codex', 'duckmap-spatial-analyst'),
    dst: join(codexDir, 'duckmap-spatial-analyst'),
  })
}

if (plans.length === 0) {
  console.error(`Unknown --target "${target}". Use claude | codex | all.`)
  process.exit(1)
}

for (const plan of plans) {
  if (!existsSync(join(plan.src, 'SKILL.md'))) {
    console.error(`Missing source skill: ${plan.src}/SKILL.md`)
    process.exit(1)
  }
  if (dryRun) {
    console.log(`[dry-run] ${plan.name}: ${plan.src} -> ${plan.dst}`)
    continue
  }
  mkdirSync(plan.dst, { recursive: true })
  cpSync(plan.src, plan.dst, { recursive: true, force: true })
  console.log(`✅ Installed ${plan.name} -> ${plan.dst}`)
}
