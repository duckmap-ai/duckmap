/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * Persistent workspace preferences (`<dataDir>/desktop-prefs.json`, atomic 0600 write),
 * default `~/DuckMapWorkspace` resolution, and safety validation reusing `isUnsafeDefaultWorkdir`.
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { isUnsafeDefaultWorkdir, writeFileAtomic } from '@duckmap/core'
import { resolveDaemonDataDir } from 'duckmap-mcp'

export const DESKTOP_PREFS_VERSION = 1 as const
export const DESKTOP_PREFS_FILENAME = 'desktop-prefs.json'
export const DESKTOP_DEFAULT_WORKSPACE_DIRNAME = 'DuckMapWorkspace'
const MAX_RECENT_WORKSPACES = 8

export interface DesktopWorkspacePrefs {
  version: 1
  lastWorkspaceDir: string | null
  recentWorkspaceDirs: string[]
  rememberWorkspace: boolean
  onboardingCompleted: boolean
}

export interface DesktopWorkspacePrefsSnapshot extends DesktopWorkspacePrefs {
  defaultDir: string
  lastWorkspaceDirExists: boolean
  needsOnboarding: boolean
}

export type ValidateWorkspaceDirResult =
  | { ok: true; dir: string }
  | { ok: false; error: string }

export type SaveWorkspacePrefsResult =
  | { ok: true; dir: string; prefs: DesktopWorkspacePrefsSnapshot }
  | { ok: false; error: string }

export interface WorkspacePrefsPathOptions {
  dataDir?: string
  home?: string
}

/** Resolve `<dataDir>/desktop-prefs.json`. */
export function resolveDesktopPrefsPath(dataDir?: string): string {
  return join(resolveDaemonDataDir(dataDir), DESKTOP_PREFS_FILENAME)
}

/** Resolve the recommended default Desktop workspace directory (`~/DuckMapWorkspace`). */
export function resolveDefaultWorkspaceDir(home: string = homedir()): string {
  return join(home, DESKTOP_DEFAULT_WORKSPACE_DIRNAME)
}

function isExistingDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/**
 * Validate a candidate Desktop workspace directory:
 * - Must be a non-empty absolute path;
 * - Must pass `isUnsafeDefaultWorkdir` (rejects `/`, `~`, `~/.duckmap`, OS temp roots, DSH internal dirs, drive roots);
 * - If it exists on disk, must be a directory and its realpath must also pass `isUnsafeDefaultWorkdir`.
 */
export function validateWorkspaceDir(
  rawDir: unknown,
  opts?: { requireExists?: boolean },
): ValidateWorkspaceDirResult {
  const trimmed = typeof rawDir === 'string' ? rawDir.trim() : ''
  if (!trimmed) {
    return { ok: false, error: 'Please choose a workspace directory.' }
  }
  if (!isAbsolute(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return { ok: false, error: 'Workspace directory must be an absolute path.' }
  }
  if (isUnsafeDefaultWorkdir(trimmed)) {
    return {
      ok: false,
      error: 'Root, home, temp, or internal state directories cannot be used as a workspace.',
    }
  }
  let resolved: string
  try {
    resolved = resolve(trimmed)
  } catch {
    return { ok: false, error: 'Workspace directory path is invalid.' }
  }
  if (isUnsafeDefaultWorkdir(resolved)) {
    return {
      ok: false,
      error: 'Root, home, temp, or internal state directories cannot be used as a workspace.',
    }
  }
  if (existsSync(resolved)) {
    let isDir = false
    try {
      isDir = statSync(resolved).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) {
      return { ok: false, error: 'The selected path is not a folder.' }
    }
    try {
      const real = realpathSync(resolved)
      if (isUnsafeDefaultWorkdir(real)) {
        return {
          ok: false,
          error: 'The selected folder resolves to an unsafe system or internal directory.',
        }
      }
    } catch {
      return { ok: false, error: 'Unable to resolve the selected workspace directory.' }
    }
  } else if (opts?.requireExists) {
    return { ok: false, error: 'The selected workspace directory does not exist.' }
  }
  return { ok: true, dir: resolved }
}

function buildSnapshot(prefs: DesktopWorkspacePrefs, defaultDir: string): DesktopWorkspacePrefsSnapshot {
  const validLast = prefs.lastWorkspaceDir
    ? validateWorkspaceDir(prefs.lastWorkspaceDir, { requireExists: true })
    : null
  const lastWorkspaceDirExists = Boolean(validLast?.ok)
  const needsOnboarding =
    !prefs.onboardingCompleted
    || !prefs.rememberWorkspace
    || !prefs.lastWorkspaceDir
    || !lastWorkspaceDirExists
  return {
    ...prefs,
    defaultDir,
    lastWorkspaceDirExists,
    needsOnboarding,
  }
}

function normalizeRecentDirs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const checked = validateWorkspaceDir(item)
    if (!checked.ok || seen.has(checked.dir)) continue
    seen.add(checked.dir)
    out.push(checked.dir)
    if (out.length >= MAX_RECENT_WORKSPACES) break
  }
  return out
}

