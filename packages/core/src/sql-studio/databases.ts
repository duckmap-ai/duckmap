/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * SQL Console 只读附加数据库（工作区本地 DuckDB / SQLite + 远程 HTTPS 只读 DuckDB）与「保存为数据库」导出主库。
 * Read-only attached databases (workspace DuckDB / SQLite + remote HTTPS DuckDB) and "Save as database" export.
 */
import { access, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { DuckDbEngine } from '../duckdb/engine.js'
import { quoteIdent } from '../duckdb/geometry.js'
import { FetchDataError, preflightRemoteFile } from '../http-fetch.js'
import {
  acquireSharedAttachedDb,
  findSharedAttachedDbByAlias,
  findSharedAttachedDbByKey,
  listSharedAttachedAliases,
  localDbResourceKey,
  purgeSharedAttachedDb,
  releaseAllSharedAttachedDbsForSession,
  releaseSharedAttachedDb,
  remoteDbResourceKey,
} from './attached-db-registry.js'
import { StudioError } from './errors.js'
import { databaseKindForExt, resolveWorkspaceFile, resolveWorkspaceOutputFile } from './fs-browse.js'
import { listMemorySnapshot } from './catalog.js'
import { STUDIO_MAX_ATTACHED_DATABASES, STUDIO_MAX_DUCKDB_BYTES, STUDIO_MAX_ATTACHED_TABLES } from './limits.js'
import { allocateSqlName, buildColumnMeta, releaseSqlName, slugifySqlName } from './naming.js'
import type {
  CatalogAttachedDatabase,
  CatalogAttachedTable,
  ColumnMeta,
  StudioAttachedDatabaseEntry,
  StudioSaveDatabaseResult,
  StudioSession,
} from './types.js'

const SQLITE_MAGIC = 'SQLite format 3\0'
const REMOTE_DUCKDB_EXTS = ['.duckdb', '.ddb'] as const
const DEFAULT_REMOTE_PREFLIGHT_TIMEOUT_MS = 10_000
const DEFAULT_REMOTE_ATTACH_TIMEOUT_MS = 30_000

export interface DatabaseRuntimeDeps {
  engine: DuckDbEngine
  ensureSqlite: () => Promise<boolean>
  ensureHttpfs?: () => Promise<boolean>
  isAirGapped?: () => boolean
  remoteFetch?: typeof fetch
  remoteResolveHost?: (hostname: string) => Promise<void>
  remotePreflightTimeoutMs?: number
  remoteAttachTimeoutMs?: number
  now: () => number
  sessionId: string
  tmpRoot?: string
}

export interface AttachDatabaseInput {
  workspaceRoot: string
  path: string
}

export interface AttachRemoteDatabaseInput {
  url: string
}

export interface AttachDatabaseOutcome {
  entry: StudioAttachedDatabaseEntry
  existing: boolean
  warnings: string[]
  /** 是否允许写入工作区持久化注册表（远程带 query 的预签名 URL 严禁持久化）。 */
  persistable?: boolean
}

function sqlStringLit(p: string): string {
  return `'${p.replace(/\\/g, '/').replace(/'/g, "''")}'`
}

function baseNameNoExt(p: string): string {
  const b = basename(p)
  const e = extname(b)
  return e ? b.slice(0, -e.length) : b
}

function remoteFileBaseName(displayUrl: string): string {
  try {
    const u = new URL(displayUrl)
    const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? 'remote_db')
    return baseNameNoExt(seg) || 'remote_db'
  } catch {
    return 'remote_db'
  }
}

function remoteDisplayName(displayUrl: string): string {
  try {
    const u = new URL(displayUrl)
    const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '')
    return seg || u.hostname
  } catch {
    return 'remote.duckdb'
  }
}

async function ensureReadable(realPath: string): Promise<void> {
  try {
    await access(realPath, fsConstants.R_OK)
  } catch {
    throw new StudioError('FILE_READ_FAILED', '文件不可读（权限不足）', 400)
  }
}

async function detectDatabaseKind(realPath: string, ext: string): Promise<'duckdb' | 'sqlite'> {
  if (ext === '.db') {
    try {
      const fh = await open(realPath, 'r')
      try {
        const buf = Buffer.alloc(16)
        await fh.read(buf, 0, 16, 0)
        return buf.toString('latin1') === SQLITE_MAGIC ? 'sqlite' : 'duckdb'
      } finally {
        await fh.close()
      }
    } catch {
      return 'sqlite'
    }
  }
  return databaseKindForExt(ext) ?? 'duckdb'
}

export function toCatalogAttachedDatabase(entry: StudioAttachedDatabaseEntry): CatalogAttachedDatabase {
  const sourceType = entry.sourceType ?? 'local'
  return {
    id: entry.id,
    alias: entry.alias,
    name: entry.name,
    kind: entry.kind,
    sourceType,
    filePath: sourceType === 'remote' ? '' : entry.filePath,
    ...(sourceType === 'remote' && entry.remoteUrl ? { remoteUrl: entry.remoteUrl } : {}),
    readOnly: true,
    status: entry.status,
    ...(entry.error ? { error: entry.error } : {}),
    tables: entry.tables,
    createdAt: entry.createdAt,
  }
}

