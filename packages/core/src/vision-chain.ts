/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 视觉委托链：给 webgis_get_pick 的截图分析提供「原生适配器 / 直连 HTTP(OpenAI 兼容)」双通道，
 * **仅走用户显式配置的后端**：主模型已具备视觉能力时整条链不会被调用（见 index.ts 的 modelSupportsImage 分流）；
 * 只有主模型是文本模型、且用户配了视觉端点时才作为兜底通路。未配置 = 明确失败，不做任何匿名转发。
 *
 * ⚠️ 曾有「内置 OVH 匿名免费端点」作为最后兜底，已删除：它会把用户的地图截图默认发往第三方端点，
 * 属于未经用户配置的外发行为，且每 IP 有严格限额、失败原因隐蔽。
 *
 * 移植自社区插件 @deepseek-ai 生态的 dsh-vision-router（MIT）：transport、失败分类、
 * 共享时间预算的写法与之同源，但裁剪为仅本插件需要的部分，未引入其熔断/图片记忆等机制。
 *
 * Vision delegation chain: gives webgis_get_pick's screenshot analysis two channels — native adapter and direct
 * HTTP (OpenAI-compatible) — and **only talks to backends the user explicitly configured**: when the main model
 * already supports images the chain is never invoked (see modelSupportsImage in index.ts); it is a fallback only
 * when the main model is text-only and the user configured a vision endpoint. Not configured = fail explicitly,
 * with no anonymous forwarding.
 *
 * ⚠️ A built-in anonymous OVH free endpoint once served as the last fallback and has been removed: it sent user map
 * screenshots to a third party by default, i.e. egress the user never configured, with strict per-IP limits and
 * opaque failure reasons.
 *
 * Ported from the community plugin dsh-vision-router (@deepseek-ai ecosystem, MIT): transport, failure taxonomy and
 * shared time budget follow the same design, trimmed to what this plugin needs (no circuit breaker or image memory).
 */
import type { HostRuntime } from './runtime/host-runtime.js'
import type { ExportImageRef } from '@duckmap/shared/wire-types'
import type { DuckMapLocale } from '@duckmap/shared/locale'

/** index.ts 的 PickState 的最小结构（避免与 index.ts 循环依赖）。 / Minimal shape of index.ts's PickState (avoids a circular import of index.ts). */
interface VisionPick {
  lng: number
  lat: number
}

/** index.ts 的 ScreenshotMeta 的最小结构。 / Minimal shape of index.ts's ScreenshotMeta. */
interface VisionShot {
  width: number
  height: number
  pin: { x: number; y: number }
  /** 图上是否画了红点（仅用户手动点击底图）。决定提示词提不提「红点」。 / Whether a red dot is drawn on the image (only when the user clicked the basemap). Decides whether the prompt mentions that dot. */
  pinned?: boolean
}

/** 直连 HTTP 的 OpenAI 兼容视觉端点描述。 / Description of a direct-HTTP OpenAI-compatible vision endpoint. */
export interface HttpVisionProvider {
  name: string
  baseURL: string
  model: string
  /** DSH 凭据引用 / 环境变量名；空 = 免 Key 直连（如内置 OVH 免费端点）。 / DSH credential reference or env-var name; empty = keyless direct call. */
  apiKeyEnv?: string
  maxTokens?: number
}

/** 一次视觉任务（整条链共享）的总时间预算。 / Total time budget for one vision task, shared by the whole chain. */
export const DEFAULT_VISION_TASK_TIMEOUT_MS = 45000
/** 单次后端调用的最长等待（公平份额上限；留给后续兜底时间）。 / Longest wait for a single backend call (fair-share cap that leaves time for later fallbacks). */
export const MAX_SINGLE_CALL_MS = 30000
/** 视觉答案的最大 token（提示词要求 200 字内，600 足够且快）。 / Max tokens for a vision answer (the prompt asks for <= 200 words; 600 is enough and fast). */
export const VISION_MAX_TOKENS = 600

/** 视觉失败分类：给工具结果一个「不要改措辞重试」的信号。 / Vision failure taxonomy: gives tool results a "do not retry with reworded prompts" signal. */
export type VisionFailureKind =
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'TIMEOUT'
  | 'SERVER'
  | 'INVALID_REQUEST'
  | 'NETWORK'
  | 'QUOTA'
  | 'OTHER'

