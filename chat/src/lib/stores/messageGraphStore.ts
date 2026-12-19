/**
 * Zustand message graph store: the single source of truth for message state
 * — the conversation graph (nodes, parent/child links, active branch),
 * streaming state (single and multi-model), context stats and the cached
 * summary, and flow-view branch focus.
 *
 * Chat loads carry a task identity (`loadTask`) so the latest load wins.
 *
 * ## Subscription contract
 *
 * Three version counters with deliberately different bump rules:
 *
 * - `structuralVersion` — graph SHAPE only (insert/remove/reparent,
 *   has_children flips, context_event changes, contentLoaded false→true,
 *   nodes leaving the streaming set, `bumpStructural` edits).
 * - `graphVersion`      — most message mutations EXCEPT content writes to
 *   actively-streaming nodes.
 * - `streamingTick`     — content writes to nodes in `streaming.nodeIds`.
 *
 * Version-keyed `getState()` snapshots are for SHAPE (id arrays, topology,
 * windowing). Anything a row DISPLAYS must come from a per-node
 * subscription (`useMessage(id)`, `useIsStreamingNode(id)`,
 * `useIsContentFailed(id)`): a snapshot keyed on structuralVersion never
 * sees graphVersion- or streamingTick-only writes.
 */

import { useMemo, useRef } from 'react'
import { create } from 'zustand'
import type { Chat, ContextEvent, Message } from '@/lib/types'
import type { CachedSummary, SendMessageContextStats } from '@/lib/api'
import {
  appendNodes,
  type MessageNode,
  type NodeInsertInput,
  type NodeStatus,
  buildGraphFromMessages,
  findNewestLeaf,
  getActivePath,
  getSiblingIds,
  getTimestampEpoch,
  removeNode as graphRemoveNode,
  removeNodesReparenting,
  pickNewLeafAfterDelete,
} from '@/lib/utils/messageGraph'

export type { MessageNode }

// ---------------------------------------------------------------------------
// Multi-model types
// ---------------------------------------------------------------------------

export interface MultiModelStream {
  content: string
  isStreaming: boolean
  modelId: string
  parentMessageId?: string | null
}

export interface MultiModelResult {
  content: string
  modelId: string
  messageId?: string
  parentMessageId?: string | null
}

// ---------------------------------------------------------------------------
// Streaming state
// ---------------------------------------------------------------------------

export interface StreamingState {
  active: boolean
  chatId: string | null
  nodeIds: Set<string>
  /** Node IDs that existed before the current streaming session (continue targets). */
  preExistingNodeIds: Set<string>
  abortController: AbortController | null
  /** When true, an abort keeps partial content instead of discarding it. */
  continueKeepPartial?: boolean
}

/**
 * Deactivation calls pass the abort controller they own as
 * `expectedAbortController`; the store only applies the deactivation when it
 * matches the live session's controller (closes the cross-chat race where a
 * late teardown from stream A clears stream B). `null` matches an idle
 * session; `undefined` means unconditional teardown.
 */
export type StreamingStateUpdate = Partial<StreamingState> & {
  expectedAbortController?: AbortController | null
}

/** One entry of a batched `updateNodeMessages` call. */
export interface NodeMessageUpdateEntry {
  id: string
  updates: Partial<Message>
  options?: { contentLoaded?: boolean; bumpStructural?: boolean }
  status?: NodeStatus
}

export interface MultiModelState {
  active: boolean
  chatId: string | null
  streams: Map<string, MultiModelStream>
  abortControllers: Map<string, AbortController>
  results: Map<string, MultiModelResult>
  showResults: boolean
  selectedBranch: string
  finalizeOnStop: boolean
}

export interface ContextState {
  contextStats?: SendMessageContextStats
  /** Decrypted cached summary, round-tripped on every send. */
  cachedSummary?: CachedSummary
  pendingContextEvent?: ContextEvent
}

