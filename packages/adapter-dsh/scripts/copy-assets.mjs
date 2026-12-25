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
 * 将 DSH 所需的 5 个静态 Vendor 资产同步到 `packages/adapter-dsh/assets/` 并做 SHA-256 完整性核验：
 * 1. maplibre-gl.css（MapLibre GL v5）
 * 2. maplibre-gl-csp-worker.js（MapLibre GL v5 CSP Worker）
 * 3. earcut-worker.min.js（GeoArrow 并行三角剖分 Worker）
 * 4. draco_decoder.wasm（3D Tiles Draco WASM 解码器）
 * 5. draco_wasm_wrapper.js（3D Tiles Draco JS 包装器）
 *
 * 优先从 workspace `node_modules`（校验 MapLibre 主版本为 v5）与 `packages/core/assets/` 解析，
 * 每次复制后强制校验源文件与目标文件 SHA-256 一致且非空。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url))
const REPO_ROOT = resolve(PACKAGE_ROOT, '../..')

export const VENDOR_ASSET_NAMES = [
  'maplibre-gl.css',
  'maplibre-gl-csp-worker.js',
  'earcut-worker.min.js',
  'draco_decoder.wasm',
  'draco_wasm_wrapper.js',
]

export function sha256File(filePath) {
  const buf = readFileSync(filePath)
  return createHash('sha256').update(buf).digest('hex')
}

function tryResolveFromPackages(pkgSpec, anchorFiles) {
  for (const anchor of anchorFiles) {
    if (!existsSync(anchor)) continue
    try {
      const req = createRequire(anchor)
      return req.resolve(pkgSpec)
    } catch {
      // 继续尝试下一个 workspace 包
    }
  }
  return null
}

/** 探测 workspace 中安装的 maplibre-gl dist 目录并校验主版本为 5。 */
export function resolveMapLibreV5Dist(anchorFiles) {
  const pkgJsonPath = tryResolveFromPackages('maplibre-gl/package.json', anchorFiles)
  if (!pkgJsonPath) return null
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : ''
  const major = Number(version.split('.')[0])
  if (major !== 5) {
    throw new Error(`Expected maplibre-gl v5.x for DSH assets, found version "${version || 'unknown'}" at ${pkgJsonPath}`)
  }
  const distDir = resolve(dirname(pkgJsonPath), 'dist')
  return { version, distDir }
}

function resolveOptionalNodeAsset(kind, anchorFiles) {
  if (kind === 'earcut-worker.min.js') {
    const entry = tryResolveFromPackages('@geoarrow/geoarrow-js', anchorFiles)
    if (entry) {
      const candidate = join(dirname(entry), 'earcut-worker.min.js')
      if (existsSync(candidate)) return candidate
    }
    return null
  }
  if (kind === 'draco_decoder.wasm' || kind === 'draco_wasm_wrapper.js') {
    const entry = tryResolveFromPackages('@loaders.gl/draco', anchorFiles)
    if (entry) {
      const candidate = resolve(dirname(entry), 'libs', kind)
      if (existsSync(candidate)) return candidate
    }
    return null
  }
  return null
}

/**
 * 同步 5 个静态 Vendor 资产到目标目录并逐个执行 SHA-256 核验。
 */
