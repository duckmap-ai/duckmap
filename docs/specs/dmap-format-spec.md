# DuckMap 地图文件格式与工作空间自动保存规范（`.dmap` / `.dmapkg`）

> **文档状态**：v0.4（定稿；面向 Agent 上下文的工作空间自动保存 + 双 pkg 打包交付模式已确认）
> **适用范围**：DuckMap 工作空间自动轻量化保存、自动识别切换、便携包导出与打开
> **关联实现**：`packages/shared/src/dmap-project.ts`、`packages/core/src/dmap-project.ts`、`packages/core/src/workspace-autosave.ts`、`packages/core/src/routes-layers.ts`、`packages/core/src/messages/persist.ts`、`packages/web-ui/src/LayerPanel.tsx`、`packages/web-ui/src/file-entry.ts`

---

## 1. 目的与范围

本规范定义 DuckMap 面向 Agent 对话上下文的地图文件体系与双层交互范式：

- **工作态（自动、轻量）— `.dmap`**：作为 Agent 对话工作空间的输出物，自动保存在 **`<workdir>/maps/<name>.dmap`**（遵循 **1 张地图 = 1 个可见 `.dmap` 文件**）；
- **交付态（手动、离线便携）— `.dmapkg` / `.rgispkg`**：仅在「导出 / 打包」时提供两种便携包格式，分别对应 DuckMap 便携包与 RustGIS 便携包；
- 同时定义与 MapLibre Style Specification v8 的兼容边界、内联与打包的数据量级限制、无源内存大图层自动物化保活策略（策略 A）与打开格式范围。

旧 `.duckmap` / `.duckmap.zip`（以及 `.duckmap.logs`）**彻底不再支持**；非打包的 **`.rgis` / `.rgisx` 文件在打开与导出阶段暂不再兼容**（统一使用 `.dmap` / `.dmapkg` / `.rgispkg`）。所有拒绝入口必须返回明确错误码与提示。

规范性用语：

- **必须（MUST）**：实现必须满足；
- **应当（SHOULD）**：除非有明确理由，否则应当满足；
- **可以（MAY）**：可选实现；
- **禁止（MUST NOT）**：实现不得出现。

---

## 2. 术语

| 术语 | 定义 |
| :--- | :--- |
| **内联（inline）** | 图文数据直接写入 `.dmap` 的 GeoJSON source `data` 字段 |
| **引用（reference）** | `.dmap` 不写实际数据，仅写本地文件路径或 URL |
| **关联（association）** | `.dmap` 不写实际数据，仅写数据库连接 + 表等恢复信息 |
| **打包（package）** | `.dmapkg` 内将图层数据写入 `data/*`，内部 `.dmap` 以相对路径引用 |
| **无源内存图层** | 无本地 `sourcePath`、无数据库关联、非物化落盘的派生图层（SQL 结果、空间分析结果、选区导出等） |
| **要素数** | 图层的总要素/总行数，优先取 `totalCount`，否则取 `featureCount` / `features.length` |
| **序列化字节数** | 图层 GeoJSON 以 UTF-8 `JSON.stringify` 后的实际字节数（含几何与属性） |

---

## 3. MapLibre Style JSON v8 兼容性要求

### 3.1 兼容目标

`.dmap`（以及 `.dmapkg` 内的 `.dmap`）是 **MapLibre Style JSON v8 的超集文档**：

- 顶层必须是合法 MapLibre Style JSON v8；
- 第三方 MapLibre 应用在数据可访问（内联、可解析 URL 等）时，应当能够直接加载并渲染图层；
- DuckMap 专有信息只能放在 `metadata.duckmap`（或后续约定的 `metadata` 扩展键）中。

> 兼容性边界：本地宿主机路径、DuckDB 关联、Deck.gl / 3D Tiles / 离线瓦片及专题视觉样式属于 DuckMap 扩展能力；第三方 MapLibre 无法解析时，对应图层可以显示为空，但不得导致整份 style JSON 校验或解析失败。

### 3.2 结构约束

1. **必须**包含合法的 `version: 8`、`sources`、`layers`。
2. `sources` / `layers` 内的对象**禁止**写入非 MapLibre 规范字段；DuckMap 扩展字段必须位于 `metadata.duckmap`。
3. 内联 GeoJSON source：
   - `type` 必须为 `"geojson"`；
   - `data` 必须是合法的 GeoJSON 对象（`FeatureCollection` 等），`FeatureCollection` 应当带合法 `features` 数组。
4. 引用型 GeoJSON source：
   - `data` 写成 URL/路径字符串（`./data/xxx.geojson` 或可访问 URL）；
   - 对于数据库关联或暂不可解析的图层，`data` **应当**写入空 `FeatureCollection`：`{"type":"FeatureCollection","features":[]}`，保证第三方 MapLibre 能正常解析整份文档。
