/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 浏览器端文本文件下载（Blob + <a download>），不触碰服务端文件系统。
 * Browser-side text download (Blob + <a download>); never writes to the server filesystem.
 */
export function triggerDownload(filename: string, text: string, mime: string): boolean {
  try {
    const blob = new Blob([text], { type: mime })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url)
      } catch {
        /* ignore */
      }
    }, 2000)
    return true
  } catch {
    // 无 DOM 或被阻止：静默忽略
    return false
  }
}
