/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * electron-builder afterPack hook (CommonJS so electron-builder@26 can require it
 * without ESM loader ambiguity):
 * - macOS: thin universal `libduckdb.dylib` to the target architecture, strip local
 *   symbols (signed binaries are re-signed ad-hoc; production signing runs afterwards),
 *   and prune Electron Framework locale bundles that `electronLanguages` does not cover.
 * - Linux: strip unneeded symbols from DuckDB native binaries when GNU `strip` exists.
 * - Windows: no-op (single-arch PE32+ binaries are already minimal).
 *
 * All helpers are exported for unit testing.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const MAC_ARCH_BY_BUILDER_ARCH = Object.freeze({
  1: 'x86_64',
  x64: 'x86_64',
  3: 'arm64',
  arm64: 'arm64',
})

/**
 * `strip -x` on the thinned arm64 `libduckdb.dylib` was verified locally against
 * DuckDB 1.5.5 (`SELECT 1+1`, `LOAD spatial`, `ST_AsText(ST_Point(...))`) after
 * ad-hoc codesigning; see `stripAndAdhocSignMacBinary`. Disable if a future DuckDB
 * build relies on local symbols.
 */
const MACOS_STRIP_LOCAL_SYMBOLS = true

const MACOS_LOCALE_VARIANTS_RE = /^(?<base>.+)_(?<variant>FEMININE|MASCULINE|NEUTER)$/

function defaultExec(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  })
}

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err)
}

function isCommandMissingError(err) {
  return Boolean(
    err
    && (err.code === 'ENOENT'
      || /ENOENT|not found|no such file/i.test(errorMessage(err))),
  )
}

function resolveMacArch(arch) {
  return MAC_ARCH_BY_BUILDER_ARCH[arch] ?? null
}

function parseLipoArchs(stdout) {
  return String(stdout ?? '')
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function isFatMachO(archs) {
  return Array.isArray(archs) && archs.length > 1
}

function getPlatformName(context) {
  return context?.electronPlatformName || context?.packager?.platform?.nodeName || process.platform
}

function findAppBundleDir(appOutDir, productFilename) {
  const preferred = productFilename ? path.join(appOutDir, `${productFilename}.app`) : null
  if (preferred && fs.existsSync(preferred)) return preferred
  try {
    const entry = fs.readdirSync(appOutDir, { withFileTypes: true })
      .find((item) => item.isDirectory() && item.name.endsWith('.app'))
    if (entry) return path.join(appOutDir, entry.name)
    const symlinkEntry = fs.readdirSync(appOutDir, { withFileTypes: true })
      .find((item) => item.name.endsWith('.app'))
    if (symlinkEntry) return path.join(appOutDir, symlinkEntry.name)
  } catch {
    // fall through to expected product name
  }
  return path.join(appOutDir, `${productFilename || 'DuckMap'}.app`)
}

function resolveMacDirs(context) {
  const packager = context?.packager
  if (typeof packager?.getResourcesDir === 'function') {
    const resourcesDir = packager.getResourcesDir(context.appOutDir)
    return { resourcesDir, contentsDir: path.dirname(resourcesDir) }
  }
  const appBundleDir = findAppBundleDir(context.appOutDir, packager?.appInfo?.productFilename || packager?.appInfo?.productName)
  const contentsDir = path.join(appBundleDir, 'Contents')
  return { resourcesDir: path.join(contentsDir, 'Resources'), contentsDir }
}

function resolveResourcesDir(context) {
  const packager = context?.packager
  if (typeof packager?.getResourcesDir === 'function') {
    return packager.getResourcesDir(context.appOutDir)
  }
  return path.join(context.appOutDir, 'resources')
}

function findElectronFrameworkResources(contentsDir) {
  const frameworkDir = path.join(contentsDir, 'Frameworks', 'Electron Framework.framework')
  const candidates = [
    path.join(frameworkDir, 'Versions', 'A', 'Resources'),
    path.join(frameworkDir, 'Resources'),
  ]
  return candidates.find((candidate) => fs.existsSync(candidate)) || null
}

function findFilesByNames(rootDir, fileNames) {
  const wanted = new Set(fileNames)
  const found = []
  if (!fs.existsSync(rootDir)) return found
  const seenDirs = new Set()
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    let realDir
    try {
      realDir = fs.realpathSync(dir)
    } catch {
      continue
    }
    if (seenDirs.has(realDir)) continue
    seenDirs.add(realDir)
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(fullPath)
      else if (entry.isFile() && wanted.has(entry.name)) found.push(fullPath)
    }
  }
  return found.sort()
}

function findDuckDbNativeFiles(resourcesDir, fileNames) {
  return findFilesByNames(
    path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@duckdb'),
    Array.isArray(fileNames) ? fileNames : [fileNames],
  )
}

