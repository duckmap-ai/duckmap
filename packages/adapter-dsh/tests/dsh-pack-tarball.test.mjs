/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 端到端独立发布包冒烟测试（dsh-duckmap-<version>.tgz）：
 * 1. 调用 scripts/pack-dsh-plugin.mjs 在隔离临时目录打包并解包验证：
 *    - package.json: name === 'dsh-duckmap'、version 与 packages/adapter-dsh/package.json 一致、零 workspace:*、零 @duckmap/*；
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
const ADAPTER_PKG_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version
const EXPECTED_TGZ_NAME = `dsh-duckmap-${ADAPTER_PKG_VERSION}.tgz`
const part = (...chunks) => chunks.join('')

test(`pack-dsh-plugin.mjs produces a clean ${EXPECTED_TGZ_NAME} verified in isolated temp dir`, () => {
  const outDir = mkdtempSync(join(tmpdir(), 'duckmap-pack-dsh-out-'))
  const unpackDir = mkdtempSync(join(tmpdir(), 'duckmap-pack-dsh-unpack-'))
  try {
    const packed = packDshPlugin({
      outDir,
      verify: true,
    })

    assert.ok(packed.tgzPath.endsWith(EXPECTED_TGZ_NAME), `Unexpected tarball path: ${packed.tgzPath}`)
    assert.ok(existsSync(packed.tgzPath), 'Tarball file should exist')
    assert.ok(packed.verifyResult?.ok, `Built-in verification should pass: ${packed.verifyResult?.errors?.join('; ')}`)

    // 独立解包验证 tarball 内容
    execFileSync('tar', ['-xzf', packed.tgzPath, '-C', unpackDir], { stdio: 'pipe' })
    const pkgDir = join(unpackDir, 'package')
    assert.ok(existsSync(pkgDir), 'Unpacked tarball must contain package/ directory')

    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    assert.equal(pkg.name, 'dsh-duckmap')
    assert.equal(pkg.version, ADAPTER_PKG_VERSION)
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
      expectedVersion: ADAPTER_PKG_VERSION,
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

// 回归验证 1：精确模拟 DSH 0.3.0-rc.5 (Cordis 4.2.x) & 0.4.0-rc.1 (Cordis 4.3.x) resolveConfig
function simulateCordisResolveConfig(runtime, rawConfig) {
  if (!runtime.Config) return rawConfig;
  const result = runtime.Config['~standard'].validate(rawConfig);
  if ('then' in result) throw new TypeError('Async config validation is not supported');
  if (result.issues) throw new Error('ValidationError: ' + JSON.stringify(result.issues));
  return result.value;
}
// 回归验证 2：精确模拟 cordis-plugin-loader (1.2.x & 1.3.x) isSchemastery
function simulateCordisLoaderIsSchemastery(schema) {
  return schema?.['~standard'].vendor === 'schemastery';
}
// 回归验证 3：精确模拟 dsh-tools (0.3.0-rc.5 & 0.4.0-rc.1) assertSupportedJsonSchema & assertObjectJsonSchema
const SUPPORTED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const ALLOWED_KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples']);
function assertSupportedRawJsonSchema(node, path = 'schema') {
  if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error(path + ' must be a schema object');
  for (const key of Object.keys(node)) {
    if (!ALLOWED_KEYWORDS.has(key)) throw new Error(path + '.' + key + ' is not a supported keyword');
  }
  if (!('type' in node) && !('oneOf' in node)) return; // annotation-only unconstrained JSON schema
  if ('oneOf' in node) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) throw new Error(path + '.oneOf invalid');
    node.oneOf.forEach((b, i) => assertSupportedRawJsonSchema(b, path + '.oneOf[' + i + ']'));
    return;
  }
  if (typeof node.type !== 'string' || !SUPPORTED_TYPES.has(node.type)) {
    throw new Error(path + '.type must be one of object/array/string/number/integer/boolean/null, got ' + JSON.stringify(node.type));
  }
  if ('required' in node && node.type !== 'object') {
    throw new Error(path + '.required is not supported on type "' + node.type + '"');
  }
  if (node.type === 'object') {
    if ('required' in node) {
      if (!Array.isArray(node.required) || node.required.some((k) => typeof k !== 'string')) {
        throw new Error(path + '.required must be an array of strings');
      }
      const props = node.properties ?? {};
      for (const k of node.required) {
        if (!(k in props)) throw new Error(path + '.required names "' + k + '" which is not in properties');
      }
    }
    if ('additionalProperties' in node && typeof node.additionalProperties !== 'boolean') {
      throw new Error(path + '.additionalProperties must be a boolean');
    }
    if ('properties' in node) {
      for (const [k, v] of Object.entries(node.properties)) {
        assertSupportedRawJsonSchema(v, path + '.properties.' + k);
      }
    }
  } else if (node.type === 'array' && 'items' in node) {
    assertSupportedRawJsonSchema(node.items, path + '.items');
  }
}
function assertObjectRawJsonSchema(node, path = 'parameters') {
  assertSupportedRawJsonSchema(node, path);
  if (node.type !== 'object') throw new Error(path + '.type must be "object"');
}

const resolvedDefault = simulateCordisResolveConfig(mod, undefined);
const resolvedCustom = simulateCordisResolveConfig(mod, {
  baseTileUrl: 'https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=2&style=8&x={x}&y={y}&z={z}',
  referenceOnImport: false,
});
let invalidRejected = false;
try {
  simulateCordisResolveConfig(mod, 'bad-config');
} catch (err) {
  invalidRejected = String(err?.message || '').includes('ValidationError');
}
const isSchemastery = simulateCordisLoaderIsSchemastery(mod.Config);
const hasToJson = 'toJSON' in mod.Config;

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
    register(t) {
      // 模拟 dsh-tools register() -> assertToolDefinition() + projectToolSchema() 严格校验
      if (!t?.output || typeof t.output !== 'object' || typeof t.output.render !== 'function') {
        throw new TypeError('tool "' + t?.name + '" must declare output { schema, render }');
      }
      assertSupportedRawJsonSchema(t.output.schema, t.name + '.output.schema');
      assertObjectRawJsonSchema(t.parameters, t.name + '.parameters');
      registeredTools.push(t.name);
      return () => {};
    },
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

const handle = mod.mountDshDuckMapPlugin(ctx, resolvedCustom, { dataDir: join(${JSON.stringify(unpackDir)}, 'dsh-data') });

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
  resolvedDefaultRefOnImport: resolvedDefault.referenceOnImport,
  resolvedCustomRefOnImport: resolvedCustom.referenceOnImport,
  invalidRejected,
  isSchemastery,
  hasToJson,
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
    assert.equal(mountSummary.resolvedDefaultRefOnImport, true)
    assert.equal(mountSummary.resolvedCustomRefOnImport, false)
    assert.equal(mountSummary.invalidRejected, true)
    assert.equal(mountSummary.isSchemastery, false)
    assert.equal(mountSummary.hasToJson, false)
    assert.ok(mountSummary.toolCount >= 50, `Expected >= 50 registered tools, got ${mountSummary.toolCount}`)
    assert.ok(mountSummary.skills.includes('gis-assistant'))
    assert.equal(mountSummary.assetStatus, 200)
    assert.equal(mountSummary.servedBytes, expectedGisBytes)
    assert.equal(mountSummary.pluginVersion, ADAPTER_PKG_VERSION)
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