5. 坐标：
   - 所有几何与视野坐标**必须**统一为 WGS-84；
   - 底图 CRS 写入 `metadata.duckmap.basemap.crs`。
6. 扩展元数据：
   - 图层顺序、样式、分组、可见性、专题符号、聚合显示开关（`cluster`，含显式 `false`）与重合值、数据源契约、声明式状态绑定等写入 `metadata.duckmap`；
   - `schemaVersion` 必须随协议变更递增，读取端必须拒绝高于自身支持版本的文件并给出明确提示。
7. 不**得**把二进制数据（瓦片归档、栅格、3D Tiles 等）编码进 `.dmap` JSON 内联字段。

### 3.3 内联数据与 MapLibre 性能说明

MapLibre Style Spec 本身**没有**规定内联 GeoJSON 的数量/大小硬上限。内联数据会在主线程 JSON 解析、并在 worker 中经过 geojson-vt 切瓦片，内存占用与初始化耗时随要素数和几何复杂度快速增长。因此本规范中的内联限制属于 **DuckMap 文件与性能护栏**，而非 MapLibre 规范限制。

---

## 4. 数据量级限制（规范性）

以下数值为强制阈值；所有阈值常量必须集中定义在共享包（`@duckmap/shared`）并由保存、导出、打开、预检共用，禁止各处硬编码不同数值。

### 4.1 `.dmap` 内联限制

| 限制项 | 阈值 | 规则 |
| :--- | :--- | :--- |
| 单层内联要素数 | **≤ 2,000** | 要素数 > 2,000 的图层**禁止**内联 |
| 单层内联 GeoJSON 大小 | **≤ 4 MiB**（4,194,304 字节） | 序列化字节 > 4 MiB 的图层**禁止**内联 |
| 单 `.dmap` 全图内联数据总量 | **≤ 16 MiB**（16,777,216 字节） | 所有内联图层序列化字节之和不得超过 |
| 单个 `.dmap` 文件硬上限 | **≤ 32 MiB**（33,554,432 字节） | 文件总大小（含样式、元数据、内联数据）；超过**禁止**以 `.dmap` 保存 |

判定规则：

```
可内联 = 图层已物化（materialized）
      && 要素数 ≤ 2,000
      && 单层序列化字节 ≤ 4 MiB
      && 加入后全图内联数据总量 ≤ 16 MiB
```

- 要素数与字节数限制**必须同时满足**（AND 关系），任一超限即不得内联。
- 要素数必须按图层总行数判断；对未物化图层，禁止仅以当前预览 `features.length` 判断。
- 属性字段宽、几何复杂但要素数 ≤ 2,000 的图层，同样受 4 MiB 字节限制约束。
- 所有数值均按原始序列化结果计算，实现**可以**通过坐标精度优化减小体积，但不得以截断要素的方式规避限制。

### 4.2 `.dmapkg` 限制

| 限制项 | 阈值 | 规则 |
| :--- | :--- | :--- |
| 包内单图层数据文件 | **默认推荐 ≤ 128 MiB**（134,217,728 字节） | 超过 128 MiB 时默认**不勾选“打包”**，由用户在另存为打包选项菜单中主动勾选“打包”；不设硬上限 |
| 无源内存大图层 | **强制物化打包** | 不适用 128 MiB 默认不打包规则，必须物化写入 `data/`，在选项中强制勾选且不可取消 |
| 单个 `.dmapkg` 整包 | **不限制 ZIP 包大小上限** | 导出与读取均不得以整包大小作为硬拒绝条件；实现必须支持流式/按需读取，避免一次性整包读入内存 |
| 浏览器上传 / `Open` | **≤ 32 MiB**（33,554,432 字节） | 超过时引导使用 `File → Load map from local` |
| 包内 `.dmap` 文件 | 遵循 4.1 全部内联限制 | 小图层可内联；大图层数据放 `data/*` |

补充规则：

- `.dmapkg` 是 ZIP 容器，**必须**始终为 ZIP 格式；显式选择 `.dmapkg` 时**禁止**降级输出普通 `.dmap`。
- `.dmapkg` 不设整包大小上限；单层数据文件超过 128 MiB 时，导出预检**必须**显示该层预估大小（MB），默认推荐“不打包”（不勾选），但用户**可以**主动勾选“打包”，最终按用户勾选结果决定打包内容。
- 导出/写入必须采用临时文件 + 原子替换；`.dmapkg` 写入采用流式 ZIP（避免整包常驻内存），本地读取必须基于 ZIP 中央目录按需解压并支持流式读取。
- 单层超过 128 MiB 且用户勾选打包、或整包体积很大时，不得因体积回退为本地路径引用或静默丢弃，必须在结果提示中明确实际打包内容与仍为外部依赖的项目。
- 无源内存大图层打包进 `.dmapkg` 时必须物化/序列化进 `data/`，不受 128 MiB 默认不打包规则约束；在另存为选项中单独分组并强制勾选（不可取消），确保包内保存完整数据。

