/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * Zero-Node CLI wrapper builder and atomic installer for DuckMap Desktop.
 * Uses `ELECTRON_RUN_AS_NODE=1` so installed `duckmap` CLI and `duckmap mcp`
 * work even when the user has no system Node.js installed.
 */
import { existsSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { resolveCliInstallTarget, type CliInstallTarget } from './constants.js'

export interface CliWrapperInput {
  platform?: NodeJS.Platform
  electronBinaryPath: string
  cliScriptPath: string
}

/** Escape a value for safe single-quoted POSIX shell usage. */
export function quotePosixSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Build the platform-specific `duckmap` wrapper script content. */
export function buildCliWrapperContent(input: CliWrapperInput): string {
  const platform = input.platform ?? process.platform
  if (platform === 'win32') {
    const bin = input.electronBinaryPath.replace(/"/g, '""')
    const cli = input.cliScriptPath.replace(/"/g, '""')
    return [
      '@echo off',
      'setlocal',
      'set "ELECTRON_RUN_AS_NODE=1"',
      `"${bin}" "${cli}" %*`,
      '',
    ].join('\r\n')
  }

  return [
    '#!/usr/bin/env sh',
    'set -eu',
    `ELECTRON_RUN_AS_NODE=1 exec ${quotePosixSingle(input.electronBinaryPath)} ${quotePosixSingle(input.cliScriptPath)} "$@"`,
    '',
  ].join('\n')
}

export interface InstallCliResult {
  ok: boolean
  target: CliInstallTarget
  installedPath: string
  message: string
}

/** Atomically install the `duckmap` CLI wrapper into the user-level bin dir (zero sudo). */
export async function installDesktopCli(opts: {
  electronBinaryPath: string
  cliScriptPath: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
}): Promise<InstallCliResult> {
  const platform = opts.platform ?? process.platform
  const target = resolveCliInstallTarget(platform, opts.env ?? process.env, opts.home ?? homedir())
  if (!existsSync(opts.cliScriptPath)) {
    return {
      ok: false,
      target,
      installedPath: target.wrapperPath,
      message: `CLI entry script not found: ${opts.cliScriptPath}`,
    }
  }
  await mkdir(dirname(target.wrapperPath), { recursive: true })
  const content = buildCliWrapperContent({
    platform,
    electronBinaryPath: opts.electronBinaryPath,
    cliScriptPath: opts.cliScriptPath,
  })
  const tmpPath = `${target.wrapperPath}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmpPath, content, 'utf8')
  if (platform !== 'win32') {
    await chmod(tmpPath, 0o755)
  }
  const { rename } = await import('node:fs/promises')
  await rename(tmpPath, target.wrapperPath)

  const message = target.inPath
    ? `Installed duckmap CLI at ${target.wrapperPath}`
    : `Installed duckmap CLI at ${target.wrapperPath}. ${target.pathHint ?? ''}`.trim()
  return { ok: true, target, installedPath: target.wrapperPath, message }
}

/** Remove the installed user-level `duckmap` CLI wrapper if present. */
export async function uninstallDesktopCli(opts?: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
}): Promise<{ ok: boolean; removed: boolean; path: string }> {
  const target = resolveCliInstallTarget(opts?.platform ?? process.platform, opts?.env ?? process.env, opts?.home ?? homedir())
  if (!existsSync(target.wrapperPath)) {
    return { ok: true, removed: false, path: target.wrapperPath }
  }
  await rm(target.wrapperPath, { force: true })
  return { ok: true, removed: true, path: target.wrapperPath }
}
