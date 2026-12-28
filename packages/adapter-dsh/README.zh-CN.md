# DuckMap for DeepSeek Harness（`dsh-duckmap`）

[English](./README.md) | **简体中文**

**多 Agent + DuckMap 才是最正确的打开方式，Agent 是必须的。** `dsh-duckmap` 是面向 DeepSeek Harness（DSH 0.3+）的开源（MIT）原生 Cordis 插件，将本地优先的 DuckDB 空间计算引擎与交互式 MapLibre GL v5 + deck.gl WebGIS 工作台直接嵌入多 Agent 对话界面。

## 核心定位与价值

- **多 Agent 空间协同编排**——由 Agent 通篇理解对话上下文、预检本地表格与空间文件、串联调用 60+ `webgis_*` 空间工具并经视觉模型复核成图效果，每一次工具调用的产物都会立即成为可交互精修的实时地图图层。
- **本地优先 DuckDB + MapLibre v5 引擎**——基于 `@duckdb/node-api`、GeoArrow、MapLibre GL v5（内置自托管 CSP Worker）与 deck.gl，本地分级渲染 10 万行以上要素图层，不依赖任何 DuckMap 云端后端。
- **8-Chunk 按需懒加载客户端**——轻量壳 `lib/client.js` 让普通对话会话保持轻快；地图、deck.gl、3D Tiles、手绘、出图、SQL Console 与看板等 7 个重型模块仅在进入 Web 地图模式或启用对应功能时按需加载。
- **桌面级制图与多图层并排/卷帘对比**——单一符号预设、分级设色连续色带（支持语义自动分类 `method: "auto"` 与 `gnbu`/`bluered`/`set2` 色带）、高清饼图/柱状图叠加、自托管 Draco WASM 的 OGC 3D Tiles、动态轨迹回放、双图同步的多图层并排/卷帘对比（含双图例叠加与对比出图），以及出版级多版式 PNG 出图。
- **SQL Console、笔记本与看板**——在地图内直接编辑 `.sql`、`.nb` 与 `.dash` 文档，将工作区文件、本地 DuckDB/SQLite 以及远程只读 HTTPS `.duckdb` 数据库挂载为只读表，一键将查询结果送上地图。
- **AI 可信闭环与会话历史回溯**——支持结构化事实引用（Citation）一键复制、地图内双标签消息抽屉（`操作历史 | 诊断 / 日志`）与会话级 Undo/Redo 时间轴，以及 DuckDB 延迟建表、孤儿表回收与高水位 LRU 内存治理。

## 快速安装（DSH 0.3+）

### 方式一：从 npm 安装

```bash
npm install dsh-duckmap@latest
# 或指定此修复版本：
npm install dsh-duckmap@0.4.1-patch.1
```

### 方式二：安装本地发布压缩包（`.tgz`）

用于验证 `pnpm run pack:dsh` 构建产出的本地发布包或离线环境安装：

```bash
npm install ./dist-release/dsh-duckmap-0.4.1-patch.1.tgz
```

也可解压 `dsh-duckmap-0.4.1-patch.1.tgz`，在解压目录执行 `npm install --omit=dev`，随后在 DeepSeek Harness 中打开 **插件 → 添加插件** 选择该目录，重启 DSH 或新建会话生效。

### 方式三：从 DuckMap Monorepo 源码构建

```bash
git clone https://github.com/duckmap-ai/duckmap.git
cd duckmap
pnpm install
pnpm run build
pnpm run pack:dsh
```

> **Profile 隔离说明**：原生插件 `dsh-duckmap` 与 MCP 连接包 `duckmap-mcp` 严格隔离，请勿在同一个 DSH Profile 中同时启用两者。

## 快速上手

