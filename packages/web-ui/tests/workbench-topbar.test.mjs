/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const SRC = new URL('../src/', import.meta.url)
const read = (rel) => readFileSync(resolve(SRC.pathname, rel), 'utf8')

const workbench = read('workbench/DuckMapWorkbench.tsx')
const layerPanel = read('LayerPanel.tsx')
const mapView = read('MapView.tsx')
const compareView = read('CompareView.tsx')
const configCard = read('WebgisConfigCard.tsx')
const dshWorkbench = read('workbench/DshGisWorkbench.tsx')
const dshConfigCard = readFileSync(resolve(SRC.pathname, '../../adapter-dsh/src/client/DshConfigCard.tsx'), 'utf8')
const desktopWorkbench = readFileSync(resolve(SRC.pathname, '../../adapter-desktop/src/client/DesktopWorkbench.tsx'), 'utf8')
const surfaceProfile = read('bridge/surface-profile.ts')
const css = read('webgis.module.css')

test('workbench topbar hosts the map-level menu slot and removes new-canvas / language / theme buttons', () => {
  assert.match(workbench, /WorkbenchTopbarSlotTarget/)
  assert.match(workbench, /data-workbench-map-menu-slot/)
  assert.doesNotMatch(workbench, /newBlankCanvas|handleCreateBlankCanvas|creatingBlank/)
  assert.doesNotMatch(mapView, /sessionMismatchNewBlank|newBlankCanvas/)
  assert.doesNotMatch(workbench, /workbench\.switchLang|workbench\.themeLight|workbench\.themeDark/)
})

test('LayerPanel portals map-level controls into the workbench topbar and keeps layer head compact', () => {
  assert.match(layerPanel, /import \{ createPortal \} from 'react-dom'/)
  assert.match(layerPanel, /useWorkbenchTopbarSlot\(\)/)
  assert.match(layerPanel, /createPortal\(mapMenuControls, topbarMenuSlot\)/)
  assert.match(layerPanel, /styles\.layerPanelHeadTitle/)
  assert.match(layerPanel, /styles\.mapMenuFallbackCard/)
})

test('language and appearance switches live in the workbench settings card', () => {
  assert.match(configCard, /onLocaleChange\?:/)
  assert.match(configCard, /onThemeChange\?:/)
  assert.match(configCard, /settings\.languageLabel/)
  assert.match(configCard, /settings\.appearanceLabel/)
  assert.match(workbench, /onLocaleChange=\{handleLocalePreference\}/)
  assert.match(workbench, /onThemeChange=\{handleThemePreference\}/)
})

test('DSH host-plugin surfaces show the workbench topbar by default', () => {
  assert.match(surfaceProfile, /const showTopBar = topbarParam !== null[\s\S]*?: true/)
  assert.match(workbench, /useSurfaceProfile\(hostKind, hostKind === 'dsh' \? true : showTopBar\)/)
  assert.match(workbench, /const renderTopBar = \(hostKind === 'dsh' \|\| showTopBar\) && surface\.showTopBar/)
})

