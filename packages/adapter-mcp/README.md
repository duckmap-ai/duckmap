# `duckmap-mcp` — Local-First AI & DuckDB WebGIS MCP Server

Connect **Claude Code**, **Claude Desktop**, **Codex CLI**, **Cursor**, **Windsurf**, **Antigravity**, or **WorkBuddy** to DuckMap's local DuckDB + MapLibre + Deck.gl + SQL Console workbench.

- **72 spatial & DuckDB tools** exposed via standard MCP JSON Schema (`webgis_*`)
- **Live local browser workbench** synced in real time via SSE (returns a clickable workbench URL; the system browser is never launched by default)
- **Native MCP image return** (`webgis_get_export_image`) so vision-capable models can inspect exported maps
- **MCP Resources** (`duckmap://state`, `duckmap://workbench/url`) & **MCP Prompts** (`gis-assistant`, `spatial-analyst-guide`)
- **100% Local-First**: spatial compute and data stay on your machine

---

## Quick Setup

Requires Node.js `^24.15.0 || >=26.13.1`.

### Install from npm (Recommended)

```bash
# Run directly with npx
npx -y duckmap-mcp

# Or install globally (provides both `duckmap-mcp` and `duckmap` CLI)
npm install -g duckmap-mcp
```

Use `npx -y duckmap-mcp` as the MCP stdio command (`--profile lite` exposes 16 high-frequency tools instead of all 72).

### Recommended Multi-Agent Setup (One Global CLI, Shared Local Daemon)

When using multiple MCP hosts on the same machine (Claude Code, Cursor, Codex CLI, Antigravity, DSH, etc.), install **one global `duckmap-mcp` CLI** and point every host's MCP config at it:

1. Check whether `duckmap-mcp` is already installed locally (`which duckmap-mcp`).
2. If present and up to date, register that local CLI directly in the new host — do **not** install duplicate copies into project directories.
3. To upgrade across all hosts at once, upgrade the single global installation.
4. All same-version stdio bridges share one local daemon (`127.0.0.1:18920`, discovery file `~/.duckmap/daemon.json`) with per-session isolation. If a newer client starts while an idle older daemon is running, it gracefully takes over; if an older client encounters a newer daemon, it falls back to `--no-daemon` without overwriting `daemon.json`.

### Local Monorepo Build

```bash
cd /path/to/duckmap
pnpm run build
```

### 1. Claude Code

```bash
claude mcp add duckmap -- node "$(pwd)/packages/adapter-mcp/dist/cli.js"
```

Claude Code supports MCP Roots, so `--workdir` is optional; bind a directory per session with `webgis_session(action="set_workdir")` when needed.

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
codex mcp add duckmap -- node "$(pwd)/packages/adapter-mcp/dist/cli.js"
```

### 4. WorkBuddy (`~/.workbuddy/mcp.json`)

Pin the session and port so every restart keeps the same workbench URL and rehydrates the saved session. Point `command` at the absolute path of a supported Node.js (for example Node 24), because desktop hosts may not inherit your shell `PATH` and may bundle an older Node runtime.

```json
{
  "mcpServers": {
    "duckmap": {
      "command": "/absolute/path/to/node-v24/bin/node",
      "args": [
        "/absolute/path/to/duckmap/packages/adapter-mcp/dist/cli.js",
        "--workdir", "/absolute/path/to/your/data",
        "--session", "workbuddy-main",
        "--resume", "workbuddy-main",
        "--port", "18939"
      ]
    }
  }
}
```

Save the file. WorkBuddy treats any change to `command`, `args`, `env`, or `cwd` as a new configuration and requires trust approval before starting the server: open WorkBuddy's MCP/connectors list, find `duckmap`, and click **Trust** (in Chinese: **信任**; toggling the switch off and on also works). After approval WorkBuddy spawns the pinned server; the workbench URL stays at `http://127.0.0.1:18939/?session=workbuddy-main`, and startup restores `~/.duckmap/sessions/workbuddy-main.dmap` when it exists.

### Workspace Resolution

DuckMap resolves each session's workspace independently, in this order:

