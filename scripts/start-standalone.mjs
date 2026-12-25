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
 * DuckMap 独立模式一键启动 CLI（完全脱离 DSH 运行完整 WebGIS + DuckDB + SQL Console 工作台）。
 *
 * 用法：
 *   pnpm start                        # 启动在 http://127.0.0.1:4321 并自动打开浏览器
 *   pnpm start -- --port 8080         # 指定端口
 *   pnpm start -- --no-open           # 仅启动不自动开浏览器
 *   pnpm start -- --workdir /path/dir # 指定本地工作区目录（用于 SQL Console 浏览/保存工程）
 *   pnpm start -- --lang en           # 强制英文界面体验海外默认模式
 *   pnpm start -- --demo              # 启动时预置一组示例图层（浦东点位 + 2km 缓冲区）
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStandaloneRuntime, loadExternalExtensions, startStandaloneDuckMapServer } from '../packages/core/dist/index.js'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SPA_DIR = join(ROOT, 'packages/web-ui/dist-spa')

function parseArgs(argv) {
  const opts = {
    host: '127.0.0.1',
    port: 4321,
    workdir: process.cwd(),
    dataDir: join(homedir(), '.duckmap'),
    session: 'standalone',
    resume: '',
    resumeLatest: false,
    lang: '',
    open: true,
    demo: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') continue
    if (a === 'resume') {
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        opts.resume = argv[++i]
      } else {
        opts.resumeLatest = true
      }
    }
    else if (a === '--resume') {
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        opts.resume = argv[++i]
      } else {
        opts.resumeLatest = true
      }
    }
    else if (a === '--no-open') opts.open = false
    else if (a === '--open') opts.open = true
    else if (a === '--demo') opts.demo = true
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i])
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i]
    else if (a === '--workdir' && argv[i + 1]) opts.workdir = resolve(argv[++i])
    else if (a === '--data-dir' && argv[i + 1]) opts.dataDir = resolve(argv[++i])
    else if (a === '--session' && argv[i + 1]) opts.session = argv[++i]
    else if (a === '--lang' && argv[i + 1]) opts.lang = argv[++i]
    else if (a === '-h' || a === '--help') {
      console.log(`
DuckMap Standalone Workbench CLI (v0.4.0-rc.2)

Usage:
  pnpm start [-- --port 4321 --workdir <dir> --lang zh|en --demo --no-open]

Options:
  --port <num>      监听端口（默认 4321，传 0 自动分配随机空闲端口）
  --host <addr>     监听地址（默认 127.0.0.1，安全起见仅建议回环地址）
  --workdir <dir>   本地工作区目录（默认当前目录，供工程保存与 SQL Console 文件浏览）
  --data-dir <dir>  配置与缓存目录（默认 ~/.duckmap）
  --session <id>    默认会话 ID（默认 standalone）
  --resume [id]     从 ~/.duckmap/sessions/<id>.dmap 恢复历史会话（省略 id 自动恢复最近一次快照）
  --lang <zh|en>    强制语言（默认跟随浏览器）
  --demo            预置示例点位与 2km 缓冲区图层
  --no-open         仅启动服务，不自动打开浏览器
`)
      process.exit(0)
    }
  }
  return opts
}

function openBrowser(url) {
  if (process.platform === 'darwin') {
    execFile('open', [url], () => {})
  } else if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url], () => {})
  } else {
    execFile('xdg-open', [url], () => {})
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))

  if (!existsSync(join(SPA_DIR, 'index.html'))) {
    console.error('❌ 未找到独立前端产物 packages/web-ui/dist-spa/index.html，请先执行: pnpm run build')
    process.exit(1)
  }

  const runtime = createStandaloneRuntime({
    hostKind: 'standalone',
    dataDir: opts.dataDir,
    workdir: opts.workdir,
  })

  // 中性扩展加载：仅当设置 DUCKMAP_EXTENSIONS 时加载外部插件模块（默认空）
  const extensions = await loadExternalExtensions({
    logger: {
      info: (msg) => console.log(`  ➜  已加载扩展 : ${String(msg)}`),
      warn: (msg) => console.warn(`⚠️  ${String(msg)}`),
    },
  })

  const srv = await startStandaloneDuckMapServer({
    host: opts.host,
    port: Number.isFinite(opts.port) ? opts.port : 4321,
    spaDir: SPA_DIR,
    runtime,
    extensions,
  })

  let resumeNotice = ''
  if (opts.resume || opts.resumeLatest) {
    const snapshots = await srv.app.listSnapshots()
    const targetId = opts.resume || snapshots[0]?.sessionId
    if (!targetId) {
      console.warn('⚠️  未在数据目录找到任何可恢复的历史会话快照，将以空白工作台启动。')
    } else {
      opts.session = targetId
      const resumed = await srv.app.resumeSession(targetId, { activate: true })
      if (resumed.ok && resumed.restored) {
        resumeNotice = `已从快照恢复会话 ${targetId}（${resumed.layerCount} 个图层）`
      } else {
        console.warn(`⚠️  未能找到或恢复会话快照「${targetId}」：${resumed.error ?? '快照不存在'}，将以空白画布启动。`)
      }
    }
  }

  if (opts.demo) {
    const exec = { agent: { id: opts.session } }
    const pt = await srv.app.tools.invoke(
      'webgis_create_point',
      { name: 'Pudong Demo Hub', coordinates: [121.501, 31.235], properties: { type: 'demo', city: 'Shanghai' } },
      exec,
    )
    if (pt && typeof pt === 'object' && pt.ok && pt.layerId) {
      await srv.app.tools.invoke(
        'webgis_buffer',
        { layer: pt.layerId, distance: 2, unit: 'kilometers' },
        exec,
      )
    }
  }

  const qs = new URLSearchParams({ session: opts.session })
  if (opts.lang === 'zh' || opts.lang === 'en') qs.set('lang', opts.lang)
  const launchUrl = `${srv.url}/?${qs.toString()}`

  console.log('')
  console.log('  🦆 DuckMap Standalone Workbench 已启动（脱离 DSH 独立运行）')
  console.log('  ──────────────────────────────────────────────────────────')
  console.log(`  ➜  工作台地址 : ${launchUrl}`)
  console.log(`  ➜  工作区目录 : ${opts.workdir}`)
  console.log(`  ➜  数据目录   : ${opts.dataDir}`)
  if (resumeNotice) console.log(`  ➜  会话恢复   : ${resumeNotice}`)
  console.log(`  ➜  已挂载工具 : ${srv.app.tools.list().length} 个跨宿主空间工具`)
  console.log('  ──────────────────────────────────────────────────────────')
  console.log('  提示：直接拖入 CSV / GeoJSON / SHP / GeoParquet / Excel / .rgis 即可上图；按 Ctrl+C 退出。')
  console.log('')

  if (opts.open) openBrowser(launchUrl)

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    console.log('\n正在关闭 DuckMap Standalone Server...')
    await srv.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error('❌ 启动 DuckMap Standalone Server 失败:', err)
  process.exit(1)
})
