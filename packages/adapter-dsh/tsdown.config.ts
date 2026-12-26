/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH 0.3 8-chunk 单文件 CJS closure-factory 构建配置（`tsdown.config.ts`）：
 * - 产出 8 份固定文件名产物：`lib/client.js`（Shell，`id: 'dsh-duckmap'`）+
 *   `assets/{gis,deck,tile3d,draw,export,sqlstudio,dash}.js`（懒 chunk，`id: 'dsh-duckmap/<name>'`）；
 * - 全部强制 `codeSplitting: false`，杜绝哈希 `.cjs` 子分包；
 * - `NODE_SHIMS` 同时拦截带 `node:` 前缀与裸名 Node 内置模块，未列白名单内置模块构建期硬报错；
 * - `lightningcss` 内联全部 `.module.css`（支持 `packages/web-ui/dist/` 回退解析至 `src/`）。
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import { basename, dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'
import type { UserConfig } from 'tsdown'

const PLUGIN_ID = 'dsh-duckmap'
const PACKAGE_ROOT = fileURLToPath(new URL('./', import.meta.url))
const WEB_UI_SRC_DIR = resolve(PACKAGE_ROOT, '../web-ui/src')

/** DSH 0.3 shell 冻结平台模块表（外部化，与宿主共享单 React 实例）。 */
const PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-slots/client',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-ui-dockkit',
  '@deepseek-ai/dsh-client-ui-dockkit/client',
] as const

const CLIENT_EXTERNALS: readonly string[] = [...PLATFORM_MODULES]
const INLINE_SAFE = /^@deepseek-ai\/dsh-(host-apiproxy|session|llm|tools|brand)(\/|$)/
const VENDORED_LIBRARY = /^@deepseek-ai\/(cosmokit|schemastery)(\/|$)/

const NODE_BUILTIN_SET = new Set(builtinModules.map((m) => m.replace(/^node:/, '')))

/**
 * Node 内置模块浏览器 shim（单自包含 `_obj` + `export default _obj` + 具名重导出，
 * 防止 rolldown 在惰性 `__esmMin` 中剪枝产生顶层 `ReferenceError`）。
 */
