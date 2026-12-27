/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Per-session reversible history stack (Undo / Redo) for layer mutations.
 * - Keeps `geojson` by object reference (zero big-array cloning);
 * - Shallow-clones mutable display/metadata fields from the real `GisLayer` contract;
 * - Guards against silent clobbering of unrecorded UI-route edits via state signatures;
 * - Bounds soft-deleted DuckDB table tombstones (max 8) and degrades gracefully if LRU evicted.
 */
import { createHash } from 'node:crypto'
import { cloneResultCitation, type ResultCitation } from '@duckmap/shared/citation'
import type { HistoryEntryView, HistorySource, SessionHistoryView } from '@duckmap/shared/history'
import type { GisLayer } from './geo-processing.js'

export const DEFAULT_MAX_HISTORY_STEPS = 30
export const DEFAULT_MAX_TOMBSTONE_TABLES = 8
export const AI_BURST_COALESCE_MS = 3_000
export const AI_BURST_MAX_TOOLS = 10

/** Shallow-clone a GisLayer while sharing `geojson` by reference (prevents applyStyle mutation aliasing). */
export function snapshotLayerRef(layer: GisLayer): GisLayer {
  return {
    ...layer,
    geometryTypes: [...layer.geometryTypes],
    ...(layer.bbox ? { bbox: [...layer.bbox] as GisLayer['bbox'] } : {}),
    ...(layer.clusterStats ? { clusterStats: { ...layer.clusterStats } } : {}),
    ...(layer.modeParams ? { modeParams: { ...layer.modeParams } } : {}),
    ...(layer.thematic
      ? {
          thematic: {
            ...layer.thematic,
            ...(layer.thematic.breaks ? { breaks: [...layer.thematic.breaks] } : {}),
            ...(layer.thematic.colors ? { colors: [...layer.thematic.colors] } : {}),
            ...(layer.thematic.categories ? { categories: [...layer.thematic.categories] } : {}),
          },
        }
      : {}),
    ...(layer.visualStyle ? { visualStyle: { ...layer.visualStyle } } : {}),
    ...(layer.chartSymbol
      ? {
          chartSymbol: {
            ...layer.chartSymbol,
            ...(Array.isArray((layer.chartSymbol as { fields?: unknown }).fields)
              ? { fields: [...((layer.chartSymbol as unknown as { fields: unknown[] }).fields)] }
              : {}),
          } as GisLayer['chartSymbol'],
        }
      : {}),
    ...(layer.labelFields ? { labelFields: [...layer.labelFields] } : {}),
    ...(layer.numericFields ? { numericFields: [...layer.numericFields] } : {}),
    ...(layer.duckCoords ? { duckCoords: { ...layer.duckCoords } } : {}),
    ...(layer.duckGeom ? { duckGeom: { ...layer.duckGeom } } : {}),
    ...(layer.tile3d ? { tile3d: { ...layer.tile3d } } : {}),
    ...(layer.raster ? { raster: { ...layer.raster } } : {}),
    ...(layer.tile ? { tile: { ...layer.tile } } : {}),
    ...(layer.zoomRange ? { zoomRange: { ...layer.zoomRange } } : {}),
    ...(layer.reload ? { reload: { ...layer.reload } } : {}),
    ...(layer.sourceGroup ? { sourceGroup: { ...layer.sourceGroup } } : {}),
    ...(layer.provenance
      ? {
          provenance: {
            ...layer.provenance,
            ...(layer.provenance.parentLayerIds ? { parentLayerIds: [...layer.provenance.parentLayerIds] } : {}),
          },
        }
      : {}),
  }
}

export function snapshotLayersRef(layers: readonly GisLayer[]): GisLayer[] {
  return layers.map(snapshotLayerRef)
}

/** Deterministic lightweight signature of layer list & display state (excludes large GeoJSON arrays). */
export function layerStateSignature(layers: readonly GisLayer[]): string {
  const summary = layers.map((l) => ({
    id: l.id,
    name: l.name,
    rev: l.rev,
    visible: l.visible,
    color: l.color,
    fillColor: l.fillColor ?? null,
    pointRadius: l.pointRadius ?? null,
    pointStrokeWidth: l.pointStrokeWidth ?? null,
    mode: l.mode,
    opacity: l.opacity ?? null,
    where: l.where ?? null,
    groupId: l.groupId ?? null,
    cluster: l.cluster,
    clusterTolerance: l.clusterTolerance ?? null,
    showLegend: l.showLegend ?? null,
    selectable: l.selectable ?? null,
    zoomRange: l.zoomRange ?? null,
    thematic: l.thematic ?? null,
    visualStyle: l.visualStyle ?? null,
    chartSymbol: l.chartSymbol ?? null,
    modeParams: l.modeParams ?? null,
  }))
  return createHash('sha256').update(JSON.stringify(summary)).digest('hex').slice(0, 16)
}