function resolveWantedMacLocales(context) {
  const packager = context?.packager
  const raw = packager?.platformSpecificBuildOptions?.electronLanguages ?? packager?.config?.electronLanguages
  if (Array.isArray(raw)) return raw.map((item) => String(item).trim()).filter(Boolean)
  if (typeof raw === 'string' && raw.trim()) return [raw.trim()]
  return []
}

function normalizeMacLocaleName(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return null
  const parts = value.replace(/-/g, '_').split('_').filter(Boolean)
  const language = (parts[0] || '').toLowerCase()
  if (!language) return null
  if (language === 'zh' && parts[1]) {
    const regionOrScript = parts[1].toLowerCase()
    if (regionOrScript === 'hans' || regionOrScript === 'cn' || regionOrScript === 'sg') return 'zh_CN'
    if (regionOrScript === 'hant' || regionOrScript === 'tw' || regionOrScript === 'hk' || regionOrScript === 'mo') return 'zh_TW'
  }
  if (!parts[1]) return language
  const region = parts[1].toUpperCase()
  // Electron ships macOS English as `en.lproj` while Chromium .pak uses `en-US.pak`.
  if (language === 'en' && region === 'US') return 'en'
  return `${language}_${region}`
}

function isWantedMacLocaleDir(dirName, wantedBaseLocales) {
  const name = dirName.endsWith('.lproj') ? dirName.slice(0, -'.lproj'.length) : dirName
  if (wantedBaseLocales.has(name)) return true
  const match = MACOS_LOCALE_VARIANTS_RE.exec(name)
  return Boolean(match?.groups?.base && wantedBaseLocales.has(match.groups.base))
}

function directorySizeBytes(dirPath) {
  let total = 0
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) total += directorySizeBytes(fullPath)
    else if (entry.isFile()) total += fs.statSync(fullPath).size
  }
  return total
}

function pruneElectronLocales(localeDir, wantedLanguages, options = {}) {
  const logger = options.logger ?? console
  if (!localeDir || !fs.existsSync(localeDir)) {
    return { localeDir, before: 0, after: 0, removed: 0, removedBytes: 0 }
  }
  const wantedBase = new Set()
  for (const language of wantedLanguages) {
    const normalized = normalizeMacLocaleName(language)
    if (normalized) wantedBase.add(normalized)
  }
  if (wantedBase.size === 0) {
    return { localeDir, before: 0, after: 0, removed: 0, removedBytes: 0 }
  }
  let before = 0
  let after = 0
  let removed = 0
  let removedBytes = 0
  for (const entry of fs.readdirSync(localeDir, { withFileTypes: true })) {
    if (!entry.name.endsWith('.lproj') || !entry.isDirectory()) continue
    before += 1
    if (isWantedMacLocaleDir(entry.name, wantedBase)) {
      after += 1
      continue
    }
    const fullPath = path.join(localeDir, entry.name)
    const bytes = directorySizeBytes(fullPath)
    fs.rmSync(fullPath, { recursive: true, force: true })
    removed += 1
    removedBytes += bytes
  }
  if (removed > 0) {
    logger.info(`[after-pack] pruned ${removed} locale dirs (${removedBytes} B) in ${localeDir}: ${before} -> ${after}`)
  }
  return { localeDir, before, after, removed, removedBytes }
}

