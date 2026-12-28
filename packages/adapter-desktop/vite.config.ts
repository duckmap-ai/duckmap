/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Desktop 渲染端独立 Vite 构建配置（产物输出至 `dist-renderer/`）：
 * - 与 `packages/web-ui/vite.config.ts` 保持相同分包策略，确保静态资源可被本机 daemon 托管；
 * - `@duckmap/web-ui` 的 tsc 产物不拷贝 `.module.css`，缺失样式回退解析到 `packages/web-ui/src/`。
 */
import { existsSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

function webUiCssSourceFallback(): Plugin {
  const webUiRoot = resolve(__dirname, '../web-ui')
  const webUiDist = resolve(webUiRoot, 'dist')
  return {
    name: 'duckmap-desktop-web-ui-css-fallback',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !source.endsWith('.css')) return null
      const emitted = resolve(dirname(importer), source)
      if (existsSync(emitted)) return null
      if (!emitted.startsWith(webUiDist + sep)) return null
      const candidate = resolve(webUiRoot, 'src', emitted.slice(webUiDist.length + 1))
      return existsSync(candidate) ? candidate : null
    },
  }
}

export default defineConfig({
  root: resolve(__dirname, 'src/client'),
  plugins: [react(), webUiCssSourceFallback()],
  build: {
    outDir: resolve(__dirname, 'dist-renderer'),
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