1. 打开 DeepSeek Harness，新建会话，点击会话顶栏切换按钮进入 **Web 地图模式**（或在常规模式下将空间/表格文件拖入左侧唤醒热区）。
2. 将文件拖入地图——支持 `.geojson`、`.shp`/`.zip`、`.csv`、`.xlsx`/`.xls`、`.gpkg`、`.fgb`、`.parquet`、`.mbtiles`/`.pmtiles`、`.dmap`/`.dmapkg`/`.rgispkg`、只读 `.rgis`/`.rgisx`、`.html`/图片/MP4 或 `tileset.json`——也可直接从 DSH 右侧工作区文件树拖拽或右键打开。
3. 在对话中驱动 Agent 完成空间分析与制图（或直接调用 `/GIS小助手` / `/gis-assistant`）：
   - *“先检查 `sales.xlsx` 字段，再把门店地址地理编码上图并按营收做自然间断点分级设色。”*
   - *“把这些点生成蜂窝热力图，并计算全局莫兰指数与 Getis-Ord Gi* 热点。”*
   - *“把图层 A 和图层 B 做并排对比，再导出一张带图例和比例尺的高清汇报图。”*
4. 在 **图层面板** 中微调符号样式、定义查询与分组，随后保存为 `.dmap` / `.dmapkg` 工程（或导出 `.rgispkg` 交换包）。

## 核心能力一览

| 模块 | 能力说明 |
| --- | --- |
| **DSH 0.3 / 0.4 原生集成** | 完成 DSH `0.3.0-rc.5` 与 `0.4.0-rc.1` 双基线兼容校验：完整 4 个 UI 槽位（`settings.section`、`shell.overlay`、`conversation.session.header.actions`、`conversation.view` 消息页签）、浅/深/跟随系统外观同步、`zh`/`en` 双语词典注册、8 级会话工作区解析、工作区文件树拖拽与右键入口、DSH 凭据加密存储 |
| **制图与符号系统** | MapLibre GL v5、单一符号预设、分级设色（`auto` 语义自动推断 / 自然间断点 / 分位数 / 等间距，含 `gnbu`/`bluered`/`set2` 在内的连续/发散/定性色带、反转与单级改色）、饼图/柱状图叠加、地名标注、重合点聚合、`TripsLayer` 轨迹回放、自托管 Draco WASM 的 OGC 3D Tiles |
| **数据源与格式** | CSV/TSV、Excel（`.xlsx`/`.xls`）、GeoJSON/GeoJSONL、Shapefile（`.shp`/`.zip`）、FlatGeobuf、GeoPackage（`.gpkg`）、GPX、KML/KMZ、TopoJSON、GeoParquet、Trips JSON、本地 MBTiles/PMTiles、在线 WMS/WMTS/OGC/ArcGIS 服务、只读 PostGIS、本地 DuckDB/SQLite 与远程只读 HTTPS `.duckdb` 数据库 |
| **工程文件互通** | 原生读写开放格式 `.dmap` 与便携归档 `.dmapkg`，支持 `.rgispkg` 交换包，并兼容只读导入历史 `.rgis` / `.rgisx` 工程（不改写原文件） |
| **Agent 对话式空间分析** | 几何构造（缓冲区、质心、凸包、融合、抽稀简化、泰森多边形、OD 矩阵）、叠置分析（裁剪、相交、求差、求并）、查询（属性过滤、空间连接、按位置选择、底图要素提取）、重投影与高德 GCJ-02 对齐、空间统计（核密度、平均最近邻、全局莫兰指数、LISA、基尼系数、香农熵、Gi*），并支持结构化引用与会话级 Undo/Redo |
| **对比与出图** | 多图层并排/卷帘对比（双图相机同步、双侧属性点选、双图例叠加与对比 PNG 导出）；多版式高清 PNG 出图（标题、图例、指北针、比例尺） |
| **SQL Console 与看板** | `.sql` 查询编辑器、`.nb` 笔记本（SQL + Markdown + 图表）、`.dash` 看板、工作区只读外部表挂载、本地 DuckDB/SQLite 与远程 HTTPS `.duckdb` 只读附加、查询结果一键上图 |

## 配置说明

推荐在 **设置 → 插件 → DuckMap** 中配置（敏感密钥加密存于 DSH 凭据存储，界面脱敏回显）；也可在 `cordis.patch.yml` 的 `dsh-duckmap` 节点下填写兜底配置：

