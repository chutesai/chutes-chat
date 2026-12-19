/**
 * The model turn in the browser, end to end encrypted: the browser's counterpart of `/messages/send`,
 * `/messages/summarize`, `/titles/generate` and `/images/generate`, so that our servers relay only ciphertext:
 *
 * - context fitting and summaries (lib/context), the date line and role coercion;
 * - the request (sampling parameters filtered and clamped from the catalog, `max_tokens` capped, thinking through
 *   `chat_template_kwargs`, system messages normalized), sealed to a verified instance (transport.ts);
 * - the stream normalized (reasoning as `<think>`, closed only on real content; tool-call fragments accumulated by
 *   index; an in-band error is a generation error);
 * - the tool loop: image generation on the E2E transport, and web search through the search VM endpoint, sealed
 *   with E2E v2 to a VM this browser verified (lib/websearch);
 * - titles and image mode.
 *
 * `sendMessageE2E` keeps `api.sendMessage`'s contract (the same callbacks, never throws), so the stores call either
 * one the same way. There is no fallback to plaintext: a model without a verified instance fails with "Nothing was
 * sent".
 */

import * as api from '../api'
import { auth } from '../auth'
import { sanitizeCitations, type E2ERecord } from '../message-payload'
import type { ModelInfo } from '../types'
import { modelSupportsTools } from '../types'
import {
  annotateImageHandles,
  DEFAULT_SUMMARY_MODEL,
  ImagesNotAcceptedError,
  modelFactsFrom,
  normalizeSystemMessages,
  prepareTurn,
  resolveContextTrimSettings,
  splitReasoningEntry,
  stripPrivatePartFields,
  stripReasoningText,
  SummarizationError,
  summarizeNow,
  SummarizeNowRefused,
  type ChatMessage,
  type ContextTrimSettings,
  type ImageHandle,
  type ModelFacts,
  type SummaryAnswer,
  type SummaryCall,
} from '../context'
import { useChatListStore } from '../stores/chatListStore'
import { useMessageGraphStore } from '../stores/messageGraphStore'
import { useUserSettingsStore } from '../stores/userSettingsStore'
import type { InstanceVerdict } from './attest-types'
import { b64decode, b64encode } from './bytes'
import { E2EAccountError, E2EUnavailable } from './instances'
import { defaultE2EImageModel, e2eChuteFor, e2eImageModel, type E2EImageModel } from './models'
import { served } from './served'
import { bufferedRepliesEnabled } from './strict'
import { E2ECallError, e2eCall, type E2EErrorKind } from './transport'
import { synthesizeEvents } from './v1-stream'
import { searchPinned } from '../websearch/pin'

// ---------------------------------------------------------------------------
// Records and errors
// ---------------------------------------------------------------------------

/** The verdict summary a reply stores inside its ciphertext. */
export function e2eRecordOf(verdict: InstanceVerdict): E2ERecord {
  return {
    protocol: 'v1',
    level: verdict.level === 'strong' ? 'strong' : 'vm',
    chute_id: verdict.chuteId,
    instance_id: verdict.instanceId,
    verified_at: new Date(verdict.verifiedAt).toISOString(),
    ...(verdict.measurement ? { measurement: `${verdict.measurement.name} (${verdict.measurement.version})` } : {}),
    ...(verdict.layout ? { layout: verdict.layout } : {}),
    ...(verdict.gpuMode ? { gpu_mode: verdict.gpuMode } : {}),
    ...(verdict.gpus ? { gpus: verdict.gpus } : {}),
    ...(verdict.tcbStatus ? { tcb: verdict.tcbStatus } : {}),
    ...(verdict.evidenceSha256 ? { evidence_sha256: verdict.evidenceSha256 } : {}),
    verifier: verdict.verifier.slice(0, 200),
  }
}

/** A sentence and a kind the chat already knows how to show, for any failure of an E2E call. */
export function describeE2EError(error: unknown): { message: string; kind: api.SseErrorKind | 'e2e_stream_corrupt' } {
  if (error instanceof E2EUnavailable) return { message: error.message, kind: 'model_unavailable' }
  if (error instanceof E2EAccountError) {
    const kind = error.kind
    return { message: api.formatSseError('', kind), kind }
  }
  if (error instanceof E2ECallError) {
    const kind = kindOf(error.kind)
    return { message: error.message || api.formatSseError('', kind as api.SseErrorKind), kind }
  }
  if (error instanceof ImagesNotAcceptedError) return { message: error.message, kind: 'bad_request' }
  if (error instanceof SummarizationError) return { message: error.message, kind: 'summarization_failed' }
  return { message: error instanceof Error && error.message ? error.message : 'Generation failed', kind: undefined }
}

function kindOf(kind: E2EErrorKind): api.SseErrorKind | 'e2e_stream_corrupt' {
  switch (kind) {
    case 'e2e_unavailable':
      return 'model_unavailable'
    case 'request_too_large':
      return 'bad_request'
    case 'aborted':
      return 'aborted'
    default:
      return kind
  }
}

const isAbort = (error: unknown, signal?: AbortSignal) =>
  Boolean(signal?.aborted) || (error instanceof DOMException && error.name === 'AbortError')

/** Errors the summarizer and the title loop pass up unchanged: billing refusals, and a stop (Stop or sign-out). */
const isPassThroughError = (error: unknown) =>
  (error instanceof E2ECallError && (error.kind === 'chutes_balance' || error.kind === 'chutes_auth' || error.kind === 'chutes_billing_required'))
  || error instanceof E2EAccountError
  || (error instanceof DOMException && error.name === 'AbortError')

// ---------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------