### 4.3 “更大文件”判定与默认格式触发

导出预检按下述规则计算推荐格式（`recommendedFormat`）：

1. `.dmap` 不可输出：可内联数据总量 > 16 MiB（`DMAP_INLINE_TOTAL_EXCEEDED`）或序列化后文件 > 32 MiB（`DMAP_FILE_TOO_LARGE`）→ 推荐 `.dmapkg`；
2. 存在任一 `.dmap` 非内联影响（`bigLayers`）：本地大文件路径引用、数据库大图层关联、离线瓦片路径、在线栅格/3D Tiles、无源内存大图层占位 → 推荐 `.dmapkg`；
3. 存在任一 `.dmapkg` 打包候选（`items`）：非内联数据库大图层、非内联外部数据文件（含 DuckDB）、引用本地归档的离线瓦片图层、无源内存大图层 → 推荐 `.dmapkg`；
4. 其余情况（所有图层均可内联、无打包候选、`.dmap` 可输出）→ 推荐 `.dmap`。

等价地：`hasBigLayers = impacts.length > 0 || candidates.length > 0 || !canSaveDmap`，`recommendedFormat = hasBigLayers ? 'dmapkg' : 'dmap'`。

- 非内联外部数据文件的判定复用 4.1 的内联阈值（要素数 >2,000 或序列化字节 >4 MiB）；引用本地归档的离线瓦片图层始终进入打包候选并推荐 `.dmapkg`。
- 若用户显式选择 `.dmap`，系统**不得**静默改扩展名为 `.dmapkg`，但必须执行第 7 节的轻量格式提示与确认流程；`.dmap` 不可输出时禁止确认并引导改用 `.dmapkg`。

---

## 5. 逐图层数据策略

### 5.1 `.dmap`（轻量工程）

| 图层类型 | 条件 | 数据策略 |
| :--- | :--- | :--- |
| 矢量图层 | 满足 4.1 内联规则 | `kind: inline`，写入完整 GeoJSON |
| 矢量图层 · 本地源 | 超出内联限制且有本地 `sourcePath` | `kind: file`，**不写实际数据**；写相对路径（位于工程目录内时优先）或绝对路径 |
| 矢量图层 · 数据库 | ≤2,000 且 ≤4 MiB（满足 4.1 内联规则） | 内联完整数据作为预览，同时保留数据库连接 + 表关联元数据（`kind: db`） |
| 矢量图层 · 数据库 | 超出内联限制 | **不写实际数据**；仅保存数据库关联（`kind: db`，空 GeoJSON 占位），并在预检与打开提示中标注 |
| 矢量图层 · 无源内存 | 超出内联限制 | **工作空间自动保存（策略 A）**：自动物化到 `<workdir>/maps/.data/<mapName>/<layer>.parquet`（DuckDB 表优先）或 `.geojson`，并在 `.dmap` 中以相对路径 `./.data/...` 引用（保证重开 100% 不丢数据，且 `<workdir>/maps/` 目录内仍保持 1 张地图 = 1 个 `.dmap` 文件）；手动调用纯无目录序列化时回退为 `kind: memory-placeholder` 并提示 |
| 离线瓦片归档 | — | 仅写来源路径与元数据，不内联归档 |
| 在线栅格服务 / 3D Tiles | — | 仅写脱敏 URL 与元数据 |
| 全部图层 | 全图内联超 16 MiB 或文件超 32 MiB | 不得继续输出 `.dmap`；引导改用 `.dmapkg` 或减少内联图层 |

相对路径规则：

- 位于工程文件所在目录内的源路径，**应当**存为相对路径（`./...`）；
- 位于工程目录外的源路径可以存绝对路径，但打开端必须做安全校验；
- 打开时**必须**拒绝 `../` 路径越界读取。

### 5.2 `.dmapkg`（便携包）

