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
 * Build a standalone, source-free `duckmap-mcp` npm tarball (`.tgz`).
 *
 * What it packs:
 *   - `dist/cli.js`        — bundled MCP STDIO CLI (`@duckmap/core` + `@duckmap/shared` inlined)
 *   - `dist/index.js`      — bundled library entry
 *   - `dist/geo-worker.js` — isolated worker bundled beside `cli.js`
 *   - `spa/`               — built `@duckmap/web-ui/dist-spa` frontend assets
 *   - `assets/`            — runtime wasm / worker / css assets from `@duckmap/core/assets`
 *   - `icon.png`           — DuckMap brand icon from `packages/adapter-mcp/icon.png`
 *   - `package.json`       — clean manifest with ZERO `workspace:*` deps, synced `engines`, `mcpName` for the MCP Registry, strict `files`
 *   - `README.md`, `LICENSE`
 *
 * What it NEVER packs:
 *   - TypeScript `src/`, `tests/`, `.map` sourcemaps, docs, or internal scripts.
 *
 * Usage:
 *   node scripts/pack-mcp.mjs [options]
 *
 * Options:
 *   --out-dir <dir>    Output directory for the tarball (default: ./dist-release)
 *   --stage-only       Keep unpacked staging dir without running `npm pack`
 *   --keep-stage       Keep unpacked staging dir after packing
 *   --name <pkg>       Override package name (default: from adapter-mcp/package.json)
 *   --version <ver>    Override package version (default: from adapter-mcp/package.json)
 *   --license <spdx>   Override package license (default: from adapter-mcp/package.json)
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')

function parseArgs(argv) {
  const opts = {
    outDir: resolve(ROOT, 'dist-release'),
    stageOnly: false,
    keepStage: false,
    name: undefined,
    version: undefined,
    license: undefined,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out-dir' && argv[i + 1]) opts.outDir = resolve(argv[++i])
    else if (a === '--stage-only') opts.stageOnly = true
    else if (a === '--keep-stage') opts.keepStage = true
    else if (a === '--name' && argv[i + 1]) opts.name = argv[++i]
    else if (a === '--version' && argv[i + 1]) opts.version = argv[++i]
    else if (a === '--license' && argv[i + 1]) opts.license = argv[++i]
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node scripts/pack-mcp.mjs [--out-dir <dir>] [--stage-only] [--keep-stage] [--name <pkg>] [--version <ver>] [--license <spdx>]')
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${a}`)
    }
  }
  return opts
}

function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'))
}

function findEsbuild() {
  const candidates = [
    join(ROOT, 'node_modules/.bin/esbuild'),
    join(ROOT, 'node_modules/.pnpm/node_modules/.bin/esbuild'),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  throw new Error('Could not find esbuild binary. Run `pnpm install` first.')
}

function assertExists(p, label) {
  if (!existsSync(p)) {
    throw new Error(`Missing required build output (${label}): ${p}\nRun \`pnpm run build\` first.`)
  }
}

function collectRuntimeDeps(manifests) {
  const deps = {}
  for (const m of manifests) {
    for (const [k, v] of Object.entries(m.dependencies ?? {})) {
      if (k.startsWith('@duckmap/') || String(v).startsWith('workspace:')) continue
      if (deps[k] && deps[k] !== v) {
        console.warn(`[pack-mcp] warning: version mismatch for ${k}: ${deps[k]} vs ${v} (keeping ${deps[k]})`)
        continue
      }
      deps[k] = v
    }
  }
  return Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)))
}

