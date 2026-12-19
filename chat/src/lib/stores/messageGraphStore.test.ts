import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

import type { Message } from '@/lib/types'
import { useMessageGraphStore, useNodeSiblings } from './messageGraphStore'

function makeMessage(
  overrides: Partial<Message> & Pick<Message, 'id' | 'chatId' | 'content' | 'sender' | 'timestamp'>,
): Message {
  return {
    ...overrides,
  } as Message
}

describe('messageGraphStore active leaf updates', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
  })

  afterEach(() => {
    useMessageGraphStore.getState().reset()
  })

  it('treats active-leaf switches as non-structural updates', () => {
    const chatId = 'chat-branch-switch'
    const root = makeMessage({
      id: 'root',
      chatId,
      content: 'Root',
      sender: 'user',
      timestamp: '2026-03-13T00:00:00.000Z',
    })
    const branchA = makeMessage({
      id: 'branch-a',
      chatId,
      content: 'A',
      sender: 'assistant',
      timestamp: '2026-03-13T00:00:01.000Z',
      parent_message_id: root.id,
      has_siblings: true,
    })
    const branchB = makeMessage({
      id: 'branch-b',
      chatId,
      content: 'B',
      sender: 'assistant',
      timestamp: '2026-03-13T00:00:02.000Z',
      parent_message_id: root.id,
      has_siblings: true,
      is_fork: true,
    })

    const store = useMessageGraphStore.getState()
    store.loadChat(chatId, [root, branchA, branchB], branchA.id)

    const afterLoad = useMessageGraphStore.getState()
    const initialGraphVersion = afterLoad.graphVersion
    const initialStructuralVersion = afterLoad.structuralVersion

    afterLoad.setActiveLeaf(branchB.id)

    const afterSwitch = useMessageGraphStore.getState()
    expect(afterSwitch.activeLeafId).toBe(branchB.id)
    expect(afterSwitch.graphVersion).toBe(initialGraphVersion + 1)
    expect(afterSwitch.structuralVersion).toBe(initialStructuralVersion)
  })

  it('ignores redundant active-leaf updates', () => {
    const chatId = 'chat-same-leaf'
    const root = makeMessage({
      id: 'root',
      chatId,
      content: 'Root',
      sender: 'user',
      timestamp: '2026-03-13T00:00:00.000Z',
    })

    const store = useMessageGraphStore.getState()
    store.loadChat(chatId, [root], root.id)

    const afterLoad = useMessageGraphStore.getState()
    const initialGraphVersion = afterLoad.graphVersion
    const initialStructuralVersion = afterLoad.structuralVersion

    afterLoad.setActiveLeaf(root.id)

    const afterNoop = useMessageGraphStore.getState()
    expect(afterNoop.graphVersion).toBe(initialGraphVersion)
    expect(afterNoop.structuralVersion).toBe(initialStructuralVersion)
  })
})

// ---------------------------------------------------------------------------
// Streaming-node content writes bump `streamingTick` (not `graphVersion`),
// and `updateNodeMessages` applies a whole batch with a single version bump.
// ---------------------------------------------------------------------------

