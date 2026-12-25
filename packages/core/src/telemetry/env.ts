/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 有效遥测环境快照与确定性 envKey（多宿主共享 Daemon 下按宿主分组批量上报）。
 * 仅允许调用方覆盖非指纹字段（surface / host_name / host_version / plugin_version / dsh_version / locale / runtime），
 * os / arch 始终来自基础解析器，防止客户端伪造或泄露额外信息。
 *
 * Effective telemetry environment snapshot and deterministic envKey (groups batches per host when a shared daemon serves multiple hosts).
 * Callers may only override non-fingerprint fields; os / arch always come from the base resolver.
 */
import {
  sanitizeHostName,
  sanitizeHostVersion,
  sanitizeLocale,
  sanitizeVersion,
} from './sanitizer.js'
import type { TelemetryEnv } from './types.js'

const TELEMETRY_RUNTIME_SET: ReadonlySet<string> = new Set(['node-host', 'electron', 'web'])

/** 将覆盖项合并进基础环境并按服务端契约逐字段脱敏；未知字段一律忽略。 / Merge overrides into the base env, sanitizing each allowed field per the server contract; unknown fields are ignored. */
export function resolveTelemetryEnv(
  base: TelemetryEnv,
  override?: Partial<TelemetryEnv> | null,
): TelemetryEnv {
  const out: TelemetryEnv = { ...base }
  if (!override || typeof override !== 'object') return out

  if (override.surface === 'dsh' || override.surface === 'mcp' || override.surface === 'standalone') {
    out.surface = override.surface
  }
  if (override.host_name !== undefined) {
    out.host_name = sanitizeHostName(override.host_name, base.host_name)
  }
  if (override.host_version !== undefined) {
    out.host_version = sanitizeHostVersion(override.host_version, base.host_version)
  }
  if (override.plugin_version !== undefined) {
    out.plugin_version = sanitizeVersion(override.plugin_version, base.plugin_version)
  }
  if (override.dsh_version !== undefined) {
    out.dsh_version = sanitizeVersion(override.dsh_version, base.dsh_version)
  }
  if (override.locale !== undefined) {
    out.locale = sanitizeLocale(override.locale, base.locale)
  }
  if (typeof override.runtime === 'string' && TELEMETRY_RUNTIME_SET.has(override.runtime)) {
    out.runtime = override.runtime
  }
  return out
}

/** 生成确定性 envKey（仅由已脱敏的 env 字段决定，同一宿主事件稳定落入同一分组）。 / Deterministic envKey derived only from sanitized env fields, so events from one host reliably group together. */
export function computeTelemetryEnvKey(env: TelemetryEnv): string {
  return JSON.stringify([
    env.surface,
    env.host_name,
    env.host_version,
    env.dsh_version,
    env.plugin_version,
    env.os,
    env.arch,
    env.runtime,
    env.locale,
  ])
}

/** 基础结构校验（用于 WAL 恢复时识别损坏行）。 / Structural check used to reject corrupted WAL lines on recovery. */
export function isTelemetryEnvLike(raw: unknown): raw is TelemetryEnv {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return (
    (rec.surface === 'dsh' || rec.surface === 'mcp' || rec.surface === 'standalone')
    && typeof rec.host_name === 'string'
    && typeof rec.host_version === 'string'
    && typeof rec.dsh_version === 'string'
    && typeof rec.plugin_version === 'string'
    && (rec.os === 'darwin' || rec.os === 'win32' || rec.os === 'linux' || rec.os === 'unknown')
    && (rec.arch === 'arm64' || rec.arch === 'x64' || rec.arch === 'ia32' || rec.arch === 'unknown')
    && typeof rec.locale === 'string'
    && (rec.runtime === 'node-host' || rec.runtime === 'electron' || rec.runtime === 'web')
  )
}