/** Identity of the latest chat load (latest-wins). */
export interface ChatLoadTaskState {
  chatId: string | null
  taskId: number
}

export interface ChatLoadTask {
  taskId: number
  signal: AbortSignal
}

export interface MessageGraphState {
  chatId: string | null
  nodes: Map<string, MessageNode>
  activeLeafId: string | null
  graphVersion: number
  structuralVersion: number
  streamingTick: number

  /** Replaced (new object) on every load/reset, so captured identities go stale. */
  loadTask: ChatLoadTaskState

  currentChat: Chat | null

  streaming: StreamingState
  multiModel: MultiModelState

  /** Pending server stores — local ID → promise resolving to the server result. */
  pendingStores: Map<string, Promise<{ id: string }>>

  /** Node IDs whose lazy content load most recently failed (retry affordance). */
  failedContentIds: Set<string>

  /** Flow view: focused branch index per sibling id. */
  focusedBranches: Map<string, number>

  context: ContextState

  /** A message the list view should scroll to and highlight (search results, library). */
  scrollTarget: { messageId: string; nonce: number } | null
  requestScrollTo: (messageId: string) => void
  clearScrollTarget: () => void

  /** Load a fresh chat: clear everything, build the graph from messages. */
  loadChat: (chatId: string, messages: Message[], activeLeafId?: string | null, taskId?: number) => void
  /** Replace the graph, preserving context but resetting streaming state. */
  replaceMessages: (chatId: string, messages: Message[], activeLeafId?: string | null, taskId?: number) => void
  /** Start a latest-wins load; any newer load (same chat too) aborts this one. */
  beginChatLoadTask: (chatId: string) => ChatLoadTask
  isChatLoadTaskCurrent: (chatId: string, taskId: number) => boolean

  addNode: (message: Message, parentId: string | null, status: NodeStatus) => string
  addNodes: (entries: NodeInsertInput[]) => string[]
  /**
   * Update fields on a node's message. `contentLoaded` updates the node
   * flag in the same `set`; `bumpStructural` forces a structuralVersion bump
   * (edit-in-place, so tree snapshots rebuild).
   */
  updateNodeMessage: (id: string, updates: Partial<Message>, options?: { contentLoaded?: boolean; bumpStructural?: boolean }) => void
  /** Batched `updateNodeMessage`: one Map clone, at most one bump per counter. */
  updateNodeMessages: (entries: NodeMessageUpdateEntry[]) => void
  /** Status change without a graphVersion bump (frequent during streaming). */
  updateNodeStatus: (id: string, status: NodeStatus) => void
  removeNode: (id: string, cascade: boolean) => void
  /** Remove several nodes (children move up), in the server's batch order. */
  removeNodes: (orderedIds: readonly string[]) => void
  reparentNode: (nodeId: string, newParentId: string) => void
  setActiveLeaf: (id: string | null) => void

  setStreaming: (state: StreamingStateUpdate) => void
  setMultiModel: (state: Partial<MultiModelState> & { expectedAbortController?: AbortController | null }) => void
  updateMultiModelStream: (streamId: string, updates: Partial<MultiModelStream>) => void

  addPendingStore: (localId: string, promise: Promise<{ id: string }>) => void
  removePendingStore: (localId: string) => void
  markContentFailed: (ids: Iterable<string>) => void
  clearContentFailed: (ids: Iterable<string>) => void
  /**
   * Wait for a pending store by local ID; resolves the server ID (undefined
   * when nothing is pending). Re-raises the store's rejection, and throws
   * `awaitPendingStore timeout` after 15s.
   */
  awaitPendingStore: (localId: string) => Promise<string | undefined>

  /** Sets currentChat and chatId atomically. */
  setCurrentChat: (chat: Chat | null) => void
  updateCurrentChat: (updates: Partial<Chat>) => void

