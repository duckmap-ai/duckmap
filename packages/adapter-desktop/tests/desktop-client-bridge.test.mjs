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
  createDesktopClientBridge,
  getDesktopPreloadApi,
  isExternalHttpUrl,
  openDesktopExternal,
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
