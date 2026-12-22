/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 多数据库源 HTTP 路由：
 * - GET  /webgis/datasources           列出全部已保存数据源
 * - POST /webgis/datasources/test      测试草稿或已保存数据源连接（先测后存）
 * - POST /webgis/datasources           保存新增/编辑的数据源
 * - POST /webgis/datasources/remove    删除数据源
 * - POST /webgis/datasources/default   设为默认数据源
 * - POST /webgis/datasources/tables    浏览数据源下的表与几何列
 * - POST /webgis/datasources/add-table 将选中的含几何表添加到当前会话地图
 *
 * Multi-database data source HTTP routes:
 * - GET  /webgis/datasources           List all saved data sources
 * - POST /webgis/datasources/test      Test connection for draft or saved data source (test before saving)
 * - POST /webgis/datasources           Save added/edited data source
 * - POST /webgis/datasources/remove    Delete a data source
 * - POST /webgis/datasources/default   Set as default data source
 * - POST /webgis/datasources/tables    Browse tables and geometry columns in a data source
 * - POST /webgis/datasources/add-table Add selected spatial tables as layers in the current session map
 */
import { json, jsonError, readBody } from './http-utils.js'
import { fail, requestLocale, say, sayT } from './i18n.js'
import { localizedErrorTextOr } from './runtime-error-i18n.js'
import { validateDataSourceInput } from '@duckmap/shared/datasources'
import { appendLayer, summarize } from './geo-processing.js'
import type { RouteHandler } from './route-shared.js'

export const handleDataSourcesGet: RouteHandler = async (_req, res, _url, _pathname, _sessionId, _state, api) => {
  const list = await api.datasources.listViews()
  json(res, list)
}

export const handleDataSourcesTest: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 32 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      // 仅传 id 时直接测已保存数据源；否则按草稿校验并测试（空密码时回退已有数据源凭据） / When only id is passed, test the saved data source directly; otherwise validate and test as a draft (empty password falls back to stored credentials).
      if (typeof data.id === 'string' && data.id.trim() && !data.host && !data.filePath && !data.type) {
        const existing = await api.datasources.getSource(data.id.trim())
        if (!existing) return void fail(req, res, 404, 'datasource.not_found', '未找到指定数据源', 'Data source not found')
        const r = await api.datasources.testDraft(existing, undefined, requestLocale(req))
        return void json(res, r)
      }
      const v = validateDataSourceInput(data, requestLocale(req))
      if (!v.ok) return void json(res, { ok: false, code: 'datasource.invalid', message: v.message })
      const r = await api.datasources.testDraft(v.source, v.password, requestLocale(req))
      json(res, r)
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '测试连接失败', 'Connection test failed')
      fail(req, res, 400, 'datasource.test_failed', msg, msg)
    }
  })()
}

export const handleDataSourcesPost: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 32 * 1024)
      const data = JSON.parse(raw) as Record<string, unknown>
      const v = validateDataSourceInput(data, requestLocale(req))
      if (!v.ok) return void fail(req, res, 400, 'datasource.invalid', v.message, v.message)
      const saved = await api.datasources.saveSource(v.source, {
        password: v.password,
        setDefault: data.setDefault === true,
      })
      json(res, { ok: true, ...saved })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '保存数据源失败', 'Failed to save data source')
      fail(req, res, 400, 'datasource.save_failed', msg, msg)
    }
  })()
}

export const handleDataSourcesRemove: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 8 * 1024)
      const data = JSON.parse(raw) as { id?: unknown }
      const id = typeof data.id === 'string' ? data.id.trim() : ''
      if (!id) return void fail(req, res, 400, 'BAD_REQUEST', '缺少数据源 id', 'Missing data source id')
      const next = await api.datasources.deleteSource(id)
      json(res, { ok: true, ...next })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '删除数据源失败', 'Failed to delete data source')
      fail(req, res, 400, 'datasource.delete_failed', msg, msg)
    }
  })()
}

export const handleDataSourcesDefault: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 8 * 1024)
      const data = JSON.parse(raw) as { id?: unknown }
      const id = typeof data.id === 'string' ? data.id.trim() : ''
      if (!id) return void fail(req, res, 400, 'BAD_REQUEST', '缺少数据源 id', 'Missing data source id')
      const next = await api.datasources.setDefault(id)
      json(res, { ok: true, ...next })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '设置默认数据源失败', 'Failed to set default data source')
      fail(req, res, 400, 'datasource.default_failed', msg, msg)
    }
  })()
}

