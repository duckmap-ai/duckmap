#!/usr/bin/env node
/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * Stage a self-contained, zero-workspace:* Electron desktop package ready for electron-builder.
 *
 * Layout inside `<stageDir>` (default `packages/adapter-desktop/dist-stage/`):
 *   - `dist/main.js`         — bundled Electron main process (ESM, electron external)
 *   - `dist/daemon-entry.js` — bundled utilityProcess daemon host (inlines core/shared/mcp)
 *   - `dist/preload.cjs`     — sandbox-safe CommonJS preload script compiled from dist/preload.js
 *   - `dist/cli.js`          — bundled MCP STDIO & daemon CLI entry (unpacked for ELECTRON_RUN_AS_NODE=1)
 *   - `dist/duckmap-cli.js`  — bundled zero-Node CLI entry (invoked via ELECTRON_RUN_AS_NODE=1)
 *   - `dist/geo-worker.js`   — isolated worker beside daemon-entry.js
 *   - `spa/`                 — built @duckmap/adapter-desktop/dist-renderer
 *   - `assets/`              — runtime wasm / worker / css assets from @duckmap/core/assets
 *   - `skills/`              — bundled SKILL.md assets
 *   - `icon.png`             — DuckMap app icon
 *   - `package.json`         — clean manifest (zero workspace:* deps)
 *   - `electron-builder.yml` — packaging config matching staged layout
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const ELECTRON_VERSION = '45.8.2'
const ELECTRON_BUILDER_VERSION = '26.0.12'
const CJS_REQUIRE_BANNER = "import { createRequire as __dmCreateRequire } from 'node:module'; const require = __dmCreateRequire(import.meta.url);"

function parseArgs(argv) {
  let stageDir = join(ROOT, 'packages/adapter-desktop/dist-stage')
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--stage-dir' && argv[i + 1]) {
      stageDir = resolve(argv[++i])
    } else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node scripts/pack-desktop.mjs [--stage-dir <dir>]')
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return { stageDir }
}

function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'))
}

function loadEsbuild() {
  const candidates = [
    import.meta.url,
    join(ROOT, 'node_modules/.pnpm/node_modules/package.json'),
    join(ROOT, 'packages/adapter-desktop/package.json'),
  ]
  for (const base of candidates) {
    try {
      const req = createRequire(base)
      return req('esbuild')
    } catch {
      // try next resolution base
    }
  }
  throw new Error('Could not resolve esbuild module. Run `pnpm install` first.')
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
        console.warn(`[pack-desktop] warning: version mismatch for ${k}: ${deps[k]} vs ${v} (keeping ${deps[k]})`)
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

async function runEsbuild(esbuild, { entry, outfile, format = 'esm', externals = [], banner }) {
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format,
    target: 'node24',
    legalComments: 'inline',
    outfile,
    external: externals,
    ...(banner ? { banner: { js: banner } } : {}),
  })
}

