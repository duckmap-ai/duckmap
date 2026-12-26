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
 * DSH 8-chunk 构建产物强门禁脚本（verify-dsh-bundle.mjs）：
 * 1. 零哈希 `.cjs` 分包：递归扫描 libDir 与 assetsDir，发现任意 `.cjs` 或带哈希后缀子分包即报错；
 * 2. 固定 12 文件白名单强校验：assetsDir 必须精确包含且仅包含 7 个懒 chunk + 5 个静态 vendor 资产，全部非空；
 * 3. `window.__ModuleLoader__.load` 封装与 VM 顶层注册冒烟：校验 8 份 JS 产物均带标准封装与模块 ID；
 * 4. 零 `node:*` / 未 shim Node 内置模块泄漏，且 `lib/client.js` 体积受控且不内联 MapLibre / Deck / CodeMirror。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url))

export const DEFAULT_PLUGIN_ID = 'dsh-duckmap'
export const DEFAULT_MAX_SHELL_BYTES = 650 * 1024

export const LAZY_CHUNK_NAMES = [
  'gis',
  'deck',
  'tile3d',
  'draw',
  'export',
  'sqlstudio',
  'dash',
]

export const VENDOR_ASSET_ALLOWLIST = [
  'maplibre-gl.css',
  'maplibre-gl-csp-worker.js',
  'earcut-worker.min.js',
  'draco_decoder.wasm',
  'draco_wasm_wrapper.js',
]

export const FIXED_ASSET_ALLOWLIST = [
  ...VENDOR_ASSET_ALLOWLIST,
  ...LAZY_CHUNK_NAMES.map((name) => `${name}.js`),
]

