/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 5 步快速上手向导（Quick Start Tutor）：
 * - 顶栏入口按钮（环形进度、1/5 … 5/5、完成态）；
 * - 地图右上浮层向导面板（步骤切换、上一步/下一步、重置、不再自动展开）；
 * - 每步提供真实可执行的引导动作（示例数据上图、AI 指令预填、打开 SQL Console、应用配色、自动保存）。
 */
import { apiFetch } from './api-client.js'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { defaultVisualStyle } from '@duckmap/shared/map-style-presets'
import type { LayerSummary } from './gis-types.js'
import { prefillComposerDraft } from './composer-prefill.js'
import { showFileEntryToast } from './file-entry.js'
import { postLayerAction } from './layers-rev.js'
import { copyTextToClipboard } from './messages/messages-api.js'
import { sessionUrl } from './sessionUrl.js'
import type { WebgisKey, WebgisT } from './i18n/keys.js'
import {
  TUTOR_CITY_IDS,
  TUTOR_SAMPLE_CITIES,
  buildTutorSampleFeatureCollection,
  computeTutorSampleBbox,
  defaultTutorCityForLocale,
  type TutorCityId,
} from './quick-start-samples.js'
import { uiLocale } from './ui-locale.js'
import styles from './QuickStartTutor.module.css'
import { useWorkbenchTutorSlot } from './workbench/topbar-slot.js'

const TOTAL_STEPS = 5
const RING_CIRC = 2 * Math.PI * 6.5
const TUTOR_PROGRESS_KEY = 'duckmap.quickStart.v1'
const TUTOR_SAMPLE_KEY_PREFIX = 'duckmap.quickStart.sample.'

/** 设置抽屉「打开向导 / 重新查看」触发向导浮层的事件名。 / Event name dispatched from Settings to open the tutor overlay. */
export const TUTOR_OPEN_EVENT = 'duckmap:open-quick-start-tutor'
/** 向导进度变更事件名（供设置抽屉等外部界面同步进度显示）。 / Event name broadcast when tutor progress changes. */
export const TUTOR_PROGRESS_EVENT = 'duckmap:quick-start-tutor-progress'

export interface QuickStartTutorSummary {
  completedCount: number
  totalSteps: number
  allDone: boolean
  /** 顶栏入口是否已隐藏（全部完成或用户勾选「不再显示」）。 / Whether the topbar entry is hidden (all steps done or the user chose "Don't show again"). */
  hiddenFromTopbar: boolean
}

/** 读取当前 5 步向导进度摘要（无存储或异常时回退为 0/5）。 / Read the current 5-step tutor progress summary (falls back to 0/5). */
export function readQuickStartTutorSummary(): QuickStartTutorSummary {
  const progress = readProgress()
  const completed = progress.completed
  const allDone = completed.length === TOTAL_STEPS
  return {
    completedCount: completed.length,
    totalSteps: TOTAL_STEPS,
    allDone,
    hiddenFromTopbar: allDone || progress.dontAutoOpen,
  }
}

type PaletteKey = 'cyan' | 'gold' | 'coral'
const PALETTE_KEYS: readonly PaletteKey[] = ['cyan', 'gold', 'coral']
const PALETTES: Record<PaletteKey, readonly string[]> = {
  cyan: ['#0f3b3b', '#126461', '#1a9a92', '#2ed3c6', '#9ff3ec'],
  gold: ['#4a3208', '#835a0f', '#c78817', '#ffc83d', '#ffe8a3'],
  coral: ['#2c2f59', '#5d3e72', '#a84764', '#e86a58', '#ffc83d'],
}
const PALETTE_LABEL_KEYS: Record<PaletteKey, WebgisKey> = {
  cyan: 'tutor.palette.cyan',
  gold: 'tutor.palette.gold',
  coral: 'tutor.palette.coral',
}

