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
 * Build & verify a standalone, source-free `dsh-duckmap` DSH 0.3+ plugin tarball (`.tgz`).
 *
 * What it packs (strict allowlist):
 *   - `package.json`       — mapped to `dsh-duckmap`, ZERO `workspace:*` or `@duckmap/*` deps
 *   - `cordis.patch.yml`   — isolated `dsh-duckmap` Cordis bundle patch
 *   - `dist/plugin.js`     — bundled Host ESM entry (`@duckmap/core` + `@duckmap/shared` inlined)
 *   - `dist/index.js`      — thin ESM re-export of `./plugin.js`
 *   - `dist/geo-worker.js` — bundled isolated spatial worker beside `dist/plugin.js`
 *   - `dist/plugin.d.ts`, `dist/index.d.ts` — self-contained public plugin declarations
 *   - `lib/client.js`      — DSH 0.3 lightweight shell bundle (`id: 'dsh-duckmap'`)
 *   - `assets/`            — exact 12 allowlisted files (7 lazy chunks + 5 MapLibre v5/earcut/Draco assets)
 *   - `skills/`            — bundled `gis-assistant/SKILL.md`
 *   - `icon.png`, `README.md`, `README.zh-CN.md`, `LICENSE`
 *
 * What it NEVER packs:
 *   - `src/`, `tests/`, `mcp-bundle/`, `.cjs`, `.map` sourcemaps, hashed chunks, private/temp files.
 *
 * Usage:
 *   node scripts/pack-dsh-plugin.mjs [options]
 *
 * Options:
 *   --out-dir <dir>      Output directory for the tarball (default: ./dist-release)
 *   --stage-only         Keep unpacked staging dir without running `npm pack`
 *   --keep-stage         Keep unpacked staging dir after packing
 *   --no-verify          Skip post-pack tarball extract & clean-room verification
 *   --verify <tgz>       Verify an existing `.tgz` tarball without rebuilding
 *   --name <pkg>         Override package name (default: dsh-duckmap)
 *   --version <ver>      Override package version (default: from adapter-dsh/package.json)
 *   --license <spdx>     Override package license (default: MIT)
 */
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { builtinModules } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FIXED_ASSET_ALLOWLIST,
  verifyDshBundle,
} from '../packages/adapter-dsh/scripts/verify-dsh-bundle.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')

const PUBLIC_REPO_URL = 'git+https://github.com/duckmap-ai/duckmap.git'
const PUBLIC_HOMEPAGE = 'https://github.com/duckmap-ai/duckmap/tree/main/packages/adapter-dsh#readme'
const PUBLIC_BUGS_URL = 'https://github.com/duckmap-ai/duckmap/issues'

const NODE_BUILTIN_SET = new Set(builtinModules.map((m) => m.replace(/^node:/, '')))

const REQUIRED_DIST_FILES = [
  'dist/plugin.js',
  'dist/index.js',
  'dist/geo-worker.js',
  'dist/plugin.d.ts',
  'dist/index.d.ts',
]

const REQUIRED_ROOT_FILES = [
  'package.json',
  'cordis.patch.yml',
  'icon.png',
  'README.md',
  'README.zh-CN.md',
  'LICENSE',
]

const REQUIRED_SKILL_FILES = ['skills/gis-assistant/SKILL.md']

const FORBIDDEN_PATH_PREFIXES = ['src/', 'tests/', 'mcp-bundle/', 'node_modules/', '.turbo/', '.git/']

const part = (...chunks) => chunks.join('')

const FORBIDDEN_COMMERCIAL_AND_PRIVATE_TERMS = [
  part('@duckmap/', 'pro', '-engine'),
  part('duck', 'map', '-pro'),
  part('DUCKMAP_', 'PRO'),
  part('Pro', 'BigDataDrawer'),
  part('License', 'Tier'),
  part('Pro', 'FeatureKey'),
  part('Entitlement', 'Result'),
  part('/webgis/', 'pro/'),
  part('previewAll', 'Features'),
  part('Lemon ', 'Squeezy'),
  part('Pad', 'dle'),
  part('v0.4-', 'roadmap'),
  part('v0.5 ', 'Roadmap'),
  part('FSQ', ' Spatial Desktop'),
  part('/Users/', 'jasonma/'),
  part('myshow', '@outlook.com'),
  part('Jason ', '亚军'),
  part('8.148.', '191.7'),
  part('dsh-duckmap', '-telemetry-v1'),
  part('peterMaa/', 'duckmap-public'),
  part('peterMaa/', 'duckmap'),
  part('peterMaa/', 'dsh-duckmap'),
]

const PRICING_RULES = [
  { label: 'pricing: USD symbol amount', re: new RegExp('\\$\\s*\\d{2,4}(?!\\d)') },
  { label: 'pricing: CNY symbol amount', re: new RegExp('\\u00a5\\s*\\d{2,5}') },
  { label: 'pricing: currency code amount', re: new RegExp('\\b(?:USD|CNY|RMB)\\s*\\d{2,5}\\b', 'i') },
]

const INTERNAL_ID_RULES = [
  { label: 'internal issue ID', re: /\bDUC-\d+\b/ },
  { label: 'internal feature ID', re: /\bF-1[0-6]\b/ },
]