const KIND_BY_PATTERN: Array<[VisionFailureKind, RegExp[]]> = [
  ['AUTH', [/\b401\b/, /\b403\b/, /unauthorized/i, /invalid api[ -]?key/i, /forbidden/i, /authentication/i]],
  ['RATE_LIMIT', [/\b429\b/, /rate.?limit/i, /too many requests/i]],
  ['TIMEOUT', [/abort/i, /timeout/i, /etimedout/i, /timed ?out/i, /deadline exceeded/i]],
  ['SERVER', [/\b500\b/, /\b502\b/, /\b503\b/, /\b504\b/, /bad gateway/i, /service unavailable/i]],
  ['INVALID_REQUEST', [/\b400\b/, /\b404\b/, /\b422\b/, /does not support image/i, /invalid model/i, /model not exist/i]],
  ['NETWORK', [/econn/i, /enotfound/i, /network/i, /fetch failed/i, /socket/i, /connection reset/i, /dns/i]],
  ['QUOTA', [/\b402\b/, /insufficient/i, /balance/i, /credits/i]],
]

/** 把一次后端失败归类到稳定 taxonomy（按 HTTP 状态码优先，其次错误文本）。 / Classify one backend failure into the stable taxonomy (HTTP status code first, then error text). */
export function classifyVisionFailure(error: unknown): VisionFailureKind {
  const status = (error as { status?: number } | null)?.status
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 402) return 'QUOTA'
  if (status === 400 || status === 404 || status === 422) return 'INVALID_REQUEST'
  if (status !== undefined && status >= 500 && status <= 599) return 'SERVER'
  const message = String((error && (error as Error).message) ?? error ?? '')
  for (const [kind, regexes] of KIND_BY_PATTERN) {
    if (regexes.some((re) => re.test(message))) return kind
  }
  return 'OTHER'
}

/**
 * 共享时间预算：整条链共用一个 deadline，每个后端只拿「当前剩余」的一部分，
 * 挂死的后端不会把整条链的时间全部耗光、饿死后续兜底。
 *
 * Shared time budget: the whole chain shares one deadline and each backend only gets a slice of the time still
 * remaining, so a hung backend never drains the budget and starves the later fallbacks.
 */
export function createDeadline(totalMs: number) {
  const started = Date.now()
  return {
    remaining(): number {
      return Math.max(0, totalMs - (Date.now() - started))
    },
    expired(): boolean {
      return Date.now() - started >= totalMs
    },
    signal(): AbortSignal {
      return AbortSignal.timeout(Math.max(1, totalMs - (Date.now() - started)))
    },
  }
}

/** OpenAI 兼容视觉消息：text + base64 image_url。 / OpenAI-compatible vision message: text + base64 image_url. */
export type OpenAIVisionMessage = { role: 'system'; content: string } | {
  role: 'user'
  content: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>
}

