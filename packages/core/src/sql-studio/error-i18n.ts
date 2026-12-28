/**
 * SQL Studio 错误/警告英文映射。
 * SQL Studio error/warning English mapping.
 *
 * 业务错误仍以中文为内部稳定原文；在 HTTP 边界按请求语言映射为英文，
 * 底层 DuckDB / 外部服务原始报错保留原文，只翻译本产品生成的前缀与说明。
 */
import type { DuckMapLocale } from '@duckmap/shared/locale'
import { toStudioError, type StudioErrorLike } from './errors.js'
import { localizeDocValidationMessage } from '@duckmap/shared/studio-docs'

const EXACT_EN: Record<string, string> = {
  // workspace-files
  '文件路径为空': 'File path is empty',
  '文件路径包含非法段（空、. 或 ..）': 'File path contains an invalid segment (empty, . or ..)',
  '禁止访问 node_modules 目录': 'Access to node_modules is forbidden',
  '文件路径包含非法字符': 'File path contains invalid characters',
  '路径段不能全为空白/点，或以点/空格结尾': 'Path segment cannot be all whitespace/dots, or end with a dot/space',
  '缺少文件路径': 'Missing file path',
  '文件路径包含非法控制字符': 'File path contains invalid control characters',
  '不支持 file:// 路径': 'file:// paths are not supported',
  '文件路径不在当前工作区内': 'File path is outside the current workspace',
  '文件路径无效': 'Invalid file path',
  '文件路径必须指向工作区内的文件': 'File path must point to a file inside the workspace',
  '相对路径不能包含空段、. 或 ..': 'Relative paths cannot contain empty segments, . or ..',
  '不支持 ~ 路径': '~ paths are not supported',
  '仅支持 .sql / .nb / .dash 工作文件': 'Only .sql / .nb / .dash workspace files are supported',
  '无法访问父目录': 'Cannot access parent directory',
  '无法创建父目录': 'Cannot create parent directory',
  '无法创建父目录（权限不足或目录被占用）': 'Cannot create parent directory (permission denied or directory busy)',
  '路径包含符号链接，已拒绝': 'Path contains a symbolic link; rejected',
  '父目录不存在': 'Parent directory does not exist',
  '文件是符号链接，已拒绝': 'File is a symbolic link; rejected',
  '目标不是普通文件': 'Target is not a regular file',
  '无法访问目标文件': 'Cannot access target file',
  '源文件已被外部修改，请先处理冲突': 'Source file was modified externally; resolve the conflict first',
  '目标文件已存在': 'Target file already exists',
  '禁止访问隐藏目录': 'Hidden directories are not accessible',
  '格式非法': 'Invalid format',
  '(无扩展名)': '(no extension)',
  '已回退到兼容的读取方式': 'Fell back to a compatible read method',
  '快照超过大小限制，请精简快照后再保存': 'Snapshot exceeds the size limit; trim it before saving',
  'expectedMtimeMs 必须是数字或 null': 'expectedMtimeMs must be a number or null',
  'expectedHash 格式非法': 'Invalid expectedHash format',
  '文件已不存在': 'File no longer exists',
  '读取文件失败': 'Failed to read file',
  '文件在读取期间发生变化，请重试': 'File changed during read; please retry',
  '目录路径包含非法段': 'Directory path contains an invalid segment',
  '目录路径包含非法字符': 'Directory path contains invalid characters',
  '目录不存在': 'Directory does not exist',
  '目录路径包含符号链接，已拒绝': 'Directory path contains a symbolic link; rejected',
  '目标不是目录': 'Target is not a directory',
  '目录不在当前工作区内': 'Directory is outside the current workspace',
  'content 必须是字符串': 'content must be a string',
  'kind 必须是 sql/nb/dash': 'kind must be sql/nb/dash',
  '文件类型不匹配': 'File type mismatch',
  '文件已被外部修改，请先处理冲突': 'File was modified externally; resolve the conflict first',
  '文件内容已变化，请先处理冲突': 'File content changed; resolve the conflict first',
  '文件被占用或权限不足，请稍后重试': 'File is busy or permission denied; please retry',
  '磁盘空间不足，无法写入': 'Insufficient disk space; cannot write',
  '写入文件失败': 'Failed to write file',
  '文件写入后无法访问': 'File unavailable after write',
  '重命名不能改变文档类型（.sql/.nb/.dash 需保持一致）': 'Renaming cannot change the document type (.sql/.nb/.dash must stay the same)',
  '重命名不能改变文档类型': 'Renaming cannot change the document type',
  '目标父目录不存在': 'Target parent directory does not exist',
  '源文件已不存在': 'Source file no longer exists',
  '无法重命名（文件被占用或权限不足）': 'Cannot rename (file busy or permission denied)',
  '不支持跨文件系统重命名': 'Cross-filesystem rename is not supported',
  '重命名失败': 'Rename failed',
  '重命名后无法访问目标文件': 'Target file unavailable after rename',
  '无法删除文件（权限不足或文件被占用）': 'Cannot delete file (permission denied or file busy)',
  '删除文件失败': 'Delete failed',
  'paths 必须是字符串数组': 'paths must be an array of strings',
  'PATH_INVALID: 路径必须是字符串': 'PATH_INVALID: path must be a string',
  'PATH_INVALID: 无法解析路径': 'PATH_INVALID: cannot resolve path',
  'PATH_INVALID: 无法访问文件': 'PATH_INVALID: cannot access file',

  // fs-browse
  '当前会话没有可用的工作区目录': 'No workspace directory is available for this session',
  '工作区目录不合法（禁止 DSH 内部目录）': 'Invalid workspace directory (internal DSH directories are forbidden)',
  '当前会话工作区目录不存在或不可访问': 'Session workspace directory does not exist or is inaccessible',
  '目录路径包含非法控制字符': 'Directory path contains invalid control characters',
  '禁止访问隐藏路径': 'Hidden paths are not accessible',
  '禁止访问 .dsh 内部目录': 'Access to internal .dsh directories is forbidden',
  '目录无法读取': 'Directory is unreadable',
  '文件不在当前工作区内（仅允许挂载工作区文件）': 'File is outside the current workspace (only workspace files can be mounted)',
  '文件不存在': 'File does not exist',
  '文件路径经符号链接逃逸出工作区': 'File path escapes the workspace via a symbolic link',
  '禁止读取插件内部临时目录': 'Access to plugin internal temp directories is forbidden',
  '禁止写入 .dsh 内部目录': 'Writing to internal .dsh directories is forbidden',
  '文件不在当前工作区内（仅允许保存到工作区）': 'File is outside the current workspace (only workspace files can be saved)',
  '文件名不合法': 'Invalid file name',
  '目标目录不存在': 'Target directory does not exist',
  '目标目录不在当前工作区内': 'Target directory is outside the current workspace',
  '目标父路径不是目录': 'Target parent path is not a directory',
  '禁止写入插件内部临时目录': 'Writing to plugin internal temp directories is forbidden',
  '目标路径是目录': 'Target path is a directory',

  // mounts / databases
  '文件不可读（权限不足）': 'File is unreadable (permission denied)',
  '文件没有可读取的列': 'File has no readable columns',
  'Excel 工作表为空或缺少表头': 'Excel worksheet is empty or missing a header row',
  'DuckDB 文件中没有可查询的表': 'No queryable tables in the DuckDB file',
  '挂载不存在': 'Mount does not exist',
  '数据库中暂无可查询的表或视图': 'No queryable tables or views in the database',
  '缺少数据库文件路径': 'Missing database file path',
  '缺少数据库文件路径或远程 URL': 'Missing database file path or remote URL',
  'path 与 url 不能同时提供，请二选一': 'Provide either path or url, not both',
  '缺少远程数据库 URL': 'Missing remote database URL',
  '远程 URL 超过 2048 字符上限': 'Remote URL exceeds the 2048-character limit',
  'URL 包含非法控制字符或空白字符': 'URL contains illegal control or whitespace characters',
  'URL 包含非法控制字符': 'URL contains illegal control characters',
  '远程数据库仅支持 https:// URL': 'Remote databases only support https:// URLs',
  '当前处于 Air-Gapped 离线安全模式，已禁止附加远程数据库': 'Air-Gapped offline mode is active; attaching remote databases is disabled',
  '远程数据库需要 DuckDB httpfs 扩展（首次使用需联网安装或配置离线扩展）': 'Remote databases require the DuckDB httpfs extension (internet access or offline extension bundle required on first use)',
  '不支持通过远程 HTTPS 附加 SQLite 数据库（仅支持 DuckDB .duckdb/.ddb）': 'Remote HTTPS attach is not supported for SQLite databases (DuckDB .duckdb/.ddb only)',
  '服务器不支持 HTTP Range，无法按需读取远程 DuckDB': 'Server does not support HTTP Range requests required for remote DuckDB access',
  '远程文件为空，不是有效的 DuckDB 数据库文件': 'Remote file is empty and is not a valid DuckDB database',
  '远程文件为空或范围无效（HTTP 416）': 'Remote file is empty or range is invalid (HTTP 416)',
  '该链接不是有效的 DuckDB 数据库文件': 'The URL does not point to a valid DuckDB database file',
  '该文件不是有效的 DuckDB 数据库文件': 'The file is not a valid DuckDB database file',
  '该 DuckDB 数据库由更新版本的 DuckDB 生成，当前内置引擎版本暂不支持直接读取': 'This DuckDB file was created by a newer DuckDB storage version not supported by the embedded engine',
  '远程链接返回 HTTP 403（无权限或临时签名已过期，请重新附加）': 'Remote URL returned HTTP 403 (access denied or temporary signature expired; please re-attach)',
  '目标域名被解析到保留网段（198.18.0.0/15，常见于本机透明代理 fake-IP 模式），已按安全策略拒绝': 'Target hostname resolved to reserved range 198.18.0.0/15 (often caused by a local transparent proxy fake-IP mode) and was rejected by security policy',
  '含查询参数的远程链接仅在当前会话有效，重启后不会自动恢复': 'Remote URLs with query parameters stay attached for this session only and will not auto-restore after restart',
  '重定向后的目标链接含临时签名参数，如后续查询失败请点击刷新或重新附加': 'Redirected target URL contains temporary query parameters; if later queries fail, refresh or re-attach',
  '远程库列元数据批量读取受限，已降级为仅加载表名列表': 'Batch column metadata lookup was limited; showing table names only',
  '数据库列元数据数量较大，部分表列信息已截断': 'Database has many columns; some column metadata was truncated',
  '拒绝 HTML 响应（可能被重定向到登录页/错误页）': 'Rejected HTML response (likely redirected to a login or error page)',
  '数据库文件过大（上限 4GB）': 'Database file is too large (4GB limit)',
  '数据库别名不合法': 'Invalid database alias',
  '保存格式仅支持 .duckdb 文件': 'Only .duckdb files can be saved',
  '主库（内存库）中暂无用户表或视图，将导出空数据库': 'No user tables or views in the main (in-memory) database; an empty database will be exported',

  // services / adapters
  '未识别到受支持的在线地图服务协议（WFS / OGC API Features / ArcGIS FeatureServer / WMS）': 'No supported online map service protocol recognized (WFS / OGC API Features / ArcGIS FeatureServer / WMS)',
  '缺少有效的 layerId': 'Missing valid layerId',
  '服务返回异常报告': 'Service returned an exception report',
  '不是 GeoJSON FeatureCollection': 'not a GeoJSON FeatureCollection',
  '服务响应': 'service response',
  '服务': 'service',
  'OGC items 字段推断': 'OGC items field inference',
  'ArcGIS 元数据': 'ArcGIS metadata',
  'ArcGIS 图层元数据': 'ArcGIS layer metadata',
  '未知错误': 'Unknown error',
  'SqlStudioExtension 需要非空 id': 'SqlStudioExtension requires a non-empty id',
  '该地址不是有效的 WFS 服务': 'This URL is not a valid WFS service',
  'URL 路径不含 /FeatureServer': 'URL path does not contain /FeatureServer',
  '该地址不是有效的 WMS 服务': 'This URL is not a valid WMS service',
  '在线服务不存在': 'Online service does not exist',
  'WMS 服务不支持全表加载，仅支持点查': 'WMS services do not support full-table loading, only point queries',
  'DuckDB spatial 扩展不可用，无法加载空间服务': 'DuckDB spatial extension unavailable; cannot load spatial services',
  '在线服务已移除': 'Online service has been removed',
  'WMS 服务仅支持 GetFeatureInfo 点查，不支持加载缓存表': 'WMS services only support GetFeatureInfo point queries, not cached tables',
  '该服务不是 WMS 点查服务': 'This is not a WMS point-query service',
  '缺少服务 URL': 'Missing service URL',
  '服务 URL 不能为空': 'Service URL cannot be empty',
  '服务 URL 超过 2048 字符上限': 'Service URL exceeds the 2048-character limit',
  'URL 不合法': 'Invalid URL',
  '仅支持 http(s) URL': 'Only http(s) URLs are supported',
  '不支持在 URL 中携带用户名/密码': 'Credentials in URLs are not supported',
  'bbox 必须是 [minLon, minLat, maxLon, maxLat]': 'bbox must be [minLon, minLat, maxLon, maxLat]',
  'bbox 包含非法数值': 'bbox contains invalid numbers',
  'bbox 超出 WGS84 范围或 min >= max': 'bbox is outside WGS84 bounds or min >= max',
  '目标为内网/回环地址，已被安全策略拒绝': 'Target is a private/loopback address and was rejected by security policy',
  '该 WMS 图层未声明 queryable=1，无法点查': 'This WMS layer does not declare queryable=1; point queries are unavailable',
  'mapViewport3857 必须是 4 个有限数值': 'mapViewport3857 must be 4 finite numbers',
  'mapViewport3857 包络无效': 'Invalid mapViewport3857 extent',
  'width/height 必须为正整数': 'width/height must be positive integers',
  '点击像素坐标超出地图视口范围': 'Click pixel is outside the map viewport',
  'WMS 服务 URL 不合法': 'Invalid WMS service URL',
  '服务返回 HTML 页面': 'Service returned an HTML page',
  '请求 JSON 但服务返回 HTML 页面': 'Expected JSON but service returned an HTML page',
  'WMS GetFeatureInfo 返回的 JSON 无法解析': 'Failed to parse JSON from WMS GetFeatureInfo',
  '未识别到 OGC API Features 服务': 'OGC API Features service not recognized',
  '加载超过总时限': 'Loading exceeded the overall time limit',
  '加载达到总时限，已返回已获取的部分要素': 'Overall time limit reached; returning partially fetched features',
  'OGC 分页响应不是合法 JSON，已停止翻页': 'OGC paginated response is not valid JSON; stopped paging',
  'OGC items 响应不是合法 JSON': 'OGC items response is not valid JSON',
  'OGC 分页响应缺少 features 数组，已停止翻页': 'OGC paginated response is missing the features array; stopped paging',
  'OGC items 响应缺少 features 数组': 'OGC items response is missing the features array',
  'OGC 服务分页偏移未生效（返回重复要素），仅加载已获取结果': 'OGC service pagination offset had no effect (duplicate features returned); loading fetched results only',
  '已忽略跨域 next 链接，改用 offset 分页': 'Ignored cross-origin next link; using offset pagination',
  'MapServer 仅在其支持 Query 时按 FeatureServer 同构处理': 'MapServer is handled like FeatureServer only when it supports Query',
  'ArcGIS 图层元数据不是对象': 'ArcGIS layer metadata is not an object',
  '该 ArcGIS 图层不支持 Query 查询': 'This ArcGIS layer does not support Query',
  'ArcGIS 图层元数据不是合法 JSON': 'ArcGIS layer metadata is not valid JSON',
  'ArcGIS 分页响应不是合法 JSON，已停止翻页': 'ArcGIS paginated response is not valid JSON; stopped paging',
  'ArcGIS query 响应不是合法 JSON': 'ArcGIS query response is not valid JSON',
  'ArcGIS query 响应缺少 features 数组': 'ArcGIS query response is missing the features array',
  'ArcGIS 分页响应缺少 features 数组，已停止翻页': 'ArcGIS paginated response is missing the features array; stopped paging',
  'ArcGIS 服务分页偏移未生效（检测到重复 OID），仅加载已获取结果': 'ArcGIS pagination offset had no effect (duplicate OIDs); loading fetched results only',
  'ArcGIS 服务分页偏移未生效（返回重复要素），仅加载已获取结果': 'ArcGIS pagination offset had no effect (duplicate features); loading fetched results only',
  'WFS DescribeFeatureType 异常': 'WFS DescribeFeatureType error',
  'DescribeFeatureType 响应不是 XSD schema': 'DescribeFeatureType response is not an XSD schema',
  'WFS 返回的 JSON 无法解析': 'Failed to parse JSON returned by WFS',
  'WFS GetFeature 响应既非 JSON 也非 XML': 'WFS GetFeature response is neither JSON nor XML',
  'WFS 服务分页偏移未生效（返回重复要素），仅加载第一页结果': 'WFS pagination offset had no effect (duplicate features); loading first page only',

  // manager / catalog / result-layer / session-conn
  '没有匹配的运行中查询': 'No matching running query',
  '缺少列概览目标': 'Missing column profile target',
  '缺少关系名': 'Missing relation name',
  '列概览仅支持 SELECT / WITH / VALUES 查询': 'Column profiling only supports SELECT / WITH / VALUES queries',
  '未知的列概览目标类型': 'Unknown column profile target type',
  '图层不存在或不是矢量图层': 'Layer does not exist or is not a vector layer',
  '缺少目录项': 'Missing catalog item',
  '图层不存在': 'Layer does not exist',
  '该图层没有可识别的空间列': 'Layer has no recognized spatial column',
  '外部表格挂载不存在': 'External table mount does not exist',
  '该外部表格不是空间对象': 'This external table is not spatial',
  '缺少内存对象名称': 'Missing in-memory object name',
  '内存对象不存在': 'In-memory object does not exist',
  '该内存对象不是空间表/视图': 'This in-memory object is not a spatial table/view',
  '未知的目录项类型': 'Unknown catalog item type',
  '图层视图未登记': 'Layer view is not registered',
  '图层缺少 DuckDB 表引用': 'Layer is missing a DuckDB table reference',
  'DuckDB spatial 扩展不可用（首次需联网 INSTALL spatial 或配置离线扩展）': 'DuckDB spatial extension unavailable (first use requires online INSTALL spatial or offline extension setup)',
  '查询结果为空，无法上图': 'Query result is empty and cannot be added to the map',
  '查询结果中没有可识别的几何列或经纬度列，无法上图': 'Query result has no recognized geometry or lon/lat columns',
  '查询结果中没有有效的几何或经纬度值，无法上图': 'Query result has no valid geometry or lon/lat values',
  '该目录项不是空间对象，无法进行地图高亮定位': 'This catalog item is not spatial and cannot be highlighted on the map',
  '会话已销毁': 'Session has been disposed',
  'DuckDB 内部语句超时': 'DuckDB internal statement timed out',
  'SQL 结果': 'SQL result',
  '当前会话已有查询在执行': 'A query is already running in this session',
  '扩展未加载': 'Extension not loaded',
  '对象不存在': 'Object does not exist',
  '语法错误': 'Syntax error',
  '列/类型绑定错误': 'Column/type binding error',
  '类型转换错误': 'Type conversion error',
  'IO 错误': 'IO error',
  '内存不足': 'Out of memory',
  '执行错误': 'Execution error',
  'WMS 点查': 'WMS point query',
  '仅点查': 'Point query only',
  '已加载': 'Loaded',
  '加载中': 'Loading',
  '加载失败': 'Load failed',
  '未加载': 'Not loaded',
  '可能过期': 'May be stale',
  '视口已变化': 'Viewport changed',
  'DuckDB 内部语句被中断': 'DuckDB internal statement was interrupted',
  '当前会话已有查询在执行，请等待完成或先取消': 'A query is already running in this session; wait for it or cancel it',
  '查询已取消': 'Query cancelled',
  '语句没有返回列': 'Statement returned no columns',
  'GEOMETRY 列已转换为 GeoJSON 文本返回': 'GEOMETRY columns are returned as GeoJSON text',
  '结果超过 48MB 响应字节预算，已按行截断，请添加 LIMIT 或减少列': 'Result exceeds the 48MB response byte budget and was truncated by rows; add LIMIT or select fewer columns',
  '查询超时，已自动中断': 'Query timed out and was interrupted',
  '查询已被中断': 'Query was interrupted',

  // sql-guard
  'SQL 必须是字符串': 'SQL must be a string',
  'SQL 包含不允许的控制字符': 'SQL contains disallowed control characters',
  'SQL 不能为空': 'SQL cannot be empty',
  'SQL 解析失败': 'SQL parse failed',
  '块注释未闭合': 'Unterminated block comment',
  '字符串未闭合': 'Unterminated string literal',
  '双引号标识符未闭合': 'Unterminated double-quoted identifier',
  '美元引号字符串未闭合': 'Unterminated dollar-quoted string',
  '只允许单条 SQL 语句（不允许分号分隔的多条语句）': 'Only a single SQL statement is allowed (semicolon-separated statements are not allowed)',
  '仅允许只读查询（SELECT / WITH / VALUES / EXPLAIN / DESCRIBE / SUMMARIZE / SHOW TABLES）': 'Only read-only queries are allowed (SELECT / WITH / VALUES / EXPLAIN / DESCRIBE / SUMMARIZE / SHOW TABLES)',
  'SQL 括号未闭合': 'Unclosed SQL parentheses',
  'FROM/JOIN 后缺少表名': 'Missing table name after FROM/JOIN',
  '不支持直接 FROM 字符串文件路径（请先在 Catalog 中挂载外部文件）': 'Direct FROM string file paths are not supported (mount external files in Catalog first)',
  'SHOW 仅支持 SHOW TABLES / SHOW ALL TABLES / SHOW TABLES FROM <memory|temp|main>': 'SHOW only supports SHOW TABLES / SHOW ALL TABLES / SHOW TABLES FROM <memory|temp|main>',
  'SHOW 仅支持 TABLES 语法（禁止 SHOW DATABASES 等）': 'SHOW only supports TABLES syntax (SHOW DATABASES etc. are forbidden)',
  'SHOW TABLES FROM 后缺少数据库/模式名': 'Missing database/schema name after SHOW TABLES FROM',
  'SHOW TABLES FROM 仅允许 memory / temp / main 或已附加数据库别名': 'SHOW TABLES FROM only allows memory / temp / main or attached database aliases',
  'SHOW TABLES LIKE 后需要字符串模式': 'SHOW TABLES LIKE requires a string pattern',
  'SHOW 语句包含不被允许的附加子句': 'SHOW statement contains a disallowed clause',
  'WITH 子句结构无法识别': 'Unrecognized WITH clause structure',

  // catalog tags / view errors
  'DuckDB表': 'DuckDB table',
  '结果图层': 'Result layer',
  '含显示过滤': 'Has display filter',
  '待物化': 'Pending materialization',
  '已物化': 'Materialized',
  '已就绪': 'Ready',
  '同步中': 'Syncing',
  '同步失败': 'Sync failed',
  '同步图层到 SQL 视图失败': 'Failed to sync layer to SQL view',
  '物化 GeoJSON 图层失败': 'Failed to materialize GeoJSON layer',
  '读取图层表失败': 'Failed to read layer table',
}

