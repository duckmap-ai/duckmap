/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH `settings.section` 插件配置卡薄封装：
 * 直接复用 `@duckmap/web-ui/WebgisConfigCard`（`variant="card"` + 启停开关 + 视觉模型 + 渲染阈值 + 遥测）。
 */
import type { ReactNode } from 'react'
import type { WebgisT } from '@duckmap/web-ui/i18n/keys'
import { WebgisConfigCard } from '@duckmap/web-ui/WebgisConfigCard'

export interface DshConfigCardProps {
  t: WebgisT
}

export function DshConfigCard({ t }: DshConfigCardProps): ReactNode {
  return <WebgisConfigCard t={t} variant="card" showEnableToggle showVisionSection />
}