/** 构造 OpenAI 兼容视觉请求体：图钉截图 → base64 data URL + 提问文本。 / Build an OpenAI-compatible vision request: pinned screenshot -> base64 data URL plus the question text. */
export function buildOpenAIVisionMessages(imageBytes: Uint8Array, mediaType: string, prompt: string): OpenAIVisionMessage[] {
  const base64 = Buffer.from(imageBytes).toString('base64')
  return [{
    role: 'user',
    content: [
      { type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64}` } },
      { type: 'text', text: prompt },
    ],
  }]
}

export interface HttpCallOptions {
  maxTokens?: number
  signal?: AbortSignal
  /** 凭据引用 → 实际值；未提供时回退 process.env。 / Credential reference -> actual value; falls back to process.env when not provided. */
  resolveCredential?: (apiKeyEnv: string) => Promise<string | undefined>
}

/** 一次非流式 OpenAI 兼容 chat completion；apiKeyEnv 为空 = 免 Key 直连。 / One non-streaming OpenAI-compatible chat completion; empty apiKeyEnv = keyless direct call. */
export async function callOpenAICompatible(
  provider: HttpVisionProvider,
  messages: OpenAIVisionMessage[],
  options: HttpCallOptions = {},
): Promise<string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const apiKeyEnv = provider.apiKeyEnv ?? ''
  if (apiKeyEnv !== '') {
    let key = ''
    if (options.resolveCredential !== undefined) {
      key = (await options.resolveCredential(apiKeyEnv)) ?? ''
    }
    if (key === '' && typeof process !== 'undefined' && process.env) key = process.env[apiKeyEnv] ?? ''
    if (key === '') throw new Error(`http provider "${provider.name}": ${apiKeyEnv} is not set`)
    headers.authorization = `Bearer ${key}`
  }
  const body = {
    model: provider.model,
    messages,
    max_tokens: options.maxTokens ?? provider.maxTokens ?? VISION_MAX_TOKENS,
    stream: false,
  }
  const url = `${provider.baseURL.replace(/\/$/, '')}/chat/completions`
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300)
    const error = new Error(`http provider "${provider.name}": ${response.status} ${detail}`) as Error & { status?: number }
    error.status = response.status
    throw error
  }
  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: unknown; reasoning?: unknown } }>
  }
  const message = data.choices?.[0]?.message
  // 多段内容（content 为数组）时拼接 text 段；推理模型只回 reasoning（免费 OVH 的 / join the text parts when content is an array; when a reasoning model returns only reasoning (common with
  // Qwen3.5/3.6 常见）时退而取推理文本——总比判失败、烧掉整条链的兜底次数强。 / Qwen3.5/3.6 on a free OVH endpoint), fall back to the reasoning text — better than failing and burning a fallback slot of the chain.
  const content = message?.content
  let finalText = ''
  if (typeof content === 'string') {
    finalText = content
  } else if (Array.isArray(content)) {
    finalText = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
  } else if (typeof message?.reasoning === 'string' && message.reasoning.trim() !== '') {
    finalText = message.reasoning
  }
  if (finalText.trim() === '') throw new Error(`http provider "${provider.name}": unexpected response shape`)
  return finalText.trim()
}

/** 视觉分析的结构化结果：成功给 text；失败给 code + 尝试过的后端 + 原因。 / Structured vision analysis result: text on success; failure code plus attempted backends and reason on failure. */
export interface VisionAnalysisResult {
  ok: boolean
  text?: string
  code?: string
  attempted: string[]
  reason?: string
}

/** 链上所有后端都失败时，挑一个最说明问题的失败码。 / When every backend in the chain failed, pick the failure code that explains the most. */
export function failureCodeFor(kinds: VisionFailureKind[]): string {
  const set = new Set(kinds)
  if (set.size === 1) {
    const only = [...set][0]
    if (only === 'AUTH') return 'VISION_AUTH_FAILED'
    if (only === 'RATE_LIMIT') return 'VISION_RATE_LIMITED'
    if (only === 'TIMEOUT') return 'VISION_TIMEOUT'
  }
  return 'VISION_BACKEND_UNAVAILABLE'
}

/**
 * 原生适配器路径：把截图块 + 提示词发给 DSH 已注册的视觉 provider/model，
 * 收集 text 流。失败（finish error/aborted 且无输出）抛错，由链上层分类。
 *
 * Native adapter path: send the image block plus prompt to a vision provider/model registered in DSH and
 * collect the text stream. Failures (finish error/aborted with no output) throw and are classified by the caller.
 */
async function nativeVisionCall(
  runtime: HostRuntime,
  provider: string,
  model: string,
  ref: ExportImageRef,
  prompt: string,
  options: { signal: AbortSignal; maxTokens: number; system?: string },
): Promise<string> {
  if (runtime.vision.analyzeImageWithProvider) {
    return runtime.vision.analyzeImageWithProvider(provider, model, ref, prompt, {
      signal: options.signal,
      maxTokens: options.maxTokens,
      ...(options.system !== undefined ? { system: options.system } : {}),
    })
  }
  if (!runtime.vision.analyzeImage) {
    throw new Error('Host vision provider does not support native image analysis')
  }
  const buf = await runtime.workspace.readExportImage?.(ref)
  if (!buf) throw new Error('Failed to read screenshot image bytes')
  return runtime.vision.analyzeImage(
    buf.toString('base64'),
    ref.mediaType ?? ref.mimeType ?? 'image/png',
    prompt,
    {
      provider,
      model,
      signal: options.signal,
      maxTokens: options.maxTokens,
      ...(options.system !== undefined ? { system: options.system } : {}),
      ref,
    },
  )
}

/** 视觉配置（见 index.ts 的 Config.vision）：原生适配器或直连 HTTP。 / Vision config (see Config.vision in index.ts): native adapter or direct HTTP. */
export interface VisionConfig {
  provider?: string
  model?: string
  baseURL?: string
  apiKeyEnv?: string
}

/** 解析凭据：DSH credentials 服务优先，其次进程环境变量。 / Resolve a credential: the DSH credentials service first, then process environment variables. */
async function resolveCredentialValue(runtime: HostRuntime, apiKeyEnv: string): Promise<string | undefined> {
  try {
    const val = await runtime.credentials.get(apiKeyEnv)
    if (val) return val
  } catch { /* fallback to process.env */ }
  return process.env[apiKeyEnv] || undefined
}

/**
 * 走视觉委托链分析地图截图：只认用户配置的那**一个**后端 ——
 * vision.baseURL 存在 → 直连 HTTP；否则 provider/model → DSH 原生适配器；
 * 都没配 → 直接返回「no vision backend configured」，不外发任何请求。
 * 失败按 taxonomy 分类，返回结构化结果（让模型知道别改措辞重试）。
 *
 * Analyze a map screenshot through the vision delegation chain, using only the **single** backend the user configured:
 * vision.baseURL present -> direct HTTP; otherwise provider/model -> DSH native adapter;
 * neither configured -> return "no vision backend configured" without sending any request.
 * Failures are classified by the taxonomy and returned as a structured result (so the model knows not to retry with reworded prompts).
 */
export async function analyzeScreenshotChain(
  runtime: HostRuntime,
  vision: VisionConfig | null,
  pick: VisionPick,
  ref: ExportImageRef,
  shot: VisionShot,
  locale: DuckMapLocale = 'zh',
): Promise<VisionAnalysisResult> {
  // 红点只有用户手动点击底图时才画；捕获当前视野时图上没有任何标记， / The red dot is drawn only when the user clicked the basemap; a viewport capture has no marker on the image,
  // 提示词也必须说清楚，否则模型会把画面中心当成用户指定的位置。 / so the prompt must say so, otherwise the model treats the screen center as the user's intended location.
  // ⚠️ 只给经纬度、**不给像素坐标**：像素↔经纬度换算已停止开放，报像素只会引模型去谈像素精度， / ⚠️ Provide lon/lat only, **never pixel coordinates**: pixel-to-lon/lat conversion is no longer exposed, and reporting pixels only invites talk about pixel accuracy,
  // 而实测视觉模型不具备像素测量能力（16% 图宽 ≈ 234m 误差）。视觉这边只做「识别语义」。 / while measured vision models cannot measure pixels (~234 m error at 16% of image width). This side only identifies semantics.
  const where = shot.pinned
    ? (locale === 'en'
      ? 'The red dot marks the location the user clicked; '
      : '图中红色圆点是用户点击的关注位置，')
    : (locale === 'en'
      ? 'This image is a capture of the current viewport with **no markers** (do not assume a red dot or pin); the image center '
      : '这张图是当前视野的捕获，**图上没有任何标记**（不要假设有红点或图钉）；画面中心')
  const prompt = locale === 'en'
    ? `This is a screenshot of the user's map (no coordinate text appears on the image). ${where}corresponds to longitude/latitude (${pick.lng.toFixed(5)}, ${pick.lat.toFixed(5)}). `
      + 'Describe this map screenshot in English: what geographic area this is, visible place names/features, and what is near this location; '
      + 'then infer what place this most likely is. Keep the answer within 200 words.'
    : `这是用户地图的截图（截图上无文字坐标）。${where}`
      + `对应经纬度 (${pick.lng.toFixed(5)}, ${pick.lat.toFixed(5)})。`
      + '请用中文描述这张地图截图：这是什么地理区域、图上可见的地名/要素、该位置附近有什么，'
      + '并综合判断这个位置最可能是什么地方。回答控制在 200 字以内。'

  return requestScreenshotVision(runtime, vision, ref, prompt, { locale })
}

/** 单张截图的视觉调用，供地图描述和结构化目标定位共用。 / Vision call for a single screenshot, shared by map description and structured target locating. */
export async function requestScreenshotVision(
  runtime: HostRuntime,
  vision: VisionConfig | null,
  ref: ExportImageRef,
  prompt: string,
  options: { system?: string; maxTokens?: number; timeoutMs?: number; signal?: AbortSignal; locale?: DuckMapLocale } = {},
): Promise<VisionAnalysisResult> {
  const locale = options.locale ?? 'zh'
  const resolveCredential = (env: string) => resolveCredentialValue(runtime, env)
  const deadline = createDeadline(options.timeoutMs ?? DEFAULT_VISION_TASK_TIMEOUT_MS)
  const maxTokens = options.maxTokens ?? VISION_MAX_TOKENS
  const attempted: string[] = []
  const failures: Array<{ label: string; kind: VisionFailureKind }> = []

  /** 组装一条后端调用（label 用于诊断/失败汇总）。 / Build one backend call (the label is used for diagnostics and failure summaries). */
  const httpCall = (provider: HttpVisionProvider): (signal: AbortSignal) => Promise<string> => {
    return async (signal) => {
      const data = await runtime.workspace.readExportImage?.(ref)
      if (!data) throw Object.assign(new Error('无法读取截图数据'), { messageEn: 'Cannot read screenshot data' })
      const msgs = buildOpenAIVisionMessages(data, ref.mediaType ?? ref.mimeType ?? 'image/png', prompt)
      if (options.system) msgs.unshift({ role: 'system', content: options.system })
      return callOpenAICompatible(provider, msgs, {
        maxTokens,
        signal,
        resolveCredential,
      })
    }
  }
  const nativeCall = (provider: string, model: string): (signal: AbortSignal) => Promise<string> => {
    return (signal) => nativeVisionCall(runtime, provider, model, ref, prompt, { signal, maxTokens, system: options.system })
  }

  const backends: Array<{ label: string; run: (signal: AbortSignal) => Promise<string> }> = []
  if (vision?.baseURL && vision.model) {
    // 直连 HTTP 优先：baseURL 显式指定时不依赖 DSH 适配器。 / Direct HTTP comes first: an explicit baseURL needs no DSH adapter.
    backends.push({
      label: `${vision.provider ?? 'http'}/${vision.model}`,
      run: httpCall({ name: vision.provider ?? 'http', baseURL: vision.baseURL, model: vision.model, apiKeyEnv: vision.apiKeyEnv }),
    })
  } else if (vision?.provider && vision.model) {
    // 原生适配器：provider/model 需在 DSH 里注册过 adapter。 / Native adapter: the provider/model must have an adapter registered in DSH.
    backends.push({ label: `${vision.provider}/${vision.model}`, run: nativeCall(vision.provider, vision.model) })
  }

  for (const backend of backends) {
    attempted.push(backend.label)
    if (deadline.expired()) {
      failures.push({ label: backend.label, kind: 'TIMEOUT' })
      break
    }
    const callBudget = Math.min(deadline.remaining(), options.timeoutMs ?? MAX_SINGLE_CALL_MS)
    const signals = [deadline.signal(), AbortSignal.timeout(callBudget)]
    if (options.signal) signals.push(options.signal)
    const signal = AbortSignal.any(signals)
    let textOut = ''
    try {
      signal.throwIfAborted()
      textOut = await backend.run(signal)
      signal.throwIfAborted()
    } catch (err) {
      const kind = classifyVisionFailure(err)
      failures.push({ label: backend.label, kind })
      runtime.logger.warn?.('[webgis] 视觉后端 %s 失败(%s): %s', backend.label, kind,
        err instanceof Error ? err.message : String(err))
      continue
    }
    if (textOut.trim()) {
      return { ok: true, text: textOut.trim(), attempted }
    }
    failures.push({ label: backend.label, kind: 'INVALID_REQUEST' }) // 空回答：按请求无效处理 / Empty answer: treated as an invalid request
  }

  const kinds = failures.map((f) => f.kind)
  return {
    ok: false,
    code: failureCodeFor(kinds),
    attempted,
    reason: failures.length > 0
      ? failures.map((f) => `${f.label}: ${f.kind}`).join(locale === 'en' ? '; ' : '；')
      : (locale === 'en' ? 'no vision backend configured' : '未配置视觉后端'),
  }
}
