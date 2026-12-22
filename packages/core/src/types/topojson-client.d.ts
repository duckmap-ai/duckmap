/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */

declare module 'topojson-client' {
  import type { Geometry, GeoJsonProperties } from 'geojson'

  export interface TopoFeature {
    type: 'Feature'
    id?: string | number
    geometry: Geometry | null
    properties: GeoJsonProperties
  }

  export interface TopoFeatureCollection {
    type: 'FeatureCollection'
    features: TopoFeature[]
  }

  export function feature(topology: unknown, object: unknown): TopoFeature | TopoFeatureCollection
  export function object(topology: unknown, object: unknown): unknown
  export function mesh(topology: unknown, object?: unknown, filter?: (a: unknown, b: unknown) => boolean): unknown
  export function merge(topology: unknown, objects: unknown): unknown
  export function neighbors(objects: unknown[]): number[][]
  export function bbox(topology: unknown): [number, number, number, number]
}
