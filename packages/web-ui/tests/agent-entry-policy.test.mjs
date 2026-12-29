/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveAgentEntryPlacement } from '../dist/agent-entry-policy.js'

const CLIENT_KINDS = ['dsh', 'desktop', 'mcp', 'studio', 'standalone', '', null, undefined]
const SERVER_KINDS = ['dsh', 'desktop', 'mcp', 'studio', 'standalone', '', null, undefined]
const SESSION_MANAGED_VALUES = [false, true, undefined]

test('resolveAgentEntryPlacement exhaustively enforces three-host matrix', () => {
  for (const clientHostKind of CLIENT_KINDS) {
    for (const serverHostKind of SERVER_KINDS) {
      for (const sessionManaged of SESSION_MANAGED_VALUES) {
        const placement = resolveAgentEntryPlacement({
          clientHostKind,
          serverHostKind,
          sessionManaged,
        })

        // 1. DSH on either side MUST ALWAYS be 'hidden'
        if (clientHostKind === 'dsh' || serverHostKind === 'dsh') {
          assert.equal(
            placement,
            'hidden',
            `Expected hidden for client=${String(clientHostKind)} server=${String(serverHostKind)} managed=${String(sessionManaged)}`,
          )
          continue
        }

        // 2. Desktop client MUST ALWAYS be 'topbar-primary' (even when reusing external MCP daemon)
        if (clientHostKind === 'desktop') {
          assert.equal(
            placement,
            'topbar-primary',
            `Expected topbar-primary for desktop client with server=${String(serverHostKind)} managed=${String(sessionManaged)}`,
          )
          continue
        }

        // 3. MCP / managed / studio / standalone MUST ALWAYS be 'settings-low-freq' (topbar cleared)
        assert.equal(
          placement,
          'settings-low-freq',
          `Expected settings-low-freq for client=${String(clientHostKind)} server=${String(serverHostKind)} managed=${String(sessionManaged)}`,
        )
      }
    }
  }
})

test('resolveAgentEntryPlacement normalizes casing and whitespace', () => {
  assert.equal(resolveAgentEntryPlacement({ clientHostKind: ' DSH ' }), 'hidden')
  assert.equal(resolveAgentEntryPlacement({ clientHostKind: 'desktop', serverHostKind: ' DSH ' }), 'hidden')
  assert.equal(resolveAgentEntryPlacement({ clientHostKind: ' Desktop ', serverHostKind: 'mcp' }), 'topbar-primary')
  assert.equal(resolveAgentEntryPlacement({ clientHostKind: ' MCP ', sessionManaged: true }), 'settings-low-freq')
})