interface InternalHistoryEntry {
  id: string
  source: HistorySource
  label: string
  toolNames: string[]
  turnId?: string
  timestamp: number
  undoable: boolean
  messageSeq?: number
  actionId?: string
  citation?: ResultCitation
  before?: GisLayer[]
  after?: GisLayer[]
  beforeSig?: string
  afterSig?: string
}

interface SessionHistoryBucket {
  rev: number
  seq: number
  /** Undoable entries indexed by cursor (-1 .. undoable.length - 1). */
  undoable: InternalHistoryEntry[]
  cursor: number
  /** Display-only non-undoable entries (e.g. external file exports). */
  auditOnly: InternalHistoryEntry[]
  /** Soft-deleted DuckDB table names ordered oldest -> newest (bounded by maxTombstones). */
  tombstones: string[]
}

export interface SessionHistoryOptions {
  maxSteps?: number
  maxTombstones?: number
  coalesceMs?: number
  hasTable?: (tableName: string) => boolean
  dropTable?: (tableName: string) => void | Promise<void>
  now?: () => number
}

export interface RecordUndoStepInput {
  source: HistorySource
  label: string
  toolName?: string
  turnId?: string
  before: GisLayer[]
  after: GisLayer[]
  messageSeq?: number
  actionId?: string
  citation?: ResultCitation
}

export interface HistoryRestoreResult {
  ok: boolean
  view: SessionHistoryView
  restoredLabel?: string
  warning?: string
  code?: string
  message?: string
}

export class SessionHistoryStore {
  private readonly buckets = new Map<string, SessionHistoryBucket>()
  private readonly maxSteps: number
  private readonly maxTombstones: number
  private readonly coalesceMs: number
  private readonly hasTable?: (tableName: string) => boolean
  private readonly dropTable?: (tableName: string) => void | Promise<void>
  private readonly now: () => number

  constructor(opts: SessionHistoryOptions = {}) {
    this.maxSteps = Math.max(1, opts.maxSteps ?? DEFAULT_MAX_HISTORY_STEPS)
    this.maxTombstones = Math.max(1, opts.maxTombstones ?? DEFAULT_MAX_TOMBSTONE_TABLES)
    this.coalesceMs = Math.max(0, opts.coalesceMs ?? AI_BURST_COALESCE_MS)
    this.hasTable = opts.hasTable
    this.dropTable = opts.dropTable
    this.now = opts.now ?? (() => Date.now())
  }

  private key(sessionId?: string): string {
    return sessionId?.trim() || 'anon'
  }

  private bucket(sessionId?: string): SessionHistoryBucket {
    const k = this.key(sessionId)
    let b = this.buckets.get(k)
    if (!b) {
      b = { rev: 1, seq: 0, undoable: [], cursor: -1, auditOnly: [], tombstones: [] }
      this.buckets.set(k, b)
    }
    return b
  }

  private referencedTables(b: SessionHistoryBucket): Set<string> {
    const refs = new Set<string>()
    for (const e of b.undoable) {
      for (const l of e.before ?? []) if (l.duckTable) refs.add(l.duckTable)
      for (const l of e.after ?? []) if (l.duckTable) refs.add(l.duckTable)
    }
    return refs
  }

  private safeDropTable(name: string): void {
    if (!this.dropTable) return
    try {
      const p = this.dropTable(name)
      if (p && typeof (p as Promise<void>).catch === 'function') {
        void (p as Promise<void>).catch(() => {})
      }
    } catch {
      // ignore
    }
  }

  private pruneUnreferencedTombstones(b: SessionHistoryBucket, liveTables?: ReadonlySet<string>): void {
    const refs = this.referencedTables(b)
    const keep: string[] = []
    for (const t of b.tombstones) {
      if (liveTables?.has(t)) continue
      if (!refs.has(t)) {
        this.safeDropTable(t)
        continue
      }
      keep.push(t)
    }
    while (keep.length > this.maxTombstones) {
      const victim = keep.shift()!
      this.safeDropTable(victim)
    }
    b.tombstones = keep
  }

