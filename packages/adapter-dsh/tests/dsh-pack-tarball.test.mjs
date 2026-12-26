/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 端到端独立发布包冒烟测试（dsh-duckmap-0.4.1.tgz）：
 * 1. 调用 scripts/pack-dsh-plugin.mjs 在隔离临时目录打包并解包验证：
 *    - package.json: name === 'dsh-duckmap'、version === '0.4.1'、零 workspace:*、零 @duckmap/*；
 *    - 严格白名单：精确 25 文件、assets/ 精确 12 文件、0 .cjs、0 .map、无 src/tests/mcp-bundle/；
 *    - cordis.patch.yml 仅声明 dsh-duckmap；
 *    - 客户端 8-chunk 与 12 资产通过 verifyDshBundle（含 8/8 VM 冒烟）；
 *    - 零 node_modules 隔离目录加载 dist/plugin.js 与 dist/index.js 暴露 name/inject/Config/apply；
 * 2. 真实第三方依赖隔离挂载测试（仅链接 package.json.dependencies 第三方包，零 @duckmap/*）：
 *    - 完整执行 mountDshDuckMapPlugin(mockCtx)，校验工具注册、技能注册、/webgis/gis.js 服务与幂等 dispose；
 * 3. 负向合规与白名单门禁测试（验证拦截 workspace:*、mcp-bundle/、.cjs、敏感词与弱化 Agent 表述）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  packDshPlugin,
  verifyDshTarball,
  verifyStagedDshPackage,
} from '../../../scripts/pack-dsh-plugin.mjs'
import {
  FIXED_ASSET_ALLOWLIST,
  verifyDshBundle,
} from '../scripts/verify-dsh-bundle.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const CORE_NODE_MODULES = join(REPO_ROOT, 'packages/core/node_modules')
const part = (...chunks) => chunks.join('')

test('pack-dsh-plugin.mjs produces a clean dsh-duckmap-0.4.1.tgz verified in isolated temp dir', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'duckmap-pack-dsh-out-'))
  const unpackDir = mkdtempSync(join(tmpdir(), 'duckmap-pack-dsh-unpack-'))
  try {
    const packed = packDshPlugin({
      outDir,
      verify: true,
    })

    assert.ok(packed.tgzPath.endsWith('dsh-duckmap-0.4.1.tgz'), `Unexpected tarball path: ${packed.tgzPath}`)
    assert.ok(existsSync(packed.tgzPath), 'Tarball file should exist')
    assert.ok(packed.verifyResult?.ok, `Built-in verification should pass: ${packed.verifyResult?.errors?.join('; ')}`)

    // 独立解包验证 tarball 内容
    execFileSync('tar', ['-xzf', packed.tgzPath, '-C', unpackDir], { stdio: 'pipe' })
    const pkgDir = join(unpackDir, 'package')
    assert.ok(existsSync(pkgDir), 'Unpacked tarball must contain package/ directory')

    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    assert.equal(pkg.name, 'dsh-duckmap')
    assert.equal(pkg.version, '0.4.1')
    assert.equal(pkg.main, './dist/plugin.js')
    assert.equal(pkg.module, './dist/plugin.js')
    assert.equal(pkg.types, './dist/plugin.d.ts')
    assert.equal(pkg.icon, './icon.png')
    assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
    assert.equal(pkg.exports?.['.']?.default, './dist/plugin.js')
    assert.equal(pkg.exports?.['./plugin']?.default, './dist/plugin.js')
    assert.equal(pkg.exports?.['./client']?.default, './lib/client.js')
    assert.ok(pkg.repository?.url?.includes('github.com/duckmap-ai/duckmap'))
    assert.ok(pkg.bugs?.url?.includes('github.com/duckmap-ai/duckmap/issues'))
    assert.ok(pkg.homepage?.includes('github.com/duckmap-ai/duckmap'))

    // 零 workspace:* 与零 @duckmap/* 依赖
    const rawPkg = readFileSync(join(pkgDir, 'package.json'), 'utf8')
    assert.equal(rawPkg.includes('workspace:'), false, 'package.json must not contain workspace:*')
    for (const depName of Object.keys(pkg.dependencies ?? {})) {
      assert.equal(depName.startsWith('@duckmap/'), false, `Unexpected @duckmap/* dep: ${depName}`)
    }

    // 精确 12 资产，无 .cjs，无 src/tests/mcp-bundle
    const assetFiles = readdirSync(join(pkgDir, 'assets')).sort()
    assert.deepEqual(assetFiles, [...FIXED_ASSET_ALLOWLIST].sort())
    assert.equal(existsSync(join(pkgDir, 'src')), false)
    assert.equal(existsSync(join(pkgDir, 'tests')), false)
    assert.equal(existsSync(join(pkgDir, 'mcp-bundle')), false)
    assert.equal(existsSync(join(pkgDir, 'README.md')), true)
    assert.equal(existsSync(join(pkgDir, 'README.zh-CN.md')), true)
    assert.equal(existsSync(join(pkgDir, 'LICENSE')), true)
    assert.equal(existsSync(join(pkgDir, 'icon.png')), true)
    assert.equal(existsSync(join(pkgDir, 'skills/gis-assistant/SKILL.md')), true)

    // cordis.patch.yml 仅含 dsh-duckmap
    const patchText = readFileSync(join(pkgDir, 'cordis.patch.yml'), 'utf8')
    assert.match(patchText, /^\s*-\s*id:\s*dsh-duckmap\s*$/m)
    assert.match(patchText, /^\s*name:\s*dsh-duckmap\s*$/m)

    // Client lib/client.js + 7 lazy chunks 通过 verifyDshBundle
    const bundleCheck = verifyDshBundle({
      packageRoot: pkgDir,
      libDir: join(pkgDir, 'lib'),
      assetsDir: join(pkgDir, 'assets'),
      pluginId: 'dsh-duckmap',
      allowExtraLibFiles: false,
      runVmSmoke: true,
    })
    assert.equal(bundleCheck.ok, true, `verifyDshBundle failed: ${bundleCheck.errors.join('; ')}`)
    assert.equal(bundleCheck.checkedBundles.length, 8)
    assert.equal(bundleCheck.checkedAssets.length, 12)

    // 外部 verifyDshTarball API 复核
    const reverify = verifyDshTarball(packed.tgzPath, {
      expectedName: 'dsh-duckmap',
      expectedVersion: '0.4.1',
      runHostLoadSmoke: true,
      runVmSmoke: true,
    })
    assert.equal(reverify.ok, true, `verifyDshTarball failed: ${reverify.errors.join('; ')}`)
    assert.equal(reverify.hostSmoke?.ok, true)
    assert.equal(reverify.hostSmoke?.summary?.pluginName, 'dsh-duckmap')
    assert.equal(reverify.hostSmoke?.summary?.hasApply, true)
    assert.equal(reverify.hostSmoke?.summary?.hasConfig, true)
    assert.equal(reverify.hostSmoke?.summary?.indexMatchesPlugin, true)

    // 真实第三方依赖（零 @duckmap/*、零 @deepseek-ai/*、零 react）隔离挂载冒烟
    const realNmDir = join(pkgDir, 'node_modules')
    mkdirSync(realNmDir, { recursive: true })
    for (const depName of Object.keys(pkg.dependencies ?? {})) {
      const srcDep = join(CORE_NODE_MODULES, depName)
      assert.ok(existsSync(srcDep), `Expected workspace third-party dep to exist for isolated runtime test: ${srcDep}`)
      const destDep = join(realNmDir, depName)
      mkdirSync(dirname(destDep), { recursive: true })
      symlinkSync(srcDep, destDep, 'dir')
    }
    assert.equal(existsSync(join(realNmDir, '@duckmap')), false, 'Isolated node_modules must NOT contain @duckmap/*')

    const expectedGisBytes = statSync(join(pkgDir, 'assets/gis.js')).size
    const mountScript = `
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const mod = await import(pathToFileURL(join(${JSON.stringify(pkgDir)}, 'dist/plugin.js')).href);
const registeredTools = [];
const registeredSkills = [];
let httpHandler = null;

const ctx = {
  get(name) {
    if (name === 'tools') return this.tools;
    if (name === 'skills') return this.skills;
    if (name === 'settings') return this.settings;
    return undefined;
  },
  tools: {
    register(t) { registeredTools.push(t.name); return () => {}; },
    guard() { return () => {}; },
  },
  skills: {
    register(s) { registeredSkills.push(s.name); return () => {}; },
  },
  settings: {
    installSection() { return () => {}; },
  },
  webServer: {
    register(opts) { httpHandler = opts.handler; return () => {}; },
  },
  logger: { info() {}, warn() {}, debug() {}, error() {} },
  on() { return () => {}; },
  effect() {},
};

const handle = mod.mountDshDuckMapPlugin(ctx, {}, { dataDir: join(${JSON.stringify(unpackDir)}, 'dsh-data') });

// 验证 /webgis/gis.js 从解包目录正确返回
const req = Object.assign(new EventEmitter(), {
  method: 'GET',
  url: '/webgis/gis.js',
  headers: { host: '127.0.0.1' },
});
const chunks = [];
const res = {
  statusCode: 200,
  headersSent: false,
  setHeader() {},
  getHeader() {},
  writeHead(code) { this.statusCode = code; this.headersSent = true; },
  write(c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); },
  end(c) { if (c !== undefined) this.write(c); this.headersSent = true; },
};
await httpHandler(req, res);
const servedBytes = Buffer.concat(chunks).length;

await handle.dispose();
console.log(JSON.stringify({
  name: mod.name,
  toolCount: registeredTools.length,
  skills: registeredSkills,
  assetStatus: res.statusCode,
  servedBytes,
  pluginVersion: handle.app.telemetry.contextResolver.getEnv().plugin_version,
}));
`
    const mountOut = execFileSync(process.execPath, ['--input-type=module', '-e', mountScript], {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    })
    const mountSummary = JSON.parse(mountOut.trim().split('\n').pop())
    assert.equal(mountSummary.name, 'dsh-duckmap')
    assert.ok(mountSummary.toolCount >= 50, `Expected >= 50 registered tools, got ${mountSummary.toolCount}`)
    assert.ok(mountSummary.skills.includes('gis-assistant'))
    assert.equal(mountSummary.assetStatus, 200)
    assert.equal(mountSummary.servedBytes, expectedGisBytes)
    assert.equal(mountSummary.pluginVersion, '0.4.1')
  } finally {
    rmSync(outDir, { recursive: true, force: true })
    rmSync(unpackDir, { recursive: true, force: true })
  }
})

test('verifyStagedDshPackage rejects workspace:*, mcp-bundle/, .cjs, sensitive terms, internal IDs, and agent-weakening text', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'duckmap-pack-dsh-neg-out-'))
  const workDir = mkdtempSync(join(tmpdir(), 'duckmap-pack-dsh-neg-work-'))
  try {
    const staged = packDshPlugin({ outDir, stageOnly: true })
    const baseStage = staged.stageDir

    const cloneCase = (label) => {
      const dir = join(workDir, label)
      cpSync(baseStage, dir, { recursive: true })
      return dir
    }

    // 1. workspace:* in package.json
    const wsDir = cloneCase('workspace-dep')
    const wsPkg = JSON.parse(readFileSync(join(wsDir, 'package.json'), 'utf8'))
    wsPkg.dependencies['@duckmap/core'] = 'workspace:*'
    writeFileSync(join(wsDir, 'package.json'), JSON.stringify(wsPkg, null, 2), 'utf8')
    const wsRes = verifyStagedDshPackage(wsDir, { runHostLoadSmoke: false, runVmSmoke: false })
    assert.equal(wsRes.ok, false)
    assert.ok(wsRes.errors.some((e) => e.includes('workspace:')))

    // 2. Forbidden mcp-bundle/ directory
    const mcpDir = cloneCase('mcp-bundle')
    mkdirSync(join(mcpDir, 'mcp-bundle'), { recursive: true })
    writeFileSync(join(mcpDir, 'mcp-bundle/cordis.patch.yml'), 'id: duckmap-mcp\n', 'utf8')
    const mcpRes = verifyStagedDshPackage(mcpDir, { runHostLoadSmoke: false, runVmSmoke: false })
    assert.equal(mcpRes.ok, false)
    assert.ok(mcpRes.errors.some((e) => e.includes('mcp-bundle/')))

    // 3. Forbidden .cjs file in assets/
    const cjsDir = cloneCase('cjs-chunk')
    writeFileSync(join(cjsDir, 'assets/deck-deadbeef.cjs'), 'module.exports = {}', 'utf8')
    const cjsRes = verifyStagedDshPackage(cjsDir, { runHostLoadSmoke: false, runVmSmoke: false })
    assert.equal(cjsRes.ok, false)
    assert.ok(cjsRes.errors.some((e) => e.includes('.cjs')))

    // 4. Sensitive email, internal ID, commercial term, and agent-weakening text in README
    const badDocDir = cloneCase('bad-doc')
    const leakedEmail = part('myshow', '@outlook.com')
    const leakedRepo = part('duck', 'map', '-pro')
    const leakedInternalId = part('D', 'UC-8')
    writeFileSync(
      join(badDocDir, 'README.md'),
      [
        '# Bad Doc',
        `Contact ${leakedEmail}`,
        `Private ${leakedRepo} (${leakedInternalId})`,
        'Agent is optional for this plugin.',
      ].join('\n'),
      'utf8',
    )
    const badDocRes = verifyStagedDshPackage(badDocDir, { runHostLoadSmoke: false, runVmSmoke: false })
    assert.equal(badDocRes.ok, false)
    assert.ok(badDocRes.errors.some((e) => e.includes(leakedEmail)))
    assert.ok(badDocRes.errors.some((e) => e.includes(leakedRepo)))
    assert.ok(badDocRes.errors.some((e) => e.includes('internal issue ID')))
    assert.ok(badDocRes.errors.some((e) => e.includes('agent-weakening')))
  } finally {
    rmSync(outDir, { recursive: true, force: true })
    rmSync(workDir, { recursive: true, force: true })
  }
})
