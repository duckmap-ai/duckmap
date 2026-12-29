/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bindDesktopSessionWorkdir,
  createDesktopClientBridge,
  ensureDesktopSession,
  getDesktopPreloadApi,
  isExternalHttpUrl,
  openDesktopExternal,
  resolveRendererChromeMode,
  shouldShowWorkspaceOnboarding,
} from '../src/client/desktop-client-bridge.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, '..')

async function withGlobalWindow(win, fn) {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  const prevWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    value: win,
    configurable: true,
    writable: true,
  })
  try {
    return await fn()
  } finally {
    if (hadWindow) {
      Object.defineProperty(globalThis, 'window', {
        value: prevWindow,
        configurable: true,
        writable: true,
      })
    } else {
      delete globalThis.window
    }
  }
}

test('createDesktopClientBridge sets hostKind desktop and omits live state fields', () => {
  const full = createDesktopClientBridge({ apiBaseUrl: 'http://127.0.0.1:18920', sessionId: 'sess-1' })
  assert.deepEqual(full, {
    hostKind: 'desktop',
    apiBaseUrl: 'http://127.0.0.1:18920',
    sessionId: 'sess-1',
  })
  for (const key of ['surface', 'theme', 'locale', 't']) {
    assert.equal(key in full, false, `bridge override must not freeze ${key}`)
  }

  const withoutSession = createDesktopClientBridge({ apiBaseUrl: '' })
  assert.deepEqual(withoutSession, { hostKind: 'desktop', apiBaseUrl: '' })
  assert.equal('sessionId' in withoutSession, false)

  const empty = createDesktopClientBridge()
  assert.deepEqual(empty, { hostKind: 'desktop' })
  assert.equal('sessionId' in empty, false)
})

test('getDesktopPreloadApi returns null when absent and returns the API when exposed', async () => {
  await withGlobalWindow(undefined, () => {
    assert.equal(getDesktopPreloadApi(), null)
  })
  await withGlobalWindow({}, () => {
    assert.equal(getDesktopPreloadApi(), null)
  })
  const api = {
    getInfo: async () => ({ version: '0.4.1', isPackaged: false, daemon: null }),
    installCli: async () => ({ ok: true }),
    uninstallCli: async () => ({ ok: true }),
    openExternal: async () => undefined,
  }
  await withGlobalWindow({ duckmapDesktop: api }, () => {
    assert.equal(getDesktopPreloadApi(), api)
  })
})

test('isExternalHttpUrl accepts external http(s) and rejects same-origin or non-http(s)', () => {
  assert.equal(isExternalHttpUrl('https://example.com/docs'), true)
  assert.equal(isExternalHttpUrl('http://example.com/'), true)
  assert.equal(isExternalHttpUrl('http://127.0.0.1:18920/?session=s1', 'http://127.0.0.1:18920'), false)
  assert.equal(isExternalHttpUrl('http://127.0.0.1:18920/', 'http://127.0.0.1:18920/'), false)
  assert.equal(isExternalHttpUrl('https://docs.duckmap.app/', 'http://127.0.0.1:18920'), true)
  assert.equal(isExternalHttpUrl('https://docs.duckmap.app/', 'https://docs.duckmap.app'), false)
  assert.equal(isExternalHttpUrl('http://127.0.0.1:18921/', 'http://127.0.0.1:18920'), true)
  assert.equal(isExternalHttpUrl('file:///etc/passwd'), false)
  assert.equal(isExternalHttpUrl('javascript:alert(1)'), false)
  assert.equal(isExternalHttpUrl('mailto:dev@example.com'), false)
  assert.equal(isExternalHttpUrl('//example.com/path'), false)
  assert.equal(isExternalHttpUrl('not a url'), false)
  assert.equal(isExternalHttpUrl(''), false)
})