  /**
   * Called by `dropLayerResources` before dropping a DuckDB table.
   * Returns `true` if the table is deferred into the bounded tombstone pool so Undo can restore it.
   */
  deferDropTable(sessionId: string | undefined, tableName: string): boolean {
    const b = this.buckets.get(this.key(sessionId))
    if (!b || !tableName) return false
    const refs = this.referencedTables(b)
    if (!refs.has(tableName)) return false
    if (!b.tombstones.includes(tableName)) {
      b.tombstones.push(tableName)
    }
    this.pruneUnreferencedTombstones(b)
    return b.tombstones.includes(tableName)
  }

  /** Record a reversible mutation (skips no-op mutations where signatures match). */
  record(sessionId: string | undefined, input: RecordUndoStepInput): boolean {
    const beforeSig = layerStateSignature(input.before)
    const afterSig = layerStateSignature(input.after)
    if (beforeSig === afterSig) return false

    const b = this.bucket(sessionId)
    const ts = this.now()
    const liveTables = new Set<string>()
    for (const l of input.after) if (l.duckTable) liveTables.add(l.duckTable)

    // Truncate Redo branch on any new write
    if (b.cursor < b.undoable.length - 1) {
      b.undoable = b.undoable.slice(0, b.cursor + 1)
    }

    // Coalesce burst AI calls (same turnId, or same AI source within coalesceMs)
    const last = b.cursor >= 0 ? b.undoable[b.cursor] : undefined
    const sameTurn = Boolean(input.turnId && last?.turnId === input.turnId)
    const withinBurst =
      input.source === 'ai'
      && last?.source === 'ai'
      && this.coalesceMs > 0
      && ts - last.timestamp <= this.coalesceMs
      && last.toolNames.length < AI_BURST_MAX_TOOLS

    if (last && (sameTurn || (!input.turnId && !last.turnId && withinBurst))) {
      last.after = input.after
      last.afterSig = afterSig
      last.timestamp = ts
      last.label = input.label
      if (input.toolName && !last.toolNames.includes(input.toolName)) {
        last.toolNames.push(input.toolName)
      }
      if (input.messageSeq !== undefined) last.messageSeq = input.messageSeq
      if (input.actionId) last.actionId = input.actionId
      if (input.citation) last.citation = cloneResultCitation(input.citation)
    } else {
      b.seq += 1
      b.undoable.push({
        id: `h_${b.seq}`,
        source: input.source,
        label: input.label,
        toolNames: input.toolName ? [input.toolName] : [],
        ...(input.turnId ? { turnId: input.turnId } : {}),
        timestamp: ts,
        undoable: true,
        ...(input.messageSeq !== undefined ? { messageSeq: input.messageSeq } : {}),
        ...(input.actionId ? { actionId: input.actionId } : {}),
        ...(input.citation ? { citation: cloneResultCitation(input.citation) } : {}),
        before: input.before,
        after: input.after,
        beforeSig,
        afterSig,
      })
      if (b.undoable.length > this.maxSteps) {
        const dropCount = b.undoable.length - this.maxSteps
        b.undoable.splice(0, dropCount)
      }
      b.cursor = b.undoable.length - 1
    }

    this.pruneUnreferencedTombstones(b, liveTables)
    b.rev += 1
    return true
  }

  /** Record a non-undoable external side effect (e.g. file export) for honest timeline display. */
  recordNonUndoable(
    sessionId: string | undefined,
    input: { source: HistorySource; label: string; toolName?: string; messageSeq?: number; citation?: ResultCitation },
  ): void {
    const b = this.bucket(sessionId)
    b.seq += 1
    b.auditOnly.push({
      id: `ext_${b.seq}`,
      source: input.source,
      label: input.label,
      toolNames: input.toolName ? [input.toolName] : [],
      timestamp: this.now(),
      undoable: false,
      ...(input.messageSeq !== undefined ? { messageSeq: input.messageSeq } : {}),
      ...(input.citation ? { citation: cloneResultCitation(input.citation) } : {}),
    })
    if (b.auditOnly.length > this.maxSteps) {
      b.auditOnly.splice(0, b.auditOnly.length - this.maxSteps)
    }
    b.rev += 1
  }

