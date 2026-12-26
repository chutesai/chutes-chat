/**
 * Message operations: send, multi-model send, reroll, continue, edit, delete,
 * branch switch, tree/sibling loading, summarize and fork. Each is a
 * standalone async function that reads and writes the zustand store via
 * `useMessageGraphStore.getState()`.
 *
 * Invariants: the user message is stored before `/send`; an assistant reply
 * waits for its parent's server id; rerolls use `parent_message_id`; partial
 * replies are kept on failure; every write carries `enc_version` 3.
 *
 * An incognito chat (lib/incognito.ts) runs every operation on the graph
 * alone: nothing is encrypted, stored, activated, deleted or fetched on the
 * server, and its tree is always whole in memory.
 */

import * as api from '@/lib/api'
import { buildContextEventFromStats } from '@/lib/context-events'
import { buildMessageHistory } from '@/lib/message-history'
import { buildSendHistory, defaultResolvers, imageInputBlockReason, withAttachmentPlaceholders, type PendingMessage, type SendHistoryEntry } from '@/lib/send-history'
import { composeSystemPrompt } from '@/lib/system-prompt'
import type { Chat, Message, ModelInfo } from '@/lib/types'
import { modelSupportsImages, modelSupportsTools } from '@/lib/types'
import { createChunkBatcher } from '@/lib/utils/chunkBatcher'
import { Aad } from '@/lib/encryption'
import { copyChat } from '@/lib/chat-copy'
import {
  decryptMessageContent,
  decryptMessages,
  decryptOptional,
  decryptRow,
  DecryptAbortedError,
  encryptMessageContent,
  encryptText,
  type EncryptionCredentials,
} from '@/lib/utils/encryptionHelper'
import { extrasOf, isGeneratedVideo, isImageReply, referencedFileIds, type DecodedMessageContent, type E2ERecord, type MessageAttachment, type MessageExtras, type MessageImage } from '@/lib/message-payload'
import { resolveImageDataUrl } from '@/lib/attachments'
import { isPhone, MAX_VIDEO_BYTES, PHONE_VIDEO_BYTES, uploadEncryptedFile } from '@/lib/file-upload'
import { downloadUntil, EarlierJobEnded, FINISHED_ANYWAY, followVideoJob, MediaJobError, runVideoJob, videoArtifact } from '@/lib/media-jobs'
import { describeMediaPrice } from '@/lib/media-pricing'
import { forgetVideoJob, holdVideoJob, keepVideoJob, pendingVideoJobs, RESULT_HOURS, updateVideoJob, type PendingVideoJob } from '@/lib/pending-video-jobs'
import { inspectImage } from '@/lib/media'
import { base64ToBytes } from '@/lib/utils/base64'
import { useImageGenerationStore, type VideoChoice } from './imageGenerationStore'
import { useMediaJobStore } from './mediaJobStore'
import { emitMessagesDeleted } from '@/lib/search/search-events'
import {
  findLeaf,
  findNewestLeaf,
  findNewestRootLeaf,
  getActivePath,
  getSiblingIds,
  hasLoadedDescendant,
} from '@/lib/utils/messageGraph'
import { MAX_REQUESTS_PER_MODEL, MAX_TOTAL_REQUESTS } from '@/lib/hooks/useMultiModel'
import { isIncognitoChatId } from '@/lib/incognito'
import { cachedSummaryWipeGuard, clearCachedSummaryIfAffected, collectDescendantMessageIds } from './cachedSummaryState'
import {
  decryptChatTitle,
  deriveFinalizedChatPreview,
  isMeaningfulChatPreview,
  loadChatPreview,
  mapChatResponse,
  useChatListStore,
} from './chatListStore'
import {
  useMessageGraphStore,
  type ChatLoadTaskState,
  type MessageNode,
  type MultiModelResult,
  type MultiModelStream,
  type NodeMessageUpdateEntry,
} from './messageGraphStore'
import {
  cancelStreaming,
  executeContinueStream,
  executeStream,
  finalizeMultiModelUI,
  finalizeStreamedNode,
  incognitoChatSettings,
  recountBranchFlagsUnder,
  type ContinueMode,
} from './streamingHandler'
import { usePreferencesStore } from './preferencesStore'
import { useUserSettingsStore } from './userSettingsStore'

// ---------------------------------------------------------------------------
// Dependencies injected once at app init
// ---------------------------------------------------------------------------

type DialogType = 'error' | 'warning' | 'info'

export interface MessageOperationsDeps {
  /** Whose DEK to use; null while signed out or locked. */
  getCredentials: () => EncryptionCredentials | null

  getModel: () => string
  getModelParams: () => Record<string, number | undefined>
  getAdjustedParams: () => Set<string> | string[]
  getReasoningEnabled: () => boolean
  getStripReasoningFromHistory: () => boolean

  showAlert: (message: string, options?: { type?: DialogType; title?: string }) => void
  showConfirm: (message: string, options?: { type?: DialogType; title?: string; confirmText?: string }) => Promise<boolean>
  showChoice: (
    message: string,
    choices: { value: string; label: string }[],
    options?: { type?: DialogType; title?: string },
  ) => Promise<string | null>

  /**
   * Catalog entries: per-model reasoning detection in multi-model sends,
   * image input (attachments) and tool support.
   */
  getAvailableModels?: () => Array<Pick<ModelInfo, 'id'> & Partial<ModelInfo>>
  /** When false, rerolls use the original message's model instead of the selected one. */
  getUsePrimaryModelForRerolls?: () => boolean
  getMultiModelEnabled?: () => boolean
  getMultiModelConfig?: () => Array<{ modelId: string; requests: number }>
  getPrimaryModelRequests?: () => number
  /**
   * The system prompt for this send. Defaults to
   * {@link resolveSystemPrompt} (custom instructions + chat system prompt).
   */
  getSystemPrompt?: () => Promise<string | null> | string | null
  /** The tools the user turned on in the composer (web search, image generation). */
  getTools?: () => api.SendTools | undefined
  /** A billing failure (402 / balance / auth): refresh the balance UI. */
  onBillingError?: (kind: api.SseErrorKind) => void
  /** A reply finished (balance refresh, chat list preview, ...). */
  onReplyStored?: (chatId: string) => void
}

let _deps: MessageOperationsDeps | null = null

/** Call once at app init to wire up dependencies. */
export function initMessageOperations(deps: MessageOperationsDeps) {
  _deps = deps
}