const HASHED_CHUNK_RE = /[-._][0-9a-zA-Z]{6,}\.(?:[cm]?js)$/
const NODE_PREFIX_IMPORT_RE = /(?:require\s*\(\s*['"]node:|from\s+['"]node:|import\s*\(\s*['"]node:)/
const SHELL_FORBIDDEN_PATTERNS = [
  { label: 'maplibre-gl', re: /\bMapLibreGL\b|maplibre-gl-csp-worker|maplibre-gl/ },
  { label: 'MapLibreOverlay', re: /\bMapLibreOverlay\b/ },
  { label: '@codemirror', re: /@codemirror\// },
  { label: 'apache-arrow', re: /apache-arrow/ },
  { label: 'terra-draw', re: /terra-draw/ },
]

const NODE_BUILTIN_SET = new Set(
  builtinModules.map((m) => m.replace(/^node:/, '')),
)

function walkFiles(dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      out.push(...walkFiles(full))
    } else if (st.isFile()) {
      out.push(full)
    }
  }
  return out
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findUnshimmedNodeBuiltinLeaks(content) {
  const hits = []
  const patterns = [
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\b(?:import|export)\s+(?:[^'"\n;]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) {
    let m
    while ((m = re.exec(content)) !== null) {
      const spec = m[1]
      if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@')) continue
      if (spec.startsWith('node:')) {
        hits.push(spec)
        continue
      }
      const base = spec.split('/')[0]
      if (NODE_BUILTIN_SET.has(base)) {
        hits.push(spec)
      }
    }
  }
  return [...new Set(hits)]
}

function checkModuleLoaderWrapper(filePath, content, expectedId, errors, runVmSmoke) {
  const trimmed = content.trim()
  const escapedId = escapeRegExp(expectedId)
  const bannerRe = new RegExp(
    `^window\\.__ModuleLoader__\\.load\\(\\s*\\{\\s*id:\\s*['"\`]${escapedId}['"\`]\\s*,\\s*factory:\\s*(?:\\(?\\s*[a-zA-Z_$][\\w$]*\\s*\\)?\\s*=>|function\\s*\\(\\s*[a-zA-Z_$][\\w$]*\\s*\\))\\s*\\{`,
  )
  if (!bannerRe.test(trimmed)) {
    errors.push(`${filePath}: missing expected window.__ModuleLoader__.load({ id: "${expectedId}", factory: (require) => { ... } }) wrapper`)
    return
  }
  if (!/\.exports\s*;?\s*\}\s*\}\s*\)\s*;?$/.test(trimmed)) {
    errors.push(`${filePath}: missing expected closure footer returning module.exports`)
    return
  }

  if (runVmSmoke) {
    const registered = []
    const sandboxWindow = {
      __ModuleLoader__: {
        load(entry) {
          registered.push(entry)
        },
      },
    }
    const sandbox = {
      window: sandboxWindow,
      globalThis: sandboxWindow,
      self: sandboxWindow,
    }
    try {
      vm.runInNewContext(content, sandbox, { filename: filePath, timeout: 2000 })
      if (registered.length !== 1 || registered[0]?.id !== expectedId || typeof registered[0]?.factory !== 'function') {
        errors.push(`${filePath}: VM smoke load expected single registration with id "${expectedId}" and factory function`)
      }
    } catch (err) {
      errors.push(`${filePath}: VM top-level load failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/**
 * 校验 DSH 8-chunk 构建产物结构与安全门禁。
 * 返回 `{ ok, errors, checkedBundles, checkedAssets }`，不直接退出进程（便于单测正负向断言）。
 */
export function verifyDshBundle(opts = {}) {
  const packageRoot = opts.packageRoot ?? PACKAGE_ROOT
  const libDir = opts.libDir ?? join(packageRoot, 'lib')
  const assetsDir = opts.assetsDir ?? join(packageRoot, 'assets')
  const pluginId = opts.pluginId ?? DEFAULT_PLUGIN_ID
  const maxShellBytes = opts.maxShellBytes ?? DEFAULT_MAX_SHELL_BYTES
  const runVmSmoke = opts.runVmSmoke !== false
  const allowExtraLibFiles = opts.allowExtraLibFiles !== false

  const errors = []
  const checkedBundles = []
  const checkedAssets = []

  const allowSet = new Set(FIXED_ASSET_ALLOWLIST)

  // 1) 递归扫描 libDir 与 assetsDir：严禁任何 .cjs 文件或非白名单哈希分包
  for (const [label, dir] of [
    ['lib', libDir],
    ['assets', assetsDir],
  ]) {
    if (!existsSync(dir)) {
      errors.push(`Missing required output directory: ${label} (${dir})`)
      continue
    }
    for (const full of walkFiles(dir)) {
      const rel = relative(dir, full).replace(/\\/g, '/')
      if (rel.endsWith('.cjs')) {
        errors.push(`Forbidden .cjs chunk emitted in ${label}/: ${rel}`)
      }
      if (label === 'assets' && !allowSet.has(rel) && HASHED_CHUNK_RE.test(rel)) {
        errors.push(`Forbidden hashed chunk filename in assets/: ${rel}`)
      }
    }
  }

  // 2) assetsDir 固定 12 文件白名单精确匹配（不得缺少、不得空文件、不得混入额外文件）
  if (existsSync(assetsDir)) {
    const actualFiles = walkFiles(assetsDir).map((f) => relative(assetsDir, f).replace(/\\/g, '/'))
    for (const rel of actualFiles) {
      if (!allowSet.has(rel)) {
        errors.push(`Unexpected non-allowlisted file in assets/: ${rel}`)
      }
    }
    for (const expected of FIXED_ASSET_ALLOWLIST) {
      const full = join(assetsDir, expected)
      if (!existsSync(full)) {
        errors.push(`Missing allowlisted asset in assets/: ${expected}`)
        continue
      }
      const size = statSync(full).size
      if (size <= 0) {
        errors.push(`Allowlisted asset is empty: assets/${expected}`)
        continue
      }
      checkedAssets.push({ file: expected, bytes: size })
    }
  }

  // 3) 校验 lib/client.js 壳产物
  const shellPath = join(libDir, 'client.js')
  if (!existsSync(shellPath)) {
    errors.push(`Missing shell bundle: lib/client.js`)
  } else {
    const shellSize = statSync(shellPath).size
    if (shellSize <= 0) {
      errors.push(`Shell bundle is empty: lib/client.js`)
    } else {
      if (maxShellBytes > 0 && shellSize > maxShellBytes) {
        errors.push(`Shell bundle lib/client.js exceeds size budget (${shellSize} > ${maxShellBytes} bytes)`)
      }
      const content = readFileSync(shellPath, 'utf8')
      checkModuleLoaderWrapper('lib/client.js', content, pluginId, errors, runVmSmoke)
      if (NODE_PREFIX_IMPORT_RE.test(content)) {
        errors.push('lib/client.js: detected leaked "node:" specifier in browser bundle')
      }
      const unshimmed = findUnshimmedNodeBuiltinLeaks(content)
      if (unshimmed.length > 0) {
        errors.push(`lib/client.js: detected leaked Node built-in import/require(s): ${unshimmed.join(', ')}`)
      }
      for (const pat of SHELL_FORBIDDEN_PATTERNS) {
        if (pat.re.test(content)) {
          errors.push(`lib/client.js: shell bundle must not inline heavy lazy dependency (${pat.label})`)
        }
      }
      checkedBundles.push({ file: 'lib/client.js', id: pluginId, bytes: shellSize })
    }
  }

  if (!allowExtraLibFiles && existsSync(libDir)) {
    for (const full of walkFiles(libDir)) {
      const rel = relative(libDir, full).replace(/\\/g, '/')
      if (rel !== 'client.js' && HASHED_CHUNK_RE.test(rel)) {
        errors.push(`Forbidden hashed file in lib/: ${rel}`)
      }
    }
  }

  // 4) 校验 7 个懒 chunk（wrapper + 零 node:* / Node built-in 泄漏）
  for (const name of LAZY_CHUNK_NAMES) {
    const rel = `assets/${name}.js`
    const full = join(assetsDir, `${name}.js`)
    if (!existsSync(full)) continue
    const size = statSync(full).size
    if (size <= 0) continue
    const content = readFileSync(full, 'utf8')
    const expectedId = `${pluginId}/${name}`
    checkModuleLoaderWrapper(rel, content, expectedId, errors, runVmSmoke)
    if (NODE_PREFIX_IMPORT_RE.test(content)) {
      errors.push(`${rel}: detected leaked "node:" specifier in browser bundle`)
    }
    const unshimmed = findUnshimmedNodeBuiltinLeaks(content)
    if (unshimmed.length > 0) {
      errors.push(`${rel}: detected leaked Node built-in import/require(s): ${unshimmed.join(', ')}`)
    }
    checkedBundles.push({ file: rel, id: expectedId, bytes: size })
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedBundles,
    checkedAssets,
  }
}

function parseCliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--lib-dir' && argv[i + 1]) out.libDir = resolve(argv[++i])
    else if (arg === '--assets-dir' && argv[i + 1]) out.assetsDir = resolve(argv[++i])
    else if (arg === '--plugin-id' && argv[i + 1]) out.pluginId = argv[++i]
    else if (arg === '--no-vm') out.runVmSmoke = false
  }
  return out
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const result = verifyDshBundle(parseCliArgs(process.argv.slice(2)))
  if (!result.ok) {
    console.error(`❌ DSH bundle verification FAILED (${result.errors.length} error(s)):`)
    for (const err of result.errors) {
      console.error(`  - ${err}`)
    }
    process.exit(1)
  }
  console.log(
    `✅ DSH bundle verification passed: ${result.checkedBundles.length} bundles and ${result.checkedAssets.length} allowlisted assets verified (0 .cjs, 0 node:* leaks).`,
  )
}
