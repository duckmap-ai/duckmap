/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * Electron utilityProcess entrypoint hosting the shared local DuckMap Daemon.
 * Sets `idleTimeoutMs: 0` because lifecycle is owned by the desktop shell.
 */
import { startLocalDaemon, type DaemonHandle } from 'duckmap-mcp'
import type { DesktopParentPort } from './electron-runtime.js'
import { resolveRememberedWorkspaceDir } from './workspace-prefs.js'

export type DaemonEntryMessage =
  | { type: 'ready'; port: number; url: string; instanceId: string; version: string; pid: number }
  | { type: 'error'; message: string }
  | { type: 'stopped' }

async function run(): Promise<void> {
  const parentPort = (process as NodeJS.Process & { parentPort?: DesktopParentPort }).parentPort
  const send = (msg: DaemonEntryMessage): void => {
    if (parentPort) parentPort.postMessage(msg)
    else if (typeof process.send === 'function') process.send(msg)
  }

  let handle: DaemonHandle | null = null
  const shutdown = async (reason: string): Promise<void> => {
    if (!handle) {
      send({ type: 'stopped' })
      process.exit(0)
      return
    }
    const active = handle
    handle = null
    try {
      await active.close(reason)
    } finally {
      send({ type: 'stopped' })
      process.exit(0)
    }
  }

  if (parentPort) {
    parentPort.on('message', (event) => {
      const data = event?.data as { type?: unknown } | undefined
      if (data?.type === 'shutdown') void shutdown('desktop-quit')
    })
  }
  process.on('message', (msg: unknown) => {
    if (msg && typeof msg === 'object' && (msg as { type?: unknown }).type === 'shutdown') {
      void shutdown('desktop-quit')
    }
  })
  process.on('SIGTERM', () => { void shutdown('SIGTERM') })
  process.on('SIGINT', () => { void shutdown('SIGINT') })

  try {
    const portEnv = process.env.DUCKMAP_DESKTOP_PORT
    const explicitPort = portEnv !== undefined && /^\d+$/.test(portEnv) ? Number(portEnv) : undefined
    const dataDir = process.env.DUCKMAP_DATA_DIR || undefined
    const rememberedWorkdir = await resolveRememberedWorkspaceDir({ dataDir }).catch(() => null)
    const explicitLang = process.env.DUCKMAP_LANG?.trim().toLowerCase()
    const osLang = (process.env.LC_ALL ?? process.env.LC_MESSAGES ?? process.env.LANG ?? '').trim().toLowerCase()
    const detectedLang: 'zh' | 'en' =
      explicitLang === 'en' || explicitLang === 'zh'
        ? explicitLang
        : osLang.startsWith('zh')
          ? 'zh'
          : osLang
            ? 'en'
            : 'zh'
    handle = await startLocalDaemon({
      hostKind: 'desktop',
      dataDir,
      spaDir: process.env.DUCKMAP_SPA_DIR || undefined,
      workdir: rememberedWorkdir,
      port: explicitPort,
      lang: detectedLang,
      idleTimeoutMs: 0,
      verbose: process.env.DUCKMAP_VERBOSE === '1',
    })
    send({
      type: 'ready',
      port: handle.port,
      url: handle.url,
      instanceId: handle.discovery.instanceId,
      version: handle.discovery.version,
      pid: handle.discovery.pid,
    })
  } catch (err) {
    send({ type: 'error', message: err instanceof Error ? err.message : String(err) })
    process.exit(1)
  }
}

void run()