1. **`webgis_session(action="set_workdir", workdir="/abs/path")`** — explicit per-session binding (highest priority; persisted across restarts in `~/.duckmap/sessions/<id>.meta.json`).
2. **Host context** injected with tool calls (e.g. DSH workspace bridge; also isolates per-conversation canvases when `host` + `sessionId` are provided, and persists across restarts).
3. **MCP `roots/list`** — automatic for Roots-capable clients (Claude Code, Cursor, Windsurf, etc.); refreshed on `notifications/roots/list_changed`.
4. **`--workdir <dir>`** — optional static fallback. Required only for hosts that do not expose MCP Roots or a project directory (for example Claude Desktop).
5. **Validated client hint (`x-webgis-cwd` / `?cwd=`)** — lowest-priority fallback for workbench HTTP requests when no server-side binding exists (must be an existing, safe local directory; never overrides server bindings or gets persisted).

Maps are saved under `<workdir>/maps/`. When no workspace is bound, DuckMap stays unbound and never writes into `/`, `~`, `~/.duckmap`, or host-internal directories:

- **Unbound state guidance (`workspaceHint`)**: `webgis_get_state` returns a `workspaceHint` prompting the agent to bind a known project directory with `webgis_session(action="set_workdir", workdir="/abs/path")` (only when certain of the active project directory; never guessing), or to open an isolated canvas with `webgis_session(action="create", activate=true, workdir="/abs/path")` when the current canvas already has layers.
- **Candidate inference (Option A)**: When an unbound session inspects or loads a local data file, DuckMap surfaces `candidateDir` and `workspaceHint` so the agent can ask you to confirm `<candidateDir>/maps/` before calling `set_workdir`.
- **Shared-connection session isolation (`sessionHint`)**: In persistent hosts without per-project `cwd` or MCP Roots, `webgis_get_state` returns a conditional `sessionHint` when a session is explicitly bound or has layers on a default directory, reminding the agent to isolate a new project or conversation with `webgis_session(action="create", activate=true, workdir="/abs/path")`.
- **Cross-workspace rebind warning**: Rebinding a non-empty session to a different directory via `set_workdir` or `resume(workdir=...)` succeeds without blocking, and includes `warningCode: "WORKDIR_REBOUND_DIRTY_CANVAS"`, `previousWorkdir`, `existingLayerCount`, and `warning` advising the agent to create an isolated canvas when switching projects.

---

## CLI Options

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--port <num\|0>` | `DUCKMAP_PORT` > pool `18920..18939` > random; `--port 0` forces random | Preferred local HTTP port for the browser workbench (falls back to random if busy) |
| `--workdir <dir>` | safe startup `cwd`, otherwise unbound | Optional static fallback workspace directory for local data loading, SQL Console files, and project saving; omit when using `set_workdir` or MCP Roots |
| `--dynamic-workdir` | off | Disable the static workdir fallback; bind the workspace from host context injected with tool calls (e.g. DSH workspace bridge) |
| `--session <id>` | `DUCKMAP_SESSION_ID` > random `mcp-<12hex>` | Session bucket ID; pin it to keep a stable workbench URL |
| `--resume <id>` | — | Restore a session from `~/.duckmap/sessions/<id>.dmap` on startup |
| `--data-dir <dir>` | `~/.duckmap` | Local data directory for session snapshots, cache, and config |
| `--memory-limit <size>` | `DUCKMAP_MEMORY_LIMIT` env | DuckDB memory limit, e.g. `2GB` |
| `--max-sessions <n>` | `8` | Maximum isolated map sessions per MCP process |
| `--dehydrate-ms <ms>` | `1800000` (30 min) | Idle session snapshot dehydration threshold (ms) |
| `--idle-timeout-ms <ms>` | `DUCKMAP_IDLE_TIMEOUT_MS` env | Idle watchdog timeout (ms) |
| `--lang <zh\|en>` | browser auto | Force workbench UI language |
| `--no-open` / `--open` | No auto-open by default; `DUCKMAP_AUTO_OPEN` env; CLI flags take precedence | `--open` auto-opens the system browser on the first map action (standalone desktop). `--no-open` hard-disables all system-browser launches, including explicit `openInBrowser:true`. |
| `--verbose` | `false` | Emit diagnostic logs to `stderr` (never touches `stdout`) |
| `-h` / `--help` | — | Show help |

## Browser Behavior & Host Browser Capability

DuckMap's MCP server never launches the system browser by default; it returns clickable workbench URLs instead.

| Situation | Behavior |
| :--- | :--- |
| Default (no flag, `DUCKMAP_AUTO_OPEN` unset) | No auto-open on map actions; `webgis_open_workbench` and `webgis_session` default to `openInBrowser:false`. Explicit `openInBrowser:true` may still launch the system browser when policy allows. |
| `--open` or `DUCKMAP_AUTO_OPEN=1` | Restores auto-open on the first map action (standalone desktop use). |
| `--no-open` or `DUCKMAP_AUTO_OPEN=0` | Hard-disables every system-browser launch, including explicit `openInBrowser:true`; results carry `openInBrowserSuppressed:true` and `browserSuppressedReason:"disabled"`. |
| Host declares a managed browser | MCP never launches the system browser; the host handles links, and `workbenchUrl` follows the host's preferred surface. |

Host capability contract (`__duckmapHostContext.browser`):

```json
{ "managed": true, "preferredSurface": "embedded" }
```

- `managed: true` — the host opens workbench links itself (built-in browser, in-app WebView, or app route); MCP suppresses all system-browser launches.
- `preferredSurface` — `"desktop"` (default) or `"embedded"`. When a tool call omits `mode`, `mode` and `workbenchUrl` use the host's preferred surface; an explicit `mode` is always respected.
- Legacy `host: "dsh"` is treated as `{ "managed": true, "preferredSurface": "desktop" }` for transition compatibility. An explicit `browser` declaration overrides legacy inference.
- Host names and MCP `clientInfo` are never used to infer browser capability. Hosts without a declaration keep the default non-managed behavior.

`webgis_get_state` returns `workbenchUrl` (host preferred), `embeddedWorkbenchUrl`, and `desktopWorkbenchUrl`. Suppressed results include `openInBrowserSuppressed`, `browserSuppressedReason` (`"host-managed"` or `"disabled"`), and `browserHint`. `openedInBrowser` is `true` only when MCP actually launched the system browser.

## WorkBuddy FAQ

**Why pin `--session`, `--resume`, and `--port`?**

Without them, each restart picks a random session ID (`mcp-<12hex>`) and the first free port in `18920..18939`. The previous workbench URL then stops working and the old session cannot be resumed. Pinning all three keeps one stable URL (`http://127.0.0.1:18939/?session=workbuddy-main`) and restores `~/.duckmap/sessions/workbuddy-main.dmap` on startup.