async function main() {
  const { stageDir } = parseArgs(process.argv.slice(2))
  const esbuild = loadEsbuild()
  const rootPkg = readJson(join(ROOT, 'package.json'))
  const desktopPkg = readJson(join(ROOT, 'packages/adapter-desktop/package.json'))
  const mcpPkg = readJson(join(ROOT, 'packages/adapter-mcp/package.json'))
  const corePkg = readJson(join(ROOT, 'packages/core/package.json'))
  const sharedPkg = readJson(join(ROOT, 'packages/shared/package.json'))

  const mainEntry = join(ROOT, 'packages/adapter-desktop/dist/main.js')
  const daemonEntry = join(ROOT, 'packages/adapter-desktop/dist/daemon-entry.js')
  const preloadEntry = join(ROOT, 'packages/adapter-desktop/dist/preload.js')
  const mcpCliEntry = join(ROOT, 'packages/adapter-mcp/dist/cli.js')
  const cliEntry = join(ROOT, 'packages/adapter-mcp/dist/duckmap-cli.js')
  const workerEntry = join(ROOT, 'packages/core/dist/geo-worker.js')
  const spaDir = join(ROOT, 'packages/adapter-desktop/dist-renderer')
  const coreAssetsDir = join(ROOT, 'packages/core/assets')
  const skillsDir = join(ROOT, 'packages/adapter-mcp/skills')
  const iconPath = join(ROOT, 'packages/adapter-mcp/icon.png')

  assertExists(mainEntry, 'adapter-desktop main.js')
  assertExists(daemonEntry, 'adapter-desktop daemon-entry.js')
  assertExists(preloadEntry, 'adapter-desktop preload.js')
  assertExists(mcpCliEntry, 'adapter-mcp cli.js')
  assertExists(cliEntry, 'adapter-mcp duckmap-cli.js')
  assertExists(workerEntry, 'core geo-worker.js')
  assertExists(spaDir, 'adapter-desktop dist-renderer')
  assertExists(iconPath, 'duckmap icon.png')

  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(join(stageDir, 'dist'), { recursive: true })

  const runtimeDeps = collectRuntimeDeps([mcpPkg, corePkg, sharedPkg])
  const externals = Object.keys(runtimeDeps)
  // Unpacked scripts launched under ELECTRON_RUN_AS_NODE=1 cannot read inside app.asar;
  // inline pure-JS deps and keep only unpacked native addons external.
  const unpackedExternals = ['@duckdb/*', 'duckdb', '*.node', 'pg-native', 'hyparquet']

  console.log('[pack-desktop] bundling main.js, daemon-entry.js, preload.cjs, cli.js, duckmap-cli.js, geo-worker.js ...')
  await runEsbuild(esbuild, {
    entry: mainEntry,
    outfile: join(stageDir, 'dist/main.js'),
    format: 'esm',
    externals: ['electron', ...externals],
  })
  await runEsbuild(esbuild, {
    entry: daemonEntry,
    outfile: join(stageDir, 'dist/daemon-entry.js'),
    format: 'esm',
    externals: ['electron', ...externals],
  })
  await runEsbuild(esbuild, {
    entry: preloadEntry,
    outfile: join(stageDir, 'dist/preload.cjs'),
    format: 'cjs',
    externals: ['electron'],
  })
  await runEsbuild(esbuild, {
    entry: mcpCliEntry,
    outfile: join(stageDir, 'dist/cli.js'),
    format: 'esm',
    externals: unpackedExternals,
    banner: CJS_REQUIRE_BANNER,
  })
  ensureSingleShebang(join(stageDir, 'dist/cli.js'))
  await runEsbuild(esbuild, {
    entry: cliEntry,
    outfile: join(stageDir, 'dist/duckmap-cli.js'),
    format: 'esm',
    externals: unpackedExternals,
    banner: CJS_REQUIRE_BANNER,
  })
  ensureSingleShebang(join(stageDir, 'dist/duckmap-cli.js'))
  await runEsbuild(esbuild, {
    entry: workerEntry,
    outfile: join(stageDir, 'dist/geo-worker.js'),
    format: 'esm',
    externals: unpackedExternals,
    banner: CJS_REQUIRE_BANNER,
  })

  console.log('[pack-desktop] copying spa/, assets/, skills/, icon.png ...')
  cpSync(spaDir, join(stageDir, 'spa'), { recursive: true })
  if (existsSync(coreAssetsDir)) cpSync(coreAssetsDir, join(stageDir, 'assets'), { recursive: true })
  if (existsSync(skillsDir)) cpSync(skillsDir, join(stageDir, 'skills'), { recursive: true })
  cpSync(iconPath, join(stageDir, 'icon.png'))

  const stagedPkg = {
    name: 'duckmap-desktop',
    version: desktopPkg.version || rootPkg.version,
    description: desktopPkg.description,
    license: 'MIT',
    author: 'DuckMap Contributors <support@duckmap.app>',
    homepage: 'https://www.duckmap.app',
    private: true,
    type: 'module',
    main: './dist/main.js',
    engines: rootPkg.engines,
    dependencies: runtimeDeps,
    devDependencies: {
      electron: ELECTRON_VERSION,
      'electron-builder': ELECTRON_BUILDER_VERSION,
    },
  }
  writeFileSync(join(stageDir, 'package.json'), JSON.stringify(stagedPkg, null, 2) + '\n', 'utf8')

  const builderConfig = `appId: app.duckmap.desktop
productName: DuckMap
copyright: Copyright © 2026 DuckMap Contributors
npmRebuild: false
directories:
  output: ../dist-desktop

files:
  - dist/**/*
  - spa/**/*
  - assets/**/*
  - skills/**/*
  - icon.png
  - package.json
  - node_modules/**/*

asar: true
asarUnpack:
  - "**/node_modules/@duckdb/**/*"
  - "**/node_modules/duckdb/**/*"
  - "**/*.node"
  - "dist/cli.js"
  - "dist/duckmap-cli.js"
  - "dist/geo-worker.js"
  - "spa/**/*"
  - "assets/**/*"
  - "skills/**/*"
  - "icon.png"

fileAssociations:
  - ext: dmap
    name: DuckMap Project
    description: DuckMap Map Project File
    role: Editor
  - ext: dmapkg
    name: DuckMap Package
    description: DuckMap Portable Map Package
    role: Editor
  - ext: rgispkg
    name: RGIS Package
    description: Portable Map Package (Read-only)
    role: Viewer

mac:
  icon: icon.png
  category: public.app-category.productivity
  target:
    - dmg
    - zip
  hardenedRuntime: true
  gatekeeperAssess: false

win:
  icon: icon.png
  target:
    - nsis

nsis:
  oneClick: false
  allowToChangeInstallationDirectory: true
  perMachine: false

linux:
  icon: icon.png
  target:
    - AppImage
    - deb
  category: Science
  maintainer: DuckMap Contributors <support@duckmap.app>
`
  writeFileSync(join(stageDir, 'electron-builder.yml'), builderConfig, 'utf8')

  const wsDeps = Object.entries(runtimeDeps).filter(([, v]) => String(v).startsWith('workspace:'))
  if (wsDeps.length > 0) {
    throw new Error(`Unexpected workspace:* deps in staged package.json: ${wsDeps.map(([k]) => k).join(', ')}`)
  }
  console.log(`[pack-desktop] staged OK: ${stageDir} (version=${stagedPkg.version}, deps=${externals.length}, 0 workspace:* deps)`)
}

main().catch((err) => {
  console.error('[pack-desktop] FAILED:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