const NODE_SHIMS: Record<string, string> = {
  worker_threads: [
    'const _obj = { Worker: class Worker { terminate() {} }, parentPort: null };',
    'export default _obj;',
    'export const Worker = _obj.Worker;',
    'export const parentPort = _obj.parentPort;',
  ].join('\n'),
  events: [
    'const _obj = {',
    '  EventEmitter: class {',
    '    constructor() { this._events = Object.create(null) }',
    '    on(ev, fn) { (this._events[ev] ??= []).push(fn); return this }',
    '    addListener(ev, fn) { return this.on(ev, fn) }',
    '    once(ev, fn) { return this.on(ev, fn) }',
    '    prependListener(ev, fn) { return this.on(ev, fn) }',
    '    prependOnceListener(ev, fn) { return this.on(ev, fn) }',
    '    off() { return this }',
    '    removeListener() { return this }',
    '    removeAllListeners() { return this }',
    '    emit() { return false }',
    '    listeners() { return [] }',
    '    rawListeners() { return [] }',
    '    listenerCount() { return 0 }',
    '    eventNames() { return Object.keys(this._events) }',
    '    setMaxListeners() { return this }',
    '    getMaxListeners() { return 10 }',
    '  },',
    '};',
    'export default _obj;',
    'export const EventEmitter = _obj.EventEmitter;',
  ].join('\n'),
  os: [
    'const _obj = {',
    '  EOL: "\\n",',
    '  cpus: () => [],',
    '  platform: () => "browser",',
    '  homedir: () => "/",',
    '  tmpdir: () => "/",',
    '  arch: () => "x64",',
    '  type: () => "Browser",',
    '  release: () => "",',
    '  hostname: () => "localhost",',
    '  freemem: () => 0,',
    '  totalmem: () => 0,',
    '};',
    'export default _obj;',
    'export const EOL = _obj.EOL;',
    'export const cpus = _obj.cpus;',
    'export const platform = _obj.platform;',
    'export const homedir = _obj.homedir;',
    'export const tmpdir = _obj.tmpdir;',
    'export const arch = _obj.arch;',
    'export const type = _obj.type;',
    'export const release = _obj.release;',
    'export const hostname = _obj.hostname;',
    'export const freemem = _obj.freemem;',
    'export const totalmem = _obj.totalmem;',
  ].join('\n'),
  path: [
    'function _norm(p) { return String(p == null ? "" : p).replace(/\\\\/g, "/") }',
    'const _obj = {',
    '  sep: "/",',
    '  delimiter: ":",',
    '  join() { return Array.prototype.filter.call(arguments, (a) => a != null && a !== "").join("/").replace(/\\/+/g, "/") || "/" },',
    '  resolve() { return Array.prototype.filter.call(arguments, (a) => a != null && a !== "").join("/").replace(/\\/+/g, "/") || "/" },',
    '  normalize(p) { return _norm(p) },',
    '  dirname(p) { const s = _norm(p).split("/"); s.pop(); return s.join("/") || "." },',
    '  basename(p, ext) { const b = _norm(p).split("/").pop() || ""; return ext && b.endsWith(String(ext)) ? b.slice(0, -String(ext).length) : b },',
    '  extname(p) { const b = _norm(p).split("/").pop() || ""; const i = b.lastIndexOf("."); return i > 0 ? b.slice(i) : "" },',
    '  isAbsolute(p) { return /^\\//.test(String(p)) },',
    '};',
    'export default _obj;',
    'export const sep = _obj.sep;',
    'export const delimiter = _obj.delimiter;',
    'export const join = _obj.join;',
    'export const resolve = _obj.resolve;',
    'export const normalize = _obj.normalize;',
    'export const dirname = _obj.dirname;',
    'export const basename = _obj.basename;',
    'export const extname = _obj.extname;',
    'export const isAbsolute = _obj.isAbsolute;',
  ].join('\n'),
  url: [
    'const _obj = {',
    '  URL: class {',
    '    constructor(href = "") { this.href = String(href) }',
    '    toString() { return this.href }',
    '  },',
    '  fileURLToPath(u) { const s = String(u); return s.startsWith("file://") ? s.slice(7) : s },',
    '  pathToFileURL(p) { return { href: "file://" + String(p), toString() { return this.href } } },',
    '};',
    'export default _obj;',
    'export const URL = _obj.URL;',
    'export const fileURLToPath = _obj.fileURLToPath;',
    'export const pathToFileURL = _obj.pathToFileURL;',
  ].join('\n'),
  util: [
    'const _obj = {',
    '  inspect(v) { try { return JSON.stringify(v) } catch { return String(v) } },',
    '  format(f) { if (typeof f !== "string") return String(f); return f },',
    '  isArray(a) { return Array.isArray(a) },',
    '  inherits(c, s) { Object.setPrototypeOf(c.prototype, s.prototype) },',
    '  promisify() {},',
    '  types: { isAnyArrayBuffer() { return false } },',
    '  TextEncoder: class {},',
    '  TextDecoder: class {},',
    '};',
    'export default _obj;',
    'export const inspect = _obj.inspect;',
    'export const format = _obj.format;',
    'export const isArray = _obj.isArray;',
    'export const inherits = _obj.inherits;',
    'export const promisify = _obj.promisify;',
    'export const types = _obj.types;',
    'export const TextEncoder = _obj.TextEncoder;',
    'export const TextDecoder = _obj.TextDecoder;',
  ].join('\n'),
  tty: [
    'const _obj = { isatty() { return false } };',
    'export default _obj;',
    'export const isatty = _obj.isatty;',
  ].join('\n'),
  fs: [
    'const _noop = () => {};',
    'const _noopFalse = () => false;',
    'const _notAvail = () => { throw new Error("fs is unavailable in browser bundle") };',
    'const _obj = {',
    '  existsSync: _noopFalse,',
    '  readFileSync: _notAvail,',
    '  readFile: _noop,',
    '  writeFileSync: _notAvail,',
    '  writeFile: _noop,',
    '  statSync: _notAvail,',
    '  lstatSync: _notAvail,',
    '  readdirSync: () => [],',
    '  createReadStream: _notAvail,',
    '  createWriteStream: _notAvail,',
    '  promises: { readFile: async () => _notAvail(), writeFile: async () => _notAvail(), stat: async () => _notAvail() },',
    '};',
    'export default _obj;',
    'export const existsSync = _obj.existsSync;',
    'export const readFileSync = _obj.readFileSync;',
    'export const readFile = _obj.readFile;',
    'export const writeFileSync = _obj.writeFileSync;',
    'export const writeFile = _obj.writeFile;',
    'export const statSync = _obj.statSync;',
    'export const lstatSync = _obj.lstatSync;',
    'export const readdirSync = _obj.readdirSync;',
    'export const createReadStream = _obj.createReadStream;',
    'export const createWriteStream = _obj.createWriteStream;',
    'export const promises = _obj.promises;',
  ].join('\n'),
  stream: [
    'class _Stream { pipe(d) { return d } on() { return this } once() { return this } off() { return this } emit() { return false } end() {} destroy() {} }',
    'class _Readable extends _Stream {}',
    'class _Writable extends _Stream {}',
    'class _Duplex extends _Stream {}',
    'class _Transform extends _Stream {}',
    'class _PassThrough extends _Stream {}',
    'const _obj = { Stream: _Stream, Readable: _Readable, Writable: _Writable, Duplex: _Duplex, Transform: _Transform, PassThrough: _PassThrough };',
    'export default _obj;',
    'export const Stream = _obj.Stream;',
    'export const Readable = _obj.Readable;',
    'export const Writable = _obj.Writable;',
    'export const Duplex = _obj.Duplex;',
    'export const Transform = _obj.Transform;',
    'export const PassThrough = _obj.PassThrough;',
  ].join('\n'),
  zlib: [
    'const _notAvail = () => { throw new Error("zlib is unavailable in browser bundle") };',
    'const _obj = {',
    '  constants: {},',
    '  deflate: _notAvail,',
    '  deflateSync: _notAvail,',
    '  inflate: _notAvail,',
    '  inflateSync: _notAvail,',
    '  gzip: _notAvail,',
    '  gzipSync: _notAvail,',
    '  gunzip: _notAvail,',
    '  gunzipSync: _notAvail,',
    '  brotliCompress: _notAvail,',
    '  brotliCompressSync: _notAvail,',
    '  brotliDecompress: _notAvail,',
    '  brotliDecompressSync: _notAvail,',
    '  createInflate: _notAvail,',
    '  createDeflate: _notAvail,',
    '  createGunzip: _notAvail,',
    '  createGzip: _notAvail,',
    '};',
    'export default _obj;',
    'export const constants = _obj.constants;',
    'export const deflate = _obj.deflate;',
    'export const deflateSync = _obj.deflateSync;',
    'export const inflate = _obj.inflate;',
    'export const inflateSync = _obj.inflateSync;',
    'export const gzip = _obj.gzip;',
    'export const gzipSync = _obj.gzipSync;',
    'export const gunzip = _obj.gunzip;',
    'export const gunzipSync = _obj.gunzipSync;',
    'export const brotliCompress = _obj.brotliCompress;',
    'export const brotliCompressSync = _obj.brotliCompressSync;',
    'export const brotliDecompress = _obj.brotliDecompress;',
    'export const brotliDecompressSync = _obj.brotliDecompressSync;',
    'export const createInflate = _obj.createInflate;',
    'export const createDeflate = _obj.createDeflate;',
    'export const createGunzip = _obj.createGunzip;',
    'export const createGzip = _obj.createGzip;',
  ].join('\n'),
  child_process: [
    'const _notAvail = () => { throw new Error("child_process is unavailable in browser bundle") };',
    'const _obj = { spawn: _notAvail, exec: _notAvail, execFile: _notAvail, fork: _notAvail, spawnSync: _notAvail, execSync: _notAvail };',
    'export default _obj;',
    'export const spawn = _obj.spawn;',
    'export const exec = _obj.exec;',
    'export const execFile = _obj.execFile;',
    'export const fork = _obj.fork;',
    'export const spawnSync = _obj.spawnSync;',
    'export const execSync = _obj.execSync;',
  ].join('\n'),
  buffer: [
    'class _Buf extends Uint8Array {',
    '  static isBuffer(v) { return v instanceof _Buf }',
    '  static from(v, enc) {',
    '    if (typeof v === "string") {',
    '      const bytes = typeof TextEncoder !== "undefined" ? new TextEncoder().encode(v) : Uint8Array.from(v, (c) => c.charCodeAt(0) & 255);',
    '      return new _Buf(bytes);',
    '    }',
    '    if (v instanceof ArrayBuffer) return new _Buf(new Uint8Array(v));',
    '    if (ArrayBuffer.isView(v)) return new _Buf(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));',
    '    return new _Buf(v || 0);',
    '  }',
    '  static alloc(n, fill) { const b = new _Buf(n); if (fill !== undefined) b.fill(typeof fill === "number" ? fill : 0); return b }',
    '  static allocUnsafe(n) { return new _Buf(n) }',
    '  static allocUnsafeSlow(n) { return new _Buf(n) }',
    '  static byteLength(v) { return typeof v === "string" ? _Buf.from(v).length : (v && v.byteLength) || 0 }',
    '  static concat(list, totalLength) {',
    '    const len = totalLength !== undefined ? totalLength : list.reduce((s, a) => s + a.length, 0);',
    '    const out = new _Buf(len); let offset = 0;',
    '    for (const a of list) { out.set(a, offset); offset += a.length; }',
    '    return out;',
    '  }',
    '  toString() { return typeof TextDecoder !== "undefined" ? new TextDecoder().decode(this) : String.fromCharCode.apply(null, Array.from(this)) }',
    '}',
    'const _obj = { Buffer: _Buf, SlowBuffer: _Buf, kMaxLength: 0x7fffffff, INSPECT_MAX_BYTES: 50 };',
    'export default _obj;',
    'export const Buffer = _obj.Buffer;',
    'export const SlowBuffer = _obj.SlowBuffer;',
    'export const kMaxLength = _obj.kMaxLength;',
    'export const INSPECT_MAX_BYTES = _obj.INSPECT_MAX_BYTES;',
  ].join('\n'),
  string_decoder: [
    'class _StringDecoder {',
    '  constructor(encoding) { this.encoding = encoding || "utf8" }',
    '  write(buf) { return typeof buf === "string" ? buf : (buf && typeof buf.toString === "function" ? buf.toString() : "") }',
    '  end(buf) { return buf ? this.write(buf) : "" }',
    '}',
    'const _obj = { StringDecoder: _StringDecoder };',
    'export default _obj;',
    'export const StringDecoder = _obj.StringDecoder;',
  ].join('\n'),
}