| 图层类型 | 数据策略 |
| :--- | :--- |
| ≤2,000 要素且 ≤4 MiB 的矢量图层 | 可以内联在包内 `.dmap` 中（与 `.dmap` 规则一致） |
| >2,000 要素或 >4 MiB 的本地文件图层（含 DuckDB / GeoParquet 等外部文件） | 进入另存为打包选项菜单（“外部数据文件/包括 DuckDB”）；用户勾选“打包”时按源文件原样复制到 `data/<唯一文件名>`（共享同一源文件的多个图层按源去重，只打包一次），包内 `.dmap` 使用相对路径 `./data/...`；不勾选时保留来源引用并列为外部依赖 |
| 无源内存大图层（SQL/分析派生等） | **强制**物化为 `data/<唯一文件名>.geojson`，包内 `.dmap` 使用相对引用；单独分组、强制勾选且不可取消，不适用 128 MiB 默认不打包规则；必须在打包清单中列出，不得静默丢弃 |
| 数据库大图层（>2,000 要素或 >4 MiB） | 进入另存为打包选项菜单（“数据库大图层”）；用户勾选“打包”时查询完整要素并物化为 `data/<唯一文件名>.geojson`（不复制数据库服务连接）；不勾选时保留数据库关联，并在预检与元数据中显式标记“仍依赖数据库连接” |
| 离线瓦片归档 | 进入另存为打包选项菜单（“瓦片包”）；用户勾选“打包”时写入 `data/`（`/` 或目录结构由实现定义）；不勾选时保留来源路径并列为外部依赖 |
| 在线栅格服务 / 3D Tiles | 仅写脱敏 URL，不打包 |
| 单层数据文件 >128 MiB | 不设硬上限；默认推荐不打包（不勾选），用户可主动勾选“打包”，按用户最终勾选结果输出（无源内存大图层除外，必须强制打包） |
| 单个 `.dmapkg` 整包 | 不限制 ZIP 包大小上限；必须支持流式/按需读取 |

### 5.3 打开时的缺失引用处理

1. 引用的本地文件不存在或不可读时：
   - 保留图层元数据、样式与顺序；
   - 使用空 `FeatureCollection` 占位，保证 MapLibre 文档可渲染；
   - **必须**在响应 `notices` 与界面提示中明确展示“文件未找到/解析失败”，不得静默忽略。
2. 数据库关联图层未连接数据库时：
   - 保留关联配置；
   - 明确提示需恢复数据库连接后刷新。
3. `.dmap` 中 `memory` / 占位图层：
   - 明确提示无完整数据，需要重新加载源数据或改用 `.dmapkg`。

---

## 6. `.dmapkg` 容器结构

```
<projectName>.dmapkg              （ZIP）
├── <projectName>.dmap            （MapLibre Style JSON v8 + metadata.duckmap）
├── <projectName>.dmap.logs/
│   └── messages.json             （随地图保存/打包的消息日志 sidecar）
└── data/
    ├── <layer>.geojson
    └── ...
```

规范要求：

1. ZIP 根目录**必须**存在且仅存在一个 `.dmap` 工程文件（忽略 `__MACOSX/` 等系统目录）。
2. 包内 `data/` 只存放图层数据文件与必要附属文件；文件名必须经过安全化并去重。
3. 包内 `.dmap` 中引用打包数据的 `sources[*].data` / `metadata.duckmap.datasets` 路径**必须**为相对路径 `./data/...`。
4. 解压/读取时**必须**防止路径穿越（`../`、绝对路径等），只允许读取包内安全相对路径。
5. `.dmapkg` 内不得包含真实密钥、token 等敏感信息；URL 必须脱敏。
6. 数据文件推荐使用 `.geojson`（与 MapLibre geojson source 兼容）；由其他格式转换时需保持属性与几何完整。
7. 消息日志 sidecar 必须随地图保存/打包：`.dmap` 对应同级目录 `<projectName>.dmap.logs/messages.json`；`.dmapkg` 内置于 ZIP 根目录的 `<projectName>.dmap.logs/messages.json`，打开包时恢复。sidecar 读取上限为 2 MiB（`SESSION_MESSAGE_SIDECAR_MAX_BYTES`），超限或格式无效按提示处理且不阻断地图打开。
8. 多个图层共享同一外部数据文件或瓦片归档时，打包清单按源去重为单个候选，ZIP `data/` 中只写入一个条目，包内 `.dmap` 的多个 dataset 可以引用同一相对路径。
9. ZIP 内数据条目路径不带 `./` 前缀（如 `data/<name>.geojson`）；包内 `.dmap` 的 `sources[*].data` 与 `metadata.duckmap.datasets[*].path` 使用 `./data/<name>` 相对引用。

---

## 7. 保存前预检与提示

### 7.1 预检内容

保存 / 导出前**必须**通过统一导出预检（`analyzeDmapExportPlan`）计算并返回：