export function listCatalogAttachedDatabases(session: StudioSession): CatalogAttachedDatabase[] {
  return [...session.databases.values()]
    .sort((a, b) => a.createdAt - b.createdAt || a.alias.localeCompare(b.alias))
    .map(toCatalogAttachedDatabase)
}

function reserveAliasName(session: StudioSession, alias: string): void {
  session.usedNames.add(alias.toLowerCase())
}

async function listLiveDatabaseNames(session: StudioSession): Promise<Set<string>> {
  const names = new Set<string>()
  try {
    const dbs = await session.conn.queryInternal('SELECT database_name FROM duckdb_databases()', { maxRows: 500, timeoutMs: 8_000 })
    for (const row of dbs.rows) {
      if (typeof row[0] === 'string' && row[0].trim()) names.add(row[0].trim().toLowerCase())
    }
  } catch { /* ignore */ }
  return names
}

function allocateDatabaseAlias(
  session: StudioSession,
  engine: DuckDbEngine,
  liveDbNames: Set<string>,
  fileBase: string,
): string {
  const used = new Set<string>(['memory', 'temp', 'system'])
  for (const n of session.usedNames) used.add(n.toLowerCase())
  for (const d of session.databases.values()) used.add(d.alias.toLowerCase())
  for (const n of listSharedAttachedAliases(engine)) used.add(n)
  for (const n of liveDbNames) used.add(n)
  let seed = slugifySqlName(fileBase)
  // 数字开头的文件名（如 2026-10-05.duckdb）用 db_ 前缀，而不是通用表名 t_ 前缀。 / Numeric filenames use a db_ prefix instead of the generic table t_ prefix.
  if (!seed) seed = 'db'
  else if (/^[0-9]/.test(fileBase.trim())) seed = seed.startsWith('t_') ? `db_${seed.slice(2)}` : `db_${seed}`
  const alias = allocateSqlName(used, seed, 'db')
  session.usedNames.add(alias.toLowerCase())
  return alias
}

/**
 * 批量读取已附加数据库的表/视图与列元数据：
 * - 优先走单条 `duckdb_columns()` 查询（实测同步覆盖表、视图与 GEOMETRY 列，避免远程库 N+1 `DESCRIBE`）；
 * - 本地 SQLite 扩展若 `duckdb_columns()` 返回为空则回退至 `information_schema.tables` + `DESCRIBE`；
 * - 远程库单条批量失败时仅降级为表名清单 + warning，绝不回退逐表 `DESCRIBE`。
 */
async function readDatabaseMetadata(
  session: StudioSession,
  alias: string,
  opts: { kind?: 'duckdb' | 'sqlite'; remote?: boolean } = {},
): Promise<{ tables: CatalogAttachedTable[]; warnings: string[] }> {
  const warnings: string[] = []
  const maxColRows = STUDIO_MAX_ATTACHED_TABLES * 64
  try {
    const colRes = await session.conn.queryInternal(
      `SELECT schema_name, table_name, column_name, data_type FROM duckdb_columns() WHERE database_name = ${sqlStringLit(alias)} AND NOT internal ORDER BY schema_name, table_name, column_index`,
      { maxRows: maxColRows + 1, timeoutMs: 15_000 },
    )
    const grouped = new Map<string, { schema: string; table: string; rawCols: Array<{ name: string; type: string }> }>()
    let truncatedTables = false
    for (const row of colRes.rows) {
      const schema = typeof row[0] === 'string' ? row[0] : ''
      const table = typeof row[1] === 'string' ? row[1] : ''
      const colName = typeof row[2] === 'string' ? row[2] : ''
      const colType = typeof row[3] === 'string' ? row[3] : ''
      if (!schema || !table || schema === 'information_schema' || schema === 'pg_catalog') continue
      const key = `${schema}\0${table}`
      let item = grouped.get(key)
      if (!item) {
        if (grouped.size >= STUDIO_MAX_ATTACHED_TABLES) {
          truncatedTables = true
          break
        }
        item = { schema, table, rawCols: [] }
        grouped.set(key, item)
      }
      if (colName) item.rawCols.push({ name: colName, type: colType })
    }
    if (grouped.size > 0 || opts.remote || opts.kind !== 'sqlite') {
      if (truncatedTables) {
        warnings.push(`数据库表数量超过 ${STUDIO_MAX_ATTACHED_TABLES}，仅显示前 ${STUDIO_MAX_ATTACHED_TABLES} 个`)
      } else if (colRes.truncated) {
        warnings.push(`数据库列元数据数量较大，部分表列信息已截断`)
      }
      const tables: CatalogAttachedTable[] = []
      for (const item of grouped.values()) {
        const meta = buildColumnMeta(item.rawCols)
        const sqlName = item.schema.toLowerCase() === 'main'
          ? `${quoteIdent(alias)}.${quoteIdent(item.table)}`
          : `${quoteIdent(alias)}.${quoteIdent(item.schema)}.${quoteIdent(item.table)}`
        tables.push({
          name: item.table,
          schema: item.schema,
          sqlName,
          columns: meta.columns,
          spatial: meta.spatial,
        })
      }
      if (tables.length === 0) {
        warnings.push('数据库中暂无可查询的表或视图')
      }
      return { tables, warnings }
    }
  } catch {
    if (opts.remote) {
      warnings.push('远程库列元数据批量读取受限，已降级为仅加载表名列表')
    }
  }

  // Fallback：本地 SQLite 或远程降级仅查表名
  const res = await session.conn.queryInternal(
    `SELECT table_schema, table_name FROM information_schema.tables WHERE table_catalog = ${sqlStringLit(alias)} AND table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name`,
    { maxRows: STUDIO_MAX_ATTACHED_TABLES + 1, timeoutMs: 15_000 },
  )
  const rows = res.rows.slice(0, STUDIO_MAX_ATTACHED_TABLES)
  if (res.rows.length > STUDIO_MAX_ATTACHED_TABLES) {
    warnings.push(`数据库表数量超过 ${STUDIO_MAX_ATTACHED_TABLES}，仅显示前 ${STUDIO_MAX_ATTACHED_TABLES} 个`)
  }
  const tables: CatalogAttachedTable[] = []
  for (const row of rows) {
    const schema = typeof row[0] === 'string' ? row[0] : ''
    const table = typeof row[1] === 'string' ? row[1] : ''
    if (!schema || !table) continue
    let columns: ColumnMeta[] = []
    let spatial = false
    if (!opts.remote) {
      try {
        const desc = await session.conn.queryInternal(
          `DESCRIBE ${quoteIdent(alias)}.${quoteIdent(schema)}.${quoteIdent(table)}`,
          { maxRows: 2000, timeoutMs: 10_000 },
        )
        const meta = buildColumnMeta(desc.rows.map((r) => ({
          name: String(r[0] ?? ''),
          type: String(r[1] ?? ''),
        })))
        columns = meta.columns
        spatial = meta.spatial
      } catch { /* 单表元数据失败不阻塞附加 / Ignore per-table metadata failure */ }
    }
    const sqlName = schema.toLowerCase() === 'main'
      ? `${quoteIdent(alias)}.${quoteIdent(table)}`
      : `${quoteIdent(alias)}.${quoteIdent(schema)}.${quoteIdent(table)}`
    tables.push({
      name: table,
      schema,
      sqlName,
      columns,
      spatial,
    })
  }
  if (tables.length === 0) {
    warnings.push('数据库中暂无可查询的表或视图')
  }
  return { tables, warnings }
}