const SAMPLING_RANGES: Record<string, [number, number]> = {
  temperature: [0.0, 2.0],
  top_p: [0.0, 1.0],
  top_k: [-1, 250],
  min_p: [0.0, 1.0],
  repetition_penalty: [0.5, 2.0],
  frequency_penalty: [-2.0, 2.0],
  presence_penalty: [-2.0, 2.0],
}
const DEFAULT_SAMPLING_PARAMETERS = ['temperature', 'top_p', 'top_k', 'repetition_penalty', 'frequency_penalty', 'presence_penalty']

export interface CompletionOptions {
  model: string
  messages: ChatMessage[]
  info: ModelInfo | undefined
  facts: ModelFacts
  stream: boolean
  /** null: no max_tokens (the engine decides). */
  maxTokens: number | null
  sampling?: Record<string, number | undefined | null>
  enableThinking?: boolean
  tools?: unknown[]
  toolChoice?: unknown
  responseFormat?: Record<string, unknown> | null
  continueFinalMessage?: boolean
}

/** The chat-completions body sent to the instance. */
export function completionPayload(options: CompletionOptions): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: options.model,
    messages: normalizeSystemMessages(options.messages),
    stream: options.stream,
  }
  let maxTokens = options.maxTokens
  if (maxTokens !== null && maxTokens < 0) maxTokens = 1024
  if (maxTokens !== null && maxTokens > 0) payload.max_tokens = Math.min(maxTokens, options.facts.maxOutputLength ?? 16384)
  const supported = options.info?.supported_sampling_parameters?.length ? options.info.supported_sampling_parameters : DEFAULT_SAMPLING_PARAMETERS
  for (const [param, value] of Object.entries(options.sampling ?? {})) {
    if (value === undefined || value === null || !Number.isFinite(value)) continue
    const range = SAMPLING_RANGES[param]
    if (!range || !supported.includes(param)) continue
    payload[param] = Math.max(range[0], Math.min(range[1], value))
  }
  if (options.responseFormat) payload.response_format = options.responseFormat
  if (options.tools?.length) {
    payload.tools = options.tools
    payload.tool_choice = options.toolChoice ?? 'auto'
  }
  if (options.continueFinalMessage) {
    // vLLM continues the last assistant message only without a new generation prompt.
    payload.continue_final_message = true
    payload.add_generation_prompt = false
  }
  // An instance reads the chat template's own switch, not llm.chutes.ai's `X-Enable-Thinking` header.
  if (options.enableThinking && options.model.includes('NousResearch')) {
    payload.chat_template_kwargs = { keep_cots: true }
  } else if (options.enableThinking === false) {
    payload.chat_template_kwargs = { enable_thinking: false, thinking: false }
  } else if (options.enableThinking === true) {
    payload.chat_template_kwargs = { enable_thinking: true, thinking: true }
  }
  return payload
}

// ---------------------------------------------------------------------------
// Stream normalization
// ---------------------------------------------------------------------------

interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/** An in-band error from the instance (sealed, so its text is the model server's own). */
export class GenerationStreamError extends Error {
  constructor(readonly kind: api.GenerationErrorKind, message: string) {
    super(message)
    this.name = 'GenerationStreamError'
  }
}

function inBandError(value: unknown): GenerationStreamError {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const message = typeof record.message === 'string' ? record.message : typeof value === 'string' ? value : 'The model returned an error.'
  const code = Number(record.code ?? record.status)
  const text = message.slice(0, 500)
  if (/context length|maximum context|too many tokens|max_tokens/i.test(text)) return new GenerationStreamError('context_too_long', text)
  if (code === 429) return new GenerationStreamError('rate_limited', text)
  if (code === 400) return new GenerationStreamError('bad_request', text)
  return new GenerationStreamError('upstream_error', text)
}

function deltaReasoning(delta: Record<string, unknown>): string | null {
  for (const key of ['reasoning_content', 'reasoning']) {
    const value = delta[key]
    if (typeof value === 'string' && value) return value
  }
  return null
}

export class CompletionNormalizer {
  private inReasoning = false
  private ownTags = false
  private everReasoning = false
  private reasoning = ''
  private calls = new Map<number, { id: string | null; name: string; arguments: string }>()
  finishReason: string | null = null

