/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, '..')
const repoRoot = resolve(PKG_ROOT, '../..')
const require = createRequire(import.meta.url)
const afterPackModule = require(join(repoRoot, 'scripts', 'desktop-after-pack.cjs'))

const {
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
} = afterPackModule

const silentLogger = { info() {}, warn() {} }

function makeTempDir(prefix = 'duckmap-after-pack-test-') {
  return mkdtempSync(join(realpathSync(tmpdir()), prefix))
}

function writeFile(filePath, content, mode) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  if (mode !== undefined && process.platform !== 'win32') chmodSync(filePath, mode)
}

function missingCommandError(command) {
  const err = new Error(`spawn ${command} ENOENT`)
  err.code = 'ENOENT'
  return err
}

test('resolveMacArch maps electron-builder Arch enum values and names', () => {
  assert.deepEqual(MAC_ARCH_BY_BUILDER_ARCH, {
    1: 'x86_64',
    x64: 'x86_64',
    3: 'arm64',
    arm64: 'arm64',
  })
  assert.equal(resolveMacArch(1), 'x86_64')
  assert.equal(resolveMacArch('x64'), 'x86_64')
  assert.equal(resolveMacArch(3), 'arm64')
  assert.equal(resolveMacArch('arm64'), 'arm64')
  assert.equal(resolveMacArch(0), null)
  assert.equal(resolveMacArch(2), null)
  assert.equal(resolveMacArch(4), null)
  assert.equal(resolveMacArch('universal'), null)
  assert.equal(resolveMacArch(undefined), null)
})

test('parseLipoArchs and isFatMachO detect universal binaries', () => {
  assert.deepEqual(parseLipoArchs('x86_64 arm64\n'), ['x86_64', 'arm64'])
  assert.deepEqual(parseLipoArchs('  arm64  '), ['arm64'])
  assert.deepEqual(parseLipoArchs(''), [])
  assert.deepEqual(parseLipoArchs(null), [])
  assert.equal(isFatMachO(['x86_64', 'arm64']), true)
  assert.equal(isFatMachO(['arm64']), false)
  assert.equal(isFatMachO([]), false)
  assert.equal(isFatMachO(null), false)
})

test('normalizeMacLocaleName maps Electron language identifiers to macOS .lproj bases', () => {
  assert.equal(normalizeMacLocaleName('en'), 'en')
  assert.equal(normalizeMacLocaleName('en-US'), 'en')
  assert.equal(normalizeMacLocaleName('en_GB'), 'en_GB')
  assert.equal(normalizeMacLocaleName('en-GB'), 'en_GB')
  assert.equal(normalizeMacLocaleName('zh-CN'), 'zh_CN')
  assert.equal(normalizeMacLocaleName('zh-Hans'), 'zh_CN')
  assert.equal(normalizeMacLocaleName('zh-SG'), 'zh_CN')
  assert.equal(normalizeMacLocaleName('zh-TW'), 'zh_TW')
  assert.equal(normalizeMacLocaleName('zh-Hant'), 'zh_TW')
  assert.equal(normalizeMacLocaleName('zh-HK'), 'zh_TW')
  assert.equal(normalizeMacLocaleName(''), null)
  assert.equal(normalizeMacLocaleName('   '), null)
  assert.equal(isWantedMacLocaleDir('en_FEMININE.lproj', new Set(['en'])), true)
  assert.equal(isWantedMacLocaleDir('en_GB_MASCULINE.lproj', new Set(['en_GB'])), true)
  assert.equal(isWantedMacLocaleDir('zh_CN_NEUTER.lproj', new Set(['zh_CN'])), true)
  assert.equal(isWantedMacLocaleDir('fr.lproj', new Set(['en'])), false)
  assert.equal(isWantedMacLocaleDir('en_US.lproj', new Set(['en'])), false)
})

