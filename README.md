# DuckMap

**DuckMap is a local-first DuckDB spatial analytics MCP server and interactive MapLibre / deck.gl WebGIS workbench (MIT).** All spatial compute, local files, SQL queries, and `.dmap` project saves stay on your machine.

## Quick Start (`duckmap-mcp`)

Requires **Node.js `^24.15.0 || >=26.13.1`**.

### Claude Code

```bash
claude mcp add -s user duckmap -- npx -y duckmap-mcp
```

Add `--profile lite` to expose the 16 high-frequency tools instead of all 71 tools (~84% smaller tool schema payload).

### Claude Desktop / Cursor / Windsurf (`mcp.json`)

```json
{
  "mcpServers": {
    "duckmap": {
      "command": "npx",
      "args": ["-y", "duckmap-mcp"]
    }
  }
}
```

For clients that do not advertise MCP Roots (such as Claude Desktop), append `"--workdir", "/absolute/path/to/your/data"` or bind a project directory per session with `webgis_session(action="set_workdir")`.

### OpenAI Codex CLI

```bash
codex mcp add duckmap -- npx -y duckmap-mcp
```

### Global Install & CLI

```bash
npm install -g duckmap-mcp
duckmap --help
```

See [`packages/adapter-mcp/README.md`](./packages/adapter-mcp/README.md) for **Gemini Desktop (1.159+)**, **WorkBuddy**, `--profile lite`, workspace resolution rules, and full CLI options.

## What DuckMap v0.4.0 Includes

| Capability | Summary |
| :--- | :--- |
| **Native DuckDB Spatial** | Loads local GeoParquet, GeoJSON, Shapefile, GeoPackage, CSV, Excel, and remote/database sources directly in Node.js (`@duckdb/node-api`). |
| **MCP Server (`duckmap-mcp`)** | 71 spatial, SQL, styling, session, and export tools (or 16 with `--profile lite`), 2 Resources (`duckmap://state`, `duckmap://workbench/url`), and 2 Prompts (`gis-assistant`, `spatial-analyst-guide`). |
| **Shared Local Daemon + CLI** | Single loopback daemon (`127.0.0.1`) with per-session workspace isolation, sticky leases, `duckmap` CLI, and copyable `SKILL.md` snippet. |
| **Interactive Workbench** | React + MapLibre GL JS + deck.gl live map synced over SSE, swipe & side-by-side layer comparison, SQL Console, and print/image export. |
| **Reversible & Citable AI** | Per-session Undo / Redo (`Cmd/Ctrl+Z`) with dual-tab History / Diagnostics drawer, `method="auto"` thematic presets (`gnbu` / `bluered` / `set2`), and copyable structured factual citations. |
| **Open Project Format** | Portable `.dmap` / `.dmapkg` map project files saved inside each session's workspace (`<workdir>/maps/`). |
| **DSH Native Adapter** | Optional DeepSeek Harness (0.3+) plugin packager under `packages/adapter-dsh`. |

## Supported Clients

- **Claude Code**, **Claude Desktop**, **OpenAI Codex CLI**, **Cursor**, **Windsurf**, **Antigravity**, **Gemini Desktop (1.159+)**, **WorkBuddy**
- **DeepSeek Harness (DSH 0.3+)** via `packages/adapter-dsh`

## Build from Source

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm run check:purity
```

### Run Standalone Browser Workbench

```bash
# Overseas / English (OpenFreeMap Liberty WGS-84, zero API key)
pnpm start -- --lang en --demo

# Chinese / Amap
pnpm start -- --demo
```

### Install Claude Code / Codex Skills

```bash
pnpm --filter @duckmap/skills run install:all
```

## FAQ

- **Does DuckMap upload my local spatial data?** No. Data loading, DuckDB SQL, geoprocessing, and `.dmap` project files run and stay locally on your machine.
- **How does DuckMap return maps to vision-capable agents?** `webgis_get_export_image` returns a native MCP image content block and persists a `savedPath` fallback on disk.
- **Does `duckmap-mcp` auto-open a browser window?** No by default. It returns a clickable loopback workbench URL; pass `--open` (or `DUCKMAP_AUTO_OPEN=1`) to opt in.

## Documentation & License

- MCP Server guide: [`packages/adapter-mcp/README.md`](./packages/adapter-mcp/README.md)
- Open `.dmap` / `.dmapkg` specification: [`docs/README.md`](./docs/README.md)
- Website & docs: [duckmap.app](https://duckmap.app)
- License: **MIT**
