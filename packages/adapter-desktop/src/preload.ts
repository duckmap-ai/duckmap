/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * Hardened Electron preload bridge exposing only a narrow, explicit desktop API.
 * Bundled by `scripts/pack-desktop.mjs` directly into `dist/preload.cjs` (single source of truth).
 */
import type { ElectronModule } from './electron-runtime.js'

declare const require: ((id: string) => unknown) | undefined

export const DESKTOP_IPC_CHANNELS = {
  getInfo: 'duckmap:desktop:get-info',
  installCli: 'duckmap:desktop:install-cli',
  uninstallCli: 'duckmap:desktop:uninstall-cli',
  openExternal: 'duckmap:desktop:open-external',
  getWorkspacePrefs: 'duckmap:desktop:get-workspace-prefs',
  pickWorkspaceDir: 'duckmap:desktop:pick-workspace-dir',
  setWorkspaceDir: 'duckmap:desktop:set-workspace-dir',
  getChromeState: 'duckmap:desktop:get-chrome-state',
  setChromeTheme: 'duckmap:desktop:set-chrome-theme',
  chromeStateEvent: 'duckmap:desktop:chrome-state',
} as const

export function createDesktopPreloadApi(ipcRenderer: ElectronModule['ipcRenderer']) {
  return {
    getInfo: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.getInfo),
    installCli: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.installCli),
    uninstallCli: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.uninstallCli),
    openExternal: (url: string) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.openExternal, url),
    getWorkspacePrefs: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.getWorkspacePrefs),
    pickWorkspaceDir: (opts?: { defaultPath?: string }) =>
      ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.pickWorkspaceDir, opts),
    setWorkspaceDir: (input: { dir: string; remember?: boolean }) =>
      ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.setWorkspaceDir, input),
    getChromeState: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.getChromeState),
    setChromeTheme: (theme: 'dark' | 'light') =>
      ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.setChromeTheme, theme),
    onChromeStateChange: (listener: (state: unknown) => void): (() => void) => {
      if (typeof ipcRenderer.on !== 'function') return () => {}
      const handler = (_event: unknown, payload: unknown) => listener(payload)
      ipcRenderer.on(DESKTOP_IPC_CHANNELS.chromeStateEvent, handler)
      return () => {
        ipcRenderer.removeListener?.(DESKTOP_IPC_CHANNELS.chromeStateEvent, handler)
      }
    },
  }
}

export function installDesktopPreloadSync(
  electron: Pick<ElectronModule, 'contextBridge' | 'ipcRenderer'>,
): void {
  electron.contextBridge.exposeInMainWorld(
    'duckmapDesktop',
    createDesktopPreloadApi(electron.ipcRenderer),
  )
}

export async function installDesktopPreload(): Promise<void> {
  const electron = (await import('electron' as string)) as ElectronModule
  installDesktopPreloadSync(electron)
}

const electronProcessType = (process as NodeJS.Process & { type?: string }).type
if (typeof process !== 'undefined' && electronProcessType === 'renderer') {
  if (typeof require === 'function') {
    installDesktopPreloadSync(require('electron') as ElectronModule)
  } else {
    void installDesktopPreload()
  }
}