async function detachAliasBestEffort(session: StudioSession, alias: string): Promise<void> {
  try {
    await session.conn.execInternal(`DETACH DATABASE IF EXISTS ${quoteIdent(alias)}`, undefined, 10_000)
  } catch {
    try {
      await session.conn.execInternal(`DETACH ${quoteIdent(alias)}`, undefined, 10_000)
    } catch { /* ignore */ }
  }
}

function resolveValidatedExplicitAlias(
  session: StudioSession,
  engine: DuckDbEngine,
  liveDbNames: Set<string>,
  rawAlias: string,
  expectedKey?: string,
): string {
  const wanted = slugifySqlName(rawAlias)
  if (!wanted || wanted !== rawAlias.trim().toLowerCase()) {
    throw new StudioError('INVALID_ALIAS', '数据库别名不合法', 400)
  }
  if (['memory', 'temp', 'system'].includes(wanted) || session.databases.has(wanted) || session.usedNames.has(wanted)) {
    throw new StudioError('DATABASE_ALIAS_CONFLICT', `数据库别名 "${wanted}" 已被占用`, 409)
  }
  const sharedByAlias = findSharedAttachedDbByAlias(engine, wanted)
  if (sharedByAlias && sharedByAlias.key !== expectedKey) {
    throw new StudioError('DATABASE_ALIAS_CONFLICT', `数据库别名 "${wanted}" 已被占用`, 409)
  }
  if (!sharedByAlias && liveDbNames.has(wanted)) {
    throw new StudioError('DATABASE_ALIAS_CONFLICT', `数据库别名 "${wanted}" 已被占用`, 409)
  }
  return wanted
}