const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

/** 将 `dist/` 或 `lib/` 中编译期未拷贝的 `.module.css` 路径回退映射回 `src/`。 */
function resolveCssSourcePath(source: string, importer: string | undefined): string {
  if (source === '@duckmap/web-ui/webgis.module.css') {
    return resolve(WEB_UI_SRC_DIR, 'webgis.module.css')
  }
  const emitted = importer !== undefined ? resolve(dirname(importer), source) : resolve(source)
  if (existsSync(emitted)) return emitted
  for (const dirName of ['dist', 'lib']) {
    const marker = `${sep}${dirName}${sep}`
    const boundary = emitted.indexOf(marker)
    if (boundary >= 0) {
      const candidate = resolve(emitted.slice(0, boundary), 'src', emitted.slice(boundary + marker.length))
      if (existsSync(candidate)) return candidate
    }
  }
  return emitted
}

function makeThreadsBrowserAliasPlugin() {
  return {
    name: 'dsh-duckmap-threads-browser-alias',
    resolveId(source: string, importer: string | undefined) {
      if (!source) return null
      const normalizedSource = source.replace(/\\/g, '/')
      const normalizedImporter = importer?.replace(/\\/g, '/') ?? ''
      const inThreadsPkg = /(?:^|\/)threads\/dist(?:-esm)?\//.test(normalizedImporter)

      if (inThreadsPkg && /^\.\/implementation\.node(?:\.js)?$/.test(normalizedSource)) {
        const browserEntry = resolve(dirname(importer!), 'implementation.browser.js')
        if (existsSync(browserEntry)) return browserEntry
      }

      if (
        inThreadsPkg &&
        /^\.\/implementation\.(?:worker_threads|tiny-worker)(?:\.js)?$/.test(normalizedSource)
      ) {
        const browserEntry = resolve(dirname(importer!), 'implementation.browser.js')
        if (existsSync(browserEntry)) return browserEntry
      }

      if (/(?:^|\/)threads\/dist(?:-esm)?\/master\/implementation\.node(?:\.js)?$/.test(normalizedSource)) {
        const candidate = normalizedSource.replace(/implementation\.node(?:\.js)?$/, 'implementation.browser.js')
        if (existsSync(candidate)) return candidate
      }

      return null
    },
  }
}

