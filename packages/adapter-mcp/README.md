# `duckmap-mcp` — Local-First AI & DuckDB WebGIS MCP Server

Connect **Claude Code**, **Claude Desktop**, **Codex CLI**, **Cursor**, **Windsurf**, or **Antigravity** to DuckMap's local DuckDB + MapLibre + Deck.gl + SQL Console workbench.

- **71 spatial & DuckDB tools** exposed via standard MCP JSON Schema (`webgis_*`)
- **Live local browser workbench** synced in real time via SSE (auto-opens on first map action)
- **Native MCP image return** (`webgis_get_export_image`) so vision-capable models can inspect exported maps
- **MCP Resources** (`duckmap://state`, `duckmap://workbench/url`) & **MCP Prompts** (`gis-assistant`, `spatial-analyst-guide`)
- **100% Local-First**: spatial compute and data stay on your machine

---

## Quick Setup (Local Monorepo Build)

First build the workspace:

```bash
cd /path/to/duckmap
pnpm run build
```

### 1. Claude Code

```bash
claude mcp add duckmap -- node "$(pwd)/packages/adapter-mcp/dist/cli.js" --workdir .
```

### 2. Claude Desktop / Cursor (`mcp.json` / `claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "duckmap": {
      "command": "node",
      "args": [
        "/path/to/duckmap/packages/adapter-mcp/dist/cli.js",
        "--workdir",
        "/path/to/your/data/folder"
      ]
    }
  }
}
```

### 3. OpenAI Codex CLI

```bash
codex mcp add duckmap -- node "$(pwd)/packages/adapter-mcp/dist/cli.js" --workdir .
```

---

## CLI Options

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--port <num>` | `0` (random) | Preferred local HTTP port for the browser workbench (falls back to random port if busy) |
| `--workdir <dir>` | `cwd` | Workspace directory for local data loading, SQL Console files, and project saving |
| `--dynamic-workdir` | off | Disable the static workdir fallback; bind the workspace from host context injected with tool calls (e.g. DSH workspace bridge) |
| `--session <id>` | `mcp` | Session bucket ID |
| `--lang <zh\|en>` | browser auto | Force workbench UI language |
| `--no-open` | auto-open on first map action | Do not automatically launch the system browser |
| `--verbose` | `false` | Emit diagnostic logs to `stderr` (never touches `stdout`) |

## Optional Extensions

Set `DUCKMAP_EXTENSIONS` to a comma-separated list of external extension module paths or package names (default: empty). Each module must export `createExtension()` or an extension object with string `id` and `version`.