  /** One decrypted event; the texts to show, in order. Throws GenerationStreamError for an in-band error. */
  push(event: Record<string, unknown>): string[] {
    const choices = Array.isArray(event.choices) ? event.choices : []
    if (choices.length === 0) {
      if (event.error !== undefined && event.error !== null) throw inBandError(event.error)
      return []
    }
    const choice = (choices[0] && typeof choices[0] === 'object' ? choices[0] : {}) as Record<string, unknown>
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) this.finishReason = choice.finish_reason
    const delta = (choice.delta && typeof choice.delta === 'object' ? choice.delta : {}) as Record<string, unknown>
    this.accumulate(delta.tool_calls)
    const out: string[] = []
    const reasoning = deltaReasoning(delta)
    const content = delta.content
    if (reasoning) {
      this.everReasoning = true
      this.reasoning += reasoning
      if (reasoning.includes('<think>')) this.ownTags = true
      if (!this.inReasoning) {
        this.inReasoning = true
        if (!this.ownTags) out.push('<think>')
      }
      out.push(reasoning)
      // One delta can end the reasoning and start the reply (Amazon-FMR/Ergo-TEE's last reasoning delta carries the
      // reply's first text): the reply follows the reasoning. Only content that repeats the reasoning is a duplicate.
      if (typeof content === 'string' && content && content !== reasoning) {
        const closing = this.closing()
        if (closing) out.push(closing)
        this.inReasoning = false
        out.push(content)
      }
      return out
    }
    if (typeof content === 'string' && content) {
      if (this.inReasoning && this.everReasoning) {
        const closing = this.closing()
        if (closing) out.push(closing)
        this.inReasoning = false
      }
      out.push(content)
    } else if (typeof content === 'string' && !this.inReasoning) {
      out.push(content)
    }
    return out
  }

  private closing(): string | null {
    if (!this.inReasoning || this.reasoning.includes('</think>')) return null
    if (!this.ownTags) return '</think>'
    return this.reasoning.includes('<think>') ? '</think>' : null
  }

  private accumulate(fragments: unknown): void {
    if (!Array.isArray(fragments)) return
    fragments.forEach((raw, position) => {
      if (!raw || typeof raw !== 'object') return
      const fragment = raw as Record<string, unknown>
      const index = typeof fragment.index === 'number' && Number.isInteger(fragment.index) ? fragment.index : position
      const call = this.calls.get(index) ?? { id: null, name: '', arguments: '' }
      this.calls.set(index, call)
      if (typeof fragment.id === 'string' && fragment.id) call.id = fragment.id
      const fn = fragment.function && typeof fragment.function === 'object' ? (fragment.function as Record<string, unknown>) : null
      if (fn) {
        if (typeof fn.name === 'string') call.name += fn.name
        if (typeof fn.arguments === 'string') call.arguments += fn.arguments
        else if (fn.arguments && typeof fn.arguments === 'object') call.arguments += JSON.stringify(fn.arguments)
      }
    })
  }

  /** The end of the stream: a closing tag if one is open, the finished tool calls. */
  finish(): { closing: string | null; toolCalls: ToolCall[] } {
    const closing = this.closing()
    this.inReasoning = false
    const toolCalls: ToolCall[] = []
    for (const index of [...this.calls.keys()].sort((a, b) => a - b)) {
      const call = this.calls.get(index)!
      if (!call.name) continue
      toolCalls.push({ id: call.id ?? `call_${index}`, type: 'function', function: { name: call.name, arguments: call.arguments || '{}' } })
    }
    return { closing, toolCalls }
  }
}

// ---------------------------------------------------------------------------
// The tool loop
// ---------------------------------------------------------------------------

export const MAX_TOOL_ROUNDS = 4
export const TOOL_CALLS_PER_ROUND_MAX = 4
export const IMAGES_PER_TURN_MAX = 4
const MAX_INPUT_HANDLES = 4

export const GENERATE_IMAGE_TOOL = {
  type: 'function',
  function: {
    name: 'generate_image',
    description:
      'Generate an image from a text prompt, or edit images already in the conversation. To edit, remix or restyle an image, pass its handle (shown as [Image handle: imageN] right before the image) in input_images and describe the result in prompt. Never invent handles and never put URLs or base64 in input_images.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'A detailed description of the image, or of the edit to make.' },
        input_images: {
          type: 'array',
          items: { type: 'string' },
          maxItems: MAX_INPUT_HANDLES,
          description: 'Handles (e.g. ["image1"]) of images to edit. Omit to create a new image.',
        },
      },
      required: ['prompt'],
    },
  },
}

export const WEB_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'web_search',
    description: 'Search the web for current information. Use it for recent events, facts you are not sure about, or when the user asks you to look something up.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'The search query' } },
      required: ['query'],
    },
  },
}

export interface ToolSettings {
  webSearch?: boolean
  generateImage: boolean
  imageModel?: string
  imageEditModel?: string
}

/** The tool definitions offered this turn: web search first, then image generation. */
export function toolDefinitions(settings: ToolSettings): unknown[] {
  return [...(settings.webSearch ? [WEB_SEARCH_TOOL] : []), ...(settings.generateImage ? [GENERATE_IMAGE_TOOL] : [])]
}

export function toolSystemNote(settings: ToolSettings): string {
  const lines = ['You have tools for this message. Call one only when the request needs it.']
  if (settings.webSearch) {
    lines.push(
      "- web_search: the user turned web search on, so search for anything current or factual you aren't sure about. Base your answer on the results and link the sources you use.",
    )
  }
  if (settings.generateImage) {
    lines.push(
      '- generate_image: the user turned image generation on. To change an image that is already in the conversation, pass its handle in input_images. Once an image is generated the user already sees it: reply with at most one short sentence, and never mention image handles.',
    )
  }
  return lines.join('\n')
}

export function addToolNote(messages: ChatMessage[], settings: ToolSettings): ChatMessage[] {
  const note = toolSystemNote(settings)
  const first = messages[0]
  if (first && first.role === 'system' && typeof first.content === 'string') {
    return [{ ...first, content: `${first.content}\n\n${note}` }, ...messages.slice(1)]
  }
  return [{ role: 'system', content: note }, ...messages]
}

/** One leading `<think>` block for a reply streamed over several rounds. */
export function mergeReasoningBlocks(text: string): string {
  const blocks: string[] = []
  const visible: string[] = []
  let position = 0
  for (;;) {
    const open = text.indexOf('<think>', position)
    if (open === -1) {
      visible.push(text.slice(position))
      break
    }
    const close = text.indexOf('</think>', open + '<think>'.length)
    if (close === -1) return text
    visible.push(text.slice(position, open))
    blocks.push(text.slice(open + '<think>'.length, close).trim())
    position = close + '</think>'.length
  }
  if (blocks.length <= 1 && (blocks.length === 0 || text.trimStart().startsWith('<think>'))) return text
  const reasoning = blocks.filter(Boolean).join('\n\n')
  const body = visible.join('').trim()
  return (reasoning ? `<think>${reasoning}</think>` : '') + body
}

