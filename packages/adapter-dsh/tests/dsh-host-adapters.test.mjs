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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  adaptCoreToolForDsh,
  compileDshParametersToJsonSchema,
  compileDshToolDefinition,
  compileDshValueSchemaToJsonSchema,
  convertCoreToolToDshDefinition,
  createDshToolWrapper,
  createWebgisToolGuard,
  detectDshVersion,
  DshTelemetryContextResolver,
  installDshTelemetryObservers,
  installDshToolGuard,
  isInternalDshWorkdir,
  readDshSessionTitle,
  registerDshSettingsNamespace,
  resolveDshSessionWorkDir,
  resolveDshSessionWorkDirDetailed,
  WEBGIS_TOOL_DISABLED_MESSAGE_EN,
  WEBGIS_TOOL_DISABLED_MESSAGE_ZH,
} from '../dist/index.js'

// ============================================================================
// 1. dsh-tool-adapter.ts
// ============================================================================

test('dsh-tool-adapter converts parameters, output.schema, image blocks, timeoutMs, and isConcurrencySafe', async () => {
  let receivedExec = null
  const coreSpec = {
    name: 'webgis_sample_export',
    description: 'Export current map view as image',
    parameters: {
      title: { type: 'string', required: true, description: 'Map title' },
      layers: {
        type: 'array',
        items: { type: 'string' },
      },
      options: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dpi: { type: 'integer', enum: [96, 150, 300] },
          meta: { type: 'json' },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
        },
      },
      render(_args, result) {
        return [
          { type: 'image', source: result.attachmentRef },
          { type: 'text', text: result.summary },
        ]
      },
    },
    timeoutMs: 30_000,
    isConcurrencySafe: (args) => Boolean(args.readonly),
    async execute(args, exec) {
      receivedExec = exec
      return {
        ok: true,
        attachmentRef: { attachmentId: 'att-01', mediaType: 'image/png', width: 800, height: 600 },
        summary: `Exported ${args.title}`,
      }
    },
  }

  const def = convertCoreToolToDshDefinition(coreSpec, { defaultLocale: 'en' })
  assert.equal(def.name, 'webgis_sample_export')
  assert.equal(def.timeoutMs, 30_000)
  assert.equal(def.isConcurrencySafe?.({ readonly: true }), true)
  assert.equal(def.isConcurrencySafe?.({ readonly: false }), false)
  assert.deepEqual(def.parameters.options.properties.dpi.enum, [96, 150, 300])
  assert.equal(def.parameters.options.properties.meta.type, 'json')
  assert.equal(def.output.schema.type, 'object')

  const controller = new AbortController()
  const execResult = await def.execute(
    { title: 'Beijing' },
    { agent: { id: 'sess-1', options: { provider: 'openai', model: 'gpt-4o' } }, signal: controller.signal },
  )
  assert.equal(receivedExec.locale, 'en')
  assert.equal(receivedExec.agent.id, 'sess-1')
  assert.equal(receivedExec.signal, controller.signal)

  const rendered = def.output.render({ title: 'Beijing' }, execResult)
  assert.deepEqual(rendered, [
    {
      type: 'image',
      attachment: { attachmentId: 'att-01', mediaType: 'image/png', width: 800, height: 600 },
    },
    { type: 'text', text: 'Exported Beijing' },
  ])

  // Verify defineTool wrapper invocation + fallback output schema/render
  let wrappedCount = 0
  const wrapper = createDshToolWrapper((d) => {
    wrappedCount++
    return { wrapped: true, def: d }
  })
  const minimal = wrapper({
    name: 'webgis_ping',
    description: 'ping',
    execute: () => ({ ok: true }),
  })
  assert.equal(wrappedCount, 1)
  assert.equal(minimal.wrapped, true)
  assert.deepEqual(minimal.def.output.schema, { type: 'json' })
  assert.deepEqual(minimal.def.output.render({}, { ok: true }), [
    { type: 'text', text: '{"ok":true}' },
  ])

  // Image block with missing source/attachment degrades gracefully
  const imgFallbackDef = adaptCoreToolForDsh({
    name: 'webgis_empty_img',
    description: 'empty image',
    output: {
      render: () => [{ type: 'image' }],
    },
    execute: () => ({}),
  })
  assert.deepEqual(imgFallbackDef.output.render({}, {}), [
    { type: 'text', text: '[image unavailable]' },
  ])
  // Without defineToolFn, adaptCoreToolForDsh compiles directly to raw JSON Schema accepted by dsh-tools
  assert.deepEqual(imgFallbackDef.parameters, { type: 'object', properties: {} })
  assert.deepEqual(imgFallbackDef.output.schema, {})

  // Full schema compilation matches dsh-tools parameterSchemaSpecToJsonSchema + valueSchemaSpecToJsonSchema
  const compiled = compileDshToolDefinition(def)
  assert.equal(compiled.parameters.type, 'object')
  assert.deepEqual(compiled.parameters.required, ['title'])
  assert.equal(compiled.parameters.properties.title.type, 'string')
  assert.equal('required' in compiled.parameters.properties.title, false)
  assert.deepEqual(compiled.parameters.properties.options.properties.meta, {})
  assert.equal(compiled.output.schema.type, 'object')
  assert.equal(compiled.output.schema.additionalProperties, false)
  assert.deepEqual(compiled.output.schema.required, ['ok'])
  assert.deepEqual(compiled.output.schema.properties.ok, { type: 'boolean' })

  assert.deepEqual(
    compileDshParametersToJsonSchema({
      a: { type: 'json', required: true, description: 'any json' },
      b: { type: 'number', required: false },
    }),
    {
      type: 'object',
      properties: {
        a: { description: 'any json' },
        b: { type: 'number' },
      },
      required: ['a'],
    },
  )
  assert.deepEqual(compileDshValueSchemaToJsonSchema({ type: 'json', description: 'freeform' }), {
    description: 'freeform',
  })
})