const PATTERNS: Array<[RegExp, (...args: string[]) => string]> = [
  // workspace-files
  [/^文件路径层级过深（最多 (\d+) 层）$/, (n) => `File path is too deep (max ${n} levels)`],
  [/^禁止访问隐藏路径：(.*)$/, (p) => `Hidden paths are not accessible: ${p}`],
  [/^路径段过长（最多 (\d+) 字符）$/, (n) => `Path segment is too long (max ${n} characters)`],
  [/^文件路径过长（最多 (\d+) 字符）$/, (n) => `File path is too long (max ${n} characters)`],
  [/^父目录不存在：(.*)$/, (p) => `Parent directory does not exist: ${p}`],
  [/^父级路径不是目录：(.*)$/, (p) => `Parent path is not a directory: ${p}`],
  [/^文件不存在：(.*)$/, (p) => `File does not exist: ${p}`],
  [/^文件超过大小上限（(\d+) 字节）$/, (n) => `File exceeds size limit (${n} bytes)`],
  [/^SQL 文件超过 (\d+) 字节上限$/, (n) => `SQL file exceeds the ${n}-byte limit`],
  [/^SQL 内容校验失败：(.*)$/, (m) => `SQL content validation failed: ${localizeStudioText(localizeDocValidationMessage(m, 'en'), 'en')}`],
  [/^不支持的文档 schemaVersion：(.*)$/, (v) => `Unsupported document schemaVersion: ${v}`],
  [/^文档校验失败：(.*)$/, (m) => `Document validation failed: ${localizeStudioText(localizeDocValidationMessage(m, 'en'), 'en')}`],
  [/^检测到旧版二进制 \.xls（Excel 97-2003 OLE2 格式），请另存为标准 \.xlsx 或 \.csv 后导入$/, () => 'Legacy binary .xls (Excel 97-2003 OLE2) detected; save it as standard .xlsx or .csv before importing'],
  [/^无法解压 \.xlsx 文件（文件可能已损坏或非标准 Office Open XML 格式）$/, () => 'Cannot unzip the .xlsx file (it may be corrupt or not standard Office Open XML)'],
  [/^\.xlsx 缺少 xl\/workbook\.xml 核心结构$/, () => '.xlsx is missing the core xl/workbook.xml structure'],
  [/^Excel 工作簿中没有可读取的工作表$/, () => 'The Excel workbook has no readable worksheets'],
  [/^Excel 工作表序号 (\d+) 超出范围（共 (\d+) 个工作表）$/, (i, n) => `Excel worksheet index ${i} is out of range (${n} worksheets total)`],
  [/^Excel 中未找到工作表「(.+?)」（可用工作表：(.+)）$/, (s, all) => `Worksheet "${s}" not found in the Excel workbook (available: ${all})`],
  [/^Excel 工作表「(.+?)」没有有效数据行$/, (s) => `Excel worksheet "${s}" has no valid data rows`],
  [/^不支持的数据库文件类型 (.*?)（仅支持 DuckDB \.duckdb\/\.ddb 与 SQLite \.sqlite\/\.sqlite3\/\.db）$/, (ext) => `Unsupported database file type ${ext} (only DuckDB .duckdb/.ddb and SQLite .sqlite/.sqlite3/.db are supported)`],
  [/^附加数据库数量已达上限（(\d+) 个），请先移除部分数据库$/, (n) => `Attached database limit reached (${n}); remove some databases first`],
  [/^SQLite 数据库支持需要 DuckDB sqlite 扩展（首次使用需联网安装或配置离线扩展）$/, () => 'SQLite database support requires the DuckDB sqlite extension (first use requires online installation or an offline extension setup)'],
  [/^只读附加 (.+?) 数据库失败：(.*)$/, (kind, msg) => `Failed to attach ${kind} database read-only: ${msg}`],
  [/^文件扩展名与 kind 不一致（期望 (.*?)，实际 (.*?)）$/, (want, got) => `File extension does not match kind (expected ${want}, got ${got})`],
  [/^文件已存在：(.*)$/, (p) => `File already exists: ${p}`],
  [/^目标文件已存在：(.*?)（请勾选覆盖已存在文件或更换文件名）$/, (p) => `Target file already exists: ${p} (enable overwrite or choose another name)`],
  [/^目标文件已存在：(.*)$/, (p) => `Target file already exists: ${p}`],
  [/^paths 最多 (\d+) 项$/, (n) => `paths can contain at most ${n} items`],

  // mounts / databases
  [/^不支持的文件类型 (.*?)（支持 CSV\/TSV\/Parquet\/GeoParquet\/JSON\/NDJSON\/XLSX\/DuckDB）$/, (ext) => `Unsupported file type ${ext} (supported: CSV/TSV/Parquet/GeoParquet/JSON/NDJSON/XLSX/DuckDB)`],
  [/^不支持的文件类型 (.*)$/, (ext) => `Unsupported file type ${ext}`],
  [/^外部挂载数量已达上限（(\d+) 项），请先移除部分挂载$/, (n) => `External mount limit reached (${n}); remove some mounts first`],
  [/^空间扩展不可用，GeoParquet 以普通 Parquet 方式读取（几何列为 WKB）$/, () => 'Spatial extension unavailable; reading GeoParquet as regular Parquet (geometry column as WKB)'],
  [/^读取文件失败：(.*)$/, (msg) => `Failed to read file: ${msg}`],
  [/^Excel 文件超过 (\d+)MB 上限$/, (n) => `Excel file exceeds the ${n}MB limit`],
  [/^读取 Excel 文件失败：(.*)$/, (msg) => `Failed to read Excel file: ${msg}`],
  [/^未找到指定工作表：(.*)$/, (name) => `Worksheet not found: ${name}`],
  [/^解析 Excel 失败：(.*)$/, (msg) => `Failed to parse Excel file: ${msg}`],
  [/^工作表超过 ([\d,]+) 行上限，已截断$/, (n) => `Worksheet exceeds the ${n}-row limit and was truncated`],
  [/^写入 Excel 数据失败：(.*)$/, (msg) => `Failed to write Excel data: ${msg}`],
  [/^DuckDB 文件过大（上限 4GB）$/, () => 'DuckDB file is too large (4GB limit)'],
  [/^读取 DuckDB 表 (.*?) 失败：(.*)$/, (table, msg) => `Failed to read DuckDB table ${table}: ${msg}`],
  [/^挂载 DuckDB 文件失败：(.*)$/, (msg) => `Failed to mount DuckDB file: ${msg}`],
  [/^只读附加 DuckDB 文件失败：(.*)$/, (msg) => `Failed to attach DuckDB file read-only: ${msg}`],
  [/^数据库表数量超过 (\d+)，仅显示前 (\d+) 个$/, (n) => `Database has more than ${n} tables; showing the first ${n}`],
  [/^数据库别名 "(.*?)" 已被占用$/, (alias) => `Database alias "${alias}" is already in use`],
  [/^未找到已附加数据库 "(.*?)"$/, (alias) => `Attached database "${alias}" not found`],
  [/^分离数据库 "(.*?)" 失败：(.*)$/, (alias, msg) => `Failed to detach database "${alias}": ${msg}`],
  [/^数据库 "(.*?)" 当前未附加$/, (alias) => `Database "${alias}" is not attached`],
  [/^数据库 "(.*?)" 连接已失效，请移除后重新附加$/, (alias) => `Connection to database "${alias}" is stale; remove and re-attach it`],
  [/^保存数据库失败：(.*)$/, (msg) => `Failed to save database: ${msg}`],
  [/^写入目标文件失败：(.*)$/, (msg) => `Failed to write target file: ${msg}`],

  // services / adapters
  [/^不支持的协议类型：(.*)$/, (kind) => `Unsupported protocol type: ${kind}`],
  [/^未识别到 (.*?) 服务$/, (kind) => `${kind} service not recognized`],
  [/^每个会话最多添加 (\d+) 个在线服务$/, (n) => `A session can add at most ${n} online services`],
  [/^服务中不存在图层「(.*?)」$/, (id) => `Layer "${id}" does not exist in the service`],
  [/^服务中不存在 collection「(.*?)」$/, (id) => `Collection "${id}" does not exist in the service`],
  [/^WMS 图层「(.*?)」未声明 queryable=1，不支持点查$/, (title) => `WMS layer "${title}" does not declare queryable=1; point queries are not supported`],
  [/^加载空间服务失败：(.*)$/, (msg) => `Failed to load spatial service: ${localizeStudioText(msg, 'en')}`],
  [/^当前会话已有 (\d+) 个服务正在加载，请稍后重试$/, (n) => `${n} services are already loading in this session; retry later`],
  [/^服务「(.*?)」尚未按当前视口加载，请先加载后重试$/, (name) => `Service "${name}" has not been loaded for the current viewport; load it first`],
  [/^服务「(.*?)」尚未按视口加载$/, (name) => `Service "${name}" has not been loaded for the current viewport`],
  [/^服务「(.*?)」尚未加载，请先按视口加载$/, (name) => `Service "${name}" has not been loaded; load it for the current viewport first`],
  [/^(.*?)不是合法 JSON$/, (what) => `${localizeStudioText(what, 'en')} is not valid JSON`],
  [/^(.*?)请求超时（超过加载总时限）$/, (what) => `${localizeStudioText(what, 'en')} request timed out (overall load time limit)`],
  [/^(.*?)请求超时$/, (what) => `${localizeStudioText(what, 'en')} request timed out`],
  [/^(.*?)返回 HTTP (\d+)$/, (what, status) => `${localizeStudioText(what, 'en')} returned HTTP ${status}`],
  [/^(.*?)返回 HTML 页面（可能为登录页或错误页），已拒绝$/, (what) => `${localizeStudioText(what, 'en')} returned an HTML page (possibly a login or error page); rejected`],
  [/^(.*?)响应类型不受支持：(.*)$/, (what, msg) => `${localizeStudioText(what, 'en')} response type is not supported: ${msg}`],
  [/^(.*?)响应超过大小上限$/, (what) => `${localizeStudioText(what, 'en')} response exceeds size limit`],
  [/^(.*?)请求失败$/, (what) => `${localizeStudioText(what, 'en')} request failed`],
  [/^(.*?)请求失败：(.*)$/, (what, msg) => `${localizeStudioText(what, 'en')} request failed: ${localizeStudioText(msg, 'en')}`],
  [/^WMS 返回异常：(.*)$/, (msg) => `WMS returned an error: ${localizeStudioText(msg, 'en')}`],
  [/^WMS 点查失败：(.*)$/, (msg) => `WMS point query failed: ${localizeStudioText(msg, 'en')}`],
  [/^collection 仅声明了不支持的坐标系 (.*?)（仅支持 CRS84 \/ EPSG:4326）$/, (crs) => `Collection only declares unsupported CRS ${crs} (only CRS84 / EPSG:4326 supported)`],
  [/^OGC 分页请求中断，已返回前 (\d+) 条$/, (n) => `OGC pagination interrupted; returning the first ${n} features`],
  [/^ArcGIS 返回错误：(.*)$/, (msg) => `ArcGIS returned an error: ${localizeStudioText(msg, 'en')}`],
  [/^ArcGIS 分页请求中断，已返回前 (\d+) 条$/, (n) => `ArcGIS pagination interrupted; returning the first ${n} features`],
  [/^ArcGIS 分页返回错误：(.*)$/, (msg) => `ArcGIS pagination returned an error: ${localizeStudioText(msg, 'en')}`],
  [/^ArcGIS 响应坐标系 wkid=(.*?) 不受支持（仅支持 WGS84\/4326）$/, (wkid) => `ArcGIS response CRS wkid=${wkid} is not supported (only WGS84/4326)`],
  [/^ArcGIS 查询失败：(.*)$/, (msg) => `ArcGIS query failed: ${localizeStudioText(msg, 'en')}`],
  [/^WFS 返回异常：(.*)$/, (msg) => `WFS returned an error: ${localizeStudioText(msg, 'en')}`],
  [/^WFS DescribeFeatureType 异常：(.*)$/, (msg) => `WFS DescribeFeatureType error: ${localizeStudioText(msg, 'en')}`],
  [/^WFS 分页请求失败，仅加载前 (\d+) 条：(.*)$/, (n, msg) => `WFS pagination request failed; loading only the first ${n} features: ${msg}`],
  [/^WFS GetFeature 响应无效：(.*)$/, (msg) => `Invalid WFS GetFeature response: ${localizeStudioText(msg, 'en')}`],
  [/^WFS 分页不受支持，仅加载前 (\d+) 条$/, (n) => `WFS pagination is not supported; loading only the first ${n} features`],
  [/^WFS 服务异常：(.*)$/, (msg) => `WFS service error: ${localizeStudioText(msg, 'en')}`],
  [/^WFS 响应根节点不是 FeatureCollection（(.*?)）$/, (root) => `WFS response root is not FeatureCollection (${root === '空' ? 'empty' : localizeStudioText(root, 'en')})`],
  [/^WFS 请求失败：(.*)$/, (msg) => `WFS request failed: ${localizeStudioText(msg, 'en')}`],
  [/^XML 解析失败：(.*)$/, (msg) => `XML parse failed: ${localizeStudioText(msg, 'en')}`],
  [/^GML 几何使用不支持的坐标系 srsName=(.*?)（仅支持 CRS84 \/ EPSG:4326）$/, (srs) => `GML geometry uses unsupported CRS srsName=${srs} (only CRS84 / EPSG:4326)`],
  [/^单个要素几何坐标点超过 (\d+) 上限$/, (n) => `A single feature has more than ${n} geometry coordinates`],
  [/^无法识别的 GML 响应（根节点 (.*?)）$/, (root) => `Unrecognized GML response (root ${root === '空' ? 'empty' : localizeStudioText(root, 'en')})`],

  // manager / catalog / result-layer / session-conn
  [/^无法解析会话工作区目录：(.*)$/, (msg) => `Failed to resolve session workspace directory: ${msg}`],
  [/^扩展守卫「(.*?)」执行失败：(.*)$/, (id, msg) => `Extension guard "${id}" failed: ${msg}`],
  [/^目录中不存在关系「(.*?)」$/, (name) => `Relation "${name}" does not exist in the catalog`],
  [/^结果超过 (\d+) 行上限，无法上图；请先聚合或添加 LIMIT$/, (n) => `Result exceeds the ${n}-row limit and cannot be added to the map; aggregate or add LIMIT first`],
  [/^WMS 服务仅支持点查，无法列概览$/, () => 'WMS services only support point queries and cannot be profiled'],
  [/^WMS 服务仅支持点查，无法全量高亮$/, () => 'WMS services only support point queries and cannot be fully highlighted'],
  [/^同步图层到 SQL 视图失败：(.*)$/, (msg) => `Failed to sync layer to SQL view: ${msg}`],
  [/^物化 GeoJSON 图层失败：(.*)$/, (msg) => `Failed to materialize GeoJSON layer: ${msg}`],
  [/^图层过大（(\d+) 要素 > (\d+)），无法在 SQL Console 中物化$/, (have, max) => `Layer is too large (${have} features > ${max}) to materialize in SQL Console`],
  [/^读取图层表失败：(.*)$/, (msg) => `Failed to read layer table: ${msg}`],
  [/^读取几何预览失败：(.*)$/, (msg) => `Failed to read geometry preview: ${msg}`],
  [/^DuckDB 内部语句超时（>(\d+)ms）$/, (ms) => `DuckDB internal statement timed out (>${ms}ms)`],
  [/^SQL 解析失败：无法识别的字符 (.*)$/, (ch) => `SQL parse failed: unrecognized character ${ch}`],
  [/^SQL 解析失败：(.*)$/, (msg) => `SQL parse failed: ${localizeStudioText(msg, 'en')}`],
  [/^检测到 (\d+) 条语句，只允许单条只读查询$/, (n) => `${n} statements detected; only a single read-only query is allowed`],
  [/^结果超过 (\d+) 行上限，已截断，请添加 LIMIT 或聚合$/, (n) => `Result exceeds the ${n}-row limit and was truncated; add LIMIT or aggregate`],
  [/^SQL 执行失败（(.*?)）：(.*)$/, (label, msg) => `SQL execution failed (${label}): ${msg}`],

  // sql-guard
  [/^SQL 文本超过 (\d+) 字节上限$/, (n) => `SQL text exceeds the ${n}-byte limit`],
  [/^只读模式禁止使用关键字 (.*?)（不允许写操作 \/ 实例级设置 \/ 事务控制）$/, (kw) => `Read-only mode forbids keyword ${kw} (no writes / instance-level settings / transaction control)`],
  [/^(\S+) 路径不合法$/, (fn) => `${fn} path is invalid`],
  [/^(\S+) 不允许读取 URL\/远程路径：(.*)$/, (fn, p) => `${fn} does not allow URL/remote paths: ${p}`],
  [/^(\S+) 不支持通配符路径（仅允许挂载后的精确文件）：(.*)$/, (fn, p) => `${fn} does not support wildcard paths (only exact mounted files): ${p}`],
  [/^(\S+) 相对路径缺少工作区基准：(.*)$/, (fn, p) => `${fn} relative path is missing a workspace base: ${p}`],
  [/^(\S+) 路径不在允许范围或文件不存在：(.*)$/, (fn, p) => `${fn} path is outside the allowed scope or file does not exist: ${p}`],
  [/^(\S+) 路径不在允许范围（仅限当前工作区或已挂载文件）：(.*)$/, (fn, p) => `${fn} path is outside the allowed scope (only current workspace or mounted files): ${p}`],
  [/^禁止使用函数 (.*?)（动态 SQL \/ 未授权文件读取）$/, (fn) => `Function ${fn} is forbidden (dynamic SQL / unauthorized file access)`],
  [/^禁止使用函数 (.*?)（仅允许 pragma_database_size \/ pragma_version）$/, (fn) => `Function ${fn} is forbidden (only pragma_database_size / pragma_version allowed)`],
  [/^禁止使用函数 (.*?)（仅允许 duckdb_tables \/ duckdb_views \/ duckdb_columns \/ duckdb_memory）$/, (fn) => `Function ${fn} is forbidden (only duckdb_tables / duckdb_views / duckdb_columns / duckdb_memory allowed)`],
  [/^禁止使用函数 (.*)$/, (fn) => `Function ${fn} is forbidden`],
  [/^函数 (.*?) 只允许单个字符串字面量路径参数$/, (fn) => `Function ${fn} only accepts a single string-literal path argument`],
  [/^表\/视图 "(.*?)" 不在当前会话允许查询的 Catalog 中$/, (name) => `Table/view "${name}" is not in the catalog allowed for this session`],
  [/^不允许查询限定名 "(.*?)"（仅允许 memory\/temp 下的会话白名单对象或已附加数据库的只读表）$/, (name) => `Querying qualified name "${name}" is not allowed (only session-whitelisted memory/temp objects or read-only tables in attached databases)`],
  [/^不允许查询限定名 "(.*?)"（仅允许 memory\/temp 白名单对象或已附加数据库的只读表）$/, (name) => `Querying qualified name "${name}" is not allowed (only whitelisted memory/temp objects or read-only tables in attached databases)`],
  [/^不允许的限定表名 "(.*?)"$/, (name) => `Disallowed qualified table name "${name}"`],
  [/^FROM\/JOIN 后缺少表名（遇到 (.*?)）$/, (token) => `Missing table name after FROM/JOIN (found ${token})`],
  [/^FROM 位置不允许使用表函数 (.*?)（只能查询 Catalog 白名单表\/视图）$/, (fn) => `Table function ${fn} is not allowed in FROM (only catalog-whitelisted tables/views)`],
  [/^FROM 位置不允许使用表函数 (.*)$/, (fn) => `Table function ${fn} is not allowed in FROM`],
  [/^FROM\/JOIN 后关系名不合法：(.*)$/, (name) => `Invalid relation name after FROM/JOIN: ${name}`],
  [/^(.*?) 后缺少目标$/, (kw) => `Missing target after ${kw}`],
  [/^(.*?) 后目标不合法：(.*)$/, (kw, target) => `Invalid target after ${kw}: ${target}`],
  [/^SHOW (.*?) 不被允许（仅支持 SHOW TABLES \/ SHOW ALL TABLES \/ SHOW TABLES FROM <标识符>）$/, (what) => `SHOW ${what} is not allowed (only SHOW TABLES / SHOW ALL TABLES / SHOW TABLES FROM <identifier> supported)`],
  [/^目标地址被拒绝（内网\/回环地址 (.*?)）$/, (host) => `Target address rejected (private/loopback address ${host})`],
  [/^拒绝 HTML 响应（可能被重定向到登录页\/错误页）: (.*)$/, (ct) => `Rejected HTML response (likely redirected to a login or error page): ${ct}`],
  [/^不支持的远程文件类型（仅支持 (.*?)）$/, (exts) => `Unsupported remote file type (only ${exts} supported)`],
  [/^不支持的响应类型: (.*)$/, (ct) => `Unsupported response content type: ${ct}`],
  [/^远程连接超时（>(\d+)ms）$/, (ms) => `Remote connection timed out (>${ms}ms)`],
  [/^HTTP (\d+) 获取失败$/, (code) => `HTTP ${code} request failed`],
  [/^重定向超过 (\d+) 跳$/, (n) => `Too many redirects (>${n})`],
  [/^远程连接失败：(.*)$/, (msg) => `Remote connection failed: ${msg}`],
  [/^只读附加 (SQLite|DuckDB) 数据库失败：(.*)$/, (kind, msg) => `Failed to attach read-only ${kind} database: ${msg}`],
  [/^数据库表数量超过 (\d+)，仅显示前 (\d+) 个$/, (max1, max2) => `Database has more than ${max1} tables; showing the first ${max2}`],
]

