# DuckMap MCP connection

DeepSeek Harness（DSH）profile 插件包：在当前 profile 中插入一个 stdio MCP 客户端，
连接本地 DuckMap MCP 服务器（`packages/adapter-mcp/dist/cli.js`），并挂载
DSH 工作区桥接插件（host + client 双面）。

## 使用

1. 在仓库根目录构建 MCP CLI：`pnpm --filter duckmap-mcp build`。
2. 编辑 `cordis.patch.yml`，将三个 `/absolute/path/to/...` 占位符替换为本地实际路径：
   Node 可执行文件、`packages/adapter-mcp/dist/cli.js`、默认工作目录。
3. 在 DSH profile 的 `package.json` 中把本目录作为 `link:` 依赖加入
   （包名 `@local/duckmap-mcp-bundle`），并在 profile 插件列表中启用
   `DuckMap MCP connection`。

主要行为：

- 服务器名：`duckmap`
- 启动命令：`node <cli.js> --dynamic-workdir`
- 工作区解析：MCP 服务器不再使用写死的静态工作目录；`workspace-bridge.js`
  在每次 `mcp__duckmap__*` 工具调用时读取当前 DSH 会话的工作区，通过
  `__duckmapHostContext` 随调用传入，DuckMap 将自动保存（`<工作区>/maps/*.dmap`）、
  相对数据路径与工作区地图路由绑定到用户当前工作区。
- 未收到工作区上下文的调用不会回退到 `process.cwd()` 或任何固定测试目录。
- 浏览器行为：两个半边协作完成内置浏览器自动打开。
  - **能力探测（`workspace-bridge.js`）**：读取 active client 行
    （`clientModules.graph().entries`）。当内置侧边栏浏览器客户端
    （`@deepseek-ai/dsh-client-ui-sidebar-browser`）与本包 client 半边
    （`@local/duckmap-mcp-bundle`）同时为 active 行时，在
    `__duckmapHostContext.browser` 中声明
    `{ managed: true, preferredSurface: "embedded" }`；否则声明
    `{ managed: false, preferredSurface: "desktop" }`（不声称宿主托管）。
    同时保留 `host: "dsh"` 用于遥测与过渡兼容。
  - **显式 `openInBrowser: true`**：`duckmap-mcp` 抑制系统浏览器拉起（宿主托管时
    结果含 `openInBrowserSuppressed: true`）；host 桥接在
    `webgis_open_workbench` / `webgis_session` 的成功结果中标注
    `openedByHost: true`（`webgis_open_workbench` 优先 `embeddedUrl`，否则
    `workbenchUrl`；`webgis_session` 使用 `workbenchUrl`；`openedInBrowser: true`
    或失败结果不标注）。
  - **自动打开（`client.js`）**：client 半边监听当前会话追加的 `tool/result`
    事件，读取带 `openedByHost: true` 的结果，调用
    `sidebarRight.openTab('browser', { params: { url } })` 自动打开右侧栏内置
    浏览器（仅接受回环地址的 http/https URL；不调用 `window.open`，不拉起系统
    浏览器）。
  - **默认不打开**：`openInBrowser` 未传或为 `false` 时，不打开侧边栏，也不产生
    `openedByHost` 标注。
  - 配置同时设置 `DUCKMAP_AUTO_OPEN=0`，作为系统浏览器拉起的硬禁用兜底。

关闭插件即停用该 MCP 连接与自动打开行为。