- 推荐格式与 `.dmap` 可输出性：`recommendedFormat`、`canSaveDmap`、`dmapBlockedReason`；
- `.dmap` 受影响图层清单（`bigLayers`）：每个图层的要素数、将采用的策略（内联 / 本地路径引用 / 数据库关联 / 瓦片路径 / 在线服务 URL / 仅元数据占位）与说明；
- `.dmapkg` 打包候选（`items`）：按类别（`db` / `external` / `tile` / `memory`）分组，包含图层名称、预估字节与 MB、是否超过 128 MiB、默认是否勾选、是否强制打包及原因；
- 全图预估内联字节总量（`inlineTotalBytes`）、预计 `.dmap` 字节数与 MB（`estimatedDmapBytes` / `estimatedDmapMB`）及提示列表（`notices`）。

预检阶段不得破坏性物化大图层；预估可基于本地文件 `stat`、已物化 GeoJSON 序列化字节或要素数采样估算，并明确标注为“约/预估”。

### 7.2 轻量格式（`.dmap`）提示

当用户选择 `.dmap` 且存在大图层时，**必须**给出明确提示，至少包含：

1. 文案必须说明：“**轻量格式 `.dmap` 不会打包大表数据**”；
2. 列出受影响图层名称、要素数及将采用的保存方式（路径引用 / 数据库关联 / 无数据占位）；
3. 对无源内存大图层单独强调“重新打开后不会包含完整数据，需要重新加载/计算”；
4. 提供“一键改存 `.dmapkg`”入口；
5. 用户确认后方可继续保存 `.dmap`；禁止静默截断为抽样数据。

### 7.3 禁止的静默行为

- 禁止在 `.dmap` 中把超限图层静默截断为抽样预览；
- 禁止 `.dmapkg` 在无用户知情的情况下降级为普通 `.dmap` 或保留外部路径却宣称完整打包；
- 禁止打开工程时把缺失引用/解析失败仅写入日志而不提示用户；
- 禁止导出后留下错误的工程路径绑定（如另存为 B 后 Save Map 仍覆盖旧文件 A）。

### 7.4 `.dmapkg` 另存为打包选项菜单

当用户在 Save As 中选择 `.dmapkg`（或 Save Map 覆盖已绑定 `.dmapkg` 需要重新确定打包内容）时，系统**必须**主动识别可打包内容并弹出选项菜单，由用户最终确定打包内容：

1. **数据库大图层**：关联数据库且超过轻量阈值（>2,000 要素或 >4 MiB）的图层；
2. **外部数据文件 / 包括 DuckDB**：引用本地外部数据文件（含 DuckDB / GeoParquet）的图层；
3. **瓦片包**：离线瓦片归档（MBTiles / PMTiles 等）。

此外，无源内存大图层须在单独分组“无源内存大图层（强制打包）”中列出。

菜单中每一项**必须**显示：

- 图层名称与类别；
- 数据文件预估大小（单位：MB，显示为“约 X MB”；极小文件不低于 0.01 MB，无法预估时显示“大小未知”）；
- 单层数据文件超过 128 MiB 时默认**不勾选**，并标注“不打包（推荐）”；用户可以主动勾选“打包”；
- 无源内存大图层强制勾选且不可取消，并标注“强制打包（不可取消）”；
- 其余可打包项默认勾选。

规则：

- 用户最终勾选的集合就是本次 `.dmapkg` 实际打包进 `data/` 的内容；请求载荷中的 `selectedPackLayers` 为候选 ID 列表（后端同时兼容共享文件任一图层 ID）：字段缺省按默认勾选；显式传入空数组 `[]` 表示所有可选候选均不打包（强制项仍打包）。
- 未勾选的项在包内 `.dmap` 中保留路径引用或数据库关联，并**必须**在预检、元数据 `package.externalDependencies` 与打开提示中标记为“外部依赖/未打包”。
- 无源内存大图层必须单独列出并强制纳入打包清单（不得取消、不得静默丢弃）。
- 多个图层共享同一外部文件/瓦片包时**必须**按源去重展示（`layerIds` 记录共享图层），只计算/显示一次预估大小，并在 `data/` 中只写入一个文件条目。
- 预估大小可基于本地文件 `stat`、瓦片包文件大小、已物化数据序列化字节或要素数估算，必须标注“预估/约”。
- 打包过程不得整包常驻内存，必须支持流式写入；`.dmapkg` 不限制整包大小。

---

## 8. 工作空间自动保存与便携包导出语义（v0.4 Agent 上下文范式）

### 8.1 工作空间自动轻量化保存（替代传统「保存地图」）