export const handleDataSourcesTables: RouteHandler = (req, res, _url, _pathname, _sessionId, _state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 16 * 1024)
      const data = JSON.parse(raw || '{}') as { sourceId?: unknown; refresh?: unknown }
      const sourceId = typeof data.sourceId === 'string' && data.sourceId.trim() ? data.sourceId.trim() : undefined
      const { source, tables } = await api.datasources.listTables(sourceId, data.refresh === true, requestLocale(req))
      const geomTables = tables.filter((t) => t.hasGeometry)
      json(res, {
        ok: true,
        sourceId: source.id,
        sourceName: source.name,
        sourceType: source.type,
        tables,
        geometryTableCount: geomTables.length,
      })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '读取数据表列表失败', 'Failed to list tables')
      fail(req, res, 400, 'datasource.tables_failed', msg, msg)
    }
  })()
}

export const handleDataSourcesAddTable: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  return void (async () => {
    try {
      const raw = await readBody(req, 32 * 1024)
      const data = JSON.parse(raw) as {
        sourceId?: unknown
        tables?: unknown
        sridOverride?: unknown
        geometryColumn?: unknown
        where?: unknown
        layerName?: unknown
      }
      const sourceId = typeof data.sourceId === 'string' && data.sourceId.trim() ? data.sourceId.trim() : undefined
      const sridNum = Number(data.sridOverride)
      const sridOverride = Number.isInteger(sridNum) && sridNum > 0 ? sridNum : undefined
      const geometryColumn = typeof data.geometryColumn === 'string' && data.geometryColumn.trim()
        ? data.geometryColumn.trim()
        : undefined
      const where = typeof data.where === 'string' && data.where.trim()
        ? data.where.trim()
        : undefined

      let targetNames: string[] = []
      if (data.tables === 'all') {
        const { tables } = await api.datasources.listTables(sourceId, false, requestLocale(req))
        targetNames = tables.filter((t) => t.hasGeometry).map((t) => t.fullName)
      } else if (Array.isArray(data.tables)) {
        targetNames = data.tables
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim())
      } else if (typeof data.tables === 'string' && data.tables.trim()) {
        targetNames = [data.tables.trim()]
      }

      if (targetNames.length === 0) {
        return void fail(req, res, 400, 'datasource.no_tables', '请选择至少一张含几何数据的表', 'Select at least one table with geometry data')
      }

      const added = []
      const errors: string[] = []
      let anyTruncated = false
      let colorOffset = state.layers.length
      for (const tblName of targetNames) {
        try {
          const { layer, rowCount, truncated } = await api.datasources.queryToLayer(sourceId, tblName, {
            sridOverride,
            ...(targetNames.length === 1 && geometryColumn ? { geometryColumn } : {}),
            ...(where ? { where } : {}),
            layerName: targetNames.length === 1 && typeof data.layerName === 'string' ? data.layerName : undefined,
            colorIdx: colorOffset++,
            locale: requestLocale(req),
          })
          if (truncated) anyTruncated = true
          state.layers = appendLayer(state.layers, layer)
          added.push({ id: layer.id, name: layer.name, featureCount: rowCount, summary: summarize(layer) })
        } catch (err) {
          errors.push(`${tblName}: ${localizedErrorTextOr(err, requestLocale(req), '加载失败', 'Failed to load')}`)
        }
      }

      if (added.length === 0) {
        return void fail(req, res, 400, 'datasource.add_failed', errors.join('；') || '未添加任何表', errors.join('; ') || 'No tables were added')
      }
      api.bumpActivateGis(sessionId)
      const locale = requestLocale(req)
      const baseMsg = added.length === 1
        ? sayT(req, '已添加数据表「{name}」（{count} 个要素）', 'Added table "{name}" ({count} features)', { name: added[0]!.name, count: added[0]!.featureCount })
        : sayT(req, '已添加 {n} 张含几何数据的表（共 {count} 个要素）', 'Added {n} spatial table(s) ({count} features total)', { n: added.length, count: added.reduce((s, a) => s + a.featureCount, 0) })
      const truncNote = anyTruncated
        ? say(req, '（已达单表上限截断，可通过「设置 → 查询条件」筛选）', ' (truncated at the per-table limit; filter via Settings → Query condition)')
        : ''
      const msg = `${baseMsg}${truncNote}`
      json(res, {
        ok: true,
        added: added.map((a) => ({ id: a.id, name: a.name, featureCount: a.featureCount })),
        errors,
        message: errors.length > 0
          ? (locale === 'en' ? `${msg}; skipped tables: ${errors.join('; ')}` : `${msg}；部分表跳过：${errors.join('；')}`)
          : msg,
      })
    } catch (err) {
      const msg = localizedErrorTextOr(err, requestLocale(req), '添加数据库表失败', 'Failed to add database tables')
      fail(req, res, 400, 'datasource.add_failed', msg, msg)
    }
  })()
}
