/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * Shared desktop-shell constants and strict loopback navigation guards.
 */
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

export const DESKTOP_APP_NAME = 'DuckMap'
export const DESKTOP_RECOMMENDED_ELECTRON_VERSION = '45.8.2'
export const DESKTOP_CLI_COMMAND = 'duckmap'
export const DESKTOP_SUPPORTED_EXTENSIONS = ['.dmap', '.dmapkg', '.rgispkg'] as const
export const DESKTOP_WINDOW_DEFAULT_WIDTH = 1440
export const DESKTOP_WINDOW_DEFAULT_HEIGHT = 900
export const DESKTOP_WINDOW_MIN_WIDTH = 960
export const DESKTOP_WINDOW_MIN_HEIGHT = 640

export interface CliInstallTarget {
  platform: NodeJS.Platform
  binDir: string
  wrapperPath: string
  inPath: boolean
  pathHint?: string
}

/**
 * Resolve the user-level zero-elevation CLI install target:
 * - macOS / Linux: fixed `~/.local/bin/duckmap` (no sudo prompt)
 * - Windows: `%LOCALAPPDATA%\DuckMap\bin\duckmap.cmd`
 */
export function resolveCliInstallTarget(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): CliInstallTarget {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || win32.join(home, 'AppData', 'Local')
    const binDir = win32.join(localAppData, 'DuckMap', 'bin')
    const wrapperPath = win32.join(binDir, `${DESKTOP_CLI_COMMAND}.cmd`)
    const pathEntries = (env.PATH ?? env.Path ?? '')
      .split(';')
      .map((entry) => entry.trim().replace(/[\\/]+$/, '').toLowerCase())
      .filter(Boolean)
    const inPath = pathEntries.includes(binDir.replace(/[\\/]+$/, '').toLowerCase())
    return {
      platform,
      binDir,
      wrapperPath,
      inPath,
      ...(inPath ? {} : { pathHint: `Add "${binDir}" to your user PATH environment variable.` }),
    }
  }

  const binDir = posix.join(home, '.local', 'bin')
  const wrapperPath = posix.join(binDir, DESKTOP_CLI_COMMAND)
  const pathEntries = (env.PATH ?? '')
    .split(':')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter(Boolean)
  const inPath = pathEntries.includes(binDir.replace(/\/+$/, ''))
  return {
    platform,
    binDir,
    wrapperPath,
    inPath,
    ...(inPath ? {} : { pathHint: 'export PATH="$HOME/.local/bin:$PATH"' }),
  }
}

/** Strictly allow navigation only to the local loopback workbench origin. */
export function isAllowedWorkbenchUrl(rawUrl: string, expectedPort?: number): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false
  if (expectedPort !== undefined && Number(parsed.port) !== expectedPort) return false
  return true
}

/** Filter launch/open-file arguments down to supported DuckMap project files. */
export function extractSupportedProjectPath(args: readonly string[]): string | null {
  for (const arg of args) {
    if (!arg || arg.startsWith('-')) continue
    const lower = arg.toLowerCase()
    if (DESKTOP_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
      return arg
    }
  }
  return null
}