1. **统一落盘目录**：所有宿主（DSH / MCP / Standalone CLI）统一保存在 **`<workdir>/maps/<name>.dmap`**（允许通过环境变量 `DUCKMAP_OUTPUT_DIR` 覆盖）。
2. **1 张地图 = 1 个可见 `.dmap` 文件**：
   - 消息日志 sidecar 收纳到隐藏目录 **`<workdir>/maps/.logs/<name>.messages.json`**（打开旧工程时兼容回退读取同级 `<name>.dmap.logs/messages.json`）；
   - 无源内存大图层的自动物化缓存收纳到隐藏目录 **`<workdir>/maps/.data/<name>/<layer>.(parquet|geojson)`**；
   - 因此用户在 `<workdir>/maps/` 下只看到干干净净的 `<name>.dmap` 文件。
3. **懒创建铁律（防空文件垃圾）**：
   - 空白画布不建文件；
   - **仅在首次产生有效图层内容（`layers.length > 0`：加载图层 / 绘要素 / SQL 上图 / 空间分析结果）时自动创建并绑定 `.dmap` 文件**；
   - **不含仅切换底图或平移缩放**：仅切非默认底图不会触发创建空白 `.dmap`。
4. **自动命名与单文件绑定**：
   - 命名优先级：`显式 mapName / 会话标题` → `首个主图层语义名 + 日期` → `duckmap_YYYYMMDD_HHMM`；重名自动顺延 `-2 / -3`；
   - 绑定后所有后续图层/样式/分组变更经防抖（约 1.2s）+ 临时文件原子替换（`writeFileAtomic`）覆写同一 `.dmap`，不产生副本爆炸；
   - 支持标题栏**内联重命名**：原子同步重命名 `<name>.dmap`、`.logs/<name>.messages.json` 与 `.data/<name>/` 并更新相对路径引用。
5. **`.dmapkg` / `.rgispkg` 只读导入原则**：
   - 打开 `.dmapkg` 或 `.rgispkg` 便携包时**永不覆写原压缩包**；工作态编辑将派生并自动保存到工作区 `<workdir>/maps/<name>.dmap`。
6. **UI 交互简化**：
   - 取消传统「文件」菜单中的「打开地图」「保存地图」「另存为」「Load map from local」冗余项；
   - 标题栏显示可点击的**工作区地图切换器 + 内联重命名 + 自动保存状态胶囊**（`● 已保存` / `◌ 保存中…`，`Cmd/Ctrl+S` 立即冲刷落盘）；
   - 顶栏菜单收敛为 **`添加 ▾`（文件与本地路径自动嗅探数据/地图） / `分析 ▾` / `导出 ▾`** 三项。

### 8.2 导出 / 打包（仅 2 种便携包格式）

导出 / 另存为工程弹窗**仅提供 2 种便携包格式**：

1. **`.dmapkg`**（DuckMap 便携地图包，默认选中）：ZIP 容器，不限制整包大小；自动展示数据库大图层 / 外部数据文件（含 DuckDB 与 `.data/` 物化层）/ 瓦片包三类打包勾选清单，无源内存大图层强制打包，并内嵌 `<projectName>.dmap.logs/messages.json`；
2. **`.rgispkg`**（RustGIS 便携包）：RustGIS 兼容 ZIP 离线工程包。

规则：

- 导出前必须先冲刷客户端待落盘的样式编辑（含防抖中的样式/聚合开关修改）；
- 导出便携包**不会破坏当前会话与工作区 `.dmap` 的自动保存绑定**；
- 导出菜单同时提供「导出地图图片 / PDF」与「复制当前 `.dmap` 路径」。

---

## 9. 格式兼容边界与旧格式移除

1. 新工作区自动保存统一输出 `.dmap`；手动导出/打包统一输出 `.dmapkg` 或 `.rgispkg`，**彻底不再写 `.duckmap` / `.duckmap.zip` / `.rgis`**。
2. **彻底拒绝旧 `.duckmap` / `.duckmap.zip`（`LEGACY_FORMAT_UNSUPPORTED`）**，同时**打开阶段暂不再兼容非打包 `.rgis` / `.rgisx` 文件（`RGIS_FORMAT_UNSUPPORTED`）**：
   - 打开/导入支持：**`.dmap`**（含标准 MapLibre Style v8 JSON）、**`.dmapkg`**、**`.rgispkg`**；
   - 明确拒绝：`.duckmap` / `.duckmap.zip`（含内含 `.duckmap` 的 ZIP）、`.rgis` / `.rgisx`；
   - 所有入口保持一致：浏览器文件选择、拖拽、对话引用、本地路径加载（统一 `/webgis/load-local` 与 `/webgis/load-map-local`）、AI 工具 `webgis_import_project`。