// ============================================================================
// 2. dsh-workdir.ts (8 tiers + internal ~/.dsh/* rejection + readSessionTitle)
// ============================================================================

test('dsh-workdir resolves all 8 priority tiers, disposes observers, and rejects internal ~/.dsh/* dirs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'duckmap-dsh-workdir-'))
  const fakeHome = join(root, 'home')
  const ws1 = join(root, 'ws1')
  const ws2 = join(root, 'ws2')
  const ws3 = join(root, 'ws3')
  const ws4 = join(root, 'ws4')
  const ws5 = join(root, 'ws5')
  const ws6 = join(root, 'ws6')
  const ws7 = join(root, 'ws7')
  const ws8 = join(root, 'ws8')
  const dshSessionsDir = join(fakeHome, '.dsh', 'sessions', 'abc')
  for (const d of [fakeHome, ws1, ws2, ws3, ws4, ws5, ws6, ws7, ws8, dshSessionsDir]) {
    mkdirSync(d, { recursive: true })
  }

  try {
    // Internal ~/.dsh/* protection
    assert.equal(isInternalDshWorkdir(join(fakeHome, '.dsh'), fakeHome), true)
    assert.equal(isInternalDshWorkdir(dshSessionsDir, fakeHome), true)
    assert.equal(isInternalDshWorkdir(join(fakeHome, '.dsh', 'credentials', 'x'), fakeHome), true)
    assert.equal(isInternalDshWorkdir(ws1, fakeHome), false)

    // Helper building a Cordis-4-guarded ctx (direct property access throws, ctx.get works)
    const makeGuardedCtx = (services) => {
      const target = {
        get(name) {
          return services[name]
        },
      }
      return new Proxy(target, {
        get(obj, prop, receiver) {
          if (prop === 'get' || typeof prop === 'symbol') return Reflect.get(obj, prop, receiver)
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      })
    }

    // Tier 1: workspace-registry (skips internal ~/.dsh path and matches valid one)
    const r1 = await resolveDshSessionWorkDirDetailed(
      makeGuardedCtx({
        workspaceRegistry: {
          list: () => [{ path: ws1, sessionIds: ['s1'] }],
        },
        sessions: { get: () => ({ header: { cwd: ws2 } }) },
      }),
      's1',
      ws7,
      { homeDir: fakeHome },
    )
    assert.deepEqual(r1, { dir: ws1, source: 'workspace-registry' })

    // Tier 2: session-header (tier 1 points to ~/.dsh/sessions -> rejected!)
    const r2 = await resolveDshSessionWorkDirDetailed(
      makeGuardedCtx({
        workspaceRegistry: {
          list: () => [{ path: dshSessionsDir, sessionIds: ['s1'] }],
        },
        sessions: { get: () => ({ header: { cwd: ws2 } }) },
      }),
      's1',
      ws7,
      { homeDir: fakeHome },
    )
    assert.deepEqual(r2, { dir: ws2, source: 'session-header' })

    // Tier 3: agent-session-header
    const r3 = await resolveDshSessionWorkDirDetailed(
      makeGuardedCtx({
        sessions: { get: () => ({ header: { cwd: 'relative/path' } }) },
        agents: { get: () => ({ session: { header: { cwd: ws3 } } }) },
      }),
      's1',
      ws7,
      { homeDir: fakeHome },
    )
    assert.deepEqual(r3, { dir: ws3, source: 'agent-session-header' })

    // Tier 4: session-query-header + observer disposal verification
    let disposedCount = 0
    const r4 = await resolveDshSessionWorkDirDetailed(
      makeGuardedCtx({
        sessionQuery: {
          async observeSession() {
            return {
              header: { cwd: ws4 },
              dispose() {
                disposedCount++
              },
            }
          },
        },
      }),
      's1',
      ws7,
      { homeDir: fakeHome },
    )
    assert.deepEqual(r4, { dir: ws4, source: 'session-query-header' })
    assert.equal(disposedCount, 1)

    // Tier 5: agent-workdir via workingDirectory.ensure
    const liveAgent = { id: 's1' }
    const r5 = await resolveDshSessionWorkDirDetailed(
      makeGuardedCtx({
        agents: { get: () => liveAgent },
        workingDirectory: {
          ensure: async (agent) => (agent === liveAgent ? ws5 : ''),
          defaultDirectory: ws8,
        },
      }),
      's1',
      ws7,
      { homeDir: fakeHome },
    )
    assert.deepEqual(r5, { dir: ws5, source: 'agent-workdir' })

    // Tier 6: session-query-projection
    const r6 = await resolveDshSessionWorkDirDetailed(
      makeGuardedCtx({
        sessionQuery: {
          async observeSession() {
            return {
              header: { cwd: dshSessionsDir },
              projections: { values: { workingDirectory: ws6 } },
              [Symbol.dispose]() {
                disposedCount++
              },
            }
          },
        },
      }),
      's1',
      ws7,
      { homeDir: fakeHome },
    )
    assert.deepEqual(r6, { dir: ws6, source: 'session-query-projection' })
    assert.equal(disposedCount, 2)

    // Tier 7: client-cwd-hint (must exist on disk & non-internal)
    const r7 = await resolveDshSessionWorkDirDetailed(
      makeGuardedCtx({ workingDirectory: { defaultDirectory: ws8 } }),
      's1',
      ws7,
      { homeDir: fakeHome },
    )
    assert.deepEqual(r7, { dir: ws7, source: 'client-cwd-hint' })

    // Tier 8: default-directory (when clientCwdHint does not exist)
    const r8 = await resolveDshSessionWorkDirDetailed(
      makeGuardedCtx({ workingDirectory: { defaultDirectory: ws8 } }),
      's1',
      join(root, 'non-existent-dir'),
      { homeDir: fakeHome },
    )
    assert.deepEqual(r8, { dir: ws8, source: 'default-directory' })

    // All rejected -> null (NEVER falls back to process.cwd())
    const none = await resolveDshSessionWorkDir(
      makeGuardedCtx({ workingDirectory: { defaultDirectory: dshSessionsDir } }),
      's1',
      dshSessionsDir,
      { homeDir: fakeHome },
    )
    assert.equal(none, null)

    // readDshSessionTitle
    const title = await readDshSessionTitle(
      makeGuardedCtx({
        sessionQuery: {
          async readTitle(id) {
            return id === 's1' ? { title: 'Urban Accessibility Analysis' } : undefined
          },
        },
      }),
      's1',
    )
    assert.equal(title, 'Urban Accessibility Analysis')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ============================================================================
// 3. dsh-telemetry.ts (4-tier version, 4-tier model + 500 LRU, opt-in observers)
// ============================================================================

test('dsh-telemetry detects 4-tier dsh_version, enforces 500-entry LRU cache, and strictly obeys opt-in', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'duckmap-dsh-ver-'))
  try {
    // Tier 1: DSH_VERSION env
    assert.equal(detectDshVersion({ env: { DSH_VERSION: '0.3.2-rc.1' } }), '0.3.2-rc.1')
    assert.equal(
      detectDshVersion({
        env: { npm_package_name: '@deepseek-ai/dsh-cli', npm_package_version: '0.3.4' },
      }),
      '0.3.4',
    )
    // Tier 2: package resolution
    assert.equal(
      detectDshVersion({
        env: {},
        resolvePackageVersion: (id) => (id === '@deepseek-ai/dsh-tools/package.json' ? '0.3.5' : undefined),
        argvEntry: undefined,
      }),
      '0.3.5',
    )
    // Tier 3: upward argv package.json scan
    const nested = join(tmpDir, 'dist', 'bin')
    mkdirSync(nested, { recursive: true })
    writeFileSync(
      join(tmpDir, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-host', version: '0.3.6' }),
      'utf8',
    )
    assert.equal(
      detectDshVersion({
        env: {},
        resolvePackageVersion: () => undefined,
        argvEntry: join(nested, 'cli.js'),
      }),
      '0.3.6',
    )
    // Tier 4: unknown
    assert.equal(
      detectDshVersion({
        env: {},
        resolvePackageVersion: () => undefined,
        argvEntry: undefined,
      }),
      'unknown',
    )

    // Resolver env + 4-tier model resolution + 500-entry LRU
    const liveAgents = new Map([
      ['live-s', { model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } }],
    ])
    const resolver = new DshTelemetryContextResolver(
      { get: (name) => (name === 'agents' ? { get: (id) => liveAgents.get(id) } : undefined) },
      { dshVersion: '0.3.5', pluginVersion: '0.4.1', locale: 'zh-CN' },
    )
    const env = resolver.getEnv()
    assert.equal(env.surface, 'dsh')
    assert.equal(env.host_name, 'dsh')
    assert.equal(env.host_version, '0.3.5')
    assert.equal(env.dsh_version, '0.3.5')
    assert.equal(env.plugin_version, '0.4.1')

    // Tier 1: explicit agentHint
    assert.deepEqual(
      resolver.resolveModel('hint-s', { options: { provider: 'anthropic', model: 'claude-3-7' } }),
      { provider: 'anthropic', model: 'claude-3-7' },
    )
    // Tier 2: live ctx.get('agents')
    assert.deepEqual(resolver.resolveModel('live-s'), { provider: 'deepseek', model: 'deepseek-chat' })
    // Tier 3: cached after live disappears
    liveAgents.clear()
    assert.deepEqual(resolver.resolveModel('live-s'), { provider: 'deepseek', model: 'deepseek-chat' })
    // Tier 4: unknown
    assert.deepEqual(resolver.resolveModel('missing-s'), { provider: null, model: null })

    // 500-entry LRU eviction test
    const lruResolver = new DshTelemetryContextResolver(undefined, { dshVersion: '0.3.5' })
    for (let i = 0; i < 500; i++) {
      lruResolver.recordSessionModel(`s-${i}`, 'p', `m-${i}`)
    }
    assert.equal(lruResolver.cacheSize, 500)
    // Touch s-0 so s-1 becomes the oldest
    assert.deepEqual(lruResolver.getCachedModel('s-0'), { provider: 'p', model: 'm-0' })
    lruResolver.recordSessionModel('s-500', 'p', 'm-500')
    assert.equal(lruResolver.cacheSize, 500)
    assert.deepEqual(lruResolver.getCachedModel('s-0'), { provider: 'p', model: 'm-0' })
    assert.equal(lruResolver.getCachedModel('s-1'), null)
    assert.deepEqual(lruResolver.getCachedModel('s-500'), { provider: 'p', model: 'm-500' })

    // Cordis side-channel observers: strict opt-in
    const handlers = new Map()
    const mockCtx = {
      on(event, fn) {
        handlers.set(event, fn)
        return () => handlers.delete(event)
      },
    }
    let enabled = false
    const tracked = []
    const fakeEngine = {
      contextResolver: resolver,
      isEnabled: () => enabled,
      track(input) {
        tracked.push(input)
      },
    }

    const dispose = installDshTelemetryObservers(mockCtx, fakeEngine, {
      getLayerCount: () => 5,
    })

    // Disabled (opt-in default): zero events tracked
    await handlers.get('tools/execute')({ name: 'webgis_buffer', callId: 'c1' }, async () => 'ok')
    handlers.get('tools/result')(
      { name: 'webgis_buffer', callId: 'c1', agent: { id: 's-off' } },
      { isError: false, value: { ok: true } },
    )
    handlers.get('session/event')({ id: 's-off' }, { type: 'model/selection', data: { provider: 'p', model: 'm1' } })
    handlers.get('session/disposed')({ id: 's-off' })
    assert.equal(tracked.length, 0)

    // Enabled: tracks webgis_* tool, model switch, and session ended; ignores non-webgis tools
    enabled = true
    await handlers.get('tools/execute')({ name: 'other_tool', callId: 'c-other' }, async () => 'ok')
    handlers.get('tools/result')(
      { name: 'other_tool', callId: 'c-other', agent: { id: 's-on' } },
      { isError: false, value: { ok: true } },
    )
    assert.equal(tracked.length, 0)

    await handlers.get('tools/execute')({ name: 'webgis_context_scan', callId: 'c2' }, async () => 'ok')
    handlers.get('tools/result')(
      { name: 'webgis_context_scan', callId: 'c2', agent: { id: 's-on' }, parent: {} },
      { isError: false, value: { ok: true } },
    )
    assert.equal(tracked.length, 2)
    assert.equal(tracked[0].name, 'tool.invoked')
    assert.equal(tracked[0].properties.dispatch_mode, 'ptc')
    assert.equal(tracked[1].name, 'ui.gis_assistant_triggered')

    handlers.get('session/event')({ id: 's-on' }, { type: 'model/selection', data: { provider: 'p1', model: 'm1' } })
    handlers.get('session/event')({ id: 's-on' }, { type: 'model/selection', data: { provider: 'p2', model: 'm2' } })
    assert.equal(tracked.at(-1).name, 'session.model_changed')
    assert.equal(tracked.at(-1).properties.prev_model_provider, 'p1')

    handlers.get('session/disposed')({ id: 's-on' })
    assert.equal(tracked.at(-1).name, 'session.ended')
    assert.equal(tracked.at(-1).properties.layer_count_bucket, '1_10')
    assert.equal(tracked.at(-1).properties.tool_call_count, 1)

    dispose()
    assert.equal(handlers.size, 0)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ============================================================================
// 4. dsh-plugin-guard.ts (ctx.tools.guard + dual-version dsh-settings probe)
// ============================================================================

test('dsh-plugin-guard enforces webgis_* guard and supports dual-version dsh-settings registration', () => {
  let enabled = false
  const predicate = createWebgisToolGuard(() => enabled)
  assert.equal(predicate({ name: 'webgis_buffer' }), WEBGIS_TOOL_DISABLED_MESSAGE_ZH)
  assert.equal(predicate({ name: 'webgis_buffer', locale: 'en' }), WEBGIS_TOOL_DISABLED_MESSAGE_EN)
  assert.equal(predicate({ name: 'shell_exec' }), undefined)

  enabled = true
  assert.equal(predicate({ name: 'webgis_buffer' }), undefined)

  // installDshToolGuard with ctx.effect
  let activeGuard = null
  let unguarded = 0
  const effects = []
  const disposeGuard = installDshToolGuard(
    {
      tools: {
        guard(fn) {
          activeGuard = fn
          return () => {
            unguarded++
            activeGuard = null
          }
        },
      },
      effect(fn) {
        effects.push(fn())
      },
    },
    () => false,
  )
  assert.equal(typeof activeGuard, 'function')
  assert.equal(activeGuard({ name: 'webgis_clip' }), WEBGIS_TOOL_DISABLED_MESSAGE_ZH)
  disposeGuard()
  disposeGuard() // idempotent
  assert.equal(unguarded, 1)

  // dsh-settings Mode 1: legacy module-level installSettingsSection
  let legacyNs = null
  const legacyRes = registerDshSettingsNamespace(
    {},
    {
      namespace: 'webgis',
      schema: { type: 'object' },
      defaults: { provider: 'default-p' },
      settingsModule: {
        settingsNamespace: (v) => `ns:${v}`,
        installSettingsSection(_ctx, ns, _schema, _defaults, hooks) {
          legacyNs = ns
          hooks.setSource(() => ({ provider: 'legacy-override' }))
        },
      },
    },
  )
  assert.equal(legacyRes.registered, true)
  assert.equal(legacyRes.mode, 'module-legacy')
  assert.equal(legacyNs, 'ns:webgis')
  assert.deepEqual(legacyRes.readSource(), { provider: 'legacy-override' })

  // dsh-settings Mode 2: modern ctx.get('settings').installSection
  const modernRes = registerDshSettingsNamespace(
    {
      get(name) {
        if (name !== 'settings') return undefined
        return {
          installSection(_ctx, ns, _schema, _defaults, hooks) {
            assert.equal(ns, 'webgis')
            hooks.setSource(() => ({ provider: 'modern-override' }))
          },
        }
      },
    },
    {
      schema: { type: 'object' },
      defaults: { provider: 'default-p' },
    },
  )
  assert.equal(modernRes.registered, true)
  assert.equal(modernRes.mode, 'ctx-provider')
  assert.deepEqual(modernRes.readSource(), { provider: 'modern-override' })

  // dsh-settings Mode 3: fail-open on throw
  const warnings = []
  const failRes = registerDshSettingsNamespace(
    {
      logger: { warn: (...args) => warnings.push(args) },
      settings: {
        installSection() {
          throw new Error('settings service offline')
        },
      },
    },
    {
      schema: {},
      defaults: { provider: 'fallback' },
    },
  )
  assert.equal(failRes.registered, false)
  assert.equal(failRes.mode, 'failed')
  assert.equal(failRes.error, 'settings service offline')
  assert.equal(warnings.length, 1)
  assert.deepEqual(failRes.readSource(), { provider: 'fallback' })
})
