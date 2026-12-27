/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Shared contracts for per-session reversible history (Undo / Redo timeline).
 * Zero Node / zero DOM / zero React dependencies.
 */
import type { ResultCitation } from './citation.js'

export type HistorySource = 'ai' | 'user'

export interface HistoryEntryView {
  id: string
  source: HistorySource
  label: string
  toolNames?: string[]
  timestamp: number
  undoable: boolean
  /** True when the cursor has moved before this entry (can be Redone). */
  undone?: boolean
  /** Weak link to the corresponding entry seq in SessionMessageStore. */
  messageSeq?: number
  /** Weak link to AnalysisActionRecorder.actionId when available. */
  actionId?: string
  /** Optional structured factual citation (available even for silent-success style tools). */
  citation?: ResultCitation
}

export interface SessionHistoryView {
  rev: number
  canUndo: boolean
  canRedo: boolean
  undoLabel?: string
  redoLabel?: string
  /** Current position inside undoable entries (-1 = before first undoable step). */
  cursor: number
  maxSteps: number
  tombstoneCount: number
  entries: HistoryEntryView[]
}

export interface SessionHistoryActionResponse extends SessionHistoryView {
  ok: boolean
  restoredLabel?: string
  warning?: string
  code?: string
  message?: string
}