function deps(): MessageOperationsDeps {
  if (!_deps) throw new Error('Message operations not initialized. Call initMessageOperations() first.')
  return _deps
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

/**
 * The open chat's system prompt for `/send`: the decrypted custom
 * instructions plus the decrypted chat system prompt. Decrypts the chat's
 * prompt on demand when it hasn't been yet, so a send never goes out
 * without it.
 */
export async function resolveSystemPrompt(): Promise<string | null> {
  const creds = deps().getCredentials()
  const store = useMessageGraphStore.getState()
  const chat = store.currentChat
  let chatPrompt = chat?.system_prompt
  if (chat && chatPrompt === undefined && chat.system_prompt_encrypted && creds) {
    chatPrompt = await decryptOptional(chat.system_prompt_encrypted, chat.system_prompt_iv, chat.system_prompt_enc_version, creds, Aad.systemPrompt(chat.id))
    const live = useMessageGraphStore.getState()
    if (live.currentChat?.id === chat.id) live.updateCurrentChat({ system_prompt: chatPrompt })
  }
  return composeSystemPrompt({
    customInstructions: useUserSettingsStore.getState().customInstructions,
    chatSystemPrompt: chatPrompt ?? null,
  })
}

async function _systemPrompt(): Promise<string | null> {
  const d = deps()
  return d.getSystemPrompt ? await d.getSystemPrompt() : resolveSystemPrompt()
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function _buildPathMessages(
  store: { nodes: Map<string, MessageNode>; activeLeafId: string | null },
  activePath?: string[],
): Message[] {
  const path = activePath ?? getActivePath(store.nodes, store.activeLeafId)
  return path.map((id) => store.nodes.get(id)?.message).filter((m): m is Message => !!m)
}

/** Backfill has_siblings on the siblings of a freshly stored message. */
function _flagSiblings(messageId: string) {
  const s = useMessageGraphStore.getState()
  for (const sid of getSiblingIds(s.nodes, messageId)) {
    if (sid !== messageId) s.updateNodeMessage(sid, { has_siblings: true })
  }
}

/** An incognito chat's message, added to the graph as kept (it has no other copy), with its branch's flags. */
function _addLocalMessage(message: Message, parentId: string | null): void {
  const s = useMessageGraphStore.getState()
  s.addNode(message, parentId && s.nodes.has(parentId) ? parentId : null, 'stored')
  recountBranchFlagsUnder(useMessageGraphStore.getState().nodes.get(message.id)?.parentId ?? null)
}

function _modelInfo(modelId: string): (Pick<ModelInfo, 'id'> & Partial<ModelInfo>) | undefined {
  return deps().getAvailableModels?.().find((m) => m.id === modelId)
}

/**
 * The `/send` history for `model`: attachments become content parts
 * (images only when the model takes image input; lib/send-history.ts).
 */
function _buildHistory(
  messages: Message[],
  model: string,
  creds: EncryptionCredentials,
  pendingUserMessage?: PendingMessage | null,
): Promise<SendHistoryEntry[]> {
  return buildSendHistory({
    messages,
    stripReasoning: deps().getStripReasoningFromHistory(),
    pendingUserMessage,
    supportsImages: modelSupportsImages(_modelInfo(model)),
    resolvers: defaultResolvers(creds),
  })
}

/** The tools to offer `model`: the user's toggles, only when the catalog says it can call tools. */
function _toolsFor(model: string): api.SendTools | undefined {
  const tools = deps().getTools?.()
  if (!tools || !(tools.web_search || tools.generate_image)) return undefined
  return modelSupportsTools(_modelInfo(model)) ? tools : undefined
}

interface SamplingParams {
  temperature?: number
  max_tokens?: number
  top_p?: number
  top_k?: number
  min_p?: number
  repetition_penalty?: number
  frequency_penalty?: number
  presence_penalty?: number
  [key: string]: number | undefined
}

/** Only the parameters the user adjusted are sent; the rest stay at model defaults. */
function _buildSamplingParams(d: MessageOperationsDeps): SamplingParams {
  const currentParams = d.getModelParams()
  const samplingParams: SamplingParams = {}
  for (const param of d.getAdjustedParams()) {
    if (currentParams[param] !== undefined) samplingParams[param] = currentParams[param]
  }
  return samplingParams
}

function _streamSampling(samplingParams: SamplingParams) {
  return {
    top_p: samplingParams.top_p,
    top_k: samplingParams.top_k,
    min_p: samplingParams.min_p,
    repetition_penalty: samplingParams.repetition_penalty,
    frequency_penalty: samplingParams.frequency_penalty,
    presence_penalty: samplingParams.presence_penalty,
  }
}

const DEFAULT_MAX_TOKENS = 16384

/**
 * A failed send, said once: a billing refusal shows the composer's billing banner (with Add funds) instead of a
 * toast; anything else is a toast.
 */
function _reportStreamError(error: string, kind: api.SseErrorKind) {
  const d = deps()
  if (api.isChutesBillingKind(kind) && d.onBillingError) {
    d.onBillingError(kind)
    return
  }
  d.showAlert(api.formatSseError(error, kind), { type: 'error' })
}

const LENGTH_WARNING = 'The response was cut short because it hit the max response tokens. Increase "Max tokens" in AI settings for longer responses.'

// ---------------------------------------------------------------------------
// Create, store and wire a user message into the graph
// ---------------------------------------------------------------------------

interface StoreUserMessageResult {
  userMessageId: string
  userStorePromise: Promise<{ id: string }>
  /** The stored ID (the store is awaited before returning). */
  storedId: string
}

/**
 * Add the user message to the graph (pending), encrypt it, store it, and
 * wait for the store: `/send` only goes out once the user message is
 * persisted.
 */
async function _createAndStoreUserMessage(opts: {
  chatId: string
  content: string
  /** Attachments (file references) stored inside the message payload. */
  extras?: MessageExtras
  creds: EncryptionCredentials
  parentId: string | null | undefined
}): Promise<StoreUserMessageResult | null> {
  const { chatId, content, creds, parentId } = opts
  const extras = opts.extras ? extrasOf(opts.extras) : {}
  const d = deps()
  const store = useMessageGraphStore.getState()
  if (store.chatId !== chatId) return null

  const userMessageId = crypto.randomUUID()
  const userMessage: Message = {
    id: userMessageId,
    chatId,
    content,
    ...extras,
    sender: 'user',
    timestamp: new Date().toISOString(),
    parent_message_id: parentId ?? undefined,
  }

  // An incognito chat keeps the message in the graph only: it is "stored" as soon as it is there.
  const incognito = isIncognitoChatId(chatId)
  store.addNode(userMessage, parentId ?? null, incognito ? 'stored' : 'pending')
  store.setActiveLeaf(userMessageId)
  const postAdd = useMessageGraphStore.getState()
  if (postAdd.chatId !== chatId) {
    if (postAdd.nodes.has(userMessageId)) postAdd.removeNode(userMessageId, false)
    return null
  }
  if (incognito) {
    recountBranchFlagsUnder(parentId ?? null)
    return { userMessageId, userStorePromise: Promise.resolve({ id: userMessageId }), storedId: userMessageId }
  }

  const userStorePromise = (async () => {
    const encrypted = await encryptMessageContent(content, extras, creds, { chatId, messageId: userMessageId })
    const fileIds = referencedFileIds(extras)
    const result = await api.storeMessage({
      chatId,
      sender: 'user',
      parent_message_id: parentId ?? undefined,
      client_id: userMessageId,
      ...(fileIds.length > 0 ? { file_ids: fileIds } : {}),
      ...encrypted,
    })
    const s = useMessageGraphStore.getState()
    if (s.chatId !== chatId) {
      if (s.nodes.has(userMessageId)) s.removeNode(userMessageId, false)
      return result
    }
    if (s.nodes.has(userMessageId)) {
      s.updateNodeMessage(userMessageId, { has_siblings: result.has_siblings, is_fork: result.is_fork })
      s.updateNodeStatus(userMessageId, 'stored')
      if (result.has_siblings) _flagSiblings(userMessageId)
    }
    return result
  })()

  store.addPendingStore(userMessageId, userStorePromise)
  userStorePromise.then((result) => {
    const s = useMessageGraphStore.getState()
    s.removePendingStore(userMessageId)
    if (result.id !== userMessageId) s.removePendingStore(result.id)
  }).catch((err) => {
    console.error('Failed to store user message:', err)
    const gs = useMessageGraphStore.getState()
    gs.removePendingStore(userMessageId)
    if (gs.chatId !== chatId) return
    gs.removeNode(userMessageId, false)
    gs.streaming.abortController?.abort()
    d.showAlert('Failed to save your message. Please try again.', { type: 'error' })
  })

  try {
    const result = await userStorePromise
    // Stored even if the user has since opened another chat: the reply is
    // still generated and stored in this chat (executeStream runs it in the
    // background), so the message isn't left without one.
    return { userMessageId, userStorePromise, storedId: result.id }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Chat load identity (latest-wins)
// ---------------------------------------------------------------------------

export interface ChatLoadIdentity {
  chatId: string
  taskId: number
  /** A chat with no async load task in flight: identity is the task object itself. */
  initialTask?: ChatLoadTaskState
}

function _captureChatLoadIdentity(chatId: string): ChatLoadIdentity {
  const store = useMessageGraphStore.getState()
  const task = store.loadTask
  return {
    chatId,
    taskId: task.taskId,
    ...(!store.isChatLoadTaskCurrent(chatId, task.taskId) ? { initialTask: task } : {}),
  }
}

function _isChatLoadIdentityCurrent(identity?: ChatLoadIdentity): boolean {
  if (!identity) return true
  const store = useMessageGraphStore.getState()
  return store.chatId === identity.chatId
    && (identity.initialTask
      ? store.loadTask === identity.initialTask
      : store.isChatLoadTaskCurrent(identity.chatId, identity.taskId))
}

// ---------------------------------------------------------------------------
// loadChat / refreshMessages
// ---------------------------------------------------------------------------

async function fetchDecryptedMessages(
  chatId: string,
  creds: EncryptionCredentials,
  activeLeafOverride?: string | null,
  signal?: AbortSignal,
): Promise<{ messages: Message[]; serverActiveId: string | null }> {
  const response = await api.getEncryptedMessages(chatId)
  const { messages, failedCount } = await decryptMessages(response.messages || [], chatId, creds, signal)
  if (failedCount > 0) {
    deps().showAlert(
      `${failedCount} message${failedCount > 1 ? 's' : ''} could not be decrypted and will not be displayed.`,
      { type: 'warning' },
    )
  }
  return { messages, serverActiveId: activeLeafOverride ?? response.active_message_id ?? null }
}

function _mergeActivePathMessages(messages: Message[], serverActiveId: string | null): boolean {
  const store = useMessageGraphStore.getState()
  const newNodes: Array<{ message: Message; parentId: string | null; status: 'stored' }> = []
  const refreshes: NodeMessageUpdateEntry[] = []
  const reparents: Array<{ id: string; parentId: string }> = []

  for (const message of messages) {
    const parentId = message.parent_message_id ?? null
    const existing = store.nodes.get(message.id)
    if (existing) {
      if (existing.parentId !== parentId && parentId && store.nodes.has(parentId)) {
        reparents.push({ id: message.id, parentId })
      }
      // Full content arrived: mark contentLoaded so lazy loaders don't refetch.
      refreshes.push({ id: message.id, updates: message, options: { contentLoaded: true }, status: 'stored' })
    } else {
      newNodes.push({ message, parentId, status: 'stored' })
    }
  }

  if (newNodes.length > 0) store.addNodes(newNodes)
  for (const rp of reparents) useMessageGraphStore.getState().reparentNode(rp.id, rp.parentId)
  if (refreshes.length > 0) useMessageGraphStore.getState().updateNodeMessages(refreshes)

  const merged = useMessageGraphStore.getState()
  if (serverActiveId && merged.nodes.has(serverActiveId)) {
    merged.setActiveLeaf(findLeaf(merged.nodes, serverActiveId))
    return true
  }
  return false
}

/**
 * Fetch, decrypt, and load a chat's active path into the store (the server
 * self-repairs the active path). Then load the cached summary, and the full
 * tree when the root has unloaded siblings.
 */
export async function loadChat(
  chatId: string,
  activeLeafId?: string | null,
  chatObject?: Pick<Chat, 'cached_summary_encrypted' | 'cached_summary_iv' | 'cached_summary_salt' | 'cached_summary_message_ids' | 'cached_summary_enc_version'>,
  summaryNotWiped: () => boolean = cachedSummaryWipeGuard(chatId),
): Promise<void> {
  const creds = deps().getCredentials()
  if (!creds || isIncognitoChatId(chatId)) return

  const loadTask = useMessageGraphStore.getState().beginChatLoadTask(chatId)
  let fetched: { messages: Message[]; serverActiveId: string | null }
  try {
    fetched = await fetchDecryptedMessages(chatId, creds, activeLeafId, loadTask.signal)
  } catch (err) {
    const store = useMessageGraphStore.getState()
    if (err instanceof DecryptAbortedError || loadTask.signal.aborted || !store.isChatLoadTaskCurrent(chatId, loadTask.taskId)) return
    throw err
  }
  if (!useMessageGraphStore.getState().isChatLoadTaskCurrent(chatId, loadTask.taskId)) return
  const { messages, serverActiveId } = fetched
  const current = useMessageGraphStore.getState()
  if (current.chatId && current.chatId !== chatId) return

  // A richer graph (full tree already loaded) is merged into, not replaced.
  if (current.chatId === chatId && current.nodes.size > messages.length && messages.length > 0) {
    if (!_mergeActivePathMessages(messages, serverActiveId)) {
      useMessageGraphStore.getState().replaceMessages(chatId, messages, serverActiveId, loadTask.taskId)
    }
  } else {
    useMessageGraphStore.getState().loadChat(chatId, messages, serverActiveId, loadTask.taskId)
  }
  if (serverActiveId) {
    const updated = useMessageGraphStore.getState()
    if (updated.nodes.has(serverActiveId)) {
      const leaf = findLeaf(updated.nodes, serverActiveId)
      if (leaf !== updated.activeLeafId) updated.setActiveLeaf(leaf)
    } else if (updated.nodes.size > 0) {
      const leaf = findNewestRootLeaf(updated.nodes)
      if (leaf) updated.setActiveLeaf(leaf)
    }
  }

  if (!useMessageGraphStore.getState().isChatLoadTaskCurrent(chatId, loadTask.taskId)) return

  if (chatObject) {
    await loadCachedSummary({ id: chatId, ...chatObject }, { chatId, taskId: loadTask.taskId }, summaryNotWiped)
  }

  // A single root that reports siblings means root branches aren't loaded.
  const post = useMessageGraphStore.getState()
  if (post.chatId === chatId && post.isChatLoadTaskCurrent(chatId, loadTask.taskId)) {
    const roots = [...post.nodes.values()].filter((n) => !n.parentId || !post.nodes.has(n.parentId))
    if (roots.length === 1 && roots[0].message.has_siblings) {
      loadFullTree({ chatId, taskId: loadTask.taskId }).catch((err) => console.error('loadFullTree failed:', err))
    }
  }
}

/** Re-fetch and rebuild the graph without resetting context. */
async function refreshMessages(chatId: string, expectedTaskId?: number): Promise<void> {
  // An incognito chat's graph is its only copy.
  if (isIncognitoChatId(chatId)) return
  const store = useMessageGraphStore.getState()
  if (store.chatId !== chatId || (expectedTaskId !== undefined && store.loadTask.taskId !== expectedTaskId)) return
  const creds = deps().getCredentials()
  if (!creds) return

  const loadTask = store.beginChatLoadTask(chatId)
  let fetched: { messages: Message[]; serverActiveId: string | null }
  try {
    fetched = await fetchDecryptedMessages(chatId, creds, undefined, loadTask.signal)
  } catch (err) {
    const s = useMessageGraphStore.getState()
    if (err instanceof DecryptAbortedError || loadTask.signal.aborted || !s.isChatLoadTaskCurrent(chatId, loadTask.taskId)) return
    throw err
  }
  if (!useMessageGraphStore.getState().isChatLoadTaskCurrent(chatId, loadTask.taskId)) return
  const { messages, serverActiveId } = fetched
  if (useMessageGraphStore.getState().chatId !== chatId) return

  let merged = false
  if (useMessageGraphStore.getState().nodes.size > messages.length && messages.length > 0) {
    merged = _mergeActivePathMessages(messages, serverActiveId)
  }
  if (!merged) useMessageGraphStore.getState().replaceMessages(chatId, messages, serverActiveId, loadTask.taskId)
}

/** Public refresh (e.g. after another tab changed the chat). */
export function reloadActivePath(): Promise<void> {
  const chatId = useMessageGraphStore.getState().chatId
  return chatId ? refreshMessages(chatId) : Promise.resolve()
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

function _resolveParentFromActivePath(
  store: { nodes: Map<string, MessageNode>; activeLeafId: string | null },
  overrideParentId?: string | null,
  precomputedActivePath?: string[],
): string | null | undefined {
  if (overrideParentId !== undefined) return overrideParentId
  const activePath = precomputedActivePath ?? getActivePath(store.nodes, store.activeLeafId)
  return activePath.length > 0 ? activePath[activePath.length - 1] : undefined
}

/**
 * A fresh summary was built under the summary settings in effect when its
 * send started. If they changed since, the server already dropped every
 * cached summary: don't reuse or re-save this one.
 */
function _withoutWipedSummary(stats: api.SendMessageContextStats, summaryNotWiped: () => boolean): api.SendMessageContextStats {
  return stats.generated_summary && !summaryNotWiped() ? { ...stats, generated_summary: null } : stats
}

function _handleContextStats(chatId: string, rawStats: api.SendMessageContextStats, summaryNotWiped: () => boolean) {
  const s = useMessageGraphStore.getState()
  if (s.chatId !== chatId) return
  const stats = _withoutWipedSummary(rawStats, summaryNotWiped)
  s.setContext({
    contextStats: stats,
    cachedSummary: stats.generated_summary ?? s.context.cachedSummary,
    pendingContextEvent: buildContextEventFromStats(stats),
  })
  if (s.currentChat?.id === chatId) {
    // Persisted server-side without summary text; mirror that locally.
    s.updateCurrentChat({ last_context_stats: { ...stats, generated_summary: null } })
  }
  if (stats.generated_summary) {
    void saveCachedSummary(chatId, stats.generated_summary, summaryNotWiped)
  }
}

function _applyPendingContextEvent(messageId: string) {
  const s = useMessageGraphStore.getState()
  const event = s.context.pendingContextEvent
  if (!event) return
  if (s.nodes.has(messageId)) s.updateNodeMessage(messageId, { context_event: event })
  s.setContext({ pendingContextEvent: undefined })
}

function _clearPendingContextEvent(chatId: string) {
  const s = useMessageGraphStore.getState()
  if (s.chatId !== chatId || !s.context.pendingContextEvent) return
  s.setContext({ pendingContextEvent: undefined })
}

function _afterReplyStored(chatId: string, storedId: string) {
  _applyPendingContextEvent(storedId)
  useChatListStore.getState().touchChat(chatId)
  deps().onReplyStored?.(chatId)
}

interface SendMessageParams {
  content: string
  /** Files attached to the user message (already encrypted and uploaded). */
  attachments?: MessageAttachment[]
  /** `null` = root message, `undefined` = auto-detect from the active path. */
  parentId?: string | null
  multiModelMode?: boolean
  multiModelConfig?: Array<{ modelId: string; requests: number }>
  primaryModelRequests?: number
  maxTotalRequests?: number
  maxRequestsPerModel?: number
  /** Fires once the user message has been persisted, before streaming begins. */
  onUserMessageCreated?: () => void
}

async function sendMessage(params: SendMessageParams): Promise<boolean> {
  const d = deps()
  const creds = d.getCredentials()
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  if (!chatId || !creds) return false
  if (store.streaming.active || store.multiModel.active) return false
  if (_blockedByPendingDelete(chatId)) return false
  const summaryNotWiped = cachedSummaryWipeGuard(chatId)

  // Take the streaming lock synchronously, before any await, so rapid
  // double-sends can't both pass the guard above.
  const sendController = params.multiModelMode ? null : new AbortController()
  if (params.multiModelMode) {
    store.setMultiModel({ active: true, finalizeOnStop: false, showResults: false, results: new Map(), selectedBranch: 'primary' })
  } else {
    store.setStreaming({ active: true, nodeIds: new Set(), abortController: sendController })
  }

  let result: Awaited<ReturnType<typeof executeStream>> | undefined
  try {
    if (params.multiModelMode) {
      return await _sendMultiModelMessage(params, creds, chatId, summaryNotWiped)
    }

    const activePath = params.parentId !== undefined
      ? getActivePath(store.nodes, params.parentId)
      : getActivePath(store.nodes, store.activeLeafId)
    const parentId = _resolveParentFromActivePath(store, params.parentId, activePath)

    const systemPrompt = await _systemPrompt()
    const userExtras: MessageExtras = params.attachments?.length ? { attachments: params.attachments } : {}
    const userResult = await _createAndStoreUserMessage({ chatId, content: params.content, extras: userExtras, creds, parentId })
    if (!userResult) return false
    params.onUserMessageCreated?.()
    const { userMessageId } = userResult

    const model = d.getModel()
    const messageHistory = await _buildHistory(_buildPathMessages(store, activePath), model, creds, {
      id: userMessageId, content: params.content, attachments: params.attachments,
    })
    const samplingParams = _buildSamplingParams(d)

    result = await executeStream({
      chatId,
      message: params.content,
      messageHistory,
      model,
      temperature: samplingParams.temperature,
      maxTokens: samplingParams.max_tokens ?? DEFAULT_MAX_TOKENS,
      samplingParams: _streamSampling(samplingParams),
      // undefined → model default; false explicitly disables reasoning.
      enableThinking: d.getReasoningEnabled(),
      cachedSummary: useMessageGraphStore.getState().context.cachedSummary,
      systemPrompt,
      tools: _toolsFor(model),
      parentNodeId: userMessageId,
      creds,
      onContextStats: (stats) => _handleContextStats(chatId, stats, summaryNotWiped),
      onStored: (stored) => _afterReplyStored(chatId, stored.id),
    })

    const onOriginChat = useMessageGraphStore.getState().chatId === chatId
    if (result.streamError && onOriginChat) {
      _reportStreamError(result.streamError, result.streamErrorKind)
      // A cut-off reply that was kept is stored: the send went through.
      if (!result.storedId) return false
    } else if (!result.aborted && !result.error && !result.storedId && !result.content && onOriginChat) {
      d.showAlert('Failed to generate a response. Please try again.', { type: 'error' })
      return false
    }
    if (result.finishReason === 'length' && onOriginChat) d.showAlert(LENGTH_WARNING, { type: 'warning' })
    if (result.warning && onOriginChat) d.showAlert(result.warning, { type: 'warning' })
    return Boolean(result.storedId)
  } finally {
    // No return in finally (it would override the try's return value).
    // Pin the session controller so a NEWER stream is never torn down.
    const gs = useMessageGraphStore.getState()
    if (gs.chatId === chatId) {
      if (!params.multiModelMode && gs.streaming.active) {
        gs.setStreaming({ active: false, nodeIds: new Set(), abortController: null, expectedAbortController: result?.abortController ?? sendController })
      }
      if (params.multiModelMode && gs.multiModel.active) {
        gs.setMultiModel({
          active: false, streams: new Map(), abortControllers: new Map(),
          finalizeOnStop: false, showResults: false, results: new Map(), selectedBranch: 'primary',
        })
      }
    }
  }
}

/**
 * Send entry point: routes to a single-model or multi-model (compare) send
 * depending on the user's settings.
 */
export async function composeSendMessage(params: {
  content: string
  /** Files attached to this message (encrypted and uploaded by the composer). */
  attachments?: MessageAttachment[]
  onUserMessageCreated?: () => void
}): Promise<{ sent: boolean }> {
  const d = deps()
  const chatId = useMessageGraphStore.getState().chatId
  if (!chatId) return { sent: false }
  if (_blockedByPendingDelete(chatId)) return { sent: false }
  const content = params.content
  const attachments = params.attachments?.length ? params.attachments : undefined
  if (!content.trim() && !attachments) return { sent: false }
  // Image parts only go to models that take image input (the composer
  // explains this before Send; this is the backstop).
  const imageBlock = imageInputBlockReason(_modelInfo(d.getModel()) ?? { id: d.getModel() }, attachments ?? [])
  if (imageBlock) {
    d.showAlert(imageBlock, { type: 'warning' })
    return { sent: false }
  }
  // A new turn closes an open compare panel (its replies stay as branches).
  if (useMessageGraphStore.getState().multiModel.showResults) dismissMultiModelResults()

  const multiModelEnabled = d.getMultiModelEnabled?.() ?? false
  const multiModelConfig = d.getMultiModelConfig?.() ?? []
  const primaryModelRequests = d.getPrimaryModelRequests?.() ?? 1
  const useMultiModel = multiModelEnabled && (multiModelConfig.length > 0 || primaryModelRequests > 1)

  const sent = await sendMessage({
    content,
    attachments,
    multiModelMode: useMultiModel,
    multiModelConfig: useMultiModel ? multiModelConfig : undefined,
    primaryModelRequests: useMultiModel ? primaryModelRequests : undefined,
    maxTotalRequests: useMultiModel ? MAX_TOTAL_REQUESTS : undefined,
    maxRequestsPerModel: useMultiModel ? MAX_REQUESTS_PER_MODEL : undefined,
    onUserMessageCreated: params.onUserMessageCreated,
  })
  return { sent }
}

// ---------------------------------------------------------------------------
// Multi-model send — N parallel /send calls, replies stored as siblings
// ---------------------------------------------------------------------------

// RAF coalescer for multi-model stream writes (latest content per stream,
// flushed at most once per frame; final values are written directly).
const _multiModelPending = new Map<string, string>()
let _multiModelRafScheduled = false
let _multiModelRafHandle: number | undefined

function _flushMultiModelStreamUpdates(): void {
  _multiModelRafScheduled = false
  if (_multiModelPending.size === 0) return
  const s = useMessageGraphStore.getState()
  for (const [streamId, content] of _multiModelPending) s.updateMultiModelStream(streamId, { content })
  _multiModelPending.clear()
}

function _scheduleMultiModelStreamUpdate(streamId: string, content: string): void {
  _multiModelPending.set(streamId, content)
  if (_multiModelRafScheduled) return
  _multiModelRafScheduled = true
  _multiModelRafHandle = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(_flushMultiModelStreamUpdates)
    : (setTimeout(_flushMultiModelStreamUpdates, 16) as unknown as number)
}

function _cancelMultiModelStreamUpdate(streamId: string): void {
  _multiModelPending.delete(streamId)
  if (_multiModelPending.size === 0 && _multiModelRafScheduled) {
    _multiModelRafScheduled = false
    if (_multiModelRafHandle !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(_multiModelRafHandle)
      else clearTimeout(_multiModelRafHandle as unknown as ReturnType<typeof setTimeout>)
    }
  }
}

async function _sendMultiModelMessage(
  params: SendMessageParams,
  creds: EncryptionCredentials,
  chatId: string,
  summaryNotWiped: () => boolean,
): Promise<boolean> {
  const d = deps()
  const store = useMessageGraphStore.getState()
  const chatSwitched = () => useMessageGraphStore.getState().chatId !== chatId
  const activePath = params.parentId !== undefined
    ? getActivePath(store.nodes, params.parentId)
    : getActivePath(store.nodes, store.activeLeafId)
  const parentId = _resolveParentFromActivePath(store, params.parentId, activePath)
  const maxTotalRequests = params.maxTotalRequests ?? MAX_TOTAL_REQUESTS
  const maxPerModel = params.maxRequestsPerModel ?? MAX_REQUESTS_PER_MODEL

  const modelsToUse: Array<{ modelId: string; streamId: string }> = []
  let remaining = maxTotalRequests
  const primaryRequests = Math.min(params.primaryModelRequests ?? 1, remaining, maxPerModel)
  for (let i = 0; i < primaryRequests; i++) {
    modelsToUse.push({ modelId: d.getModel(), streamId: i === 0 ? 'primary' : `primary-${i}` })
    remaining--
  }
  for (const [idx, config] of (params.multiModelConfig ?? []).entries()) {
    const count = Math.min(config.requests, maxPerModel, remaining)
    for (let i = 0; i < count; i++) {
      modelsToUse.push({ modelId: config.modelId, streamId: `secondary-${idx}-${i}` })
      remaining--
    }
  }

  const initialStreams = new Map<string, MultiModelStream>()
  const streamAbortControllers = new Map<string, AbortController>()
  for (const m of modelsToUse) {
    initialStreams.set(m.streamId, { content: '', isStreaming: true, modelId: m.modelId })
    streamAbortControllers.set(m.streamId, new AbortController())
  }
  store.setMultiModel({ streams: initialStreams, abortControllers: streamAbortControllers })

  const systemPrompt = await _systemPrompt()
  const userExtras: MessageExtras = params.attachments?.length ? { attachments: params.attachments } : {}
  const userResult = await _createAndStoreUserMessage({ chatId, content: params.content, extras: userExtras, creds, parentId })
  if (!userResult) return false
  params.onUserMessageCreated?.()
  // Leaving the chat ends a compare session (its streams were aborted).
  if (chatSwitched()) return false
  const { userMessageId, storedId: userStoredId } = userResult
  for (const m of modelsToUse) useMessageGraphStore.getState().updateMultiModelStream(m.streamId, { parentMessageId: userStoredId })

  // One history per image capability: models without image input get the
  // images as `[image: name]` text.
  const pathMessages = _buildPathMessages(useMessageGraphStore.getState(), activePath)
  const pending = { id: userMessageId, content: params.content, attachments: params.attachments }
  const histories = new Map<boolean, Promise<SendHistoryEntry[]>>()
  const historyFor = (modelId: string) => {
    const supportsImages = modelSupportsImages(_modelInfo(modelId))
    let history = histories.get(supportsImages)
    if (!history) {
      history = buildSendHistory({
        messages: pathMessages,
        stripReasoning: d.getStripReasoningFromHistory(),
        pendingUserMessage: pending,
        supportsImages,
        resolvers: defaultResolvers(creds),
      })
      histories.set(supportsImages, history)
    }
    return history
  }
  const samplingParams = _buildSamplingParams(d)
  const streamBuffers = new Map<string, string>()
  // What served each end-to-end encrypted reply (stored inside its ciphertext).
  const e2eRecords = new Map<string, E2ERecord>()
  const erroredStreams = new Set<string>()
  const availableModels = d.getAvailableModels?.() ?? []
  const cachedSummary = useMessageGraphStore.getState().context.cachedSummary
  let billingErrorKind: api.SseErrorKind

  await Promise.allSettled(modelsToUse.map(async (modelConfig) => {
    const controller = streamAbortControllers.get(modelConfig.streamId)
    if (!controller) return
    const modelData = availableModels.find((m) => m.id === modelConfig.modelId)
    // Reasoning toggle only for models that support it (or when the catalog is unknown).
    const enableThinking = !modelData || modelData.supports_reasoning ? d.getReasoningEnabled() : undefined
    let chunkChain = Promise.resolve()
    const batchChunk = createChunkBatcher()
    let streamResponse = ''
    const messageHistory = await historyFor(modelConfig.modelId)

    await api.sendMessage({
      chatId,
      message: params.content,
      messageHistory,
      model: modelConfig.modelId,
      temperature: samplingParams.temperature,
      maxTokens: samplingParams.max_tokens ?? DEFAULT_MAX_TOKENS,
      samplingParams: _streamSampling(samplingParams),
      enableThinking,
      cachedSummary,
      systemPrompt,
      chatSettings: incognitoChatSettings(chatId),
      signal: controller.signal,
      onE2E: (record) => e2eRecords.set(modelConfig.streamId, record),
      onContextStats: (stats) => {
        if (!chatSwitched() && modelConfig.streamId === 'primary') _handleContextStats(chatId, stats, summaryNotWiped)
      },
      onChunk: (chunk) => {
        chunkChain = batchChunk(chunk, async (batch) => {
          // Buffers accumulate even after a chat switch: they are what gets
          // persisted to the origin chat. Only the preview writes are gated.
          const next = (streamBuffers.get(modelConfig.streamId) || '') + batch
          streamBuffers.set(modelConfig.streamId, next)
          if (!chatSwitched()) _scheduleMultiModelStreamUpdate(modelConfig.streamId, next)
        })
      },
      onDone: (response) => {
        streamResponse = response
      },
      onError: (error, kind) => {
        _cancelMultiModelStreamUpdate(modelConfig.streamId)
        const isAbort = kind === 'aborted' || controller.signal.aborted
        if (!isAbort) {
          erroredStreams.add(modelConfig.streamId)
          if (api.isChutesBillingKind(kind)) billingErrorKind = kind
          const message = `Error: ${api.formatSseError(error, kind)}`
          streamBuffers.set(modelConfig.streamId, message)
          useMessageGraphStore.getState().updateMultiModelStream(modelConfig.streamId, { content: message, isStreaming: false })
        } else {
          useMessageGraphStore.getState().updateMultiModelStream(modelConfig.streamId, { isStreaming: false })
        }
      },
    })

    await chunkChain
    if (erroredStreams.has(modelConfig.streamId)) return
    const finalContent = streamBuffers.get(modelConfig.streamId) || streamResponse
    streamBuffers.set(modelConfig.streamId, finalContent)
    if (!chatSwitched()) {
      _cancelMultiModelStreamUpdate(modelConfig.streamId)
      useMessageGraphStore.getState().updateMultiModelStream(modelConfig.streamId, { content: finalContent, isStreaming: false })
    }
  }))

  if (billingErrorKind) d.onBillingError?.(billingErrorKind)
  const multiModelChatSwitched = chatSwitched()

  const currentState = useMessageGraphStore.getState()
  // cancelStreaming already finalized the UI: skip duplicate cleanup/stores.
  if (currentState.multiModel.showResults) {
    _clearPendingContextEvent(chatId)
    return true
  }
  const anyAborted = Array.from(streamAbortControllers.values()).some((c) => c.signal.aborted)
  if (anyAborted && !currentState.multiModel.finalizeOnStop) {
    _clearPendingContextEvent(chatId)
    currentState.setMultiModel({ active: false, streams: new Map(), results: new Map(), showResults: false, abortControllers: new Map() })
    return false
  }

  // Store every successful reply as a sibling under the user message:
  // the first is the original, the rest are rerolls (`order_index` keeps
  // their order).
  const streamMessageIds = new Map<string, string>()
  const pendingContextEvent = useMessageGraphStore.getState().context.pendingContextEvent
  await Promise.allSettled(modelsToUse.map(async (modelConfig, modelIndex) => {
    if (erroredStreams.has(modelConfig.streamId)) return
    const content = (streamBuffers.get(modelConfig.streamId) || '').trim()
    if (!content) return
    try {
      const clientId = crypto.randomUUID()
      const record = e2eRecords.get(modelConfig.streamId)
      if (isIncognitoChatId(chatId)) {
        if (chatSwitched()) return
        _addLocalMessage({
          id: clientId,
          chatId,
          content,
          sender: 'assistant',
          timestamp: new Date(Date.now() + modelIndex).toISOString(),
          model: modelConfig.modelId,
          parent_message_id: userStoredId,
          context_event: pendingContextEvent,
          ...(record ? { e2e: record } : {}),
        }, userStoredId)
        streamMessageIds.set(modelConfig.streamId, clientId)
        return
      }
      const encrypted = await encryptMessageContent(content, record ? { e2e: record } : undefined, creds, { chatId, messageId: clientId })
      const result = await api.storeMessage({
        chatId,
        sender: 'assistant',
        model: modelConfig.modelId,
        parent_message_id: userStoredId,
        is_reroll: modelIndex > 0,
        order_index: modelIndex,
        client_id: clientId,
        context_event: pendingContextEvent,
        ...encrypted,
      })
      streamMessageIds.set(modelConfig.streamId, result.id)
      if (!chatSwitched()) {
        useMessageGraphStore.getState().addNode({
          id: result.id,
          chatId,
          content,
          sender: 'assistant',
          timestamp: new Date(Date.now() + modelIndex).toISOString(),
          model: modelConfig.modelId,
          parent_message_id: userStoredId,
          has_siblings: result.has_siblings,
          is_fork: result.is_fork,
          context_event: pendingContextEvent,
          ...(record ? { e2e: record } : {}),
        }, userStoredId, 'stored')
        if (result.has_siblings) _flagSiblings(result.id)
      }
    } catch (err) {
      console.error('Multi-model store failed:', err)
    }
  }))
  _clearPendingContextEvent(chatId)
  if (streamMessageIds.size > 0) {
    useChatListStore.getState().touchChat(chatId)
    d.onReplyStored?.(chatId)
  }

  if (multiModelChatSwitched) {
    useMessageGraphStore.getState().setMultiModel({
      active: false, streams: new Map(), abortControllers: new Map(),
      showResults: false, results: new Map(), finalizeOnStop: false, selectedBranch: 'primary',
    })
    return false
  }

  const results = new Map<string, MultiModelResult>()
  for (const modelConfig of modelsToUse) {
    if (erroredStreams.has(modelConfig.streamId)) continue
    const content = (streamBuffers.get(modelConfig.streamId) || '').trim()
    if (!content) continue
    results.set(modelConfig.streamId, {
      content,
      modelId: modelConfig.modelId,
      messageId: streamMessageIds.get(modelConfig.streamId),
      parentMessageId: userStoredId,
    })
  }
  if (useMessageGraphStore.getState().multiModel.showResults) return true
  if (results.size === 0 && erroredStreams.size > 0) {
    d.showAlert('None of the models produced a reply.', { type: 'error' })
  }
  finalizeMultiModelUI(results)
  return true
}

/**
 * Pick one multi-model result: activate its stored sibling (or store it
 * now when it was finalized by Stop before being stored).
 */
export async function selectMultiModelBranch(branchKey: string): Promise<void> {
  const d = deps()
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  const refreshTaskId = store.loadTask.taskId
  if (!chatId) return
  const result = store.multiModel.results.get(branchKey)
  if (!result) return

  const closeResults = () => useMessageGraphStore.getState().setMultiModel({
    selectedBranch: branchKey, showResults: false, streams: new Map(), results: new Map(), active: false,
  })

  if (result.messageId) {
    try {
      if (!isIncognitoChatId(chatId)) await api.activateReroll(result.messageId)
    } catch (err) {
      console.error('Failed to activate multi-model branch:', err)
      d.showAlert('Failed to activate the selected reply. Please try again.', { type: 'error' })
      return
    }
    if (useMessageGraphStore.getState().chatId !== chatId) return
    closeResults()
    clearCachedSummaryIfAffected(chatId, [result.messageId])
    const s = useMessageGraphStore.getState()
    if (s.nodes.has(result.messageId)) s.setActiveLeaf(result.messageId)
    else await refreshMessages(chatId, refreshTaskId)
    return
  }

  if (!result.content) return
  const creds = d.getCredentials()
  if (!creds) return
  const parentMessageId = result.parentMessageId ?? null
  if (isIncognitoChatId(chatId)) {
    closeResults()
    const clientId = crypto.randomUUID()
    _addLocalMessage({
      id: clientId,
      chatId,
      content: result.content,
      sender: 'assistant',
      timestamp: new Date().toISOString(),
      model: result.modelId,
      parent_message_id: parentMessageId ?? undefined,
    }, parentMessageId)
    useMessageGraphStore.getState().setActiveLeaf(clientId)
    clearCachedSummaryIfAffected(chatId, [clientId])
    return
  }
  try {
    const clientId = crypto.randomUUID()
    const encrypted = await encryptMessageContent(result.content, undefined, creds, { chatId, messageId: clientId })
    const storeResult = await api.storeMessage({
      chatId,
      sender: 'assistant',
      model: result.modelId,
      parent_message_id: parentMessageId ?? undefined,
      client_id: clientId,
      activate_reroll: true,
      ...encrypted,
    })
    if (useMessageGraphStore.getState().chatId !== chatId) return
    closeResults()
    const s = useMessageGraphStore.getState()
    s.addNode({
      id: storeResult.id,
      chatId,
      content: result.content,
      sender: 'assistant',
      timestamp: new Date().toISOString(),
      model: result.modelId,
      parent_message_id: parentMessageId ?? undefined,
      has_siblings: storeResult.has_siblings,
      is_fork: storeResult.is_fork,
    }, parentMessageId, 'stored')
    if (storeResult.has_siblings) _flagSiblings(storeResult.id)
    useMessageGraphStore.getState().setActiveLeaf(storeResult.id)
    clearCachedSummaryIfAffected(chatId, [storeResult.id])
  } catch (err) {
    console.error('Failed to store the selected multi-model result:', err)
    d.showAlert('Failed to save the selected reply. You can try again.', { type: 'error' })
  }
}

/** Close the compare panel without picking; stored replies stay as branches. */
export function dismissMultiModelResults(): void {
  const s = useMessageGraphStore.getState()
  // Make sure the active branch shows a stored reply when there is one.
  const firstStored = [...s.multiModel.results.values()].find((r) => r.messageId && s.nodes.has(r.messageId))
  s.setMultiModel({ streams: new Map(), results: new Map(), showResults: false, active: false })
  if (firstStored?.messageId) {
    const leaf = s.activeLeafId
    const leafNode = leaf ? s.nodes.get(leaf) : undefined
    if (!leafNode || leafNode.message.sender === 'user') s.setActiveLeaf(firstStored.messageId)
  }
}

/** Discard multi-model results, deleting the stored replies. */
export async function discardMultiModelResults(): Promise<void> {
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  if (!chatId) return
  const ids = [...store.multiModel.results.values()]
    .map((result) => result.messageId)
    .filter((id): id is string => Boolean(id))
  // One batch delete (one transaction under the chat lock): parallel single
  // deletes would race each other's active-message repointing. If it fails,
  // the panel stays open.
  if (ids.length > 0 && !await deleteMessages(ids, { skipConfirm: true })) return
  if (useMessageGraphStore.getState().chatId !== chatId) return
  useMessageGraphStore.getState().setMultiModel({ streams: new Map(), results: new Map(), showResults: false, active: false })
}

// ---------------------------------------------------------------------------
// Reroll
// ---------------------------------------------------------------------------

/**
 * Regenerate a reply. For an assistant message the new reply is a sibling
 * under the same parent (`parent_message_id`); for a user message a new
 * reply is generated under it.
 */
export async function rerollMessage(messageId: string, options?: { discardOriginal?: boolean }): Promise<void> {
  const d = deps()
  const creds = d.getCredentials()
  let store = useMessageGraphStore.getState()
  const chatId = store.chatId
  const refreshTaskId = store.loadTask.taskId
  if (!chatId || !creds) return
  if (store.streaming.active || store.multiModel.active) return
  if (_blockedByPendingDelete(chatId)) return
  const summaryNotWiped = cachedSummaryWipeGuard(chatId)

  let rerollLockController = new AbortController()
  store.setStreaming({ active: true, nodeIds: new Set(), abortController: rerollLockController })

  let targetNode = store.nodes.get(messageId)

  // Not in the graph (another branch): activate it and reload. An incognito chat's graph is whole.
  if (!targetNode && isIncognitoChatId(chatId)) {
    store.setStreaming({ active: false, nodeIds: new Set(), abortController: null, expectedAbortController: rerollLockController })
    return
  }
  if (!targetNode) {
    try {
      await api.activateReroll(messageId)
      const before = useMessageGraphStore.getState()
      if (
        before.chatId !== chatId
        || before.loadTask.taskId !== refreshTaskId
        || before.streaming.abortController !== rerollLockController
      ) return
      await refreshMessages(chatId, refreshTaskId)
      store = useMessageGraphStore.getState()
      // replaceMessages aborted our lock and reset streaming: re-acquire
      // with a fresh controller, unless another session took the slot.
      if (store.chatId === chatId) {
        if (store.streaming.active) {
          if (store.streaming.abortController !== rerollLockController) return
        } else {
          rerollLockController = new AbortController()
          store.setStreaming({ active: true, nodeIds: new Set(), abortController: rerollLockController })
        }
      }
      targetNode = store.nodes.get(messageId)
      if (!targetNode) {
        d.showAlert('Could not load the message to regenerate. Please refresh.', { type: 'error' })
        const gs = useMessageGraphStore.getState()
        if (gs.chatId === chatId) {
          gs.setStreaming({ active: false, nodeIds: new Set(), abortController: null, expectedAbortController: rerollLockController })
        }
        return
      }
    } catch (err) {
      console.error('Failed to activate and fetch message for reroll:', err)
      const gs = useMessageGraphStore.getState()
      if (gs.chatId === chatId) {
        gs.setStreaming({ active: false, nodeIds: new Set(), abortController: null, expectedAbortController: rerollLockController })
      }
      return
    }
  }

  const targetMessage = targetNode.message
  const isUserMessage = targetMessage.sender === 'user'

  // Image replies regenerate with their image model (never another one).
  const imageTarget = _imageRegenerationTarget(store.nodes, targetNode)
  if (imageTarget) {
    try {
      if (imageTarget.video && !await d.showConfirm(_againQuestion(imageTarget.model, imageTarget.video), { title: 'Make this video again', confirmText: 'Make it again' })) return
      await _runImageGeneration({
        chatId,
        parentId: imageTarget.parentId,
        prompt: imageTarget.prompt,
        model: imageTarget.model,
        inputs: imageTarget.inputs,
        isReroll: imageTarget.isReroll,
        controller: rerollLockController,
        creds,
        video: imageTarget.video,
      })
    } finally {
      const gs = useMessageGraphStore.getState()
      if (gs.chatId === chatId && gs.streaming.active) {
        gs.setStreaming({ active: false, nodeIds: new Set(), abortController: null, expectedAbortController: rerollLockController })
      }
    }
    return
  }

  let result: Awaited<ReturnType<typeof executeStream>> | undefined
  try {
    let effectivePath = getActivePath(store.nodes, store.activeLeafId)
    let targetIdx = effectivePath.indexOf(messageId)
    if (targetIdx === -1) {
      effectivePath = getActivePath(store.nodes, messageId)
      targetIdx = effectivePath.indexOf(messageId)
    }

    let userContent: string
    let parentForNewMessage: string | undefined
    if (isUserMessage) {
      userContent = targetMessage.content
      parentForNewMessage = messageId
    } else {
      let userMsg: Message | undefined
      for (let i = targetIdx - 1; i >= 0; i--) {
        const node = store.nodes.get(effectivePath[i])
        if (node?.message.sender === 'user') {
          userMsg = node.message
          break
        }
      }
      userContent = userMsg?.content || ''
      // Prefer the message's own server parent over the graph parent: an
      // orphan promoted to a root keeps `parent_message_id`, so a reroll
      // never creates a new root tree by accident.
      parentForNewMessage = targetMessage.parent_message_id ?? targetNode.parentId ?? undefined
    }
    const historyEnd = isUserMessage ? targetIdx + 1 : targetIdx
    const usePrimary = d.getUsePrimaryModelForRerolls?.() ?? true
    const model = !usePrimary && targetMessage.model ? targetMessage.model : d.getModel()
    const messageHistory = await _buildHistory(_buildPathMessages(store, effectivePath.slice(0, historyEnd)), model, creds)
    const samplingParams = _buildSamplingParams(d)
    const systemPrompt = await _systemPrompt()

    result = await executeStream({
      chatId,
      message: userContent,
      messageHistory,
      model,
      temperature: samplingParams.temperature,
      maxTokens: samplingParams.max_tokens ?? DEFAULT_MAX_TOKENS,
      samplingParams: _streamSampling(samplingParams),
      enableThinking: d.getReasoningEnabled(),
      isReroll: !isUserMessage,
      cachedSummary: store.context.cachedSummary,
      systemPrompt,
      tools: _toolsFor(model),
      parentNodeId: parentForNewMessage ?? null,
      creds,
      onContextStats: (stats) => _handleContextStats(chatId, stats, summaryNotWiped),
      onStored: (stored) => _afterReplyStored(chatId, stored.id),
    })

    if (result.streamError) {
      _reportStreamError(result.streamError, result.streamErrorKind)
    } else if (!result.aborted && !result.error && !result.storedId && !result.content) {
      d.showAlert('Failed to generate a response. Please try again.', { type: 'error' })
    }
    if (result.finishReason === 'length' && useMessageGraphStore.getState().chatId === chatId) {
      d.showAlert(LENGTH_WARNING, { type: 'warning' })
    }
    if (result.warning && useMessageGraphStore.getState().chatId === chatId) d.showAlert(result.warning, { type: 'warning' })
    if (useMessageGraphStore.getState().chatId !== chatId) return

    // Discard the original only for a complete replacement; a cut-off
    // reroll that was kept stays a sibling.
    if (options?.discardOriginal && result.storedId && !result.partialKept && messageId !== result.storedId && !isUserMessage) {
      try {
        const discardNode = useMessageGraphStore.getState().nodes.get(messageId)
        const hasChildren = !!discardNode && discardNode.childIds.length > 0
        let proceed = true
        if (hasChildren) {
          proceed = await d.showConfirm(
            'The original message has replies below it. Discarding it also deletes those replies. Continue?',
            { title: 'Discard original', confirmText: 'Discard', type: 'warning' },
          )
        }
        if (proceed && useMessageGraphStore.getState().chatId === chatId) {
          const removed = collectDescendantMessageIds(useMessageGraphStore.getState().nodes, messageId)
          if (!isIncognitoChatId(chatId)) await api.deleteMessage(messageId, { cascade: true })
          const parentOfDiscarded = useMessageGraphStore.getState().nodes.get(messageId)?.parentId ?? null
          useMessageGraphStore.getState().removeNode(messageId, true)
          if (isIncognitoChatId(chatId)) recountBranchFlagsUnder(parentOfDiscarded)
          emitMessagesDeleted(chatId, removed)
        }
      } catch (err) {
        console.error('Failed to discard the original after reroll:', err)
      }
    }
  } finally {
    const gs = useMessageGraphStore.getState()
    if (gs.chatId === chatId && gs.streaming.active) {
      gs.setStreaming({
        active: false, nodeIds: new Set(), preExistingNodeIds: new Set(), continueKeepPartial: undefined,
        abortController: null, expectedAbortController: result?.abortController ?? rerollLockController,
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Image mode
// ---------------------------------------------------------------------------

interface ImageGenerationRun {
  chatId: string
  /** The stored user message the image goes under. */
  parentId: string
  prompt: string
  /** The image model; a failure never falls back to another one. */
  model: string
  /** Attached images: the request becomes an edit. */
  inputs: MessageAttachment[]
  isReroll: boolean
  controller: AbortController
  creds: EncryptionCredentials
  size?: string
  /** A video run (video mode) and its choices. */
  video?: VideoChoice
  /** Wait for this video job instead of starting another. */
  resumeJobId?: string
  /** A video run's request id (a retry of the same request sends it again). */
  requestId?: string
  /** Save a video on a phone however large it is (the user asked for it). */
  saveLarge?: boolean
  /** The user had asked to stop this job: say that it was finished anyway. */
  finishedAnyway?: boolean
}

type RegenerationTarget = {
  parentId: string
  prompt: string
  model: string
  inputs: MessageAttachment[]
  isReroll: boolean
  video?: VideoChoice
}

/** A stored generated item's choices, to repeat them. */
function _choicesOf(item: MessageImage): Pick<RegenerationTarget, 'video'> {
  return isGeneratedVideo(item)
    ? { video: { duration: item.duration, resolution: item.resolution, aspect_ratio: item.aspect_ratio, ...(item.sound !== undefined ? { sound: item.sound } : {}) } }
    : {}
}

/** What regenerating `node` means when it is (or answers with) an image reply; null otherwise. */
function _imageRegenerationTarget(
  nodes: Map<string, MessageNode>,
  node: MessageNode,
): RegenerationTarget | null {
  const message = node.message
  if (message.sender === 'assistant') {
    if (!isImageReply(message)) return null
    const parentId = message.parent_message_id ?? node.parentId ?? undefined
    if (!parentId) return null
    const user = nodes.get(parentId)?.message
    const image = message.images![0]
    return {
      parentId,
      prompt: user?.content || image.prompt,
      model: image.model || message.model || '',
      inputs: (user?.attachments ?? []).filter((a) => a.kind === 'image'),
      isReroll: true,
      ..._choicesOf(image),
    }
  }
  // A user message whose replies are image replies: generate another one.
  const reply = node.childIds.map((id) => nodes.get(id)?.message).find((m): m is Message => Boolean(m && isImageReply(m)))
  if (!reply) return null
  return {
    parentId: message.id,
    prompt: message.content || reply.images![0].prompt,
    model: reply.images![0].model || reply.model || '',
    inputs: (message.attachments ?? []).filter((a) => a.kind === 'image'),
    isReroll: true,
    ..._choicesOf(reply.images![0]),
  }
}

/** What another version of a video costs, before it is made. */
function _againQuestion(model: string, video: VideoChoice): string {
  const pricing = usePreferencesStore.getState().mediaModels.find((m) => m.id === model)?.pricing
  const price = describeMediaPrice(pricing, video)
  return `This makes a new video and charges it to your Chutes balance.${price ? ` ${price}.` : ''}`
}

const _refusedBilling = (err: unknown) => (err as { status?: number })?.status === 402 && !(err instanceof MediaJobError)

function _describeImageError(err: unknown): string {
  // A refused start; a refused read of a job says nothing about the balance.
  if (_refusedBilling(err)) return 'Your Chutes balance is too low, or this app can\'t bill your Chutes account right now.'
  if (err instanceof Error && err.message) return err.message
  return 'Generation failed.'
}

/** Rounded up: a video just above a limit never reads like the limit itself. */
const _megabytes = (size: number) => Math.ceil(size / (1024 * 1024))

/** "This video has 300 MB, more than the 200 MB a chat stores. Download it until Jan 2, 3:04 AM." */
function _tooLargeMessage(size: number, expiresAt: string | null | undefined): string {
  return `This video has ${_megabytes(size)} MB, more than the ${_megabytes(MAX_VIDEO_BYTES)} MB a chat stores. ${`Download it ${downloadUntil(expiresAt)}`.trimEnd()}.`
}

/** "The video couldn't be saved here. Download it until Jan 2, 3:04 AM." */
function _unsavedMessage(err: unknown, expiresAt: string | null): string {
  const large = err instanceof api.ArtifactTooLargeError ? _megabytes(err.size) : 0
  const download = `Download it ${downloadUntil(expiresAt)}`.trimEnd()
  // The server's own words when the storage is full or the video is too large for it.
  const why = (err as { status?: number })?.status === 413 && err instanceof Error ? ` ${err.message}` : ''
  if (large) return `This video has ${large} MB, which may be too much for this phone to save here. ${download}, or try to save it here.`
  return `The video couldn’t be saved here.${why} ${download}.`
}

async function _runImageGeneration(run: ImageGenerationRun): Promise<boolean> {
  const outcome = await _runOnce(run)
  // The answer to this request was lost, and the job it had started failed since: this click asks for a new one.
  return outcome === 'ended before' ? await _runOnce({ ...run, requestId: undefined }) === true : outcome
}

/**
 * Call `/images/generate`, encrypt and upload the result, and store it as
 * the assistant reply (`model` = the image model, `images: [...]`, no
 * text). On failure the placeholder goes away and the error is kept for a
 * Retry with the same model.
 */
async function _runOnce(run: ImageGenerationRun): Promise<boolean | 'ended before'> {
  const d = deps()
  const { chatId, controller } = run
  const store = useMessageGraphStore.getState()
  if (store.chatId !== chatId || !run.model) return false
  const isVideo = Boolean(run.video)
  const requestId = run.requestId ?? crypto.randomUUID()
  const userId = run.creds.userId
  // Another tab with this chat open follows the same job: it stores the video.
  const release = isVideo ? await holdVideoJob(requestId) : null
  if (isVideo && !release) return false
  if (useMessageGraphStore.getState().chatId !== chatId || controller.signal.aborted) {
    release?.()
    return false
  }
  useImageGenerationStore.getState().setFailure(null)

  const clientId = crypto.randomUUID()
  const addPlaceholder = () => useMessageGraphStore.getState().addNode({
    id: clientId,
    chatId,
    content: '',
    sender: 'assistant',
    timestamp: new Date().toISOString(),
    model: run.model,
    parent_message_id: run.parentId,
    tools: [{ type: isVideo ? 'generate_video' : 'generate_image', status: 'running' }],
  }, run.parentId, 'streaming')
  addPlaceholder()
  const live = useMessageGraphStore.getState()
  live.setStreaming({ ...live.streaming, active: true, nodeIds: new Set([clientId]), abortController: controller })
  live.setActiveLeaf(clientId)

  const removePlaceholder = () => {
    const s = useMessageGraphStore.getState()
    if (s.chatId === chatId && s.nodes.has(clientId)) s.removeNode(clientId, false)
    if (s.chatId === chatId && s.nodes.has(run.parentId)) s.setActiveLeaf(findLeaf(s.nodes, run.parentId))
  }
  const runId = crypto.randomUUID()
  const keptEntry = () => (isVideo ? pendingVideoJobs(userId, chatId).find((kept) => kept.requestId === requestId) : undefined)
  const before = keptEntry()
  const startedAt = before?.startedAt ?? Date.now()
  if (run.video) {
    useMediaJobStore.getState().start({
      runId, requestId, chatId, model: run.model, phase: 'starting', startedAt, controller,
      ...(run.resumeJobId ? { jobId: run.resumeJobId } : {}),
    })
    // Kept before the request goes out: from here on a reload finds the job again.
    const kept = keepVideoJob(userId, {
      requestId, chatId, parentId: run.parentId, model: run.model, video: run.video, startedAt,
      ...(run.isReroll ? { isReroll: true } : {}),
      ...(run.resumeJobId ? { jobId: run.resumeJobId } : {}),
      ...(before?.file ? { file: before.file } : {}),
      ...(before?.expiresAt ? { expiresAt: before.expiresAt } : {}),
    })
    if (!kept && !isIncognitoChatId(chatId)) useMediaJobStore.getState().update(runId, { unkept: true })
  }

  let uploadedId: string | undefined
  let jobId: string | undefined = run.resumeJobId
  // The video job finished (and is charged): from here on a failure offers its file as a download.
  let finished: { index: number; expiresAt: string | null } | undefined
  try {
    const choices = run.video ? {
      ...(run.video.duration ? { duration: run.video.duration } : {}),
      ...(run.video.resolution ? { resolution: run.video.resolution } : {}),
      ...(run.video.aspect_ratio ? { aspect_ratio: run.video.aspect_ratio } : {}),
      ...(run.video.sound !== undefined ? { sound: run.video.sound } : {}),
    } : {}
    let image: MessageImage
    let bytes: Uint8Array
    let mime: string
    let model = run.model
    let width: number | undefined
    let height: number | undefined
    let thumbnail: NonNullable<Awaited<ReturnType<typeof inspectImage>>>['thumbnail'] | null = null
    let e2e: E2ERecord | undefined
    let charge: number | null = null
    if (before?.file) {
      // Made and uploaded before: only its message is missing.
      image = { ...before.file, prompt: run.prompt, model, ...(run.inputs[0] ? { edit_of: run.inputs[0].file_id } : {}), ...choices }
    } else {
      if (run.video) {
        const picture = run.inputs[0] && !run.resumeJobId ? await resolveImageDataUrl(run.inputs[0].file_id, run.inputs[0].mime, run.creds) : null
        if (run.inputs[0] && !run.resumeJobId && !picture) throw new MediaJobError('The attached picture could not be read anymore.')
        const result = await runVideoJob({
          model: run.model,
          prompt: run.prompt,
          ...run.video,
          ...(picture ? { first_frame: picture } : {}),
          resumeJobId: run.resumeJobId,
          // A larger one is not loaded at all: its download goes straight to the disk.
          maxBytes: isPhone() && !run.saveLarge ? PHONE_VIDEO_BYTES : MAX_VIDEO_BYTES,
          requestId,
          repeated: Boolean(run.requestId),
          signal: controller.signal,
          onUpdate: (update) => {
            if (jobId !== update.jobId) updateVideoJob(userId, requestId, { jobId: update.jobId })
            jobId = update.jobId
            useMediaJobStore.getState().update(runId, { jobId: update.jobId, phase: update.phase })
          },
          onFinished: (file) => {
            finished = file
            updateVideoJob(userId, requestId, { saving: true, ...(file.expiresAt ? { expiresAt: file.expiresAt } : {}) })
          },
        })
        bytes = result.bytes
        mime = result.mime
        jobId = result.jobId
        charge = result.charge
        useMediaJobStore.getState().update(runId, { phase: 'saving' })
      } else {
        const inputImages = (await Promise.all(run.inputs.map((a) => resolveImageDataUrl(a.file_id, a.mime, run.creds))))
          .filter((url): url is string => Boolean(url))
        if (run.inputs.length > 0 && inputImages.length === 0) throw new Error('The attached image could not be read anymore.')
        const result = await api.generateImage({
          model: run.model,
          prompt: run.prompt,
          ...(inputImages.length > 0 ? { input_images: inputImages } : {}),
          ...(run.size ? { size: run.size } : {}),
          signal: controller.signal,
        })
        mime = result.mime || 'image/png'
        bytes = base64ToBytes(result.b64)
        const info = await inspectImage(new Blob([bytes as BlobPart], { type: mime }))
        width = result.width ?? info?.width
        height = result.height ?? info?.height
        thumbnail = info?.thumbnail ?? null
        model = result.model || run.model
        e2e = result.e2e
      }
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
      const extension = mime.split('/')[1] === 'jpeg' ? 'jpg' : (mime.split('/')[1] ?? (isVideo ? 'mp4' : 'png'))
      const name = `${isVideo ? 'video' : 'image'}.${extension}`
      const uploaded = await uploadEncryptedFile({
        bytes,
        metadata: {
          name, mime, kind: isVideo ? 'video' : 'image', ...(width ? { width } : {}), ...(height ? { height } : {}), prompt: run.prompt, model,
        },
        purpose: 'generated',
        thumbnail,
        creds: run.creds,
        signal: controller.signal,
        incognito: isIncognitoChatId(chatId),
      })
      uploadedId = uploaded.file_id
      if (isVideo) updateVideoJob(userId, requestId, { file: { file_id: uploaded.file_id, mime, size: bytes.length, ...(charge !== null ? { charge } : {}) } })
      image = {
        file_id: uploaded.file_id,
        prompt: run.prompt,
        model,
        mime,
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(run.inputs[0] ? { edit_of: run.inputs[0].file_id } : {}),
        ...(uploaded.thumbnail_id ? { thumbnail_id: uploaded.thumbnail_id } : {}),
        ...choices,
        ...(charge !== null ? { charge } : {}),
        ...(isVideo ? { size: bytes.length } : {}),
      }
    }
    if (isVideo && useMessageGraphStore.getState().chatId === chatId && !useMessageGraphStore.getState().nodes.has(clientId)) {
      // The chat was left and opened again meanwhile, which loads it without this reply's placeholder.
      const entry = keptEntry()
      if (!useMessageGraphStore.getState().nodes.has(run.parentId)) {
        // Its message was deleted: the file belongs to no message, and the server removes it after a day.
        forgetVideoJob(userId, requestId)
        return false
      }
      if (entry && _wentOn(entry)) {
        _offerVideo(entry, run.finishedAnyway ? FINISHED_ANYWAY : VIDEO_READY, { action: 'Show video', info: true })
        return false
      }
      addPlaceholder()
    }
    const s = useMessageGraphStore.getState()
    if (s.chatId === chatId && s.nodes.has(clientId)) s.updateNodeMessage(clientId, { images: [image], tools: undefined, ...(e2e ? { e2e } : {}) })
    const stored = await finalizeStreamedNode({
      chatId,
      clientId,
      content: '',
      extras: { images: [image], ...(e2e ? { e2e } : {}) },
      parentId: run.parentId,
      model,
      // With its chat closed nobody can say whether the conversation went on there: the video becomes a version beside it,
      // and what the chat shows stays.
      ...(isVideo && useMessageGraphStore.getState().chatId !== chatId
        ? { isReroll: true, activateReroll: false }
        : { isReroll: run.isReroll, activateReroll: run.isReroll }),
      creds: run.creds,
      clearStreaming: true,
      abortController: controller,
    })
    if (!stored) {
      // An image goes with its reply. A video was paid for, so its job is kept while its message is there.
      if (!isVideo) {
        void api.deleteFile(image.file_id).catch(() => {})
      } else if (useMessageGraphStore.getState().nodes.has(run.parentId)) {
        // The file may have gone with the reply that was taken back: the next attempt gets it from the job.
        updateVideoJob(userId, requestId, { file: undefined })
        const entry = keptEntry()
        if (entry) _offerVideo(entry, VIDEO_READY, { action: 'Show video', info: true })
      } else {
        forgetVideoJob(userId, requestId)
      }
      return false
    }
    if (isVideo) forgetVideoJob(userId, requestId)
    if (run.finishedAnyway && useMessageGraphStore.getState().chatId === chatId) {
      useImageGenerationStore.getState().setFailure({ chatId, parentId: run.parentId, model: run.model, prompt: run.prompt, inputs: run.inputs, message: FINISHED_ANYWAY, info: true })
    }
    const after = useMessageGraphStore.getState()
    if (after.chatId === chatId && after.nodes.has(stored.storedId)) {
      after.updateNodeMessage(stored.storedId, { tools: undefined })
      after.setActiveLeaf(stored.storedId)
    }
    _afterReplyStored(chatId, stored.storedId)
    return true
  } catch (err) {
    removePlaceholder()
    if (uploadedId && !isVideo) void api.deleteFile(uploadedId).catch(() => {})
    // Stopped waiting, or left the chat: a video's job stays kept and is picked up where it was.
    if (controller.signal.aborted || (err as { name?: string })?.name === 'AbortError') {
      if (isVideo) updateVideoJob(userId, requestId, { saving: undefined })
      return false
    }
    if (err instanceof EarlierJobEnded) {
      forgetVideoJob(userId, requestId)
      return 'ended before'
    }
    if (isVideo && jobId && err instanceof api.ArtifactTooLargeError && err.size > MAX_VIDEO_BYTES) {
      // Nothing failed: a chat has no room for it. It is offered until it expires, here and when the chat is opened again.
      updateVideoJob(userId, requestId, { saving: undefined, tooLarge: err.size })
      const entry = keptEntry()
      if (entry) _offerVideo(entry, _tooLargeMessage(err.size, entry.expiresAt), _asDownload(jobId, finished?.index))
      return false
    }
    const status = (err as { status?: number })?.status ?? 0
    // Its uploaded file was refused (deleted in the library, say): the next attempt gets it from the job again.
    if (before?.file && status >= 400 && status < 500) updateVideoJob(userId, requestId, { file: undefined })
    // Finished but not stored: the job is kept, and its file is offered until it expires.
    const unsaved = Boolean(isVideo && jobId && (finished || before?.file) && !(err instanceof MediaJobError && !err.jobId))
    // No answer to the request, or a job of its id for another text (an edited message): there may be one already.
    const unconfirmed = isVideo && !jobId && !(err instanceof MediaJobError) && (status === 409 || !(status >= 400 && status < 500))
    const resumable = unsaved ? jobId : err instanceof MediaJobError && !_gone(err, startedAt) ? err.jobId : undefined
    if (isVideo && !resumable && !unconfirmed) forgetVideoJob(userId, requestId)
    console.error(isVideo ? 'Video generation failed:' : 'Image generation failed:', err)
    if (_refusedBilling(err)) d.onBillingError?.('chutes_billing_required')
    if (useMessageGraphStore.getState().chatId === chatId) {
      useImageGenerationStore.getState().setFailure({
        chatId,
        parentId: run.parentId,
        model: run.model,
        prompt: run.prompt,
        inputs: run.inputs,
        message: unsaved ? _unsavedMessage(err, finished?.expiresAt ?? before?.expiresAt ?? null) : unconfirmed && !status ? 'The answer to this request was lost. Try again: if the video was started, that one is picked up.' : _describeImageError(err),
        ...(run.video ? { video: run.video } : {}),
        ...(resumable ? { jobId: resumable } : {}),
        ...(unsaved ? { download: { url: api.mediaArtifactUrl(jobId!, finished?.index ?? 0), name: 'video.mp4' }, action: err instanceof api.ArtifactTooLargeError ? 'Save here' : 'Try again' } : {}),
        ...(resumable || unconfirmed ? { requestId } : {}),
      })
    }
    return false
  } finally {
    if (isVideo) useMediaJobStore.getState().finish(runId)
    release?.()
  }
}

/**
 * Image mode: store the user message (the prompt, plus any images to edit),
 * then generate with `model` and store the image as the reply.
 */
export async function generateImageMessage(params: {
  prompt: string
  model: string
  attachments?: MessageAttachment[]
  size?: string
  /** Video mode: make a video with these choices (an attached picture is its first frame). */
  video?: VideoChoice
  onUserMessageCreated?: () => void
}): Promise<{ sent: boolean }> {
  const d = deps()
  const creds = d.getCredentials()
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  if (!chatId || !creds || !params.prompt.trim() || !params.model) return { sent: false }
  if (store.streaming.active || store.multiModel.active) return { sent: false }
  if (_blockedByPendingDelete(chatId)) return { sent: false }
  if (store.multiModel.showResults) dismissMultiModelResults()

  const controller = new AbortController()
  store.setStreaming({ active: true, nodeIds: new Set(), abortController: controller })
  try {
    const parentId = _resolveParentFromActivePath(store)
    const attachments = params.attachments?.length ? params.attachments : undefined
    const userResult = await _createAndStoreUserMessage({
      chatId, content: params.prompt, extras: attachments ? { attachments } : {}, creds, parentId,
    })
    if (!userResult) return { sent: false }
    params.onUserMessageCreated?.()
    await _runImageGeneration({
      chatId,
      parentId: userResult.storedId,
      prompt: params.prompt,
      model: params.model,
      inputs: (attachments ?? []).filter((a) => a.kind === 'image'),
      isReroll: false,
      controller,
      creds,
      size: params.size,
      ...(params.video ? { video: params.video } : {}),
    })
    return { sent: true }
  } finally {
    const gs = useMessageGraphStore.getState()
    if (gs.chatId === chatId && gs.streaming.active) {
      gs.setStreaming({ active: false, nodeIds: new Set(), abortController: null, expectedAbortController: controller })
    }
  }
}

/** Retry the last failed image generation in the open chat (same prompt, same model). */
export async function retryImageGeneration(): Promise<boolean> {
  const d = deps()
  const creds = d.getCredentials()
  const failure = useImageGenerationStore.getState().failure
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  if (!failure || !creds || chatId !== failure.chatId) return false
  if (store.streaming.active || store.multiModel.active) return false
  const parent = store.nodes.get(failure.parentId)
  const hasReply = Boolean(parent?.childIds.some((id) => store.nodes.has(id)) || parent?.message.has_children)
  const controller = new AbortController()
  store.setStreaming({ active: true, nodeIds: new Set(), abortController: controller })
  try {
    return await _runImageGeneration({
      chatId,
      parentId: failure.parentId,
      prompt: failure.prompt,
      model: failure.model,
      inputs: failure.inputs,
      isReroll: hasReply,
      controller,
      creds,
      ...(failure.video ? { video: failure.video } : {}),
      ...(failure.jobId ? { resumeJobId: failure.jobId } : {}),
      ...(failure.requestId ? { requestId: failure.requestId } : {}),
      // Its download was offered: this click is about saving it here.
      ...(failure.download ? { saveLarge: true } : {}),
    })
  } finally {
    const gs = useMessageGraphStore.getState()
    if (gs.chatId === chatId && gs.streaming.active) {
      gs.setStreaming({ active: false, nodeIds: new Set(), abortController: null, expectedAbortController: controller })
    }
  }
}

// ---------------------------------------------------------------------------
// Video jobs that outlive their run
// ---------------------------------------------------------------------------

const VIDEO_READY = 'The video you asked for here is ready.'

/** Whether a job is given up: the API doesn't know it any more, once its file would have expired. */
function _gone(err: MediaJobError, startedAt: number): boolean {
  return err.status === 404 && Date.now() - startedAt > (RESULT_HOURS + 1) * 60 * 60_000
}

/** The banner's only offer: the file itself, straight from the job. */
const _asDownload = (jobId: string, index = 0) => ({ info: true, download: { url: api.mediaArtifactUrl(jobId, index), name: 'video.mp4' } })

/** What a kept job's entry says in the banner, with a button that gets its video. */
function _offerVideo(entry: PendingVideoJob, message: string, extra: { action?: string; download?: { url: string; name: string }; info?: boolean }): void {
  const parent = useMessageGraphStore.getState().nodes.get(entry.parentId)?.message
  if (!parent || useMessageGraphStore.getState().chatId !== entry.chatId) return
  useImageGenerationStore.getState().setFailure({
    chatId: entry.chatId,
    parentId: entry.parentId,
    model: entry.model,
    prompt: parent.content,
    inputs: (parent.attachments ?? []).filter((a) => a.kind === 'image'),
    message,
    video: entry.video,
    requestId: entry.requestId,
    ...(entry.jobId ? { jobId: entry.jobId } : {}),
    ...extra,
  })
}

/** Get a kept job's video into its chat, as the reply to its message. */
async function _resumeVideo(entry: PendingVideoJob, finishedAnyway: boolean): Promise<void> {
  const creds = deps().getCredentials()
  const store = useMessageGraphStore.getState()
  const parent = store.nodes.get(entry.parentId)?.message
  if (!creds || !parent || !entry.jobId || store.chatId !== entry.chatId || store.streaming.active || store.multiModel.active) return
  const controller = new AbortController()
  store.setStreaming({ active: true, nodeIds: new Set(), abortController: controller })
  try {
    await _runImageGeneration({
      chatId: entry.chatId,
      parentId: entry.parentId,
      prompt: parent.content,
      model: entry.model,
      inputs: (parent.attachments ?? []).filter((a) => a.kind === 'image'),
      isReroll: Boolean(entry.isReroll),
      controller,
      creds,
      video: entry.video,
      requestId: entry.requestId,
      resumeJobId: entry.jobId,
      finishedAnyway,
    })
  } finally {
    const gs = useMessageGraphStore.getState()
    if (gs.chatId === entry.chatId && gs.streaming.active) {
      gs.setStreaming({ active: false, nodeIds: new Set(), abortController: null, expectedAbortController: controller })
    }
  }
}

/** Whether the conversation went on after the job's message: its video then waits for a click instead of moving the chat. */
function _wentOn(entry: PendingVideoJob): boolean {
  const { nodes, streaming, activeLeafId } = useMessageGraphStore.getState()
  if (streaming.active) return true
  const node = nodes.get(entry.parentId)
  const replies = node?.childIds.filter((id) => nodes.has(id)) ?? []
  // Another version of a reply: the conversation went on when it goes further than the replies there are.
  if (entry.isReroll) return Boolean(activeLeafId) && activeLeafId !== entry.parentId && !replies.includes(activeLeafId!)
  return replies.length > 0 || Boolean(node?.message.has_children)
}

/** Follow a job the user stopped waiting for, or that has ended without a video, without holding the composer, until it says how it ended. */
async function _followStopped(entry: PendingVideoJob, userId: string): Promise<void> {
  if (!entry.jobId) return
  const release = await holdVideoJob(entry.requestId)
  if (!release) return
  const runId = crypto.randomUUID()
  const controller = new AbortController()
  useMediaJobStore.getState().start({
    runId, requestId: entry.requestId, chatId: entry.chatId, model: entry.model, jobId: entry.jobId, phase: 'queued', startedAt: entry.startedAt, controller, stopping: true,
    ...(entry.ended ? { ended: true } : {}),
  })
  const open = () => useMessageGraphStore.getState().chatId === entry.chatId
  let ready = false
  try {
    const file = videoArtifact(await followVideoJob(entry.jobId, {
      signal: controller.signal,
      ...(entry.ended ? { firstPollMs: 0 } : {}),
      onUpdate: ({ phase }) => useMediaJobStore.getState().update(runId, { phase }),
    }))
    if (file.expires_at) updateVideoJob(userId, entry.requestId, { expiresAt: file.expires_at })
    ready = true
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') return
    const over = err instanceof MediaJobError && (!err.jobId || _gone(err, entry.startedAt))
    if (over) forgetVideoJob(userId, entry.requestId)
    _offerVideo(entry, _describeImageError(err), over ? { info: true } : { action: 'Try again' })
  } finally {
    useMediaJobStore.getState().finish(runId)
    release()
  }
  if (!ready || !open()) return
  if (_wentOn(entry)) _offerVideo(entry, FINISHED_ANYWAY, { action: 'Show video', info: true })
  else await _resumeVideo(entry, true)
}

/** "Yes, stop": ask for the job to be stopped, free the composer, and keep following the job to its end. */
export async function stopVideoJob(runId: string): Promise<void> {
  const userId = deps().getCredentials()?.userId
  const live = useMediaJobStore.getState().jobs[runId]
  if (!userId || !live?.jobId || live.stopping) return
  updateVideoJob(userId, live.requestId, { stopping: true })
  const entry = pendingVideoJobs(userId, live.chatId).find((kept) => kept.requestId === live.requestId)
  // A refused or lost request changes nothing: only the job's own status says how it ended.
  void api.cancelMediaJob(live.jobId).catch(() => {})
  live.controller.abort()
  // The run lets go of the job once it has cleaned up.
  await _until(() => !useMediaJobStore.getState().jobs[runId])
  if (entry) await _followStopped(entry, userId)
}

/** Resolves when `done` holds (looked at every few milliseconds, for a moment at most). */
async function _until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
}

/** A chat was opened: pick up its video jobs that have no video in it yet. */
export async function resumeVideoJobs(chatId: string): Promise<void> {
  const userId = deps().getCredentials()?.userId
  if (!userId) return
  for (const entry of pendingVideoJobs(userId, chatId)) {
    const store = useMessageGraphStore.getState()
    if (store.chatId !== chatId) return
    if (Object.values(useMediaJobStore.getState().jobs).some((live) => live.requestId === entry.requestId)) continue
    // Its message was deleted: there is no place for the video.
    if (!store.nodes.has(entry.parentId)) {
      forgetVideoJob(userId, entry.requestId)
      continue
    }
    if (!entry.jobId) {
      _offerVideo(entry, 'The page was closed before this video was confirmed. Try again: if it was started, that one is picked up.', { action: 'Try again' })
    } else if (entry.tooLarge) {
      if (entry.expiresAt && Date.parse(entry.expiresAt) < Date.now()) forgetVideoJob(userId, entry.requestId)
      else _offerVideo(entry, _tooLargeMessage(entry.tooLarge, entry.expiresAt), _asDownload(entry.jobId))
    } else if (entry.saving && !entry.file) {
      // Another tab may be saving it right now.
      const release = await holdVideoJob(entry.requestId)
      if (!release) continue
      release()
      // The last attempt to save it never finished (too little memory, say): don't repeat that by itself.
      _offerVideo(entry, `The video couldn’t be saved here. Download it ${downloadUntil(entry.expiresAt) || `within ${RESULT_HOURS} hours of its making`}, or try again.`, {
        action: 'Try again', download: { url: api.mediaArtifactUrl(entry.jobId, 0), name: 'video.mp4' },
      })
    } else if (entry.stopping || entry.ended) {
      void _followStopped(entry, userId)
    } else if (_wentOn(entry)) {
      _offerVideo(entry, entry.file ? VIDEO_READY : 'A video you asked for here may be ready.', { action: 'Show video', info: true })
    } else {
      await _resumeVideo(entry, false)
    }
  }
}

// ---------------------------------------------------------------------------
// Continue
// ---------------------------------------------------------------------------

/** Extend an assistant message in place (it must have no replies). */
export async function continueMessage(messageId: string, mode: ContinueMode = 'api'): Promise<void> {
  const d = deps()
  const creds = d.getCredentials()
  let store = useMessageGraphStore.getState()
  const chatId = store.chatId
  const refreshTaskId = store.loadTask.taskId
  if (!chatId || !creds) return
  const loadIdentity = _captureChatLoadIdentity(chatId)
  if (store.streaming.active || store.multiModel.active) return
  if (_blockedByPendingDelete(chatId)) return
  const summaryNotWiped = cachedSummaryWipeGuard(chatId)

  const initialNode = store.nodes.get(messageId)
  if (!initialNode) {
    d.showAlert('Message not found. It may have been deleted or is on a different branch.', { type: 'warning' })
    return
  }
  if (initialNode.message.sender !== 'assistant') return
  if (hasLoadedDescendant(store.nodes, messageId) || initialNode.message.has_children) {
    d.showAlert('Cannot continue a message that has replies. Go to the latest message first.', { type: 'warning' })
    return
  }

  // Take the lock before the first await (an off-branch activation awaits).
  let lockController = new AbortController()
  store.setStreaming({ active: true, nodeIds: new Set(), abortController: lockController })

  let result: Awaited<ReturnType<typeof executeContinueStream>> | undefined
  try {
    const targetNode = store.nodes.get(messageId)!
    let effectivePath = getActivePath(store.nodes, store.activeLeafId)
    let targetIdx = effectivePath.indexOf(messageId)
    if (targetIdx === -1) {
      // An incognito chat's message to continue has no replies, so it is its branch's leaf.
      const activatedLeafId = isIncognitoChatId(chatId) ? messageId : (await api.activateReroll(messageId)).active_message_id
      const afterActivation = useMessageGraphStore.getState()
      if (
        !_isChatLoadIdentityCurrent(loadIdentity)
        || lockController.signal.aborted
        || afterActivation.streaming.abortController !== lockController
      ) return
      if (afterActivation.nodes.has(activatedLeafId)) {
        afterActivation.setActiveLeaf(activatedLeafId)
      } else if (afterActivation.chatId === chatId) {
        await refreshMessages(chatId, refreshTaskId)
        const postRefresh = useMessageGraphStore.getState()
        if (postRefresh.chatId === chatId) {
          if (postRefresh.streaming.active) {
            if (postRefresh.streaming.abortController !== lockController) return
          } else {
            lockController = new AbortController()
            postRefresh.setStreaming({ active: true, nodeIds: new Set(), abortController: lockController })
          }
        }
      }
      store = useMessageGraphStore.getState()
      effectivePath = getActivePath(store.nodes, activatedLeafId)
      targetIdx = effectivePath.indexOf(messageId)
      if (targetIdx === -1 && store.nodes.has(messageId)) {
        effectivePath = getActivePath(store.nodes, messageId)
        targetIdx = effectivePath.indexOf(messageId)
      }
      if (targetIdx === -1) {
        d.showAlert('Could not load the selected branch to continue. Please refresh and try again.', { type: 'error' })
        return
      }
      clearCachedSummaryIfAffected(chatId, [messageId])
    }

    const continueModel = targetNode.message.model || d.getModel()
    const messageHistory = await _buildHistory(_buildPathMessages(store, effectivePath.slice(0, targetIdx + 1)), continueModel, creds)
    const samplingParams = _buildSamplingParams(d)
    const systemPrompt = await _systemPrompt()

    result = await executeContinueStream({
      chatId,
      existingMessageId: messageId,
      messageHistory,
      model: continueModel,
      mode,
      temperature: samplingParams.temperature,
      maxTokens: samplingParams.max_tokens ?? DEFAULT_MAX_TOKENS,
      samplingParams: _streamSampling(samplingParams),
      enableThinking: d.getReasoningEnabled(),
      cachedSummary: store.context.cachedSummary,
      systemPrompt,
      creds,
      onContextStats: (stats) => _handleContextStats(chatId, stats, summaryNotWiped),
    })

    if (result?.streamError) _reportStreamError(result.streamError, result.streamErrorKind)
    if (result?.finishReason === 'length' && useMessageGraphStore.getState().chatId === chatId) {
      d.showAlert(LENGTH_WARNING, { type: 'warning' })
    }
    if (result && !result.error && !result.aborted) d.onReplyStored?.(chatId)
  } finally {
    const gs = useMessageGraphStore.getState()
    if (gs.chatId === chatId && gs.streaming.active) {
      gs.setStreaming({
        active: false, nodeIds: new Set(), preExistingNodeIds: new Set(), continueKeepPartial: undefined,
        abortController: null, expectedAbortController: result?.abortController ?? lockController,
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Edit
// ---------------------------------------------------------------------------

/**
 * Edit a message in place (`PUT /messages/{id}`; the server refuses with
 * 409 when the message has replies) or as a new branch (a stored sibling,
 * activated). Resolves the edited/forked id, or null.
 */
export async function editMessage(
  messageId: string,
  newContent: string,
  createNewBranch: boolean = false,
): Promise<string | null> {
  const d = deps()
  const creds = d.getCredentials()
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  if (!chatId || !creds) return null
  if (store.streaming.active || store.multiModel.active) {
    d.showAlert('Cannot edit messages while a response is generating.', { type: 'warning' })
    return null
  }
  if (_blockedByPendingDelete(chatId)) return null

  const targetNode = store.nodes.get(messageId)
  if (!targetNode) return null
  const isCurrent = () => useMessageGraphStore.getState().chatId === chatId

  try {
    // The edit replaces the text; attachments, images, citations and tool
    // status stay with the message (in place and on the new branch).
    const extras = extrasOf(targetNode.message)
    if (createNewBranch && isIncognitoChatId(chatId)) {
      const parentId = targetNode.parentId ?? null
      const clientId = crypto.randomUUID()
      _addLocalMessage({
        id: clientId,
        chatId,
        content: newContent,
        ...extras,
        sender: targetNode.message.sender,
        timestamp: new Date().toISOString(),
        parent_message_id: parentId ?? undefined,
        model: targetNode.message.model,
      }, parentId)
      useMessageGraphStore.getState().setActiveLeaf(clientId)
      clearCachedSummaryIfAffected(chatId, [messageId])
      return clientId
    }
    if (createNewBranch) {
      const parentId = targetNode.parentId ?? targetNode.message.parent_message_id ?? null
      const clientId = crypto.randomUUID()
      const encrypted = await encryptMessageContent(newContent, extras, creds, { chatId, messageId: clientId })
      if (!isCurrent()) return null
      // The new branch links the same files, so deleting either version
      // keeps them for the other (a file may be linked by several messages).
      const fileIds = referencedFileIds(extras)
      const result = await api.storeMessage({
        chatId,
        sender: targetNode.message.sender,
        model: targetNode.message.model,
        parent_message_id: parentId ?? undefined,
        client_id: clientId,
        ...(fileIds.length > 0 ? { file_ids: fileIds } : {}),
        ...encrypted,
      })
      if (!isCurrent()) return null

      const s = useMessageGraphStore.getState()
      s.addNode({
        id: result.id,
        chatId,
        content: newContent,
        ...extras,
        sender: targetNode.message.sender,
        timestamp: new Date().toISOString(),
        parent_message_id: parentId ?? undefined,
        has_siblings: true,
        is_fork: result.is_fork ?? true,
        model: targetNode.message.model,
      }, parentId && s.nodes.has(parentId) ? parentId : null, 'stored')
      s.setActiveLeaf(result.id)
      clearCachedSummaryIfAffected(chatId, [messageId])

      const post = useMessageGraphStore.getState()
      const siblingIds = getSiblingIds(post.nodes, result.id)
      for (const sid of siblingIds) post.updateNodeMessage(sid, { has_siblings: siblingIds.length > 1 })

      try {
        await api.activateReroll(result.id)
      } catch (err) {
        console.error('Failed to activate the edited branch:', err)
      }
      return isCurrent() ? result.id : null
    }

    if (newContent === targetNode.message.content) return messageId

    if (isIncognitoChatId(chatId)) {
      // As the server refuses an in-place edit of a message with replies.
      if (targetNode.childIds.some((id) => store.nodes.has(id))) {
        d.showAlert('This message has replies. Use "Save as new branch" to edit it without changing them.', { type: 'warning' })
        return null
      }
    } else {
      const encrypted = await encryptMessageContent(newContent, extras, creds, { chatId, messageId })
      if (!isCurrent()) return null
      await api.updateMessage(messageId, {
        encrypted_content: encrypted.encryptedContent,
        iv: encrypted.iv,
        salt: encrypted.salt,
        enc_version: encrypted.enc_version,
      })
    }
    if (!isCurrent()) return null
    // bumpStructural so snapshot views (tree) rebuild with the edited text.
    useMessageGraphStore.getState().updateNodeMessage(messageId, { content: newContent, isEdited: true }, { bumpStructural: true })
    clearCachedSummaryIfAffected(chatId, [messageId])
    return messageId
  } catch (err) {
    if ((err as { status?: number })?.status === 409) {
      d.showAlert('This message has replies. Use "Save as new branch" to edit it without changing them.', { type: 'warning' })
      return null
    }
    console.error('Failed to edit message:', err)
    d.showAlert('Failed to save the edit. Please try again.', { type: 'error' })
    return null
  }
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

export interface DeleteMessageOptions {
  /** The caller already confirmed. */
  skipConfirm?: boolean
}

/** A delete may still go ahead after its awaits (dialogs): no generation started meanwhile. */
function deleteStillAllowed(chatId: string): boolean {
  const live = useMessageGraphStore.getState()
  if (live.chatId !== chatId) return false
  if (live.streaming.active || live.multiModel.active) {
    deps().showAlert('Cannot delete messages while a response is generating.', { type: 'warning' })
    return false
  }
  return true
}

// Per chat, deletes whose request or local reconciliation is still running.
// Their messages stay on screen until the server answers, so generation is
// held out meanwhile (a reply's parent could be the message being deleted).
const _deletesInFlight = new Map<string, number>()

/** Whether a message delete is still reshaping this chat's tree. */
export function isDeleteInFlight(chatId: string | null | undefined): boolean {
  return !!chatId && (_deletesInFlight.get(chatId) ?? 0) > 0
}

function _holdDeleteLock(chatId: string): () => void {
  _deletesInFlight.set(chatId, (_deletesInFlight.get(chatId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const remaining = (_deletesInFlight.get(chatId) ?? 1) - 1
    if (remaining > 0) _deletesInFlight.set(chatId, remaining)
    else _deletesInFlight.delete(chatId)
  }
}

function _blockedByPendingDelete(chatId: string | null | undefined): boolean {
  if (!isDeleteInFlight(chatId)) return false
  deps().showAlert('A delete is still in progress. Try again in a moment.', { type: 'warning' })
  return true
}

/** Delete one message (its replies move up), or a whole branch with `cascade`. */
export async function deleteMessage(messageId: string, cascade: boolean = false, options?: DeleteMessageOptions): Promise<void> {
  const d = deps()
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  const refreshTaskId = store.loadTask.taskId
  if (!chatId || !d.getCredentials()) return
  if (store.streaming.active || store.multiModel.active) {
    d.showAlert('Cannot delete messages while a response is generating.', { type: 'warning' })
    return
  }
  const targetNode = store.nodes.get(messageId)
  if (!targetNode) return

  if (!options?.skipConfirm) {
    const activePath = getActivePath(store.nodes, store.activeLeafId)
    if (activePath.includes(messageId)) {
      const hasFollowing = activePath.indexOf(messageId) < activePath.length - 1
      if (!await d.showConfirm('Delete this message?', { title: 'Delete message', confirmText: 'Delete', type: 'warning' })) return
      if (hasFollowing && !cascade) {
        const scope = await d.showChoice('What would you like to delete?', [
          { value: 'single', label: 'Only this message' },
          { value: 'cascade', label: 'This message and everything after it' },
        ], { title: 'Delete options', type: 'warning' })
        if (scope === null) return
        cascade = scope === 'cascade'
      }
    } else if (!await d.showConfirm('Delete this branch?', { title: 'Delete branch', confirmText: 'Delete', type: 'warning' })) {
      return
    }
  }
  if (!deleteStillAllowed(chatId)) return

  // Held from here (no await since the check) until the tree is reconciled.
  const release = _holdDeleteLock(chatId)
  try {
    const affected = cascade ? collectDescendantMessageIds(useMessageGraphStore.getState().nodes, messageId) : [messageId]
    // An incognito chat's graph picks its own next active message (removeNode).
    const result = isIncognitoChatId(chatId)
      ? { new_active_message_id: null }
      : await api.deleteMessage(messageId, { cascade })
    emitMessagesDeleted(chatId, affected)
    if (useMessageGraphStore.getState().chatId !== chatId) return
    clearCachedSummaryIfAffected(chatId, affected)
    useMessageGraphStore.getState().removeNode(messageId, cascade)
    recountBranchFlagsUnder(targetNode.parentId)

    const s = useMessageGraphStore.getState()
    if (result.new_active_message_id) {
      if (s.nodes.has(result.new_active_message_id)) s.setActiveLeaf(findLeaf(s.nodes, result.new_active_message_id))
      else await refreshMessages(chatId, refreshTaskId)
    }
  } catch (err) {
    console.error('Failed to delete message:', err)
    d.showAlert('Failed to delete the message. Please try again.', { type: 'error' })
  } finally {
    release()
  }
}

/** Delete the older/newer/all other branches beside a message. */
export async function deleteSiblings(messageId: string, direction: 'left' | 'right' | 'all', options?: DeleteMessageOptions): Promise<void> {
  const d = deps()
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  const refreshTaskId = store.loadTask.taskId
  if (!chatId || !d.getCredentials()) return
  if (!deleteStillAllowed(chatId)) return

  const siblingsToDelete = (): string[] | null => {
    const siblingIds = getSiblingIds(useMessageGraphStore.getState().nodes, messageId)
    const idx = siblingIds.indexOf(messageId)
    if (idx === -1) return null
    return direction === 'left' ? siblingIds.slice(0, idx)
      : direction === 'right' ? siblingIds.slice(idx + 1)
        : siblingIds.filter((id) => id !== messageId)
  }
  const shown = siblingsToDelete()
  if (!shown || shown.length === 0) return
  const label = direction === 'left' ? 'older' : direction === 'right' ? 'newer' : 'other'

  if (!options?.skipConfirm) {
    if (!await d.showConfirm(
      `Delete ${shown.length} ${label} branch${shown.length !== 1 ? 'es' : ''}? This cannot be undone.`,
      { title: 'Delete branches', confirmText: 'Delete', type: 'warning' },
    )) return
  }
  if (!deleteStillAllowed(chatId)) return

  const release = _holdDeleteLock(chatId)
  try {
    // Read again: a reroll that finished while the dialog was open added one,
    // and the server deletes it too.
    const idsToRemove = siblingsToDelete()
    if (!idsToRemove) return
    const removedIds = idsToRemove.flatMap((id) => collectDescendantMessageIds(useMessageGraphStore.getState().nodes, id))
    const result = isIncognitoChatId(chatId)
      ? { new_active_message_id: null }
      : await api.deleteSiblings(messageId, direction)
    emitMessagesDeleted(chatId, removedIds)
    if (useMessageGraphStore.getState().chatId !== chatId) return
    clearCachedSummaryIfAffected(chatId, removedIds)
    for (const id of idsToRemove) useMessageGraphStore.getState().removeNode(id, true)

    const s = useMessageGraphStore.getState()
    const remaining = getSiblingIds(s.nodes, messageId)
    for (const id of remaining) {
      s.updateNodeMessage(id, { has_siblings: remaining.length > 1, is_fork: remaining.length > 1 && id !== remaining[0] })
    }
    if (result.new_active_message_id) {
      if (s.nodes.has(result.new_active_message_id)) s.setActiveLeaf(findLeaf(s.nodes, result.new_active_message_id))
      else await refreshMessages(chatId, refreshTaskId)
    }
  } catch (err) {
    console.error('Failed to delete siblings:', err)
    d.showAlert('Failed to delete branches. Please try again.', { type: 'error' })
  } finally {
    release()
  }
}

export interface DeleteMessagesOptions {
  skipConfirm?: boolean
}

/**
 * The batch delete's answer for an incognito chat, worked out on the graph: each message goes as "delete only this
 * message" takes it, deepest first (as the server orders them), and the graph's removal picks the next active one.
 */
function _deleteLocalMessages(ids: string[]): api.DeleteMessagesBatchResult {
  const nodes = useMessageGraphStore.getState().nodes
  const depth = (id: string) => {
    let d = 0
    for (let cursor = nodes.get(id)?.parentId ?? null; cursor && nodes.has(cursor) && d <= nodes.size; cursor = nodes.get(cursor)?.parentId ?? null) d += 1
    return d
  }
  const present = ids.filter((id) => nodes.has(id))
  const ordered = present.map((id) => ({ id, d: depth(id) })).sort((a, b) => b.d - a.d).map((entry) => entry.id)
  return { message: '', deleted_message_ids: ordered, missing_message_ids: [], new_active_message_id: null }
}

/**
 * Multi-select delete in one server transaction. Each message goes as
 * "delete only this message" would take it (what follows moves up), deepest
 * first; the local graph replays the server's order, then takes its active
 * message. Resolves true once the server deleted something.
 */
export async function deleteMessages(messageIds: readonly string[], options?: DeleteMessagesOptions): Promise<boolean> {
  const d = deps()
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  const refreshTaskId = store.loadTask.taskId
  if (!chatId || !d.getCredentials()) return false
  if (!deleteStillAllowed(chatId)) return false

  // Only rows the server has: a message still being stored has nothing to delete.
  const storedIds = (ids: readonly string[]): string[] => {
    const nodes = useMessageGraphStore.getState().nodes
    return Array.from(new Set(ids)).filter((id) => nodes.get(id)?.status === 'stored')
  }
  const selected = storedIds(messageIds)
  if (selected.length === 0) return false

  if (!options?.skipConfirm) {
    const count = selected.length
    if (!await d.showConfirm(
      `Delete ${count} message${count !== 1 ? 's' : ''}? Messages you didn't select stay in the chat. This cannot be undone.`,
      { title: 'Delete messages', confirmText: 'Delete', type: 'warning' },
    )) return false
  }
  if (!deleteStillAllowed(chatId)) return false

  const release = _holdDeleteLock(chatId)
  try {
    const ids = storedIds(selected)
    if (ids.length === 0) return false
    const result = isIncognitoChatId(chatId) ? _deleteLocalMessages(ids) : await api.deleteMessagesBatch(chatId, ids)
    emitMessagesDeleted(chatId, result.deleted_message_ids)
    if (useMessageGraphStore.getState().chatId !== chatId) return true
    clearCachedSummaryIfAffected(chatId, result.deleted_message_ids)

    const before = useMessageGraphStore.getState().nodes
    const touchedParents = new Set<string | null>()
    for (const id of result.deleted_message_ids) {
      const node = before.get(id)
      if (node) touchedParents.add(node.parentId)
    }
    useMessageGraphStore.getState().removeNodes(result.deleted_message_ids)
    for (const parentId of touchedParents) recountBranchFlagsUnder(parentId)

    const s = useMessageGraphStore.getState()
    const outOfSync = result.missing_message_ids.length > 0
    const activeId = result.new_active_message_id
    if (!outOfSync && activeId && s.nodes.has(activeId)) {
      s.setActiveLeaf(findLeaf(s.nodes, activeId))
    } else if (outOfSync || activeId) {
      // Already gone server-side (another tab), or the new active message
      // isn't loaded: reload rather than guess.
      await refreshMessages(chatId, refreshTaskId)
    }
    return result.deleted_message_ids.length > 0
  } catch (err) {
    console.error('Failed to delete messages:', err)
    d.showAlert('Failed to delete messages. Please try again.', { type: 'error' })
    return false
  } finally {
    release()
  }
}

// ---------------------------------------------------------------------------
// Branch switching and lazy loading
// ---------------------------------------------------------------------------

/**
 * Show a message (search result, library link): switch to the branch that
 * contains it when it's off the active path, then ask the list view to
 * scroll to it. Resolves whether the message is now on the active path.
 */
export async function revealMessage(messageId: string): Promise<boolean> {
  const store = useMessageGraphStore.getState()
  if (!store.chatId) return false
  const onPath = () => {
    const s = useMessageGraphStore.getState()
    return getActivePath(s.nodes, s.activeLeafId).includes(messageId)
  }
  if (!onPath()) {
    if (store.streaming.active || store.multiModel.active) return false
    await switchBranch(messageId)
    if (!onPath()) return false
  }
  useMessageGraphStore.getState().requestScrollTo(messageId)
  return true
}

/** Activate a different sibling's branch. */
export async function switchBranch(messageId: string): Promise<void> {
  const d = deps()
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  const refreshTaskId = store.loadTask.taskId
  if (!chatId) return
  // Streaming state is global: switching mid-stream would orphan the reply.
  if (store.streaming.active || store.multiModel.active) return
  if (!d.getCredentials()) return

  try {
    // An incognito chat's branch is shown from the graph: its newest leaf, as the server picks it.
    const leafId = isIncognitoChatId(chatId)
      ? findLeaf(store.nodes, messageId)
      : (await api.activateReroll(messageId)).active_message_id
    const current = useMessageGraphStore.getState()
    if (current.nodes.has(messageId) && current.nodes.has(leafId)) {
      current.setActiveLeaf(findLeaf(current.nodes, leafId))
    } else if (current.chatId === chatId) {
      await refreshMessages(chatId, refreshTaskId)
    }
    clearCachedSummaryIfAffected(chatId, [messageId])
    // The last send's stats describe the previous branch.
    const after = useMessageGraphStore.getState()
    after.setContext({ contextStats: undefined })
    if (after.currentChat?.id === chatId) after.updateCurrentChat({ last_context_stats: undefined })
  } catch (err) {
    console.error('Failed to switch branch:', err)
    d.showAlert('Failed to switch branch. Please try again.', { type: 'error' })
  }
}

type SiblingInsert = { message: Message; parentId: string | null; status: 'stored' }

function _siblingToMessage(sibling: api.SiblingRow, chatId: string, decoded: DecodedMessageContent, parentId: string | null, visibleCount: number): Message {
  return {
    id: sibling.id,
    chatId,
    ...decoded,
    sender: sibling.sender,
    timestamp: sibling.timestamp,
    parent_message_id: parentId ?? undefined,
    has_siblings: visibleCount > 1,
    has_children: sibling.has_children || false,
    is_fork: !sibling.is_original,
    model: sibling.model ?? undefined,
  }
}

const _siblingInflight = new Map<string, Promise<void>>()

/** Fetch a message's siblings (`/messages/{id}/rerolls`), decrypt, and merge. */
export async function loadSiblings(messageId: string): Promise<void> {
  const chatId = useMessageGraphStore.getState().chatId
  const key = `${chatId}:${messageId}`
  const existing = _siblingInflight.get(key)
  if (existing) return existing
  const promise = _loadSiblingsImpl(messageId)
  _siblingInflight.set(key, promise)
  void promise.finally(() => _siblingInflight.delete(key)).catch(() => {})
  return promise
}

async function _loadSiblingsImpl(messageId: string): Promise<void> {
  const d = deps()
  const creds = d.getCredentials()
  const chatId = useMessageGraphStore.getState().chatId
  if (!chatId || !creds || isIncognitoChatId(chatId)) return

  const response = await api.getMessageRerolls(messageId)
  if (useMessageGraphStore.getState().chatId !== chatId) return
  const rerolls = response.rerolls || []
  const visibleCount = rerolls.length

  const refreshes: NodeMessageUpdateEntry[] = []
  const toDecrypt: api.SiblingRow[] = []
  for (const sibling of rerolls) {
    if (useMessageGraphStore.getState().nodes.has(sibling.id)) {
      refreshes.push({ id: sibling.id, updates: { has_siblings: visibleCount > 1, is_fork: !sibling.is_original } })
    } else if (sibling.encrypted_content) {
      toDecrypt.push(sibling)
    }
  }
  if (refreshes.length > 0) useMessageGraphStore.getState().updateNodeMessages(refreshes)

  let failed = 0
  const inserts: SiblingInsert[] = []
  const settled = await Promise.all(toDecrypt.map(async (sibling) => {
    try {
      const content = await decryptMessageContent(sibling, chatId, creds)
      const node = useMessageGraphStore.getState().nodes.get(messageId)
      const parentId = node?.parentId ?? response.parent_message_id ?? null
      return { message: _siblingToMessage(sibling, chatId, content, parentId, visibleCount), parentId, status: 'stored' as const }
    } catch (err) {
      console.warn('Sibling decrypt failed:', err)
      return null
    }
  }))
  if (useMessageGraphStore.getState().chatId !== chatId) return
  for (const r of settled) {
    if (r) inserts.push(r)
    else failed++
  }
  if (inserts.length > 0) useMessageGraphStore.getState().addNodes(inserts)
  if (failed > 0) {
    d.showAlert(`${failed} branch${failed > 1 ? 'es' : ''} could not be decrypted.`, { type: 'warning' })
  }
}

/** Batch sibling fetch + decrypt + merge in one round trip. Rejects so callers can retry. */
export async function loadSiblingsBatch(messageIds: string[]): Promise<void> {
  if (messageIds.length === 0) return
  const d = deps()
  const creds = d.getCredentials()
  const chatId = useMessageGraphStore.getState().chatId
  if (!creds || !chatId || isIncognitoChatId(chatId)) return

  const candidates = messageIds.filter((id) => !_siblingInflight.has(`${chatId}:${id}`))
  if (candidates.length === 0) return

  const inflight = (async () => {
    const response = await api.getMessageSiblingsBatch(candidates)
    if (useMessageGraphStore.getState().chatId !== chatId) return

    const refreshes: NodeMessageUpdateEntry[] = []
    const seen = new Set<string>()
    const tasks: Promise<SiblingInsert | null>[] = []
    for (const queriedId of Object.keys(response.results)) {
      const group = response.results[queriedId]
      if (!group) continue
      const visibleCount = group.siblings.length
      for (const sibling of group.siblings) {
        if (useMessageGraphStore.getState().nodes.has(sibling.id)) {
          refreshes.push({ id: sibling.id, updates: { has_siblings: visibleCount > 1, is_fork: !sibling.is_original } })
          continue
        }
        if (seen.has(sibling.id) || !sibling.encrypted_content) continue
        seen.add(sibling.id)
        tasks.push((async () => {
          try {
            const content = await decryptMessageContent(sibling, chatId, creds)
            const parentId = group.parent_id ?? null
            return { message: _siblingToMessage(sibling, chatId, content, parentId, visibleCount), parentId, status: 'stored' as const }
          } catch (err) {
            console.warn('Sibling batch decrypt failed:', err)
            return null
          }
        })())
      }
    }
    if (refreshes.length > 0) useMessageGraphStore.getState().updateNodeMessages(refreshes)
    const settled = await Promise.all(tasks)
    if (useMessageGraphStore.getState().chatId !== chatId) return
    const inserts = settled.filter((r): r is SiblingInsert => !!r)
    if (inserts.length > 0) useMessageGraphStore.getState().addNodes(inserts)
  })()

  for (const id of candidates) _siblingInflight.set(`${chatId}:${id}`, inflight)
  void inflight.finally(() => {
    for (const id of candidates) {
      const key = `${chatId}:${id}`
      if (_siblingInflight.get(key) === inflight) _siblingInflight.delete(key)
    }
  }).catch(() => {})
  await inflight
}

const _fullTreeInflight = new Map<string, Promise<boolean>>()

/**
 * Metadata-first full tree load: skeleton nodes (`contentLoaded: false`)
 * for every message not in the graph, plus structural refreshes for the
 * ones that are. Content loads lazily (`loadVisibleNodeContent`). Resolves
 * true once the whole tree is in the graph, false when the server capped it
 * or the chat changed.
 */
export async function loadFullTree(loadIdentity?: ChatLoadIdentity): Promise<boolean> {
  const chatId = loadIdentity?.chatId ?? useMessageGraphStore.getState().chatId
  if (!chatId || !_isChatLoadIdentityCurrent(loadIdentity)) return false
  // An incognito chat's tree is always whole in the graph.
  if (isIncognitoChatId(chatId)) return true
  const key = loadIdentity ? `${chatId}:task:${loadIdentity.taskId}` : `${chatId}:standalone`
  const existing = _fullTreeInflight.get(key)
  if (existing) return existing
  const promise = _loadFullTreeImpl(chatId, loadIdentity)
  _fullTreeInflight.set(key, promise)
  void promise.finally(() => {
    if (_fullTreeInflight.get(key) === promise) _fullTreeInflight.delete(key)
  }).catch(() => {})
  return promise
}

async function _loadFullTreeImpl(chatId: string, loadIdentity?: ChatLoadIdentity): Promise<boolean> {
  if (!_isChatLoadIdentityCurrent(loadIdentity) || useMessageGraphStore.getState().chatId !== chatId) return false
  const response = await api.getMessageTreeMetadata(chatId)
  if (!_isChatLoadIdentityCurrent(loadIdentity) || useMessageGraphStore.getState().chatId !== chatId) return false

  const staged: Array<SiblingInsert & { contentLoaded: false }> = []
  const patches: Array<{ id: string; message: Partial<Message>; newParentId: string | null }> = []
  const live = useMessageGraphStore.getState().nodes
  for (const m of response.messages) {
    const existing = live.get(m.id)
    if (existing) {
      const cur = existing.message
      const patch: Partial<Message> = {}
      if (cur.has_siblings !== m.has_siblings) patch.has_siblings = m.has_siblings
      if (cur.is_fork !== m.is_fork) patch.is_fork = m.is_fork
      const parentChanged = (existing.parentId ?? null) !== (m.parent_id ?? null)
      if (parentChanged) patch.parent_message_id = m.parent_id ?? undefined
      if (Object.keys(patch).length > 0 || parentChanged) patches.push({ id: m.id, message: patch, newParentId: m.parent_id ?? null })
      continue
    }
    staged.push({
      message: {
        id: m.id,
        chatId,
        content: '',
        sender: m.sender,
        timestamp: m.timestamp,
        parent_message_id: m.parent_id ?? undefined,
        has_siblings: m.has_siblings,
        is_fork: m.is_fork,
        model: m.model ?? undefined,
        content_length: typeof m.content_length === 'number' ? m.content_length : undefined,
      },
      parentId: m.parent_id,
      status: 'stored',
      contentLoaded: false,
    })
  }

  if (staged.length > 0) useMessageGraphStore.getState().addNodes(staged)
  if (patches.length > 0) {
    const s = useMessageGraphStore.getState()
    for (const patch of patches) {
      const node = useMessageGraphStore.getState().nodes.get(patch.id)
      if (node && (node.parentId ?? null) !== (patch.newParentId ?? null) && patch.newParentId) {
        s.reparentNode(patch.id, patch.newParentId)
      }
    }
    const fieldRefreshes = patches
      .filter((p) => Object.keys(p.message).length > 0)
      .map((p) => ({ id: p.id, updates: p.message, options: { bumpStructural: true } }))
    if (fieldRefreshes.length > 0) useMessageGraphStore.getState().updateNodeMessages(fieldRefreshes)
  }
  return !response.truncated
}

const _pendingContentInflight = new Map<string, Promise<void>>()

/**
 * Lazy content fetch for skeleton nodes that became visible. Deduplicates
 * concurrent calls; failures are marked so the UI can offer a retry.
 */
export async function loadVisibleNodeContent(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const creds = deps().getCredentials()
  const chatId = useMessageGraphStore.getState().chatId
  if (!creds || !chatId || isIncognitoChatId(chatId)) return

  const alreadyInflight = new Set<Promise<void>>()
  const toFetch = ids.filter((id) => {
    const inflight = _pendingContentInflight.get(id)
    if (inflight) {
      alreadyInflight.add(inflight)
      return false
    }
    const node = useMessageGraphStore.getState().nodes.get(id)
    return !!node && node.contentLoaded === false
  })
  if (toFetch.length === 0) {
    await Promise.all(alreadyInflight)
    return
  }

  let settle!: () => void
  const inflight = new Promise<void>((resolve) => { settle = resolve })
  for (const id of toFetch) _pendingContentInflight.set(id, inflight)
  useMessageGraphStore.getState().clearContentFailed(toFetch)
  const loaded = new Set<string>()
  try {
    const BATCH = 100
    for (let i = 0; i < toFetch.length; i += BATCH) {
      const slice = toFetch.slice(i, i + BATCH)
      if (useMessageGraphStore.getState().chatId !== chatId) return
      let batch: { messages: api.MessageContentPayload[] }
      try {
        batch = await api.getMessageContentBatch(slice)
      } catch (err) {
        console.warn('Lazy content fetch failed:', err)
        useMessageGraphStore.getState().markContentFailed(slice)
        continue
      }
      const decrypted = await Promise.all(batch.messages.map(async (m) => {
        try {
          return { id: m.id, decoded: await decryptMessageContent(m, chatId, creds), context_event: m.context_event ?? undefined }
        } catch (err) {
          console.warn('Lazy decrypt failed:', err)
          return { id: m.id, failed: true as const }
        }
      }))
      if (useMessageGraphStore.getState().chatId !== chatId) return

      const s = useMessageGraphStore.getState()
      const returned = new Set<string>()
      const hydrated: NodeMessageUpdateEntry[] = []
      const failed: string[] = []
      for (const entry of decrypted) {
        returned.add(entry.id)
        if ('failed' in entry) {
          failed.push(entry.id)
          continue
        }
        hydrated.push({ id: entry.id, updates: { ...entry.decoded, context_event: entry.context_event }, options: { contentLoaded: true } })
        loaded.add(entry.id)
      }
      if (hydrated.length > 0) s.updateNodeMessages(hydrated)
      const missing = slice.filter((id) => !returned.has(id))
      if (failed.length + missing.length > 0) s.markContentFailed([...failed, ...missing])
    }
  } catch (err) {
    console.error('Failed to lazy-load message content:', err)
    const unfinished = toFetch.filter((id) => !loaded.has(id))
    if (unfinished.length > 0) useMessageGraphStore.getState().markContentFailed(unfinished)
  } finally {
    for (const id of toFetch) _pendingContentInflight.delete(id)
    settle()
  }
  await Promise.all(alreadyInflight)
}

/** Retry hydration for nodes whose previous load failed. */
export async function retryFailedNodeContent(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  useMessageGraphStore.getState().clearContentFailed(ids)
  await loadVisibleNodeContent(ids)
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

/**
 * Encrypt a summary the server returned in plaintext and PATCH it to
 * `/chats/{id}/cached-summary`. `invalidateSnapshot` is true for Summarize
 * now (its summary was never in a send's stats snapshot).
 */
export async function saveCachedSummary(
  chatId: string,
  summary: api.GeneratedSummary,
  summaryNotWiped: () => boolean,
  options?: { invalidateSnapshot?: boolean },
): Promise<boolean> {
  const creds = deps().getCredentials()
  if (!creds) return false
  // An incognito chat's summary stays in the graph's context (the callers put it there).
  if (isIncognitoChatId(chatId)) return summaryNotWiped()
  try {
    const encrypted = await encryptText(summary.text, creds, Aad.summary(chatId))
    if (!summaryNotWiped()) return false
    await api.updateChatCachedSummary(chatId, {
      encrypted_content: encrypted.encryptedContent,
      iv: encrypted.iv,
      salt: encrypted.salt,
      message_ids: summary.message_ids,
      enc_version: encrypted.enc_version,
      invalidate_snapshot: options?.invalidateSnapshot ?? false,
    })
    if (!summaryNotWiped()) {
      // The wipe landed while the save was in flight; if the server applied
      // it first, this save just put the old summary back.
      await api.deleteChatCachedSummary(chatId).catch(() => {})
      return false
    }
    const fields = {
      cached_summary_encrypted: encrypted.encryptedContent,
      cached_summary_iv: encrypted.iv,
      cached_summary_salt: encrypted.salt,
      cached_summary_message_ids: summary.message_ids,
      cached_summary_enc_version: encrypted.enc_version,
    }
    useChatListStore.getState().updateChat(chatId, fields)
    if (useMessageGraphStore.getState().currentChat?.id === chatId) useMessageGraphStore.getState().updateCurrentChat(fields)
    return true
  } catch (err) {
    console.error('Failed to save cached summary:', err)
    return false
  }
}

export type SummarizeNowResult =
  | { ok: true; summarizedCount: number; unsummarizedCount: number }
  | { ok: false; error: string }

/**
 * Fold the active path, up to the latest user turn, into the chat summary
 * now ("Summarize now"). The latest exchange stays verbatim. Billed to the
 * user like any model call.
 */
export async function summarizeNow(): Promise<SummarizeNowResult> {
  const d = deps()
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  if (!chatId) return { ok: false, error: 'No chat is open.' }
  if (store.streaming.active || store.multiModel.active) return { ok: false, error: 'Wait for the reply to finish, then try again.' }
  if (!d.getCredentials()) return { ok: false, error: 'Unlock with your PIN first.' }

  const summaryNotWiped = cachedSummaryWipeGuard(chatId)
  const messageHistory = buildMessageHistory({
    messages: withAttachmentPlaceholders(_buildPathMessages(store)),
    stripReasoning: d.getStripReasoningFromHistory(),
  })

  let result: api.SummarizeChatNowResponse
  try {
    result = await api.summarizeChatNow({ chatId, messageHistory, cachedSummary: store.context.cachedSummary })
  } catch (err) {
    const status = (err as { status?: number })?.status
    if (status === 402) d.onBillingError?.('chutes_billing_required')
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to summarize the chat.' }
  }

  const summary = result.generated_summary
  const saved = summaryNotWiped() && await saveCachedSummary(chatId, summary, summaryNotWiped, { invalidateSnapshot: true })
  if (!saved) {
    return {
      ok: false,
      error: summaryNotWiped()
        ? 'Failed to save the summary.'
        : 'Your summary settings changed while summarizing. Please try again.',
    }
  }

  // The server dropped the last send's snapshot; mirror that locally.
  const s = useMessageGraphStore.getState()
  if (s.chatId === chatId) {
    s.setContext({
      cachedSummary: summary,
      contextStats: s.context.contextStats
        ? { ...s.context.contextStats, generated_summary: null, summary_model: null }
        : s.context.contextStats,
    })
  }
  d.onReplyStored?.(chatId)
  return { ok: true, summarizedCount: result.summarized_count, unsummarizedCount: result.unsummarized_count }
}

/** Decrypt the chat's cached summary into the store. */
export async function loadCachedSummary(
  chat: Pick<Chat, 'id' | 'cached_summary_encrypted' | 'cached_summary_iv' | 'cached_summary_salt' | 'cached_summary_message_ids' | 'cached_summary_enc_version'>,
  loadIdentity?: ChatLoadIdentity,
  notWiped = cachedSummaryWipeGuard(chat.id),
): Promise<void> {
  if (!_isChatLoadIdentityCurrent(loadIdentity)) return
  const creds = deps().getCredentials()
  if (!creds) return
  // DEK ciphertext has salt '': don't gate on the salt.
  if (!chat.cached_summary_encrypted || !chat.cached_summary_iv) return
  if (!chat.cached_summary_message_ids?.length) return
  try {
    const text = await decryptRow(
      { encrypted_content: chat.cached_summary_encrypted, iv: chat.cached_summary_iv, enc_version: chat.cached_summary_enc_version },
      creds,
      Aad.summary(chat.id),
    )
    if (!_isChatLoadIdentityCurrent(loadIdentity) || useMessageGraphStore.getState().chatId !== chat.id) return
    if (!notWiped()) return
    useMessageGraphStore.getState().setContext({ cachedSummary: { text, message_ids: chat.cached_summary_message_ids } })
  } catch (err) {
    console.error('Failed to decrypt cached summary:', err)
  }
}

// ---------------------------------------------------------------------------
// Fork and duplicate
// ---------------------------------------------------------------------------

/**
 * List a chat just copied (fork, duplicate). Its preview line is
 * `preview` when the caller knows it (the forked path's last message, the
 * duplicated chat's preview), else the copy's last message from the server,
 * so the new chat shows a preview without a list reload.
 */
async function _adoptNewChat(row: api.ChatDetail, preview?: string): Promise<Chat> {
  const creds = deps().getCredentials()
  const title = creds ? await decryptChatTitle(row, creds) : null
  const chat = mapChatResponse(row, title)
  const lastMessage = isMeaningfulChatPreview(preview)
    ? preview
    : (creds ? await loadChatPreview(row.id, creds) : undefined)
  useChatListStore.getState().addChat({ ...chat, lastMessage })
  return chat
}

/**
 * Fork the open chat at `messageId` (`POST /chats/{id}/fork`): a new chat
 * holding the path from the root to that message, with that copy active.
 * The browser then rebinds every copied ciphertext to the new chat
 * (lib/chat-copy.ts). Resolves the new chat (added to the chat list),
 * or null after reporting the error.
 */
export async function forkAtMessage(messageId: string): Promise<Chat | null> {
  const d = deps()
  const store = useMessageGraphStore.getState()
  const chatId = store.chatId
  if (!chatId) return null
  const node = store.nodes.get(messageId)
  if (!node || isIncognitoChatId(chatId)) return null
  if (node.status !== 'stored') {
    d.showAlert('Wait for this message to finish saving, then fork it.', { type: 'warning' })
    return null
  }
  const creds = d.getCredentials()
  if (!creds) return null
  // The fork holds exactly the path to this message: its preview is known.
  const preview = deriveFinalizedChatPreview(store.nodes, messageId)
  try {
    const { chat: row } = await copyChat({ sourceChatId: chatId, scope: { kind: 'fork', messageId }, creds })
    return await _adoptNewChat(row, preview)
  } catch (err) {
    console.error('Failed to fork chat:', err)
    d.showAlert(err instanceof Error ? err.message : 'Failed to fork the chat.', { type: 'error' })
    return null
  }
}

/** Duplicate a whole chat (every branch), rebound to the copy by the browser. Resolves the new chat, or null. */
export async function duplicateChat(chatId: string): Promise<Chat | null> {
  const d = deps()
  const creds = d.getCredentials()
  if (!creds || isIncognitoChatId(chatId)) return null
  const preview = useChatListStore.getState().findChat(chatId)?.lastMessage
  try {
    const { chat: row } = await copyChat({ sourceChatId: chatId, scope: { kind: 'duplicate' }, creds })
    return await _adoptNewChat(row, preview)
  } catch (err) {
    console.error('Failed to duplicate chat:', err)
    d.showAlert(err instanceof Error ? err.message : 'Failed to duplicate the chat.', { type: 'error' })
    return null
  }
}

// ---------------------------------------------------------------------------
// Stop
// ---------------------------------------------------------------------------

/** Stop the current generation (aborts the upstream request; keeps partial text by default). */
export { cancelStreaming as stopGeneration }

/** Reset the module-level in-flight caches (tests, sign-out). */
export function resetMessageOperationsState(): void {
  _deletesInFlight.clear()
  _siblingInflight.clear()
  _fullTreeInflight.clear()
  _pendingContentInflight.clear()
  _multiModelPending.clear()
  _multiModelRafScheduled = false
}

// Re-exported for views that need the leaf helper without importing graph utils.
export { findNewestLeaf }