function classifyAttachDuckDbError(err: unknown, label: string, isRemote: boolean): StudioError {
  if (err instanceof StudioError) return err
  const raw = err instanceof Error ? err.message : String(err)
  if (/storage version greater than the latest version supported/i.test(raw)
    || /Trying to read a database file with version number \d+/i.test(raw)) {
    return new StudioError(
      'UNSUPPORTED_STORAGE_VERSION',
      '该 DuckDB 数据库由更新版本的 DuckDB 生成，当前内置引擎版本暂不支持直接读取',
      400,
    )
  }
  if (/is not a valid DuckDB database file/i.test(raw)) {
    return new StudioError('INVALID_DATABASE_FILE', '该文件不是有效的 DuckDB 数据库文件', 400)
  }
  if (isRemote && /\bHTTP\s*403\b|403 Forbidden/i.test(raw)) {
    return new StudioError('REMOTE_HTTP_ERROR', '远程链接返回 HTTP 403（无权限或临时签名已过期，请重新附加）', 400)
  }
  // 脱敏 URL 中的 query string，避免签名 token 泄漏到客户端错误文案
  const sanitized = raw.replace(/(https?:\/\/[^\s"'?]+)\?[^\s"']+/gi, '$1?<redacted>')
  return new StudioError(
    'FILE_READ_FAILED',
    `只读附加 ${label} 数据库失败：${sanitized.slice(0, 300)}`,
    isRemote ? 502 : 400,
  )
}

function mapPreflightError(err: unknown): StudioError {
  if (err instanceof StudioError) return err
  if (err instanceof FetchDataError) {
    switch (err.code) {
      case 'SSRF_BLOCKED': {
        const isFakeIp = /\b198\.1[89]\./.test(err.message)
        if (isFakeIp) {
          return new StudioError(
            'SSRF_BLOCKED',
            '目标域名被解析到保留网段（198.18.0.0/15，常见于本机透明代理 fake-IP 模式），已按安全策略拒绝',
            400,
          )
        }
        return new StudioError('SSRF_BLOCKED', '目标为内网/回环地址，已被安全策略拒绝', 400)
      }
      case 'INVALID_URL':
      case 'UNSUPPORTED_FILE_TYPE':
      case 'HTML_REJECTED':
      case 'CONTENT_TYPE':
      case 'REMOTE_RANGE_UNSUPPORTED':
        return new StudioError(err.code, err.message, 400)
      case 'TIMEOUT':
        return new StudioError('REMOTE_TIMEOUT', err.message, 504)
      case 'HTTP_ERROR': {
        if (err.status === 403) {
          return new StudioError('REMOTE_HTTP_ERROR', '远程链接返回 HTTP 403（无权限或临时签名已过期，请重新附加）', 400)
        }
        if (err.status === 404 || err.status === 416) {
          return new StudioError('REMOTE_HTTP_ERROR', err.message, 400)
        }
        return new StudioError('REMOTE_HTTP_ERROR', err.message, 502)
      }
      case 'DNS_ERROR':
      case 'REDIRECT':
      case 'NETWORK_ERROR':
      default:
        return new StudioError('REMOTE_NETWORK_ERROR', err.message, 502)
    }
  }
  const msg = err instanceof Error ? err.message : String(err)
  return new StudioError('REMOTE_NETWORK_ERROR', `远程连接失败：${msg.slice(0, 240)}`, 502)
}

/**
 * 软校验远程文件前 16 字节：
 * - 硬拒 HTML 登录/错误页与 SQLite 文件头；
 * - 若已读满 12 字节且 offset 8..11 不是 "DUCK"，给出清晰格式错误。
 */
function verifyRemoteDuckDbHeader(headBytes: Buffer): void {
  if (headBytes.byteLength === 0) {
    throw new StudioError('INVALID_DATABASE_FILE', '远程文件为空，不是有效的 DuckDB 数据库文件', 400)
  }
  const headAscii = headBytes.toString('latin1')
  const trimmedStart = headAscii.trimStart().toLowerCase()
  if (trimmedStart.startsWith('<!doctype') || trimmedStart.startsWith('<html') || trimmedStart.startsWith('<?xml')) {
    throw new StudioError('HTML_REJECTED', '拒绝 HTML 响应（可能被重定向到登录页/错误页）', 400)
  }
  if (headAscii.startsWith(SQLITE_MAGIC)) {
    throw new StudioError('UNSUPPORTED_FILE_TYPE', '不支持通过远程 HTTPS 附加 SQLite 数据库（仅支持 DuckDB .duckdb/.ddb）', 400)
  }
  if (headBytes.byteLength >= 12) {
    const magic = headBytes.subarray(8, 12).toString('latin1')
    if (magic !== 'DUCK') {
      throw new StudioError('INVALID_DATABASE_FILE', '该链接不是有效的 DuckDB 数据库文件', 400)
    }
  }
}

/**
 * 只读附加工作区内的 DuckDB / SQLite 数据库（接入进程级共享 ATTACH 引用计数注册表）。
 * Read-only attach of a workspace DuckDB / SQLite database file (backed by shared ref-counted ATTACH registry).
 */
export async function attachWorkspaceDatabase(
  session: StudioSession,
  deps: DatabaseRuntimeDeps,
  input: AttachDatabaseInput,
  opts: { alias?: string } = {},
): Promise<AttachDatabaseOutcome> {
  if (!input || typeof input.path !== 'string' || !input.path.trim()) {
    throw new StudioError('FILE_NOT_FOUND', '缺少数据库文件路径', 400)
  }
  const forbiddenRoots = deps.tmpRoot ? [deps.tmpRoot] : []
  const resolved = await resolveWorkspaceFile(input.workspaceRoot, input.path, { forbiddenRoots })
  const kindForExt = databaseKindForExt(resolved.ext)
  if (!kindForExt) {
    throw new StudioError(
      'UNSUPPORTED_FILE_TYPE',
      `不支持的数据库文件类型 ${resolved.ext || '(无扩展名)'}（仅支持 DuckDB .duckdb/.ddb 与 SQLite .sqlite/.sqlite3/.db）`,
      400,
    )
  }
  if (resolved.size > STUDIO_MAX_DUCKDB_BYTES) {
    throw new StudioError('FILE_TOO_LARGE', '数据库文件过大（上限 4GB）', 400)
  }
  await ensureReadable(resolved.realPath)
  const existing = [...session.databases.values()].find(
    (d) => d.status === 'ready' && (d.sourceType ?? 'local') === 'local' && d.realPath === resolved.realPath,
  )
  if (existing) {
    return { entry: existing, existing: true, warnings: [], persistable: true }
  }
  if (session.databases.size >= STUDIO_MAX_ATTACHED_DATABASES) {
    throw new StudioError('DATABASE_LIMIT_REACHED', `附加数据库数量已达上限（${STUDIO_MAX_ATTACHED_DATABASES} 个），请先移除部分数据库`, 409)
  }
  const kind = await detectDatabaseKind(resolved.realPath, resolved.ext)
  if (kind === 'sqlite') {
    const ok = await deps.ensureSqlite().catch(() => false)
    if (!ok) {
      throw new StudioError(
        'SQLITE_EXTENSION_UNAVAILABLE',
        'SQLite 数据库支持需要 DuckDB sqlite 扩展（首次使用需联网安装或配置离线扩展）',
        400,
      )
    }
  }

  const resKey = localDbResourceKey(resolved.realPath)
  const liveDbNames = await listLiveDatabaseNames(session)
  let shared = findSharedAttachedDbByKey(deps.engine, resKey)
  if (shared && !liveDbNames.has(shared.alias.toLowerCase())) {
    purgeSharedAttachedDb(deps.engine, resKey)
    shared = undefined
  }

  let alias: string
  let needPhysicalAttach = true
  if (shared) {
    if (opts.alias && slugifySqlName(opts.alias) !== shared.alias.toLowerCase()) {
      // 其他会话已以不同别名挂载同一文件：复用共享别名或校验冲突
      alias = shared.alias
    } else {
      alias = shared.alias
    }
    reserveAliasName(session, alias)
    needPhysicalAttach = false
  } else if (opts.alias) {
    alias = resolveValidatedExplicitAlias(session, deps.engine, liveDbNames, opts.alias, resKey)
    reserveAliasName(session, alias)
  } else {
    alias = allocateDatabaseAlias(session, deps.engine, liveDbNames, baseNameNoExt(resolved.realPath))
  }

  const attached = kind === 'sqlite'
    ? `ATTACH ${sqlStringLit(resolved.realPath)} AS ${quoteIdent(alias)} (TYPE SQLITE, READ_ONLY)`
    : `ATTACH ${sqlStringLit(resolved.realPath)} AS ${quoteIdent(alias)} (READ_ONLY)`
  let attachedNow = false
  try {
    if (needPhysicalAttach) {
      await session.conn.execInternal(attached, undefined, 30_000)
      attachedNow = true
    }
    const { tables, warnings } = await readDatabaseMetadata(session, alias, { kind, remote: false })
    acquireSharedAttachedDb(deps.engine, {
      key: resKey,
      alias,
      kind,
      sourceType: 'local',
      target: resolved.realPath,
      sessionId: deps.sessionId,
    })
    const entry: StudioAttachedDatabaseEntry = {
      id: alias,
      alias,
      name: basename(resolved.realPath),
      kind,
      sourceType: 'local',
      filePath: resolved.relativePath,
      realPath: resolved.realPath,
      readOnly: true,
      status: 'ready',
      tables,
      createdAt: deps.now(),
    }
    // 清理同路径的失败占位记录（例如上次启动文件缺失，本次重新附加成功）。 / Clear failed placeholder entries for the same path after a successful re-attach.
    for (const [id, existingEntry] of session.databases) {
      if (existingEntry.status === 'error' && (existingEntry.sourceType ?? 'local') === 'local' && existingEntry.filePath === resolved.relativePath) {
        session.databases.delete(id)
        releaseSqlName(session.usedNames, existingEntry.alias)
      }
    }
    session.databases.set(entry.id, entry)
    return { entry, existing: false, warnings, persistable: true }
  } catch (err) {
    if (attachedNow) {
      try { await detachAliasBestEffort(session, alias) } catch { /* ignore */ }
    }
    releaseSqlName(session.usedNames, alias)
    throw classifyAttachDuckDbError(err, kind === 'sqlite' ? 'SQLite' : 'DuckDB', false)
  }
}

/**
 * 远程只读 HTTPS `.duckdb` 附加：
 * - Air-Gapped 硬锁拦截；
 * - Range GET（16B）逐跳 SSRF 预检 + 头部魔数软校验；
 * - 共享引用计数注册表防多会话冲突；
 * - 仅无 query 的原始输入 URL 允许持久化，绝不持久化重定向后的 finalUrl。
 */
export async function attachRemoteDatabase(
  session: StudioSession,
  deps: DatabaseRuntimeDeps,
  input: AttachRemoteDatabaseInput,
  opts: { alias?: string; preflightTimeoutMs?: number; attachTimeoutMs?: number } = {},
): Promise<AttachDatabaseOutcome> {
  if (deps.isAirGapped?.() === true) {
    throw new StudioError('AIR_GAPPED_BLOCKED', '当前处于 Air-Gapped 离线安全模式，已禁止附加远程数据库', 403)
  }
  const rawUrl = typeof input?.url === 'string' ? input.url.trim() : ''
  if (!rawUrl) {
    throw new StudioError('INVALID_URL', '缺少远程数据库 URL', 400)
  }

  let preflight
  try {
    preflight = await preflightRemoteFile(rawUrl, {
      httpsOnly: true,
      allowedExtensions: REMOTE_DUCKDB_EXTS,
      requireRangeSupport: true,
      timeoutMs: opts.preflightTimeoutMs ?? deps.remotePreflightTimeoutMs ?? DEFAULT_REMOTE_PREFLIGHT_TIMEOUT_MS,
      fetchImpl: deps.remoteFetch,
      resolveHost: deps.remoteResolveHost,
    })
  } catch (err) {
    throw mapPreflightError(err)
  }

  verifyRemoteDuckDbHeader(preflight.headBytes)

  const existing = [...session.databases.values()].find(
    (d) => d.status === 'ready' && d.sourceType === 'remote' && d.canonicalUrl === preflight.inputUrl,
  )
  if (existing) {
    return { entry: existing, existing: true, warnings: [], persistable: !preflight.hasInputQuery }
  }
  if (session.databases.size >= STUDIO_MAX_ATTACHED_DATABASES) {
    throw new StudioError('DATABASE_LIMIT_REACHED', `附加数据库数量已达上限（${STUDIO_MAX_ATTACHED_DATABASES} 个），请先移除部分数据库`, 409)
  }

  const httpfsOk = deps.ensureHttpfs ? await deps.ensureHttpfs().catch(() => false) : false
  if (!httpfsOk) {
    throw new StudioError(
      'HTTPFS_EXTENSION_UNAVAILABLE',
      '远程数据库需要 DuckDB httpfs 扩展（首次使用需联网安装或配置离线扩展）',
      400,
    )
  }

  const resKey = remoteDbResourceKey(preflight.inputUrl)
  const liveDbNames = await listLiveDatabaseNames(session)
  let shared = findSharedAttachedDbByKey(deps.engine, resKey)
  if (shared && !liveDbNames.has(shared.alias.toLowerCase())) {
    purgeSharedAttachedDb(deps.engine, resKey)
    shared = undefined
  }

  let alias: string
  let needPhysicalAttach = true
  if (shared) {
    alias = shared.alias
    reserveAliasName(session, alias)
    needPhysicalAttach = false
  } else if (opts.alias) {
    alias = resolveValidatedExplicitAlias(session, deps.engine, liveDbNames, opts.alias, resKey)
    reserveAliasName(session, alias)
  } else {
    alias = allocateDatabaseAlias(session, deps.engine, liveDbNames, remoteFileBaseName(preflight.displayUrl))
  }

  const attachSql = `ATTACH ${sqlStringLit(preflight.finalUrl)} AS ${quoteIdent(alias)} (READ_ONLY)`
  let attachedNow = false
  try {
    if (needPhysicalAttach) {
      await session.conn.execInternal(
        attachSql,
        undefined,
        opts.attachTimeoutMs ?? deps.remoteAttachTimeoutMs ?? DEFAULT_REMOTE_ATTACH_TIMEOUT_MS,
      )
      attachedNow = true
    }
    const { tables, warnings } = await readDatabaseMetadata(session, alias, { kind: 'duckdb', remote: true })
    if (preflight.hasInputQuery) {
      warnings.push('含查询参数的远程链接仅在当前会话有效，重启后不会自动恢复')
    } else if (preflight.hasFinalQuery) {
      warnings.push('重定向后的目标链接含临时签名参数，如后续查询失败请点击刷新或重新附加')
    }
    acquireSharedAttachedDb(deps.engine, {
      key: resKey,
      alias,
      kind: 'duckdb',
      sourceType: 'remote',
      target: preflight.inputUrl,
      sessionId: deps.sessionId,
    })
    const entry: StudioAttachedDatabaseEntry = {
      id: alias,
      alias,
      name: remoteDisplayName(preflight.displayUrl),
      kind: 'duckdb',
      sourceType: 'remote',
      filePath: '',
      realPath: '',
      remoteUrl: preflight.displayUrl,
      canonicalUrl: preflight.inputUrl,
      readOnly: true,
      status: 'ready',
      tables,
      createdAt: deps.now(),
    }
    for (const [id, existingEntry] of session.databases) {
      if (existingEntry.status === 'error' && existingEntry.sourceType === 'remote' && existingEntry.canonicalUrl === preflight.inputUrl) {
        session.databases.delete(id)
        releaseSqlName(session.usedNames, existingEntry.alias)
      }
    }
    session.databases.set(entry.id, entry)
    return {
      entry,
      existing: false,
      warnings,
      persistable: !preflight.hasInputQuery,
    }
  } catch (err) {
    if (attachedNow) {
      try { await detachAliasBestEffort(session, alias) } catch { /* ignore */ }
    }
    releaseSqlName(session.usedNames, alias)
    throw classifyAttachDuckDbError(err, 'DuckDB', true)
  }
}

/** 分离并移除已附加数据库（引用计数归零才真正 DETACH，绝不打断其他会话，不触碰原文件）。 */
export async function detachWorkspaceDatabase(
  session: StudioSession,
  engine: DuckDbEngine,
  aliasOrId: string,
  sessionId: string,
): Promise<StudioAttachedDatabaseEntry> {
  const raw = typeof aliasOrId === 'string' ? aliasOrId.trim() : ''
  const entry = [...session.databases.values()].find((d) => d.alias === raw || d.id === raw)
    ?? [...session.databases.values()].find((d) => d.alias.toLowerCase() === raw.toLowerCase())
  if (!entry) throw new StudioError('DATABASE_NOT_FOUND', `未找到已附加数据库 "${raw}"`, 404)
  if (entry.status === 'ready') {
    const rel = releaseSharedAttachedDb(engine, entry.alias, sessionId)
    if (rel.shouldDetach) {
      try {
        await session.conn.execInternal(`DETACH DATABASE IF EXISTS ${quoteIdent(entry.alias)}`, undefined, 15_000)
      } catch {
        try {
          await session.conn.execInternal(`DETACH ${quoteIdent(entry.alias)}`, undefined, 15_000)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          throw new StudioError('FILE_READ_FAILED', `分离数据库 "${entry.alias}" 失败：${msg.slice(0, 240)}`, 400)
        }
      }
    }
  }
  session.databases.delete(entry.id)
  releaseSqlName(session.usedNames, entry.alias)
  return entry
}

/** 会话销毁时释放该会话持有的全部附加库引用，引用归零的 catalog 立即 DETACH 防止实例泄漏。 */
export async function releaseAllSessionDatabases(
  session: StudioSession,
  engine: DuckDbEngine,
  sessionId: string,
): Promise<void> {
  const toDetach = releaseAllSharedAttachedDbsForSession(engine, sessionId)
  for (const alias of toDetach) {
    try {
      await detachAliasBestEffort(session, alias)
    } catch { /* 清理失败不阻断会话释放 / ignore detach failure during dispose */ }
  }
  session.databases.clear()
}

/** 刷新已附加数据库的表/列元数据（远程重定向过期场景可由调用方重新附加）。 */
export async function refreshWorkspaceDatabase(
  session: StudioSession,
  aliasOrId: string,
): Promise<{ entry: StudioAttachedDatabaseEntry; warnings: string[] }> {
  const raw = typeof aliasOrId === 'string' ? aliasOrId.trim() : ''
  const entry = [...session.databases.values()].find((d) => d.alias === raw || d.id === raw)
  if (!entry) throw new StudioError('DATABASE_NOT_FOUND', `未找到已附加数据库 "${raw}"`, 404)
  if (entry.status !== 'ready') {
    throw new StudioError('DATABASE_NOT_ATTACHED', entry.error || `数据库 "${entry.alias}" 当前未附加`, 400)
  }
  const dbs = await session.conn.queryInternal('SELECT database_name FROM duckdb_databases()', { maxRows: 500, timeoutMs: 10_000 })
  const present = dbs.rows.some((r) => typeof r[0] === 'string' && r[0].toLowerCase() === entry.alias.toLowerCase())
  if (!present) throw new StudioError('DATABASE_NOT_ATTACHED', `数据库 "${entry.alias}" 连接已失效，请移除后重新附加`, 400)
  const { tables, warnings } = await readDatabaseMetadata(session, entry.alias, {
    kind: entry.kind,
    remote: entry.sourceType === 'remote',
  })
  entry.tables = tables
  entry.error = undefined
  return { entry, warnings }
}

/**
 * 将当前主库（memory 内存库）物化导出为工作区内的 .duckdb 文件。
 * Materialize the current main (`memory`) database into a workspace `.duckdb` file.
 */
export async function saveMemoryDatabase(
  session: StudioSession,
  deps: DatabaseRuntimeDeps,
  input: { workspaceRoot: string; path: string; overwrite?: boolean },
): Promise<StudioSaveDatabaseResult> {
  const started = Date.now()
  const forbiddenRoots = deps.tmpRoot ? [deps.tmpRoot] : []
  const out = await resolveWorkspaceOutputFile(input.workspaceRoot, input.path, { forbiddenRoots })
  if (out.ext !== '.duckdb') {
    throw new StudioError('UNSUPPORTED_FILE_TYPE', '保存格式仅支持 .duckdb 文件', 400)
  }
  if (out.exists && input.overwrite !== true) {
    throw new StudioError('FILE_EXISTS', `目标文件已存在：${out.relativePath}（请勾选覆盖已存在文件或更换文件名）`, 409)
  }
  if (!deps.engine.isRunning()) {
    try { await deps.engine.run('SELECT 1') } catch { /* allow empty DB */ }
  }
  const snapshot = await listMemorySnapshot(deps.engine)
  const owner = `export:${deps.sessionId}`
  for (const t of snapshot.tables) deps.engine.pinTable(t.name, owner)
  const exportAlias = `__duckmap_export_${randomBytes(4).toString('hex')}`
  const tmpPath = `${out.realPath}.tmp-${Date.now()}-${randomBytes(3).toString('hex')}.duckdb`
  const warnings: string[] = []
  if (snapshot.tables.length === 0 && snapshot.views.length === 0) {
    warnings.push('主库（内存库）中暂无用户表或视图，将导出空数据库')
  }
  try {
    await rm(tmpPath, { force: true }).catch(() => {})
    try {
      await session.conn.runExclusive(async (conn) => {
        await conn.run(`ATTACH ${sqlStringLit(tmpPath)} AS ${quoteIdent(exportAlias)}`)
        try {
          await conn.run(`COPY FROM DATABASE memory TO ${quoteIdent(exportAlias)}`)
        } finally {
          try { await conn.run(`DETACH ${quoteIdent(exportAlias)}`) } catch { /* ignore */ }
        }
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new StudioError('DATABASE_EXPORT_FAILED', `保存数据库失败：${msg.slice(0, 300)}`, 400)
    }
    // mv temp -> target (handle overwrite on Windows / rename replace failure)
    try {
      if (out.exists) await rm(out.realPath, { force: true }).catch(() => {})
      await rename(tmpPath, out.realPath)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new StudioError('DATABASE_EXPORT_FAILED', `写入目标文件失败：${msg.slice(0, 240)}`, 400)
    }
    let bytes = 0
    try { bytes = (await stat(out.realPath)).size } catch { /* ignore */ }
    return {
      path: out.relativePath,
      tableCount: snapshot.tables.length,
      viewCount: snapshot.views.length,
      bytes,
      elapsedMs: Date.now() - started,
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  } finally {
    deps.engine.unpinOwner(owner)
    await rm(tmpPath, { force: true }).catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// 持久化注册表：按工作区 realpath 保存别名/相对路径或无 query 的远程 HTTPS URL，下次启动自动重新只读附加。
// Persistence registry: workspace realpath -> alias/path records, auto re-attached read-only on next start.
// ---------------------------------------------------------------------------

export interface PersistedAttachedDatabase {
  alias: string
  /** local: 工作区相对路径；remote: 用户原始无 query/hash 的 canonical https URL。 */
  path: string
  kind: 'duckdb' | 'sqlite'
  sourceType?: 'local' | 'remote'
  readOnly: true
}

export type DatabaseRegistry = Record<string, PersistedAttachedDatabase[]>

export async function readDatabaseRegistry(file: string | undefined): Promise<DatabaseRegistry> {
  if (!file) return {}
  try {
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw) as { workspaces?: unknown }
    const out: DatabaseRegistry = {}
    const ws = parsed?.workspaces
    if (!ws || typeof ws !== 'object') return out
    for (const [root, list] of Object.entries(ws as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue
      const items: PersistedAttachedDatabase[] = []
      for (const it of list) {
        if (!it || typeof it !== 'object') continue
        const o = it as Record<string, unknown>
        const alias = typeof o.alias === 'string' && slugifySqlName(o.alias) === o.alias.trim().toLowerCase() ? o.alias.trim() : ''
        const path = typeof o.path === 'string' ? o.path.trim() : ''
        const kind = o.kind === 'sqlite' ? 'sqlite' : o.kind === 'duckdb' ? 'duckdb' : null
        const sourceType: 'local' | 'remote' = o.sourceType === 'remote' ? 'remote' : 'local'
        if (!alias || !path || !kind) continue
        if (sourceType === 'remote') {
          // 防护：持久化文件若被手动篡改加入非 https 或带 query 的 URL，直接忽略
          if (!/^https:\/\//i.test(path) || path.includes('?') || path.includes('#') || kind !== 'duckdb') continue
        }
        if (items.some((x) => x.alias === alias)) continue
        items.push({
          alias,
          path,
          kind,
          ...(sourceType === 'remote' ? { sourceType } : {}),
          readOnly: true,
        })
      }
      if (items.length > 0) out[root] = items
    }
    return out
  } catch {
    return {}
  }
}

export async function writeDatabaseRegistry(file: string | undefined, registry: DatabaseRegistry): Promise<void> {
  if (!file) return
  try {
    const dir = dirname(file)
    await mkdir(dir, { recursive: true })
    const tmp = join(dir, `.${basename(file)}.${process.pid}.${Date.now()}.tmp`)
    await writeFile(tmp, JSON.stringify({ version: 1, workspaces: registry }, null, 2), 'utf8')
    try {
      await rename(tmp, file)
    } catch {
      await writeFile(file, JSON.stringify({ version: 1, workspaces: registry }, null, 2), 'utf8')
      await rm(tmp, { force: true }).catch(() => {})
    }
  } catch {
    /* 持久化失败不阻断当前附加 / Persistence failure does not block current attach */
  }
}

export async function updatePersistedDatabases(
  file: string | undefined,
  workspaceRealRoot: string,
  mutate: (records: PersistedAttachedDatabase[]) => PersistedAttachedDatabase[],
): Promise<void> {
  if (!file) return
  const registry = await readDatabaseRegistry(file)
  const next = mutate(registry[workspaceRealRoot] ?? []).map((x) => ({ ...x, readOnly: true as const }))
  if (next.length > 0) registry[workspaceRealRoot] = next
  else delete registry[workspaceRealRoot]
  await writeDatabaseRegistry(file, registry)
}