function makeNodeShimPlugin() {
  return {
    name: 'dsh-duckmap-node-builtin-shims',
    resolveId(source: string, importer: string | undefined) {
      if (!source || source.startsWith('.') || source.startsWith('/') || source.startsWith('\0')) {
        return null
      }
      const normalized = source.replace(/^node:/, '').replace(/\/+$/, '')
      if (NODE_SHIMS[normalized]) {
        return `\0dsh-shim:${normalized}`
      }
      const base = normalized.split('/')[0] ?? ''
      if (source.startsWith('node:') || NODE_BUILTIN_SET.has(base)) {
        throw new Error(
          `browser bundle Node built-in leak: "${source}" imported by "${importer ?? '<entry>'}" is not shimmed`,
        )
      }
      return null
    },
    load(id: string) {
      if (!id.startsWith('\0dsh-shim:')) return null
      const name = id.slice('\0dsh-shim:'.length)
      return NODE_SHIMS[name] ?? null
    },
  }
}

function makePurityPlugin() {
  return {
    name: 'dsh-duckmap-client-purity',
    resolveId(source: string) {
      if (!source.startsWith('@deepseek-ai/')) return null
      if (CLIENT_EXTERNALS.includes(source)) return null
      if (VENDORED_LIBRARY.test(source)) return null
      if (INLINE_SAFE.test(source)) return null
      throw new Error(
        `client bundle purity: "${source}" is not an allowed DSH platform module or inline-safe wire layer`,
      )
    },
  }
}