| 配置项 | 用途说明 |
| --- | --- |
| `baseTileUrl` | 默认栅格底图瓦片 URL 模板（默认高德矢量瓦片，客户端自动完成 GCJ-02 ↔ WGS-84 坐标对齐） |
| `amapKey` | 高德开放平台 Web 服务密钥（`lbs.amap.com`），启用精细门牌/POI 地址地理编码与行政区边界检索时填写 |
| `tiandituKey` | 天地图浏览器端密钥（`console.tianditu.gov.cn`），启用天地图矢量与影像底图时填写 |
| `cesiumIonToken` / `googleMapsApiKey` | 3D Tiles 密钥，在插件设置中心统一管理，加载 Cesium Ion 或 Google 3D Tiles 时填写 |
| `referenceOnImport` | 导入来自其他会话的工程文件时，是否预填跨会话引用提示（默认 `true`） |
| `vision.provider` / `vision.model` | 视觉看图委托模型：主对话模型为纯文本模型时，委托该视觉模型分析地图截图并返回洞察 |
| `defaultDataset` | 启动时自动加载的默认数据集路径或 URL |
| `postgis.*` / `datasources` | 只读 PostgreSQL/PostGIS 与 DuckDB 数据源配置 |
| `duckdb.*` | DuckDB 内存上限与抽样阈值配置 |
| `telemetry.disabled` | 匿名遥测**默认关闭（严格 Opt-in）**；可在设置卡片随时启停，也可在此强制锁定禁用 |

## 兼容性

| 项目 | 要求 |
| --- | --- |
| 插件版本 | `0.4.1-patch.1` |
| DeepSeek Harness（DSH） | `0.3.0-rc.5`+ 与 `0.4.0-rc.1`（Web / 桌面运行形态，依赖 `webServer` 服务） |
| Node.js | `^24.15.0 \|\| >=26.13.1` |
| DuckDB 运行时 | `@duckdb/node-api` 预编译平台绑定（无需本机 C++ 编译） |

## 常见问题（FAQ）

### 为什么使用 DuckMap 必须结合 Agent？
DuckMap 从架构设计上就是多 Agent 空间分析工作台：Agent 负责通读对话与文档上下文、先预检字段结构再安全编排 60+ 空间工具、自动配图并借助视觉模型核验成图，从而把零散数据直接转化为可复核的交互式地图与分析结论。

### 本地空间数据会被上传到云端吗？
不会。本地文件与数据库均在 DSH 宿主机上由本地 DuckDB 引擎直接读取处理，DuckMap 没有任何云端后端。仅在你主动加载在线服务（底图瓦片、WMS/WMTS/OGC/ArcGIS、地理编码、3D Tiles）或主动开启匿名遥测时才会发起对应网络请求。

### 匿名遥测默认开启吗？如何管理？
默认关闭。自 `0.4.1` 起，匿名遥测采用**严格 Opt-in（默认关闭）**策略，零后台静默采集与系统探测；仅当你在 **设置 → 插件 → DuckMap** 中显式开启后才会记录最小化匿名指标，并支持随时一键关闭与删除本地标识。

### 旧版 `.rgis` / `.rgisx` 工程还能打开吗？
可以。DuckMap 原生保存与打开 `.dmap`、`.dmapkg` 与 `.rgispkg` 工程，同时支持只读导入历史 `.rgis` / `.rgisx` 工程用于平滑迁移，绝不修改原文件。

### 能否在同一个 DSH Profile 中同时启用 `dsh-duckmap` 和 `duckmap-mcp`？
不能。DSH 内嵌工作台请仅启用原生插件 `dsh-duckmap`；外部 MCP 客户端接入请使用 `duckmap-mcp`。两者不可在同一 DSH Profile 中同时开启。

## 更新日志

### 0.4.1-patch.1