/** Read `<dataDir>/desktop-prefs.json` safely, falling back to first-launch defaults on missing/corrupt files. */
export async function readWorkspacePrefs(
  opts: WorkspacePrefsPathOptions = {},
): Promise<DesktopWorkspacePrefsSnapshot> {
  const defaultDir = resolveDefaultWorkspaceDir(opts.home)
  const prefsPath = resolveDesktopPrefsPath(opts.dataDir)
  const fallback: DesktopWorkspacePrefs = {
    version: DESKTOP_PREFS_VERSION,
    lastWorkspaceDir: null,
    recentWorkspaceDirs: [],
    rememberWorkspace: true,
    onboardingCompleted: false,
  }
  try {
    const raw = await readFile(prefsPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<DesktopWorkspacePrefs> | null
    if (!parsed || typeof parsed !== 'object') {
      return buildSnapshot(fallback, defaultDir)
    }
    const rawLast = typeof parsed.lastWorkspaceDir === 'string' && parsed.lastWorkspaceDir.trim()
      ? parsed.lastWorkspaceDir.trim()
      : null
    const checkedLast = rawLast ? validateWorkspaceDir(rawLast) : null
    const lastWorkspaceDir = checkedLast?.ok ? checkedLast.dir : null
    const prefs: DesktopWorkspacePrefs = {
      version: DESKTOP_PREFS_VERSION,
      lastWorkspaceDir,
      recentWorkspaceDirs: normalizeRecentDirs(parsed.recentWorkspaceDirs),
      rememberWorkspace: typeof parsed.rememberWorkspace === 'boolean' ? parsed.rememberWorkspace : true,
      onboardingCompleted: parsed.onboardingCompleted === true,
    }
    return buildSnapshot(prefs, defaultDir)
  } catch {
    return buildSnapshot(fallback, defaultDir)
  }
}

/** Validate, optionally create, and atomically persist the chosen Desktop workspace directory (0600). */
export async function saveWorkspacePrefs(
  input: { dir: string; remember?: boolean; createIfMissing?: boolean },
  opts: WorkspacePrefsPathOptions = {},
): Promise<SaveWorkspacePrefsResult> {
  const checked = validateWorkspaceDir(input.dir, { requireExists: input.createIfMissing === false })
  if (!checked.ok) return checked

  const dir = checked.dir
  if (!existsSync(dir)) {
    try {
      await mkdir(dir, { recursive: true })
    } catch (err) {
      return {
        ok: false,
        error: `Failed to create workspace directory: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }
  if (!isExistingDirectory(dir)) {
    return { ok: false, error: 'The selected workspace path is not a directory.' }
  }
  const postCheck = validateWorkspaceDir(dir, { requireExists: true })
  if (!postCheck.ok) return postCheck

  const current = await readWorkspacePrefs(opts)
  const recentWorkspaceDirs = [
    dir,
    ...current.recentWorkspaceDirs.filter((item) => item !== dir),
  ].slice(0, MAX_RECENT_WORKSPACES)

  const next: DesktopWorkspacePrefs = {
    version: DESKTOP_PREFS_VERSION,
    lastWorkspaceDir: dir,
    recentWorkspaceDirs,
    rememberWorkspace: input.remember ?? current.rememberWorkspace,
    onboardingCompleted: true,
  }
  const prefsPath = resolveDesktopPrefsPath(opts.dataDir)
  await writeFileAtomic(prefsPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  return {
    ok: true,
    dir,
    prefs: buildSnapshot(next, current.defaultDir),
  }
}

/** Return the remembered workspace directory if valid and still present on disk; otherwise null. */
export async function resolveRememberedWorkspaceDir(
  opts: WorkspacePrefsPathOptions = {},
): Promise<string | null> {
  const snapshot = await readWorkspacePrefs(opts)
  if (snapshot.needsOnboarding || !snapshot.lastWorkspaceDir || !snapshot.lastWorkspaceDirExists) {
    return null
  }
  return snapshot.lastWorkspaceDir
}
