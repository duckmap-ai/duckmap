---
name: duckmap
description: Use the local `duckmap` CLI to inspect spatial/tabular files, run DuckDB SQL, manage layers, and open or export maps in the DuckMap Workbench.
---

DuckMap is installed on this machine. Its command, `duckmap`, runs local DuckDB spatial analytics and renders interactive maps in the DuckMap window.

- Start with `duckmap --help` for commands and options.
- Inspect local data before mapping or writing SQL: `duckmap inspect ./data.csv` (use `--layers` for multi-layer spatial files).
- Check the active map window and workspace: `duckmap open --state`.
- Load data, list layers, or run read-only SQL: `duckmap load <file>`, `duckmap layers`, `duckmap sql "SELECT ... FROM __layer__" --layer <id>`.
- Call any registered tool directly when needed: `duckmap tools` and `duckmap call <tool> '{"...":...}'`.
- Export open formats: `duckmap export csv|geojson --layer <id>` or `duckmap export dmap|dmapkg|rgis|rgispkg`. (PNG export requires a connected browser workbench.)
- Compute totals in SQL, not from sample rows; check `truncated` and exit status in JSON output.
- Source files are read-only by default; map projects and default layer exports save under `<cwd>/maps/`.
- Use `--format md` for tables shown to the user, and default JSON when parsing output.
- Answer from returned values and state which command or query produced them.
