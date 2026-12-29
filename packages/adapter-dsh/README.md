# DuckMap for DeepSeek Harness (`dsh-duckmap`)

**English** | [简体中文](./README.zh-CN.md)

**Multi-Agent + DuckMap is the intended workflow — the Agent is essential.** `dsh-duckmap` is the open-source (MIT) native DeepSeek Harness (DSH 0.3+) Cordis plugin for DuckMap, embedding a local-first DuckDB spatial engine and interactive MapLibre GL v5 + deck.gl WebGIS workbench directly inside your multi-agent conversation.

## Core Positioning & Value

- **Multi-Agent Spatial Orchestration** — Agents read your conversation context, inspect workspace spreadsheets and geospatial files, orchestrate 60+ `webgis_*` spatial tools, verify rendered maps via vision delegation, and turn every tool output into a live interactive map layer.
- **Local-First DuckDB & MapLibre v5 Engine** — Powered by `@duckdb/node-api`, GeoArrow, MapLibre GL v5 (self-hosted CSP worker), and deck.gl to handle 100k+ feature layers locally with zero DuckMap cloud dependency.
- **8-Chunk Lazy-Loaded DSH 0.3 Client** — A lightweight `lib/client.js` shell keeps standard chat sessions fast; heavy modules (`gis`, `deck`, `tile3d`, `draw`, `export`, `sqlstudio`, `dash`) load on demand only when Web Map mode or a specific workbench tool is used.
- **Desktop-Grade Cartography & Multi-View Comparison** — Single-symbol presets, graduated choropleth ramps (including semantic `method: "auto"` classification with `gnbu`/`bluered`/`set2` palettes), HiDPI pie/bar charts, 3D Tiles (self-hosted Draco WASM), animated trajectories, multi-layer side-by-side / swipe compare with synchronized dual maps & dual-legend PNG export, and multi-layout publication PNG export.
- **SQL Console, Notebooks & Dashboards** — Edit `.sql`, `.nb`, and `.dash` documents in-map, mount workspace files, local DuckDB/SQLite databases, or remote read-only HTTPS `.duckdb` databases as tables, and send SQL results directly onto the map.
- **Verifiable AI Loop & Session History** — Structured factual citations with one-click Markdown copy, session Undo/Redo timeline with a dual-tab Messages drawer (`Operation History | Diagnostics / Logs`), and bounded DuckDB memory & orphan-table governance.

## Quick Install (DSH 0.3+)

### Option 1: Install from npm

```bash
npm install dsh-duckmap@latest
# or explicitly pin the hotfix release:
npm install dsh-duckmap@0.4.1-patch.1
```

### Option 2: Install from a Local Release Tarball (`.tgz`)

When testing a release candidate or offline bundle built via `pnpm run pack:dsh`:

```bash
npm install ./dist-release/dsh-duckmap-0.4.1-patch.1.tgz
```

Or unpack `dsh-duckmap-0.4.1-patch.1.tgz`, run `npm install --omit=dev` inside the unpacked directory, and register it in DeepSeek Harness via **Plugins → Add plugin**, then restart DSH or start a new session.

### Option 3: Build from the DuckMap Monorepo

```bash
git clone https://github.com/duckmap-ai/duckmap.git
cd duckmap
pnpm install
pnpm run build
pnpm run pack:dsh
```

> **Profile Isolation Notice**: `dsh-duckmap` (native Cordis plugin) and `duckmap-mcp` (MCP connection bundle) are strictly isolated. Do not enable both in the same DSH profile simultaneously.

## Quick Start

1. Open DeepSeek Harness, start a new conversation, and switch to **Web Map mode** from the session header mode toggle (or drag a spatial/tabular file onto the left wake zone while in Standard mode).
2. Drop files onto the map — `.geojson`, `.shp`/`.zip`, `.csv`, `.xlsx`/`.xls`, `.gpkg`, `.fgb`, `.parquet`, `.mbtiles`/`.pmtiles`, `.dmap`/`.dmapkg`/`.rgispkg`, read-only `.rgis`/`.rgisx`, `.html`/images/MP4, or `tileset.json` — or drag directly from the DSH workspace file tree.
3. Let your Agent drive the analysis in chat (or invoke `/GIS小助手` / `/gis-assistant`):
   - *"Inspect `sales.xlsx`, geocode store addresses onto the map, and classify revenue by Jenks breaks."*
   - *"Generate a hex heatmap for these points and run Global Moran's I and Getis-Ord Gi*."*
   - *"Compare Layer A and Layer B side by side, then export a publication PNG map."*
4. Refine symbology, definition queries, and layout in the **Layer Panel**, then save as `.dmap` / `.dmapkg` (or export `.rgispkg`).

## Key Capabilities

