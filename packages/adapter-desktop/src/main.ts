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
 * - On-demand zero-sudo user-level CLI installer IPC (`~/.local/bin/duckmap` / `%LOCALAPPDATA%\DuckMap\bin\duckmap.cmd`)
 * - Native workspace directory picker and persistent workspace preference IPC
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
  buildDesktopWindowChromeOptions,
  extractSupportedProjectPath,
  getDesktopTitleBarOverlayColors,
  isAllowedWorkbenchUrl,
  resolveCliInstallTarget,
  resolveDesktopChromeMode,
} from './constants.js'
import { installDesktopCli, uninstallDesktopCli } from './cli-installer.js'
import { DesktopDaemonHost } from './daemon-host.js'
import type {
  ElectronBrowserWindow,
  ElectronModule,
  ElectronOpenDialogOptions,
  ElectronTray,
} from './electron-runtime.js'
import { DESKTOP_IPC_CHANNELS } from './preload.js'
import {
  readWorkspacePrefs,
  saveWorkspacePrefs,
  validateWorkspaceDir,
} from './workspace-prefs.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function resolvePackagedPaths(): {
  entryPath: string
  preloadPath: string
  cliScriptPath: string
  mcpCliScriptPath: string
  iconPath: string
  spaDir?: string
} {
  const stagedPreload = join(HERE, 'preload.cjs')
  const stagedCli = join(HERE, 'duckmap-cli.js')
  const stagedMcpCli = join(HERE, 'cli.js')
  const stagedIcon = join(HERE, '..', 'icon.png')
  const stagedSpa = join(HERE, '..', 'spa')
  const unpacked = (p: string): string => p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  const useStaged = existsSync(stagedCli)
  return {
    entryPath: join(HERE, 'daemon-entry.js'),
    preloadPath: existsSync(stagedPreload) ? stagedPreload : join(HERE, 'preload.js'),
    cliScriptPath: unpacked(useStaged ? stagedCli : join(HERE, '..', '..', 'adapter-mcp', 'dist', 'duckmap-cli.js')),
    mcpCliScriptPath: unpacked(useStaged ? stagedMcpCli : join(HERE, '..', '..', 'adapter-mcp', 'dist', 'cli.js')),
    iconPath: unpacked(existsSync(stagedIcon) ? stagedIcon : join(HERE, '..', '..', 'adapter-mcp', 'icon.png')),
    ...(existsSync(stagedSpa) ? { spaDir: unpacked(stagedSpa) } : {}),
  }
}

export async function startDesktopApp(): Promise<void> {
  const electron = (await import('electron' as string)) as ElectronModule
  const { app, BrowserWindow, Tray, Menu, dialog, shell, ipcMain, utilityProcess } = electron

  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  const paths = resolvePackagedPaths()
  const chromeMode = resolveDesktopChromeMode()
  let mainWindow: ElectronBrowserWindow | null = null
  let tray: ElectronTray | null = null
  let quitting = false
  let pendingProjectFile: string | null = extractSupportedProjectPath(process.argv)

  const getChromeState = () => ({
    mode: chromeMode,
    platform: process.platform,
    isFullscreen: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen?.()),
  })

  const emitChromeState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send?.(DESKTOP_IPC_CHANNELS.chromeStateEvent, getChromeState())
    }
  }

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

    const chromeOptions = buildDesktopWindowChromeOptions({
      platform: process.platform,
      mode: chromeMode,
      theme: 'dark',
    })

    const win = new BrowserWindow({
      width: DESKTOP_WINDOW_DEFAULT_WIDTH,
      height: DESKTOP_WINDOW_DEFAULT_HEIGHT,
      minWidth: DESKTOP_WINDOW_MIN_WIDTH,
      minHeight: DESKTOP_WINDOW_MIN_HEIGHT,
      title: DESKTOP_APP_NAME,
      ...chromeOptions,
      webPreferences: {
        preload: paths.preloadPath,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    })

    win.on('enter-full-screen', () => emitChromeState())
    win.on('leave-full-screen', () => emitChromeState())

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

  ipcMain.handle(DESKTOP_IPC_CHANNELS.getInfo, () => {
    const cliTarget = resolveCliInstallTarget()
    const cliWrapperExists = existsSync(cliTarget.wrapperPath)
    const bundledCliReady = existsSync(paths.cliScriptPath) && existsSync(paths.mcpCliScriptPath)
    return {
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      daemon: daemonHost.getStatus(),
      cliTarget,
      cliWrapperPath: cliTarget.wrapperPath,
      cliWrapperExists,
      cliWrapperInPath: cliTarget.inPath,
      desktopRuntime: {
        electronExecPath: process.execPath,
        cliScriptPath: paths.cliScriptPath,
        bundledCliReady,
      },
      chrome: getChromeState(),
    }
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.getChromeState, () => getChromeState())

  ipcMain.handle(DESKTOP_IPC_CHANNELS.setChromeTheme, (_event, rawTheme) => {
    const theme = rawTheme === 'light' ? 'light' : 'dark'
    if (
      chromeMode !== 'native'
      && process.platform !== 'darwin'
      && mainWindow
      && !mainWindow.isDestroyed()
      && typeof mainWindow.setTitleBarOverlay === 'function'
    ) {
      mainWindow.setTitleBarOverlay(getDesktopTitleBarOverlayColors(theme, chromeMode))
    }
    return { ok: true, theme }
  })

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

  ipcMain.handle(DESKTOP_IPC_CHANNELS.getWorkspacePrefs, () => readWorkspacePrefs())

  ipcMain.handle(DESKTOP_IPC_CHANNELS.pickWorkspaceDir, async (_event, rawOpts) => {
    const opts = rawOpts && typeof rawOpts === 'object' ? (rawOpts as { defaultPath?: unknown }) : {}
    const defaultPath =
      typeof opts.defaultPath === 'string' && opts.defaultPath.trim() && existsSync(opts.defaultPath.trim())
        ? opts.defaultPath.trim()
        : undefined
    const dialogOptions: ElectronOpenDialogOptions = {
      title: 'Select DuckMap Workspace Directory',
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory'],
    }
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showOpenDialog(mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || !result.filePaths?.[0]) {
      return { canceled: true }
    }
    const checked = validateWorkspaceDir(result.filePaths[0], { requireExists: true })
    if (!checked.ok) {
      return { canceled: false, error: checked.error }
    }
    return { canceled: false, dir: checked.dir }
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.setWorkspaceDir, async (_event, rawInput) => {
    const input = rawInput && typeof rawInput === 'object'
      ? (rawInput as { dir?: unknown; remember?: unknown })
      : {}
    if (typeof input.dir !== 'string') {
      return { ok: false, error: 'Please provide a workspace directory.' }
    }
    return saveWorkspacePrefs({
      dir: input.dir,
      remember: typeof input.remember === 'boolean' ? input.remember : undefined,
      createIfMissing: true,
    })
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