function toolMessage(callId: string, name: string, payload: Record<string, unknown>): ChatMessage {
  return { role: 'tool', tool_call_id: callId, name, content: JSON.stringify(payload) }
}

function parseArguments(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Images over E2E
// ---------------------------------------------------------------------------

export class ImageToolError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message)
    this.name = 'ImageToolError'
  }
}

export function sniffImageMime(data: Uint8Array): string | null {
  const starts = (...bytes: number[]) => bytes.every((b, i) => data[i] === b)
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (starts(0x52, 0x49, 0x46, 0x46) && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) return 'image/webp'
  if (starts(0x47, 0x49, 0x46, 0x38) && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61) return 'image/gif'
  return null
}

export function imageDimensions(data: Uint8Array): [number, number] | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  try {
    if (sniffImageMime(data) === 'image/png' && String.fromCharCode(...data.subarray(12, 16)) === 'IHDR') return [view.getUint32(16), view.getUint32(20)]
    if (sniffImageMime(data) === 'image/gif') return [view.getUint16(6, true), view.getUint16(8, true)]
    if (sniffImageMime(data) === 'image/webp') {
      const chunk = String.fromCharCode(...data.subarray(12, 16))
      if (chunk === 'VP8X') return [(data[24]! | (data[25]! << 8) | (data[26]! << 16)) + 1, (data[27]! | (data[28]! << 8) | (data[29]! << 16)) + 1]
      if (chunk === 'VP8 ') return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff]
      if (chunk === 'VP8L') {
        const bits = view.getUint32(21, true)
        return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1]
      }
      return null
    }
    if (data[0] === 0xff && data[1] === 0xd8) {
      let index = 2
      while (index + 9 < data.length) {
        if (data[index] !== 0xff) {
          index += 1
          continue
        }
        const marker = data[index + 1]!
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          index += 2
          continue
        }
        const length = view.getUint16(index + 2)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return [view.getUint16(index + 7), view.getUint16(index + 5)]
        }
        index += 2 + length
      }
    }
  } catch {
    return null
  }
  return null
}

function snap(value: number, spec: E2EImageModel): number {
  const clamped = Math.max(spec.minSize, Math.min(spec.maxSize, Math.round(value)))
  const snapped = Math.round(clamped / 16) * 16
  return Math.max(spec.minSize, Math.min(spec.maxSize, snapped))
}

function parseSize(size: string | undefined, spec: E2EImageModel): [number, number] | null {
  if (!size) return null
  const match = /^(\d+)x(\d+)$/i.exec(size.trim())
  if (!match || Number(match[1]) <= 0 || Number(match[2]) <= 0) throw new ImageToolError('invalid_request', 'size must look like "1024x1024"')
  return [snap(Number(match[1]), spec), snap(Number(match[2]), spec)]
}

function sizeLike(dimensions: [number, number] | null, spec: E2EImageModel): [number, number] {
  if (!dimensions || dimensions[0] <= 0 || dimensions[1] <= 0) return [spec.defaultSize, spec.defaultSize]
  const scale = spec.defaultSize / Math.max(...dimensions)
  return [snap(dimensions[0] * scale, spec), snap(dimensions[1] * scale, spec)]
}

const DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/i
const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024

function decodeInput(url: string): { b64: string; bytes: Uint8Array } {
  const match = DATA_URL.exec(url)
  if (!match) throw new ImageToolError('invalid_request', 'input_images: not an image data URL')
  if (match[2]!.length > (MAX_INPUT_IMAGE_BYTES * 4) / 3 + 4) throw new ImageToolError('invalid_request', 'An input image is too large.')
  try {
    return { b64: match[2]!, bytes: b64decode(match[2]!) }
  } catch {
    throw new ImageToolError('invalid_request', 'An input image is not valid base64.')
  }
}

async function availableImageModels(): Promise<{ ids: string[] | null; defaults: { generate?: string | null; edit?: string | null } }> {
  try {
    const catalog = await api.getImageModels()
    return { ids: catalog.models.map((model) => model.id), defaults: catalog.defaults }
  } catch {
    return { ids: null, defaults: {} }
  }
}

export interface E2EImageResult extends api.GeneratedImageResult {
  verdict: InstanceVerdict
}