function makeCssInlinePlugin() {
  return {
    name: 'dsh-duckmap-css-modules-inline',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.module.css')) return null
      const abs = resolveCssSourcePath(source, importer)
      return CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId: string) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const { code, exports: cssExports } = transform({
        filename: fileId,
        code: source,
        cssModules: { pattern: '[hash]_[local]' },
        minify: true,
      })
      const classMap: Record<string, string> = {}
      for (const [local, exp] of Object.entries(cssExports ?? {})) {
        classMap[local] = exp.name
      }
      const tagId = `${PLUGIN_ID}/${basename(fileId)}`
      return [
        `const css = ${JSON.stringify(code.toString())};`,
        `const tagId = ${JSON.stringify(tagId)};`,
        `if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') === null) {`,
        `  const tag = document.createElement('style');`,
        `  tag.dataset.plugin = ${JSON.stringify(PLUGIN_ID)};`,
        '  tag.dataset.pluginCss = tagId;',
        '  tag.textContent = css;',
        '  document.head.appendChild(tag);',
        '}',
        `export default ${JSON.stringify(classMap)};`,
      ].join('\n')
    },
  }
}

const INTRO = `var module = { exports: {} }; var exports = module.exports;`
  + ` (function (g) { if (!g.__dshWebgisAsync) g.__dshWebgisAsync = { _m: {}, _p: {}, _r: null };`
  + ` if (typeof require === 'function') g.__dshWebgisAsync._r = require; })(typeof window !== 'undefined' ? window : globalThis);`