/** 把 SQL Studio 内部中文文案映射为英文；未命中的保留原文（如 DuckDB 原始错误）。 */
export function localizeStudioText(text: string, locale: DuckMapLocale): string {
  if (locale !== 'en' || !text) return text
  const exact = EXACT_EN[text]
  if (exact) return exact
  for (const [re, fn] of PATTERNS) {
    const m = re.exec(text)
    if (m) return fn(...m.slice(1).map((x) => x ?? ''))
  }
  return text
}

export function localizeStudioWarnings(list: string[] | undefined, locale: DuckMapLocale): string[] | undefined {
  if (!list || list.length === 0) return list
  if (locale !== 'en') return list
  return list.map((w) => localizeStudioText(w, locale))
}

function localizeValidationErrors(list: unknown, locale: DuckMapLocale): unknown {
  if (!Array.isArray(list)) return list
  return list.map((item) => {
    if (!item || typeof item !== 'object') return item
    const o = item as Record<string, unknown>
    if (typeof o.message !== 'string') return item
    return {
      ...o,
      message: localizeStudioText(localizeDocValidationMessage(o.message, locale), locale),
    }
  })
}

export function localizeStudioError(err: unknown, locale: DuckMapLocale): StudioErrorLike {
  const e = toStudioError(err)
  if (locale !== 'en') return e
  let details = e.details
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    const d = details as Record<string, unknown>
    if ('errors' in d) details = { ...d, errors: localizeValidationErrors(d.errors, locale) }
  }
  return {
    ...e,
    message: localizeStudioText(e.message, locale),
    ...(details !== undefined ? { details } : {}),
  }
}