/** One image with exactly the named model (generate, or edit with inputs), sealed to a verified image chute. */
export async function generateImageE2E(params: {
  model?: string | null
  prompt: string
  inputImages?: string[]
  size?: string
  signal?: AbortSignal
  chatId?: string | null
}): Promise<E2EImageResult> {
  const inputs = params.inputImages ?? []
  const kind = inputs.length ? 'edit' : 'generate'
  const available = await availableImageModels()
  const id = params.model || (kind === 'edit' ? available.defaults.edit : available.defaults.generate) || defaultE2EImageModel(kind, available.ids)?.id
  const spec = e2eImageModel(id, kind)
  if (!spec) {
    const other = e2eImageModel(id, kind === 'edit' ? 'generate' : 'edit')
    if (other) {
      throw new ImageToolError('invalid_request', kind === 'edit' ? `${id} can't edit images. Pick an edit model.` : `${id} edits images: attach an image, or pick a generation model.`)
    }
    throw new ImageToolError('model_unavailable', 'No image model is available right now.')
  }
  const prompt = params.prompt.trim()
  if (!prompt) throw new ImageToolError('invalid_request', 'The prompt is empty.')
  const maxPrompt = spec.promptMaxLength ?? 4000
  if ([...prompt].length > maxPrompt) throw new ImageToolError('invalid_request', `${spec.name} takes prompts of up to ${maxPrompt} characters.`)
  if (inputs.length > spec.maxInputs) {
    throw new ImageToolError('invalid_request', `${spec.name} takes at most ${spec.maxInputs} input image${spec.maxInputs !== 1 ? 's' : ''}.`)
  }
  const decoded = inputs.map(decodeInput)
  const [width, height] = parseSize(params.size, spec) ?? (decoded.length ? sizeLike(imageDimensions(decoded[0]!.bytes), spec) : [spec.defaultSize, spec.defaultSize])
  const body: Record<string, unknown> = { prompt, width, height }
  if (decoded.length) {
    if (spec.inputField === 'image_b64s') body.image_b64s = decoded.map((input) => input.b64)
    else body.image_b64 = decoded[0]!.b64
  }
  const result = await e2eCall({ chuteId: spec.chuteId, modelName: spec.name, chatId: params.chatId ?? null, path: spec.path, body, stream: false, signal: params.signal })
  let data: Uint8Array | null = result.body ?? null
  if (data && data[0] === 0x7b) {
    // A JSON answer: {"image": b64} or {"images": [b64]}, maybe as data: URLs.
    try {
      const value = JSON.parse(new TextDecoder().decode(data)) as { image?: unknown; images?: unknown }
      let encoded = typeof value.image === 'string' ? value.image : Array.isArray(value.images) && typeof value.images[0] === 'string' ? value.images[0] : null
      if (encoded?.startsWith('data:')) encoded = encoded.split(',', 2)[1] ?? ''
      data = encoded ? b64decode(encoded) : null
    } catch {
      data = null
    }
  }
  if (!data || data.length === 0) throw new ImageToolError('upstream_error', `${spec.name} returned no image. Try again.`)
  const mime = sniffImageMime(data)
  if (!mime) throw new ImageToolError('upstream_error', `${spec.name} returned something that isn't an image. Try again.`)
  const actual = imageDimensions(data) ?? [width, height]
  return { b64: b64encode(data), mime, model: spec.id, width: actual[0], height: actual[1], verdict: result.verdict }
}

// ---------------------------------------------------------------------------
// One streamed completion round
// ---------------------------------------------------------------------------

interface RoundResult {
  text: string
  toolCalls: ToolCall[]
  finishReason: string | null
  verdict: InstanceVerdict
}

async function completionRound(options: {
  chuteId: string
  model: string
  chatId: string | null
  payload: Record<string, unknown>
  onText: (text: string) => void
  onInstance?: (verdict: InstanceVerdict) => void
  signal: AbortSignal
  buffered?: boolean
}): Promise<RoundResult> {
  const normalizer = new CompletionNormalizer()
  let text = ''
  const emit = (piece: string) => {
    if (!piece) return
    text += piece
    options.onText(piece)
  }
  let failure: unknown = null
  const onEvent = (event: Record<string, unknown>) => {
    if (failure) return
    try {
      for (const piece of normalizer.push(event)) emit(piece)
    } catch (error) {
      failure = error
    }
  }
  const result = await e2eCall({
    chuteId: options.chuteId,
    modelName: options.model,
    chatId: options.chatId,
    path: '/v1/chat/completions',
    body: { ...options.payload, stream: !options.buffered },
    stream: !options.buffered,
    onEvent,
    onInstance: options.onInstance,
    signal: options.signal,
  })
  if (options.buffered && result.body) {
    let answer: Record<string, unknown>
    try {
      answer = JSON.parse(new TextDecoder().decode(result.body)) as Record<string, unknown>
    } catch {
      throw new E2ECallError('upstream_error', 'The model returned an answer that is not JSON.')
    }
    if (answer.error !== undefined && !Array.isArray(answer.choices)) throw inBandError(answer.error)
    for (const event of synthesizeEvents(answer)) onEvent(event)
  }
  if (failure) throw failure
  const { closing, toolCalls } = normalizer.finish()
  if (closing) emit(closing)
  return { text, toolCalls, finishReason: normalizer.finishReason, verdict: result.verdict }
}

// ---------------------------------------------------------------------------
// Settings and catalog
// ---------------------------------------------------------------------------

function trimSettingsFor(chatId: string): ContextTrimSettings {
  const graph = useMessageGraphStore.getState()
  const chat = graph.currentChat?.id === chatId ? graph.currentChat : useChatListStore.getState().chats.find((row) => row.id === chatId)
  const user = useUserSettingsStore.getState()
  return resolveContextTrimSettings(chat?.model_settings ?? null, user.contextDefaults, user.defaultModelSettings)
}

async function catalog(): Promise<ModelInfo[]> {
  try {
    return await api.getAvailableModels()
  } catch {
    return []
  }
}

/** The summarizer's model call, end-to-end encrypted to the summary model (the default TEE one when the chosen model
 * has no E2E chute: a summary never leaves the browser in plaintext). */
function summaryCall(models: ModelInfo[], chatId: string | null): SummaryCall {
  return async (request, signal): Promise<SummaryAnswer> => {
    const model = e2eChuteFor(request.model) ? request.model : DEFAULT_SUMMARY_MODEL
    const chuteId = e2eChuteFor(model)!
    const info = models.find((entry) => entry.id === model)
    const payload = completionPayload({
      model,
      messages: request.messages,
      info,
      facts: modelFactsFrom(info),
      stream: true,
      maxTokens: request.maxTokens ?? null,
      sampling: { temperature: request.temperature ?? undefined },
      responseFormat: request.responseFormat ?? null,
    })
    const round = await completionRound({ chuteId, model, chatId, payload, onText: () => {}, signal: signal ?? new AbortController().signal })
    return { text: stripReasoningText(round.text), finishReason: round.finishReason }
  }
}

// ---------------------------------------------------------------------------
// sendMessage over E2E
// ---------------------------------------------------------------------------

export { bufferedRepliesEnabled } from './strict'