function thinMachOBinary(filePath, targetArch, options = {}) {
  const logger = options.logger ?? console
  const exec = options.exec ?? defaultExec
  const { statSync, chmodSync, renameSync, unlinkSync } = fs
  if (!fs.existsSync(filePath)) {
    logger.warn(`[after-pack] missing Mach-O binary: ${filePath}`)
    return { filePath, status: 'missing', targetArch, beforeBytes: 0, afterBytes: 0, archsBefore: [], archsAfter: [] }
  }
  const beforeBytes = statSync(filePath).size
  let archsBefore
  try {
    archsBefore = parseLipoArchs(exec('lipo', ['-archs', filePath], { encoding: 'utf8' }))
  } catch (err) {
    const missing = isCommandMissingError(err)
    logger.warn(`[after-pack] lipo unavailable or failed for ${filePath}: ${errorMessage(err)}; skipping architecture thinning`)
    return {
      filePath,
      status: missing ? 'skipped-missing-tool' : 'skipped-lipo-error',
      targetArch,
      beforeBytes,
      afterBytes: beforeBytes,
      archsBefore: [],
      archsAfter: [],
    }
  }
  if (!targetArch) {
    logger.warn(`[after-pack] unsupported architecture for ${filePath}: ${options.arch}; skipping`)
    return { filePath, status: 'skipped-unknown-arch', targetArch, beforeBytes, afterBytes: beforeBytes, archsBefore, archsAfter: archsBefore }
  }
  if (!isFatMachO(archsBefore)) {
    return { filePath, status: 'already-thin', targetArch, beforeBytes, afterBytes: beforeBytes, archsBefore, archsAfter: archsBefore }
  }
  if (!archsBefore.includes(targetArch)) {
    logger.warn(`[after-pack] ${filePath} has no ${targetArch} slice (${archsBefore.join(', ')}); keeping universal binary`)
    return { filePath, status: 'skipped-missing-slice', targetArch, beforeBytes, afterBytes: beforeBytes, archsBefore, archsAfter: archsBefore }
  }
  const tmpPath = `${filePath}.thin-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`
  try {
    const mode = statSync(filePath).mode & 0o777
    exec('lipo', ['-thin', targetArch, filePath, '-output', tmpPath], { encoding: 'utf8' })
    chmodSync(tmpPath, mode)
    renameSync(tmpPath, filePath)
    const afterBytes = statSync(filePath).size
    let archsAfter = [targetArch]
    try {
      archsAfter = parseLipoArchs(exec('lipo', ['-archs', filePath], { encoding: 'utf8' }))
    } catch {
      // Output was just written by lipo -thin; keep the known target arch.
    }
    logger.info(`[after-pack] thinned ${filePath}: ${beforeBytes} B -> ${afterBytes} B (${archsBefore.join(', ')} -> ${archsAfter.join(', ')})`)
    return { filePath, status: 'thinned', targetArch, beforeBytes, afterBytes, archsBefore, archsAfter }
  } catch (err) {
    try { unlinkSync(tmpPath) } catch { /* ignore cleanup failure */ }
    logger.warn(`[after-pack] lipo -thin failed for ${filePath}: ${errorMessage(err)}; keeping original binary`)
    return { filePath, status: 'failed', targetArch, beforeBytes, afterBytes: beforeBytes, archsBefore, archsAfter: archsBefore }
  }
}

function stripAndAdhocSignMacBinary(filePath, options = {}) {
  const logger = options.logger ?? console
  const exec = options.exec ?? defaultExec
  const enabled = options.enabled ?? MACOS_STRIP_LOCAL_SYMBOLS
  const { statSync, copyFileSync, chmodSync, renameSync, unlinkSync } = fs
  if (!fs.existsSync(filePath)) {
    logger.warn(`[after-pack] missing Mach-O binary: ${filePath}`)
    return { filePath, status: 'missing', beforeBytes: 0, afterBytes: 0, savedBytes: 0 }
  }
  const beforeBytes = statSync(filePath).size
  if (!enabled) {
    return { filePath, status: 'disabled', beforeBytes, afterBytes: beforeBytes, savedBytes: 0 }
  }
  const backupPath = `${filePath}.presign-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.bak`
  try {
    const mode = statSync(filePath).mode & 0o777
    copyFileSync(filePath, backupPath)
    chmodSync(backupPath, mode)
  } catch (err) {
    logger.warn(`[after-pack] cannot back up ${filePath} before strip -x: ${errorMessage(err)}; skipping`)
    return { filePath, status: 'skipped-backup-failed', beforeBytes, afterBytes: beforeBytes, savedBytes: 0 }
  }
  const restoreBackup = () => {
    try {
      renameSync(backupPath, filePath)
    } catch (restoreErr) {
      logger.warn(`[after-pack] failed to restore ${filePath} from backup: ${errorMessage(restoreErr)}`)
    }
  }
  try {
    exec('strip', ['-x', filePath], { encoding: 'utf8' })
  } catch (err) {
    restoreBackup()
    const missing = isCommandMissingError(err)
    logger.warn(`[after-pack] strip -x unavailable or failed for ${filePath}: ${errorMessage(err)}; skipping`)
    return {
      filePath,
      status: missing ? 'skipped-missing-tool' : 'skipped-strip-failed',
      beforeBytes,
      afterBytes: statSync(filePath).size,
      savedBytes: 0,
    }
  }
  try {
    exec('codesign', ['--force', '--sign', '-', filePath], { encoding: 'utf8' })
  } catch (err) {
    // A stripped binary with its original signature is not loadable on arm64; restore it.
    restoreBackup()
    logger.warn(`[after-pack] codesign failed after strip -x for ${filePath}: ${errorMessage(err)}; restored original binary`)
    return {
      filePath,
      status: isCommandMissingError(err) ? 'skipped-missing-codesign' : 'restored-codesign-failed',
      beforeBytes,
      afterBytes: statSync(filePath).size,
      savedBytes: 0,
    }
  }
  try { unlinkSync(backupPath) } catch { /* ignore */ }
  const afterBytes = statSync(filePath).size
  const savedBytes = Math.max(0, beforeBytes - afterBytes)
  logger.info(`[after-pack] strip -x + ad-hoc codesign ${filePath}: ${beforeBytes} B -> ${afterBytes} B (saved ${savedBytes} B)`)
  return {
    filePath,
    status: savedBytes > 0 ? 'stripped' : 'already-stripped',
    beforeBytes,
    afterBytes,
    savedBytes,
  }
}

