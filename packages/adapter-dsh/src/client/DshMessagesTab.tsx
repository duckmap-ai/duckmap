/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * DSH `conversation.view` 独立「消息」Tab：
 * - 复用 PR-2 抽离的无外框 `MessagesPanelContent`（零 MapLibre/Deck 依赖）；
 * - 常规对话模式与 GIS 模式下均可查看工具执行状态、空间分析进度与诊断信息。
 */
import type { ReactNode } from 'react'
import type { WebgisT } from '@duckmap/web-ui/i18n/keys'
import { MessagesPanelContent } from '@duckmap/web-ui/messages'

export interface DshMessagesTabProps {
  sessionId?: string
  t: WebgisT
}

export function DshMessagesTab({ sessionId, t }: DshMessagesTabProps): ReactNode {
  return (
    <div
      data-dsh-duckmap-messages-tab=""
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        background: 'var(--dm-panel-bg, transparent)',
        color: 'var(--dm-text, inherit)',
      }}
    >
      <MessagesPanelContent sessionId={sessionId} t={t} active />
    </div>
  )
}
