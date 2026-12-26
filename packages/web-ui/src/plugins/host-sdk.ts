/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 宿主共享前端 SDK（window.__DUCKMAP_HOST_SDK__）：
 * 向同源动态加载的外部插件前端 ESM 暴露宿主唯一的 React / jsx-runtime / Bridge / 懒 chunk 入口，
 * 避免双 React 实例导致的 Invalid hook call 崩溃，同时提供单插件 ErrorBoundary 故障隔离。
 */
import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import { useOptionalHostBridge } from '../bridge/context.js'
import { ensure } from '../chunk-loader.js'
import { showFileEntryToast } from '../file-entry.js'
import { sessionUrl } from '../sessionUrl.js'

export interface DuckMapHostSdkV1 {
  readonly apiVersion: 1
  readonly React: typeof React
  readonly jsxRuntime: typeof ReactJsxRuntime
  readonly sessionUrl: typeof sessionUrl
  readonly showToast: typeof showFileEntryToast
  readonly useOptionalHostBridge: typeof useOptionalHostBridge
  /** 按需获取宿主懒加载分包（如 'deck'），避免插件重复打包重型渲染依赖。 */
  readonly ensureChunk: typeof ensure
}

declare global {
  interface Window {
    __DUCKMAP_HOST_SDK__?: DuckMapHostSdkV1
  }
}

let installed = false

/** 在浏览器 window 上幂等安装宿主共享 SDK（apiVersion: 1）。 */
export function installDuckMapHostSdk(): DuckMapHostSdkV1 | null {
  if (typeof window === 'undefined') return null
  if (installed && window.__DUCKMAP_HOST_SDK__) {
    return window.__DUCKMAP_HOST_SDK__
  }
  const sdk: DuckMapHostSdkV1 = Object.freeze({
    apiVersion: 1,
    React,
    jsxRuntime: ReactJsxRuntime,
    sessionUrl,
    showToast: showFileEntryToast,
    useOptionalHostBridge,
    ensureChunk: ensure,
  })
  window.__DUCKMAP_HOST_SDK__ = sdk
  installed = true
  return sdk
}

interface PluginErrorBoundaryProps {
  pluginId: string
  fallbackText: (reason: string) => string
  children: React.ReactNode
}

interface PluginErrorBoundaryState {
  error: Error | null
}

/** 隔离单个外部插件 UI 渲染异常，确保插件崩溃绝不拖垮主地图。 */
export class PluginErrorBoundary extends React.Component<PluginErrorBoundaryProps, PluginErrorBoundaryState> {
  override state: PluginErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): PluginErrorBoundaryState {
    return { error }
  }

  override componentDidUpdate(prevProps: PluginErrorBoundaryProps): void {
    if (prevProps.pluginId !== this.props.pluginId && this.state.error) {
      this.setState({ error: null })
    }
  }

  override render(): React.ReactNode {
    if (this.state.error) {
      return React.createElement(
        'div',
        {
          role: 'alert',
          style: {
            padding: '12px 14px',
            borderRadius: 8,
            border: '1px solid rgba(242, 139, 130, 0.45)',
            background: 'rgba(242, 139, 130, 0.12)',
            color: '#f28b82',
            fontSize: 12.5,
            lineHeight: 1.5,
          },
        },
        this.props.fallbackText(this.state.error.message || 'Unknown error'),
      )
    }
    return this.props.children
  }
}
