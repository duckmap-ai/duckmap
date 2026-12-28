/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */
/**
 * 附加数据库弹窗：支持「工作区本地 DuckDB / SQLite」与「远程只读 HTTPS .duckdb URL」双模式附加。
 * Attach database dialog: supports workspace local DuckDB / SQLite files and remote read-only HTTPS .duckdb URLs.
 */
import type { JSX } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { studioApi, StudioApiError } from './api.js'
import { makeStudioContext } from './context.js'
import type { CatalogAttachedDatabase, FsBrowseEntry, FsListResponse, StudioT } from './types.js'
import { formatBytes } from './sql-utils.js'
import styles from './sql-studio.module.css'

const DB_EXTS = ['.duckdb', '.ddb', '.sqlite', '.sqlite3', '.db']
const isDbFile = (name: string): boolean => DB_EXTS.some((ext) => name.toLowerCase().endsWith(ext))

export interface AttachDatabaseDialogProps {
  sessionId?: string | undefined
  t: StudioT
  onClose: () => void
  onAttached: (db: CatalogAttachedDatabase, warnings?: string[]) => void
}

export function AttachDatabaseDialog({ sessionId, t, onClose, onAttached }: AttachDatabaseDialogProps): JSX.Element {
  const [mode, setMode] = useState<'local' | 'remote'>('local')
  const [path, setPath] = useState('')
  const [url, setUrl] = useState('')
  const [alias, setAlias] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [browseOpen, setBrowseOpen] = useState(false)
  const [dir, setDir] = useState('')
  const [data, setData] = useState<FsListResponse | null>(null)
  const [loading, setLoading] = useState(false)

  const loadDir = useCallback(async (target: string) => {
    setLoading(true)
    setError(null)
    try {
      const res = await studioApi.fsList(sessionId, target)
      setData(res)
      setDir(res.dir ?? target)
    } catch (err) {
      setError(err instanceof StudioApiError ? err.message : err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    if (mode === 'local' && browseOpen) void loadDir(dir)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browseOpen, mode])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const activeValue = mode === 'remote' ? url.trim() : path.trim()

  const submit = async (): Promise<void> => {
    if (!activeValue || busy) return
    setBusy(true)
    setError(null)
    try {
      const trimmedAlias = alias.trim()
      const payload = mode === 'remote'
        ? { url: activeValue, ...(trimmedAlias ? { alias: trimmedAlias } : {}) }
        : { path: activeValue, ...(trimmedAlias ? { alias: trimmedAlias } : {}) }
      const res = await studioApi.databasesAttach(
        sessionId,
        payload,
        makeStudioContext('catalog'),
      )
      if (res.database) onAttached(res.database, res.warnings)
      onClose()
    } catch (err) {
      setError(err instanceof StudioApiError ? err.message : err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const entries = [...(data?.entries ?? [])].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  const visible = entries.filter((ent) => ent.kind === 'dir' || isDbFile(ent.name))
  const parentDir = (): void => {
    const parts = dir.split('/').filter(Boolean)
    parts.pop()
    void loadDir(parts.join('/'))
  }

  return (
    <div className={styles.modalOverlay} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className={`${styles.modalCard} ${styles.dbDialogCard}`} role="dialog" aria-label={t('studio.attachDatabase')} data-attach-database-dialog="">
        <div className={styles.modalHeader}>
          <span>{t('studio.attachDatabase')}</span>
          <button type="button" className={styles.modalClose} onClick={onClose} aria-label={t('studio.close')}>×</button>
        </div>
        <div className={styles.modalBody}>
          <div className={styles.dbDialogTabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'local'}
              className={`${styles.dbDialogTab} ${mode === 'local' ? styles.dbDialogTabActive : ''}`}
              data-attach-db-mode="local"
              disabled={busy}
              onClick={() => { setMode('local'); setError(null) }}
            >
              {t('studio.attachDbModeLocal')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'remote'}
              className={`${styles.dbDialogTab} ${mode === 'remote' ? styles.dbDialogTabActive : ''}`}
              data-attach-db-mode="remote"
              disabled={busy}
              onClick={() => { setMode('remote'); setBrowseOpen(false); setError(null) }}
            >
              {t('studio.attachDbModeRemote')}
            </button>
          </div>

          <div className={styles.dbDialogDesc}>
            {mode === 'remote' ? t('studio.attachDatabaseRemoteDesc') : t('studio.attachDatabaseDesc')}
          </div>

          {mode === 'local' ? (
            <div className={styles.dbDialogPathRow}>
              <input
                type="text"
                className={styles.dbDialogInput}
                value={path}
                autoFocus
                placeholder={t('studio.attachDatabasePathPh')}
                onChange={(e) => { setPath(e.target.value); setError(null) }}
                onKeyDown={(e) => { if (e.key === 'Enter') void submit() }}
                disabled={busy}
              />
              <button
                type="button"
                className={styles.dbDialogBrowseBtn}
                onClick={() => setBrowseOpen((v) => !v)}
                disabled={busy}
              >
                {t('studio.browse')}
              </button>
            </div>
          ) : (
            <div className={styles.dbDialogPathRow}>
              <input
                type="url"
                className={styles.dbDialogInput}
                value={url}
                autoFocus
                placeholder={t('studio.attachDatabaseUrlPh')}
                data-attach-database-url=""
                onChange={(e) => { setUrl(e.target.value); setError(null) }}
                onKeyDown={(e) => { if (e.key === 'Enter') void submit() }}
                disabled={busy}
              />
            </div>
          )}

          <div className={styles.dbDialogAliasRow}>
            <input
              type="text"
              className={styles.dbDialogInput}
              value={alias}
              placeholder={t('studio.attachDatabaseAliasPh')}
              data-attach-database-alias=""
              onChange={(e) => { setAlias(e.target.value); setError(null) }}
              onKeyDown={(e) => { if (e.key === 'Enter') void submit() }}
              disabled={busy}
            />
          </div>

          <label className={styles.dbDialogCheck}>
            <input type="checkbox" checked disabled readOnly />
            <span>{mode === 'remote' ? t('studio.attachDatabaseRemoteHint') : t('studio.readOnly')}</span>
          </label>

          {mode === 'local' && browseOpen && (
            <div className={styles.dbDialogBrowser}>
              <div className={styles.dbDialogBrowserHead}>
                <button type="button" className={styles.dbDialogMiniBtn} onClick={parentDir} disabled={!dir || loading}>←</button>
                <span className={styles.dbDialogDir}>{data?.rootName ? `${data.rootName}/` : ''}{dir || '.'}</span>
                <button type="button" className={styles.dbDialogMiniBtn} onClick={() => void loadDir(dir)} disabled={loading}>{t('studio.refresh')}</button>
              </div>
              <div className={styles.dbDialogFileList}>
                {loading && <div className={styles.dbDialogEmpty}>{t('studio.loading')}</div>}
                {!loading && visible.length === 0 && <div className={styles.dbDialogEmpty}>{t('studio.fsEmpty')}</div>}
                {!loading && visible.map((entry: FsBrowseEntry) => (
                  <button
                    key={entry.path}
                    type="button"
                    className={styles.dbDialogFileRow}
                    onClick={() => {
                      if (entry.kind === 'dir') void loadDir(entry.path)
                      else { setPath(entry.path); setBrowseOpen(false); setError(null) }
                    }}
                  >
                    <span className={styles.dbDialogFileIcon}>{entry.kind === 'dir' ? '📁' : '🗄'}</span>
                    <span className={styles.dbDialogFileName}>{entry.name}</span>
                    {entry.kind === 'file' && entry.size !== undefined && (
                      <span className={styles.dbDialogFileMeta}>{formatBytes(entry.size)}</span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
          {error && <div className={styles.modalError}>{error}</div>}
        </div>
        <div className={styles.dbDialogFooter}>
          <button type="button" className={styles.dbDialogSecondaryBtn} onClick={onClose} disabled={busy}>
            {t('studio.cancel')}
          </button>
          <button
            type="button"
            className={styles.dbDialogPrimaryBtn}
            disabled={!activeValue || busy}
            onClick={() => void submit()}
            data-attach-database-submit=""
          >
            {busy ? t('studio.attaching') : t('studio.attach')}
          </button>
        </div>
      </div>
    </div>
  )
}
