import { describe, expect, it } from 'vitest'
import type { Message } from '@/lib/types'
import {
  appendNodes,
  buildGraphFromMessages,
  findLeaf,
  findNewestLeaf,
  findNewestRootLeaf,
  getActivePath,
  getSiblingIds,
  orderDeepestFirst,
  pickNewLeafAfterDelete,
  removeNode,
  removeNodesReparenting,
  type MessageNode,
} from './messageGraph'

function makeMessage(overrides: Partial<Message> & Pick<Message, 'id' | 'chatId' | 'content' | 'sender' | 'timestamp'>): Message {
  return { ...overrides } as Message
}

function makeNode(message: Message, parentId: string | null = message.parent_message_id ?? null, childIds: string[] = []): MessageNode {
  return { id: message.id, parentId, childIds, message, status: 'stored' }
}

describe('messageGraph utilities', () => {
  it('batch-inserts parent and child nodes in one pass', () => {
    const chatId = 'append-nodes'
    const parent = makeMessage({ id: 'parent', chatId, content: 'Parent', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const child = makeMessage({
      id: 'child', chatId, content: 'Child', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: parent.id,
    })

    const result = appendNodes(new Map(), [
      { message: child, parentId: parent.id, status: 'stored' },
      { message: parent, parentId: null, status: 'stored' },
    ])

    expect(result.insertedIds).toEqual(['child', 'parent'])
    expect(result.nodes.get(parent.id)?.childIds).toEqual([child.id])
    expect(result.nodes.get(child.id)?.parentId).toBe(parent.id)
  })

  it('preserves message.parent_message_id when an orphan insert nulls the node parentId', () => {
    // Reroll parent resolution reads `message.parent_message_id ??
    // node.parentId`; without it, a reroll of an orphaned node would start
    // a new root tree.
    const orphan = makeMessage({
      id: 'orphan', chatId: 'orphan-insert', content: 'Orphan', sender: 'assistant',
      timestamp: '2026-03-10T00:00:00.000Z', parent_message_id: 'missing-parent',
    })

    const result = appendNodes(new Map(), [{ message: orphan, parentId: 'missing-parent', status: 'stored' }])

    expect(result.insertedIds).toEqual(['orphan'])
    expect(result.nodes.get(orphan.id)?.parentId).toBeNull()
    expect(result.nodes.get(orphan.id)?.message.parent_message_id).toBe('missing-parent')
  })

  it('reconnects an orphan once its parent arrives', () => {
    const chatId = 'reconnect'
    const child = makeMessage({ id: 'c', chatId, content: 'c', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: 'p' })
    const parent = makeMessage({ id: 'p', chatId, content: 'p', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const first = appendNodes(new Map(), [{ message: child, parentId: 'p', status: 'stored' }])
    const second = appendNodes(first.nodes, [{ message: parent, parentId: null, status: 'stored' }])
    expect(second.nodes.get('c')?.parentId).toBe('p')
    expect(second.nodes.get('p')?.childIds).toEqual(['c'])
  })

  it('findNewestLeaf does not overflow on a 10k-node linear chain', () => {
    const chatId = 'linear-stack-overflow-regression'
    const N = 10_000
    const nodes = new Map<string, MessageNode>()
    let parentId: string | null = null
    for (let i = 0; i < N; i += 1) {
      const id = `n-${i}`
      const message = makeMessage({
        id, chatId, content: `msg ${i}`, sender: i % 2 === 0 ? 'user' : 'assistant',
        timestamp: new Date(2026, 0, 1, 0, 0, i).toISOString(), parent_message_id: parentId ?? undefined,
      })
      const node = makeNode(message, parentId, [])
      if (parentId) nodes.get(parentId)?.childIds.push(id)
      nodes.set(id, node)
      parentId = id
    }

    expect(findNewestLeaf(nodes, 'n-0')).toBe(`n-${N - 1}`)
    expect(getActivePath(nodes, `n-${N - 1}`)).toHaveLength(N)
  })

  it('findNewestLeaf picks the newest leaf across forks', () => {
    const chatId = 'forks'
    const root = makeMessage({ id: 'root', chatId, content: 'root', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const older = makeMessage({ id: 'older', chatId, content: 'older', sender: 'assistant', timestamp: '2026-03-10T00:00:05.000Z', parent_message_id: root.id })
    const newer = makeMessage({ id: 'newer', chatId, content: 'newer', sender: 'assistant', timestamp: '2026-03-10T00:00:10.000Z', parent_message_id: root.id })
    const nodes = new Map<string, MessageNode>([
      [root.id, makeNode(root, null, [older.id, newer.id])],
      [older.id, makeNode(older, root.id, [])],
      [newer.id, makeNode(newer, root.id, [])],
    ])
    expect(findNewestLeaf(nodes, root.id)).toBe('newer')
    expect(findLeaf(nodes, 'missing')).toBe('missing')
    expect(findNewestLeaf(nodes, 'missing')).toBeNull()
  })

  it('lists siblings oldest first and treats every root as a root sibling', () => {
    const chatId = 'siblings'
    const { nodes } = buildGraphFromMessages([
      makeMessage({ id: 'user', chatId, content: 'Hi', sender: 'user', timestamp: '2026-10-01T00:00:00.000Z' }),
      makeMessage({ id: 'reply-b', chatId, content: 'B', sender: 'assistant', timestamp: '2026-10-01T00:00:04.000Z', parent_message_id: 'user' }),
      makeMessage({ id: 'reply-a', chatId, content: 'A', sender: 'assistant', timestamp: '2026-10-01T00:00:01.000Z', parent_message_id: 'user' }),
      makeMessage({ id: 'root-2', chatId, content: 'Hi again', sender: 'user', timestamp: '2026-10-01T00:00:05.000Z' }),
    ])

    expect(getSiblingIds(nodes, 'reply-b')).toEqual(['reply-a', 'reply-b'])
    expect(getSiblingIds(nodes, 'user')).toEqual(['user', 'root-2'])
    expect(findNewestRootLeaf(nodes)).toBe('root-2')
  })

  it('picks a sibling leaf, then the parent, after a delete', () => {
    const chatId = 'pick-after-delete'
    const { nodes } = buildGraphFromMessages([
      makeMessage({ id: 'u', chatId, content: 'u', sender: 'user', timestamp: '2026-10-01T00:00:00.000Z' }),
      makeMessage({ id: 'a1', chatId, content: 'a1', sender: 'assistant', timestamp: '2026-10-01T00:00:01.000Z', parent_message_id: 'u' }),
      makeMessage({ id: 'a2', chatId, content: 'a2', sender: 'assistant', timestamp: '2026-10-01T00:00:02.000Z', parent_message_id: 'u' }),
    ])
    expect(pickNewLeafAfterDelete(nodes, 'a2', nodes.get('a2')!)).toBe('a1')
    const onlyOne = removeNode(nodes, 'a1', false)
    expect(pickNewLeafAfterDelete(removeNode(onlyOne, 'a2', false), 'a2', onlyOne.get('a2')!)).toBe('u')
  })
})

describe('multi-select delete (removeNodesReparenting)', () => {
  const chatId = 'batch-delete'
  // g -> u1 -> a1 -> u2 -> a2, with a reroll a1b beside a1, and a second root g2.
  const spec: Array<[string, string | null, 'user' | 'assistant']> = [
    ['g', null, 'user'],
    ['u1', 'g', 'assistant'],
    ['a1b', 'u1', 'user'],
    ['a1', 'u1', 'user'],
    ['u2', 'a1', 'assistant'],
    ['a2', 'u2', 'user'],
    ['g2', null, 'user'],
  ]
  const build = () => buildGraphFromMessages(spec.map(([id, parent, sender], i) => makeMessage({
    id,
    chatId,
    content: id,
    sender,
    timestamp: `2026-12-01T00:00:${String(i).padStart(2, '0')}.000Z`,
    parent_message_id: parent ?? undefined,
  }))).nodes

  const shape = (nodes: Map<string, MessageNode>) => {
    const out: Record<string, { parent: string | null; serverParent: string | null; children: string[] }> = {}
    for (const node of nodes.values()) {
      out[node.id] = {
        parent: node.parentId,
        serverParent: node.message.parent_message_id ?? null,
        children: [...node.childIds].sort(),
      }
    }
    return out
  }

  const expectIntact = (nodes: Map<string, MessageNode>) => {
    for (const node of nodes.values()) {
      if (node.parentId) {
        expect(nodes.has(node.parentId), `${node.id}'s parent ${node.parentId}`).toBe(true)
        expect(nodes.get(node.parentId)!.childIds).toContain(node.id)
      }
      for (const childId of node.childIds) {
        expect(nodes.get(childId)?.parentId, `${node.id}'s child ${childId}`).toBe(node.id)
      }
    }
  }

  it('orders deepest first, newest first within a depth', () => {
    const nodes = build()
    expect(orderDeepestFirst(nodes, ['g', 'u2', 'a1b', 'a1', 'a2', 'u2'])).toEqual(['a2', 'u2', 'a1', 'a1b', 'g'])
  })

  it('closes the conversation up around deleted middle messages', () => {
    const nodes = removeNodesReparenting(build(), orderDeepestFirst(build(), ['u1', 'a1']))
    expectIntact(nodes)
    expect(nodes.has('u1')).toBe(false)
    expect(nodes.has('a1')).toBe(false)
    // Everything below moved up to the nearest kept ancestor, the reroll too.
    expect(nodes.get('u2')!.parentId).toBe('g')
    expect(nodes.get('u2')!.message.parent_message_id).toBe('g')
    expect(nodes.get('a1b')!.parentId).toBe('g')
    expect(getActivePath(nodes, 'a2')).toEqual(['g', 'u2', 'a2'])
  })

  it.each([
    [['a2']],
    [['u2', 'a2']],
    [['g', 'u1', 'a1', 'u2', 'a2']],
    [['u1']],
    [['a1b', 'u2']],
    [['g', 'a2', 'g2']],
  ])('matches single deletes applied one by one: %j', (selection) => {
    const order = orderDeepestFirst(build(), selection)
    let oneByOne = build()
    for (const id of order) oneByOne = removeNode(oneByOne, id, false)

    const batched = removeNodesReparenting(build(), order)
    expectIntact(batched)
    expect(shape(batched)).toEqual(shape(oneByOne))
    for (const id of selection) expect(batched.has(id)).toBe(false)
    expect(batched.size).toBe(spec.length - selection.length)
  })

  it('keeps the server parent of a loaded root when deleting it', () => {
    const { nodes } = buildGraphFromMessages([
      makeMessage({ id: 'top', chatId, content: 'top', sender: 'user', timestamp: '2026-12-01T00:00:01.000Z', parent_message_id: 'not-loaded' }),
      makeMessage({ id: 'next', chatId, content: 'next', sender: 'assistant', timestamp: '2026-12-01T00:00:02.000Z', parent_message_id: 'top' }),
    ])
    const after = removeNodesReparenting(nodes, ['top'])
    expect(after.get('next')!.parentId).toBeNull()
    expect(after.get('next')!.message.parent_message_id).toBe('not-loaded')
  })

  it('does not touch the input map and skips ids that are not there', () => {
    const nodes = build()
    const before = shape(nodes)
    const after = removeNodesReparenting(nodes, ['nope', 'a2'])
    expect(shape(nodes)).toEqual(before)
    expect(after.has('a2')).toBe(false)
    expect(after.size).toBe(nodes.size - 1)
  })

  it('cascade-removes a subtree', () => {
    const after = removeNode(build(), 'a1', true)
    expect([...after.keys()].sort()).toEqual(['a1b', 'g', 'g2', 'u1'])
    expect(after.get('u1')!.childIds).toEqual(['a1b'])
  })
})