test('pruneElectronLocales keeps wanted languages and grammatical variants and is idempotent', () => {
  const dir = makeTempDir()
  try {
    const kept = [
      'en.lproj',
      'en_FEMININE.lproj',
      'en_GB.lproj',
      'en_GB_MASCULINE.lproj',
      'zh_CN.lproj',
      'zh_CN_NEUTER.lproj',
      'zh_TW.lproj',
      'zh_TW_FEMININE.lproj',
    ]
    for (const name of kept) writeFile(join(dir, name, 'Localizable.strings'), `${name}-data`)
    writeFile(join(dir, 'fr.lproj', 'Localizable.strings'), 'french-data')
    writeFile(join(dir, 'de.lproj', 'Localizable.strings'), 'german-data')
    writeFile(join(dir, 'not-a-locale.txt'), 'ignore')

    const messages = []
    const logger = { info(message) { messages.push(message) }, warn() {} }
    const wanted = ['en', 'en_GB', 'zh_CN', 'zh_TW']

    const first = pruneElectronLocales(dir, wanted, { logger })
    assert.equal(first.before, 10)
    assert.equal(first.after, 8)
    assert.equal(first.removed, 2)
    assert.equal(first.removedBytes, 'french-data'.length + 'german-data'.length)
    assert.equal(messages.length, 1)
    assert.match(messages[0], /pruned 2 locale dirs/)

    for (const name of kept) assert.equal(existsSync(join(dir, name)), true, `${name} must remain`)
    assert.equal(existsSync(join(dir, 'fr.lproj')), false)
    assert.equal(existsSync(join(dir, 'de.lproj')), false)
    assert.equal(existsSync(join(dir, 'not-a-locale.txt')), true)

    const second = pruneElectronLocales(dir, wanted, { logger })
    assert.equal(second.before, 8)
    assert.equal(second.after, 8)
    assert.equal(second.removed, 0)
    assert.equal(second.removedBytes, 0)
    assert.equal(messages.length, 1, 'no log when nothing is removed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneElectronLocales is a safe no-op for missing directories and empty languages', () => {
  const dir = makeTempDir()
  try {
    assert.deepEqual(pruneElectronLocales(join(dir, 'missing'), ['en'], { logger: silentLogger }), {
      localeDir: join(dir, 'missing'),
      before: 0,
      after: 0,
      removed: 0,
      removedBytes: 0,
    })
    writeFile(join(dir, 'en.lproj', 'Localizable.strings'), 'x')
    const result = pruneElectronLocales(dir, [], { logger: silentLogger })
    assert.equal(result.removed, 0)
    assert.equal(existsSync(join(dir, 'en.lproj')), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('thinMachOBinary thins a fat binary atomically and preserves permissions', () => {
  const dir = makeTempDir()
  try {
    const filePath = join(dir, 'libduckdb.dylib')
    writeFile(filePath, 'fat-binary-payload', 0o755)
    const calls = []
    let thinned = false
    const exec = (command, args) => {
      calls.push([command, args])
      if (command !== 'lipo') throw new Error(`unexpected command ${command}`)
      if (args[0] === '-archs') return thinned ? 'arm64\n' : 'x86_64 arm64\n'
      if (args[0] === '-thin') {
        const outIndex = args.indexOf('-output')
        writeFileSync(args[outIndex + 1], 'thin')
        thinned = true
        return ''
      }
      throw new Error(`unexpected lipo args ${args.join(' ')}`)
    }

    const result = thinMachOBinary(filePath, 'arm64', { arch: 3, exec, logger: silentLogger })
    assert.equal(result.status, 'thinned')
    assert.deepEqual(result.archsBefore, ['x86_64', 'arm64'])
    assert.deepEqual(result.archsAfter, ['arm64'])
    assert.equal(result.beforeBytes, 'fat-binary-payload'.length)
    assert.equal(result.afterBytes, 'thin'.length)
    assert.equal(readFileSync(filePath, 'utf8'), 'thin')
    if (process.platform !== 'win32') assert.equal(statSync(filePath).mode & 0o777, 0o755)
    assert.equal(calls.filter(([, args]) => args[0] === '-thin').length, 1)
    assert.deepEqual(readdirSync(dir), ['libduckdb.dylib'], 'no temp files left behind')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('thinMachOBinary is idempotent for thin binaries and skips missing slices', () => {
  const dir = makeTempDir()
  try {
    const filePath = join(dir, 'libduckdb.dylib')
    writeFile(filePath, 'arm64-only', 0o755)
    let thinCalls = 0
    const execThin = (command, args) => {
      assert.equal(command, 'lipo')
      if (args[0] === '-archs') return 'arm64\n'
      thinCalls += 1
      throw new Error('should not thin')
    }
    const alreadyThin = thinMachOBinary(filePath, 'arm64', { arch: 'arm64', exec: execThin, logger: silentLogger })
    assert.equal(alreadyThin.status, 'already-thin')
    assert.equal(thinCalls, 0)
    assert.equal(readFileSync(filePath, 'utf8'), 'arm64-only')

    const execNoSlice = (command, args) => {
      assert.equal(command, 'lipo')
      if (args[0] === '-archs') return 'x86_64 i386\n'
      throw new Error('should not thin')
    }
    const missingSlice = thinMachOBinary(filePath, 'arm64', { arch: 'arm64', exec: execNoSlice, logger: silentLogger })
    assert.equal(missingSlice.status, 'skipped-missing-slice')
    assert.equal(readFileSync(filePath, 'utf8'), 'arm64-only')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('thinMachOBinary degrades gracefully when lipo is missing or fails', () => {
  const dir = makeTempDir()
  try {
    const filePath = join(dir, 'libduckdb.dylib')
    writeFile(filePath, 'original-binary', 0o755)

    const missing = thinMachOBinary(filePath, 'arm64', {
      arch: 3,
      exec: () => { throw missingCommandError('lipo') },
      logger: silentLogger,
    })
    assert.equal(missing.status, 'skipped-missing-tool')
    assert.equal(missing.afterBytes, missing.beforeBytes)
    assert.equal(readFileSync(filePath, 'utf8'), 'original-binary')

    let archsCalls = 0
    const failing = thinMachOBinary(filePath, 'arm64', {
      arch: 3,
      exec: (command, args) => {
        assert.equal(command, 'lipo')
        if (args[0] === '-archs') {
          archsCalls += 1
          return 'x86_64 arm64\n'
        }
        throw new Error('lipo -thin boom')
      },
      logger: silentLogger,
    })
    assert.equal(failing.status, 'failed')
    assert.equal(archsCalls, 1)
    assert.equal(readFileSync(filePath, 'utf8'), 'original-binary')
    assert.deepEqual(readdirSync(dir), ['libduckdb.dylib'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stripAndAdhocSignMacBinary strips, re-signs ad-hoc, and restores on failures', () => {
  const dir = makeTempDir()
  try {
    const filePath = join(dir, 'libduckdb.dylib')
    writeFile(filePath, 'original-binary-content', 0o755)

    const commands = []
    const okExec = (command, args) => {
      commands.push([command, args])
      if (command === 'strip') {
        assert.deepEqual(args, ['-x', filePath])
        writeFileSync(filePath, 'short')
        return ''
      }
      if (command === 'codesign') {
        assert.deepEqual(args, ['--force', '--sign', '-', filePath])
        return ''
      }
      throw new Error(`unexpected command ${command}`)
    }
    const ok = stripAndAdhocSignMacBinary(filePath, { enabled: true, exec: okExec, logger: silentLogger })
    assert.equal(ok.status, 'stripped')
    assert.equal(ok.beforeBytes, 'original-binary-content'.length)
    assert.equal(ok.afterBytes, 'short'.length)
    assert.equal(ok.savedBytes, 'original-binary-content'.length - 'short'.length)
    assert.equal(readFileSync(filePath, 'utf8'), 'short')
    assert.deepEqual(commands.map(([command]) => command), ['strip', 'codesign'])
    assert.deepEqual(readdirSync(dir), ['libduckdb.dylib'], 'backup removed on success')

    // Missing strip tool must leave the original binary intact.
    writeFile(filePath, 'keep-me', 0o755)
    const missingStrip = stripAndAdhocSignMacBinary(filePath, {
      enabled: true,
      exec: () => { throw missingCommandError('strip') },
      logger: silentLogger,
    })
    assert.equal(missingStrip.status, 'skipped-missing-tool')
    assert.equal(readFileSync(filePath, 'utf8'), 'keep-me')
    assert.deepEqual(readdirSync(dir), ['libduckdb.dylib'])

    // codesign failure after strip must restore the original binary from backup.
    writeFile(filePath, 'restore-me', 0o755)
    const failedCodesign = stripAndAdhocSignMacBinary(filePath, {
      enabled: true,
      exec: (command) => {
        if (command === 'strip') {
          writeFileSync(filePath, 'stripped')
          return ''
        }
        throw new Error('codesign boom')
      },
      logger: silentLogger,
    })
    assert.equal(failedCodesign.status, 'restored-codesign-failed')
    assert.equal(failedCodesign.savedBytes, 0)
    assert.equal(readFileSync(filePath, 'utf8'), 'restore-me')
    assert.deepEqual(readdirSync(dir), ['libduckdb.dylib'])

    let called = false
    const disabled = stripAndAdhocSignMacBinary(filePath, {
      enabled: false,
      exec: () => { called = true; return '' },
      logger: silentLogger,
    })
    assert.equal(disabled.status, 'disabled')
    assert.equal(called, false)
    assert.equal(typeof MACOS_STRIP_LOCAL_SYMBOLS, 'boolean')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stripLinuxBinary strips unneeded symbols when available and warns/skips otherwise', () => {
  const dir = makeTempDir()
  try {
    const filePath = join(dir, 'libduckdb.so')
    writeFile(filePath, 'linux-original', 0o755)

    const calls = []
    const ok = stripLinuxBinary(filePath, {
      exec: (command, args) => {
        calls.push([command, args])
        writeFileSync(filePath, 'stripped')
        return ''
      },
      logger: silentLogger,
    })
    assert.equal(ok.status, 'stripped')
    assert.equal(ok.savedBytes, 'linux-original'.length - 'stripped'.length)
    assert.deepEqual(calls, [['strip', ['--strip-unneeded', filePath]]])

    writeFile(filePath, 'linux-keep', 0o755)
    const missing = stripLinuxBinary(filePath, {
      exec: () => { throw missingCommandError('strip') },
      logger: silentLogger,
    })
    assert.equal(missing.status, 'skipped-missing-tool')
    assert.equal(missing.savedBytes, 0)
    assert.equal(readFileSync(filePath, 'utf8'), 'linux-keep')

    const failed = stripLinuxBinary(filePath, {
      exec: () => { throw new Error('strip failed') },
      logger: silentLogger,
    })
    assert.equal(failed.status, 'failed')
    assert.equal(readFileSync(filePath, 'utf8'), 'linux-keep')

    const missingFile = stripLinuxBinary(join(dir, 'missing.so'), {
      exec: () => { throw new Error('should not run') },
      logger: silentLogger,
    })
    assert.equal(missingFile.status, 'missing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('findFilesByNames locates native binaries under unpacked @duckdb and tolerates symlink loops', () => {
  const dir = makeTempDir()
  try {
    const resourcesDir = join(dir, 'Resources')
    const dylib = join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@duckdb', 'node-bindings-darwin-arm64', 'libduckdb.dylib')
    const other = join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@duckdb', 'node-bindings-darwin-arm64', 'duckdb.node')
    writeFile(dylib, 'dylib')
    writeFile(other, 'node')
    assert.deepEqual(findDuckDbNativeFiles(resourcesDir, 'libduckdb.dylib'), [dylib])
    assert.deepEqual(findDuckDbNativeFiles(resourcesDir, ['libduckdb.dylib', 'duckdb.node']), [dylib, other].sort())
    assert.deepEqual(findDuckDbNativeFiles(resourcesDir, 'libduckdb.so'), [])

    if (process.platform !== 'win32') {
      const loopDir = join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@duckdb', 'loop')
      mkdirSync(loopDir, { recursive: true })
      writeFile(join(loopDir, 'libduckdb.dylib'), 'loop-dylib')
      // Symlink cycles must not recurse forever.
      const { symlinkSync } = require('node:fs')
      try { symlinkSync(loopDir, join(loopDir, 'self')) } catch { /* symlinks may be unavailable */ }
      const found = findFilesByNames(join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@duckdb'), ['libduckdb.dylib'])
      assert.equal(found.includes(join(loopDir, 'libduckdb.dylib')), true)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('afterPack on macOS prunes framework locales, thins dylib, and strips/re-signs', async () => {
  const dir = makeTempDir()
  try {
    const appOutDir = join(dir, 'mac-arm64')
    const resourcesDir = join(appOutDir, 'DuckMap.app', 'Contents', 'Resources')
    const frameworkResources = join(
      appOutDir,
      'DuckMap.app',
      'Contents',
      'Frameworks',
      'Electron Framework.framework',
      'Versions',
      'A',
      'Resources',
    )
    const dylib = join(
      resourcesDir,
      'app.asar.unpacked',
      'node_modules',
      '@duckdb',
      'node-bindings-darwin-arm64',
      'libduckdb.dylib',
    )
    writeFile(dylib, 'fat-binary', 0o755)
    for (const name of ['en.lproj', 'en_GB.lproj', 'zh_CN.lproj', 'zh_TW.lproj', 'fr.lproj']) {
      writeFile(join(resourcesDir, name, 'Localizable.strings'), `app-${name}`)
    }
    for (const name of ['en.lproj', 'en_FEMININE.lproj', 'zh_CN.lproj', 'zh_TW.lproj', 'de.lproj']) {
      writeFile(join(frameworkResources, name, 'Localizable.strings'), `framework-${name}-payload`)
    }

    const calls = []
    let thinned = false
    const exec = (command, args) => {
      calls.push([command, args])
      if (command === 'lipo') {
        if (args[0] === '-archs') return thinned ? 'arm64\n' : 'x86_64 arm64\n'
        if (args[0] === '-thin') {
          writeFileSync(args[args.indexOf('-output') + 1], 'thinned-payload')
          thinned = true
          return ''
        }
      }
      if (command === 'strip' && args[0] === '-x') {
        writeFileSync(dylib, 'stripped')
        return ''
      }
      if (command === 'codesign') return ''
      throw new Error(`unexpected command ${command} ${args.join(' ')}`)
    }

    const context = {
      electronPlatformName: 'darwin',
      arch: 3,
      appOutDir,
      packager: {
        appInfo: { productFilename: 'DuckMap' },
        platformSpecificBuildOptions: { electronLanguages: ['en', 'en_GB', 'zh_CN', 'zh_TW'] },
        config: {},
        getResourcesDir: (out) => join(out, 'DuckMap.app', 'Contents', 'Resources'),
      },
    }

    const summary = await afterPack(context, { exec, logger: silentLogger })
    assert.equal(summary.platform, 'darwin')
    assert.equal(summary.arch, 3)
    assert.equal(summary.macArch, 'arm64')
    assert.equal(summary.locales.length, 2)
    assert.equal(summary.locales[0].before, 5)
    assert.equal(summary.locales[0].after, 4)
    assert.equal(summary.locales[0].removed, 1)
    assert.equal(summary.locales[1].before, 5)
    assert.equal(summary.locales[1].after, 4)
    assert.equal(summary.locales[1].removed, 1)
    assert.equal(existsSync(join(resourcesDir, 'fr.lproj')), false)
    assert.equal(existsSync(join(frameworkResources, 'de.lproj')), false)
    assert.equal(existsSync(join(frameworkResources, 'en_FEMININE.lproj')), true)

    assert.equal(summary.native.length, 1)
    assert.equal(summary.native[0].thin.status, 'thinned')
    assert.equal(summary.native[0].thin.targetArch, 'arm64')
    assert.equal(summary.native[0].strip.status, 'stripped')
    assert.equal(readFileSync(dylib, 'utf8'), 'stripped')
    assert.equal(calls.some(([command, args]) => command === 'strip' && args[0] === '-x'), true)
    assert.equal(calls.some(([command]) => command === 'codesign'), true)
    assert.deepEqual(readdirSync(dirname(dylib)).sort(), ['libduckdb.dylib'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('afterPack on macOS maps x64 arch and respects macosStripLocalSymbols=false', async () => {
  const dir = makeTempDir()
  try {
    const appOutDir = join(dir, 'mac-x64')
    const resourcesDir = join(appOutDir, 'DuckMap.app', 'Contents', 'Resources')
    const dylib = join(
      resourcesDir,
      'app.asar.unpacked',
      'node_modules',
      '@duckdb',
      'node-bindings-darwin-x64',
      'libduckdb.dylib',
    )
    writeFile(dylib, 'x64-fat', 0o755)
    const calls = []
    let thinned = false
    const exec = (command, args) => {
      calls.push([command, args])
      if (command === 'lipo') {
        if (args[0] === '-archs') return thinned ? 'x86_64\n' : 'x86_64 arm64\n'
        if (args[0] === '-thin') {
          assert.equal(args[1], 'x86_64')
          writeFileSync(args[args.indexOf('-output') + 1], 'x64-thin')
          thinned = true
          return ''
        }
      }
      throw new Error(`unexpected command ${command}`)
    }
    const context = {
      electronPlatformName: 'darwin',
      arch: 'x64',
      appOutDir,
      packager: {
        appInfo: { productFilename: 'DuckMap' },
        config: { electronLanguages: ['en'] },
        getResourcesDir: (out) => join(out, 'DuckMap.app', 'Contents', 'Resources'),
      },
    }
    const summary = await afterPack(context, { exec, logger: silentLogger, macosStripLocalSymbols: false })
    assert.equal(summary.macArch, 'x86_64')
    assert.equal(summary.native.length, 1)
    assert.equal(summary.native[0].thin.status, 'thinned')
    assert.equal(summary.native[0].thin.targetArch, 'x86_64')
    assert.deepEqual(summary.native[0].thin.archsAfter, ['x86_64'])
    assert.equal(summary.native[0].strip.status, 'disabled')
    assert.equal(calls.some(([command]) => command === 'strip'), false)
    assert.equal(readFileSync(dylib, 'utf8'), 'x64-thin')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('afterPack on Linux strips libduckdb.so and duckdb.node, and win32 is a no-op', async () => {
  const dir = makeTempDir()
  try {
    const appOutDir = join(dir, 'linux-x64')
    const resourcesDir = join(appOutDir, 'resources')
    const duckdbDir = join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@duckdb', 'node-bindings-linux-x64')
    const libPath = join(duckdbDir, 'libduckdb.so')
    const nodePath = join(duckdbDir, 'duckdb.node')
    writeFile(libPath, 'lib-original')
    writeFile(nodePath, 'node-original')

    const calls = []
    const exec = (command, args) => {
      calls.push([command, args])
      assert.equal(command, 'strip')
      assert.equal(args[0], '--strip-unneeded')
      writeFileSync(args[1], 'stripped')
      return ''
    }
    const linuxSummary = await afterPack(
      { electronPlatformName: 'linux', arch: 'x64', appOutDir },
      { exec, logger: silentLogger },
    )
    assert.equal(linuxSummary.platform, 'linux')
    assert.equal(linuxSummary.native.length, 2)
    assert.deepEqual(linuxSummary.native.map((entry) => entry.status), ['stripped', 'stripped'])
    assert.deepEqual(calls.map(([, args]) => args[1]).sort(), [libPath, nodePath].sort())
    assert.equal(readFileSync(libPath, 'utf8'), 'stripped')
    assert.equal(readFileSync(nodePath, 'utf8'), 'stripped')

    const linuxMissingToolSummary = await afterPack(
      { electronPlatformName: 'linux', arch: 'x64', appOutDir },
      { exec: () => { throw missingCommandError('strip') }, logger: silentLogger },
    )
    assert.deepEqual(linuxMissingToolSummary.native.map((entry) => entry.status), [
      'skipped-missing-tool',
      'skipped-missing-tool',
    ])

    let winExecCalled = false
    const winSummary = await afterPack(
      { electronPlatformName: 'win32', arch: 'x64', appOutDir },
      {
        exec: () => { winExecCalled = true; return '' },
        logger: silentLogger,
      },
    )
    assert.equal(winSummary.platform, 'win32')
    assert.deepEqual(winSummary.native, [])
    assert.deepEqual(winSummary.locales, [])
    assert.equal(winExecCalled, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('afterPack does not fail when native binaries are absent', async () => {
  const dir = makeTempDir()
  try {
    const linuxSummary = await afterPack(
      { electronPlatformName: 'linux', arch: 'x64', appOutDir: join(dir, 'empty-linux') },
      { exec: () => { throw new Error('should not run') }, logger: silentLogger },
    )
    assert.deepEqual(linuxSummary.native, [])

    const macSummary = await afterPack(
      {
        electronPlatformName: 'darwin',
        arch: 3,
        appOutDir: join(dir, 'empty-mac'),
        packager: {
          appInfo: { productFilename: 'DuckMap' },
          config: { electronLanguages: ['en'] },
          getResourcesDir: (out) => join(out, 'DuckMap.app', 'Contents', 'Resources'),
        },
      },
      { exec: () => { throw new Error('should not run') }, logger: silentLogger },
    )
    assert.deepEqual(macSummary.native, [])
    assert.equal(macSummary.macArch, 'arm64')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveWantedMacLocales reads platform-specific or root electronLanguages', () => {
  assert.deepEqual(
    resolveWantedMacLocales({ packager: { platformSpecificBuildOptions: { electronLanguages: ['en', 'zh-CN'] } } }),
    ['en', 'zh-CN'],
  )
  assert.deepEqual(resolveWantedMacLocales({ packager: { config: { electronLanguages: ['en'] } } }), ['en'])
  assert.deepEqual(resolveWantedMacLocales({ packager: { config: { electronLanguages: 'en' } } }), ['en'])
  assert.deepEqual(resolveWantedMacLocales({}), [])
})