/** 目录响应中只翻译已知标签与内部错误字段，不触碰用户数据名称。 */
export function localizeStudioCatalogString(text: string | undefined, locale: DuckMapLocale): string | undefined {
  if (!text || locale !== 'en') return text
  return localizeStudioText(text, locale)
}

const PAYLOAD_TEXT_KEYS = new Set(['warnings', 'lastError', 'error'])
const PAYLOAD_PLAIN_KEYS = new Set(['tags'])
const PAYLOAD_ERROR_KEYS = new Set(['errors'])

/**
 * 仅翻译响应中的内部错误/警告/标签字段，不触碰用户数据（名称、列名、要素等）。
 * Translate only internal error/warning/tag fields in a response payload; never touch user data.
 */
export function localizeStudioPayload<T>(value: T, locale: DuckMapLocale): T {
  if (locale !== 'en' || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).message === 'string' && typeof (item as Record<string, unknown>).code === 'string') {
        const o = item as Record<string, unknown>
        return {
          ...o,
          message: localizeStudioText(localizeDocValidationMessage(o.message as string, locale), locale),
        }
      }
      return localizeStudioPayload(item, locale)
    }) as T
  }
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (PAYLOAD_ERROR_KEYS.has(key)) {
      out[key] = Array.isArray(raw) ? localizeValidationErrors(raw, locale) : raw
    } else if (PAYLOAD_TEXT_KEYS.has(key)) {
      if (typeof raw === 'string') out[key] = localizeStudioText(raw, locale)
      else if (Array.isArray(raw)) out[key] = raw.map((x) => (typeof x === 'string' ? localizeStudioText(x, locale) : localizeStudioPayload(x, locale)))
      else out[key] = localizeStudioPayload(raw, locale)
    } else if (PAYLOAD_PLAIN_KEYS.has(key)) {
      if (Array.isArray(raw)) out[key] = raw.map((x) => (typeof x === 'string' ? localizeStudioText(x, locale) : x))
      else if (typeof raw === 'string') out[key] = localizeStudioText(raw, locale)
      else out[key] = raw
    } else {
      out[key] = localizeStudioPayload(raw, locale)
    }
  }
  return out as T
}