| Area | Capabilities |
| --- | --- |
| **Native DSH 0.3 / 0.4 Integration** | Dual-baseline verified on DSH `0.3.0-rc.5` & `0.4.0-rc.1`: 4 UI slots (`settings.section`, `shell.overlay`, `conversation.session.header.actions`, `conversation.view`), theme sync (light/dark/system), bilingual `zh`/`en` locale registration, 8-level workspace resolution, workspace tree drag & context-menu entry, encrypted DSH credential store |
| **Mapping & Symbology** | MapLibre GL v5, single-symbol presets, graduated colors (`auto` semantic inference / Jenks / Quantile / Equal Interval, continuous & diverging/qualitative ramps including `gnbu`/`bluered`/`set2`, per-class overrides), pie/bar chart overlays, labels, coincident-point clustering, `TripsLayer` trajectory playback, OGC 3D Tiles with self-hosted Draco WASM |
| **Data Sources & Formats** | CSV/TSV, Excel (`.xlsx`/`.xls`), GeoJSON/GeoJSONL, Shapefile (`.shp`/`.zip`), FlatGeobuf, GeoPackage (`.gpkg`), GPX, KML/KMZ, TopoJSON, GeoParquet, Trips JSON, local MBTiles/PMTiles, online WMS/WMTS/OGC/ArcGIS services, read-only PostGIS, local DuckDB/SQLite, and remote read-only HTTPS `.duckdb` databases |
| **Project Interoperability** | Open `.dmap` & portable `.dmapkg` save/load, `.rgispkg` exchange, and non-destructive read-only import of legacy `.rgis` / `.rgisx` projects |
| **Agent Spatial Analysis** | Geometry construction (buffer, centroid, convex hull, dissolve, simplify, Voronoi, OD matrix), overlay (clip, intersect, difference, union), query (attribute filter, spatial join, select by location, basemap feature extraction), reprojection & GCJ-02 alignment, spatial statistics (KDE, ANN, Global Moran's I, LISA, Gini, Shannon, Gi*), plus structured factual citations and session Undo/Redo timeline |
| **Compare & Export** | Multi-layer side-by-side / swipe compare with synchronized dual maps, dual-side feature picking, and optional dual-legend overlay & PNG export; multi-layout HiDPI PNG export with title, legend, north arrow, and scale bar |
| **SQL Console & Dashboards** | `.sql` query editor, `.nb` notebooks (SQL + Markdown + charts), `.dash` dashboards, read-only workspace table mounting, local DuckDB/SQLite & remote HTTPS `.duckdb` attachment, one-click SQL result to map layer |

## Configuration

Configure DuckMap in **Settings → Plugins → DuckMap** (sensitive keys are stored encrypted in DSH's credential store and masked in the UI), or set fallback values under `dsh-duckmap` in `cordis.patch.yml`:

| Key | Purpose |
| --- | --- |
| `baseTileUrl` | Default raster basemap URL template (defaults to AMap vector tiles with automatic GCJ-02 ↔ WGS-84 alignment) |
| `amapKey` | AMap Open Platform Web Service key (`lbs.amap.com`) when using street/POI geocoding and administrative polygons |
| `tiandituKey` | Tianditu browser key (`console.tianditu.gov.cn`) when using Tianditu vector and imagery basemaps |
| `cesiumIonToken` / `googleMapsApiKey` | 3D Tiles credentials managed in the plugin settings center when loading Cesium Ion or Google Photorealistic 3D Tiles |
| `referenceOnImport` | Prefill a cross-session reference prompt when importing a project from another session (default `true`) |
| `vision.provider` / `vision.model` | Vision model route used to inspect map screenshots when the primary chat model is text-only |
| `defaultDataset` | Dataset path or URL to load automatically on startup |
| `postgis.*` / `datasources` | Read-only PostgreSQL/PostGIS and DuckDB data source profiles |
| `duckdb.*` | DuckDB memory limit and sampling thresholds |
| `telemetry.disabled` | Anonymous telemetry is **off by default (strictly opt-in)**; can be toggled in Settings or hard-disabled here |

## Compatibility

| Item | Requirement |
| --- | --- |
| Plugin version | `0.4.1-patch.1` |
| DeepSeek Harness (DSH) | `0.3.0-rc.5`+ & `0.4.0-rc.1` (Web / Desktop profiles with `webServer` service) |
| Node.js | `^24.15.0 \|\| >=26.13.1` |
| DuckDB runtime | `@duckdb/node-api` prebuilt binaries (no local C++ compilation) |

## FAQ

### Why is an Agent essential when using DuckMap?
DuckMap is engineered as a multi-agent spatial workbench: Agents inspect local schemas before querying, chain 60+ DuckDB and spatial tools safely, apply cartographic styling, inspect rendered map screenshots, and summarize verifiable insights directly alongside your interactive map canvas.

### Does DuckMap upload my local geospatial data to any cloud?
No. Local files and databases are read directly on the DSH host by the local DuckDB engine. DuckMap has no cloud backend. Outbound requests occur only for map services you explicitly load (basemap tiles, online GIS services, geocoding, 3D Tiles) or if you explicitly opt in to anonymous telemetry.

### Is anonymous telemetry enabled by default?
No. Since `0.4.1`, anonymous telemetry is **strictly opt-in (off by default)**. Zero telemetry events are recorded or sent unless you explicitly enable it in **Settings → Plugins → DuckMap**, where you can also turn it off immediately or delete local identity records at any time.

### Can I open legacy `.rgis` / `.rgisx` projects?
Yes. DuckMap natively saves and opens `.dmap`, `.dmapkg`, and `.rgispkg` projects, and provides non-destructive read-only import for legacy `.rgis` and `.rgisx` files without modifying the source file.

### Can I enable both `dsh-duckmap` and `duckmap-mcp` in the same DSH profile?
No. Use `dsh-duckmap` for the native embedded DSH workbench, or `duckmap-mcp` when connecting external MCP clients. Running both in the same DSH profile is unsupported.

## Changelog

### 0.4.1-patch.1

- **Cordis 4.2.1 / 4.3.0 config schema fix** — Implemented the Standard Schema v1 (`~standard.validate`) contract on exported `Config`, fixing plugin load failures on DSH `0.3.0-rc.5` (Cordis 4.2.x) and `0.4.0-rc.1` (Cordis 4.3.x) while keeping `toJSON` absent so DuckMap's native settings card renders cleanly.
- **Native `dsh-tools` JSON Schema compilation** — Compiled tool `parameters` and `output.schema` to raw JSON Schema accepted by `dsh-tools` (`assertSupportedJsonSchema` / `assertObjectJsonSchema` / `projectToolSchema`), ensuring full compatibility across all 68 `webgis_*` tools.
- **Install / upgrade command** — Install or upgrade via `npm install dsh-duckmap@0.4.1-patch.1` or `npm install dsh-duckmap@latest`.

### 0.4.1

- **Dual-baseline DSH `0.3.0-rc.5` & `0.4.0-rc.1` compatibility** — Verified across Cordis 4.2.1/4.3.0, host services, client platform modules (React 19), 4 UI slots, workspace file tree drag (`data-files-entry="directory"`), and bundle manifest gating with a single standalone `dsh-duckmap` package.
- **MapLibre GL v5 & 8-chunk single-file bundle** — Upgraded client mapping assets to MapLibre GL v5 with self-hosted CSP worker and strict 8-chunk closure-factory build (zero hashed `.cjs` sub-chunks, zero `[EVAL]` warnings).
- **AI trustworthy loop (Citations, Thematic Auto & Session Undo/Redo)** — Added structured factual citation metadata with one-click Markdown copy, `method: "auto"` semantic thematic classification (`gnbu`/`bluered`/`set2` palettes & applied echo), and per-session Undo/Redo timeline inside the dual-tab in-map Messages drawer (`Operation History | Diagnostics / Logs`).
- **Remote read-only HTTPS `.duckdb` databases** — SQL Console now attaches remote read-only HTTPS `.duckdb` files alongside local DuckDB/SQLite databases with read-only SQL enforcement.
- **Compare dual-legend export & unified topbar icons** — Side-by-side / swipe compare supports synchronized dual-legend overlays and PNG export; topbar updated with a unified linear icon set, plus `.dmap` / `.dmapkg` / `.rgispkg` save & load and read-only `.rgis` / `.rgisx` migration import.
- **Runtime memory & lifecycle hardening** — Deferred DuckDB table creation, orphan table reclamation, high-watermark LRU eviction, plugin hot-upgrade locking, safe DSH degraded notice for dynamic `.tgz` UI extensions, and strict opt-in telemetry (off by default with zero passive host probing).

### 0.3.3

- **SQL Console database connections** — Attach local DuckDB/SQLite databases and save query results as database files with read-only SQL guards.
- **Basemaps & UI refinements** — Added Esri/CartoDB vector basemaps and unified attribute-table / SQL Console styling.
- **Single-file lazy chunks** — Eliminated hashed `.cjs` sub-chunks in `assets/deck.js` and `assets/tile3d.js`.

### 0.3.2

- **SQL Console, notebooks & dashboards** — Added `.sql`, `.nb`, and `.dash` documents, read-only workspace table mounting, online service probing, and one-click SQL-to-layer loading.
- **Workspace file drag & expanded formats** — Added DSH workspace tree drag-to-map, FlatGeobuf, GeoPackage, GPX, KML/KMZ, TopoJSON, GeoParquet, and local MBTiles/PMTiles support.

### 0.3.0

- **DSH 0.3 compatibility** — Migrated settings UI to `settings.section` and aligned client externals with DSH 0.3 dynamic platform modules.

## Feedback & License

- **Issues & feedback**: [GitHub Issues](https://github.com/duckmap-ai/duckmap/issues)
- **Source repository**: [github.com/duckmap-ai/duckmap](https://github.com/duckmap-ai/duckmap)
- **License**: [MIT](./LICENSE) (retains MIT license and upstream `dsh-webgis` heritage)
