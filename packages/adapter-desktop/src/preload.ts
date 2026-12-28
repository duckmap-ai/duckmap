/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * Hardened Electron preload bridge exposing only a narrow, explicit desktop API.
 */
import type { ElectronModule } from './electron-runtime.js'

export const DESKTOP_IPC_CHANNELS = {
  getInfo: 'duckmap:desktop:get-info',
  installCli: 'duckmap:desktop:install-cli',
  uninstallCli: 'duckmap:desktop:uninstall-cli',
  openExternal: 'duckmap:desktop:open-external',
} as const

export async function installDesktopPreload(): Promise<void> {
  const { contextBridge, ipcRenderer } = (await import('electron' as string)) as ElectronModule
  contextBridge.exposeInMainWorld('duckmapDesktop', {
    getInfo: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.getInfo),
    installCli: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.installCli),
    uninstallCli: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.uninstallCli),
    openExternal: (url: string) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.openExternal, url),
  })
}

const electronProcessType = (process as NodeJS.Process & { type?: string }).type
if (typeof process !== 'undefined' && electronProcessType === 'renderer') {
  void installDesktopPreload()
}
