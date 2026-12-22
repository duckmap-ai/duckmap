/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * 独立 SPA 构建配置（供 MCP Local Workbench 与 Electron DuckMap Studio 直接托管）。
 * 零 DSH 宿主依赖，完整验证 MapLibre + Deck.gl + SQL Console + Dash 可独立编译为纯浏览器 ESM 分包。
 */
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist-spa',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/maplibre-gl')) return 'vendor-maplibre'
          if (id.includes('node_modules/@deck.gl') || id.includes('node_modules/@geoarrow') || id.includes('node_modules/@loaders.gl')) {
            return 'vendor-deck'
          }
          if (id.includes('node_modules/@codemirror') || id.includes('node_modules/@lezer')) {
            return 'vendor-codemirror'
          }
          if (id.includes('node_modules/apache-arrow')) return 'vendor-arrow'
          return undefined
        },
      },
    },
  },
})