/**
 * `api.sendMessage`'s contract, end to end encrypted to a verified instance of `chuteId`. Never throws: every failure
 * is reported through `onError`. Nothing is sent when no instance verifies.
 */
export async function sendMessageE2E(params: api.SendMessageParams, chuteId: string): Promise<void> {
  const controller = new AbortController()
  let finished = false
  let partial = ''
  const finish = (deliver: () => void) => {
    if (finished) return
    finished = true
    deliver()
  }
  const stop = () => {
    controller.abort(new DOMException('The call was stopped.', 'AbortError'))
    finish(() => params.onError('aborted', 'aborted', partial))
  }
  if (params.signal?.aborted) {
    params.onError('aborted', 'aborted')
    return
  }
  params.signal?.addEventListener('abort', stop, { once: true })
  try {
    const models = await catalog()
    const info = models.find((model) => model.id === params.model)
    const facts = (model: string) => modelFactsFrom(models.find((entry) => entry.id === model))
    const isContinue = Boolean(params.continueFinalMessage)
    const prepared = await prepareTurn({
      model: params.model,
      systemPrompt: params.systemPrompt,
      messageHistory: params.messageHistory,
      userMessage: params.message,
      continueFinalMessage: isContinue,
      requestedMaxTokens: params.maxTokens,
      cachedSummary: params.cachedSummary,
      settings: trimSettingsFor(params.chatId),
      facts,
      summarize: summaryCall(models, params.chatId),
      isPassThroughError,
      signal: controller.signal,
    })
    if (finished) return
    params.onContextStats?.(prepared.contextStats)
    params.onStart?.(undefined)

    // Web search only when the session offers it and this build pins the search VMs' measurement key (searchPinned):
    // without a pinned key no VM can be verified, so the tool is never offered.
    const webSearch = Boolean(params.tools?.web_search) && auth.getUser()?.web_search_enabled === true && searchPinned()
    const generateImage = Boolean(params.tools?.generate_image)
    const tools: ToolSettings | null =
      (webSearch || generateImage) && !isContinue && modelSupportsTools(info)
        ? { webSearch, generateImage, imageModel: params.tools?.image_model, imageEditModel: params.tools?.image_edit_model }
        : null
    let messages = prepared.messages
    let handles: Record<string, ImageHandle> = {}
    if (tools?.generateImage) [messages, handles] = annotateImageHandles(messages)
    if (tools) messages = addToolNote(messages, tools)
    messages = stripPrivatePartFields(messages)
    const splitReasoning = facts(params.model).supportsReasoning

    const sampling = { temperature: params.temperature, ...(params.samplingParams ?? {}) }
    const conversation = [...messages]
    const buffered = bufferedRepliesEnabled()
    let rounds = 0
    let imagesUsed = 0
    let separatorPending = false
    let full = ''
    let finishReason: string | null = null
    let recorded = false
    const onInstance = (verdict: InstanceVerdict) => {
      served(verdict)
      if (recorded) return
      recorded = true
      params.onE2E?.(e2eRecordOf(verdict))
    }
    const onText = (text: string) => {
      if (finished) return
      if (separatorPending) {
        separatorPending = false
        full += '\n\n'
        partial = full
        params.onChunk('\n\n')
      }
      full += text
      partial = full
      params.onChunk(text)
    }

    for (;;) {
      const payload = completionPayload({
        model: params.model,
        messages: conversation,
        info,
        facts: facts(params.model),
        stream: true,
        maxTokens: prepared.effectiveMaxTokens,
        sampling,
        enableThinking: params.enableThinking,
        tools: tools ? toolDefinitions(tools) : undefined,
        toolChoice: tools && rounds >= MAX_TOOL_ROUNDS ? 'none' : undefined,
        continueFinalMessage: isContinue,
      })
      const round = await completionRound({ chuteId, model: params.model, chatId: params.chatId, payload, onText, onInstance, signal: controller.signal, buffered })
      finishReason = round.finishReason
      if (!round.toolCalls.length || !tools || rounds >= MAX_TOOL_ROUNDS) break
      rounds += 1
      if (stripReasoningText(round.text)) separatorPending = true
      let assistant: ChatMessage = { role: 'assistant', content: round.text, tool_calls: round.toolCalls }
      assistant = splitReasoning ? (splitReasoningEntry(assistant) as ChatMessage) : { ...assistant, content: stripReasoningText(round.text) }
      conversation.push(assistant)
      for (const [index, call] of round.toolCalls.entries()) {
        const name = call.function.name
        if (index >= TOOL_CALLS_PER_ROUND_MAX) {
          conversation.push(toolMessage(call.id, name, { error: `Not run: at most ${TOOL_CALLS_PER_ROUND_MAX} tool calls per step. Make fewer calls.` }))
          continue
        }
        if (name === 'generate_image' && imagesUsed >= IMAGES_PER_TURN_MAX) {
          conversation.push(toolMessage(call.id, name, { error: `Not run: at most ${IMAGES_PER_TURN_MAX} images per message. Tell the user the limit was reached.` }))
          continue
        }
        const args = parseArguments(call.function.arguments)
        if (!args) {
          conversation.push(toolMessage(call.id, name, { error: 'Invalid tool arguments (expected a JSON object).' }))
          continue
        }
        if (name === 'web_search' && tools.webSearch) {
          conversation.push(await runWebSearchTool(call.id, args, params, controller.signal))
          continue
        }
        if (name !== 'generate_image' || !tools.generateImage) {
          conversation.push(toolMessage(call.id, name, { error: `Unknown tool: ${name}` }))
          continue
        }
        imagesUsed += 1
        conversation.push(await runImageTool(call.id, args, tools, handles, params, controller.signal))
      }
    }
    if (finished) return
    const response = rounds ? mergeReasoningBlocks(full) : full
    finish(() => params.onDone(response, { generationId: '', userMessageId: '', assistantMessageId: '', finishReason: finishReason ?? undefined }))
  } catch (error) {
    if (isAbort(error, controller.signal)) {
      finish(() => params.onError('aborted', 'aborted', partial))
      return
    }
    if (error instanceof GenerationStreamError) {
      finish(() => params.onError(error.message, error.kind, partial))
      return
    }
    const { message, kind } = describeE2EError(error)
    finish(() => params.onError(message, kind as api.SseErrorKind, partial))
  } finally {
    params.signal?.removeEventListener('abort', stop)
  }
}