describe('messageGraphStore node message updates', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
  })

  afterEach(() => {
    useMessageGraphStore.getState().reset()
  })

  const loadTwoMessages = (chatId: string) => {
    const a = makeMessage({
      id: 'msg-a',
      chatId,
      content: 'A',
      sender: 'user',
      timestamp: '2026-03-13T00:00:00.000Z',
    })
    const b = makeMessage({
      id: 'msg-b',
      chatId,
      content: 'B',
      sender: 'assistant',
      timestamp: '2026-03-13T00:00:01.000Z',
      parent_message_id: a.id,
    })
    useMessageGraphStore.getState().loadChat(chatId, [a, b], b.id)
    return { a, b }
  }

  it('does not bump graphVersion for content writes to a streaming node (relies on streamingTick)', () => {
    const { b } = loadTwoMessages('chat-streaming-tick')
    useMessageGraphStore.getState().setStreaming({
      active: true,
      nodeIds: new Set([b.id]),
      abortController: new AbortController(),
    })

    const before = useMessageGraphStore.getState()
    const graphVersionBefore = before.graphVersion
    const tickBefore = before.streamingTick

    before.updateNodeMessage(b.id, { content: 'B plus a chunk' })

    const after = useMessageGraphStore.getState()
    expect(after.nodes.get(b.id)?.message.content).toBe('B plus a chunk')
    expect(after.graphVersion).toBe(graphVersionBefore)
    expect(after.streamingTick).toBe(tickBefore + 1)
  })

  it('still bumps graphVersion for content writes to non-streaming nodes', () => {
    const { a } = loadTwoMessages('chat-non-streaming-bump')

    const before = useMessageGraphStore.getState()
    const graphVersionBefore = before.graphVersion
    const tickBefore = before.streamingTick

    before.updateNodeMessage(a.id, { content: 'A edited' })

    const after = useMessageGraphStore.getState()
    expect(after.graphVersion).toBe(graphVersionBefore + 1)
    expect(after.streamingTick).toBe(tickBefore)
  })

  it('updateNodeMessages applies a batch with a single version bump and honors status entries', () => {
    const { a, b } = loadTwoMessages('chat-batched-updates')

    const before = useMessageGraphStore.getState()
    const graphVersionBefore = before.graphVersion
    const structuralBefore = before.structuralVersion

    before.updateNodeMessages([
      { id: a.id, updates: { content: 'A refreshed' }, options: { contentLoaded: true }, status: 'stored' },
      { id: b.id, updates: { content: 'B refreshed' }, options: { contentLoaded: true }, status: 'stored' },
      { id: 'missing-id', updates: { content: 'ignored' } },
    ])

    const after = useMessageGraphStore.getState()
    expect(after.nodes.get(a.id)?.message.content).toBe('A refreshed')
    expect(after.nodes.get(b.id)?.message.content).toBe('B refreshed')
    expect(after.nodes.get(a.id)?.contentLoaded).toBe(true)
    expect(after.nodes.get(a.id)?.status).toBe('stored')
    // One bump for the whole batch, not one per entry.
    expect(after.graphVersion).toBe(graphVersionBefore + 1)
    // contentLoaded flipping to true is structural — also
    // bumped exactly once for the batch.
    expect(after.structuralVersion).toBe(structuralBefore + 1)
  })
})

// ---------------------------------------------------------------------------
// Leaving the chat surface via setCurrentChat(null) ("New Chat") aborts and
// resets any in-flight multi-model session, as loadChat, replaceMessages and
// reset do, so no parallel stream keeps running against an abandoned chat.
// ---------------------------------------------------------------------------