  setContext: (updater: Partial<ContextState> | ((prev: ContextState) => Partial<ContextState>)) => void
  setFocusedBranches: (updater: Map<string, number> | ((prev: Map<string, number>) => Map<string, number>)) => void

  /**
   * Full reset (chat switch, sign-out). Aborts every in-flight stream unless
   * `keepInFlightStream` (switching to another chat or the new-chat screen):
   * then a single-model reply that is still streaming finishes in the
   * background and streamingHandler stores it in its own chat (the
   * invariant: a chat switch during a send persists the reply). Its
   * controller is only dropped from this store, so its late teardown can't
   * touch the next chat's state. Multi-model sessions are always aborted.
   */
  reset: (options?: { keepInFlightStream?: boolean }) => void
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function _resolveActiveLeaf(
  nodes: Map<string, MessageNode>,
  messages: Message[],
  hintLeafId?: string | null,
): string | null {
  if (hintLeafId && nodes.has(hintLeafId)) {
    const leaf = findNewestLeaf(nodes, hintLeafId)
    if (leaf) return leaf
  }
  if (nodes.size === 0) return null
  const roots: string[] = []
  for (const [id, node] of nodes) {
    if (!node.parentId) roots.push(id)
  }
  if (roots.length > 0) {
    // Latest root first, so the default branch starts from the newest root.
    roots.sort((a, b) => {
      const na = nodes.get(a), nb = nodes.get(b)
      if (!na || !nb) return 0
      const ta = getTimestampEpoch(na.message.timestamp)
      const tb = getTimestampEpoch(nb.message.timestamp)
      const taValid = !isNaN(ta), tbValid = !isNaN(tb)
      if (!taValid && !tbValid) return b.localeCompare(a)
      if (!taValid) return 1
      if (!tbValid) return -1
      if (ta !== tb) return tb - ta
      return b.localeCompare(a)
    })
    for (const rootId of roots) {
      const leaf = findNewestLeaf(nodes, rootId)
      if (leaf) return leaf
    }
  }
  if (messages.length > 0) return messages[messages.length - 1].id
  return null
}

function _applyNodeMessageUpdate(
  streaming: StreamingState,
  node: MessageNode,
  entry: NodeMessageUpdateEntry,
): { nextNode: MessageNode; structuralBump: boolean; graphBump: boolean; streamingTickBump: boolean } {
  const { updates, options, status } = entry
  const nextContentLoaded = options && 'contentLoaded' in options ? options.contentLoaded : node.contentLoaded
  const nextNode: MessageNode = {
    ...node,
    message: { ...node.message, ...updates },
    contentLoaded: nextContentLoaded,
    ...(status !== undefined ? { status } : undefined),
  }
  const hasChildrenChanged = 'has_children' in updates && updates.has_children !== node.message.has_children
  // context_event changes rebuild per-message notices keyed on structuralVersion.
  const contextEventChanged = 'context_event' in updates && updates.context_event !== node.message.context_event
  const forceStructural = options?.bumpStructural === true
  // A lazy hydrate flipping contentLoaded false→true rebuilds tree snapshots.
  const contentLoadedTrueNow = options && 'contentLoaded' in options
    ? options.contentLoaded === true && node.contentLoaded !== true
    : false
  const isStreamingNode = streaming.nodeIds.has(node.id)
  const contentChanged = 'content' in updates && updates.content !== node.message.content
  return {
    nextNode,
    structuralBump: hasChildrenChanged || contextEventChanged || forceStructural || contentLoadedTrueNow,
    // Content writes to a streaming node arrive at chunk frequency and
    // would invalidate every graphVersion-keyed memo per frame.
    graphBump: !(isStreamingNode && 'content' in updates),
    streamingTickBump: isStreamingNode && contentChanged,
  }
}

type ActiveChatLoadTask = { chatId: string; taskId: number; controller: AbortController }

let nextChatLoadTaskId = 0
// Monotonic across chats, so a list view never mistakes a new request for one it handled.
let scrollNonce = 0
let activeChatLoadTask: ActiveChatLoadTask | null = null

function isChatLoadTaskCurrent(chatId: string, taskId: number): boolean {
  return activeChatLoadTask?.chatId === chatId
    && activeChatLoadTask.taskId === taskId
    && !activeChatLoadTask.controller.signal.aborted
}

function cancelActiveChatLoadTask(): void {
  const task = activeChatLoadTask
  if (task) {
    try {
      task.controller.abort()
    } catch {
      // partial AbortController implementations
    }
  }
  activeChatLoadTask = null
}

const idleStreaming = (): StreamingState => ({
  active: false,
  chatId: null,
  nodeIds: new Set<string>(),
  preExistingNodeIds: new Set<string>(),
  abortController: null,
})

const idleMultiModel = (): MultiModelState => ({
  active: false,
  chatId: null,
  streams: new Map<string, MultiModelStream>(),
  abortControllers: new Map<string, AbortController>(),
  results: new Map<string, MultiModelResult>(),
  showResults: false,
  selectedBranch: 'primary',
  finalizeOnStop: false,
})

// graphVersion / structuralVersion are monotonic across chat switches: loads
// increment rather than reset, so memos never see a repeated version.
const createInitialState = () => ({
  chatId: null as string | null,
  nodes: new Map<string, MessageNode>(),
  activeLeafId: null as string | null,
  graphVersion: 0,
  structuralVersion: 0,
  streamingTick: 0,
  loadTask: { chatId: null, taskId: 0 } as ChatLoadTaskState,
  currentChat: null as Chat | null,
  streaming: idleStreaming(),
  multiModel: idleMultiModel(),
  pendingStores: new Map<string, Promise<{ id: string }>>(),
  failedContentIds: new Set<string>(),
  focusedBranches: new Map<string, number>(),
  context: {} as ContextState,
  scrollTarget: null as { messageId: string; nonce: number } | null,
})

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useMessageGraphStore = create<MessageGraphState>((set, get) => ({
  ...createInitialState(),

  beginChatLoadTask: (chatId) => {
    cancelActiveChatLoadTask()
    const controller = new AbortController()
    const taskId = ++nextChatLoadTaskId
    activeChatLoadTask = { chatId, taskId, controller }
    set({ loadTask: { chatId, taskId } })
    return { taskId, signal: controller.signal }
  },

  isChatLoadTaskCurrent: (chatId, taskId) => isChatLoadTaskCurrent(chatId, taskId),

  loadChat: (chatId, messages, activeLeafId, taskId) => {
    if (taskId !== undefined && !isChatLoadTaskCurrent(chatId, taskId)) return
    if (taskId === undefined) cancelActiveChatLoadTask()
    get().streaming.abortController?.abort()
    for (const ctrl of get().multiModel.abortControllers.values()) ctrl.abort()

    const { nodes } = buildGraphFromMessages(messages)
    const leaf = _resolveActiveLeaf(nodes, messages, activeLeafId)

    set((state) => ({
      ...createInitialState(),
      loadTask: taskId !== undefined ? state.loadTask : { chatId, taskId: 0 },
      currentChat: state.currentChat,
      pendingStores: state.pendingStores,
      chatId,
      nodes,
      activeLeafId: leaf,
      graphVersion: state.graphVersion + 1,
      structuralVersion: state.structuralVersion + 1,
    }))
  },

  replaceMessages: (chatId, messages, activeLeafId, taskId) => {
    if (taskId !== undefined && !isChatLoadTaskCurrent(chatId, taskId)) return
    if (taskId === undefined) cancelActiveChatLoadTask()
    get().streaming.abortController?.abort()
    for (const ctrl of get().multiModel.abortControllers.values()) ctrl.abort()

    const { nodes } = buildGraphFromMessages(messages)
    const leaf = _resolveActiveLeaf(nodes, messages, activeLeafId)
    set((state) => ({
      ...createInitialState(),
      loadTask: taskId !== undefined ? state.loadTask : { chatId, taskId: 0 },
      currentChat: state.currentChat,
      context: state.context,
      pendingStores: state.pendingStores,
      chatId,
      nodes,
      activeLeafId: leaf,
      graphVersion: state.graphVersion + 1,
      structuralVersion: state.structuralVersion + 1,
    }))
  },

  addNode: (message, parentId, status) => {
    set((state) => {
      const { nodes, insertedIds } = appendNodes(state.nodes, [{ message, parentId, status }])
      if (insertedIds.length === 0) return state
      return { nodes, graphVersion: state.graphVersion + 1, structuralVersion: state.structuralVersion + 1 }
    })
    return message.id
  },

  addNodes: (entries) => {
    const insertedIds: string[] = []
    set((state) => {
      const result = appendNodes(state.nodes, entries)
      insertedIds.push(...result.insertedIds)
      if (result.insertedIds.length === 0) return state
      return { nodes: result.nodes, graphVersion: state.graphVersion + 1, structuralVersion: state.structuralVersion + 1 }
    })
    return insertedIds
  },

  updateNodeMessage: (id, updates, options) => {
    get().updateNodeMessages([{ id, updates, options }])
  },

  updateNodeMessages: (entries) => {
    set((state) => {
      if (entries.length === 0) return state
      let nodes: Map<string, MessageNode> | null = null
      let structuralBump = false
      let graphBump = false
      let streamingTickBump = false
      for (const entry of entries) {
        const node = (nodes ?? state.nodes).get(entry.id)
        if (!node) continue
        const patch = _applyNodeMessageUpdate(state.streaming, node, entry)
        if (!nodes) nodes = new Map(state.nodes)
        nodes.set(entry.id, patch.nextNode)
        structuralBump = structuralBump || patch.structuralBump
        graphBump = graphBump || patch.graphBump
        streamingTickBump = streamingTickBump || patch.streamingTickBump
      }
      if (!nodes) return state
      return {
        nodes,
        ...(graphBump ? { graphVersion: state.graphVersion + 1 } : undefined),
        ...(structuralBump ? { structuralVersion: state.structuralVersion + 1 } : undefined),
        ...(streamingTickBump ? { streamingTick: state.streamingTick + 1 } : undefined),
      }
    })
  },

  updateNodeStatus: (id, status) => {
    set((state) => {
      const node = state.nodes.get(id)
      if (!node) return state
      const nodes = new Map(state.nodes)
      nodes.set(id, { ...node, status })
      return { nodes }
    })
  },

  removeNode: (id, cascade) => {
    set((state) => {
      const node = state.nodes.get(id)
      if (!node) return state
      const nodes = graphRemoveNode(state.nodes, id, cascade)

      let activeLeafId = state.activeLeafId
      if (activeLeafId && !nodes.has(activeLeafId)) {
        // Picked on the pre-deletion graph, which may return the deleted node
        // itself (its parent's only child): fall back to the parent's leaf.
        activeLeafId = pickNewLeafAfterDelete(state.nodes, id, node)
        if (activeLeafId && !nodes.has(activeLeafId)) {
          activeLeafId = node.parentId && nodes.has(node.parentId) ? findNewestLeaf(nodes, node.parentId) : null
        }
      }
      return { nodes, activeLeafId, graphVersion: state.graphVersion + 1, structuralVersion: state.structuralVersion + 1 }
    })
  },

  removeNodes: (orderedIds) => {
    set((state) => {
      const present = orderedIds.filter((id) => state.nodes.has(id))
      if (present.length === 0) return state
      const nodes = removeNodesReparenting(state.nodes, present)

      let activeLeafId = state.activeLeafId
      if (activeLeafId && !nodes.has(activeLeafId)) {
        let cursor = state.nodes.get(activeLeafId)?.parentId ?? null
        const visited = new Set<string>()
        while (cursor && !nodes.has(cursor) && !visited.has(cursor)) {
          visited.add(cursor)
          cursor = state.nodes.get(cursor)?.parentId ?? null
        }
        activeLeafId = cursor && nodes.has(cursor) ? findNewestLeaf(nodes, cursor) : null
      }
      return { nodes, activeLeafId, graphVersion: state.graphVersion + 1, structuralVersion: state.structuralVersion + 1 }
    })
  },

  reparentNode: (nodeId, newParentId) => {
    set((state) => {
      const node = state.nodes.get(nodeId)
      if (!node || node.parentId === newParentId) return state
      if (!state.nodes.has(newParentId) || nodeId === newParentId) return state
      // Reject cycles: walk the new parent's ancestors.
      let cursor: string | null = newParentId
      const visited = new Set<string>()
      while (cursor) {
        if (cursor === nodeId) return state
        if (visited.has(cursor)) break
        visited.add(cursor)
        cursor = state.nodes.get(cursor)?.parentId ?? null
      }

      const nodes = new Map(state.nodes)
      if (node.parentId) {
        const oldParent = nodes.get(node.parentId)
        if (oldParent) nodes.set(node.parentId, { ...oldParent, childIds: oldParent.childIds.filter((c) => c !== nodeId) })
      }
      const newParent = nodes.get(newParentId)
      if (newParent && !newParent.childIds.includes(nodeId)) {
        nodes.set(newParentId, { ...newParent, childIds: [...newParent.childIds, nodeId] })
      }
      nodes.set(nodeId, { ...node, parentId: newParentId, message: { ...node.message, parent_message_id: newParentId } })
      return { nodes, graphVersion: state.graphVersion + 1, structuralVersion: state.structuralVersion + 1 }
    })
  },

  setActiveLeaf: (id) =>
    set((state) => {
      if (id !== null && !state.nodes.has(id)) {
        if (process.env.NODE_ENV !== 'production') {
          console.warn(`setActiveLeaf: ID "${id}" not found in nodes — ignoring`)
        }
        return state
      }
      if (state.activeLeafId === id) return state
      return { activeLeafId: id, graphVersion: state.graphVersion + 1 }
    }),

  setStreaming: (updates) =>
    set((state) => {
      if (updates.active) {
        const { expectedAbortController: _ignored, ...activation } = updates
        return { streaming: { ...state.streaming, ...activation, chatId: state.chatId } }
      }
      // Deactivation from a different chat's async cleanup — ignore.
      if (state.streaming.chatId && state.streaming.chatId !== state.chatId) return state
      // Stream-session identity guard.
      if (
        updates.expectedAbortController !== undefined
        && updates.expectedAbortController !== state.streaming.abortController
      ) {
        return state
      }
      const { expectedAbortController: _ignoredAC, ...sanitized } = updates
      // Nodes leaving the streaming set bump structuralVersion so snapshot
      // views rebuild with the post-stream content.
      const prevSet = state.streaming.nodeIds
      const nextSet = sanitized.nodeIds ?? prevSet
      let leftStreaming = false
      if (prevSet.size > 0 && (sanitized.active === false || nextSet !== prevSet)) {
        for (const id of prevSet) {
          if (!nextSet.has(id)) {
            leftStreaming = true
            break
          }
        }
      }
      // A full deactivation also resets the keep-partial marker unless the
      // caller manages it explicitly, so it can't leak into the next session.
      const fullDeactivation = sanitized.active === false && !('continueKeepPartial' in sanitized)
      const next = {
        streaming: {
          ...state.streaming,
          ...sanitized,
          ...(fullDeactivation ? { continueKeepPartial: undefined } : undefined),
        },
      }
      return leftStreaming ? { ...next, structuralVersion: state.structuralVersion + 1 } : next
    }),

  setMultiModel: (updates) =>
    set((state) => {
      if (updates.active) {
        const { expectedAbortController: _ignored, ...activation } = updates
        return { multiModel: { ...state.multiModel, ...activation, chatId: state.chatId } }
      }
      if (state.multiModel.chatId && state.multiModel.chatId !== state.chatId) return state
      if (
        updates.expectedAbortController !== undefined
        && updates.expectedAbortController !== null
        && !Array.from(state.multiModel.abortControllers.values()).includes(updates.expectedAbortController)
      ) {
        return state
      }
      const { expectedAbortController: _ignoredAC, ...sanitized } = updates
      return { multiModel: { ...state.multiModel, ...sanitized } }
    }),

  updateMultiModelStream: (streamId, updates) =>
    set((state) => {
      // Reject writes that don't belong to the current chat's session: a null
      // multiModel.chatId means "no session" (late callbacks after a reset
      // would otherwise create ghost placeholder streams).
      if (!state.multiModel.chatId || state.multiModel.chatId !== state.chatId) return state
      const streams = new Map(state.multiModel.streams)
      const existing = streams.get(streamId)
      streams.set(streamId, existing
        ? { ...existing, ...updates }
        : { content: '', isStreaming: true, modelId: '', ...updates })
      return { multiModel: { ...state.multiModel, streams } }
    }),

  addPendingStore: (localId, promise) =>
    set((state) => {
      const pendingStores = new Map(state.pendingStores)
      pendingStores.set(localId, promise)
      return { pendingStores }
    }),

  removePendingStore: (localId) =>
    set((state) => {
      if (!state.pendingStores.has(localId)) return state
      const pendingStores = new Map(state.pendingStores)
      pendingStores.delete(localId)
      return { pendingStores }
    }),

  markContentFailed: (ids) =>
    set((state) => {
      const next = new Set(state.failedContentIds)
      let changed = false
      for (const id of ids) {
        if (!next.has(id)) {
          next.add(id)
          changed = true
        }
      }
      return changed ? { failedContentIds: next } : state
    }),

  clearContentFailed: (ids) =>
    set((state) => {
      if (state.failedContentIds.size === 0) return state
      const next = new Set(state.failedContentIds)
      let changed = false
      for (const id of ids) {
        if (next.delete(id)) changed = true
      }
      return changed ? { failedContentIds: next } : state
    }),

  awaitPendingStore: async (localId) => {
    const promise = get().pendingStores.get(localId)
    if (!promise) return undefined
    const TIMEOUT_MS = 15_000
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    try {
      const result = await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            reject(new Error('awaitPendingStore timeout'))
          }, TIMEOUT_MS)
        }),
      ])
      clearTimeout(timer)
      get().removePendingStore(localId)
      return result.id
    } catch (err) {
      clearTimeout(timer)
      get().removePendingStore(localId)
      // Both a timeout and an explicit rejection are re-raised (swallowing
      // rejections would make ParentStoreRejectedError unreachable): the
      // caller must never fall back to a local id the server never saw.
      if (timedOut) throw err instanceof Error ? err : new Error('awaitPendingStore timeout')
      throw err
    }
  },

  setContext: (updater) =>
    set((state) => ({
      context: typeof updater === 'function'
        ? { ...state.context, ...updater(state.context) }
        : { ...state.context, ...updater },
    })),

  requestScrollTo: (messageId) => set({ scrollTarget: { messageId, nonce: ++scrollNonce } }),

  clearScrollTarget: () => set((state) => (state.scrollTarget ? { scrollTarget: null } : state)),

  setFocusedBranches: (updater) =>
    set((state) => ({
      focusedBranches: typeof updater === 'function' ? updater(state.focusedBranches) : updater,
    })),

  setCurrentChat: (chat) => {
    const prior = get()
    const changingChat = prior.chatId !== (chat?.id ?? null)
    if (!chat || (activeChatLoadTask && activeChatLoadTask.chatId !== chat.id)) {
      cancelActiveChatLoadTask()
    }
    // Leaving the chat surface (null) terminates every in-flight stream:
    // otherwise a send's controller is orphaned and streaming.active sticks.
    if (!chat) {
      try { prior.streaming.abortController?.abort() } catch { /* ignore */ }
      for (const ctrl of prior.multiModel.abortControllers.values()) {
        try { ctrl.abort() } catch { /* ignore */ }
      }
    }
    set({
      currentChat: chat,
      chatId: chat?.id ?? null,
      ...(changingChat ? { loadTask: { chatId: chat?.id ?? null, taskId: 0 } } : {}),
      ...(!chat ? { streaming: idleStreaming(), multiModel: idleMultiModel() } : {}),
    })
  },

  updateCurrentChat: (updates) =>
    set((state) => ({
      currentChat: state.currentChat ? { ...state.currentChat, ...updates } : null,
    })),

  reset: (options) => {
    cancelActiveChatLoadTask()
    const prev = get()
    if (!options?.keepInFlightStream) prev.streaming.abortController?.abort()
    for (const ctrl of prev.multiModel.abortControllers.values()) ctrl.abort()
    set({
      ...createInitialState(),
      graphVersion: prev.graphVersion + 1,
      structuralVersion: prev.structuralVersion + 1,
    })
  },
}))

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

