/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildCliWrapperContent,
  buildDesktopWindowChromeOptions,
  createDesktopPreloadApi,
  DESKTOP_IPC_CHANNELS,
  DesktopDaemonHost,
  extractSupportedProjectPath,
  getDesktopTitleBarOverlayColors,
  installDesktopCli,
  isAllowedWorkbenchUrl,
  resolveCliInstallTarget,
  resolveDesktopChromeMode,
  uninstallDesktopCli,
} from '../dist/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, '..')

function createMockProcess(pid = 4242) {
  const emitter = new EventEmitter()
  const sent = []
  let killed = false
  return {
    pid,
    sent,
    get killed() { return killed },
    postMessage(msg) { sent.push(msg) },
    kill() {
      killed = true
      emitter.emit('exit', 1)
      return true
    },
    emitMessage(msg) { emitter.emit('message', msg) },
    emitExit(code = 0) { emitter.emit('exit', code) },
    on(event, listener) { emitter.on(event, listener) },
  }
}

test('resolveCliInstallTarget uses fixed ~/.local/bin/duckmap on POSIX and LocalAppData on Windows', () => {
  const macMissing = resolveCliInstallTarget('darwin', { PATH: '/usr/bin:/bin' }, '/Users/alice')
  assert.equal(macMissing.wrapperPath, '/Users/alice/.local/bin/duckmap')
  assert.equal(macMissing.inPath, false)
  assert.match(macMissing.pathHint ?? '', /\.local\/bin/)

  const macPresent = resolveCliInstallTarget('darwin', { PATH: '/Users/alice/.local/bin:/usr/bin' }, '/Users/alice')
  assert.equal(macPresent.inPath, true)
  assert.equal(macPresent.pathHint, undefined)

  const win = resolveCliInstallTarget('win32', { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local', PATH: 'C:\\Windows' }, 'C:\\Users\\Alice')
  assert.ok(win.wrapperPath.endsWith('DuckMap/bin/duckmap.cmd') || win.wrapperPath.endsWith('DuckMap\\bin\\duckmap.cmd'))
  assert.equal(win.inPath, false)
})

test('buildCliWrapperContent runs ELECTRON_RUN_AS_NODE=1 and escapes spaces/quotes', () => {
  const posix = buildCliWrapperContent({
    platform: 'darwin',
    electronBinaryPath: "/Applications/DuckMap's App.app/Contents/MacOS/DuckMap",
    cliScriptPath: '/Applications/DuckMap App/duckmap-cli.js',
  })
  assert.match(posix, /^#!\/usr\/bin\/env sh\n/)
  assert.match(posix, /ELECTRON_RUN_AS_NODE=1 exec '/)
  assert.match(posix, /DuckMap'\\''s App\.app/)
  assert.match(posix, /"\$@"\n$/)

  const win = buildCliWrapperContent({
    platform: 'win32',
    electronBinaryPath: 'C:\\Program Files\\DuckMap\\DuckMap.exe',
    cliScriptPath: 'C:\\Program Files\\DuckMap\\resources\\duckmap-cli.js',
  })
  assert.match(win, /@echo off\r\n/)
  assert.match(win, /set "ELECTRON_RUN_AS_NODE=1"/)
  assert.match(win, /%\*\r\n$/)
})

test('installDesktopCli writes atomically with 0755 on POSIX and uninstallDesktopCli removes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckmap-desktop-cli-'))
  try {
    const cli = join(dir, 'duckmap-cli.js')
    writeFileSync(cli, 'console.log("ok")\n', 'utf8')
    const home = join(dir, 'home')

    const missing = await installDesktopCli({
      electronBinaryPath: '/bin/echo',
      cliScriptPath: join(dir, 'missing.js'),
      platform: 'darwin',
      home,
    })
    assert.equal(missing.ok, false)

    const installed = await installDesktopCli({
      electronBinaryPath: '/bin/echo',
      cliScriptPath: cli,
      platform: process.platform,
      env: process.platform === 'win32'
        ? { LOCALAPPDATA: join(home, 'AppData', 'Local'), PATH: `${join(home, 'AppData', 'Local', 'DuckMap', 'bin')};C:\\Windows` }
        : { PATH: `${join(home, '.local', 'bin')}:/usr/bin` },
      home,
    })
    assert.equal(installed.ok, true)
    assert.equal(installed.target.inPath, true)
    assert.equal(existsSync(installed.installedPath), true)
    if (process.platform !== 'win32') {
      const mode = statSync(installed.installedPath).mode & 0o777
      assert.equal(mode, 0o755)
    }

    const removed = await uninstallDesktopCli({
      platform: process.platform,
      env: process.platform === 'win32' ? { LOCALAPPDATA: join(home, 'AppData', 'Local') } : undefined,
      home,
    })
    assert.equal(removed.ok, true)
    assert.equal(removed.removed, true)
    assert.equal(existsSync(installed.installedPath), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isAllowedWorkbenchUrl enforces loopback origin and optional port match', () => {
  assert.equal(isAllowedWorkbenchUrl('http://127.0.0.1:18920/?session=s1', 18920), true)
  assert.equal(isAllowedWorkbenchUrl('http://localhost:18920/', 18920), true)
  assert.equal(isAllowedWorkbenchUrl('http://127.0.0.1:18921/', 18920), false)
  assert.equal(isAllowedWorkbenchUrl('https://127.0.0.1:18920/', 18920), false)
  assert.equal(isAllowedWorkbenchUrl('https://example.com/', 18920), false)
  assert.equal(isAllowedWorkbenchUrl('file:///etc/passwd', 18920), false)
  assert.equal(isAllowedWorkbenchUrl('not-a-url', 18920), false)
})

test('extractSupportedProjectPath filters supported extensions and ignores flags', () => {
  assert.equal(extractSupportedProjectPath(['--flag', '/data/city.dmap']), '/data/city.dmap')
  assert.equal(extractSupportedProjectPath(['/data/pack.DMAPKG']), '/data/pack.DMAPKG')
  assert.equal(extractSupportedProjectPath(['/data/legacy.rgispkg']), '/data/legacy.rgispkg')
  assert.equal(extractSupportedProjectPath(['--session', '/data/notes.txt']), null)
})

test('DesktopDaemonHost reuses a compatible healthy daemon without spawning or killing it', async () => {
  let forks = 0
  const host = new DesktopDaemonHost({
    expectedVersion: '0.4.1',
    dataDir: '/tmp/duckmap-test-reuse',
    entryPath: '/tmp/daemon-entry.js',
    readDiscovery: async () => ({
      version: '0.4.1',
      instanceId: 'inst-1',
      pid: 999,
      port: 18925,
      token: 'tok',
      startedAt: Date.now(),
    }),
    probe: async () => true,
    forkProcess: () => {
      forks += 1
      return createMockProcess()
    },
  })

  const status = await host.ensureStarted()
  assert.equal(status.mode, 'reused')
  assert.equal(status.port, 18925)
  assert.equal(forks, 0)
  await host.stop()
  assert.equal(host.getStatus(), null)
})

test('DesktopDaemonHost spawns managed daemon, restarts once on crash, and shuts down cleanly', async () => {
  const procs = []
  const host = new DesktopDaemonHost({
    expectedVersion: '0.4.1',
    dataDir: '/tmp/duckmap-test-managed',
    entryPath: '/tmp/daemon-entry.js',
    readDiscovery: async () => ({
      version: '0.4.0', // version mismatch forces managed spawn
      instanceId: 'old',
      pid: 123,
      port: 18920,
      token: 'tok',
      startedAt: Date.now(),
    }),
    probe: async () => true,
    maxAutoRestarts: 1,
    forkProcess: () => {
      const p = createMockProcess(5000 + procs.length)
      procs.push(p)
      queueMicrotask(() => {
        p.emitMessage({
          type: 'ready',
          port: 18930 + procs.length,
          url: `http://127.0.0.1:${18930 + procs.length}/`,
          instanceId: `inst-${procs.length}`,
          version: '0.4.1',
          pid: p.pid,
        })
      })
      return p
    },
  })

  const started = await host.ensureStarted()
  assert.equal(started.mode, 'managed')
  assert.equal(procs.length, 1)

  // Simulate unexpected crash -> triggers single auto-restart
  procs[0].emitExit(137)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(procs.length, 2)
  assert.equal(host.getStatus()?.restarts, 1)

  // Graceful stop sends shutdown IPC and waits for exit
  const stopPromise = host.stop()
  assert.deepEqual(procs[1].sent, [{ type: 'shutdown' }])
  procs[1].emitExit(0)
  await stopPromise
  assert.equal(host.getStatus(), null)
})

test('electron-builder.yml configures simultaneous macOS/Windows/Linux targets, asarUnpack, and file associations', () => {
  const yml = readFileSync(join(PKG_ROOT, 'electron-builder.yml'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(yml, /appId:\s*app\.duckmap\.desktop/)
  assert.match(yml, /@duckdb/)
  assert.match(yml, /packages\/adapter-desktop\/dist-renderer/)
  assert.doesNotMatch(yml, /packages\/web-ui\/dist-spa/)
  assert.match(yml, /packages\/adapter-mcp\/dist/)
  assert.match(yml, /ext:\s*dmap/)
  assert.match(yml, /ext:\s*dmapkg/)
  assert.match(yml, /ext:\s*rgispkg/)
  assert.match(yml, /-\s*dmg/)
  assert.match(yml, /-\s*nsis/)
  assert.match(yml, /-\s*AppImage/)
  assert.match(yml, /-\s*deb/)
  assert.match(yml, /skills\/\*\*\/\*/)
  assert.doesNotMatch(yml, /!\*\*\/\*\.md/)
  for (const pattern of [
    '!**/*.map',
    '!node_modules/**/*.ts',
    '!node_modules/**/*.cts',
    '!node_modules/**/*.mts',
    '!node_modules/**/*.tsbuildinfo',
    '!node_modules/ol/**/*',
    '!node_modules/geotiff/**/*',
    '!node_modules/zarrita/**/*',
    '!node_modules/numcodecs/**/*',
  ]) {
    assert.equal(yml.includes(`- "${pattern}"`), true, `static config must exclude ${pattern}`)
  }
  assert.match(yml, /^electronLanguages:\n  - en\n  - en_GB\n  - zh_CN\n  - zh_TW$/m)
  const winSection = yml.slice(yml.indexOf('\nwin:'), yml.indexOf('\nnsis:'))
  const linuxSection = yml.slice(yml.indexOf('\nlinux:'))
  const pakLanguages = 'electronLanguages:\n    - en-US\n    - en-GB\n    - zh-CN\n    - zh-TW'
  assert.equal(winSection.includes(pakLanguages), true, 'win.electronLanguages must use Chromium .pak locale names')
  assert.equal(linuxSection.includes(pakLanguages), true, 'linux.electronLanguages must use Chromium .pak locale names')
})

test('DESKTOP_IPC_CHANNELS and createDesktopPreloadApi expose workspace and runtime IPC channels', async () => {
  const invoked = []
  const api = createDesktopPreloadApi({
    invoke: async (channel, ...args) => {
      invoked.push([channel, args])
      return { ok: true }
    },
  })
  await api.getInfo()
  await api.installCli()
  await api.uninstallCli()
  await api.openExternal('https://www.duckmap.app')
  await api.getWorkspacePrefs()
  await api.pickWorkspaceDir({ defaultPath: '/tmp/work' })
  await api.setWorkspaceDir({ dir: '/tmp/work', remember: true })

  assert.deepEqual(invoked, [
    [DESKTOP_IPC_CHANNELS.getInfo, []],
    [DESKTOP_IPC_CHANNELS.installCli, []],
    [DESKTOP_IPC_CHANNELS.uninstallCli, []],
    [DESKTOP_IPC_CHANNELS.openExternal, ['https://www.duckmap.app']],
    [DESKTOP_IPC_CHANNELS.getWorkspacePrefs, []],
    [DESKTOP_IPC_CHANNELS.pickWorkspaceDir, [{ defaultPath: '/tmp/work' }]],
    [DESKTOP_IPC_CHANNELS.setWorkspaceDir, [{ dir: '/tmp/work', remember: true }]],
  ])
})

test('pack-desktop.mjs uses esbuild JS API (no execFileSync), compiles preload.cjs from preload.js, and stages dist/cli.js in asarUnpack', () => {
  const repoRoot = resolve(PKG_ROOT, '../..')
  const scriptPath = join(repoRoot, 'scripts', 'pack-desktop.mjs')
  const scriptSrc = readFileSync(scriptPath, 'utf8')
  assert.doesNotMatch(scriptSrc, /execFileSync/)
  assert.doesNotMatch(scriptSrc, /findEsbuild/)
  assert.doesNotMatch(scriptSrc, /const preloadCjs =/)
  assert.match(scriptSrc, /createRequire/)
  assert.match(scriptSrc, /esbuild\.build/)

  const winWorkflow = readFileSync(join(repoRoot, '.github', 'workflows', 'desktop-build-windows.yml'), 'utf8')
  assert.doesNotMatch(winWorkflow, /--filter @duckmap\/web-ui/)
  assert.match(winWorkflow, /pnpm --filter @duckmap\/adapter-desktop\.\.\. build/)
  assert.match(winWorkflow, /pnpm --filter @duckmap\/adapter-desktop\.\.\. typecheck/)

  const tmpStage = mkdtempSync(join(realpathSync(tmpdir()), 'duckmap-desktop-stage-test-'))
  try {
    execFileSync(process.execPath, [scriptPath, '--stage-dir', tmpStage], {
      cwd: repoRoot,
      stdio: 'pipe',
    })
    const cliPath = join(tmpStage, 'dist', 'cli.js')
    const duckmapCliPath = join(tmpStage, 'dist', 'duckmap-cli.js')
    const preloadPath = join(tmpStage, 'dist', 'preload.cjs')
    const builderYmlPath = join(tmpStage, 'electron-builder.yml')
    const afterPackPath = join(tmpStage, 'after-pack.cjs')
    const zstdWasmPath = join(tmpStage, 'dist', 'zstd.wasm')

    assert.equal(existsSync(cliPath), true, 'staged dist/cli.js must exist')
    assert.equal(existsSync(duckmapCliPath), true, 'staged dist/duckmap-cli.js must exist')
    assert.equal(existsSync(preloadPath), true, 'staged dist/preload.cjs must exist')
    assert.equal(existsSync(afterPackPath), true, 'staged after-pack.cjs must exist')
    assert.equal(existsSync(zstdWasmPath), true, 'staged dist/zstd.wasm must exist')
    assert.ok(statSync(zstdWasmPath).size > 0, 'staged zstd.wasm must be non-empty')
    const afterPackSource = readFileSync(afterPackPath, 'utf8')
    assert.match(afterPackSource, /module\.exports\s*=\s*\{/)
    assert.match(afterPackSource, /\bafterPack,/)

    const preloadContent = readFileSync(preloadPath, 'utf8')
    assert.match(preloadContent, /duckmap:desktop:get-workspace-prefs/)
    assert.match(preloadContent, /duckmap:desktop:pick-workspace-dir/)
    assert.match(preloadContent, /duckmap:desktop:set-workspace-dir/)

    const builderYml = readFileSync(builderYmlPath, 'utf8')
    assert.match(builderYml, /afterPack:\s*\.\/after-pack\.cjs/)
    assert.match(builderYml, /"dist\/cli\.js"/)
    assert.match(builderYml, /"dist\/duckmap-cli\.js"/)
    assert.match(builderYml, /"dist\/zstd\.wasm"/)
    assert.match(builderYml, /skills\/\*\*\/\*/)
    assert.doesNotMatch(builderYml, /!\*\*\/\*\.md/)
    for (const pattern of [
      '!**/*.map',
      '!node_modules/**/*.ts',
      '!node_modules/**/*.cts',
      '!node_modules/**/*.mts',
      '!node_modules/**/*.tsbuildinfo',
      '!node_modules/ol/**/*',
      '!node_modules/geotiff/**/*',
      '!node_modules/zarrita/**/*',
      '!node_modules/numcodecs/**/*',
    ]) {
      assert.equal(builderYml.includes(`- "${pattern}"`), true, `generated config must exclude ${pattern}`)
    }
    assert.match(builderYml, /^electronLanguages:\n  - en\n  - en_GB\n  - zh_CN\n  - zh_TW$/m)
    const stagedWinSection = builderYml.slice(builderYml.indexOf('\nwin:'), builderYml.indexOf('\nnsis:'))
    const stagedLinuxSection = builderYml.slice(builderYml.indexOf('\nlinux:'))
    const stagedPakLanguages = 'electronLanguages:\n    - en-US\n    - en-GB\n    - zh-CN\n    - zh-TW'
    assert.equal(stagedWinSection.includes(stagedPakLanguages), true)
    assert.equal(stagedLinuxSection.includes(stagedPakLanguages), true)

    const stagedPkg = JSON.parse(readFileSync(join(tmpStage, 'package.json'), 'utf8'))
    assert.deepEqual(
      Object.keys(stagedPkg.dependencies ?? {}),
      ['@duckdb/node-api'],
      'staged package.json must declare only external native runtime dependencies',
    )
    assert.doesNotMatch(readFileSync(join(tmpStage, 'package.json'), 'utf8'), /workspace:/)

    // Pure-JS dependencies are inlined; staged ESM bundles may import only Node builtins,
    // Electron (main/daemon only), and unpacked native @duckdb packages.
    for (const bundleName of ['main.js', 'daemon-entry.js', 'cli.js', 'duckmap-cli.js', 'geo-worker.js']) {
      const bundleSource = readFileSync(join(tmpStage, 'dist', bundleName), 'utf8')
      assert.match(bundleSource, /createRequire as __dmCreateRequire/, `${bundleName} must define CJS require for bundled deps`)
      assert.match(bundleSource, /const __dirname = __dmDirname/, `${bundleName} must define __dirname for runtime asset lookups`)
      const specifiers = [...bundleSource.matchAll(/^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm)].map((match) => match[1])
      for (const specifier of specifiers) {
        assert.equal(
          isBuiltin(specifier) || specifier.startsWith('node:') || specifier === 'electron' || specifier.startsWith('@duckdb/'),
          true,
          `${bundleName} must not leave pure-JS package external: ${specifier}`,
        )
      }
      for (const forbidden of ['flatgeobuf', '@bokuweb/zstd-wasm', 'pg', 'hyparquet', 'duckdb', 'zarrita', 'geotiff']) {
        assert.equal(specifiers.includes(forbidden), false, `${bundleName} must inline ${forbidden}`)
      }
    }

    // Verify unpacked runtime simulation (flat @duckdb/* packages in node_modules, matching app.asar.unpacked).
    // Resolve real physical package directories via createRequire + realpathSync instead of symlinking
    // packages/core/node_modules/@duckdb directly: on Windows NTFS, a junction pointing to a directory
    // that itself contains pnpm relative symlinks / nested junctions fails ESM package.json resolution.
    const corePkgJson = join(repoRoot, 'packages', 'core', 'package.json')
    const coreRequire = createRequire(corePkgJson)
    let nodeApiRealDir = null
    try {
      nodeApiRealDir = realpathSync(dirname(coreRequire.resolve('@duckdb/node-api/package.json')))
    } catch {
      nodeApiRealDir = null
    }
    assert.ok(nodeApiRealDir, '@duckdb/node-api must be resolvable from packages/core')

    const stageDuckdbScope = join(tmpStage, 'node_modules', '@duckdb')
    mkdirSync(stageDuckdbScope, { recursive: true })
    symlinkSync(nodeApiRealDir, join(stageDuckdbScope, 'node-api'), 'junction')

    const apiRequire = createRequire(join(nodeApiRealDir, 'package.json'))
    const nodeBindingsRealDir = realpathSync(dirname(apiRequire.resolve('@duckdb/node-bindings/package.json')))
    symlinkSync(nodeBindingsRealDir, join(stageDuckdbScope, 'node-bindings'), 'junction')

    const bindingsRequire = createRequire(join(nodeBindingsRealDir, 'package.json'))
    const nativePkgNames = [
      `@duckdb/node-bindings-${process.platform}-${process.arch}`,
      ...(process.platform === 'linux' ? [`@duckdb/node-bindings-${process.platform}-${process.arch}-musl`] : []),
    ]
    for (const pkgName of nativePkgNames) {
      try {
        const nativeRealDir = realpathSync(dirname(bindingsRequire.resolve(`${pkgName}/package.json`)))
        const shortName = pkgName.slice('@duckdb/'.length)
        symlinkSync(nativeRealDir, join(stageDuckdbScope, shortName), 'junction')
      } catch {
        // Optional platform-specific binding (e.g. musl on glibc Linux)
      }
    }

    assert.equal(
      existsSync(join(stageDuckdbScope, 'node-api', 'package.json')),
      true,
      'simulated unpacked node_modules/@duckdb/node-api/package.json must be readable',
    )

    const cliHelpRes = spawnSync(process.execPath, [cliPath, '--help'], {
      cwd: tmpStage,
      encoding: 'utf8',
    })
    assert.equal(cliHelpRes.status, 0, cliHelpRes.stderr)
    const cliHelp = `${cliHelpRes.stdout ?? ''}${cliHelpRes.stderr ?? ''}`
    assert.match(cliHelp, /duckmap-mcp/)
    assert.match(cliHelp, /--profile full\|lite/)

    const passthroughRes = spawnSync(process.execPath, [duckmapCliPath, 'mcp', '--help'], {
      cwd: tmpStage,
      encoding: 'utf8',
    })
    assert.equal(passthroughRes.status, 0, passthroughRes.stderr)
    const passthroughHelp = `${passthroughRes.stdout ?? ''}${passthroughRes.stderr ?? ''}`
    assert.match(passthroughHelp, /duckmap-mcp/)
    assert.match(passthroughHelp, /--profile full\|lite/)
  } finally {
    rmSync(tmpStage, { recursive: true, force: true })
  }
})

test('resolveDesktopChromeMode and buildDesktopWindowChromeOptions support isolated rollback modes', () => {
  assert.equal(resolveDesktopChromeMode({}), 'islands')
  assert.equal(resolveDesktopChromeMode({ DUCKMAP_DESKTOP_CHROME: 'unified' }), 'unified')
  assert.equal(resolveDesktopChromeMode({ DUCKMAP_DESKTOP_CHROME: 'native' }), 'native')
  assert.equal(resolveDesktopChromeMode({ DUCKMAP_DESKTOP_CHROME: 'NATIVE' }), 'native')
  assert.equal(resolveDesktopChromeMode({ DUCKMAP_DESKTOP_CHROME: 'unknown' }), 'islands')

  const macIslands = buildDesktopWindowChromeOptions({ platform: 'darwin', mode: 'islands', theme: 'dark' })
  assert.equal(macIslands.titleBarStyle, 'hiddenInset')
  assert.deepEqual(macIslands.trafficLightPosition, { x: 23, y: 23 })
  assert.equal(macIslands.backgroundColor, '#050607')

  const macUnified = buildDesktopWindowChromeOptions({ platform: 'darwin', mode: 'unified', theme: 'light' })
  assert.equal(macUnified.titleBarStyle, 'hiddenInset')
  assert.deepEqual(macUnified.trafficLightPosition, { x: 14, y: 16 })
  assert.equal(macUnified.backgroundColor, '#f4f6f9')

  const macNative = buildDesktopWindowChromeOptions({ platform: 'darwin', mode: 'native', theme: 'dark' })
  assert.equal(macNative.titleBarStyle, undefined)
  assert.equal(macNative.trafficLightPosition, undefined)

  const winIslands = buildDesktopWindowChromeOptions({ platform: 'win32', mode: 'islands', theme: 'dark' })
  assert.equal(winIslands.titleBarStyle, 'hidden')
  assert.equal(winIslands.autoHideMenuBar, true)
  assert.deepEqual(winIslands.titleBarOverlay, getDesktopTitleBarOverlayColors('dark', 'islands'))

  const linuxUnified = buildDesktopWindowChromeOptions({ platform: 'linux', mode: 'unified', theme: 'light' })
  assert.equal(linuxUnified.titleBarStyle, 'hidden')
  assert.deepEqual(linuxUnified.titleBarOverlay, getDesktopTitleBarOverlayColors('light', 'unified'))
})

test('createDesktopPreloadApi wires chrome IPC channels and listener cleanup', async () => {
  const calls = []
  const listeners = new Map()
  const ipcRenderer = {
    invoke: async (channel, ...args) => {
      calls.push([channel, ...args])
      return { ok: true }
    },
    on: (channel, listener) => listeners.set(channel, listener),
    removeListener: (channel, listener) => {
      if (listeners.get(channel) === listener) listeners.delete(channel)
    },
  }
  const api = createDesktopPreloadApi(ipcRenderer)
  await api.getChromeState()
  await api.setChromeTheme('light')
  assert.deepEqual(calls, [
    [DESKTOP_IPC_CHANNELS.getChromeState],
    [DESKTOP_IPC_CHANNELS.setChromeTheme, 'light'],
  ])
  const seen = []
  const off = api.onChromeStateChange((payload) => seen.push(payload))
  listeners.get(DESKTOP_IPC_CHANNELS.chromeStateEvent)?.({}, { mode: 'islands', platform: 'darwin', isFullscreen: true })
  assert.deepEqual(seen, [{ mode: 'islands', platform: 'darwin', isFullscreen: true }])
  off()
  assert.equal(listeners.has(DESKTOP_IPC_CHANNELS.chromeStateEvent), false)
})