test('openDesktopExternal invokes preload openExternal only for external http(s)', async () => {
  const calls = []
  const api = {
    getInfo: async () => ({ version: '0.4.1', isPackaged: false, daemon: null }),
    installCli: async () => ({ ok: true }),
    uninstallCli: async () => ({ ok: true }),
    openExternal: async (url) => {
      calls.push(url)
    },
  }
  await withGlobalWindow({ duckmapDesktop: api }, async () => {
    assert.equal(await openDesktopExternal('https://example.com/docs?x=1'), true)
    assert.equal(await openDesktopExternal('http://example.com/a'), true)
    assert.equal(await openDesktopExternal('file:///etc/passwd'), false)
    assert.equal(await openDesktopExternal('javascript:alert(1)'), false)
    assert.equal(await openDesktopExternal('mailto:dev@example.com'), false)
    assert.equal(await openDesktopExternal('not-a-url'), false)
  })
  assert.deepEqual(calls, ['https://example.com/docs?x=1', 'http://example.com/a'])
})

test('openDesktopExternal falls back to window.open without preload and returns false on rejection', async () => {
  const opened = []
  const fakeWindow = {
    open: (url, target, features) => {
      opened.push([url, target, features])
      return {}
    },
  }
  await withGlobalWindow(fakeWindow, async () => {
    assert.equal(await openDesktopExternal('https://example.com/'), true)
    assert.equal(await openDesktopExternal('data:text/html,hi'), false)
  })
  assert.deepEqual(opened, [['https://example.com/', '_blank', 'noopener,noreferrer']])

  const rejectingApi = {
    getInfo: async () => ({ version: '0.4.1', isPackaged: false, daemon: null }),
    installCli: async () => ({ ok: true }),
    uninstallCli: async () => ({ ok: true }),
    openExternal: async () => {
      throw new Error('openExternal failed')
    },
  }
  await withGlobalWindow({ duckmapDesktop: rejectingApi }, async () => {
    assert.equal(await openDesktopExternal('https://example.com/'), false)
  })
})

test('adapter-desktop build outputs dist-renderer/index.html', () => {
  const indexPath = join(PKG_ROOT, 'dist-renderer', 'index.html')
  assert.equal(
    existsSync(indexPath),
    true,
    'packages/adapter-desktop/dist-renderer/index.html missing; run `pnpm --filter @duckmap/adapter-desktop build` first',
  )
  const html = readFileSync(indexPath, 'utf8')
  assert.match(html, /<div id="root"><\/div>/)
  assert.match(html, /assets\//)
})

test('pack-desktop.mjs stages packages/adapter-desktop/dist-renderer and not web-ui dist-spa', () => {
  const script = readFileSync(resolve(PKG_ROOT, '../..', 'scripts', 'pack-desktop.mjs'), 'utf8')
  assert.match(script, /packages\/adapter-desktop\/dist-renderer/)
  assert.doesNotMatch(script, /packages\/web-ui\/dist-spa/)
})

test('ensureDesktopSession creates an active agent session on empty managed daemon and reuses existing active session', async () => {
  const calls = []
  const emptyManagedFetch = async (url, init) => {
    calls.push([String(url), init?.method ?? 'GET', init?.body ? JSON.parse(String(init.body)) : null])
    if ((init?.method ?? 'GET') === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, managed: true, activeSessionId: null, sessions: [] }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        managed: true,
        activeSessionId: 'mcp-desktop-01',
        session: { id: 'mcp-desktop-01', role: 'agent' },
      }),
    }
  }

  const created = await ensureDesktopSession({ apiBaseUrl: 'http://127.0.0.1:18920/', fetchImpl: emptyManagedFetch })
  assert.deepEqual(created, { sessionId: 'mcp-desktop-01', managed: true, created: true })
  assert.deepEqual(calls, [
    ['http://127.0.0.1:18920/webgis/sessions', 'GET', null],
    [
      'http://127.0.0.1:18920/webgis/sessions',
      'POST',
      { action: 'create', role: 'agent', activate: true, label: 'Desktop' },
    ],
  ])

  let postCount = 0
  const existingManagedFetch = async (_url, init) => {
    if (init?.method === 'POST') postCount += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, managed: true, activeSessionId: 'mcp-existing-99' }),
    }
  }
  const reused = await ensureDesktopSession({ fetchImpl: existingManagedFetch })
  assert.deepEqual(reused, { sessionId: 'mcp-existing-99', managed: true, created: false })
  assert.equal(postCount, 0)

  const explicit = await ensureDesktopSession({ initialSessionId: 'explicit-1', fetchImpl: existingManagedFetch })
  assert.deepEqual(explicit, { sessionId: 'explicit-1', managed: true, created: false })
})

