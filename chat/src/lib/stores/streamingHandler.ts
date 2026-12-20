/**
 * Streaming handler.
 *
 * Every single-model stream (send, reroll) funnels through `executeStream`,
 * which owns the graph node lifecycle: create → stream chunks →
 * finalize/encrypt/store. Continue runs through `executeContinueStream`.
 * Stop aborts the session's AbortController, which aborts the `/send` fetch
 * and so the upstream model call (the server stops billing).
 *
 * An incognito chat's replies take the same path, except that "store" means
 * keeping them in the graph: nothing is encrypted or sent to the server.
 */

import * as api from '@/lib/api'
import type { SendHistoryEntry } from '@/lib/send-history'
import type { ContextEvent, Message } from '@/lib/types'
import { createChunkBatcher } from '@/lib/utils/chunkBatcher'
import { encryptMessageContent, type EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { extrasOf, referencedFileIds, type MessageExtras } from '@/lib/message-payload'
import { isIncognitoChatId } from '@/lib/incognito'
import { compareByTimestamp, findLeaf, getSiblingIds } from '@/lib/utils/messageGraph'
import { createSmoothedReveal } from '@/lib/utils/streamReveal'
import { extractThinkingContent } from '@/lib/utils/thinkingContent'
import { clearCachedSummaryIfAffected } from './cachedSummaryState'
import { useMessageGraphStore } from './messageGraphStore'
import { createReplyExtrasCollector } from './replyExtras'
import { emitMessagesDeleted } from '@/lib/search/search-events'

// ---------------------------------------------------------------------------
// Resolve a potentially-pending parent ID to its server ID
// ---------------------------------------------------------------------------

/**
 * The parent message's pending store didn't resolve within the 15s
 * `awaitPendingStore` window. The caller must surface a "couldn't save your
 * last message" error and abort the assistant store: falling back to the
 * local id (which the server never saw) would 400 and leave a reply that
 * disappears on refresh.
 */
export class ParentStoreTimeoutError extends Error {
  constructor(public readonly localId: string) {
    super(`Timed out waiting for parent message ${localId} to be saved on the server.`)
    this.name = 'ParentStoreTimeoutError'
  }
}

/**
 * The parent's pending store was explicitly rejected (its save failed),
 * as opposed to merely slow ({@link ParentStoreTimeoutError}).
 */
export class ParentStoreRejectedError extends Error {
  constructor(public readonly localId: string, public readonly cause?: unknown) {
    super(`Parent message ${localId} failed to save: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'ParentStoreRejectedError'
  }
}

export async function _resolveParentId(localId: string | null | undefined): Promise<string | undefined> {
  if (!localId) return undefined
  const state = useMessageGraphStore.getState()

  let pendingWasRejected = false
  let pendingRejection: unknown = undefined

  const awaitWithTimeout = async (): Promise<string | undefined> => {
    try {
      return await state.awaitPendingStore(localId)
    } catch (err) {
      if (err instanceof Error && err.message === 'awaitPendingStore timeout') {
        throw new ParentStoreTimeoutError(localId)
      }
      pendingWasRejected = true
      pendingRejection = err
      return undefined
    }
  }

  if (state.pendingStores.get(localId)) {
    const storedId = await awaitWithTimeout()
    if (storedId) return storedId
  }
  const node = state.nodes.get(localId)
  if (!node) {
    // Cleared by a chat switch: the local id was sent as client_id, so it is
    // still the server id — unless its store explicitly failed.
    if (pendingWasRejected) throw new ParentStoreRejectedError(localId, pendingRejection)
    return localId
  }
  if (node.status !== 'stored') {
    const storedId = await awaitWithTimeout()
    if (storedId) return storedId
    const fresh = useMessageGraphStore.getState().nodes.get(localId)
    if (!fresh || fresh.status !== 'stored') {
      if (pendingWasRejected) throw new ParentStoreRejectedError(localId, pendingRejection)
      throw new ParentStoreTimeoutError(localId)
    }
  }
  return localId
}

/** Recompute has_siblings / is_fork over the children of `parentId` (the roots when null). */
export function recountBranchFlagsUnder(parentId: string | null): void {
  const s = useMessageGraphStore.getState()
  if (parentId) {
    const parent = s.nodes.get(parentId)
    if (!parent) return
    const children = parent.childIds.filter((id) => s.nodes.has(id)).sort((a, b) => compareByTimestamp(s.nodes, a, b))
    children.forEach((id, i) => s.updateNodeMessage(id, { has_siblings: children.length > 1, is_fork: i > 0 && children.length > 1 }))
    if (children.length === 0) s.updateNodeMessage(parentId, { has_children: false })
    return
  }
  const roots = Array.from(s.nodes.values())
    .filter((n) => !n.parentId || !s.nodes.has(n.parentId))
    .map((n) => n.id)
    .sort((a, b) => compareByTimestamp(s.nodes, a, b))
  roots.forEach((id, i) => s.updateNodeMessage(id, { has_siblings: roots.length > 1, is_fork: i > 0 && roots.length > 1 }))
}

/** An incognito chat's model settings, for `/messages/send` (a stored chat's are read from its row). */
export function incognitoChatSettings(chatId: string) {
  if (!isIncognitoChatId(chatId)) return undefined
  const chat = useMessageGraphStore.getState().currentChat
  return chat?.id === chatId ? chat.model_settings ?? null : null
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SamplingParamsInput {
  top_p?: number
  top_k?: number
  min_p?: number
  repetition_penalty?: number
  frequency_penalty?: number
  presence_penalty?: number
}

export interface StreamParams {
  chatId: string
  message: string
  messageHistory: SendHistoryEntry[]
  model: string
  temperature?: number
  maxTokens: number
  samplingParams?: SamplingParamsInput
  enableThinking?: boolean
  isReroll?: boolean
  cachedSummary?: api.CachedSummary
  systemPrompt?: string | null
  /** Tools for this turn (only passed for models that can call tools). */
  tools?: api.SendTools
  /** Parent node ID for the new assistant message. Null for a root. */
  parentNodeId: string | null
  creds: EncryptionCredentials
  onContextStats?: (stats: api.SendMessageContextStats) => void
  onStored?: (result: { id: string; has_siblings?: boolean; is_fork?: boolean }) => void
}

export interface StreamResult {
  /** Server message ID after the store. Undefined if aborted with no content. */
  storedId: string | undefined
  content: string
  aborted: boolean
  /** Non-abort streaming error message, if any. */
  streamError?: string
  streamErrorKind?: api.SseErrorKind
  /** A non-abort error occurred. */
  error?: boolean
  /**
   * The session AbortController (the one the caller installed when it took
   * the streaming lock), so the caller's `finally` can pin teardown identity.
   */
  abortController?: AbortController
  /** "stop" = natural, "length" = hit max tokens. */
  finishReason?: string
  /** The stream failed after visible text arrived and that text was stored. */
  partialKept?: boolean
  /** A non-fatal problem to show as a warning (a generated image couldn't be saved). */
  warning?: string
}

const idleTeardown = (abortController: AbortController | null | undefined) => ({
  active: false,
  nodeIds: new Set<string>(),
  preExistingNodeIds: new Set<string>(),
  continueKeepPartial: undefined,
  abortController: null,
  expectedAbortController: abortController ?? null,
})

// ---------------------------------------------------------------------------
// Execute a single stream
// ---------------------------------------------------------------------------

export async function executeStream(params: StreamParams): Promise<StreamResult> {
  const store = useMessageGraphStore.getState()
  const originChatId = params.chatId
  const chatSwitched = () => useMessageGraphStore.getState().chatId !== originChatId

  // 1. A client UUID for the streaming node; sent as client_id so no swap is needed.
  const clientId = crypto.randomUUID()
  const streamingMessage: Message = {
    id: clientId,
    chatId: params.chatId,
    content: '',
    sender: 'assistant',
    timestamp: new Date().toISOString(),
    model: params.model,
    parent_message_id: params.parentNodeId ?? undefined,
  }

  // The user may already have opened another chat (the user message was
  // still being stored). The reply is generated anyway, in the background,
  // and stored in its own chat; the open chat's graph is never touched.
  const startedInBackground = chatSwitched()
  // An incognito chat that ended meanwhile has nowhere to keep a reply: nothing is sent.
  if (startedInBackground && isIncognitoChatId(originChatId)) return { storedId: undefined, content: '', aborted: true }
  if (!startedInBackground) store.addNode(streamingMessage, params.parentNodeId, 'streaming')

  // 2. Reuse the controller the caller installed when it took the streaming
  // lock, so the session keeps one identity from activation to teardown. A
  // Stop pressed while the user message was persisting aborted it already.
  // (A chat switch dropped that controller from the store without aborting it.)
  const currentStore = useMessageGraphStore.getState()
  const installedController = startedInBackground ? null : currentStore.streaming.abortController
  if (installedController?.signal.aborted || (!startedInBackground && currentStore.chatId !== originChatId)) {
    if (currentStore.nodes.has(clientId)) currentStore.removeNode(clientId, false)
    currentStore.setStreaming(idleTeardown(installedController))
    return { storedId: undefined, content: '', aborted: true, abortController: installedController ?? undefined }
  }
  const abortController = installedController ?? new AbortController()
  if (!startedInBackground) {
    currentStore.setStreaming({ ...currentStore.streaming, nodeIds: new Set([clientId]), abortController })
    currentStore.setActiveLeaf(clientId)
  }

  // 3. Accumulate content and stream metadata.
  let fullContent = ''
  let streamErrorKind: api.SseErrorKind | undefined
  let generationId: string | undefined
  let aborted = false
  let streamError: string | undefined
  let streamFailed = false
  let finishReason: string | undefined
  let chunkChain = Promise.resolve()
  const batchChunk = createChunkBatcher()
  let donePromise: Promise<void> | null = null

  // Smoothed word-cadence reveal: bounded store writes (~40/s) instead of
  // one Map clone + React commit per SSE chunk.
  const reveal = createSmoothedReveal((visible) => {
    if (chatSwitched()) return false
    useMessageGraphStore.getState().updateNodeMessage(clientId, { content: visible })
    return true
  })

  // Tool status, citations and generated images, shown live on the node.
  const extrasCollector = createReplyExtrasCollector({
    creds: params.creds,
    incognito: isIncognitoChatId(params.chatId),
    onUpdate: (extras) => {
      if (chatSwitched()) return
      const s = useMessageGraphStore.getState()
      if (s.nodes.has(clientId)) s.updateNodeMessage(clientId, { tools: extras.tools, citations: extras.citations, images: extras.images, e2e: extras.e2e, search_vms: extras.search_vms })
    },
  })

  try {
    await api.sendMessage({
      chatId: params.chatId,
      message: params.message,
      messageHistory: params.messageHistory,
      model: params.model,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
      samplingParams: params.samplingParams,
      enableThinking: params.enableThinking,
      isReroll: params.isReroll,
      cachedSummary: params.cachedSummary,
      systemPrompt: params.systemPrompt,
      tools: params.tools,
      chatSettings: incognitoChatSettings(params.chatId),
      signal: abortController.signal,
      onStart: (meta) => {
        generationId = meta?.generationId
      },
      onToolStatus: extrasCollector.onToolStatus,
      onCitations: extrasCollector.onCitations,
      onImage: extrasCollector.onImage,
      onE2E: extrasCollector.onE2E,
      onSearchVm: extrasCollector.onSearchVm,
      onContextStats: (stats) => params.onContextStats?.(stats),
      onChunk: (chunk) => {
        chunkChain = batchChunk(chunk, async (batch) => {
          fullContent += batch
          if (chatSwitched()) return
          reveal.push(fullContent)
        })
      },
      onDone: (response, doneMeta) => {
        if (doneMeta?.finishReason) finishReason = doneMeta.finishReason
        if (doneMeta?.generationId) generationId = doneMeta.generationId
        donePromise = (async () => {
          await chunkChain
          // After tool rounds the server's full_response is the clean merge
          // (one leading <think> block for every round's reasoning); the
          // streamed chunks show each round's reasoning where it happened.
          const toolsRan = Boolean(extrasCollector.current().tools?.length)
          fullContent = toolsRan && response.trim() ? response : (fullContent || response)
          if (chatSwitched()) return
          // Final value written directly; drop any pending reveal tick.
          reveal.cancel()
          const s = useMessageGraphStore.getState()
          if (!s.nodes.has(clientId)) return
          s.updateNodeMessage(clientId, { content: fullContent })
          s.updateNodeStatus(clientId, 'pending')
        })()
      },
      onError: (error, kind) => {
        // Structured check: a server error whose text contains "aborted" is
        // not a user cancel.
        const isAbort = kind === 'aborted' || abortController.signal.aborted
        aborted = isAbort
        if (!isAbort) {
          streamError = error
          streamErrorKind = kind
          streamFailed = true
        }
        // The node stays: the finalize step below decides whether what
        // already streamed is kept (visible text) or dropped.
      },
    })
  } catch (err) {
    // api.sendMessage reports through onError and doesn't throw; this is a
    // defensive path for unexpected failures.
    const isAbort = abortController.signal.aborted
    aborted = isAbort
    try { await chunkChain } catch { /* drain */ }
    const s = useMessageGraphStore.getState()
    if (isAbort) {
      if (!s.streaming.continueKeepPartial && s.nodes.has(clientId)) {
        reveal.cancel()
        s.removeNode(clientId, false)
      } else {
        reveal.flushNow()
      }
      s.setStreaming(idleTeardown(abortController))
      return { storedId: undefined, content: fullContent, aborted: true, abortController }
    }
    reveal.cancel()
    s.removeNode(clientId, false)
    s.setStreaming(idleTeardown(abortController))
    return {
      storedId: undefined,
      content: '',
      aborted: false,
      error: true,
      streamError: streamError ?? (err instanceof Error ? err.message : 'Stream error'),
      streamErrorKind,
      abortController,
    }
  }

  try {
    if (donePromise) await donePromise
    await chunkChain
    // Stop the reveal on every resolve path: an abort resolves (onError
    // 'aborted') without tearing the reveal down, and a left-running reveal
    // would race finalize's full write. flushNow applies the full pending
    // text once; after a normal onDone it is a no-op.
    reveal.flushNow()
  } catch (err) {
    console.error('Stream post-processing error:', err)
    const s = useMessageGraphStore.getState()
    if (!chatSwitched() && s.nodes.has(clientId)) s.removeNode(clientId, false)
    s.setStreaming(idleTeardown(abortController))
    return { storedId: undefined, content: fullContent.trim(), aborted, abortController }
  }

  const chatHasSwitched = chatSwitched()
  if (chatHasSwitched) useMessageGraphStore.getState().setStreaming(idleTeardown(abortController))

  // 4. Finalize: encrypt and store (after any generated images are uploaded).
  const trimmed = fullContent.trim()
  const extras = await extrasCollector.settle()
  const hasImages = Boolean(extras.images?.length)
  const warning = extrasCollector.uploadFailures() > 0
    ? 'A generated image couldn’t be saved, so it isn’t part of the reply.'
    : undefined

  // The stream failed (server error frame, or EOF without `done`) after the
  // reply had already streamed in: keep what the user watched arrive, store
  // it, and say it was cut off. A reply with no visible text (nothing, or
  // reasoning only) is dropped.
  let partialKept = false
  if (streamFailed && !aborted) {
    const visible = trimmed ? extractThinkingContent(trimmed).cleanContent : ''
    // An end-to-end encrypted stream that failed its checks is discarded whole, never kept as a partial reply.
    if ((!visible && !hasImages) || streamErrorKind === 'e2e_stream_corrupt') {
      extrasCollector.discard()
      const s = useMessageGraphStore.getState()
      if (!chatHasSwitched && s.nodes.has(clientId)) s.removeNode(clientId, false)
      s.setStreaming(idleTeardown(abortController))
      return { storedId: undefined, content: trimmed, aborted: false, streamError, streamErrorKind, error: true, abortController }
    }
    partialKept = true
    streamError = `${api.formatSseError(streamError ?? '', streamErrorKind) || 'The response was interrupted.'} The reply was cut off before it finished; what arrived was kept. Reroll to try again.`
    streamErrorKind = undefined
  }

  // cancelStreaming(false) removed the node on this chat: the user
  // discarded. (A node cleared by a chat switch still persists to the origin.)
  const postStreamStore = useMessageGraphStore.getState()
  if (!postStreamStore.nodes.has(clientId) && !chatHasSwitched && aborted) {
    extrasCollector.discard()
    return { storedId: undefined, content: trimmed, aborted, streamError, abortController }
  }

  if (!trimmed && !hasImages) {
    extrasCollector.discard()
    const s = useMessageGraphStore.getState()
    s.removeNode(clientId, false)
    s.setStreaming(idleTeardown(abortController))
    // An upstream 429/503/402 before the first token lands here: report it.
    return { storedId: undefined, content: '', aborted, streamError, streamErrorKind, error: streamError ? true : undefined, abortController }
  }

  try {
    const finalizeResult = await finalizeStreamedNode({
      chatId: params.chatId,
      clientId,
      content: trimmed,
      extras,
      parentId: params.parentNodeId,
      model: params.model,
      isReroll: params.isReroll,
      activateReroll: params.isReroll,
      generationId,
      // With the turn run in the browser (lib/e2e) the server has no context snapshot to derive the reply's trim or
      // summary event from; it takes this one (and prefers its own when the generation is its).
      contextEvent: chatHasSwitched ? undefined : useMessageGraphStore.getState().context.pendingContextEvent,
      creds: params.creds,
      clearStreaming: true,
      abortController,
    })

    if (!finalizeResult) {
      extrasCollector.discard()
      const wasError = Boolean(streamError) && !aborted
      return {
        storedId: undefined,
        content: trimmed,
        aborted: aborted || !wasError,
        streamError,
        streamErrorKind,
        error: wasError ? true : undefined,
        abortController,
      }
    }

    if (!chatHasSwitched) {
      const s = useMessageGraphStore.getState()
      if (s.chatId === params.chatId) {
        s.setActiveLeaf(findLeaf(s.nodes, finalizeResult.storedId))
        params.onStored?.({ id: finalizeResult.storedId, has_siblings: finalizeResult.has_siblings, is_fork: finalizeResult.is_fork })
      }
    }

    return { storedId: finalizeResult.storedId, content: trimmed, aborted, finishReason, streamError, partialKept: partialKept || undefined, warning, abortController }
  } catch (err) {
    console.error('Failed to encrypt/store streamed message:', err)
    if (chatSwitched()) {
      useMessageGraphStore.getState().setStreaming(idleTeardown(abortController))
      return { storedId: undefined, content: trimmed, aborted, finishReason, abortController }
    }
    const s = useMessageGraphStore.getState()
    s.removeNode(clientId, false)
    s.setStreaming(idleTeardown(abortController))
    if (err instanceof ParentStoreTimeoutError) {
      return {
        storedId: undefined,
        content: trimmed,
        aborted,
        finishReason,
        error: true,
        streamError: 'Couldn’t save your last message before the assistant reply was ready. Please try again.',
        abortController,
      }
    }
    // The reply streamed in full but could not be saved: say so.
    return {
      storedId: undefined,
      content: trimmed,
      aborted,
      finishReason,
      error: true,
      streamError: 'The reply could not be saved. Please try again.',
      abortController,
    }
  }
}

// ---------------------------------------------------------------------------
// Shared streaming node finalization
// ---------------------------------------------------------------------------

type FinalizeResult = { storedId: string; has_siblings?: boolean; is_fork?: boolean }

/**
 * finalizeStreamedNode for an incognito chat: the reply is kept in the graph as it is, under its client id. A reply
 * whose chat has ended (another chat opened, the page's incognito chat discarded) goes nowhere.
 */
function keepIncognitoReply(
  opts: { chatId: string; clientId: string; content: string; parentId?: string | null; clearStreaming?: boolean },
  extras: MessageExtras,
  abortController: AbortController | null,
): FinalizeResult | null {
  const gs = useMessageGraphStore.getState()
  if (gs.chatId !== opts.chatId || !gs.nodes.has(opts.clientId)) {
    if (opts.clearStreaming && gs.chatId === opts.chatId) gs.setStreaming(idleTeardown(abortController))
    return null
  }
  gs.updateNodeMessage(opts.clientId, { content: opts.content, ...extras })
  gs.updateNodeStatus(opts.clientId, 'stored')
  recountBranchFlagsUnder(gs.nodes.get(opts.clientId)?.parentId ?? null)
  if (opts.clearStreaming) gs.setStreaming(idleTeardown(abortController))
  const kept = useMessageGraphStore.getState().nodes.get(opts.clientId)?.message
  return { storedId: opts.clientId, has_siblings: kept?.has_siblings, is_fork: kept?.is_fork }
}

/** Encrypt, store, and finalize a streamed message node in the graph. */
export async function finalizeStreamedNode(opts: {
  chatId: string
  clientId: string
  content: string
  /** Citations, tool status and generated images stored with the reply. */
  extras?: MessageExtras
  parentId?: string | null
  /** A known-good ancestor to use when the parent's store was rejected. */
  fallbackParentId?: string | null
  model?: string
  isReroll?: boolean
  activateReroll?: boolean
  generationId?: string
  /** The reply's trim/summary event (stored as metadata; see executeStream). */
  contextEvent?: ContextEvent
  creds: EncryptionCredentials
  clearStreaming?: boolean
  /**
   * The session controller, used as `expectedAbortController` on any
   * teardown here. Omitted = `null`, which only matches an idle session.
   */
  abortController?: AbortController | null
}): Promise<FinalizeResult | null> {
  const abortController = opts.abortController ?? null
  const preCheck = useMessageGraphStore.getState()
  if (!preCheck.nodes.has(opts.clientId) && preCheck.chatId === opts.chatId && preCheck.streaming.chatId === opts.chatId) return null

  const extras = opts.extras ? extrasOf(opts.extras) : {}
  if (isIncognitoChatId(opts.chatId)) return keepIncognitoReply(opts, extras, abortController)
  const encrypted = await encryptMessageContent(opts.content, extras, opts.creds, { chatId: opts.chatId, messageId: opts.clientId })
  const fileIds = referencedFileIds(extras)

  const midCheck = useMessageGraphStore.getState()
  if (!midCheck.nodes.has(opts.clientId) && midCheck.chatId === opts.chatId && midCheck.streaming.chatId === opts.chatId) return null

  let resolvedParentId: string | undefined
  try {
    resolvedParentId = await _resolveParentId(opts.parentId)
  } catch (err) {
    if (err instanceof ParentStoreRejectedError && opts.fallbackParentId && opts.fallbackParentId !== opts.parentId) {
      resolvedParentId = await _resolveParentId(opts.fallbackParentId)
    } else {
      throw err
    }
  }

  const storeResult = await api.storeMessage({
    chatId: opts.chatId,
    sender: 'assistant',
    model: opts.model,
    parent_message_id: resolvedParentId,
    is_reroll: opts.isReroll,
    activate_reroll: opts.activateReroll,
    generation_id: opts.generationId,
    ...(opts.contextEvent ? { context_event: opts.contextEvent } : {}),
    client_id: opts.clientId,
    ...(fileIds.length > 0 ? { file_ids: fileIds } : {}),
    ...encrypted,
  })

  // Close the TOCTOU window. If the node was removed during the store
  // (a discard race) while still on the same chat, delete it server-side.
  // After a chat switch the node was cleared by the load, not a discard:
  // keep the stored message.
  const postCheck = useMessageGraphStore.getState()
  if (!postCheck.nodes.has(opts.clientId) && postCheck.chatId === opts.chatId && postCheck.streaming.chatId === opts.chatId) {
    try { await api.deleteMessage(storeResult.id) } catch { /* best effort */ }
    emitMessagesDeleted(opts.chatId, [storeResult.id])
    return null
  }

  const gs = useMessageGraphStore.getState()
  if (gs.chatId !== opts.chatId) {
    if (gs.nodes.has(opts.clientId)) gs.removeNode(opts.clientId, false)
    if (opts.clearStreaming) gs.setStreaming(idleTeardown(abortController))
    return { storedId: storeResult.id }
  }

  if (!gs.nodes.has(storeResult.id)) return { storedId: storeResult.id }

  gs.updateNodeMessage(storeResult.id, {
    content: opts.content,
    ...extras,
    has_siblings: storeResult.has_siblings,
    is_fork: storeResult.is_fork,
    parent_message_id: resolvedParentId,
  })

  const storedNode = gs.nodes.get(storeResult.id)
  if (storedNode && resolvedParentId && storedNode.parentId !== resolvedParentId) {
    gs.reparentNode(storeResult.id, resolvedParentId)
  }
  gs.updateNodeStatus(storeResult.id, 'stored')

  if (storeResult.has_siblings) {
    for (const sid of getSiblingIds(gs.nodes, storeResult.id)) {
      if (sid !== storeResult.id) gs.updateNodeMessage(sid, { has_siblings: true })
    }
  }

  if (opts.clearStreaming) gs.setStreaming(idleTeardown(abortController))

  return { storedId: storeResult.id, has_siblings: storeResult.has_siblings, is_fork: storeResult.is_fork }
}

// ---------------------------------------------------------------------------
// Shared multi-model finalization
// ---------------------------------------------------------------------------

/**
 * Freeze active multi-model streams and build the results for the compare
 * UI. Used by cancelStreaming (Stop with keep) and natural completion.
 */
export function finalizeMultiModelUI(
  results: Map<string, { content: string; modelId: string; messageId?: string; parentMessageId?: string | null }>,
) {
  const s = useMessageGraphStore.getState()
  const frozenStreams = new Map(s.multiModel.streams)
  for (const [key, stream] of frozenStreams) frozenStreams.set(key, { ...stream, isStreaming: false })

  let firstKey: string | null = null
  for (const key of results.keys()) {
    if (!firstKey) firstKey = key
  }

  if (results.size > 0) {
    s.setMultiModel({
      streams: frozenStreams,
      results,
      showResults: true,
      selectedBranch: results.has('primary') ? 'primary' : firstKey || 'primary',
      active: false,
      abortControllers: new Map(),
      finalizeOnStop: false,
    })
  } else {
    s.setMultiModel({
      streams: new Map(),
      results: new Map(),
      showResults: false,
      active: false,
      abortControllers: new Map(),
      finalizeOnStop: false,
    })
  }
}

// ---------------------------------------------------------------------------
// Continue an existing assistant message (in-place append)
// ---------------------------------------------------------------------------

export type ContinueMode = 'api' | 'prompt'

/** The ephemeral instruction prompt-mode continue sends (never stored). */
export const CONTINUE_PROMPT = 'Continue your last response.'

function appendContinuation(base: string, extension: string, mode: ContinueMode): string {
  if (!base || !extension) return base + extension
  if (mode === 'api') return base + extension
  const needsSeparator = !/\s$/.test(base) && !/^[\s,.;:!?…)\]}]/.test(extension)
  return `${base}${needsSeparator ? ' ' : ''}${extension}`
}

export interface ContinueStreamParams {
  chatId: string
  /** The existing assistant message node to continue. */
  existingMessageId: string
  messageHistory: SendHistoryEntry[]
  model: string
  temperature?: number
  maxTokens: number
  samplingParams?: SamplingParamsInput
  enableThinking?: boolean
  cachedSummary?: api.CachedSummary
  systemPrompt?: string | null
  /** 'api' sends continue_final_message; 'prompt' adds an ephemeral user turn. */
  mode: ContinueMode
  creds: EncryptionCredentials
  onContextStats?: (stats: api.SendMessageContextStats) => void
}

export interface ContinueStreamResult {
  content: string
  aborted: boolean
  streamError?: string
  streamErrorKind?: api.SseErrorKind
  error?: boolean
  finishReason?: string
  abortController?: AbortController
}

/**
 * Continue an existing assistant message by streaming more content and
 * appending it in place, then `PUT /messages/{id}` with `assert_leaf`.
 */
export async function executeContinueStream(params: ContinueStreamParams): Promise<ContinueStreamResult> {
  const store = useMessageGraphStore.getState()
  const originChatId = params.chatId
  const chatSwitched = () => useMessageGraphStore.getState().chatId !== originChatId

  const existingNode = store.nodes.get(params.existingMessageId)
  if (!existingNode) return { content: '', aborted: false, error: true, streamError: 'Message not found in graph' }

  const originalContent = existingNode.message.content
  // Continue extends the text; the reply's images, citations and tool
  // status are kept as they are.
  const originalExtras = extrasOf(existingNode.message)
  if (store.chatId !== originChatId) return { content: originalContent, aborted: true }

  // Reuse the controller continueMessage installed before its awaits; a
  // Stop pressed during those awaits shows up as an aborted controller.
  const installedController = store.streaming.abortController
  if (installedController?.signal.aborted) {
    store.setStreaming(idleTeardown(installedController))
    return { content: originalContent, aborted: true, abortController: installedController }
  }
  const abortController = installedController ?? new AbortController()

  store.updateNodeStatus(params.existingMessageId, 'streaming')
  store.setStreaming({
    active: true,
    nodeIds: new Set([params.existingMessageId]),
    preExistingNodeIds: new Set([params.existingMessageId]),
    abortController,
  })

  let newContent = ''
  let aborted = false
  let streamError: string | undefined
  let streamErrorKind: api.SseErrorKind | undefined
  let finishReason: string | undefined
  let chunkChain = Promise.resolve()
  const batchChunk = createChunkBatcher()
  let donePromise: Promise<void> | null = null
  let keepPartialRequested = false

  const shouldKeepPartial = () =>
    keepPartialRequested || useMessageGraphStore.getState().streaming.continueKeepPartial === true

  const restoreOriginal = () => {
    const s = useMessageGraphStore.getState()
    s.updateNodeMessage(params.existingMessageId, { content: originalContent })
    s.updateNodeStatus(params.existingMessageId, 'stored')
    s.setStreaming(idleTeardown(abortController))
  }

  const reveal = createSmoothedReveal((visibleRaw) => {
    if (chatSwitched()) return false
    const display = params.mode === 'prompt' ? extractThinkingContent(visibleRaw).cleanContent : visibleRaw
    useMessageGraphStore.getState().updateNodeMessage(params.existingMessageId, {
      content: appendContinuation(originalContent, display, params.mode),
    })
    return true
  })

  // Prompt mode: an ephemeral user instruction the model sees as a normal turn.
  const effectiveHistory = params.mode === 'prompt'
    ? [...params.messageHistory, { role: 'user' as const, content: CONTINUE_PROMPT }]
    : params.messageHistory

  try {
    await api.sendMessage({
      chatId: params.chatId,
      message: params.mode === 'prompt' ? CONTINUE_PROMPT : '',
      messageHistory: effectiveHistory,
      model: params.model,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
      samplingParams: params.samplingParams,
      enableThinking: params.enableThinking,
      cachedSummary: params.cachedSummary,
      continueFinalMessage: params.mode === 'api' ? true : undefined,
      systemPrompt: params.systemPrompt,
      chatSettings: incognitoChatSettings(params.chatId),
      signal: abortController.signal,
      onContextStats: (stats) => params.onContextStats?.(stats),
      onChunk: (chunk) => {
        chunkChain = batchChunk(chunk, async (batch) => {
          newContent += batch
          if (chatSwitched()) return
          reveal.push(newContent)
        })
      },
      onDone: (response, doneMeta) => {
        if (doneMeta?.finishReason) finishReason = doneMeta.finishReason
        donePromise = (async () => {
          await chunkChain
          let processed = newContent || response
          if (params.mode === 'prompt') processed = extractThinkingContent(processed).cleanContent
          newContent = processed
          if (chatSwitched()) return
          reveal.cancel()
          const s = useMessageGraphStore.getState()
          s.updateNodeMessage(params.existingMessageId, { content: appendContinuation(originalContent, newContent, params.mode) })
          s.updateNodeStatus(params.existingMessageId, 'pending')
        })()
      },
      onError: (error, kind) => {
        const isAbort = kind === 'aborted' || abortController.signal.aborted
        aborted = isAbort
        if (isAbort) keepPartialRequested = shouldKeepPartial()
        if (!isAbort) {
          streamError = error
          streamErrorKind = kind
          if (!chatSwitched()) {
            reveal.cancel()
            restoreOriginal()
          }
        }
      },
    })
  } catch (err) {
    const isAbort = abortController.signal.aborted
    aborted = isAbort
    if (isAbort) keepPartialRequested = shouldKeepPartial()
    if (!isAbort) {
      try { await chunkChain } catch { /* drain */ }
      reveal.cancel()
      restoreOriginal()
      return {
        content: originalContent,
        aborted: false,
        error: true,
        streamError: streamError ?? (err instanceof Error ? err.message : 'Stream error'),
        abortController,
      }
    }
  }

  try {
    if (donePromise) await donePromise
    await chunkChain
  } catch (err) {
    console.error('Continue stream post-processing error:', err)
    reveal.cancel()
    if (!chatSwitched()) restoreOriginal()
    else useMessageGraphStore.getState().setStreaming(idleTeardown(abortController))
    return {
      content: originalContent,
      aborted,
      ...(aborted ? undefined : { error: true, streamError: streamError ?? (err instanceof Error ? err.message : 'Stream error') }),
      abortController,
    }
  }

  // Chunk processing drained: downstream writes are final.
  reveal.cancel()

  const chatHasSwitched = chatSwitched()
  if (chatHasSwitched) useMessageGraphStore.getState().setStreaming(idleTeardown(abortController))

  // A non-abort SSE error is terminal: never persist the partial.
  if (streamError && !aborted) {
    if (!chatHasSwitched) restoreOriginal()
    return { content: originalContent, aborted: false, streamError, streamErrorKind, error: true, abortController }
  }

  const combinedContent = appendContinuation(originalContent, newContent, params.mode).trim()
  const persistPartialAfterAbort = aborted && shouldKeepPartial()

  if (!newContent.trim() || (aborted && !persistPartialAfterAbort)) {
    if (!chatHasSwitched) restoreOriginal()
    return { content: originalContent, aborted, streamError, abortController }
  }

  try {
    // An incognito chat keeps the continued text in the graph only.
    if (!isIncognitoChatId(originChatId)) {
      const encrypted = await encryptMessageContent(combinedContent, originalExtras, params.creds, { chatId: originChatId, messageId: params.existingMessageId })

      if (abortController.signal.aborted && !shouldKeepPartial()) {
        if (!chatSwitched()) restoreOriginal()
        else useMessageGraphStore.getState().setStreaming(idleTeardown(abortController))
        return { content: originalContent, aborted: true, abortController }
      }

      await api.updateMessage(params.existingMessageId, {
        encrypted_content: encrypted.encryptedContent,
        iv: encrypted.iv,
        salt: encrypted.salt,
        enc_version: encrypted.enc_version,
        assert_leaf: true,
      })
    }

    const gs = useMessageGraphStore.getState()
    if (gs.chatId === originChatId) {
      gs.updateNodeMessage(params.existingMessageId, { content: combinedContent, isEdited: true })
      gs.updateNodeStatus(params.existingMessageId, 'stored')
      clearCachedSummaryIfAffected(originChatId, [params.existingMessageId])
      gs.setStreaming(idleTeardown(abortController))
    }
    return { content: combinedContent, aborted: persistPartialAfterAbort ? true : aborted, finishReason, streamError, abortController }
  } catch (err) {
    console.error('Failed to encrypt/store continued message:', err)
    if (!chatSwitched()) restoreOriginal()
    else useMessageGraphStore.getState().setStreaming(idleTeardown(abortController))
    return { content: originalContent, aborted, error: true, streamError: err instanceof Error ? err.message : 'Failed to save continued message', abortController }
  }
}

// ---------------------------------------------------------------------------
// Cancel active streaming
// ---------------------------------------------------------------------------

/**
 * Abort the current streaming operation (Stop). The abort cancels the
 * `/send` fetch, which stops the upstream model call. With `finalize` the
 * partial content is kept (stored); otherwise the streaming node is removed.
 *
 * A Stop pressed before the stream installs its node (while the user
 * message is still persisting) only aborts the session controller; the
 * teardown happens when executeStream/executeContinueStream observe it,
 * so the streaming lock isn't released while the send pipeline still runs.
 */
export function cancelStreaming(finalize: boolean = true) {
  const s = useMessageGraphStore.getState()
  const { streaming, multiModel } = s

  if (streaming.abortController) {
    if (finalize) s.setStreaming({ continueKeepPartial: true })
    streaming.abortController.abort()
    if (!finalize && streaming.nodeIds.size > 0) {
      for (const nid of streaming.nodeIds) {
        if (streaming.preExistingNodeIds.has(nid)) {
          s.updateNodeStatus(nid, 'stored')
        } else {
          const node = s.nodes.get(nid)
          if (node && node.status !== 'stored') s.removeNode(nid, false)
        }
      }
      s.setStreaming(idleTeardown(streaming.abortController))
    }
  }

  if (multiModel.abortControllers.size > 0) {
    s.setMultiModel({ finalizeOnStop: finalize })
    for (const controller of multiModel.abortControllers.values()) {
      try {
        controller.abort()
      } catch {
        // ignore
      }
    }
    s.setMultiModel({ abortControllers: new Map() })

    if (!finalize) {
      s.setMultiModel({ streams: new Map(), results: new Map(), showResults: false, active: false, abortControllers: new Map() })
    } else {
      const results = new Map<string, { content: string; modelId: string; parentMessageId?: string | null }>()
      for (const [key, stream] of multiModel.streams) {
        const content = (stream.content || '').trim()
        if (!content) continue
        results.set(key, { content, modelId: stream.modelId, parentMessageId: stream.parentMessageId })
      }
      finalizeMultiModelUI(results)
    }
  }
}