  view(sessionId?: string): SessionHistoryView {
    const b = this.buckets.get(this.key(sessionId))
    if (!b) {
      return {
        rev: 1,
        canUndo: false,
        canRedo: false,
        cursor: -1,
        maxSteps: this.maxSteps,
        tombstoneCount: 0,
        entries: [],
      }
    }
    const entries: HistoryEntryView[] = []
    for (let i = 0; i < b.undoable.length; i++) {
      const e = b.undoable[i]!
      entries.push({
        id: e.id,
        source: e.source,
        label: e.label,
        ...(e.toolNames.length > 0 ? { toolNames: [...e.toolNames] } : {}),
        timestamp: e.timestamp,
        undoable: true,
        ...(i > b.cursor ? { undone: true } : {}),
        ...(e.messageSeq !== undefined ? { messageSeq: e.messageSeq } : {}),
        ...(e.actionId ? { actionId: e.actionId } : {}),
        ...(e.citation ? { citation: cloneResultCitation(e.citation) } : {}),
      })
    }
    for (const a of b.auditOnly) {
      entries.push({
        id: a.id,
        source: a.source,
        label: a.label,
        ...(a.toolNames.length > 0 ? { toolNames: [...a.toolNames] } : {}),
        timestamp: a.timestamp,
        undoable: false,
        ...(a.messageSeq !== undefined ? { messageSeq: a.messageSeq } : {}),
        ...(a.citation ? { citation: cloneResultCitation(a.citation) } : {}),
      })
    }
    entries.sort((a, z) => z.timestamp - a.timestamp)
    const canUndo = b.cursor >= 0
    const canRedo = b.cursor < b.undoable.length - 1
    return {
      rev: b.rev,
      canUndo,
      canRedo,
      ...(canUndo ? { undoLabel: b.undoable[b.cursor]!.label } : {}),
      ...(canRedo ? { redoLabel: b.undoable[b.cursor + 1]!.label } : {}),
      cursor: b.cursor,
      maxSteps: this.maxSteps,
      tombstoneCount: b.tombstones.length,
      entries,
    }
  }

  private materializeRestore(
    b: SessionHistoryBucket,
    snapshot: readonly GisLayer[],
  ): { layers: GisLayer[]; evictedTables: string[] } {
    const evictedTables: string[] = []
    const restored: GisLayer[] = []
    const liveTables = new Set<string>()
    for (const src of snapshot) {
      const copy = snapshotLayerRef(src)
      if (copy.duckTable && this.hasTable && !this.hasTable(copy.duckTable)) {
        evictedTables.push(copy.duckTable)
        copy.duckTable = undefined
        copy.duckCoords = undefined
        copy.duckGeom = undefined
      } else if (copy.duckTable) {
        liveTables.add(copy.duckTable)
      }
      restored.push(copy)
    }
    b.tombstones = b.tombstones.filter((t) => !liveTables.has(t))
    return { layers: restored, evictedTables }
  }

  undo(
    sessionId: string | undefined,
    currentLayers: readonly GisLayer[],
    apply: (layers: GisLayer[]) => void,
  ): HistoryRestoreResult {
    const b = this.buckets.get(this.key(sessionId))
    if (!b || b.cursor < 0) {
      return { ok: false, code: 'NOTHING_TO_UNDO', message: 'Nothing to undo.', view: this.view(sessionId) }
    }
    const entry = b.undoable[b.cursor]!
    const currentSig = layerStateSignature(currentLayers)
    if (entry.afterSig && currentSig !== entry.afterSig) {
      return {
        ok: false,
        code: 'HISTORY_CONFLICT',
        message: 'Layers were modified outside the undo history; undo skipped to avoid overwriting your changes.',
        view: this.view(sessionId),
      }
    }
    const { layers, evictedTables } = this.materializeRestore(b, entry.before ?? [])
    for (const l of currentLayers) {
      if (l.duckTable && !layers.some((r) => r.duckTable === l.duckTable)) {
        if (!b.tombstones.includes(l.duckTable)) b.tombstones.push(l.duckTable)
      }
    }
    apply(layers)
    b.cursor -= 1
    b.rev += 1
    this.pruneUnreferencedTombstones(b, new Set(layers.map((l) => l.duckTable).filter(Boolean) as string[]))
    return {
      ok: true,
      restoredLabel: entry.label,
      ...(evictedTables.length > 0
        ? { warning: `Restored preview layer(s); ${evictedTables.length} large DuckDB table(s) were evicted from memory. Reload the source file if full-table SQL is needed.` }
        : {}),
      view: this.view(sessionId),
    }
  }