export function syncVendorAssets(opts = {}) {
  const packageRoot = opts.packageRoot ?? PACKAGE_ROOT
  const repoRoot = opts.repoRoot ?? REPO_ROOT
  const outDir = opts.outDir ?? join(packageRoot, 'assets')
  const coreAssetsDir = opts.coreAssetsDir ?? join(repoRoot, 'packages', 'core', 'assets')
  const checkOnly = opts.checkOnly === true
  const quiet = opts.quiet === true

  const anchorFiles = opts.anchorFiles ?? [
    join(packageRoot, 'package.json'),
    join(repoRoot, 'packages', 'web-ui', 'package.json'),
    join(repoRoot, 'packages', 'core', 'package.json'),
    join(repoRoot, 'package.json'),
  ]

  const maplibre = resolveMapLibreV5Dist(anchorFiles)
  const results = []

  if (!checkOnly) {
    mkdirSync(outDir, { recursive: true })
  }

  for (const name of VENDOR_ASSET_NAMES) {
    let sourcePath = null
    let sourceKind = 'core-assets'

    if (name === 'maplibre-gl.css' || name === 'maplibre-gl-csp-worker.js') {
      const nodeCandidate = maplibre ? join(maplibre.distDir, name) : null
      const coreCandidate = join(coreAssetsDir, name)
      if (nodeCandidate && existsSync(nodeCandidate)) {
        sourcePath = nodeCandidate
        sourceKind = `node_modules(maplibre-gl@${maplibre.version})`
        // 若 packages/core/assets 同步存在，核对两者 SHA-256 一致，防止单源漂移
        if (existsSync(coreCandidate)) {
          const nodeHash = sha256File(nodeCandidate)
          const coreHash = sha256File(coreCandidate)
          if (nodeHash !== coreHash) {
            throw new Error(
              `Asset SHA-256 drift detected for ${name}: node_modules (${nodeHash}) != core/assets (${coreHash})`,
            )
          }
        }
      } else if (existsSync(coreCandidate)) {
        sourcePath = coreCandidate
        sourceKind = 'core-assets'
      }
    } else {
      const coreCandidate = join(coreAssetsDir, name)
      const nodeCandidate = resolveOptionalNodeAsset(name, anchorFiles)
      if (existsSync(coreCandidate)) {
        sourcePath = coreCandidate
        sourceKind = 'core-assets'
      } else if (nodeCandidate && existsSync(nodeCandidate)) {
        sourcePath = nodeCandidate
        sourceKind = 'node_modules'
      }
    }

    if (!sourcePath || !existsSync(sourcePath)) {
      throw new Error(`Required vendor asset "${name}" not found in core/assets (${coreAssetsDir}) or workspace node_modules`)
    }

    const srcStat = statSync(sourcePath)
    if (!srcStat.isFile() || srcStat.size === 0) {
      throw new Error(`Vendor asset "${name}" at ${sourcePath} is empty or not a regular file`)
    }

    const expectedSha256 = sha256File(sourcePath)
    const destPath = join(outDir, name)

    if (!checkOnly) {
      mkdirSync(dirname(destPath), { recursive: true })
      copyFileSync(sourcePath, destPath)
    }

    if (!existsSync(destPath)) {
      throw new Error(`Destination asset missing: ${destPath}`)
    }
    const actualSha256 = sha256File(destPath)
    if (actualSha256 !== expectedSha256) {
      throw new Error(`SHA-256 mismatch for ${name}: expected ${expectedSha256}, got ${actualSha256}`)
    }

    const destBytes = statSync(destPath).size
    results.push({
      name,
      sourcePath,
      sourceKind,
      destPath,
      bytes: destBytes,
      sha256: actualSha256,
    })

    if (!quiet) {
      const verb = checkOnly ? 'verified' : 'synced'
      console.log(`[copy-assets] ${verb} ${name} (${destBytes} B, sha256=${actualSha256.slice(0, 12)}…) <- ${sourceKind}`)
    }
  }

  return {
    outDir,
    maplibreVersion: maplibre?.version ?? null,
    assets: results,
  }
}

function parseCliArgs(argv) {
  const out = { checkOnly: false, outDir: undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') {
      out.checkOnly = true
    } else if (arg === '--out-dir' && argv[i + 1]) {
      out.outDir = resolve(argv[++i])
    }
  }
  return out
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2))
  try {
    const summary = syncVendorAssets(cli)
    console.log(`[copy-assets] OK: ${summary.assets.length}/${VENDOR_ASSET_NAMES.length} vendor assets verified in ${summary.outDir}`)
  } catch (err) {
    console.error(`[copy-assets] FAILED: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