/**
 * One `web_search` call, end to end encrypted to a verified search VM (lib/websearch):
 * `tool_status` running, then `citations` and done, or error with a fixed sentence (the model gets it as `{"error"}`).
 * Stop aborts the search.
 */
async function runWebSearchTool(callId: string, args: Record<string, unknown>, params: api.SendMessageParams, signal: AbortSignal): Promise<ChatMessage> {
  const { searchQuery, searchRecordOf, searchWeb, SearchToolError } = await import('../websearch/client')
  const query = searchQuery(args.query)
  if (!query) {
    const message = 'The search query was empty.'
    params.onToolStatus?.({ tool: 'web_search', query, status: 'error', kind: 'tool_failed', error: message })
    return toolMessage(callId, 'web_search', { error: message })
  }
  params.onToolStatus?.({ tool: 'web_search', query, status: 'running' })
  try {
    const answer = await searchWeb({ query, signal, chatId: params.chatId })
    // The VM the query went to, stored with the reply (inside its ciphertext) for the verification drawer.
    const record = searchRecordOf(answer.verdict)
    if (record) params.onSearchVm?.(record)
    const sources = answer.results.map(({ url, title, snippet }) => ({ url, title, snippet }))
    params.onCitations?.(sanitizeCitations(sources) ?? [])
    params.onToolStatus?.({ tool: 'web_search', query, status: 'done' })
    return toolMessage(callId, 'web_search', { query, results: sources, ...(answer.suggestions.length ? { suggestions: answer.suggestions } : {}) })
  } catch (error) {
    if (isAbort(error, signal)) throw error
    const kind = error instanceof SearchToolError ? error.kind : 'tool_failed'
    const message = error instanceof SearchToolError ? error.message : 'Web search failed. Try again.'
    params.onToolStatus?.({ tool: 'web_search', query, status: 'error', kind, error: message })
    return toolMessage(callId, 'web_search', { error: message })
  }
}

async function runImageTool(
  callId: string,
  args: Record<string, unknown>,
  tools: ToolSettings,
  handles: Record<string, ImageHandle>,
  params: api.SendMessageParams,
  signal: AbortSignal,
): Promise<ChatMessage> {
  const prompt = String(args.prompt ?? '').trim()
  let raw = args.input_images ?? []
  if (!Array.isArray(raw)) raw = [raw]
  const requested = (raw as unknown[]).map((handle) => String(handle).trim()).filter(Boolean).slice(0, MAX_INPUT_HANDLES)
  const unknown = requested.filter((handle) => !(handle in handles))
  if (unknown.length) {
    const message = `Unknown image handle(s): ${unknown.join(', ')}. Available: ${Object.keys(handles).length ? Object.keys(handles).join(', ') : '(none)'}.`
    params.onToolStatus?.({ tool: 'generate_image', query: prompt, status: 'error', kind: 'invalid_request', error: message })
    return toolMessage(callId, 'generate_image', { error: message })
  }
  params.onToolStatus?.({ tool: 'generate_image', query: prompt, status: 'running' })
  const editing = requested.length > 0
  try {
    const image = await generateImageE2E({
      model: editing ? tools.imageEditModel : tools.imageModel,
      prompt,
      inputImages: requested.map((handle) => handles[handle]!.url),
      signal,
      chatId: params.chatId,
    })
    const editOf = requested.map((handle) => handles[handle]!.file_id).find(Boolean)
    params.onImage?.({ b64: image.b64, mime: image.mime, model: image.model, prompt, width: image.width, height: image.height, ...(editOf ? { edit_of: editOf } : {}) })
    params.onToolStatus?.({ tool: 'generate_image', query: prompt, status: 'done' })
    return toolMessage(callId, 'generate_image', { status: 'success' })
  } catch (error) {
    if (isAbort(error, signal)) throw error
    let kind = 'tool_failed'
    let message = 'The tool failed.'
    if (error instanceof ImageToolError) ({ kind, message } = error)
    else {
      const described = describeE2EError(error)
      kind = String(described.kind ?? 'tool_failed')
      message = described.message
    }
    params.onToolStatus?.({ tool: 'generate_image', query: prompt, status: 'error', kind, error: message })
    return toolMessage(callId, 'generate_image', { error: message })
  }
}

// ---------------------------------------------------------------------------
// Summarize now, titles, image mode
// ---------------------------------------------------------------------------

