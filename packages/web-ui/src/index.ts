/**
 * @duckmap/web-ui 入口（Step B1/B2 完成 ClientHostBridge / 独立双入口 i18n / 主题 / sessionUrl / 可插拔 chunk-loader / 图标）。
 */
export * from '@duckmap/shared'
export * from './bridge/index.js'
export * from './i18n/index.js'
export * from './theme.js'
export * from './sessionUrl.js'
export * from './chunk-loader.js'
export * from './icons/ChevronDownIcon.js'
export * from './workbench/DuckMapWorkbench.js'

export const DUCKMAP_WEB_UI_VERSION = '0.4.0-dev.0' as const