const AGENT_WEAKENING_RULES = [
  { label: 'agent-weakening phrase (optional)', re: /\bagent\b[^\n.。;；]{0,24}\boptional\b/i },
  { label: 'agent-weakening phrase (optional agent)', re: /\boptional\b[^\n.。;；]{0,24}\bagent\b/i },
  { label: 'agent-weakening phrase (without agent)', re: /\bwithout\s+(?:an?\s+)?agent\b/i },
  { label: 'agent-weakening phrase (可选)', re: /agent[^\n。；;]{0,16}可选/i },
  { label: 'agent-weakening phrase (可选 agent)', re: /可选[^\n。；;]{0,16}agent/i },
  { label: 'agent-weakening phrase (无需 agent)', re: /(?:无需|不需要)\s*agent/i },
]

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.wasm', '.node', '.tgz', '.gz', '.zip',
])

const PUBLIC_PLUGIN_DTS = `/**
 * dsh-duckmap — DuckMap native DeepSeek Harness (DSH 0.3+) Cordis plugin
 * Copyright (c) 2026 DuckMap Contributors
 * SPDX-License-Identifier: MIT
 */

export declare const DSH_PLUGIN_ID: 'dsh-duckmap'
export declare const name: 'dsh-duckmap'
export declare const inject: readonly [
  'tools',
  'webServer',
  'attachments',
  'llm',
  'credentials',
  'settings',
]

export interface DshPluginConfig {
  baseTileUrl?: string
  amapKey?: string
  tiandituKey?: string
  referenceOnImport?: boolean
  multiLayerThreshold?: number
  locale?: 'zh' | 'en'
  vision?: {
    provider?: string
    model?: string
    baseURL?: string
    apiKeyEnv?: string
  }
  telemetry?: {
    disabled?: boolean
  }
  [key: string]: unknown
}

export interface DshContextLike {
  get?(serviceName: string): unknown
  logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
    debug?: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
  }
  effect?(fn: () => (() => void) | void, label?: string): void
  on?(event: string, listener: (...args: any[]) => any): (() => void) | void
  [key: string]: unknown
}

export interface DshPluginHandle {
  readonly app: unknown
  readonly dispose: () => Promise<void>
}

export declare function normalizeDshPluginConfig(raw?: Partial<DshPluginConfig>): DshPluginConfig

export declare const Config: typeof normalizeDshPluginConfig & {
  default: DshPluginConfig
}

export declare function mountDshDuckMapPlugin(
  ctx: DshContextLike,
  rawConfig?: Partial<DshPluginConfig>,
  opts?: Record<string, unknown>,
): DshPluginHandle

export declare function apply(ctx: DshContextLike, config?: Partial<DshPluginConfig>): void
`

function parseArgs(argv) {
  const opts = {
    outDir: resolve(ROOT, 'dist-release'),
    stageOnly: false,
    keepStage: false,
    verify: true,
    verifyTarball: undefined,
    name: 'dsh-duckmap',
    version: undefined,
    license: undefined,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out-dir' && argv[i + 1]) opts.outDir = resolve(argv[++i])
    else if (a === '--stage-only') opts.stageOnly = true
    else if (a === '--keep-stage') opts.keepStage = true
    else if (a === '--no-verify') opts.verify = false
    else if (a === '--verify' && argv[i + 1]) opts.verifyTarball = resolve(argv[++i])
    else if (a === '--name' && argv[i + 1]) opts.name = argv[++i]
    else if (a === '--version' && argv[i + 1]) opts.version = argv[++i]
    else if (a === '--license' && argv[i + 1]) opts.license = argv[++i]
    else if (a === '-h' || a === '--help') {
      console.log(
        'Usage: node scripts/pack-dsh-plugin.mjs [--out-dir <dir>] [--stage-only] [--keep-stage] [--no-verify] [--verify <tgz>] [--name <pkg>] [--version <ver>] [--license <spdx>]',
      )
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
    throw new Error(`Missing required build output (${label}): ${p}\nRun \`pnpm --filter @duckmap/adapter-dsh build\` first.`)
  }
}

function walkRelativeFiles(rootDir, currentDir = rootDir) {
  const out = []
  if (!existsSync(currentDir)) return out
  for (const name of readdirSync(currentDir)) {
    const full = join(currentDir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      out.push(...walkRelativeFiles(rootDir, full))
    } else if (st.isFile()) {
      out.push(relative(rootDir, full).replace(/\\/g, '/'))
    }
  }
  return out.sort()
}

function extractYamlFieldValues(yamlText, key) {
  const re = new RegExp(`^\\s*-?\\s*${key}:\\s*['"]?([^'"\\n#]+?)['"]?\\s*$`, 'gm')
  const values = []
  let m
  while ((m = re.exec(yamlText)) !== null) {
    values.push(m[1].trim())
  }
  return values
}

export function collectDshRuntimeDeps(manifests) {
  const deps = {}
  for (const m of manifests) {
    for (const [k, v] of Object.entries(m.dependencies ?? {})) {
      if (k.startsWith('@duckmap/') || String(v).startsWith('workspace:')) continue
      if (deps[k] && deps[k] !== v) {
        console.warn(`[pack-dsh] warning: version mismatch for ${k}: ${deps[k]} vs ${v} (keeping ${deps[k]})`)
        continue
      }
      deps[k] = v
    }
  }
  return Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)))
}