3. 协议常量集中定义在 `@duckmap/shared/dmap-project`：
   - `DMAP_INLINE_MAX_FEATURES = 2_000`、`DMAP_INLINE_MAX_BYTES = 4 MiB`、`DMAP_INLINE_TOTAL_MAX_BYTES = 16 MiB`、`DMAP_FILE_MAX_BYTES = 32 MiB`；
   - `DMAP_PACKAGE_SINGLE_RECOMMEND_MAX_BYTES = 128 MiB`（仅为默认推荐阈值，不设硬上限）；
   - `DMAP_SCHEMA_VERSION = 2` / `DMAP_READ_SCHEMA_VERSION = 2`；
   - `.dmapkg` 不限制整包大小（本地读取走中央目录按需解压）；浏览器上传上限保持 **32 MiB**（超过时引导「添加 → 从本地路径加载」）。

---

## 10. 验收用例（最低覆盖）

1. **边界值**：2,000 与 2,001 要素图层；4 MiB 与 4 MiB+1 字节图层；16 MiB 全图内联边界（超过时 `.dmap` 阻止并推荐 `.dmapkg`）；32 MiB `.dmap` 文件硬上限。
2. **混合项目**：小图层内联 + 本地大文件路径引用 + DB 关联 + 无源内存大图层，保存为 `.dmap` 的提示与结果。
3. **`.dmapkg`**：显式 `.dmapkg` 始终为 ZIP；不限制整包大小（支持流式写入与本地按需读取）；单层 128 MiB 边界默认不勾选且可主动勾选；共享外部文件按源去重只打包一次；未勾选项标记为外部依赖；无源内存大图层强制物化打包。
4. **无源内存大图层**：保存 `.dmap` 时仅保存元数据占位、禁止静默抽样；保存 `.dmapkg` 时正确物化并可在新会话打开。
5. **打开**：缺失本地引用提示；损坏/越界路径拒绝；旧 `.duckmap` / `.duckmap.zip`（含重命名后的含 `.duckmap` ZIP）明确拒绝并返回 `LEGACY_FORMAT_UNSUPPORTED`；旧 `.dmap` schemaVersion 拒绝。
6. **保存语义**：Save Map 覆盖原文件（4 种格式）；已绑定 `.dmapkg` 覆盖前重新确认打包内容；Save As 后绑定清除正确，不再覆写旧文件；浏览器上传工程无原路径时进入另存为。
7. **MapLibre 兼容**：`.dmap` 顶层合法、内联图层可被标准 MapLibre 解析渲染；非标准扩展字段仅存在于 `metadata`；无 DuckMap 元数据的标准 MapLibre Style v8 JSON 可导入。
8. **大小限制**：>32 MiB `.dmap` 浏览器 Open 给出本地加载引导且本地加载拒绝；`.dmapkg` 超过 32 MiB 时本地加载可用。
9. **消息日志 sidecar**：`.dmap` 工作区保存写入同级 `.dmap.logs/messages.json` 并可随打开恢复；`.dmapkg` 内嵌 `<project>.dmap.logs/messages.json` 并可随打开恢复；浏览器下载 `.dmap` 时 UI 明确提示仅导出主文件；旧 `.duckmap.logs` 不支持。
10. **另存为 UI**：4 种格式卡片与格式详情、自动推荐与用户显式选择、`.dmap` 阻塞提示与改用 `.dmapkg` 入口、`.dmapkg` 三类打包分类与预估 MB、>128 MiB 默认不勾选且可主动勾选、无源内存大图层强制勾选。

---

## 11. 已确认事项（v0.3 定稿，无遗留待评审项）

| 事项 | 定稿结论 |
| :--- | :--- |
| 2,000 阈值与 RustGIS 对齐关系 | 不修改 RustGIS 导出规则；在另存为格式详情中分别说明 `.dmap` 的 2,000 阈值与 `.rgis` 当前 `RGIS_EMBED_LIMIT = 100_000` 的差异 |
| `.dmapkg` 数据库大图层物化粒度 | 勾选“打包”时查询完整要素并物化为 `data/<name>.geojson`；预估大小取已物化序列化字节或按要素数估算；不勾选时保留数据库关联并标为外部依赖 |
| 外部 DuckDB / 外部数据文件 | 以图层本地 `sourcePath` 指向的外部数据文件为打包单元，按源文件原样复制到 `data/`（共享源文件去重为单条目）；不复制数据库服务连接；不勾选时保留路径引用并标为外部依赖 |
| Save Map 对 `.rgis` / `.rgispkg` | 支持同格式原子写回覆盖，复用 RustGIS 序列化与现有样式/扩展信息保真度 |
| Save As 后绑定切换 | Save As 成功后清空旧文件绑定（`projectPath` / `projectFormat = null`），后续 Save Map 不会覆写旧文件；重新打开文件后重新绑定 |
| 旧 `.duckmap` 文件处理 | 彻底不支持（含 `.duckmap.zip` 与 `.duckmap.logs`）；所有入口明确拒绝并提示改用 `.dmap` / `.dmapkg` / `.rgis` / `.rgispkg` |
| `.dmapkg` 内嵌消息日志恢复策略 | 打开 `.dmapkg` 时按内嵌 `messages.json` 恢复保存时的会话消息与命令记录（替换当前会话日志，随后追加本次打开事件）；sidecar 上限 2 MiB；旧 `.duckmap.logs` 不支持 |
| 浏览器 Save As `.dmap` 的 sidecar 落盘 | 浏览器直接下载无法自动写同级 `.dmap.logs/` 目录：仅导出 `.dmap` 主文件，并在对话框与完成提示中明确说明；写入 sidecar 请使用工作区保存（Save Map）或改用 `.dmapkg` 内嵌日志 |
| “更大文件”默认推荐阈值 | 统一按 4.3 规则：.dmap 不可输出、存在 `.dmap` 非内联影响（bigLayers）或存在任一 `.dmapkg` 打包候选（items）时推荐 `.dmapkg`；单层 >128 MiB 默认不勾选、可主动勾选（无源内存大图层强制打包） |

