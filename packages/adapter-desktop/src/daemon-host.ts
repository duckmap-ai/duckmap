/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * Desktop daemon lifecycle controller:
 * - Probes `<dataDir>/daemon.json` + authenticated `/webgis/_daemon/health` first
 *   so the desktop shell reuses a compatible running daemon instead of spawning a second DuckDB.
 * - Otherwise forks `daemon-entry.js` via Electron `utilityProcess` (or injected spawner in tests),
 *   auto-restarts once on unexpected crash, and performs graceful shutdown on app quit.
 */
import {
  compareSemver,
  daemonBaseUrl,
  probeDaemonHealth,
  readDaemonDiscovery,
  resolveDaemonDataDir,
  type DaemonDiscovery,
} from 'duckmap-mcp'
import type { ElectronUtilityProcess } from './electron-runtime.js'

export interface DaemonHostStatus {
  mode: 'managed' | 'reused'
  url: string
  port: number
  instanceId: string
  version: string
  pid?: number
  restarts: number
}

export interface DaemonHostOptions {
  expectedVersion: string
  dataDir?: string
  spaDir?: string
  entryPath: string
  forkProcess: (entryPath: string, env: NodeJS.ProcessEnv) => ElectronUtilityProcess
  startTimeoutMs?: number
  maxAutoRestarts?: number
  probe?: (discovery: DaemonDiscovery) => Promise<boolean>
  readDiscovery?: (dataDir: string) => Promise<DaemonDiscovery | null>
  onStatusChange?: (status: DaemonHostStatus | null) => void
}

async function defaultProbe(discovery: DaemonDiscovery): Promise<boolean> {
  return probeDaemonHealth(discovery)
}

export class DesktopDaemonHost {
  private readonly opts: DaemonHostOptions
  private readonly dataDir: string
  private readonly startTimeoutMs: number
  private readonly maxAutoRestarts: number
  private readonly probeFn: (discovery: DaemonDiscovery) => Promise<boolean>
  private readonly readDiscoveryFn: (dataDir: string) => Promise<DaemonDiscovery | null>
  private child: ElectronUtilityProcess | null = null
  private status: DaemonHostStatus | null = null
  private restarts = 0
  private stopping = false

  constructor(opts: DaemonHostOptions) {
    this.opts = opts
    this.dataDir = resolveDaemonDataDir(opts.dataDir)
    this.startTimeoutMs = opts.startTimeoutMs ?? 10_000
    this.maxAutoRestarts = opts.maxAutoRestarts ?? 1
    this.probeFn = opts.probe ?? defaultProbe
    this.readDiscoveryFn = opts.readDiscovery ?? readDaemonDiscovery
  }

  getStatus(): DaemonHostStatus | null {
    return this.status
  }

  /** Reuse a compatible running daemon or spawn a managed utilityProcess daemon. */
  async ensureStarted(): Promise<DaemonHostStatus> {
    if (this.status) return this.status
    this.stopping = false

    const existing = await this.readDiscoveryFn(this.dataDir)
    if (existing && compareSemver(existing.version, this.opts.expectedVersion) === 0) {
      const alive = await this.probeFn(existing)
      if (alive) {
        this.status = {
          mode: 'reused',
          url: daemonBaseUrl(existing),
          port: existing.port,
          instanceId: existing.instanceId,
          version: existing.version,
          pid: existing.pid,
          restarts: this.restarts,
        }
        this.opts.onStatusChange?.(this.status)
        return this.status
      }
    }

    return this.spawnManaged()
  }

  private spawnManaged(): Promise<DaemonHostStatus> {
    return new Promise<DaemonHostStatus>((resolve, reject) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        DUCKMAP_DATA_DIR: this.dataDir,
        ...(this.opts.spaDir ? { DUCKMAP_SPA_DIR: this.opts.spaDir } : {}),
      }
      const proc = this.opts.forkProcess(this.opts.entryPath, env)
      this.child = proc
      let settled = false

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.child = null
        proc.kill()
        reject(new Error(`Timed out starting DuckMap daemon after ${this.startTimeoutMs}ms`))
      }, this.startTimeoutMs)

      proc.on('message', (raw) => {
        const msg = raw as {
          type?: unknown
          port?: unknown
          url?: unknown
          instanceId?: unknown
          version?: unknown
          pid?: unknown
          message?: unknown
        } | null
        if (!msg || typeof msg !== 'object') return

        if (msg.type === 'ready' && typeof msg.port === 'number' && typeof msg.url === 'string') {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.status = {
            mode: 'managed',
            url: msg.url,
            port: msg.port,
            instanceId: String(msg.instanceId ?? ''),
            version: String(msg.version ?? this.opts.expectedVersion),
            pid: typeof msg.pid === 'number' ? msg.pid : proc.pid,
            restarts: this.restarts,
          }
          this.opts.onStatusChange?.(this.status)
          resolve(this.status)
        } else if (msg.type === 'error') {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.child = null
          reject(new Error(String(msg.message ?? 'DuckMap daemon failed to start')))
        }
      })

      proc.on('exit', (code) => {
        clearTimeout(timer)
        const wasManaged = this.child === proc
        if (wasManaged) this.child = null

        if (!settled) {
          settled = true
          reject(new Error(`DuckMap daemon exited early with code ${code}`))
          return
        }

        if (this.stopping || !wasManaged) return
        this.status = null
        this.opts.onStatusChange?.(null)
        if (this.restarts < this.maxAutoRestarts) {
          this.restarts += 1
          void this.spawnManaged().catch(() => {
            this.status = null
            this.opts.onStatusChange?.(null)
          })
        }
      })
    })
  }

  /** Gracefully stop the managed daemon (never kills an externally reused daemon). */
  async stop(): Promise<void> {
    this.stopping = true
    const proc = this.child
    this.child = null
    const wasReused = this.status?.mode === 'reused'
    this.status = null
    this.opts.onStatusChange?.(null)
    if (!proc || wasReused) return

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        proc.kill()
        resolve()
      }, 2500)
      proc.on('exit', () => {
        clearTimeout(killTimer)
        resolve()
      })
      try {
        proc.postMessage({ type: 'shutdown' })
      } catch {
        clearTimeout(killTimer)
        proc.kill()
        resolve()
      }
    })
  }
}