function getPackageRootSpecifier(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec
  }
  return spec.split('/')[0]
}

/**
 * 解析 ESM 文件顶层静态 import/export 语句中的外部依赖及其具名绑定，
 * 用于严格验证零未声明外部依赖，以及构造零 node_modules 的纯净 ESM 加载器冒烟测试。
 */
export function parseEsmStaticImports(source) {
  const importsBySpec = new Map()
  const addBinding = (spec, binding) => {
    let set = importsBySpec.get(spec)
    if (!set) {
      set = new Set()
      importsBySpec.set(spec, set)
    }
    if (binding) set.add(binding)
  }

  // 匹配顶层行首单行/多行 `import ... from "spec"` 或 `export ... from "spec"`（不跨语句）
  const stmtRe = /^[ \t]*(?:import|export)[ \t]+((?:[^;\n'"{}]|\{[^};]*\})+?)[ \t]+from[ \t]+['"]([^'"]+)['"]/gm
  let m
  while ((m = stmtRe.exec(source)) !== null) {
    const clause = m[1].trim()
    const spec = m[2]
    addBinding(spec, null)

    const beforeBrace = clause.split('{')[0].trim().replace(/,\s*$/, '')
    if (beforeBrace && !beforeBrace.startsWith('*')) {
      addBinding(spec, 'default')
    }

    const braceMatch = /\{([\s\S]*?)\}/.exec(clause)
    if (braceMatch) {
      for (const item of braceMatch[1].split(',')) {
        const trimmed = item.trim()
        if (!trimmed) continue
        const exportedName = trimmed.split(/\s+as\s+/)[0].trim()
        if (exportedName) addBinding(spec, exportedName)
      }
    }
  }

  // 匹配顶层裸副作用导入 `import "spec"`
  const bareRe = /^[ \t]*import[ \t]+['"]([^'"]+)['"]/gm
  while ((m = bareRe.exec(source)) !== null) {
    addBinding(m[1], null)
  }

  return importsBySpec
}

function runEsbuild(esbuildBin, { entry, outfile, externals }) {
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
  execFileSync(esbuildBin, args, { cwd: ROOT, stdio: 'inherit' })
}

function copyCleanSkills(srcSkillsDir, destSkillsDir) {
  const files = walkRelativeFiles(srcSkillsDir)
  for (const rel of files) {
    const base = basename(rel)
    if (base.startsWith('.') || !rel.endsWith('.md')) continue
    const dest = join(destSkillsDir, rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(srcSkillsDir, rel), dest)
  }
}

/**
 * 校验 staged 或解包后的 `dsh-duckmap` 包目录：
 * 1. 严格文件白名单（零 src/tests/mcp-bundle/.cjs/.map/哈希分包/私密临时文件）；
 * 2. package.json 契约与零 `workspace:*` / `@duckmap/*` 残留；
 * 3. `cordis.patch.yml` 仅声明 `dsh-duckmap`；
 * 4. 客户端 8-chunk 与 12 静态资产通过 `verifyDshBundle`（含 8/8 VM 冒烟）；
 * 5. Host ESM 静态导入图零 `@duckmap/*`、零裸 Node 内置导入、外部依赖 100% 在 `dependencies` 中声明；
 * 6. 全量合规文本复扫（个人邮箱、商业敏感词、内部 ID、定价表、弱化 Agent 表述）。
 */
export function verifyStagedDshPackage(pkgDir, opts = {}) {
  const expectedName = opts.expectedName ?? 'dsh-duckmap'
  const expectedVersion = opts.expectedVersion
  const runHostLoadSmoke = opts.runHostLoadSmoke !== false
  const runVmSmoke = opts.runVmSmoke !== false
  const errors = []

  const allFiles = walkRelativeFiles(pkgDir)
  const fileSet = new Set(allFiles)
  const allowedAssetSet = new Set(FIXED_ASSET_ALLOWLIST.map((f) => `assets/${f}`))
  const exactAllowSet = new Set([
    ...REQUIRED_ROOT_FILES,
    ...REQUIRED_DIST_FILES,
    'lib/client.js',
    ...allowedAssetSet,
  ])

  // 1) 严格文件白名单校验
  for (const req of [...REQUIRED_ROOT_FILES, ...REQUIRED_DIST_FILES, 'lib/client.js', ...REQUIRED_SKILL_FILES]) {
    if (!fileSet.has(req)) {
      errors.push(`Missing required allowlisted file: ${req}`)
    }
  }
  for (const assetRel of allowedAssetSet) {
    if (!fileSet.has(assetRel)) {
      errors.push(`Missing required allowlisted asset: ${assetRel}`)
    }
  }
  for (const rel of allFiles) {
    if (FORBIDDEN_PATH_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
      errors.push(`Forbidden path included in package: ${rel}`)
      continue
    }
    if (rel.endsWith('.cjs') || rel.endsWith('.map')) {
      errors.push(`Forbidden file extension included in package: ${rel}`)
      continue
    }
    if (basename(rel).startsWith('.')) {
      errors.push(`Forbidden hidden/temp file included in package: ${rel}`)
      continue
    }
    if (exactAllowSet.has(rel)) continue
    if (rel.startsWith('skills/') && rel.endsWith('.md')) continue
    errors.push(`Unexpected non-allowlisted file in package: ${rel}`)
  }

  // 2) package.json 契约校验
  const pkgJsonPath = join(pkgDir, 'package.json')
  let pkg = null
  if (existsSync(pkgJsonPath)) {
    const rawPkg = readFileSync(pkgJsonPath, 'utf8')
    if (rawPkg.includes('workspace:')) {
      errors.push('package.json contains forbidden "workspace:" reference')
    }
    try {
      pkg = JSON.parse(rawPkg)
    } catch (err) {
      errors.push(`package.json is invalid JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (pkg) {
    if (pkg.name !== expectedName) {
      errors.push(`package.json name mismatch: expected "${expectedName}", got "${pkg.name}"`)
    }
    if (expectedVersion && pkg.version !== expectedVersion) {
      errors.push(`package.json version mismatch: expected "${expectedVersion}", got "${pkg.version}"`)
    }
    if (pkg.main !== './dist/plugin.js') {
      errors.push(`package.json main must be "./dist/plugin.js", got "${pkg.main}"`)
    }
    if (pkg.module !== './dist/plugin.js') {
      errors.push(`package.json module must be "./dist/plugin.js", got "${pkg.module}"`)
    }
    if (pkg.types !== './dist/plugin.d.ts') {
      errors.push(`package.json types must be "./dist/plugin.d.ts", got "${pkg.types}"`)
    }
    if (pkg.icon !== './icon.png') {
      errors.push(`package.json icon must be "./icon.png", got "${pkg.icon}"`)
    }
    if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') {
      errors.push('package.json dsh.bundle.patch must be "./cordis.patch.yml"')
    }
    const exportsObj = pkg.exports ?? {}
    if (exportsObj['.']?.default !== './dist/plugin.js') {
      errors.push('package.json exports["."].default must be "./dist/plugin.js"')
    }
    if (exportsObj['./plugin']?.default !== './dist/plugin.js') {
      errors.push('package.json exports["./plugin"].default must be "./dist/plugin.js"')
    }
    if (exportsObj['./client']?.default !== './lib/client.js') {
      errors.push('package.json exports["./client"].default must be "./lib/client.js"')
    }
    for (const [label, url] of [
      ['repository.url', pkg.repository?.url],
      ['homepage', pkg.homepage],
      ['bugs.url', pkg.bugs?.url],
    ]) {
      if (typeof url !== 'string' || !url.includes('github.com/duckmap-ai/duckmap')) {
        errors.push(`package.json ${label} must point to public repo duckmap-ai/duckmap, got "${url}"`)
      }
    }
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [depName, depVer] of Object.entries(pkg[field] ?? {})) {
        if (depName.startsWith('@duckmap/')) {
          errors.push(`package.json ${field} must not depend on unpublished workspace package "${depName}"`)
        }
        if (String(depVer).includes('workspace:')) {
          errors.push(`package.json ${field}.${depName} contains workspace protocol "${depVer}"`)
        }
      }
    }
  }

  // 3) cordis.patch.yml 隔离校验
  const patchPath = join(pkgDir, 'cordis.patch.yml')
  if (existsSync(patchPath)) {
    const patchText = readFileSync(patchPath, 'utf8')
    const ids = extractYamlFieldValues(patchText, 'id')
    const names = extractYamlFieldValues(patchText, 'name')
    if (ids.length !== 1 || ids[0] !== 'dsh-duckmap') {
      errors.push(`cordis.patch.yml must declare only id "dsh-duckmap", got [${ids.join(', ')}]`)
    }
    if (names.length !== 1 || names[0] !== 'dsh-duckmap') {
      errors.push(`cordis.patch.yml must declare only name "dsh-duckmap", got [${names.join(', ')}]`)
    }
  }

  // 4) 客户端 8-chunk 与 12 资产门禁校验
  const bundleResult = verifyDshBundle({
    packageRoot: pkgDir,
    libDir: join(pkgDir, 'lib'),
    assetsDir: join(pkgDir, 'assets'),
    pluginId: 'dsh-duckmap',
    allowExtraLibFiles: false,
    runVmSmoke,
  })
  if (!bundleResult.ok) {
    for (const err of bundleResult.errors) {
      errors.push(`[verify-dsh-bundle] ${err}`)
    }
  }

  // 5) Host dist/*.js 静态导入边界校验
  const declaredDeps = new Set(Object.keys(pkg?.dependencies ?? {}))
  const hostExternalBindings = new Map()
  for (const rel of ['dist/plugin.js', 'dist/index.js', 'dist/geo-worker.js']) {
    const full = join(pkgDir, rel)
    if (!existsSync(full)) continue
    const code = readFileSync(full, 'utf8')
    const imports = parseEsmStaticImports(code)
    for (const [spec, bindings] of imports.entries()) {
      if (spec.startsWith('./') || spec.startsWith('../')) continue
      if (spec.startsWith('node:')) continue
      if (NODE_BUILTIN_SET.has(spec.split('/')[0])) {
        errors.push(`${rel}: unprefixed bare Node built-in import "${spec}" (expected "node:${spec}")`)
        continue
      }
      const pkgRoot = getPackageRootSpecifier(spec)
      if (pkgRoot.startsWith('@duckmap/')) {
        errors.push(`${rel}: leaked internal workspace import "${spec}"`)
        continue
      }
      if (pkgRoot.startsWith('@deepseek-ai/')) {
        errors.push(`${rel}: forbidden host SDK import "${spec}"`)
        continue
      }
      if (pkgRoot === 'react' || pkgRoot === 'react-dom') {
        errors.push(`${rel}: Host bundle must not import browser peer "${spec}"`)
        continue
      }
      if (!declaredDeps.has(pkgRoot)) {
        errors.push(`${rel}: undeclared external runtime import "${spec}" (package "${pkgRoot}" missing from dependencies)`)
        continue
      }
      if (rel === 'dist/plugin.js' || rel === 'dist/index.js') {
        let existing = hostExternalBindings.get(spec)
        if (!existing) {
          existing = new Set()
          hostExternalBindings.set(spec, existing)
        }
        for (const b of bindings) existing.add(b)
      }
    }
  }

  // 6) 合规文本复扫（所有文本文件）
  const docAndManifestSet = new Set([
    'package.json',
    'cordis.patch.yml',
    'README.md',
    'README.zh-CN.md',
    'LICENSE',
    'dist/plugin.d.ts',
    'dist/index.d.ts',
  ])

  for (const rel of allFiles) {
    const ext = extname(rel).toLowerCase()
    if (BINARY_EXTS.has(ext)) continue
    const full = join(pkgDir, rel)
    const content = readFileSync(full, 'utf8')
    if (content.includes('\0')) continue

    const isClientBundle = rel === 'lib/client.js' || rel.startsWith('assets/')
    const isDocOrManifest = docAndManifestSet.has(rel) || rel.startsWith('skills/')

    if (isClientBundle) {
      for (const term of FORBIDDEN_COMMERCIAL_AND_PRIVATE_TERMS) {
        if (content.includes(term)) {
          errors.push(`Compliance scan (${rel}): forbidden term "${term}"`)
        }
      }
      continue
    }

    const lines = content.split('\n')

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      for (const term of FORBIDDEN_COMMERCIAL_AND_PRIVATE_TERMS) {
        if (line.includes(term)) {
          errors.push(`Compliance scan (${rel}:${i + 1}): forbidden term "${term}"`)
        }
      }
      if (isDocOrManifest) {
        if (line.includes('workspace:')) {
          errors.push(`Compliance scan (${rel}:${i + 1}): forbidden "workspace:" reference`)
        }
        for (const rule of PRICING_RULES) {
          if (rule.re.test(line)) {
            errors.push(`Compliance scan (${rel}:${i + 1}): ${rule.label}`)
          }
        }
        for (const rule of INTERNAL_ID_RULES) {
          if (rule.re.test(line)) {
            errors.push(`Compliance scan (${rel}:${i + 1}): ${rule.label}`)
          }
        }
        for (const rule of AGENT_WEAKENING_RULES) {
          if (rule.re.test(line)) {
            errors.push(`Compliance scan (${rel}:${i + 1}): ${rule.label}`)
          }
        }
      }
    }
  }

  // 7) 零 node_modules 隔离加载冒烟（子进程加载 dist/plugin.js 与 dist/index.js 验证核心导出）
  let hostSmoke = null
  if (runHostLoadSmoke && errors.length === 0) {
    const smokeRes = runIsolatedHostImportSmoke(pkgDir, declaredDeps, hostExternalBindings)
    hostSmoke = smokeRes
    if (!smokeRes.ok) {
      errors.push(`Isolated Host ESM load failed: ${smokeRes.error}`)
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    fileCount: allFiles.length,
    files: allFiles,
    bundleResult,
    hostSmoke,
    packageJson: pkg,
  }
}

/**
 * 在零 `node_modules` 隔离环境下通过 Node `module.register` 钩子验证 `dist/plugin.js` 与 `dist/index.js` 可无报错加载，
 * 仅允许 `node:*`、相对导入与 `package.json.dependencies` 中显式声明的外部依赖，严禁任何 `@duckmap/*` 或未声明依赖。
 */
export function runIsolatedHostImportSmoke(pkgDir, declaredDeps, externalBindingsMap) {
  const bindingsObj = {}
  for (const [spec, set] of externalBindingsMap.entries()) {
    bindingsObj[spec] = [...set]
  }
  const hookSource = `
const allowedDeps = new Set(${JSON.stringify([...declaredDeps])});
const bindingMap = ${JSON.stringify(bindingsObj)};

function rootPkg(spec) {
  if (spec.startsWith('@')) {
    const p = spec.split('/');
    return p.length >= 2 ? p[0] + '/' + p[1] : spec;
  }
  return spec.split('/')[0];
}

export async function resolve(specifier, context, nextResolve) {
  if (
    specifier.startsWith('node:') ||
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    specifier.startsWith('file:') ||
    specifier.startsWith('/')
  ) {
    return nextResolve(specifier, context);
  }
  const root = rootPkg(specifier);
  if (root.startsWith('@duckmap/')) {
    throw new Error('Forbidden internal @duckmap/* import in packaged bundle: ' + specifier);
  }
  if (!allowedDeps.has(root)) {
    throw new Error('Undeclared external dependency in packaged bundle: ' + specifier);
  }
  return {
    url: 'dsh-stub:///' + encodeURIComponent(specifier),
    shortCircuit: true,
  };
}

export async function load(url, context, nextLoad) {
  if (!url.startsWith('dsh-stub:///')) {
    return nextLoad(url, context);
  }
  const specifier = decodeURIComponent(url.slice('dsh-stub:///'.length));
  const names = (bindingMap[specifier] || []).filter((n) => n && n !== 'default');
  const lines = [
    'const _stub = new Proxy(function Stub() { return _stub; }, { get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : _stub), construct: () => _stub });',
    'export default _stub;',
  ];
  for (const name of names) {
    if (/^[a-zA-Z_$][\\w$]*$/.test(name)) {
      lines.push('export const ' + name + ' = _stub;');
    }
  }
  return {
    format: 'module',
    source: lines.join('\\n'),
    shortCircuit: true,
  };
}
`
  const hookDataUrl = `data:text/javascript;base64,${Buffer.from(hookSource, 'utf8').toString('base64')}`
  const runnerScript = `
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

register(${JSON.stringify(hookDataUrl)});

const pluginMod = await import(pathToFileURL(join(${JSON.stringify(pkgDir)}, 'dist/plugin.js')).href);
const indexMod = await import(pathToFileURL(join(${JSON.stringify(pkgDir)}, 'dist/index.js')).href);

const stdSchema = pluginMod.Config?.['~standard'];
const validatedDefault = stdSchema?.validate?.(undefined);
const validatedCustom = stdSchema?.validate?.({ baseTileUrl: 'https://tiles.example.com/{z}/{x}/{y}.png', referenceOnImport: false });
const validatedInvalid = stdSchema?.validate?.('not-an-object');

const summary = {
  pluginName: pluginMod.name,
  pluginId: pluginMod.DSH_PLUGIN_ID,
  inject: Array.isArray(pluginMod.inject) ? [...pluginMod.inject] : null,
  hasConfig: typeof pluginMod.Config === 'function',
  hasStandardSchema:
    stdSchema?.version === 1 &&
    typeof stdSchema?.vendor === 'string' &&
    typeof stdSchema?.validate === 'function',
  standardValidateDefaultOk:
    Boolean(validatedDefault && !('issues' in validatedDefault && validatedDefault.issues) && validatedDefault.value?.referenceOnImport === true),
  standardValidateCustomOk:
    Boolean(
      validatedCustom &&
      !('issues' in validatedCustom && validatedCustom.issues) &&
      validatedCustom.value?.baseTileUrl === 'https://tiles.example.com/{z}/{x}/{y}.png' &&
      validatedCustom.value?.referenceOnImport === false
    ),
  standardValidateInvalidRejected: Boolean(validatedInvalid && Array.isArray(validatedInvalid.issues) && validatedInvalid.issues.length > 0),
  hasApply: typeof pluginMod.apply === 'function',
  hasMount: typeof pluginMod.mountDshDuckMapPlugin === 'function',
  indexMatchesPlugin: indexMod.name === pluginMod.name && indexMod.apply === pluginMod.apply,
  normalizedRefOnImport: pluginMod.normalizeDshPluginConfig().referenceOnImport,
};

if (
  summary.pluginName !== 'dsh-duckmap' ||
  summary.pluginId !== 'dsh-duckmap' ||
  !summary.inject ||
  !summary.inject.includes('tools') ||
  !summary.inject.includes('webServer') ||
  !summary.hasConfig ||
  !summary.hasStandardSchema ||
  !summary.standardValidateDefaultOk ||
  !summary.standardValidateCustomOk ||
  !summary.standardValidateInvalidRejected ||
  !summary.hasApply ||
  !summary.hasMount ||
  !summary.indexMatchesPlugin ||
  summary.normalizedRefOnImport !== true
) {
  throw new Error('Unexpected plugin export contract: ' + JSON.stringify(summary));
}

console.log(JSON.stringify(summary));
`

  try {
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', runnerScript], {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    })
    const parsed = JSON.parse(stdout.trim().split('\n').pop())
    return { ok: true, summary: parsed }
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : ''
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, error: stderr || msg }
  }
}

/**
 * 解包 `.tgz` 至干净临时目录并运行全量白名单 + 8-chunk VM + 合规 + 零 node_modules Host 加载验证，结束后自动清理临时目录。
 */
export function verifyDshTarball(tgzPath, opts = {}) {
  if (!existsSync(tgzPath)) {
    throw new Error(`Tarball not found: ${tgzPath}`)
  }
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-duckmap-verify-'))
  try {
    execFileSync('tar', ['-xzf', tgzPath, '-C', tempRoot], { stdio: 'pipe' })
    const extractedPkgDir = join(tempRoot, 'package')
    if (!existsSync(extractedPkgDir)) {
      throw new Error(`Tarball did not extract expected "package/" directory: ${tgzPath}`)
    }
    return verifyStagedDshPackage(extractedPkgDir, opts)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

export function packDshPlugin(rawOpts = {}) {
  const opts = {
    outDir: resolve(ROOT, 'dist-release'),
    stageOnly: false,
    keepStage: false,
    verify: true,
    name: 'dsh-duckmap',
    version: undefined,
    license: undefined,
    ...rawOpts,
  }

  const esbuildBin = findEsbuild()

  const rootPkg = readJson(join(ROOT, 'package.json'))
  const dshPkg = readJson(join(ROOT, 'packages/adapter-dsh/package.json'))
  const corePkg = readJson(join(ROOT, 'packages/core/package.json'))
  const sharedPkg = readJson(join(ROOT, 'packages/shared/package.json'))

  const adapterRoot = join(ROOT, 'packages/adapter-dsh')
  const pluginEntry = join(adapterRoot, 'dist/plugin.js')
  const workerEntry = join(ROOT, 'packages/core/dist/geo-worker.js')
  const clientLibDir = join(adapterRoot, 'lib')
  const clientShell = join(clientLibDir, 'client.js')
  const assetsDir = join(adapterRoot, 'assets')
  const cordisPatchPath = join(adapterRoot, 'cordis.patch.yml')
  const skillsDir = join(adapterRoot, 'skills')
  const skillMdPath = join(skillsDir, 'gis-assistant/SKILL.md')
  const iconPath = join(adapterRoot, 'icon.png')
  const readmeEnPath = join(adapterRoot, 'README.md')
  const readmeZhPath = join(adapterRoot, 'README.zh-CN.md')
  const licensePath = join(ROOT, 'LICENSE')

  assertExists(pluginEntry, 'adapter-dsh dist/plugin.js')
  assertExists(workerEntry, 'core dist/geo-worker.js')
  assertExists(clientShell, 'adapter-dsh lib/client.js')
  assertExists(assetsDir, 'adapter-dsh assets/')
  assertExists(cordisPatchPath, 'adapter-dsh cordis.patch.yml')
  assertExists(skillMdPath, 'adapter-dsh skills/gis-assistant/SKILL.md')
  assertExists(iconPath, 'adapter-dsh icon.png')
  assertExists(readmeEnPath, 'adapter-dsh README.md')
  assertExists(readmeZhPath, 'adapter-dsh README.zh-CN.md')
  assertExists(licensePath, 'root LICENSE')

  // 前置校验：8-chunk 与 12 资产门禁必须通过
  const preCheck = verifyDshBundle({
    packageRoot: adapterRoot,
    libDir: clientLibDir,
    assetsDir,
    pluginId: 'dsh-duckmap',
    allowExtraLibFiles: false,
    runVmSmoke: true,
  })
  if (!preCheck.ok) {
    throw new Error(`Pre-pack verify-dsh-bundle failed:\n  - ${preCheck.errors.join('\n  - ')}`)
  }

  const runtimeDeps = collectDshRuntimeDeps([sharedPkg, corePkg, dshPkg])
  const externals = ['node:*', ...Object.keys(runtimeDeps), '*.node']

  mkdirSync(opts.outDir, { recursive: true })
  const stageDir = join(opts.outDir, '.stage-dsh-duckmap')
  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(join(stageDir, 'dist'), { recursive: true })
  mkdirSync(join(stageDir, 'lib'), { recursive: true })
  mkdirSync(join(stageDir, 'assets'), { recursive: true })

  console.log('[pack-dsh] bundling Host dist/plugin.js & dist/geo-worker.js (inlining @duckmap/core & @duckmap/shared) ...')
  runEsbuild(esbuildBin, {
    entry: pluginEntry,
    outfile: join(stageDir, 'dist/plugin.js'),
    externals,
  })
  runEsbuild(esbuildBin, {
    entry: workerEntry,
    outfile: join(stageDir, 'dist/geo-worker.js'),
    externals,
  })
  writeFileSync(join(stageDir, 'dist/index.js'), "export * from './plugin.js'\n", 'utf8')
  writeFileSync(join(stageDir, 'dist/plugin.d.ts'), PUBLIC_PLUGIN_DTS, 'utf8')
  writeFileSync(join(stageDir, 'dist/index.d.ts'), "export * from './plugin.js'\n", 'utf8')

  console.log('[pack-dsh] copying lib/client.js, 12 allowlisted assets, skills/, cordis.patch.yml, icon.png, bilingual READMEs & LICENSE ...')
  copyFileSync(clientShell, join(stageDir, 'lib/client.js'))
  for (const assetName of FIXED_ASSET_ALLOWLIST) {
    copyFileSync(join(assetsDir, assetName), join(stageDir, 'assets', assetName))
  }
  copyCleanSkills(skillsDir, join(stageDir, 'skills'))
  copyFileSync(cordisPatchPath, join(stageDir, 'cordis.patch.yml'))
  copyFileSync(iconPath, join(stageDir, 'icon.png'))
  copyFileSync(readmeEnPath, join(stageDir, 'README.md'))
  copyFileSync(readmeZhPath, join(stageDir, 'README.zh-CN.md'))
  copyFileSync(licensePath, join(stageDir, 'LICENSE'))

  const pkgName = opts.name ?? 'dsh-duckmap'
  const pkgVersion = opts.version ?? dshPkg.version
  const pkgLicense = opts.license ?? dshPkg.license ?? 'MIT'

  const stagedPkg = {
    name: pkgName,
    version: pkgVersion,
    description: dshPkg.description,
    icon: './icon.png',
    keywords: dshPkg.keywords,
    license: pkgLicense,
    author: dshPkg.author ?? 'DuckMap Contributors',
    repository: {
      type: 'git',
      url: PUBLIC_REPO_URL,
      directory: 'packages/adapter-dsh',
    },
    homepage: PUBLIC_HOMEPAGE,
    bugs: {
      url: PUBLIC_BUGS_URL,
    },
    publishConfig: {
      registry: 'https://registry.npmjs.org',
      access: 'public',
    },
    type: 'module',
    main: './dist/plugin.js',
    module: './dist/plugin.js',
    types: './dist/plugin.d.ts',
    exports: {
      '.': {
        types: './dist/plugin.d.ts',
        default: './dist/plugin.js',
      },
      './plugin': {
        types: './dist/plugin.d.ts',
        default: './dist/plugin.js',
      },
      './client': {
        default: './lib/client.js',
      },
      './cordis.patch.yml': './cordis.patch.yml',
      './icon': './icon.png',
      './package.json': './package.json',
    },
    files: [
      'dist',
      'lib',
      'assets',
      'skills',
      'icon.png',
      'cordis.patch.yml',
      'README.md',
      'README.zh-CN.md',
      'LICENSE',
    ],
    dsh: dshPkg.dsh,
    engines: rootPkg.engines,
    dependencies: runtimeDeps,
    peerDependencies: dshPkg.peerDependencies,
  }
  writeFileSync(join(stageDir, 'package.json'), JSON.stringify(stagedPkg, null, 2) + '\n', 'utf8')

  // 打包前对 staging 目录执行全量白名单 + 合规 + Host 加载校验
  const stageCheck = verifyStagedDshPackage(stageDir, {
    expectedName: pkgName,
    expectedVersion: pkgVersion,
    runHostLoadSmoke: true,
    runVmSmoke: true,
  })
  if (!stageCheck.ok) {
    throw new Error(`Staged package verification failed (${stageCheck.errors.length} error(s)):\n  - ${stageCheck.errors.join('\n  - ')}`)
  }

  if (opts.stageOnly) {
    console.log(`[pack-dsh] staged and verified at ${stageDir}`)
    return { stageDir, stageCheck }
  }

  console.log('[pack-dsh] creating npm tarball ...')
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

  let verifyResult = null
  if (opts.verify) {
    console.log(`[pack-dsh] verifying unpacked tarball ${basename(tgzPath)} in clean temp directory ...`)
    verifyResult = verifyDshTarball(tgzPath, {
      expectedName: pkgName,
      expectedVersion: pkgVersion,
      runHostLoadSmoke: true,
      runVmSmoke: true,
    })
    if (!verifyResult.ok) {
      throw new Error(`Post-pack tarball verification failed (${verifyResult.errors.length} error(s)):\n  - ${verifyResult.errors.join('\n  - ')}`)
    }
  }

  const sizeMb = (info.size / (1024 * 1024)).toFixed(2)
  const unpackedMb = (info.unpackedSize / (1024 * 1024)).toFixed(2)
  console.log(`[pack-dsh] done: ${tgzPath}`)
  console.log(`[pack-dsh] name=${pkgName} version=${pkgVersion} license=${pkgLicense}`)
  console.log(`[pack-dsh] files=${info.entryCount} packed=${sizeMb}MB (${info.size} B) unpacked=${unpackedMb}MB (${info.unpackedSize} B)`)
  console.log(`[pack-dsh] deps=${Object.keys(runtimeDeps).length} (0 workspace:* deps, 0 @duckmap/* deps, 0 src/, 0 tests/, 0 mcp-bundle/, 0 .cjs)`)
  console.log(`[pack-dsh] verified=${opts.verify ? 'PASS (allowlist + compliance + 8-chunk VM + isolated Host ESM load)' : 'skipped'}`)

  return {
    tgzPath,
    info,
    stageCheck,
    verifyResult,
    runtimeDeps,
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.verifyTarball) {
    const res = verifyDshTarball(opts.verifyTarball, {
      expectedName: opts.name,
      expectedVersion: opts.version,
      runHostLoadSmoke: true,
      runVmSmoke: true,
    })
    if (!res.ok) {
      console.error(`❌ Tarball verification FAILED (${res.errors.length} error(s)):`)
      for (const e of res.errors) console.error(`  - ${e}`)
      process.exit(1)
    }
    console.log(
      `✅ Tarball verification passed: ${res.fileCount} files verified (allowlist + compliance + 8-chunk VM + isolated Host ESM load).`,
    )
  } else {
    packDshPlugin(opts)
  }
}