describe('messageGraphStore setCurrentChat(null) multi-model teardown', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
  })

  afterEach(() => {
    useMessageGraphStore.getState().reset()
  })

  it('aborts in-flight multi-model controllers and resets the session', () => {
    useMessageGraphStore.setState({ chatId: 'chat-mm' })
    const controller = new AbortController()
    useMessageGraphStore.getState().setMultiModel({
      active: true,
      streams: new Map([
        ['primary', { content: 'partial', isStreaming: true, modelId: 'model-1' }],
      ]),
      abortControllers: new Map([['primary', controller]]),
    })

    useMessageGraphStore.getState().setCurrentChat(null)

    expect(controller.signal.aborted).toBe(true)
    const mm = useMessageGraphStore.getState().multiModel
    expect(mm.active).toBe(false)
    expect(mm.streams.size).toBe(0)
    expect(mm.abortControllers.size).toBe(0)
    expect(mm.results.size).toBe(0)
    expect(mm.showResults).toBe(false)
    expect(useMessageGraphStore.getState().chatId).toBeNull()
  })

  it('leaves multi-model state untouched when switching to a chat', () => {
    useMessageGraphStore.setState({ chatId: 'chat-mm-keep' })
    const controller = new AbortController()
    useMessageGraphStore.getState().setMultiModel({
      active: true,
      abortControllers: new Map([['primary', controller]]),
    })

    useMessageGraphStore.getState().setCurrentChat({ id: 'chat-mm-keep', title: null })

    expect(controller.signal.aborted).toBe(false)
    expect(useMessageGraphStore.getState().multiModel.active).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Chat switch during a send: `reset({ keepInFlightStream })`
// lets a single-model reply finish in the background (streamingHandler
// stores it in its own chat); a plain reset (sign-out/unmount) aborts it.
// ---------------------------------------------------------------------------

describe('messageGraphStore reset and in-flight streams', () => {
  afterEach(() => {
    useMessageGraphStore.getState().reset()
  })

  function startStream(chatId: string) {
    useMessageGraphStore.setState({ chatId })
    const controller = new AbortController()
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(['n1']), abortController: controller })
    const mmController = new AbortController()
    useMessageGraphStore.getState().setMultiModel({ active: false, abortControllers: new Map([['primary', mmController]]) })
    return { controller, mmController }
  }

  it('keeps a single-model reply streaming across a chat switch, but drops it from the store', () => {
    const { controller, mmController } = startStream('chat-a')
    useMessageGraphStore.getState().reset({ keepInFlightStream: true })
    expect(controller.signal.aborted).toBe(false)
    expect(mmController.signal.aborted).toBe(true)
    const s = useMessageGraphStore.getState()
    expect(s.streaming.active).toBe(false)
    expect(s.streaming.abortController).toBeNull()
    expect(s.chatId).toBeNull()
  })

  it('aborts it on a full reset', () => {
    const { controller } = startStream('chat-a')
    useMessageGraphStore.getState().reset()
    expect(controller.signal.aborted).toBe(true)
  })

  it("ignores the background stream's late teardown in the next chat", () => {
    const { controller } = startStream('chat-a')
    useMessageGraphStore.getState().reset({ keepInFlightStream: true })
    useMessageGraphStore.setState({ chatId: 'chat-b' })
    const next = new AbortController()
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(['n2']), abortController: next })
    useMessageGraphStore.getState().setStreaming({ active: false, nodeIds: new Set(), abortController: null, expectedAbortController: controller })
    expect(useMessageGraphStore.getState().streaming.active).toBe(true)
    expect(useMessageGraphStore.getState().streaming.abortController).toBe(next)
  })
})

// ---------------------------------------------------------------------------
// `setStreaming` ignores a stale teardown whose `expectedAbortController`
// doesn't match the live session. Without that check, a late teardown from
// stream A that fires after stream B started would clear B's state: the Stop
// button vanishes while the SSE keeps running on the server.
// ---------------------------------------------------------------------------