test('bindDesktopSessionWorkdir posts bind_workdir action with encoded session query', async () => {
  const seen = []
  const okFetch = async (url, init) => {
    seen.push([String(url), init?.method, JSON.parse(String(init?.body))])
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, workDir: '/tmp/ws-1' }),
    }
  }
  const bound = await bindDesktopSessionWorkdir({
    apiBaseUrl: 'http://127.0.0.1:18920',
    sessionId: 'mcp-1',
    dir: '/tmp/ws-1',
    fetchImpl: okFetch,
  })
  assert.deepEqual(bound, { ok: true, workDir: '/tmp/ws-1' })
  assert.deepEqual(seen, [
    ['http://127.0.0.1:18920/webgis/workspace-maps?session=mcp-1', 'POST', { action: 'bind_workdir', dir: '/tmp/ws-1' }],
  ])

  const failFetch = async () => ({
    ok: false,
    status: 400,
    json: async () => ({ ok: false, error: 'Invalid workdir' }),
  })
  const failed = await bindDesktopSessionWorkdir({
    sessionId: 'mcp-1',
    dir: '/',
    fetchImpl: failFetch,
  })
  assert.equal(failed.ok, false)
  assert.match(failed.error ?? '', /Invalid workdir/)
})

test('shouldShowWorkspaceOnboarding respects explicit sessionCwd, preload absence, and prefs state', () => {
  const freshPrefs = {
    version: 1,
    defaultDir: '/Users/alice/DuckMapWorkspace',
    lastWorkspaceDir: null,
    recentWorkspaceDirs: [],
    rememberWorkspace: true,
    onboardingCompleted: false,
    lastWorkspaceDirExists: false,
    needsOnboarding: true,
  }
  const rememberedPrefs = {
    ...freshPrefs,
    lastWorkspaceDir: '/Users/alice/DuckMapWorkspace',
    onboardingCompleted: true,
    lastWorkspaceDirExists: true,
    needsOnboarding: false,
  }
  assert.equal(shouldShowWorkspaceOnboarding({ prefs: null }), false)
  assert.equal(shouldShowWorkspaceOnboarding({ sessionCwd: '/data/proj', prefs: freshPrefs }), false)
  assert.equal(shouldShowWorkspaceOnboarding({ prefs: freshPrefs }), true)
  assert.equal(shouldShowWorkspaceOnboarding({ prefs: rememberedPrefs }), false)
  assert.equal(
    shouldShowWorkspaceOnboarding({ prefs: { ...rememberedPrefs, lastWorkspaceDirExists: false, needsOnboarding: true } }),
    true,
  )
})

test('resolveRendererChromeMode prioritizes URL query override over host IPC state', () => {
  assert.equal(resolveRendererChromeMode(null, ''), 'islands')
  assert.equal(resolveRendererChromeMode({ mode: 'unified' }, ''), 'unified')
  assert.equal(resolveRendererChromeMode({ mode: 'native' }, ''), 'native')
  assert.equal(resolveRendererChromeMode({ mode: 'islands' }, '?chrome=unified'), 'unified')
  assert.equal(resolveRendererChromeMode({ mode: 'islands' }, '?chrome=native&lang=zh'), 'native')
  assert.equal(resolveRendererChromeMode({ mode: 'unified' }, '?chrome=bogus'), 'unified')
})