type ChunkOpts = {
  name: string
  entry: Record<string, string>
  outDir: 'lib' | 'assets'
  outFile: string
  id: string
}

function makeClientConfig(o: ChunkOpts): UserConfig {
  return {
    name: o.name,
    entry: o.entry,
    outDir: o.outDir,
    format: 'cjs',
    platform: 'browser',
    minify: true,
    dts: false,
    sourcemap: false,
    clean: false,
    deps: {
      neverBundle: [...CLIENT_EXTERNALS],
      alwaysBundle: [/.*/],
      onlyBundle: false,
    },
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
    },
    plugins: [
      makeThreadsBrowserAliasPlugin(),
      makeNodeShimPlugin(),
      makePurityPlugin(),
      makeCssInlinePlugin(),
    ],
    outputOptions: {
      codeSplitting: false,
      exports: 'named',
      entryFileNames: o.outFile,
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(o.id)}, factory: (require) => {`,
      footer: 'return module.exports; } });',
      intro: INTRO,
    },
  }
}

const configs: UserConfig[] = [
  makeClientConfig({
    name: `${PLUGIN_ID}/client`,
    entry: { client: 'dist/client/index.js' },
    outDir: 'lib',
    outFile: 'client.js',
    id: PLUGIN_ID,
  }),
  makeClientConfig({
    name: `${PLUGIN_ID}/gis`,
    entry: { gis: 'dist/client/chunks/gis.js' },
    outDir: 'assets',
    outFile: 'gis.js',
    id: `${PLUGIN_ID}/gis`,
  }),
  makeClientConfig({
    name: `${PLUGIN_ID}/deck`,
    entry: { deck: 'dist/client/chunks/deck.js' },
    outDir: 'assets',
    outFile: 'deck.js',
    id: `${PLUGIN_ID}/deck`,
  }),
  makeClientConfig({
    name: `${PLUGIN_ID}/tile3d`,
    entry: { tile3d: 'dist/client/chunks/tile3d.js' },
    outDir: 'assets',
    outFile: 'tile3d.js',
    id: `${PLUGIN_ID}/tile3d`,
  }),
  makeClientConfig({
    name: `${PLUGIN_ID}/draw`,
    entry: { draw: 'dist/client/chunks/draw.js' },
    outDir: 'assets',
    outFile: 'draw.js',
    id: `${PLUGIN_ID}/draw`,
  }),
  makeClientConfig({
    name: `${PLUGIN_ID}/export`,
    entry: { export: 'dist/client/chunks/export.js' },
    outDir: 'assets',
    outFile: 'export.js',
    id: `${PLUGIN_ID}/export`,
  }),
  makeClientConfig({
    name: `${PLUGIN_ID}/sqlstudio`,
    entry: { sqlstudio: 'dist/client/chunks/sqlstudio.js' },
    outDir: 'assets',
    outFile: 'sqlstudio.js',
    id: `${PLUGIN_ID}/sqlstudio`,
  }),
  makeClientConfig({
    name: `${PLUGIN_ID}/dash`,
    entry: { dash: 'dist/client/chunks/dash.js' },
    outDir: 'assets',
    outFile: 'dash.js',
    id: `${PLUGIN_ID}/dash`,
  }),
]

export default configs
