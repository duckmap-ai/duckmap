/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * Electron main entrypoint for DuckMap Desktop (thin shell over the shared local daemon):
 * - Single-instance lock
 * - Hardened BrowserWindow (`nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`)
 * - Loopback-only navigation guard (external links open in system browser)
 * - System tray (hide-on-close keeps external MCP/CLI sessions alive)
 * - `.dmap` / `.dmapkg` / `.rgispkg` file association routing
 * - Zero-sudo user-level CLI installer IPC (`~/.local/bin/duckmap` / `%LOCALAPPDATA%\DuckMap\bin\duckmap.cmd`)
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DESKTOP_APP_NAME,
  DESKTOP_WINDOW_DEFAULT_HEIGHT,
  DESKTOP_WINDOW_DEFAULT_WIDTH,
  DESKTOP_WINDOW_MIN_HEIGHT,
  DESKTOP_WINDOW_MIN_WIDTH,
  extractSupportedProjectPath,
  isAllowedWorkbenchUrl,
} from './constants.js'
import { installDesktopCli, uninstallDesktopCli } from './cli-installer.js'
import { DesktopDaemonHost } from './daemon-host.js'
import type { ElectronBrowserWindow, ElectronModule, ElectronTray } from './electron-runtime.js'
import { DESKTOP_IPC_CHANNELS } from './preload.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function resolvePackagedPaths(): {
  entryPath: string
  preloadPath: string
  cliScriptPath: string
  iconPath: string
  spaDir?: string
} {
  const stagedPreload = join(HERE, 'preload.cjs')
  const stagedCli = join(HERE, 'duckmap-cli.js')
  const stagedIcon = join(HERE, '..', 'icon.png')
  const stagedSpa = join(HERE, '..', 'spa')
  const unpacked = (p: string): string => p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  const useStaged = existsSync(stagedCli)
  return {
    entryPath: join(HERE, 'daemon-entry.js'),
    preloadPath: existsSync(stagedPreload) ? stagedPreload : join(HERE, 'preload.js'),
    cliScriptPath: unpacked(useStaged ? stagedCli : join(HERE, '..', '..', 'adapter-mcp', 'dist', 'duckmap-cli.js')),
    iconPath: unpacked(existsSync(stagedIcon) ? stagedIcon : join(HERE, '..', '..', 'adapter-mcp', 'icon.png')),
    ...(existsSync(stagedSpa) ? { spaDir: unpacked(stagedSpa) } : {}),
  }
}

export async function startDesktopApp(): Promise<void> {
  const electron = (await import('electron' as string)) as ElectronModule
  const { app, BrowserWindow, Tray, Menu, shell, ipcMain, utilityProcess } = electron

  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  const paths = resolvePackagedPaths()
  let mainWindow: ElectronBrowserWindow | null = null
  let tray: ElectronTray | null = null
  let quitting = false
  let pendingProjectFile: string | null = extractSupportedProjectPath(process.argv)

  const daemonHost = new DesktopDaemonHost({
    expectedVersion: app.getVersion(),
    entryPath: paths.entryPath,
    spaDir: paths.spaDir,
    forkProcess: (entryPath, env) => utilityProcess.fork(entryPath, [], { env, serviceName: 'DuckMap Daemon' }),
  })

  const buildWorkbenchUrl = (baseUrl: string, projectFile?: string | null): string => {
    const u = new URL(baseUrl)
    if (projectFile) {
      u.searchParams.set('cwd', dirname(projectFile))
    }
    return u.toString()
  }

  const createOrFocusWindow = async (projectFile?: string | null): Promise<void> => {
    const status = await daemonHost.ensureStarted()
    const targetUrl = buildWorkbenchUrl(status.url, projectFile)

    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      if (projectFile) await mainWindow.loadURL(targetUrl)
      mainWindow.show()
      mainWindow.focus()
      return
    }

    const win = new BrowserWindow({
      width: DESKTOP_WINDOW_DEFAULT_WIDTH,
      height: DESKTOP_WINDOW_DEFAULT_HEIGHT,
      minWidth: DESKTOP_WINDOW_MIN_WIDTH,
      minHeight: DESKTOP_WINDOW_MIN_HEIGHT,
      title: DESKTOP_APP_NAME,
      webPreferences: {
        preload: paths.preloadPath,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    })

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (!isAllowedWorkbenchUrl(url, status.port)) {
        void shell.openExternal(url)
      }
      return { action: 'deny' }
    })

    win.webContents.on('will-navigate', (event, url) => {
      if (!isAllowedWorkbenchUrl(url, status.port)) {
        event.preventDefault()
        void shell.openExternal(url)
      }
    })

    win.on('close', (event) => {
      if (!quitting && tray) {
        event.preventDefault()
        win.hide()
      }
    })

    win.on('closed', () => {
      mainWindow = null
    })

    mainWindow = win
    await win.loadURL(targetUrl)
  }

  app.on('open-file', (event, filePath) => {
    event.preventDefault()
    if (extractSupportedProjectPath([filePath])) {
      pendingProjectFile = filePath
      if (mainWindow) void createOrFocusWindow(filePath)
    }
  })

  app.on('second-instance', (_event, argv) => {
    const file = extractSupportedProjectPath(argv)
    void createOrFocusWindow(file)
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.getInfo, () => ({
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    daemon: daemonHost.getStatus(),
  }))

  ipcMain.handle(DESKTOP_IPC_CHANNELS.installCli, () =>
    installDesktopCli({
      electronBinaryPath: process.execPath,
      cliScriptPath: paths.cliScriptPath,
    }),
  )

  ipcMain.handle(DESKTOP_IPC_CHANNELS.uninstallCli, () => uninstallDesktopCli())

  ipcMain.handle(DESKTOP_IPC_CHANNELS.openExternal, (_event, rawUrl) => {
    if (typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl)) {
      return shell.openExternal(rawUrl)
    }
    return undefined
  })

  app.on('before-quit', () => {
    quitting = true
    void daemonHost.stop()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && quitting) {
      app.quit()
    }
  })

  app.on('activate', () => {
    void createOrFocusWindow()
  })

  await app.whenReady()
  await createOrFocusWindow(pendingProjectFile)
  pendingProjectFile = null

  if (existsSync(paths.iconPath)) {
    tray = new Tray(paths.iconPath)
    tray.setToolTip(DESKTOP_APP_NAME)
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open DuckMap', click: () => { void createOrFocusWindow() } },
        {
          label: 'Install duckmap CLI',
          click: () => {
            void installDesktopCli({
              electronBinaryPath: process.execPath,
              cliScriptPath: paths.cliScriptPath,
            })
          },
        },
        { type: 'separator' },
        {
          label: 'Quit DuckMap',
          click: () => {
            quitting = true
            app.quit()
          },
        },
      ]),
    )
    tray.on('click', () => { void createOrFocusWindow() })
    tray.on('double-click', () => { void createOrFocusWindow() })
  }
}

const electronProcessType = (process as NodeJS.Process & { type?: string }).type
if (typeof process !== 'undefined' && process.versions?.electron && electronProcessType === 'browser') {
  void startDesktopApp()
}