---

## 12. 决策记录

### 第二轮沟通决定（v0.2）

1. 按本规范重构，新保存/另存为采用 `.dmap` / `.dmapkg` / `.rgis` / `.rgispkg`，彻底放弃旧 `.duckmap` / `.duckmap.zip` 写入格式。
2. 2,000 与 RustGIS `RGIS_EMBED_LIMIT = 100_000` 的差异无需强行对齐，在另存为格式详情中分别说明即可。
3. `.dmapkg` 不限制 ZIP 整包大小上限；另存为选择 `.dmapkg` 时主动弹出打包选项菜单，分类为：① 数据库大图层；② 外部数据文件/包括 DuckDB；③ 瓦片包。每项显示单层数据文件预估大小（MB）；超过 128MB 的默认推荐“不打包”，用户可主动勾选“打包”，最终以用户勾选内容确定打包清单。
4. 消息日志 sidecar 后缀为 `.dmap.logs`，随地图文件保存/打包。

### 第四轮评审决定（v0.4 — Agent 工作空间自动保存范式）

9. **统一工作空间自动保存目录**：所有宿主统一落盘到 `<workdir>/maps/<name>.dmap`，遵循 **1 张地图 = 1 个可见 `.dmap` 文件**；日志 sidecar 收纳到 `<workdir>/maps/.logs/<name>.messages.json`，无源内存大图层自动物化至 `<workdir>/maps/.data/<name>/`（策略 A），保证重开不丢数据且工作区目录整洁。
10. **严格懒创建**：空白画布不建文件；仅在首次产生有效图层内容（加载图层 / 绘要素 / SQL 上图，`layers.length > 0`）时创建，不含仅切非默认底图。
11. **精简顶栏与导出格式**：取消传统「文件」菜单（打开地图 / 保存地图 / 另存为 / Load map from local），改为标题栏工作区地图切换器 + 自动保存状态胶囊 + 统一嗅探「添加」；导出工程仅提供 **`.dmapkg`** 与 **`.rgispkg`** 两种便携打包格式。
12. **格式打开范围**：支持 `.dmap` / `.dmapkg` / `.rgispkg`（及标准 MapLibre Style v8 JSON）；打开阶段暂不再兼容非打包 `.rgis` / `.rgisx` 文件。

---

## 13. 实现与验证

- 共享协议与常量：`packages/shared/src/dmap-project.ts`（`DMAP_*` 常量、候选/计划/文档类型、`isDmapZipBytes` / `isLegacyDuckmapZipBytes`）。
- `.dmap` / `.dmapkg` 编解码、预检、流式 ZIP 写入与按需读取：`packages/core/src/dmap-project.ts`。
- HTTP 路由（预检、另存为、保存、sidecar、本地加载、旧格式拒绝）：`packages/core/src/routes-layers.ts`、`packages/core/src/rgis-tools.ts`。
- 消息日志持久化与恢复：`packages/core/src/messages/persist.ts`。
- Web UI 另存为/打包选项/旧格式拒绝：`packages/web-ui/src/LayerPanel.tsx`、`packages/web-ui/src/file-entry.ts`、`packages/web-ui/src/i18n/dictionary.ts`。
- 自动化测试：`packages/core/tests/dmap-project.test.mjs`、`packages/core/tests/load-map-local.test.mjs`、`packages/core/tests/messages.test.mjs`、`packages/web-ui/tests/save-formats.test.mjs`。
- 验证命令：`pnpm run check:purity`、`pnpm run typecheck`、`pnpm test`。