function stripLinuxBinary(filePath, options = {}) {
  const logger = options.logger ?? console
  const exec = options.exec ?? defaultExec
  if (!fs.existsSync(filePath)) {
    logger.warn(`[after-pack] missing Linux native binary: ${filePath}`)
    return { filePath, status: 'missing', beforeBytes: 0, afterBytes: 0, savedBytes: 0 }
  }
  const beforeBytes = fs.statSync(filePath).size
  try {
    // --strip-unneeded keeps .dynsym/.dynstr needed for dynamic linking.
    exec('strip', ['--strip-unneeded', filePath], { encoding: 'utf8' })
  } catch (err) {
    const missing = isCommandMissingError(err)
    logger.warn(`[after-pack] strip unavailable or failed for ${filePath}: ${errorMessage(err)}; skipping`)
    return {
      filePath,
      status: missing ? 'skipped-missing-tool' : 'failed',
      beforeBytes,
      afterBytes: beforeBytes,
      savedBytes: 0,
    }
  }
  const afterBytes = fs.statSync(filePath).size
  const savedBytes = Math.max(0, beforeBytes - afterBytes)
  logger.info(`[after-pack] stripped ${filePath}: ${beforeBytes} B -> ${afterBytes} B (saved ${savedBytes} B)`)
  return {
    filePath,
    status: savedBytes > 0 ? 'stripped' : 'already-stripped',
    beforeBytes,
    afterBytes,
    savedBytes,
  }
}

async function afterPack(context, options = {}) {
  const logger = options.logger ?? console
  const exec = options.exec ?? defaultExec
  const platform = getPlatformName(context)
  const summary = { platform, arch: context?.arch, macArch: null, native: [], locales: [] }

  if (platform === 'win32') {
    logger.info('[after-pack] win32: no native binary trimming required')
    return summary
  }

  if (platform === 'linux') {
    const resourcesDir = resolveResourcesDir(context)
    const nativeFiles = [
      ...findDuckDbNativeFiles(resourcesDir, 'libduckdb.so'),
      ...findDuckDbNativeFiles(resourcesDir, 'duckdb.node'),
    ]
    for (const filePath of nativeFiles) {
      summary.native.push(stripLinuxBinary(filePath, { exec, logger }))
    }
    return summary
  }

  if (platform !== 'darwin' && platform !== 'mas') {
    logger.info(`[after-pack] ${platform}: no native binary trimming required`)
    return summary
  }

  const { resourcesDir, contentsDir } = resolveMacDirs(context)
  const wantedLanguages = resolveWantedMacLocales(context)
  if (wantedLanguages.length > 0) {
    const localeDirs = [
      resourcesDir,
      findElectronFrameworkResources(contentsDir),
    ].filter(Boolean)
    for (const localeDir of localeDirs) {
      summary.locales.push(pruneElectronLocales(localeDir, wantedLanguages, { logger }))
    }
  }

  const targetArch = resolveMacArch(context?.arch)
  summary.macArch = targetArch
  const nativeFiles = findDuckDbNativeFiles(resourcesDir, 'libduckdb.dylib')
  for (const filePath of nativeFiles) {
    const thin = thinMachOBinary(filePath, targetArch, { arch: context?.arch, exec, logger })
    summary.native.push({ thin })
    if (thin.status !== 'thinned' && thin.status !== 'already-thin') continue
    if (targetArch && !thin.archsAfter.includes(targetArch)) {
      logger.warn(`[after-pack] skipping symbol strip for ${filePath}: architecture ${thin.archsAfter.join(', ')} does not match ${targetArch}`)
      continue
    }
    const strip = stripAndAdhocSignMacBinary(filePath, {
      exec,
      logger,
      enabled: options.macosStripLocalSymbols ?? MACOS_STRIP_LOCAL_SYMBOLS,
    })
    summary.native[summary.native.length - 1].strip = strip
  }
  return summary
}

module.exports = {
  afterPack,
  MAC_ARCH_BY_BUILDER_ARCH,
  MACOS_STRIP_LOCAL_SYMBOLS,
  resolveMacArch,
  parseLipoArchs,
  isFatMachO,
  findFilesByNames,
  findDuckDbNativeFiles,
  resolveWantedMacLocales,
  normalizeMacLocaleName,
  isWantedMacLocaleDir,
  pruneElectronLocales,
  thinMachOBinary,
  stripAndAdhocSignMacBinary,
  stripLinuxBinary,
}
