/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * Unified 14×14 linear stroke icons for the workbench topbar menu.
 * Shared grammar: viewBox 0 0 24 24, fill="none", stroke="currentColor",
 * strokeWidth=1.75, round caps & joins — optically balanced beside 12px labels.
 */

export interface TopbarIconProps {
  className?: string
  size?: number
}

const SVG_PROPS = (size: number, className?: string) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.75,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className,
  'aria-hidden': true as const,
})

/** Add data / layer — lightweight open cross. */
export function AddMenuIcon({ className, size = 14 }: TopbarIconProps) {
  return (
    <svg {...SVG_PROPS(size, className)}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  )
}

/** DuckDB SQL query — statement lines with a crisp run play triangle (distinct from DB storage and shell prompt). */
export function SqlMenuIcon({ className, size = 14 }: TopbarIconProps) {
  return (
    <svg {...SVG_PROPS(size, className)}>
      <path d="M4.25 6.5h13.5" />
      <path d="M4.25 11.75h7.25" />
      <path d="M4.25 17h5" />
      <path d="M14.75 11.25 20 14.5l-5.25 3.25v-6.5Z" />
    </svg>
  )
}

/** Spatial analysis menu (shown when analysis extensions register) — stacked map planes. */
export function AnalysisMenuIcon({ className, size = 14 }: TopbarIconProps) {
  return (
    <svg {...SVG_PROPS(size, className)}>
      <path d="m12 3.75 8.25 4.25L12 12.25 3.75 8 12 3.75Z" />
      <path d="m3.75 12.5 8.25 4.25 8.25-4.25" />
      <path d="m3.75 16.5 8.25 4.25 8.25-4.25" />
    </svg>
  )
}

/** Map swipe compare — open split brackets with centered curtain handle and opposing arrows. */
export function CompareMenuIcon({ className, size = 14 }: TopbarIconProps) {
  return (
    <svg {...SVG_PROPS(size, className)}>
      <path d="M12 3.25v17.5" />
      <path d="M8.25 6.5H5.75A2.25 2.25 0 0 0 3.5 8.75v6.5a2.25 2.25 0 0 0 2.25 2.25h2.5" />
      <path d="M15.75 6.5h2.5a2.25 2.25 0 0 1 2.25 2.25v6.5a2.25 2.25 0 0 1-2.25 2.25h-2.5" />
      <path d="M8.5 9.85 6.4 12l2.1 2.15" />
      <path d="M15.5 9.85 17.6 12l-2.1 2.15" />
    </svg>
  )
}

/** Export map / layer — crisp downward arrow onto a baseline tray. */
export function ExportMenuIcon({ className, size = 14 }: TopbarIconProps) {
  return (
    <svg {...SVG_PROPS(size, className)}>
      <path d="M12 4.25v10.5" />
      <path d="m7.75 10.75 4.25 4.25 4.25-4.25" />
      <path d="M5 19.25h14" />
    </svg>
  )
}

/** Plugin center — modular 2×2 rounded tiles with top-right detached diamond. */
export function PluginsMenuIcon({ className, size = 14 }: TopbarIconProps) {
  return (
    <svg {...SVG_PROPS(size, className)}>
      <rect x="4" y="4" width="6.25" height="6.25" rx="1.6" />
      <rect x="4" y="13.75" width="6.25" height="6.25" rx="1.6" />
      <rect x="13.75" y="13.75" width="6.25" height="6.25" rx="1.6" />
      <rect x="14.2" y="3.85" width="5.4" height="5.4" rx="1.4" transform="rotate(45 16.9 6.55)" />
    </svg>
  )
}

/** CLI & AI connect/install — clean diagonal plug representing wiring DuckMap into other AI agents. */
export function CliAiMenuIcon({ className, size = 14 }: TopbarIconProps) {
  return (
    <svg {...SVG_PROPS(size, className)}>
      <path d="m12 22v-5" />
      <path d="M9 8V2.5" />
      <path d="M15 8V2.5" />
      <path d="M18 8v4a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8Z" />
    </svg>
  )
}