const EMPTY_SIBLINGS: MessageNode[] = []

/**
 * Sibling nodes (branches) of a message, oldest first. Keyed on
 * structuralVersion. '' is a supported "no subscription" sentinel that
 * returns a stable empty array and never re-renders.
 */
export const useNodeSiblings = (messageId: string): MessageNode[] => {
  const structuralVersion = useMessageGraphStore((s) => (messageId ? s.structuralVersion : 0))
  return useMemo(() => {
    void structuralVersion
    if (!messageId) return EMPTY_SIBLINGS
    const nodes = useMessageGraphStore.getState().nodes
    return getSiblingIds(nodes, messageId)
      .map((id) => nodes.get(id))
      .filter((n): n is MessageNode => !!n)
  }, [structuralVersion, messageId])
}

/** Whether any streaming is active (single or multi-model). */
export const useIsStreaming = () =>
  useMessageGraphStore((s) => s.streaming.active || s.multiModel.active)

/** Primitive "is THIS message streaming" subscription. */
export const useIsStreamingNode = (messageId: string | null | undefined): boolean =>
  useMessageGraphStore((s) => Boolean(messageId && s.streaming.nodeIds.has(messageId)))

/** "This message's content load failed" (retry affordance). */
export const useIsContentFailed = (messageId: string | null | undefined): boolean =>
  useMessageGraphStore((s) => Boolean(messageId && s.failedContentIds.has(messageId)))

/** Bumped on every content write to a streaming node (auto-scroll driver). */
export const useStreamingTick = (): number => useMessageGraphStore((s) => s.streamingTick)

/**
 * The active branch's message ids, root to leaf. Only changes on structural
 * changes or a leaf switch, and returns the same array reference when the
 * path is unchanged.
 */
export const useActiveBranchMessageIds = (): string[] => {
  const structuralVersion = useMessageGraphStore((s) => s.structuralVersion)
  const activeLeafId = useMessageGraphStore((s) => s.activeLeafId)
  const prevRef = useRef<string[] | null>(null)
  return useMemo(() => {
    void structuralVersion
    const next = getActivePath(useMessageGraphStore.getState().nodes, activeLeafId)
    const prev = prevRef.current
    if (prev && prev.length === next.length && prev.every((id, i) => id === next[i])) return prev
    prevRef.current = next
    return next
  }, [structuralVersion, activeLeafId])
}

/** Per-message subscription — re-renders only when THIS message changes. */
export const useMessage = (id: string): Message | undefined =>
  useMessageGraphStore((s) => s.nodes.get(id)?.message)