/** "Summarize now" in the browser, with `/messages/summarize`'s logic; failures are ApiErrors with its statuses. */
export async function summarizeChatNowE2E(params: {
  chatId: string
  messageHistory: Array<{ id?: string; role: 'user' | 'assistant' | 'system'; content: string }>
  cachedSummary?: api.CachedSummary
}): Promise<api.SummarizeChatNowResponse> {
  const models = await catalog()
  try {
    return await summarizeNow({
      messageHistory: params.messageHistory,
      cachedSummary: params.cachedSummary,
      settings: trimSettingsFor(params.chatId),
      facts: (model) => modelFactsFrom(models.find((entry) => entry.id === model)),
      summarize: summaryCall(models, params.chatId),
      isPassThroughError,
    })
  } catch (error) {
    if (error instanceof SummarizeNowRefused) throw new api.ApiError(error.message, error.status)
    if (error instanceof SummarizationError) throw new api.ApiError(error.message || 'Summarization failed. Try again.', 502)
    const { message, kind } = describeE2EError(error)
    throw new api.ApiError(message, kind === 'chutes_balance' || kind === 'chutes_auth' || kind === 'chutes_billing_required' ? 402 : 503)
  }
}

/** The title model, then its fallbacks. The Playwright build uses the stub's model. */
export const TITLE_MODELS = import.meta.env.PUBLIC_CHAT_E2E_TEST_ATTEST === '1'
  ? ['stub/model-TEE']
  : ['google/gemma-4-26B-A4B-it-TEE', 'google/gemma-4-31B-turbo-TEE', 'Qwen/Qwen3.6-27B-TEE']
/** Each title model's budget, which includes the instance verification a first E2E call runs. */
const TITLE_ATTEMPT_TIMEOUT_MS = 15_000
const TITLE_MAX_CHARS = 80
const TITLE_INPUT_MAX_CHARS = 2200
export const TITLE_SYSTEM_PROMPT =
  "You write titles for a chat app's sidebar. Read the start of a conversation and reply with a short title for it: 3 to 6 words, at most 40 characters, in the language of the conversation. Summarize what the user wants; don't describe the conversation or mention the assistant. Use Title Case for English. No quotes, no emoji, no trailing punctuation, no prefixes like \"Title:\". Never refuse: if the request is vague, invent a plausible short label. Reply with the title only."

/** A title answer's first usable line, without reasoning, quotes, a "Title:" prefix or markdown. */
export function cleanTitle(raw: string): string {
  const text = stripReasoningText(raw || '')
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim().replace(/^#+\s*/, '')
    line = line.replaceAll('**', '').replaceAll('`', '').trim().replace(/^[*_]+|[*_]+$/g, '').trim()
    line = line.replace(/^(?:chat\s+)?title\s*[:-]\s*/i, '').trim()
    line = line.replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, '').trim()
    line = line.replace(/\s+/g, ' ').replace(/[ .!?;:,]+$/, '')
    if (line) {
      if (line.length > TITLE_MAX_CHARS) {
        const cut = line.slice(0, TITLE_MAX_CHARS)
        const space = cut.lastIndexOf(' ')
        line = (space > 0 ? cut.slice(0, space) : cut).replace(/[ .,;:]+$/, '') || cut
      }
      return line
    }
  }
  return ''
}

/** A title for the conversation start, from the title models in order, each sealed to a verified instance. */
export async function generateTitleE2E(text: string, signal?: AbortSignal, chatId?: string | null): Promise<string> {
  const input = (text || '').trim().slice(0, TITLE_INPUT_MAX_CHARS)
  const models = await catalog()
  for (const model of TITLE_MODELS) {
    const chuteId = e2eChuteFor(model)
    if (!chuteId) continue
    if (signal?.aborted) throw new DOMException('The call was stopped.', 'AbortError')
    const attempt = new AbortController()
    const forward = () => attempt.abort(signal?.reason)
    signal?.addEventListener('abort', forward, { once: true })
    const timer = setTimeout(() => attempt.abort(new DOMException('timed out', 'TimeoutError')), TITLE_ATTEMPT_TIMEOUT_MS)
    try {
      const info = models.find((entry) => entry.id === model)
      const payload = completionPayload({
        model,
        messages: [{ role: 'system', content: TITLE_SYSTEM_PROMPT }, { role: 'user', content: input }],
        info,
        facts: modelFactsFrom(info),
        stream: false,
        maxTokens: 64,
        sampling: { temperature: 0.3 },
        enableThinking: false,
      })
      const result = await e2eCall({ chuteId, modelName: model, chatId: chatId ?? null, path: '/v1/chat/completions', body: payload, stream: false, signal: attempt.signal })
      const answer = JSON.parse(new TextDecoder().decode(result.body)) as { choices?: Array<{ message?: { content?: unknown } }> }
      const content = answer.choices?.[0]?.message?.content
      const title = cleanTitle(typeof content === 'string' ? content : '')
      if (title) return title
    } catch (error) {
      if (signal?.aborted) throw new DOMException('The call was stopped.', 'AbortError')
      if (isPassThroughError(error)) throw error
      // Timeout, unavailable or a bad answer: the next title model.
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forward)
    }
  }
  throw new Error('no title model produced a title')
}

/** Image mode's call (`/images/generate`'s contract): the image and its record, or an ApiError with the sentence. */
export async function generateImageModeE2E(params: { model: string; prompt: string; input_images?: string[]; size?: string; signal?: AbortSignal }): Promise<api.GeneratedImageResult> {
  try {
    const { verdict, ...image } = await generateImageE2E({ model: params.model, prompt: params.prompt, inputImages: params.input_images, size: params.size, signal: params.signal })
    served(verdict)
    return { ...image, e2e: e2eRecordOf(verdict) }
  } catch (error) {
    if (isAbort(error, params.signal)) throw new DOMException('The call was stopped.', 'AbortError')
    if (error instanceof ImageToolError) throw new api.ApiError(error.message, error.kind === 'invalid_request' ? 400 : 502)
    const { message, kind } = describeE2EError(error)
    throw new api.ApiError(message, kind === 'chutes_balance' || kind === 'chutes_auth' || kind === 'chutes_billing_required' ? 402 : 502)
  }
}