**Can I use environment variables instead of flags?**

For session ID and port, yes: `DUCKMAP_SESSION_ID=workbuddy-main` and `DUCKMAP_PORT=18939`. `--resume` has no environment variable, so keep `--resume workbuddy-main` in `args`.

**Why does `command` need an absolute Node.js path?**

DuckMap requires Node.js `^24.15.0 || >=26.13.1`. Desktop hosts such as WorkBuddy may launch MCP servers with their bundled Node runtime instead of your shell `node`; an absolute path to Node 24 avoids version mismatch.

**The workbench shows 0 layers or "layer not found" after a restart. Where did the map go?**

Check two places:

- Session snapshot: `~/.duckmap/sessions/workbuddy-main.dmap` (written on idle dehydration and graceful exit when the session is non-empty).
- Workspace maps: `<workdir>/maps/<name>.dmap` (auto-saved while you work). An empty canvas, such as right after "New Map", writes no snapshot.

Open a workspace map from the workbench map switcher, or run:

```bash
curl -X POST 'http://127.0.0.1:18939/webgis/workspace-maps?session=workbuddy-main' \
  -H 'content-type: application/json' \
  -d '{"action":"open","path":"/absolute/path/to/<workdir>/maps/<name>.dmap"}'
```

**I edited `mcp.json`, but after restarting WorkBuddy the DuckMap server is not running (port closed, no `webgis_*` tools). Why?**

WorkBuddy records trust approval per configuration fingerprint (derived from `command`, sorted `args`, `env` keys, and `cwd`). Editing any of those fields invalidates the old approval, so WorkBuddy loads the entry but does not spawn it until you approve it again. Open WorkBuddy's MCP/connectors list, find `duckmap`, and click **Trust** (Chinese: **信任**), or toggle its switch off and on. Starting `cli.js` manually from an agent shell is not a substitute: that process runs outside WorkBuddy's MCP manager, so its `webgis_*` tools are not available to the chat.

**An old workbench URL shows connection refused, or the host says the server stopped. What now?**

The MCP process was replaced; the old port and session ID no longer exist. Ask the agent to call `webgis_open_workbench` (or read `duckmap://workbench/url`) for the live URL. If the host reports the connector as ready without spawning a new process, re-approve the DuckMap connector or restart WorkBuddy.

## Optional Extensions

Set `DUCKMAP_EXTENSIONS` to a comma-separated list of external extension module paths or package names (default: empty). Each module must export `createExtension()` or an extension object with string `id` and `version`.
