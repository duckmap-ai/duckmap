/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 独立 Vite SPA 入口（供 MCP Local Workbench / Electron Studio / 独立预览直接挂载）。
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import 'maplibre-gl/dist/maplibre-gl.css'
import { DuckMapWorkbench } from '../workbench/DuckMapWorkbench.js'

const params = new URLSearchParams(window.location.search)
const apiBaseUrl = params.get('api') ?? ''
const rawSession = params.get('session')?.trim()
const sessionId = rawSession ? rawSession : undefined
const rawLang = params.get('lang')
const initialLocale = rawLang === 'zh' || rawLang === 'en' ? rawLang : undefined
const rawTheme = params.get('theme')
const initialTheme = rawTheme === 'light' || rawTheme === 'dark' ? rawTheme : undefined
const rawTopbar = params.get('topbar')
const showTopBar = rawTopbar === '0' || rawTopbar === 'false' ? false : true
const sessionCwd = params.get('cwd')?.trim() || undefined

const rootEl = document.getElementById('root')
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <DuckMapWorkbench
        apiBaseUrl={apiBaseUrl}
        sessionId={sessionId}
        sessionCwd={sessionCwd}
        initialLocale={initialLocale}
        initialTheme={initialTheme}
        showTopBar={showTopBar}
      />
    </StrictMode>,
  )
}
