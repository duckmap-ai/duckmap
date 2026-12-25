---
name: duckmap-spatial-analyst
description: "DuckMap Spatial Analyst for OpenAI Codex CLI (via duckmap-mcp): local-first DuckDB + WebGIS analysis, zero-key global/China geocoding, large-dataset GeoParquet/CSV/GPKG/Shapefile processing, and live browser map visualization."
---

# DuckMap Spatial Analyst (Codex CLI)

Use the `duckmap` MCP server (`duckmap-mcp`) for all local geospatial loading, DuckDB SQL analysis, spatial overlays, geocoding, and interactive map rendering.

## Mandatory Execution Rules

1. **Read-Only Inspect First**:
   - Check active map state with `webgis_get_state` or `webgis_list_layers`.
   - Before loading unseen files, call `webgis_inspect_file` (or `webgis_list_dataset_layers` for `.gpkg`/`.mbtiles`/`.pmtiles`) to confirm exact schema, sheets, CRS, and row counts.
2. **Never Write Ad-Hoc Python Converters for Supported Formats**:
   - `webgis_load_dataset` natively ingests `.csv`, `.xlsx`, `.geojson`, `.geojsonl`, `.shp`/`.zip`, `.kml`/`.kmz`, `.gpx`, `.topojson`, `.fgb`, `.gpkg`, `.parquet`/`.geoparquet`, `.mbtiles`, `.pmtiles`.
   - `webgis_import_project` / `webgis_export_project` natively handle `.rgis` / `.rgispkg`.
3. **Explicit Units, Zero-Copy GeoParquet & Million-Row H3**:
   - Always pass explicit `unit` (`"meters"` or `"kilometers"`) to `webgis_buffer`.
   - For large `.parquet` / `.geoparquet` (local or S3/HTTP), use `webgis_parquet_inspect` → `webgis_parquet_attach` (with `bboxFilter` for Row Group pruning) → `webgis_h3_aggregate` for million-row hexagon heatmaps → `webgis_export_geoparquet` for zero-OOM DuckDB `COPY TO` export.
   - For >100k row tables, filter or `GROUP BY` in DuckDB (`webgis_filter_layer`, `webgis_spatial_filter`, `webgis_spatial_aggregate`, `webgis_sql_layer`) before materializing vector outputs.
4. **Dual-Mode Zero-Key Geocoding**:
   - Call `webgis_geocode` with `provider: "auto"` (routes international addresses/regions to zero-key OpenStreetMap Nominatim WGS-84, and China addresses/regions to built-in offline China admin DB or Amap key).
5. **Interactive Workbench & Visual Check**:
   - After producing layers, call `webgis_open_workbench` and return the `workbenchUrl` to the user as a clickable link for the live local MapLibre + Deck.gl + SQL Console workbench (`http://127.0.0.1:<port>`). Do not call it repeatedly just to open a browser.
   - `openInBrowser` defaults to `false`; pass `openInBrowser:true` only when the user explicitly asks to open the system browser. In hosts with a built-in browser, system-browser launch is suppressed — do not retry it; return the link instead.
   - Call `webgis_get_export_image` whenever the user sends an exported map or screenshot for visual review.
6. **Clean User Reporting**:
   - Match the user's language (English or Chinese).
   - Never leak internal handles (`csv_1`, `duckdb_2`, `__rid`) in final summaries; report feature counts, spatial extents, and actionable findings concisely.