  redo(
    sessionId: string | undefined,
    currentLayers: readonly GisLayer[],
    apply: (layers: GisLayer[]) => void,
  ): HistoryRestoreResult {
    const b = this.buckets.get(this.key(sessionId))
    if (!b || b.cursor >= b.undoable.length - 1) {
      return { ok: false, code: 'NOTHING_TO_REDO', message: 'Nothing to redo.', view: this.view(sessionId) }
    }
    const entry = b.undoable[b.cursor + 1]!
    const currentSig = layerStateSignature(currentLayers)
    if (entry.beforeSig && currentSig !== entry.beforeSig) {
      return {
        ok: false,
        code: 'HISTORY_CONFLICT',
        message: 'Layers were modified outside the undo history; redo skipped to avoid overwriting your changes.',
        view: this.view(sessionId),
      }
    }
    const { layers, evictedTables } = this.materializeRestore(b, entry.after ?? [])
    for (const l of currentLayers) {
      if (l.duckTable && !layers.some((r) => r.duckTable === l.duckTable)) {
        if (!b.tombstones.includes(l.duckTable)) b.tombstones.push(l.duckTable)
      }
    }
    apply(layers)
    b.cursor += 1
    b.rev += 1
    this.pruneUnreferencedTombstones(b, new Set(layers.map((l) => l.duckTable).filter(Boolean) as string[]))
    return {
      ok: true,
      restoredLabel: entry.label,
      ...(evictedTables.length > 0
        ? { warning: `Restored preview layer(s); ${evictedTables.length} large DuckDB table(s) were evicted from memory. Reload the source file if full-table SQL is needed.` }
        : {}),
      view: this.view(sessionId),
    }
  }

  jump(
    sessionId: string | undefined,
    entryId: string,
    currentLayers: readonly GisLayer[],
    apply: (layers: GisLayer[]) => void,
  ): HistoryRestoreResult {
    const b = this.buckets.get(this.key(sessionId))
    if (!b) {
      return { ok: false, code: 'HISTORY_NOT_FOUND', message: 'History entry not found.', view: this.view(sessionId) }
    }
    const targetIdx = b.undoable.findIndex((e) => e.id === entryId)
    if (targetIdx < 0) {
      return { ok: false, code: 'HISTORY_NOT_FOUND', message: 'History entry not found or not undoable.', view: this.view(sessionId) }
    }
    const expectedSig = b.cursor >= 0 ? b.undoable[b.cursor]!.afterSig : b.undoable[0]?.beforeSig
    if (expectedSig && layerStateSignature(currentLayers) !== expectedSig) {
      return {
        ok: false,
        code: 'HISTORY_CONFLICT',
        message: 'Layers were modified outside the undo history; jump skipped to avoid overwriting your changes.',
        view: this.view(sessionId),
      }
    }
    const entry = b.undoable[targetIdx]!
    const { layers, evictedTables } = this.materializeRestore(b, entry.after ?? [])
    for (const l of currentLayers) {
      if (l.duckTable && !layers.some((r) => r.duckTable === l.duckTable)) {
        if (!b.tombstones.includes(l.duckTable)) b.tombstones.push(l.duckTable)
      }
    }
    apply(layers)
    b.cursor = targetIdx
    b.rev += 1
    this.pruneUnreferencedTombstones(b, new Set(layers.map((l) => l.duckTable).filter(Boolean) as string[]))
    return {
      ok: true,
      restoredLabel: entry.label,
      ...(evictedTables.length > 0
        ? { warning: `Restored preview layer(s); ${evictedTables.length} large DuckDB table(s) were evicted from memory. Reload the source file if full-table SQL is needed.` }
        : {}),
      view: this.view(sessionId),
    }
  }

  dispose(sessionId?: string): void {
    const k = this.key(sessionId)
    const b = this.buckets.get(k)
    if (!b) return
    for (const t of b.tombstones) this.safeDropTable(t)
    this.buckets.delete(k)
  }
}