test('topbar connection pill only appears for reconnecting / disconnected states', () => {
  assert.match(workbench, /const showConnStatus = connectionState !== 'connected'/)
  assert.match(workbench, /\{showConnStatus && \(/)
  assert.match(workbench, /data-connection-state=\{connectionState\}/)
})

test('minimal borderless topbar keeps brand wordmark, faint separator and ghost tool buttons', () => {
  assert.match(workbench, /workbench\.brand/)
  assert.match(workbench, /styles\.workbenchBrandSep/)
  assert.match(workbench, /styles\.workbenchGhostBtn/)
  assert.match(workbench, /styles\.workbenchIconBtn/)
  // 常态（Agent 联动）隐藏会话按钮，仅手动画布时显示琥珀色按钮 / Session button hidden in the steady Agent-linked state
  assert.match(workbench, /sessionManaged && !isActiveAgentSession &&/)
  assert.match(workbench, /styles\.workbenchSessionBtnLabel/)
  // 顶栏高度 44px / 紧凑 34px，菜单组无边框 / 44px header, 34px compact, borderless menu group
  assert.match(css, /\.workbenchHeader \{[^}]*height: 44px;/)
  assert.match(css, /\.workbenchHeaderCompact \{[^}]*height: 34px;/)
  assert.match(css, /\.mapMenuGroup \{[^}]*border: 0;[^}]*background: transparent;/)
})

test('map menu order is Add → SQL/Analysis → Compare → Export → Plugins with direct SQL toggle', () => {
  const order = ['add', 'sql', 'compare', 'export', 'plugins'].map((action) => {
    const idx = layerPanel.indexOf(`data-map-menu-action="${action}"`)
    assert.ok(idx >= 0, `missing data-map-menu-action="${action}"`)
    return idx
  })
  for (let i = 1; i < order.length; i++) assert.ok(order[i] > order[i - 1], 'map menu actions out of order')
  assert.match(layerPanel, /data-map-menu-action="sql"[\s\S]*?aria-pressed=\{Boolean\(props\.sqlStudioOpen\)\}/)
  assert.match(layerPanel, /if \(props\.sqlStudioOpen\) props\.onCloseSqlStudio\?\.\(\)/)
  assert.match(layerPanel, /data-map-menu-action="compare"[\s\S]*?aria-pressed=\{Boolean\(props\.compareActive\)\}/)
  assert.match(layerPanel, /if \(props\.compareActive\) props\.onExitCompare\?\.\(\)/)
  assert.match(layerPanel, /if \(!hasPluginMenuItems\) \{\s*clickIfNotDragged\(\(\) => \{\s*closeHeaderMenus\(\)\s*props\.onOpenPluginCenter\?\.\(\)/)
  // 不再有独立快速导出图标按钮，已并入导出菜单 / Standalone quick-export icon removed and folded into Export menu
  assert.match(layerPanel, /layerPanelMenuExtensions\.length === 0/)
  assert.match(layerPanel, /const hasPluginMenuItems = visiblePluginMenuItems\.length > 0/)
  assert.match(layerPanel, /styles\.layerMenuRowLabel/)
  // 保存态：saved 使用安静灰字 + 绿点 / saved state uses quiet gray text + green dot
  assert.match(layerPanel, /const isQuietSaveState = autoSaveStatus === 'saved' \|\| autoSaveStatus === 'saving'/)
  assert.match(layerPanel, /styles\.autoSaveQuiet/)
  assert.match(css, /\.autoSaveQuiet \{[^}]*border: 0;[^}]*background: transparent;/)
})

test('compare collapses layers on entering and restores on exit, with compact single-line banner', () => {
  assert.match(mapView, /const layerOpenBeforeCompareRef = useRef\(false\)/)
  assert.match(mapView, /layerOpenBeforeCompareRef\.current = layerPanelOpen/)
  assert.match(mapView, /if \(layerPanelOpen\) setLayerCollapseSeq\(\(n\) => n \+ 1\)/)
  assert.match(mapView, /const restoreLayersAfterCompare = \(\): void => \{[\s\S]*?setLayerExpandSeq\(\(n\) => n \+ 1\)/)
  assert.match(mapView, /layerPanelOpen=\{layerPanelOpen\}/)
  assert.match(mapView, /expandRequestSeq=\{layerExpandSeq\}/)
  assert.match(mapView, /sqlStudioOpen=\{sqlStudioMode === 'half' \|\| sqlStudioMode === 'full'\}/)
  assert.match(layerPanel, /expandRequestSeq\?: number/)
  assert.match(layerPanel, /const seq = props\.expandRequestSeq \?\? 0/)
  assert.match(layerPanel, /styles\.layerCompareBannerText/)
  assert.match(layerPanel, /styles\.layerCompareBannerLink/)
  assert.match(layerPanel, /props\.onOpenCompare\?\.\(\)/)
  assert.match(css, /\.layerCompareBanner \{[^}]*display: flex;[^}]*justify-content: space-between;/)
})

test('compare controls move to corner badges + bottom floating dock without native select or top bar', () => {
  assert.doesNotMatch(compareView, /styles\.compareTopBar/)
  assert.doesNotMatch(compareView, /styles\.compareBaseMapSelect/)
  assert.match(compareView, /styles\.compareBadge\b/)
  assert.match(compareView, /data-compare-badge=\{side\}/)
  assert.match(compareView, /data-layer-open=\{isLeft \? \(layerPanelOpen \? 'true' : 'false'\) : undefined\}/)
  assert.match(compareView, /data-compare-basemap-btn=\{side\}/)
  assert.match(compareView, /data-compare-dock=""/)
  assert.match(compareView, /data-compare-dock-action="layers"/)
  assert.match(compareView, /aria-pressed=\{showBasemap\}[\s\S]*?data-compare-dock-action="basemap"/)
  assert.match(compareView, /aria-pressed=\{syncView\}[\s\S]*?data-compare-dock-action="sync"/)
  assert.match(compareView, /data-compare-dock-action="export"/)
  assert.match(compareView, /data-compare-dock-action="done"[\s\S]*?t\('compare\.done'\)/)
  assert.match(compareView, /onDoubleClick=\{onDividerDoubleClick\}/)
  assert.match(compareView, /const resetSplitTo50 = \(\): void => \{[\s\S]*?setSplitPct\(50\)/)
  assert.match(compareView, /styles\.compareSplitReadout/)
  assert.match(compareView, /styles\.compareHandleChevron/)
  // 移除旧 checkbox 与独立重置按钮 / Old checkboxes and visible Reset button removed
  assert.doesNotMatch(compareView, /<input[^>]*type="checkbox"/)
  const dockCss = /\.compareDock \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(dockCss, /left: 50%;/)
  assert.match(dockCss, /bottom: 18px;/)
  assert.match(dockCss, /height: 40px;/)
  assert.match(css, /\.compareBadgeLeft \{[^}]*left: 224px;/)
  assert.match(css, /\.compareBadgeLeft\[data-layer-open="true"\] \{[^}]*left: 358px;/)
  assert.match(css, /\.compareCrsWarn \{[^}]*top: calc\(var\(--dm-map-top-inset, 0px\) \+ 56px\);/)
  // 保留旧导出守卫测试依赖的 .compareBarBtn:disabled / Keep legacy selector required by export hardening test
  assert.match(css, /\.compareBarBtn:disabled\s*\{/)
})

test('map-panel extensions expose minimized/onMinimize host contract and restore pill stack', () => {
  const bridgeTypes = read('bridge/types.ts')
  const dictionary = read('i18n/dictionary.ts')
  assert.match(bridgeTypes, /minimized\?: boolean/)
  assert.match(bridgeTypes, /onMinimize\?: \(\) => void/)
  // MapView forwards host minimize state + handler to the active extension component
  assert.match(mapView, /minimized=\{Boolean\(extensionPanel\.minimized\)\}/)
  assert.match(mapView, /onMinimize=\{\(\) => setExtensionPanel\(\(prev\) => \(prev \? \{ \.\.\.prev, minimized: true \} : prev\)\)\}/)
  // Opening a panel/plugin entry resets minimized state and records a localized label
  assert.match(mapView, /minimized: false,\s*label: ext\?\.label \?\? ext\?\.title/)
  assert.match(mapView, /minimized: false,\s*label: resolvePluginText\(entry\.label, t\('meta\.lang'\) !== 'en', entry\.id\)/)
  // Unified collapsed pill stack renders the generic extension restore pill
  assert.match(mapView, /extensionPanel\?\.minimized === true && activeExtensionPanel !== null/)
  assert.match(mapView, /data-extension-restore-pill=\{extensionPanel\.id\}/)
  assert.match(mapView, /setExtensionPanel\(\(prev\) => \(prev \? \{ \.\.\.prev, minimized: false \} : prev\)\)/)
  assert.match(mapView, /styles\.iframeCollapsedPill\} \$\{styles\.collapsedPillItem\}/)
  assert.match(dictionary, /'plugins\.expandPanelTip': '展开 \{name\}'/)
  assert.match(dictionary, /'plugins\.expandPanelTip': 'Expand \{name\}'/)
})

test('three-host agent entry matrix: Desktop topbar-primary, MCP settings-low-freq, DSH strictly zero-reference', () => {
  // DuckMapWorkbench derives placement via resolveAgentEntryPlacement using client hostKind + /webgis/health serverHostKind
  assert.match(workbench, /import \{ resolveAgentEntryPlacement \} from '\.\.\/agent-entry-policy\.js'/)
  assert.match(workbench, /resolveAgentEntryPlacement\(\{[\s\S]*?clientHostKind: hostKind,[\s\S]*?serverHostKind,[\s\S]*?sessionManaged,/)
  assert.match(workbench, /\/webgis\/health/)
  assert.match(workbench, /\/webgis\/agents\/status/)

  // Topbar button is gated strictly on agentEntryPlacement === 'topbar-primary' (MCP/standalone topbar cleared)
  assert.match(workbench, /\{agentEntryPlacement === 'topbar-primary' && \(/)
  assert.match(workbench, /data-workbench-agent-btn=""/)
  assert.match(workbench, /data-agent-empty=\{connectedAgentCount === 0 \? 'true' : 'false'\}/)
  assert.doesNotMatch(workbench, /workbench\.cliAi/)

  // Settings drawer low-frequency entry is only wired for settings-low-freq and gated on isDrawer && hostKind !== 'dsh'
  assert.match(workbench, /onOpenAgentConsole=\{agentEntryPlacement === 'settings-low-freq'/)
  assert.match(workbench, /\{agentEntryPlacement !== 'hidden' && cliAiOpen && \(/)
  assert.match(configCard, /isDrawer && onOpenAgentConsole && hostKind !== 'dsh'/)
  assert.match(configCard, /data-settings-agent-entry=""/)

  // DSH zero-pollution: WebgisConfigCard, DshConfigCard, and DshGisWorkbench NEVER import CliAiDialog / AgentConsoleDialog
  assert.doesNotMatch(configCard, /CliAiDialog|AgentConsoleDialog|cli-ai-content/)
  assert.doesNotMatch(dshConfigCard, /CliAiDialog|AgentConsoleDialog|onOpenAgentConsole/)
  assert.doesNotMatch(dshWorkbench, /CliAiDialog|AgentConsoleDialog|agent-entry-policy|\/webgis\/agents\/status/)

  // DesktopWorkbench forwards workspace switcher, on-demand CLI installer, and preload CLI runtime override
  assert.match(desktopWorkbench, /desktopCliOverride=\{desktopCliOverride\}/)
  assert.match(desktopWorkbench, /onSwitchWorkspace=\{handleSwitchWorkspace\}/)
  assert.match(desktopWorkbench, /onInstallDesktopCli=\{handleInstallDesktopCli\}/)
})
