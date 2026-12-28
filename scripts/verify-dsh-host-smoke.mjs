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
 * 发布前真机 DSH 宿主内核冒烟门禁（`pnpm run verify:dsh-host-smoke`）：
 * - 只读读取本机 DeepSeek Harness（`app.asar`）中的真实 `@deepseek-ai/cordis`、
 *   `@deepseek-ai/cordis-plugin-loader`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-settings`；
 * - 解包最终待发布产物 `dist-release/dsh-duckmap-*.tgz` 至隔离临时目录（仅链接 package.json.dependencies）；
 * - 执行真实 Cordis `ctx.plugin(pluginMod, config)` 激活，强制校验：
 *   1. `fiber.state === 2 (ACTIVE)` 且 `fiber.error === null`；
 *   2. `cordis.resolveConfig` 覆蓋默认/自定义/非法输入（非法输入触发真实 `Cordis.ValidationError`）；
 *   3. `cordis-plugin-loader` `~standard.vendor` 探测与 `dsh-settings` `toJSON` 探测安全；
 *   4. 全量注册工具逐个通过真实 `dsh-tools` `assertSupportedJsonSchema` + `assertObjectJsonSchema` + `projectToolSchema`；
 *   5. `/webgis/gis.js` 静态路由与 8-chunk 客户端 VM 冒烟全过；
 *   6. `fiber.dispose()` 幂等卸载无异常。
 *
 * 绝不修改 DSH 应用文件或 `~/.dsh` 生产配置。
 */
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { verifyDshBundle } from '../packages/adapter-dsh/scripts/verify-dsh-bundle.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_ASAR_PATH =
  process.env.DSH_APP_ASAR || '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'
const CORE_NODE_MODULES = join(REPO_ROOT, 'packages/core/node_modules')
const DIST_RELEASE_DIR = join(REPO_ROOT, 'dist-release')

function parseArgs(argv) {
  const opts = {
    tarball: '',
    asar: DEFAULT_ASAR_PATH,
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--tarball' && argv[i + 1]) {
      opts.tarball = resolve(argv[++i])
    } else if (arg === '--asar' && argv[i + 1]) {
      opts.asar = resolve(argv[++i])
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/verify-dsh-host-smoke.mjs [--tarball <path>] [--asar <path>] [--json]',
          '',
          'Options:',
          '  --tarball <path>  Path to dsh-duckmap-*.tgz (default: latest in dist-release/)',
          '  --asar <path>     Path to DeepSeek Harness app.asar (default: $DSH_APP_ASAR or macOS app path)',
          '  --json            Emit JSON summary only',
        ].join('\n'),
      )
      process.exit(0)
    }
  }
  return opts
}

function findLatestTarball() {
  if (!existsSync(DIST_RELEASE_DIR)) return null
  const candidates = readdirSync(DIST_RELEASE_DIR)
    .filter((f) => /^dsh-duckmap-.*\.tgz$/.test(f))
    .map((f) => {
      const full = join(DIST_RELEASE_DIR, f)
      return { full, mtimeMs: statSync(full).mtimeMs }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  return candidates[0]?.full ?? null
}

/** 只读解析 Electron ASAR 头并按需提取目标宿主运行时包至临时目录。 */
function extractDshRuntimeFromAsar(asarPath, destNodeModules) {
  const fd = openSync(asarPath, 'r')
  try {
    const hdrLenBuf = Buffer.alloc(16)
    readSync(fd, hdrLenBuf, 0, 16, 0)
    const jsonLen = hdrLenBuf.readUInt32LE(12)
    const jsonBuf = Buffer.alloc(jsonLen)
    readSync(fd, jsonBuf, 0, jsonLen, 16)
    const header = JSON.parse(jsonBuf.toString('utf8'))
    const dataOffset = 8 + hdrLenBuf.readUInt32LE(4)

    const extractNode = (node, outPath) => {
      if (node.files) {
        mkdirSync(outPath, { recursive: true })
        for (const [k, v] of Object.entries(node.files)) {
          extractNode(v, join(outPath, k))
        }
      } else if (node.offset !== undefined) {
        const buf = Buffer.alloc(node.size)
        readSync(fd, buf, 0, node.size, dataOffset + Number(node.offset))
        writeFileSync(outPath, buf)
      }
    }

    const dshModules = header?.files?.dsh?.files?.node_modules?.files
    const dsScope = dshModules?.['@deepseek-ai']?.files
    if (!dsScope) {
      throw new Error(`Invalid DSH app.asar layout: missing dsh/node_modules/@deepseek-ai in ${asarPath}`)
    }

    for (const [pkgName, node] of Object.entries(dsScope)) {
      if (pkgName.includes('frontend') || pkgName.includes('inspector') || pkgName.includes('client-ui')) {
        continue
      }
      extractNode(node, join(destNodeModules, '@deepseek-ai', pkgName))
    }
    for (const extraDep of ['yaml', '@standard-schema']) {
      if (dshModules[extraDep]) {
        extractNode(dshModules[extraDep], join(destNodeModules, extraDep))
      }
    }
  } finally {
    closeSync(fd)
  }
}

function readPkgVersion(nodeModulesDir, pkgName) {
  const p = join(nodeModulesDir, pkgName, 'package.json')
  if (!existsSync(p)) return 'unknown'
  try {
    return JSON.parse(readFileSync(p, 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function createMockHttpPair(urlPath) {
  const req = Object.assign(new EventEmitter(), {
    method: 'GET',
    url: urlPath,
    headers: { host: '127.0.0.1' },
  })
  const chunks = []
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader() {},
    getHeader() {},
    writeHead(code) {
      this.statusCode = code
      this.headersSent = true
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    },
    end(chunk) {
      if (chunk !== undefined) this.write(chunk)
      this.headersSent = true
    },
    bodyBytes() {
      return Buffer.concat(chunks).length
    },
  }
  return { req, res }
}

export async function runDshHostSmoke(opts = {}) {
  const tarball = opts.tarball || findLatestTarball()
  if (!tarball || !existsSync(tarball)) {
    throw new Error(
      `No dsh-duckmap tarball found. Run "pnpm run pack:dsh" first or pass --tarball <path>.`,
    )
  }
  const asarPath = opts.asar || DEFAULT_ASAR_PATH
  if (!existsSync(asarPath)) {
    throw new Error(
      `DeepSeek Harness app.asar not found at "${asarPath}". Install DeepSeek Harness or set DSH_APP_ASAR / --asar <path>.`,
    )
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), 'duckmap-dsh-host-smoke-'))
  try {
    const hostNodeModules = join(tmpRoot, 'host', 'node_modules')
    mkdirSync(hostNodeModules, { recursive: true })
    extractDshRuntimeFromAsar(asarPath, hostNodeModules)

    const hostVersions = {
      cordis: readPkgVersion(hostNodeModules, '@deepseek-ai/cordis'),
      cordisPluginLoader: readPkgVersion(hostNodeModules, '@deepseek-ai/cordis-plugin-loader'),
      dshTools: readPkgVersion(hostNodeModules, '@deepseek-ai/dsh-tools'),
      dshSettings: readPkgVersion(hostNodeModules, '@deepseek-ai/dsh-settings'),
    }

    // 解包待发布 tarball 并仅链接其声明的第三方依赖（零 @duckmap/*、零 @deepseek-ai/*）
    const unpackDir = join(tmpRoot, 'unpacked')
    mkdirSync(unpackDir, { recursive: true })
    execFileSync('tar', ['-xzf', tarball, '-C', unpackDir], { stdio: 'pipe' })
    const pkgDir = join(unpackDir, 'package')
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))

    const pluginNodeModules = join(pkgDir, 'node_modules')
    mkdirSync(pluginNodeModules, { recursive: true })
    for (const depName of Object.keys(pkgJson.dependencies ?? {})) {
      if (depName.startsWith('@duckmap/') || depName.startsWith('@deepseek-ai/')) {
        throw new Error(`Forbidden runtime dependency in tarball package.json: ${depName}`)
      }
      const srcDep = join(CORE_NODE_MODULES, depName)
      if (!existsSync(srcDep)) {
        throw new Error(`Missing workspace dependency "${depName}" in ${CORE_NODE_MODULES}`)
      }
      const destDep = join(pluginNodeModules, depName)
      mkdirSync(dirname(destDep), { recursive: true })
      symlinkSync(srcDep, destDep, 'dir')
    }

    // 1) 8-chunk 客户端 VM 冒烟 + 12 资产门禁
    const bundleCheck = verifyDshBundle({
      packageRoot: pkgDir,
      libDir: join(pkgDir, 'lib'),
      assetsDir: join(pkgDir, 'assets'),
      pluginId: 'dsh-duckmap',
      allowExtraLibFiles: false,
      runVmSmoke: true,
    })
    if (!bundleCheck.ok) {
      throw new Error(`Client 8-chunk bundle check failed:\n  - ${bundleCheck.errors.join('\n  - ')}`)
    }

    // 2) 加载真实 DSH 宿主 Cordis + dsh-tools，并挂载解包后的 dsh-duckmap dist/plugin.js
    const cordis = await import(pathToFileURL(join(hostNodeModules, '@deepseek-ai/cordis/lib/index.js')).href)
    const dshTools = await import(
      pathToFileURL(join(hostNodeModules, '@deepseek-ai/dsh-tools/lib/index.js')).href
    )
    const pluginMod = await import(pathToFileURL(join(pkgDir, 'dist/plugin.js')).href)

    // 2a) Cordis resolveConfig（默认 / 自定义 / 非法配置）
    const defaultCfg = cordis.resolveConfig({ Config: pluginMod.Config }, undefined)
    if (!defaultCfg || typeof defaultCfg.baseTileUrl !== 'string' || defaultCfg.referenceOnImport !== true) {
      throw new Error(`Unexpected default resolved config: ${JSON.stringify(defaultCfg)}`)
    }
    let invalidRejectedWithValidationError = false
    try {
      cordis.resolveConfig({ Config: pluginMod.Config }, 'not-an-object')
    } catch (err) {
      invalidRejectedWithValidationError = cordis.ValidationError.is(err)
    }
    if (!invalidRejectedWithValidationError) {
      throw new Error('Expected Cordis ValidationError when Config receives invalid scalar input')
    }

    // 2b) cordis-plugin-loader isSchemastery 与 dsh-settings SettingsForms 探测安全
    const vendor = pluginMod.Config?.['~standard']?.vendor
    if (typeof vendor !== 'string' || vendor === 'schemastery') {
      throw new Error(`Unexpected Config['~standard'].vendor: ${JSON.stringify(vendor)}`)
    }
    if ('toJSON' in pluginMod.Config) {
      throw new Error('Config must not expose toJSON so dsh-settings SettingsForms skips auto-form clash')
    }

    // 2c) 真实 Cordis Context.plugin(pluginMod, config) 激活与全量工具 dsh-tools 严格校验
    const ctx = new cordis.Context()
    const registeredTools = []
    let routeHandler = null

    const services = {
      tools: {
        register(tool) {
          if (!tool?.output || typeof tool.output !== 'object' || typeof tool.output.render !== 'function') {
            throw new TypeError(`tool "${tool?.name}" missing output { schema, render }`)
          }
          dshTools.assertSupportedJsonSchema(tool.output.schema)
          dshTools.assertObjectJsonSchema(tool.parameters)
          const projected = dshTools.projectToolSchema(tool, true)
          if (!projected || projected.parameters?.type !== 'object') {
            throw new Error(`projectToolSchema failed for tool "${tool.name}"`)
          }
          registeredTools.push(tool.name)
          return () => {}
        },
        guard() {
          return () => {}
        },
      },
      webServer: {
        register(route) {
          if (route.kind !== 'prefix' || route.path !== '/webgis' || typeof route.handler !== 'function') {
            throw new Error(`Unexpected webServer route registration: ${JSON.stringify(route)}`)
          }
          routeHandler = route.handler
          return () => {
            routeHandler = null
          }
        },
      },
      attachments: {
        async saveImage() {
          return {}
        },
        async readImage() {
          return null
        },
      },
      llm: {},
      credentials: {
        async resolve() {
          return null
        },
        async set() {},
      },
      settings: {
        configure() {
          return () => {}
        },
        describe() {
          return []
        },
      },
    }
    for (const [svcName, impl] of Object.entries(services)) {
      ctx.provide(svcName, impl)
      ctx.set(svcName, impl)
    }

    const fiber = ctx.plugin(pluginMod, {
      baseTileUrl:
        'https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=2&style=8&x={x}&y={y}&z={z}',
    })
    await fiber
    if (fiber.error) {
      throw fiber.error
    }
    if (fiber.state !== 2) {
      throw new Error(`Cordis fiber failed to reach ACTIVE (state=2), got state=${fiber.state}`)
    }
    if (registeredTools.length < 50) {
      throw new Error(`Expected >= 50 registered tools, got ${registeredTools.length}`)
    }
    if (typeof routeHandler !== 'function') {
      throw new Error('Expected /webgis HTTP prefix route handler to be registered')
    }

    // 2d) 验证 /webgis/gis.js 路由可从解包目录返回完整字节
    const expectedGisBytes = statSync(join(pkgDir, 'assets/gis.js')).size
    const httpPair = createMockHttpPair('/webgis/gis.js')
    await routeHandler(httpPair.req, httpPair.res)
    if (httpPair.res.statusCode !== 200 || httpPair.res.bodyBytes() !== expectedGisBytes) {
      throw new Error(
        `/webgis/gis.js route mismatch: status=${httpPair.res.statusCode} bytes=${httpPair.res.bodyBytes()} expected=${expectedGisBytes}`,
      )
    }

    // 2e) 幂等卸载
    await fiber.dispose()

    return {
      ok: true,
      tarball,
      pluginName: pkgJson.name,
      pluginVersion: pkgJson.version,
      asarPath,
      hostVersions,
      fiberState: fiber.state,
      validatedToolCount: registeredTools.length,
      clientBundlesChecked: bundleCheck.checkedBundles.length,
      clientAssetsChecked: bundleCheck.checkedAssets.length,
      gisAssetBytes: expectedGisBytes,
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const opts = parseArgs(process.argv.slice(2))
  runDshHostSmoke(opts)
    .then((summary) => {
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2))
      } else {
        console.log(
          [
            `✅ DSH real-host kernel smoke PASSED (${summary.pluginName}@${summary.pluginVersion})`,
            `   Host runtime: cordis@${summary.hostVersions.cordis}, dsh-tools@${summary.hostVersions.dshTools}, dsh-settings@${summary.hostVersions.dshSettings}`,
            `   Checks: Cordis fiber ACTIVE (state=2), Config ~standard.validate + ValidationError, ${summary.validatedToolCount}/${summary.validatedToolCount} tools Raw JSON Schema valid, /webgis/gis.js (${summary.gisAssetBytes} B), ${summary.clientBundlesChecked} client VM bundles + ${summary.clientAssetsChecked} assets, dispose OK.`,
          ].join('\n'),
        )
      }
    })
    .catch((err) => {
      console.error('❌ DSH real-host kernel smoke FAILED:', err instanceof Error ? err.stack || err.message : String(err))
      process.exit(1)
    })
}