/** 第 4 步换色目标：跳过瓦片/栅格等不可换色底图，优先可见矢量图层，再退回任意非 3D Tiles 图层或首个图层 / Pick a palette target: prefer visible vector layers, skipping tile/raster layers, then fall back to any non-tile3d layer or the first layer. */
function pickPaletteTargetLayer(list: readonly LayerSummary[]): LayerSummary | null {
  if (list.length === 0) return null
  const isNonStylableBase = (layer: LayerSummary): boolean =>
    layer.mode === 'tile' || layer.mode === 'tile3d' || layer.mode === 'raster'
    || Boolean(layer.tile3d || layer.raster || layer.tile)
  const vectorLayers = list.filter((layer) => !isNonStylableBase(layer))
  const visibleVector = vectorLayers.find((layer) => layer.visible)
  if (visibleVector) return visibleVector
  if (vectorLayers.length > 0) return vectorLayers[0]!
  const nonTile3D = list.find((layer) => layer.mode !== 'tile3d' && !layer.tile3d)
  return nonTile3D ?? list[0] ?? null
}

const SAMPLE_SQL = `SELECT 'grid_' || i AS cell_id,
       (i * 3) % 7 + 1 AS stores
FROM range(1, 16) AS t(i)
ORDER BY stores DESC;`

interface TutorStepDef {
  kicker: WebgisKey
  where: WebgisKey
  title: WebgisKey
  desc: WebgisKey
  action: WebgisKey
  doneAction: WebgisKey
  tip: WebgisKey
  toast: WebgisKey
}

const STEP_DEFS: readonly TutorStepDef[] = [
  {
    kicker: 'tutor.step1.kicker',
    where: 'tutor.step1.where',
    title: 'tutor.step1.title',
    desc: 'tutor.step1.desc',
    action: 'tutor.step1.action',
    doneAction: 'tutor.step1.doneAction',
    tip: 'tutor.step1.tip',
    toast: 'tutor.step1.toast',
  },
  {
    kicker: 'tutor.step2.kicker',
    where: 'tutor.step2.where',
    title: 'tutor.step2.title',
    desc: 'tutor.step2.desc',
    action: 'tutor.step2.action',
    doneAction: 'tutor.step2.doneAction',
    tip: 'tutor.step2.tip',
    toast: 'tutor.step2.toast',
  },
  {
    kicker: 'tutor.step3.kicker',
    where: 'tutor.step3.where',
    title: 'tutor.step3.title',
    desc: 'tutor.step3.desc',
    action: 'tutor.step3.action',
    doneAction: 'tutor.step3.doneAction',
    tip: 'tutor.step3.tip',
    toast: 'tutor.step3.toast',
  },
  {
    kicker: 'tutor.step4.kicker',
    where: 'tutor.step4.where',
    title: 'tutor.step4.title',
    desc: 'tutor.step4.desc',
    action: 'tutor.step4.action',
    doneAction: 'tutor.step4.doneAction',
    tip: 'tutor.step4.tip',
    toast: 'tutor.step4.toast',
  },
  {
    kicker: 'tutor.step5.kicker',
    where: 'tutor.step5.where',
    title: 'tutor.step5.title',
    desc: 'tutor.step5.desc',
    action: 'tutor.step5.action',
    doneAction: 'tutor.step5.doneAction',
    tip: 'tutor.step5.tip',
    toast: 'tutor.step5.toast',
  },
]

interface TutorProgress {
  completed: number[]
  dontAutoOpen: boolean
}

function readProgress(): TutorProgress {
  try {
    if (typeof window === 'undefined') return { completed: [], dontAutoOpen: false }
    const raw = window.localStorage.getItem(TUTOR_PROGRESS_KEY)
    if (!raw) return { completed: [], dontAutoOpen: false }
    const parsed = JSON.parse(raw) as { completed?: unknown; dontAutoOpen?: unknown }
    const completed = Array.isArray(parsed.completed)
      ? parsed.completed.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < TOTAL_STEPS)
      : []
    return {
      completed: [...new Set(completed)].sort((a, b) => a - b),
      dontAutoOpen: parsed.dontAutoOpen === true,
    }
  } catch {
    return { completed: [], dontAutoOpen: false }
  }
}

function writeProgress(progress: TutorProgress): void {
  try {
    window.localStorage.setItem(TUTOR_PROGRESS_KEY, JSON.stringify(progress))
  } catch { /* ignore storage failures */ }
}

