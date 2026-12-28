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
 * 仓库纯度门禁脚本：
 * 1. 依赖导入边界检查（shared / core / web-ui / adapter-mcp）
 * 2. 全仓文本扫描：禁止私有扩展仓名、商业扩展符号、商业授权/计费措辞、路线图占位与个人绝对路径
 *
 * 文本扫描覆盖：packages/*（跳过 node_modules / dist / dist-spa / .turbo）、README.md、docs/、scripts/、.github/ 与根配置文件。
 * 注意：本脚本自身的敏感词表通过字符串拼接构造，确保脚本源码本身同样可通过门禁扫描。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

const IMPORT_RULES = [
  {
    pkg: 'packages/shared/src',
    forbid: [
      { label: '@deepseek-ai/*', re: /from\s+['"]@deepseek-ai\/|import\s*\(\s*['"]@deepseek-ai\//g },
      { label: 'node:*', re: /from\s+['"]node:|import\s*\(\s*['"]node:/g },
      { label: 'react', re: /from\s+['"]react(?:\/|['"])|import\s*\(\s*['"]react(?:\/|['"])/g },
    ],
  },
  {
    pkg: 'packages/core/src',
    forbid: [
      { label: '@deepseek-ai/*', re: /from\s+['"]@deepseek-ai\/|import\s*\(\s*['"]@deepseek-ai\//g },
      { label: 'react', re: /from\s+['"]react(?:\/|['"])|import\s*\(\s*['"]react(?:\/|['"])/g },
    ],
  },
  {
    pkg: 'packages/web-ui/src',
    forbid: [
      { label: '@deepseek-ai/*', re: /from\s+['"]@deepseek-ai\/|import\s*\(\s*['"]@deepseek-ai\//g },
      { label: 'node:*', re: /from\s+['"]node:|import\s*\(\s*['"]node:/g },
    ],
  },
  {
    pkg: 'packages/adapter-mcp/src',
    forbid: [
      { label: '@deepseek-ai/*', re: /from\s+['"]@deepseek-ai\/|import\s*\(\s*['"]@deepseek-ai\//g },
      { label: 'react', re: /from\s+['"]react(?:\/|['"])|import\s*\(\s*['"]react(?:\/|['"])/g },
    ],
  },
]

function walkTs(dir) {
  let out = []
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) out = out.concat(walkTs(full))
    else if (/\.(ts|tsx|mts|cts)$/.test(name)) out.push(full)
  }
  return out
}

const violations = []

// ---- 1. 禁止在公开仓内出现外部扩展包目录 ----
const externalPkgDirName = ['pro', 'engine'].join('-')
if (existsSync(join(ROOT, 'packages', externalPkgDirName))) {
  violations.push({
    file: `packages/${externalPkgDirName}`,
    line: 1,
    rule: 'public repo must not contain private extension package directories',
    text: 'external extension package directory detected',
  })
}

// ---- 2. 依赖导入边界检查 ----
for (const rule of IMPORT_RULES) {
  const dir = join(ROOT, rule.pkg)
  for (const file of walkTs(dir)) {
    const content = readFileSync(file, 'utf8')
    const lines = content.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      for (const f of rule.forbid) {
        f.re.lastIndex = 0
        if (f.re.test(line)) {
          violations.push({
            file: relative(ROOT, file),
            line: i + 1,
            rule: `import boundary: ${f.label}`,
            text: line.trim(),
          })
        }
      }
    }
  }
}

// ---- 3. 全仓文本扫描 ----
const part = (...chunks) => chunks.join('')
const FORBIDDEN_TERMS = [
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
  // 个人邮箱与作者实名（字符串拼接避免自扫描）
  part('myshow', '@outlook.com'),
  part('Jason ', '亚军'),
  // 遥测私有 IP、旧遥测客户端标签与旧个人仓外链（字符串拼接避免自扫描）
  part('8.148.', '191.7'),
  part('dsh-duckmap', '-telemetry-v1'),
  part('peterMaa/', 'duckmap-public'),
  part('peterMaa/', 'duckmap'),
]

const PRICING_RULES = [
  { label: 'pricing table: USD symbol amount', re: new RegExp('\\$\\s*\\d{2,4}(?!\\d)') },
  { label: 'pricing table: CNY symbol amount', re: new RegExp('\\u00a5\\s*\\d{2,5}') },
  { label: 'pricing table: currency code amount', re: new RegExp('\\b(?:USD|CNY|RMB)\\s*\\d{2,5}\\b', 'i') },
]

// 禁止非回环明文 HTTP IP 端点（允许本地回环 127.0.0.1；精确白名单仅放行 SSRF 负向安全测试中的 169.254.169.254）
const PLAINTEXT_HTTP_IP_RE = new RegExp(
  part('http:', '//') + '(?!127\\.0\\.0\\.1(?:[:/]|$))\\d+\\.\\d+\\.\\d+\\.\\d+',
)
const PLAINTEXT_HTTP_IP_ALLOWLIST = new Map([
  // SSRF 阻断负向测试：验证 169.254.169.254 云元数据地址被拦截
  ['packages/core/tests/sqlstudio-services.test.mjs', /^http:\/\/169\.254\.169\.254\b/],
])

const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-spa', 'dist-renderer', '.turbo', 'coverage', '.git'])
const SKIP_REL_DIRS = new Set([
  // DSH 8-chunk 构建输出目录（含 rolldown 压缩第三方产物，等价于 dist/dist-spa；源码/脚本/测试/skills 全量扫描）
  'packages/adapter-dsh/lib',
  'packages/adapter-dsh/assets',
])
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tif', '.tiff',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.zip', '.gz', '.tgz', '.tar', '.7z', '.pdf',
  '.arrow', '.parquet', '.duckdb', '.db', '.sqlite', '.wasm', '.node',
])

const scanFiles = []
function collectTextFiles(target) {
  if (!existsSync(target)) return
  const st = statSync(target)
  if (st.isDirectory()) {
    if (SKIP_DIRS.has(basename(target))) return
    const relDir = relative(ROOT, target).replace(/\\/g, '/')
    if (SKIP_REL_DIRS.has(relDir)) return
    for (const name of readdirSync(target)) collectTextFiles(join(target, name))
    return
  }
  if (!st.isFile()) return
  const ext = extname(target).toLowerCase()
  if (BINARY_EXTS.has(ext) || ext === '.map') return
  scanFiles.push(target)
}

// 根文件与目录
for (const rel of ['README.md', 'docs', 'scripts', '.github', 'package.json', 'pnpm-workspace.yaml', 'turbo.json', '.gitignore']) {
  collectTextFiles(join(ROOT, rel))
}
// packages/* 全量扫描（README*、src、tests 与包配置）
const pkgsDir = join(ROOT, 'packages')
if (existsSync(pkgsDir)) {
  for (const pkg of readdirSync(pkgsDir)) {
    const pkgPath = join(pkgsDir, pkg)
    if (statSync(pkgPath).isDirectory()) collectTextFiles(pkgPath)
  }
}

const uniqueScanFiles = [...new Set(scanFiles)]
for (const file of uniqueScanFiles) {
  const content = readFileSync(file, 'utf8')
  if (content.includes('\0')) continue
  const lines = content.split('\n')
  const relFile = relative(ROOT, file).replace(/\\/g, '/')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    for (const term of FORBIDDEN_TERMS) {
      if (line.includes(term)) {
        violations.push({ file: relFile, line: i + 1, rule: 'forbidden term', term, text: line.trim() })
      }
    }
    for (const p of PRICING_RULES) {
      p.re.lastIndex = 0
      if (p.re.test(line)) {
        violations.push({ file: relFile, line: i + 1, rule: p.label, text: line.trim() })
      }
    }
    const ipMatch = PLAINTEXT_HTTP_IP_RE.exec(line)
    if (ipMatch) {
      const allowRe = PLAINTEXT_HTTP_IP_ALLOWLIST.get(relFile)
      if (!allowRe || !allowRe.test(ipMatch[0])) {
        violations.push({
          file: relFile,
          line: i + 1,
          rule: 'hardcoded plaintext HTTP IP endpoint',
          term: ipMatch[0],
          text: line.trim(),
        })
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`❌ Purity check FAILED (${violations.length} violation(s)):`)
  for (const v of violations) {
    const detail = v.term ? ` [${v.rule}: ${v.term}]` : ` [${v.rule}]`
    console.error(`  - ${v.file}:${v.line}${detail} ${v.text}`)
  }
  process.exit(1)
}

console.log(
  `✅ Purity check passed: 0 import-boundary violations; 0 forbidden-text hits across ${uniqueScanFiles.length} scanned files (packages/*, README.md, docs/, scripts/, .github/, root config).`,
)
