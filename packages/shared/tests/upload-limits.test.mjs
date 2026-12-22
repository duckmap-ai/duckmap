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
import { formatMb, uploadLimitGuide, MAX_BROWSER_UPLOAD_BYTES } from '../dist/upload-limits.js'

test('oversized upload guidance mentions Load map/data from local and map/project formats', () => {
  const guide = uploadLimitGuide('city.dmapkg', 50 * 1024 * 1024)
  assert.match(guide, /50\.0MB/)
  assert.match(guide, /32MB/)
  assert.match(guide, /Load map from local/)
  assert.match(guide, /Load data from local/)
  assert.match(guide, /city\.dmapkg/)
  assert.match(guide, /\.rgis/)
  assert.match(guide, /MBTiles/)
  assert.equal(MAX_BROWSER_UPLOAD_BYTES, 32 * 1024 * 1024)
  assert.equal(formatMb(50 * 1024 * 1024), '50.0MB')
  assert.equal(formatMb(150 * 1024 * 1024), '150MB')
})