- **修复 Cordis 4.2.1 / 4.3.0 配置加载报错**——为插件导出的 `Config` 补齐 Standard Schema v1（`~standard.validate`）契约，修复 DSH `0.3.0-rc.5`（Cordis 4.2.x）与 `0.4.0-rc.1`（Cordis 4.3.x）加载插件时的校验报错，同时保持不暴露 `toJSON` 以避免与 DuckMap 原生设置卡片冲突。
- **`dsh-tools` 原生 JSON Schema 兼容全量 68 个工具**——将全部 68 个 `webgis_*` 工具的 `parameters` 与 `output.schema` 编译归一化为 `dsh-tools` 原生 JSON Schema（通过 `assertSupportedJsonSchema`、`assertObjectJsonSchema` 与 `projectToolSchema` 校验）。
- **安装与升级提示**——请使用 `npm install dsh-duckmap@0.4.1-patch.1` 或 `npm install dsh-duckmap@latest` 安装或升级到此修复版本。

### 0.4.1

- **DSH `0.3.0-rc.5` 与 `0.4.0-rc.1` 双基线单包兼容**——完成 Cordis 4.2.1/4.3.0、全部宿主服务、客户端平台模块表（React 19）、4 个 UI 槽位、工作区文件树拖拽（兼容 `data-files-entry="directory"`）与清单版本门控双基线核验，单包独立打包安装即用。
- **MapLibre GL v5 与 8-Chunk 单文件产物**——客户端地图资产升级至 MapLibre GL v5（含自托管 CSP Worker），8 份单文件 closure-factory 产物零哈希 `.cjs` 子包、零 `[EVAL]` 构建警告。
- **AI 可信闭环三件套（引用、语义自动专题、撤销/重做）**——新增结构化事实引用（Citation）与一键复制 Markdown、专题图 `method: "auto"` 语义自动分类（`gnbu`/`bluered`/`set2` 色带与结果回显），以及地图内双标签消息抽屉（`操作历史 | 诊断 / 日志`）与会话级 Undo/Redo 时间轴。
- **远程只读 HTTPS `.duckdb` 数据库附加**——SQL Console 支持在本地 DuckDB/SQLite 之外附加远程只读 HTTPS `.duckdb` 数据库并统一受只读 SQL 守卫约束。
- **对比双图例导出与统一顶栏图标**——多图层并排/卷帘对比支持双图例叠加与 PNG 导出；顶栏升级为统一线性图标集，支持 `.dmap` / `.dmapkg` / `.rgispkg` 保存与加载，以及历史 `.rgis` / `.rgisx` 只读兼容导入。
- **内存治理与生命周期加固**——新增延迟建表、孤儿表回收、高水位 LRU 淘汰、插件热升级锁定、DSH 宿主动态 `.tgz` UI 扩展安全降级提示，以及严格 Opt-in 遥测（默认关闭、零被动系统探测）。

### 0.3.3

- **SQL Console 数据库连接**——支持附加本地 DuckDB/SQLite 数据库并将查询结果保存为数据库文件，只读 SQL 守卫覆盖已附加库。
- **底图与界面优化**——新增 Esri/CartoDB 矢量底图，统一属性表与 SQL Console 样式及中文文案。
- **单文件懒加载分包**——`assets/deck.js` 与 `assets/tile3d.js` 改为单文件打包，消除哈希 `.cjs` 子分包。

### 0.3.2

- **SQL Console、笔记本与看板**——新增 `.sql`、`.nb` 与 `.dash` 文档、工作区只读表挂载、在线服务探测与 SQL 结果一键上图。
- **工作区拖拽与格式扩展**——新增 DSH 工作区文件树拖拽上图，扩展 FlatGeobuf、GeoPackage、GPX、KML/KMZ、TopoJSON、GeoParquet 与本地 MBTiles/PMTiles 支持。

### 0.3.0

- **DSH 0.3 兼容**——设置页迁移至 `settings.section`，客户端 externals 对齐 DSH 0.3 动态平台模块表。

## 问题反馈与开源许可

- **问题反馈与建议**：[GitHub Issues](https://github.com/duckmap-ai/duckmap/issues)
- **开源代码仓库**：[github.com/duckmap-ai/duckmap](https://github.com/duckmap-ai/duckmap)
- **开源许可**：[MIT](./LICENSE)（保留 MIT 许可与上游 `dsh-webgis` 演进脉络）