describe('messageGraphStore setStreaming abort-controller identity guard', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
  })

  afterEach(() => {
    useMessageGraphStore.getState().reset()
  })

  it('ignores teardown when expectedAbortController does not match the live session', () => {
    const chatId = 'chat-cross-stream'
    // The store has no `setChatId` action (loadChat/replaceMessages set it);
    // set it directly so `setStreaming({active:true})` pins it into `streaming.chatId`.
    useMessageGraphStore.setState({ chatId })

    // Start stream A.
    const controllerA = new AbortController()
    useMessageGraphStore.getState().setStreaming({
      active: true,
      nodeIds: new Set(['node-a']),
      abortController: controllerA,
    })
    expect(useMessageGraphStore.getState().streaming.active).toBe(true)
    expect(useMessageGraphStore.getState().streaming.abortController).toBe(controllerA)

    // Start stream B (same chat, new controller). This represents the
    // user firing a new send while A's late teardown is still in flight.
    const controllerB = new AbortController()
    useMessageGraphStore.getState().setStreaming({
      active: true,
      nodeIds: new Set(['node-b']),
      abortController: controllerB,
    })
    expect(useMessageGraphStore.getState().streaming.abortController).toBe(controllerB)

    // Stream A's late teardown fires with controllerA pinned; the guard keeps it from clearing stream B's state.
    useMessageGraphStore.getState().setStreaming({
      active: false,
      nodeIds: new Set(),
      abortController: null,
      expectedAbortController: controllerA,
    })

    // Stream B's state must survive — Stop button stays, B's
    // controller stays pinned.
    const afterStaleTeardown = useMessageGraphStore.getState()
    expect(afterStaleTeardown.streaming.active).toBe(true)
    expect(afterStaleTeardown.streaming.abortController).toBe(controllerB)
  })

  it('applies teardown when expectedAbortController matches', () => {
    const chatId = 'chat-matching-teardown'
    useMessageGraphStore.setState({ chatId })
    const controller = new AbortController()
    useMessageGraphStore.getState().setStreaming({
      active: true,
      nodeIds: new Set(['node-x']),
      abortController: controller,
    })
    useMessageGraphStore.getState().setStreaming({
      active: false,
      nodeIds: new Set(),
      abortController: null,
      expectedAbortController: controller,
    })
    expect(useMessageGraphStore.getState().streaming.active).toBe(false)
    expect(useMessageGraphStore.getState().streaming.abortController).toBeNull()
  })

  it('applies unconditional teardown when expectedAbortController is undefined', () => {
    const chatId = 'chat-unconditional-teardown'
    useMessageGraphStore.setState({ chatId })
    const controller = new AbortController()
    useMessageGraphStore.getState().setStreaming({
      active: true,
      nodeIds: new Set(['node-x']),
      abortController: controller,
    })
    // No expectedAbortController -> global reset path.
    useMessageGraphStore.getState().setStreaming({
      active: false,
      nodeIds: new Set(),
      abortController: null,
    })
    expect(useMessageGraphStore.getState().streaming.active).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// useNodeSiblings: oldest-first sibling list, and '' is a cheap sentinel that
// returns a stable empty array without re-rendering on structural changes.
// ---------------------------------------------------------------------------

describe('useNodeSiblings', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
  })

  afterEach(() => {
    useMessageGraphStore.getState().reset()
  })

  const loadBranchedChat = () => {
    const chatId = 'chat-siblings'
    const root = makeMessage({ id: 'root', chatId, content: 'Root', sender: 'user', timestamp: '2026-03-13T00:00:00.000Z' })
    const textA = makeMessage({
      id: 'text-a', chatId, content: 'A', sender: 'assistant', timestamp: '2026-03-13T00:00:01.000Z',
      parent_message_id: root.id, has_siblings: true,
    })
    const textB = makeMessage({
      id: 'text-b', chatId, content: 'B', sender: 'assistant', timestamp: '2026-03-13T00:00:03.000Z',
      parent_message_id: root.id, has_siblings: true, is_fork: true,
    })
    useMessageGraphStore.getState().loadChat(chatId, [root, textB, textA], textA.id)
    return { textA, textB }
  }

  it('lists the branches at a point, oldest first', () => {
    const { textA, textB } = loadBranchedChat()
    const { result } = renderHook(() => useNodeSiblings(textB.id))
    expect(result.current.map((n) => n.id)).toEqual([textA.id, textB.id])
  })

  it("returns a stable empty array for the '' sentinel and skips structural re-renders", () => {
    const { textA } = loadBranchedChat()

    let renders = 0
    const { result, rerender } = renderHook(() => {
      renders++
      return useNodeSiblings('')
    })
    const first = result.current
    expect(first).toEqual([])
    const rendersBeforeBump = renders

    // A structural bump must not re-render a sentinel subscriber.
    act(() => {
      useMessageGraphStore.getState().updateNodeMessage(textA.id, { has_children: true })
    })
    expect(renders).toBe(rendersBeforeBump)

    rerender()
    expect(result.current).toBe(first)
  })
})