function sampleStorageKey(sessionId?: string): string {
  return `${TUTOR_SAMPLE_KEY_PREFIX}${sessionId?.trim() || 'anon'}`
}

/** 每座城市已载入的示例图层 id（按城市记录，支持连续载入多座城市）。 / Loaded sample layer ids per city (supports loading multiple cities). */
type LoadedCityLayers = Partial<Record<TutorCityId, string>>

function isTutorCityId(value: unknown): value is TutorCityId {
  return typeof value === 'string' && (TUTOR_CITY_IDS as readonly string[]).includes(value)
}

function readLoadedCityLayers(sessionId?: string): LoadedCityLayers {
  try {
    const raw = window.sessionStorage.getItem(sampleStorageKey(sessionId))
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    // 兼容旧版纯字符串图层 id：安全忽略，不迁移 / Ignore legacy plain-string layer id from older sessions
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const result: LoadedCityLayers = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isTutorCityId(key) && typeof value === 'string' && value.trim()) result[key] = value
    }
    return result
  } catch {
    return {}
  }
}

function writeLoadedCityLayers(sessionId: string | undefined, layers: LoadedCityLayers): void {
  try {
    window.sessionStorage.setItem(sampleStorageKey(sessionId), JSON.stringify(layers))
  } catch { /* ignore storage failures */ }
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export interface QuickStartTutorProps {
  sessionId?: string
  sessionCwd?: string
  layers: LayerSummary[]
  mapWidth?: number
  t: WebgisT
  onOpenSqlStudio?: (opts?: { sql?: string }) => void
  onRefreshState?: () => void
  onFitBbox?: (bbox: [number, number, number, number]) => void
}

export function QuickStartTutor({
  sessionId,
  sessionCwd,
  layers,
  mapWidth = 1200,
  t,
  onOpenSqlStudio,
  onRefreshState,
  onFitBbox,
}: QuickStartTutorProps): JSX.Element {
  const tutorSlot = useWorkbenchTutorSlot()
  const [initial] = useState(readProgress)
  const [completed, setCompleted] = useState<Set<number>>(() => new Set(initial.completed))
  const [dontAutoOpen, setDontAutoOpen] = useState(initial.dontAutoOpen)
  const [open, setOpen] = useState(() => !initial.dontAutoOpen && initial.completed.length < TOTAL_STEPS)
  const [pulseNav, setPulseNav] = useState(false)
  const [step, setStep] = useState(0)
  const [palette, setPalette] = useState<PaletteKey>('cyan')
  const [busy, setBusy] = useState(false)
  const [copiedPrompt, setCopiedPrompt] = useState(false)
  const [selectedCity, setSelectedCity] = useState<TutorCityId>(() => defaultTutorCityForLocale(uiLocale()))
  const [loadedLayers, setLoadedLayers] = useState<LoadedCityLayers>(() => readLoadedCityLayers(sessionId))
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    writeProgress({ completed: [...completed].sort((a, b) => a - b), dontAutoOpen })
  }, [completed, dontAutoOpen])

  // 进度或「不再显示」状态变更时向外部界面（如设置抽屉）广播摘要 / Broadcast progress summary whenever completed steps or the hide-from-topbar preference change
  useEffect(() => {
    if (typeof window === 'undefined') return
    const allDone = completed.size === TOTAL_STEPS
    const detail: QuickStartTutorSummary = {
      completedCount: completed.size,
      totalSteps: TOTAL_STEPS,
      allDone,
      hiddenFromTopbar: allDone || dontAutoOpen,
    }
    window.dispatchEvent(new CustomEvent<QuickStartTutorSummary>(TUTOR_PROGRESS_EVENT, { detail }))
  }, [completed, dontAutoOpen])

  // 设置抽屉点击「打开向导 / 重新查看」时仅弹出向导浮层，不修改 dontAutoOpen（不恢复顶栏常驻）
  // Settings "Open tutor / Review" only opens the overlay and never mutates dontAutoOpen, so the topbar entry stays hidden
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOpenRequest = (): void => {
      setOpen(true)
      setPulseNav(false)
    }
    window.addEventListener(TUTOR_OPEN_EVENT, onOpenRequest)
    return () => window.removeEventListener(TUTOR_OPEN_EVENT, onOpenRequest)
  }, [])

  useEffect(() => {
    setStep(0)
    setLoadedLayers(readLoadedCityLayers(sessionId))
  }, [sessionId])

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
  }, [])

  const selectedCityLabel = t(TUTOR_SAMPLE_CITIES[selectedCity].labelKey)
  const selectedCityCount = TUTOR_SAMPLE_CITIES[selectedCity].stores.length

  const sampleLayerNameFor = useCallback(
    (cityId: TutorCityId): string =>
      t('tutor.sampleLayerName', { city: t(TUTOR_SAMPLE_CITIES[cityId].labelKey) }),
    [t],
  )

  const findCitySampleLayer = useCallback(
    (cityId: TutorCityId): LayerSummary | null => {
      const recordedId = loadedLayers[cityId]
      if (recordedId) {
        const byId = layers.find((layer) => layer.id === recordedId)
        if (byId) return byId
      }
      const name = sampleLayerNameFor(cityId)
      return layers.find((layer) => layer.name === name || layer.name.startsWith(name)) ?? null
    },
    [layers, loadedLayers, sampleLayerNameFor],
  )

  const selectedCityLayer = useMemo(
    () => findCitySampleLayer(selectedCity),
    [findCitySampleLayer, selectedCity],
  )

  const loadedCityIds = useMemo(() => {
    const ids = new Set<TutorCityId>()
    for (const cityId of TUTOR_CITY_IDS) {
      if (findCitySampleLayer(cityId)) ids.add(cityId)
    }
    return ids
  }, [findCitySampleLayer])

  const anyLoadedTutorLayer = useMemo(() => {
    for (const cityId of TUTOR_CITY_IDS) {
      const layer = findCitySampleLayer(cityId)
      if (layer) return layer
    }
    return null
  }, [findCitySampleLayer])

  // 每座城市独立判定第 1 步完成态：用户可连续切换并载入多座城市 / Per-city Step 1 completion so users can load multiple cities in a row
  const step0Done = completed.has(0) && Boolean(selectedCityLayer)
  const stepDone = step === 0 ? step0Done : completed.has(step)

  const markCompleted = useCallback((index: number): void => {
    setCompleted((prev) => {
      if (prev.has(index)) return prev
      const next = new Set(prev)
      next.add(index)
      return next
    })
  }, [])

  // 高亮当前步骤对应的真实界面入口 / Highlight the real UI target for the active step
  useEffect(() => {
    if (typeof document === 'undefined' || !open) return
    const selectors: string[] = []
    if (step === 0) selectors.push('[data-map-menu-action="add"]', '[data-layer-panel]')
    else if (step === 1) selectors.push('[data-map-menu-action="analysis"]', '[data-map-menu-action="sql"]')
    else if (step === 3) selectors.push('[data-layer-panel]')
    else if (step === 4) selectors.push('[data-map-menu-action="export"]', '[data-workbench-autosave]')
    if (selectors.length === 0) return
    const targets = selectors.flatMap((selector) => Array.from(document.querySelectorAll<HTMLElement>(selector)))
    targets.forEach((el) => el.classList.add('tutor-spotlight'))
    return () => {
      targets.forEach((el) => el.classList.remove('tutor-spotlight'))
    }
  }, [open, step])

  const closePanel = useCallback((): void => {
    setOpen(false)
    setPulseNav(true)
  }, [])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented) closePanel()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, closePanel])

  const toggleOpen = (): void => {
    const next = !open
    setOpen(next)
    setPulseNav(!next)
  }

  const copyPrompt = async (): Promise<void> => {
    const ok = await copyTextToClipboard(t('tutor.step2.prompt'))
    showFileEntryToast(ok ? 'ok' : 'fail', t(ok ? 'tutor.copied' : 'tutor.copyFailed'), 2200)
    if (!ok) return
    setCopiedPrompt(true)
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => setCopiedPrompt(false), 1400)
  }

  /** 载入指定城市的示例门店：已存在时直接复用；返回图层 id 供第 4 步空地图自动上色复用，导入失败返回 null。 / Load the sample stores for a city; reuses an existing layer and returns its id for Step 4 auto-color, or null when the import fails. */
  const loadSample = async (cityId: TutorCityId): Promise<string | null> => {
    const cityLabel = t(TUTOR_SAMPLE_CITIES[cityId].labelKey)
    const cityCount = TUTOR_SAMPLE_CITIES[cityId].stores.length
    const layerName = sampleLayerNameFor(cityId)
    const existing = findCitySampleLayer(cityId)
    if (existing) {
      onFitBbox?.(existing.bbox ?? computeTutorSampleBbox(cityId))
      markCompleted(0)
      showFileEntryToast('ok', t('tutor.step1.toast', { layer: layerName, count: cityCount }), 3200)
      return existing.id
    }
    const fc = buildTutorSampleFeatureCollection(cityId, cityLabel)
    try {
      const res = await apiFetch(sessionUrl(sessionId, '/webgis/import'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(sessionCwd ? { 'x-webgis-cwd': sessionCwd } : {}),
        },
        body: JSON.stringify({
          name: `${layerName}.geojson`,
          data: toBase64(JSON.stringify(fc)),
        }),
      })
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean
        message?: string
        layerId?: string
        layers?: Array<{ id?: string }>
      } | null
      if (!res.ok || !body?.ok) {
        showFileEntryToast('fail', t('tutor.toast.importFailed', { reason: body?.message || `HTTP ${res.status}` }), 5000)
        return null
      }
      const firstId = typeof body.layerId === 'string' ? body.layerId : body.layers?.[0]?.id
      if (typeof firstId === 'string' && firstId) {
        const nextLoaded: LoadedCityLayers = { ...loadedLayers, [cityId]: firstId }
        setLoadedLayers(nextLoaded)
        writeLoadedCityLayers(sessionId, nextLoaded)
      }
      onFitBbox?.(computeTutorSampleBbox(cityId))
      onRefreshState?.()
      markCompleted(0)
      showFileEntryToast('ok', t('tutor.step1.toast', { layer: layerName, count: cityCount }), 3400)
      return typeof firstId === 'string' && firstId ? firstId : null
    } catch (err) {
      showFileEntryToast('fail', t('tutor.toast.importFailed', { reason: err instanceof Error ? err.message : String(err) }), 5000)
      return null
    }
  }

  const applyPalette = async (key: PaletteKey): Promise<void> => {
    // 解除对第 1 步的强依赖：当前城市示例图层 → 任意已载入示例图层 → 可用矢量图层 → 空地图自动载入当前城市示例后上色
    // No hard dependency on Step 1: selected city sample -> any loaded tutor sample -> stylable layer -> auto-load selected city on an empty map
    let targetId: string | null = selectedCityLayer?.id ?? anyLoadedTutorLayer?.id ?? null
    if (!targetId) {
      if (layers.length === 0) {
        targetId = await loadSample(selectedCity)
        if (!targetId) return
      } else {
        targetId = pickPaletteTargetLayer(layers)?.id ?? null
      }
    }
    if (!targetId) {
      showFileEntryToast('info', t('tutor.step4.needData'), 3600)
      return
    }
    const ramp = PALETTES[key]
    const visualStyle = {
      ...defaultVisualStyle({ fillColor: ramp[3], strokeColor: ramp[2] }),
      fillOpacity: 0.28,
      strokeWidth: 1.8,
    }
    try {
      const res = await postLayerAction(sessionId, { id: targetId, action: 'set-style', visualStyle })
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null
        showFileEntryToast('fail', t('tutor.toast.styleFailed', { reason: body?.message || `HTTP ${res.status}` }), 5000)
        return
      }
      onRefreshState?.()
      markCompleted(3)
      showFileEntryToast('ok', t('tutor.step4.toast'), 3000)
    } catch (err) {
      showFileEntryToast('fail', t('tutor.toast.styleFailed', { reason: err instanceof Error ? err.message : String(err) }), 5000)
    }
  }

  const handlePaletteClick = async (key: PaletteKey): Promise<void> => {
    setPalette(key)
    if (busy) return
    setBusy(true)
    try {
      await applyPalette(key)
    } finally {
      setBusy(false)
    }
  }

  const flushSave = async (): Promise<void> => {
    try {
      const res = await apiFetch(sessionUrl(sessionId, '/webgis/workspace-maps'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(sessionCwd ? { 'x-webgis-cwd': sessionCwd } : {}),
        },
        body: JSON.stringify({ action: 'flush' }),
      })
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean
        saved?: boolean
        reason?: string
        relativePath?: string
        projectPath?: string
        message?: string
        error?: string
      } | null
      if (!res.ok || !body?.ok) {
        showFileEntryToast('fail', t('tutor.step5.toastFailed', { reason: body?.message || body?.error || `HTTP ${res.status}` }), 5000)
        return
      }
      if (!body.saved) {
        if (body.reason === 'no-layers') {
          showFileEntryToast('info', t('tutor.step5.toastNoData'), 3600)
        } else {
          showFileEntryToast('info', body.message || t('tutor.step5.toastNoWorkspace'), 4200)
        }
        onRefreshState?.()
        return
      }
      onRefreshState?.()
      markCompleted(4)
      showFileEntryToast('ok', t('tutor.step5.toastSaved', {
        path: body.relativePath || body.projectPath || t('tutor.step5.savedPathFallback'),
      }), 3600)
    } catch (err) {
      showFileEntryToast('fail', t('tutor.step5.toastFailed', { reason: err instanceof Error ? err.message : String(err) }), 5000)
    }
  }

  const runStepAction = async (): Promise<void> => {
    if (busy || stepDone) return
    setBusy(true)
    try {
      if (step === 0) {
        await loadSample(selectedCity)
      } else if (step === 1) {
        const prompt = t('tutor.step2.prompt')
        const prefilled = prefillComposerDraft(sessionId, prompt)
        if (prefilled) {
          showFileEntryToast('ok', t('tutor.toast.prefilled'), 2800)
        } else {
          const copied = await copyTextToClipboard(prompt)
          showFileEntryToast(copied ? 'ok' : 'fail', t(copied ? 'tutor.toast.copied' : 'tutor.copyFailed'), 2800)
        }
        markCompleted(1)
      } else if (step === 2) {
        onOpenSqlStudio?.({ sql: SAMPLE_SQL })
        markCompleted(2)
        showFileEntryToast('ok', t('tutor.step3.toast'), 3200)
      } else if (step === 3) {
        await applyPalette(palette)
      } else if (step === 4) {
        await flushSave()
      }
    } finally {
      setBusy(false)
    }
  }

  const resetTutor = (): void => {
    setCompleted(new Set())
    setStep(0)
    setPalette('cyan')
    setBusy(false)
    setCopiedPrompt(false)
    setSelectedCity(defaultTutorCityForLocale(uiLocale()))
  }

  const goPrev = (): void => {
    if (step > 0) setStep(step - 1)
  }

  const goNext = (): void => {
    if (step < TOTAL_STEPS - 1) setStep(step + 1)
    else {
      setOpen(false)
      setPulseNav(false)
    }
  }

  const allDone = completed.size === TOTAL_STEPS
  // 全部完成或用户勾选「不再显示」后从顶栏隐藏入口（收敛进设置抽屉），仅未完成且未隐藏时占用顶栏最右侧
  // Once all steps are done or the user hides it, the topbar trigger hides (entry lives in Settings)
  const showTopbarTrigger = !allDone && !dontAutoOpen
  const stepDef = STEP_DEFS[step]!
  const ringOffset = RING_CIRC * (1 - completed.size / TOTAL_STEPS)

  const triggerClass = [
    styles.tutorTrigger,
    open ? styles.tutorTriggerActive : '',
    allDone ? styles.tutorTriggerAllDone : '',
    !open && pulseNav && !allDone ? styles.tutorTriggerPulse : '',
  ].filter(Boolean).join(' ')

  const trigger = (
    <button
      type="button"
      className={triggerClass}
      onClick={toggleOpen}
      aria-expanded={open}
      aria-controls="duckmap-quick-start-tutor"
      title={t('tutor.triggerTip')}
      data-quick-start-tutor-trigger=""
    >
      <span className={styles.ringWrap} aria-hidden="true">
        <svg width="15" height="15" viewBox="0 0 18 18">
          <circle className={styles.ringBg} cx="9" cy="9" r="6.5" fill="none" strokeWidth="2" />
          <circle
            className={styles.ringFg}
            cx="9"
            cy="9"
            r="6.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={RING_CIRC.toFixed(2)}
            strokeDashoffset={ringOffset.toFixed(2)}
            transform="rotate(-90 9 9)"
          />
        </svg>
      </span>
      <span>{t('tutor.trigger')}</span>
      <span className={styles.triggerCount}>{completed.size}/{TOTAL_STEPS}</span>
    </button>
  )

  const renderDemo = (): JSX.Element | null => {
    if (step === 0) {
      return (
        <div className={styles.demoBox}>
          <div className={styles.cityHint}>{t('tutor.step1.cityHint')}</div>
          <div className={styles.cityGrid} role="group" aria-label={t('tutor.step1.cityHint')}>
            {TUTOR_CITY_IDS.map((cityId) => {
              const active = selectedCity === cityId
              const loaded = loadedCityIds.has(cityId)
              const cls = [
                styles.cityBtn,
                active ? styles.cityBtnActive : '',
                loaded ? styles.cityBtnLoaded : '',
              ].filter(Boolean).join(' ')
              return (
                <button
                  key={cityId}
                  type="button"
                  className={cls}
                  onClick={() => setSelectedCity(cityId)}
                  aria-pressed={selectedCity === cityId}
                  data-tutor-city={cityId}
                  data-tutor-city-loaded={loaded ? 'true' : 'false'}
                >
                  <span className={styles.cityLabel}>{t(TUTOR_SAMPLE_CITIES[cityId].labelKey)}</span>
                  {loaded && <span className={styles.cityLoadedDot} aria-hidden="true" />}
                </button>
              )
            })}
          </div>
        </div>
      )
    }
    if (step === 1) {
      return (
        <div className={styles.demoBox}>
          <div className={styles.promptPreview}>
            <span>“{t('tutor.step2.prompt')}”</span>
            <button type="button" className={styles.copyMini} onClick={() => void copyPrompt()}>
              {copiedPrompt ? t('tutor.copied') : t('tutor.copy')}
            </button>
          </div>
        </div>
      )
    }
    if (step === 2) {
      return (
        <div className={styles.demoBox}>
          <pre className={styles.demoSql}>
            <span className={styles.sqlKw}>SELECT</span> <span className={styles.sqlStr}>'grid_'</span> || i <span className={styles.sqlKw}>AS</span> cell_id,{'\n'}
            {'       '}(i * 3) % 7 + 1 <span className={styles.sqlKw}>AS</span> stores{'\n'}
            <span className={styles.sqlKw}>FROM</span> range(1, 16) <span className={styles.sqlKw}>AS</span> t(i){'\n'}
            <span className={styles.sqlKw}>ORDER BY</span> stores <span className={styles.sqlKw}>DESC</span>;
          </pre>
        </div>
      )
    }
    if (step === 3) {
      return (
        <div className={styles.demoBox}>
          <div className={styles.paletteRow}>
            {PALETTE_KEYS.map((key) => (
              <button
                key={key}
                type="button"
                className={`${styles.paletteBtn}${palette === key ? ` ${styles.paletteBtnActive}` : ''}`}
                onClick={() => void handlePaletteClick(key)}
                data-tutor-palette={key}
              >
                <span
                  className={styles.paletteBar}
                  style={{ background: `linear-gradient(90deg, ${PALETTES[key].join(', ')})` }}
                />
                <span>{t(PALETTE_LABEL_KEYS[key])}</span>
              </button>
            ))}
          </div>
        </div>
      )
    }
    if (step === 4) {
      return (
        <div className={styles.demoBox}>
          <div className={styles.saveCards}>
            <div className={styles.saveCard}>
              <b>.dmapkg</b>
              {t('tutor.save.dmapkgDesc')}
            </div>
            <div className={styles.saveCard}>
              <b>.rgispkg</b>
              {t('tutor.save.rgispkgDesc')}
            </div>
          </div>
        </div>
      )
    }
    return null
  }

  return (
    <>
      {tutorSlot && showTopbarTrigger ? createPortal(trigger, tutorSlot) : null}

      {open && step === 1 && completed.has(1) && mapWidth >= 980 && (
        <div className={styles.chatBubble} aria-hidden="true">
          <span className={styles.chatBubbleWho}>AGENT · MCP</span>
          <span>{t('tutor.step2.prompt')}</span>
        </div>
      )}

      {open && (
        <section
          id="duckmap-quick-start-tutor"
          className={styles.panel}
          role="dialog"
          aria-label={t('tutor.ariaPanel')}
          data-quick-start-tutor=""
        >
          <div className={styles.panelHead}>
            <div className={styles.panelHeadText}>
              <div className={styles.panelTitle}>
                <span>{t('tutor.panelTitle')}</span>
                <span className={styles.panelBadge}>{step + 1} / {TOTAL_STEPS}</span>
              </div>
              <div className={styles.panelSub}>{t('tutor.panelSub')}</div>
            </div>
            <button
              type="button"
              className={styles.iconBtn}
              onClick={closePanel}
              aria-label={t('tutor.ariaClose')}
              title={t('tutor.ariaClose')}
              data-quick-start-close=""
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>

          <nav className={styles.stepper} aria-label={t('tutor.ariaSteps')}>
            {STEP_DEFS.map((_, index) => {
              const cls = [
                styles.stepSeg,
                index === step ? styles.stepSegCurrent : '',
                completed.has(index) ? styles.stepSegDone : '',
              ].filter(Boolean).join(' ')
              return (
                <button
                  key={index}
                  type="button"
                  className={cls}
                  onClick={() => setStep(index)}
                  aria-label={t('tutor.ariaStep', { n: index + 1 })}
                  aria-current={index === step ? 'step' : undefined}
                  data-tutor-step={index}
                >
                  <span className={styles.stepNum}>{completed.has(index) ? '✓' : index + 1}</span>
                  <span className={styles.bar}><i /></span>
                </button>
              )
            })}
          </nav>

          <div className={styles.panelBody}>
            <div className={styles.stepCard}>
              <div className={styles.stepKicker}>
                <span className={styles.stepTag}>{t(stepDef.kicker)}</span>
                <span className={styles.stepWhere}>{t(stepDef.where)}</span>
              </div>
              <h3 className={styles.stepTitle}>{t(stepDef.title)}</h3>
              <p className={styles.stepDesc}>{t(stepDef.desc)}</p>
              {renderDemo()}
              <button
                type="button"
                className={`${styles.primaryAction}${stepDone ? ` ${styles.primaryActionDone}` : ''}`}
                onClick={() => void runStepAction()}
                disabled={busy || stepDone}
                data-tutor-action={step}
              >
                {stepDone
                  ? t(stepDef.doneAction, step === 0 ? { city: selectedCityLabel } : undefined)
                  : t(stepDef.action, step === 0 ? { city: selectedCityLabel, count: selectedCityCount } : undefined)}
              </button>
              <p className={styles.stepTip}>{t(stepDef.tip)}</p>
              {allDone && (
                <div className={styles.doneBanner}>
                  <span><b>{t('tutor.doneTitle')}</b> {t('tutor.doneSub')}</span>
                </div>
              )}
            </div>
          </div>

          <div className={styles.panelFoot}>
            <label className={styles.footLeft}>
              <input
                type="checkbox"
                checked={dontAutoOpen}
                onChange={(e) => setDontAutoOpen(e.target.checked)}
              />
              <span>{t('tutor.dontAuto')}</span>
            </label>
            <div className={styles.footNav}>
              <button type="button" className={styles.ghostBtn} onClick={resetTutor} data-tutor-reset="">
                {t('tutor.reset')}
              </button>
              <button type="button" className={styles.ghostBtn} onClick={goPrev} disabled={step === 0}>
                {t('tutor.prev')}
              </button>
              <button
                type="button"
                className={`${styles.ghostBtn} ${styles.nextBtn}`}
                onClick={goNext}
              >
                {step === TOTAL_STEPS - 1 ? t('tutor.finish') : t('tutor.next')}
              </button>
            </div>
          </div>
        </section>
      )}
    </>
  )
}
