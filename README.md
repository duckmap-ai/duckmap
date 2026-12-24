# DuckMap (v0.4 Monorepo)

**Local-First AI & DuckDB WebGIS Workbench (MIT)** — host-agnostic geospatial core, React + MapLibre + Deck.gl workbench UI, standalone local browser, official MCP Server (`duckmap-mcp`), and cross-platform Claude/Codex Skills.

## Workspace Architecture (MIT)

| Package | License | Role |
| :--- | :---: | :--- |
| `packages/shared` (`@duckmap/shared`) | MIT | Zero-Node / zero-DOM shared models, locale-aware basemaps (OpenFreeMap / Amap / Tianditu / Esri), CRS (WGS-84 ↔ GCJ-02), `.dmap` / `.dmapkg` protocol, style presets, SQL Console doc schemas |
| `packages/core` (`@duckmap/core`) | MIT | Host-agnostic spatial engine (`HostRuntime`, `DuckMapExtension`, DuckDB engine with `spatial`/`h3`/`httpfs`, 66 cross-host tools, 60+ HTTP routes, Nominatim + Amap geocoding, standalone server) |
| `packages/web-ui` (`@duckmap/web-ui`) | MIT | Standalone React + MapLibre GL + Deck.gl (`GeoArrow`) + SQL Console + neutral UI extension slots (`ClientUiExtension`) + bilingual `zh`/`en` UI |
| `packages/adapter-mcp` (`duckmap-mcp`) | MIT | Official STDIO MCP Server for Claude Code, Claude Desktop, OpenAI Codex CLI, Cursor, Windsurf, Antigravity, and WorkBuddy (71 spatial tools) |
| `packages/adapter-dsh` (`@duckmap/adapter-dsh`) | MIT | Thin bridge mounting `@duckmap/core` + `@duckmap/web-ui` inside DeepSeek Harness (DSH) |
| `packages/skills` (`@duckmap/skills`) | MIT | Cross-platform Spatial Analyst Skills for Claude Code, Codex CLI, and DSH with one-command installer |

## Quick Start

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm run check:purity
```

### Run Standalone Browser Workbench

```bash
# Default (Chinese / Amap)
pnpm start -- --demo

# Overseas / English (OpenFreeMap Liberty WGS-84, zero API key)
pnpm start -- --lang en --demo
```

### Install Claude Code / Codex Skills

```bash
pnpm --filter @duckmap/skills run install:all
```

### Connect Claude Code via MCP

```bash
claude mcp add -s user duckmap -- node "$(pwd)/packages/adapter-mcp/dist/cli.js"
```

Other MCP clients use the same stdio entry. For WorkBuddy, pin `--session`, `--resume`, and `--port` and use an absolute Node 24 path; after editing `mcp.json`, click **Trust** on `duckmap` in WorkBuddy's MCP/connectors list. See the WorkBuddy setup and FAQ in [`packages/adapter-mcp/README.md`](./packages/adapter-mcp/README.md#4-workbuddy-workbuddymcpjson).

## Documentation

See [docs/README.md](./docs/README.md) for the open `.dmap` / `.dmapkg` format specification.
