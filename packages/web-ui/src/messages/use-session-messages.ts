/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 会话消息轮询 Hook：抽屉打开时 1.2s 拉全量；关闭时 4s 拉摘要供地图按钮徽标展示。
 * Polling hook: full view while the drawer is open (1.2s), summary while closed (4s) for the map badge.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  emptyMessageAnalysisCounts,
  emptyMessageCounts,
  type SessionMessageAnalysisCounts,
  type MessageCategory,
  type SessionMessageCounts,
  type SessionMessagesResponse,
  type SessionMessagesSummary,
  type SessionMessagesView,
} from '@duckmap/shared/messages'
import {
  acknowledgeSessionMessages,
  clearSessionMessages,
  fetchSessionMessages,
  fetchSessionMessagesSummary,
} from './messages-api.js'

const FULL_POLL_MS = 1200
const SUMMARY_POLL_MS = 4000

export interface SessionMessagesState {
  view: SessionMessagesResponse | null
  summary: SessionMessagesSummary | null
  counts: SessionMessageCounts
  analysis: SessionMessageAnalysisCounts
  total: number
  cap: number
  dropped: number
  pendingProblems: number
  pendingProblemCategory?: MessageCategory
  persisted: SessionMessagesSummary['persisted']
  loading: boolean
  error: string | null
  refresh: () => void
  clear: () => Promise<boolean>
  acknowledge: (seq: number) => Promise<boolean>
}

function summaryOfView(view: SessionMessagesView): SessionMessagesSummary {
  return {
    rev: view.rev,
    total: view.total,
    cap: view.cap,
    dropped: view.dropped,
    counts: view.counts,
    pendingProblems: view.pendingProblems ?? 0,
    ...(view.pendingProblemCategory ? { pendingProblemCategory: view.pendingProblemCategory } : {}),
    analysis: view.analysis ?? emptyMessageAnalysisCounts(),
    persisted: view.persisted ?? null,
  }
}

export function useSessionMessages(sessionId: string | undefined, open: boolean): SessionMessagesState {
  const [view, setView] = useState<SessionMessagesResponse | null>(null)
  const [summary, setSummary] = useState<SessionMessagesSummary | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const openRef = useRef(open)
  openRef.current = open
  const sidRef = useRef(sessionId)
  sidRef.current = sessionId
  const hasViewRef = useRef(false)
  hasViewRef.current = view !== null

  // 切换会话时清空旧会话数据，避免短暂串会话
  useEffect(() => {
    setView(null)
    setSummary(null)
    setError(null)
    setLoading(false)
  }, [sessionId])

  const refreshNow = useCallback(async (signal?: AbortSignal, showLoading = false): Promise<void> => {
    const sid = sessionId
    if (showLoading && !hasViewRef.current) setLoading(true)
    if (openRef.current) {
      const next = await fetchSessionMessages(sid, signal)
      if (signal?.aborted || sidRef.current !== sid) return
      if (next) {
        setView(next)
        setSummary(summaryOfView(next))
        setError(null)
      } else if (sidRef.current === sid) {
        setError('fetch_failed')
      }
    } else {
      const next = await fetchSessionMessagesSummary(sid, signal)
      if (signal?.aborted || sidRef.current !== sid) return
      if (next) {
        setSummary(next)
        setError(null)
      } else if (sidRef.current === sid) {
        setError('fetch_failed')
      }
    }
    if (sidRef.current === sid) setLoading(false)
  }, [sessionId])

  // 打开/关闭与切换会话时立即刷新，并启动对应频率的轮询
  useEffect(() => {
    const controller = new AbortController()
    void refreshNow(controller.signal, open)
    const timer = window.setInterval(() => {
      void refreshNow(controller.signal, false)
    }, open ? FULL_POLL_MS : SUMMARY_POLL_MS)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [sessionId, open, refreshNow])

  const refresh = useCallback((): void => {
    void refreshNow(undefined, false)
  }, [refreshNow])

  const clear = useCallback(async (): Promise<boolean> => {
    const ok = await clearSessionMessages(sessionId)
    if (ok) {
      setView((prev) => (prev ? { ...prev, entries: [], total: 0, counts: emptyMessageCounts(), pendingProblems: 0, pendingProblemCategory: undefined, analysis: emptyMessageAnalysisCounts(), dropped: 0, rev: prev.rev + 1 } : prev))
      setSummary((prev) => (prev ? { ...prev, total: 0, counts: emptyMessageCounts(), pendingProblems: 0, pendingProblemCategory: undefined, analysis: emptyMessageAnalysisCounts(), dropped: 0, rev: prev.rev + 1 } : prev))
      await refreshNow(undefined, false)
    }
    return ok
  }, [sessionId, refreshNow])

  const acknowledge = useCallback(async (seq: number): Promise<boolean> => {
    const next = await acknowledgeSessionMessages(sessionId, [seq])
    if (!next) return false
    setView((prev) => (prev ? { ...prev, ...next, meta: prev.meta } : prev))
    setSummary(summaryOfView(next))
    return true
  }, [sessionId])

  const effectiveSummary = summary ?? (view ? summaryOfView(view) : null)
  const counts = view?.counts ?? effectiveSummary?.counts ?? emptyMessageCounts()
  const analysis = view?.analysis ?? effectiveSummary?.analysis ?? emptyMessageAnalysisCounts()
  const total = view?.total ?? effectiveSummary?.total ?? 0
  const cap = view?.cap ?? effectiveSummary?.cap ?? 0
  const dropped = view?.dropped ?? effectiveSummary?.dropped ?? 0
  const pendingProblems = view?.pendingProblems ?? effectiveSummary?.pendingProblems ?? 0
  const pendingProblemCategory = view?.pendingProblemCategory ?? effectiveSummary?.pendingProblemCategory
  const persisted = view?.persisted ?? effectiveSummary?.persisted ?? null

  return {
    view,
    summary: effectiveSummary,
    counts,
    analysis,
    total,
    cap,
    dropped,
    pendingProblems,
    ...(pendingProblemCategory ? { pendingProblemCategory } : {}),
    persisted,
    loading,
    error,
    refresh,
    clear,
    acknowledge,
  }
}
