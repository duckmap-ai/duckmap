/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * Minimal runtime structural types for Electron APIs used by @duckmap/adapter-desktop.
 * Keeps workspace builds fast and free of binary downloads until packaging (M3),
 * while preserving full type safety on IPC, utilityProcess, tray, and hardening flags.
 */

export interface ElectronWebPreferences {
  preload?: string
  nodeIntegration?: boolean
  contextIsolation?: boolean
  sandbox?: boolean
  webSecurity?: boolean
}

export interface ElectronBrowserWindow {
  loadURL(url: string): Promise<void>
  show(): void
  hide(): void
  focus(): void
  isMinimized(): boolean
  restore(): void
  isDestroyed(): boolean
  on(event: 'close', listener: (event: { preventDefault(): void }) => void): void
  on(event: 'closed', listener: () => void): void
  webContents: {
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'allow' | 'deny' }): void
    on(event: 'will-navigate', listener: (event: { preventDefault(): void }, url: string) => void): void
  }
}

export interface ElectronUtilityProcess {
  readonly pid?: number
  postMessage(message: unknown): void
  kill(): boolean
  on(event: 'message', listener: (message: unknown) => void): void
  on(event: 'exit', listener: (code: number) => void): void
}

export interface ElectronMenuItemTemplate {
  label?: string
  type?: 'normal' | 'separator' | 'checkbox'
  checked?: boolean
  enabled?: boolean
  click?: () => void
}

export interface ElectronTray {
  setToolTip(tip: string): void
  setContextMenu(menu: unknown): void
  on(event: 'click' | 'double-click', listener: () => void): void
  destroy(): void
}

export interface ElectronApp {
  readonly isPackaged: boolean
  getPath(name: 'userData' | 'home'): string
  getVersion(): string
  requestSingleInstanceLock(): boolean
  quit(): void
  whenReady(): Promise<void>
  on(event: 'second-instance', listener: (_event: unknown, argv: string[]) => void): void
  on(event: 'open-file', listener: (event: { preventDefault(): void }, filePath: string) => void): void
  on(event: 'window-all-closed', listener: () => void): void
  on(event: 'before-quit', listener: (event: { preventDefault(): void }) => void): void
  on(event: 'activate', listener: () => void): void
}

export interface ElectronOpenDialogOptions {
  title?: string
  defaultPath?: string
  buttonLabel?: string
  properties?: Array<
    | 'openFile'
    | 'openDirectory'
    | 'multiSelections'
    | 'showHiddenFiles'
    | 'createDirectory'
    | 'promptToCreate'
    | 'noResolveAliases'
    | 'treatPackageAsDirectory'
    | 'dontAddToRecent'
  >
}

export interface ElectronOpenDialogReturnValue {
  canceled: boolean
  filePaths: string[]
}

export interface ElectronModule {
  app: ElectronApp
  dialog: {
    showOpenDialog(
      browserWindowOrOptions: ElectronBrowserWindow | ElectronOpenDialogOptions,
      options?: ElectronOpenDialogOptions,
    ): Promise<ElectronOpenDialogReturnValue>
  }
  BrowserWindow: new (options: {
    width: number
    height: number
    minWidth?: number
    minHeight?: number
    title?: string
    webPreferences?: ElectronWebPreferences
  }) => ElectronBrowserWindow
  Tray: new (iconPath: string) => ElectronTray
  Menu: {
    buildFromTemplate(template: ElectronMenuItemTemplate[]): unknown
  }
  shell: {
    openExternal(url: string): Promise<void>
  }
  ipcMain: {
    handle(channel: string, listener: (_event: unknown, ...args: unknown[]) => unknown): void
  }
  utilityProcess: {
    fork(modulePath: string, args?: string[], options?: { env?: NodeJS.ProcessEnv; serviceName?: string }): ElectronUtilityProcess
  }
  contextBridge: {
    exposeInMainWorld(apiKey: string, api: Record<string, unknown>): void
  }
  ipcRenderer: {
    invoke(channel: string, ...args: unknown[]): Promise<unknown>
  }
}

export interface DesktopParentPort {
  postMessage(message: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}
