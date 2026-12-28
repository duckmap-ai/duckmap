<div align="center">

<img src="./packages/adapter-mcp/icon.png" alt="DuckMap Logo" width="76" height="76" />

# DuckMap

**Local-first DuckDB spatial analytics MCP server & interactive MapLibre / deck.gl WebGIS workbench.**

*Let AI agents inspect, query, analyze, style, and map your local geospatial data — while every file, SQL query, and `.dmap` project stays on your machine.*

[![npm version](https://img.shields.io/npm/v/duckmap-mcp?color=0a84ff&label=npm)](https://www.npmjs.com/package/duckmap-mcp)
[![GitHub Release](https://img.shields.io/github/v/release/duckmap-ai/duckmap?color=34d399&label=release)](https://github.com/duckmap-ai/duckmap/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%5E24.15.0%20%7C%7C%20%3E%3D26.13.1-339933.svg)](https://nodejs.org/)

[Website](https://www.duckmap.app) · [Quick Start](#quick-start) · [MCP Guide](./packages/adapter-mcp/README.md) · [Tools](https://www.duckmap.app/en/docs/mcp/v0.4/tools/) · [Docs](https://www.duckmap.app/en/docs/) · [Issues](https://github.com/duckmap-ai/duckmap/issues)

</div>

<p align="center">
  <img src="https://www.duckmap.app/screenshots/01-Screen-en.png" alt="DuckMap interactive workbench showing NYC Yellow Taxi spatial hotspot and clustering analysis alongside an AI agent chat and dashboard" width="100%" />
</p>

---

## Why DuckMap

- **Native DuckDB Spatial, 100% local-first** — powered by `@duckdb/node-api` directly in Node.js (no cloud upload, no browser WASM memory ceiling for local files).
- **Agent-native & token-efficient** — exposes **71 MCP tools** (66 core + 5 orchestration), **2 Resources**, and **2 Prompts** over STDIO, or switch to `--profile lite` (**16 high-frequency tools**, ~84% smaller tool schema payload).
- **Live visual verification** — real-time MapLibre GL JS + deck.gl browser workbench synced via SSE, plus native MCP image returns (`webgis_get_export_image`) with `savedPath` disk fallback for vision-capable agents.
- **Reversible & citable workflows** — per-session Undo / Redo (`Cmd/Ctrl+Z`) with focus guard, dual-tab History / Diagnostics drawer, `method="auto"` thematic presets (`gnbu` / `bluered` / `set2`), and copyable structured factual citations.
- **Shared local daemon + CLI** — single loopback daemon (`127.0.0.1`) with per-session workspace isolation, sticky leases, the `duckmap` CLI, and copyable `SKILL.md` snippets.
- **Open & portable projects** — saves maps as `.dmap` (MapLibre Style JSON v8 superset) or `.dmapkg` containers inside `<workdir>/maps/`.

## How It Works

```mermaid
flowchart LR
  Agent["MCP Client / Agent<br/>(Claude, Codex, Cursor, Gemini, ...)"]
  Bridge["duckmap-mcp<br/>(STDIO Bridge / CLI)"]
  Daemon["Local Daemon (127.0.0.1)<br/>DuckDB Spatial + 71 Tools"]
  UI["Browser Workbench<br/>(MapLibre + deck.gl + SQL Studio)"]
  Disk["Local Workspace<br/>(<workdir>/maps/*.dmap)"]

  Agent <-->|STDIO JSON-RPC| Bridge
  Bridge <-->|Loopback HTTP + Bearer| Daemon
  Daemon <-->|HTTP + SSE| UI
  Daemon <-->|Direct Local I/O| Disk
```

## Quick Start

Requires **Node.js `^24.15.0 || >=26.13.1`**.

### Claude Code

```bash
claude mcp add -s user duckmap -- npx -y duckmap-mcp
```

Append `--profile lite` to reduce the exposed toolset from 71 to 16 high-frequency tools.

### OpenAI Codex CLI

```bash
codex mcp add duckmap -- npx -y duckmap-mcp
```

### Claude Desktop / Cursor / Windsurf / Antigravity

Add to your MCP config (`mcp.json` or `claude_desktop_config.json`):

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

> Clients that support MCP Roots (Claude Code, Cursor, Windsurf, etc.) automatically bind your active project folder. For hosts without Roots (such as Claude Desktop), append `"--workdir", "/absolute/path/to/your/data"` or let the agent bind per session via `webgis_session(action="set_workdir")`.

### Global Install & `duckmap` CLI

```bash
npm install -g duckmap-mcp
duckmap --help
```

### First Prompt

```text
Open the workbench, inspect sales.geojson in my workspace, create a 500m buffer, and apply graduated thematic styling.
```

DuckMap returns a clickable local workbench URL (`127.0.0.1:18920–18939`) without auto-launching your browser by default. Pass `--open` (or set `DUCKMAP_AUTO_OPEN=1`) to opt in.

> See [`packages/adapter-mcp/README.md`](./packages/adapter-mcp/README.md) for **Gemini Desktop (1.159+)**, **WorkBuddy**, `--profile lite`, workspace resolution precedence, and full CLI flags.

## Core Capabilities

| Area | Capabilities |
| :--- | :--- |
| **Data I/O** | Local vector & tabular loading, inspection, layer selection, geocoding, and read-only PostGIS / DuckDB / public S3 / OGC / ArcGIS / WMS / WMTS services |
| **Geoprocessing** | Buffer, clip, intersect, union, difference, dissolve, centroids, convex hull, bounding box, Voronoi, regular grid, simplify, smooth, explode, spatial join & aggregate |
| **Spatial Statistics** | Kernel density (KDE), H3 hexagonal aggregation, Moran's I, Local Moran's I (LISA), Getis-Ord Gi*, Average Nearest Neighbor, Gini, Shannon entropy, OD matrix |
| **Cartography & Compare** | `method="auto"` thematic preset inference (`gnbu` / `bluered` / `set2`), categorized & graduated styling, swipe & side-by-side layer comparison, map & image export |
| **SQL & Workbench** | Interactive DuckDB Spatial SQL Console, live SSE-synced MapLibre GL JS + deck.gl canvas, inline dashboards/HTML panes, `.dmap` / `.dmapkg` project persistence |
| **Trust & Control** | Per-session Undo / Redo (`Cmd/Ctrl+Z`), dual-tab History / Diagnostics drawer, copyable structured factual citations, and strict per-session workspace isolation |

## Supported Formats

- **Tabular & Vector**: CSV / TSV, Excel (`.xlsx` / `.xls`), GeoJSON / GeoJSONL, GeoParquet, GeoPackage, Shapefile (`.shp` / `.zip`), FlatGeobuf, TopoJSON, GPX, KML / KMZ, Trips JSON
- **Tiles & Services**: Local MBTiles / PMTiles, 3D Tiles, WMS / WMTS / OGC API / ArcGIS services, public S3, read-only PostGIS / DuckDB
- **Project Formats**: `.dmap`, `.dmapkg` (read-only `.rgispkg`)

## Supported Clients

| Client | Integration |
| :--- | :--- |
| **Claude Code** | `claude mcp add -s user duckmap -- npx -y duckmap-mcp` |
| **OpenAI Codex CLI** | `codex mcp add duckmap -- npx -y duckmap-mcp` |
| **Claude Desktop / Cursor / Windsurf / Antigravity** | Standard `mcp.json` (`npx -y duckmap-mcp`) |
| **Gemini Desktop (1.159+)** | Local MCP connector — see [MCP Guide](./packages/adapter-mcp/README.md) & [Clients Docs](https://www.duckmap.app/en/docs/mcp/v0.4/clients/) |
| **WorkBuddy** | Pinned session/port `mcp.json` — see [WorkBuddy Setup](./packages/adapter-mcp/README.md#4-workbuddy-workbuddymcpjson) |
| **DeepSeek Harness (DSH 0.3+)** | Standalone plugin packager in [`packages/adapter-dsh`](./packages/adapter-dsh) |

## Monorepo Structure

| Package | Description |
| :--- | :--- |
| [`packages/shared`](./packages/shared) | Zero-Node, zero-DOM shared schemas, presets, citations, history & `.dmap` types |
| [`packages/core`](./packages/core) | Host-agnostic DuckDB Spatial engine, 66 core tools, session history, HTTP/SSE app |
| [`packages/web-ui`](./packages/web-ui) | React + MapLibre GL JS + deck.gl workbench, SQL Studio, Compare view, History drawer |
| [`packages/adapter-mcp`](./packages/adapter-mcp) | Official `duckmap-mcp` STDIO server, shared local daemon, `duckmap` CLI |
| [`packages/adapter-dsh`](./packages/adapter-dsh) | DeepSeek Harness (0.3+) Cordis plugin adapter & packager (`0.4.1`) |
| [`packages/skills`](./packages/skills) | Cross-platform spatial workflow skills for Claude Code / Codex / DSH |

## Build from Source

```bash
git clone https://github.com/duckmap-ai/duckmap.git
cd duckmap
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
pnpm run check:purity
```

### Run Standalone Browser Workbench

```bash
# English / OpenFreeMap Liberty (WGS-84, zero API key)
pnpm start -- --lang en --demo

# Chinese / Amap
pnpm start -- --demo
```

### Install Claude Code / Codex Skills

```bash
pnpm --filter @duckmap/skills run install:all
```

## Privacy & Security

- **Local-only compute**: files, DuckDB queries, and `.dmap` projects remain on your machine.
- **Loopback isolation**: the local workbench and daemon bind exclusively to `127.0.0.1` with Bearer token auth on daemon control routes and no CORS wildcard headers.
- **Workspace guardrails**: sessions never write into `/`, `~`, or OS temp roots; unbound sessions ask before binding `<candidateDir>/maps/`.
- **Telemetry**: optional minimal anonymous telemetry is opt-out in v0.4 and can be disabled in the workbench settings drawer or via `DO_NOT_TRACK=1` / `DUCKMAP_TELEMETRY_DISABLED=1`. Details: [Privacy & telemetry](https://www.duckmap.app/en/docs/core/privacy-telemetry/).

## FAQ

<details>
<summary><strong>Does DuckMap upload my local spatial data?</strong></summary>
<p>No. Data loading, DuckDB SQL, geoprocessing, and <code>.dmap</code> project saves run locally. Only tool outputs returned to your MCP client enter the model context of the provider you chose.</p>
</details>

<details>
<summary><strong>Should I use the default 71 tools or <code>--profile lite</code>?</strong></summary>
<p>Use <code>--profile lite</code> (16 core &amp; orchestration tools) if you want smaller prompt overhead and faster tool selection for everyday mapping, SQL, styling, and export. Keep the default 71 tools for specialized spatial statistics and geometry editing.</p>
</details>

<details>
<summary><strong>How do vision-capable agents inspect rendered maps?</strong></summary>
<p><code>webgis_get_export_image</code> returns a native MCP image content block and also writes a <code>savedPath</code> fallback file to disk so hosts that strip image blocks can still read the image.</p>
</details>

<details>
<summary><strong>Does <code>duckmap-mcp</code> auto-open a browser window?</strong></summary>
<p>No by default. It returns a clickable loopback workbench URL. Pass <code>--open</code> (or set <code>DUCKMAP_AUTO_OPEN=1</code>) to auto-open on the first map action.</p>
</details>

## Documentation & Community

- **Documentation**: [duckmap.app/en/docs](https://www.duckmap.app/en/docs/) · [Quick Start](https://www.duckmap.app/en/docs/mcp/v0.4/quickstart/) · [Tool Catalog](https://www.duckmap.app/en/docs/mcp/v0.4/tools/)
- **MCP Server Reference**: [`packages/adapter-mcp/README.md`](./packages/adapter-mcp/README.md)
- **Open Project Format Spec**: [`docs/README.md`](./docs/README.md)
- **Bug Reports & Feature Requests**: [GitHub Issues](https://github.com/duckmap-ai/duckmap/issues)

## License

Licensed under the [MIT License](./LICENSE).