// ---------------------------------------------------------------------------
// Latest-wins chat load tasks.
// ---------------------------------------------------------------------------

describe('chat load tasks', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
  })

  it('uses monotonically increasing latest-wins tasks for A to B to A and same-chat refreshes', () => {
    const firstA = useMessageGraphStore.getState().beginChatLoadTask('chat-a')
    const taskB = useMessageGraphStore.getState().beginChatLoadTask('chat-b')
    const finalA = useMessageGraphStore.getState().beginChatLoadTask('chat-a')

    expect(firstA.taskId).toBeLessThan(taskB.taskId)
    expect(taskB.taskId).toBeLessThan(finalA.taskId)
    expect(firstA.signal.aborted).toBe(true)
    expect(taskB.signal.aborted).toBe(true)
    expect(finalA.signal.aborted).toBe(false)
    expect(useMessageGraphStore.getState().isChatLoadTaskCurrent('chat-a', finalA.taskId)).toBe(true)
    expect(useMessageGraphStore.getState().isChatLoadTaskCurrent('chat-a', firstA.taskId)).toBe(false)

    const sameChatRefresh = useMessageGraphStore.getState().beginChatLoadTask('chat-a')
    expect(finalA.signal.aborted).toBe(true)
    expect(sameChatRefresh.signal.aborted).toBe(false)
    expect(sameChatRefresh.taskId).toBeGreaterThan(finalA.taskId)
  })

  it('rejects a stale load commit', () => {
    const msg = (id: string): Message => makeMessage({ id, chatId: 'chat-a', content: id, sender: 'user', timestamp: '2026-03-13T00:00:00.000Z' })
    const stale = useMessageGraphStore.getState().beginChatLoadTask('chat-a')
    const fresh = useMessageGraphStore.getState().beginChatLoadTask('chat-a')
    useMessageGraphStore.getState().loadChat('chat-a', [msg('stale')], null, stale.taskId)
    expect(useMessageGraphStore.getState().nodes.size).toBe(0)
    useMessageGraphStore.getState().loadChat('chat-a', [msg('fresh')], null, fresh.taskId)
    expect([...useMessageGraphStore.getState().nodes.keys()]).toEqual(['fresh'])
  })

  it('setCurrentChat(null) cancels the running load and replaces the load identity', () => {
    const task = useMessageGraphStore.getState().beginChatLoadTask('chat-a')
    useMessageGraphStore.getState().setCurrentChat({ id: 'chat-a', title: null })
    const identity = useMessageGraphStore.getState().loadTask
    useMessageGraphStore.getState().setCurrentChat(null)
    expect(task.signal.aborted).toBe(true)
    expect(useMessageGraphStore.getState().loadTask).not.toBe(identity)
  })
})

describe('awaitPendingStore', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
  })

  it('resolves the server id, re-raises a rejection, and throws after the timeout', async () => {
    const store = useMessageGraphStore.getState()
    store.addPendingStore('ok', Promise.resolve({ id: 'server-ok' }))
    await expect(useMessageGraphStore.getState().awaitPendingStore('ok')).resolves.toBe('server-ok')

    const rejected = Promise.reject(new Error('nope'))
    rejected.catch(() => {})
    store.addPendingStore('bad', rejected)
    await expect(useMessageGraphStore.getState().awaitPendingStore('bad')).rejects.toThrow('nope')
    await expect(useMessageGraphStore.getState().awaitPendingStore('none')).resolves.toBeUndefined()

    vi.useFakeTimers()
    try {
      useMessageGraphStore.getState().addPendingStore('slow', new Promise(() => {}))
      const waiting = useMessageGraphStore.getState().awaitPendingStore('slow')
      const assertion = expect(waiting).rejects.toThrow('awaitPendingStore timeout')
      await vi.advanceTimersByTimeAsync(15_001)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })
})
