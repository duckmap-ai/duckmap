/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import {
  readWorkspacePrefs,
  resolveDefaultWorkspaceDir,
  resolveDesktopPrefsPath,
  resolveRememberedWorkspaceDir,
  saveWorkspacePrefs,
  validateWorkspaceDir,
} from '../dist/index.js'

test('readWorkspacePrefs returns first-launch defaults pointing to ~/DuckMapWorkspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-prefs-default-'))
  try {
    const dataDir = join(root, 'data')
    const fakeHome = join(root, 'home')
    const prefs = await readWorkspacePrefs({ dataDir, home: fakeHome })
    assert.equal(prefs.version, 1)
    assert.equal(prefs.defaultDir, join(fakeHome, 'DuckMapWorkspace'))
    assert.equal(resolveDefaultWorkspaceDir(fakeHome), join(fakeHome, 'DuckMapWorkspace'))
    assert.equal(prefs.lastWorkspaceDir, null)
    assert.deepEqual(prefs.recentWorkspaceDirs, [])
    assert.equal(prefs.rememberWorkspace, true)
    assert.equal(prefs.onboardingCompleted, false)
    assert.equal(prefs.lastWorkspaceDirExists, false)
    assert.equal(prefs.needsOnboarding, true)
    assert.equal(await resolveRememberedWorkspaceDir({ dataDir, home: fakeHome }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('saveWorkspacePrefs creates missing dir, writes desktop-prefs.json atomically with 0600, and tracks recents', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-prefs-save-'))
  try {
    const dataDir = join(root, 'data')
    const fakeHome = join(root, 'home')
    const firstDir = join(fakeHome, 'DuckMapWorkspace')
    const secondDir = join(root, 'projects', 'shanghai')

    assert.equal(existsSync(firstDir), false)
    const saved1 = await saveWorkspacePrefs({ dir: firstDir, remember: true }, { dataDir, home: fakeHome })
    assert.equal(saved1.ok, true)
    if (!saved1.ok) return
    assert.equal(existsSync(firstDir), true)
    assert.equal(saved1.prefs.onboardingCompleted, true)
    assert.equal(saved1.prefs.rememberWorkspace, true)
    assert.equal(saved1.prefs.lastWorkspaceDir, firstDir)
    assert.equal(saved1.prefs.lastWorkspaceDirExists, true)
    assert.equal(saved1.prefs.needsOnboarding, false)
    assert.deepEqual(saved1.prefs.recentWorkspaceDirs, [firstDir])

    const prefsPath = resolveDesktopPrefsPath(dataDir)
    assert.equal(existsSync(prefsPath), true)
    if (process.platform !== 'win32') {
      const mode = statSync(prefsPath).mode & 0o777
      assert.equal(mode, 0o600)
    }

    const saved2 = await saveWorkspacePrefs({ dir: secondDir, remember: true }, { dataDir, home: fakeHome })
    assert.equal(saved2.ok, true)
    if (!saved2.ok) return
    assert.deepEqual(saved2.prefs.recentWorkspaceDirs, [secondDir, firstDir])
    assert.equal(await resolveRememberedWorkspaceDir({ dataDir, home: fakeHome }), secondDir)

    // Re-selecting firstDir moves it to front without duplicating
    const saved3 = await saveWorkspacePrefs({ dir: firstDir, remember: false }, { dataDir, home: fakeHome })
    assert.equal(saved3.ok, true)
    if (!saved3.ok) return
    assert.deepEqual(saved3.prefs.recentWorkspaceDirs, [firstDir, secondDir])
    assert.equal(saved3.prefs.rememberWorkspace, false)
    assert.equal(saved3.prefs.needsOnboarding, true)
    assert.equal(await resolveRememberedWorkspaceDir({ dataDir, home: fakeHome }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('validateWorkspaceDir and saveWorkspacePrefs reject unsafe system, home, temp, internal, relative, and file paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-prefs-unsafe-'))
  try {
    const dataDir = join(root, 'data')
    const home = homedir()
    const fsRoot = parse(home).root
    const regularFile = join(root, 'not-a-dir.txt')
    writeFileSync(regularFile, 'hello', 'utf8')

    const unsafeCandidates = [
      '',
      '   ',
      './relative/dir',
      'relative',
      fsRoot,
      'C:\\',
      home,
      join(home, '.duckmap'),
      join(home, '.duckmap', 'sessions'),
      tmpdir(),
      regularFile,
    ]
    for (const candidate of unsafeCandidates) {
      const check = validateWorkspaceDir(candidate)
      assert.equal(check.ok, false, `Expected validateWorkspaceDir to reject: ${JSON.stringify(candidate)}`)
      const saved = await saveWorkspacePrefs({ dir: candidate }, { dataDir })
      assert.equal(saved.ok, false, `Expected saveWorkspacePrefs to reject: ${JSON.stringify(candidate)}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readWorkspacePrefs triggers re-onboarding when previously saved directory is deleted or prefs JSON is corrupt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-prefs-missing-'))
  try {
    const dataDir = join(root, 'data')
    const fakeHome = join(root, 'home')
    const workspaceDir = join(root, 'ephemeral-ws')

    const saved = await saveWorkspacePrefs({ dir: workspaceDir, remember: true }, { dataDir, home: fakeHome })
    assert.equal(saved.ok, true)
    assert.equal((await readWorkspacePrefs({ dataDir, home: fakeHome })).needsOnboarding, false)

    // Delete the remembered directory -> must re-trigger onboarding
    rmSync(workspaceDir, { recursive: true, force: true })
    const afterDelete = await readWorkspacePrefs({ dataDir, home: fakeHome })
    assert.equal(afterDelete.onboardingCompleted, true)
    assert.equal(afterDelete.lastWorkspaceDir, workspaceDir)
    assert.equal(afterDelete.lastWorkspaceDirExists, false)
    assert.equal(afterDelete.needsOnboarding, true)
    assert.equal(await resolveRememberedWorkspaceDir({ dataDir, home: fakeHome }), null)

    // Corrupt JSON -> falls back cleanly to defaults
    const prefsPath = resolveDesktopPrefsPath(dataDir)
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(prefsPath, '{not-valid-json', 'utf8')
    const afterCorrupt = await readWorkspacePrefs({ dataDir, home: fakeHome })
    assert.equal(afterCorrupt.onboardingCompleted, false)
    assert.equal(afterCorrupt.needsOnboarding, true)
    assert.equal(afterCorrupt.defaultDir, join(fakeHome, 'DuckMapWorkspace'))

    // Verify file content didn't get overwritten during read
    assert.equal(readFileSync(prefsPath, 'utf8'), '{not-valid-json')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