function ensureSingleShebang(filePath) {
  let content = readFileSync(filePath, 'utf8')
  if (content.startsWith('#!/usr/bin/env node\n')) {
    const rest = content.slice('#!/usr/bin/env node\n'.length)
    content = '#!/usr/bin/env node\n' + rest.replace(/^#!\/usr\/bin\/env node\r?\n/, '')
  } else {
    content = '#!/usr/bin/env node\n' + content
  }
  writeFileSync(filePath, content, 'utf8')
  chmodSync(filePath, 0o755)
}

function runEsbuild(esbuildBin, { entry, outfile, externals, banner }) {
  const args = [
    entry,
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node24',
    '--legal-comments=inline',
    `--outfile=${outfile}`,
    ...externals.map((pkg) => `--external:${pkg}`),
  ]
  if (banner) args.push(`--banner:js=${banner}`)
  execFileSync(esbuildBin, args, { cwd: ROOT, stdio: 'inherit' })
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const esbuildBin = findEsbuild()

  const rootPkg = readJson(join(ROOT, 'package.json'))
  const mcpPkg = readJson(join(ROOT, 'packages/adapter-mcp/package.json'))
  const corePkg = readJson(join(ROOT, 'packages/core/package.json'))
  const sharedPkg = readJson(join(ROOT, 'packages/shared/package.json'))

  const cliEntry = join(ROOT, 'packages/adapter-mcp/dist/cli.js')
  const duckmapCliEntry = join(ROOT, 'packages/adapter-mcp/dist/duckmap-cli.js')
  const indexEntry = join(ROOT, 'packages/adapter-mcp/dist/index.js')
  const workerEntry = join(ROOT, 'packages/core/dist/geo-worker.js')
  const spaDir = join(ROOT, 'packages/web-ui/dist-spa')
  const coreAssetsDir = join(ROOT, 'packages/core/assets')
  const skillsDir = join(ROOT, 'packages/adapter-mcp/skills')
  const iconPath = join(ROOT, 'packages/adapter-mcp/icon.png')
  const readmePath = join(ROOT, 'packages/adapter-mcp/README.md')
  const licensePath = join(ROOT, 'LICENSE')

  assertExists(cliEntry, 'adapter-mcp cli')
  assertExists(duckmapCliEntry, 'adapter-mcp duckmap cli')
  assertExists(indexEntry, 'adapter-mcp index')
  assertExists(workerEntry, 'core geo-worker')
  assertExists(join(spaDir, 'index.html'), 'web-ui dist-spa')
  assertExists(coreAssetsDir, 'core assets')
  assertExists(join(skillsDir, 'duckmap/SKILL.md'), 'duckmap skill')
  assertExists(iconPath, 'adapter-mcp icon')
  assertExists(readmePath, 'adapter-mcp README')
  assertExists(licensePath, 'root LICENSE')

  const runtimeDeps = collectRuntimeDeps([sharedPkg, corePkg, mcpPkg])
  const externals = [
    'node:*',
    ...Object.keys(runtimeDeps),
    // Keep optional native/wildcard paths cleanly external
    '*.node',
  ]

  mkdirSync(opts.outDir, { recursive: true })
  const stageDir = join(opts.outDir, '.stage-duckmap-mcp')
  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(join(stageDir, 'dist'), { recursive: true })

  console.log('[pack-mcp] bundling dist/cli.js, dist/duckmap-cli.js, dist/index.js, dist/geo-worker.js ...')
  runEsbuild(esbuildBin, {
    entry: cliEntry,
    outfile: join(stageDir, 'dist/cli.js'),
    externals,
  })
  ensureSingleShebang(join(stageDir, 'dist/cli.js'))

  runEsbuild(esbuildBin, {
    entry: duckmapCliEntry,
    outfile: join(stageDir, 'dist/duckmap-cli.js'),
    externals,
  })
  ensureSingleShebang(join(stageDir, 'dist/duckmap-cli.js'))

  runEsbuild(esbuildBin, {
    entry: indexEntry,
    outfile: join(stageDir, 'dist/index.js'),
    externals,
  })

  runEsbuild(esbuildBin, {
    entry: workerEntry,
    outfile: join(stageDir, 'dist/geo-worker.js'),
    externals,
  })

  console.log('[pack-mcp] copying spa/, assets/, skills/, icon.png, README.md, LICENSE ...')
  cpSync(spaDir, join(stageDir, 'spa'), { recursive: true })
  cpSync(coreAssetsDir, join(stageDir, 'assets'), { recursive: true })
  cpSync(skillsDir, join(stageDir, 'skills'), { recursive: true })
  cpSync(iconPath, join(stageDir, 'icon.png'))
  cpSync(readmePath, join(stageDir, 'README.md'))
  cpSync(licensePath, join(stageDir, 'LICENSE'))

  const pkgName = opts.name ?? mcpPkg.name
  const pkgVersion = opts.version ?? mcpPkg.version
  const pkgLicense = opts.license ?? mcpPkg.license ?? 'MIT'

  const stagedPkg = {
    name: pkgName,
    version: pkgVersion,
    mcpName: mcpPkg.mcpName,
    description: mcpPkg.description,
    license: pkgLicense,
    type: 'module',
    main: './dist/index.js',
    bin: {
      'duckmap-mcp': './dist/cli.js',
      duckmap: './dist/duckmap-cli.js',
    },
    exports: {
      '.': './dist/index.js',
    },
    files: ['dist', 'spa', 'assets', 'skills', 'icon.png', 'README.md', 'LICENSE'],
    engines: rootPkg.engines,
    dependencies: runtimeDeps,
  }
  writeFileSync(join(stageDir, 'package.json'), JSON.stringify(stagedPkg, null, 2) + '\n', 'utf8')

  if (opts.stageOnly) {
    console.log(`[pack-mcp] staged at ${stageDir}`)
    return
  }

  console.log('[pack-mcp] creating npm tarball ...')
  const raw = execFileSync('npm', ['pack', '--pack-destination', opts.outDir, '--json'], {
    cwd: stageDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const parsed = JSON.parse(raw)
  const info = Array.isArray(parsed) ? parsed[0] : parsed
  const tgzPath = join(opts.outDir, info.filename)

  if (!opts.keepStage) {
    rmSync(stageDir, { recursive: true, force: true })
  }

  const sizeMb = (info.size / (1024 * 1024)).toFixed(2)
  const unpackedMb = (info.unpackedSize / (1024 * 1024)).toFixed(2)
  console.log(`[pack-mcp] done: ${tgzPath}`)
  console.log(`[pack-mcp] name=${pkgName} version=${pkgVersion} license=${pkgLicense}`)
  console.log(`[pack-mcp] files=${info.entryCount} packed=${sizeMb}MB unpacked=${unpackedMb}MB`)
  console.log(`[pack-mcp] deps=${Object.keys(runtimeDeps).length} (0 workspace:* deps, 0 src/, 0 .map)`)
  console.log(`[pack-mcp] base=${basename(tgzPath)}`)
}

main()
