import { describe, expect, it } from 'vitest'
import type { Message } from '@/lib/types'
import { buildGraphFromMessages, type MessageNode } from './messageGraph'
import { buildDisplayTree, layoutDisplayTree, type DecryptedTreeNode } from './treeLayout'

const BUILD_CONFIG = { nodeSize: 56, hGap: 16 }
const LAYOUT_CONFIG = { nodeSize: 56, hGap: 16, vSpacing: 64, padding: 60 }

const BASE_TS = Date.parse('2026-03-10T00:00:00.000Z')
const ts = (i: number) => new Date(BASE_TS + i * 1000).toISOString()

function makeMessage(
  overrides: Partial<Message> & Pick<Message, 'id' | 'sender' | 'timestamp'>,
): Message {
  return {
    chatId: 'tree-layout-test',
    content: `content-${overrides.id}`,
    ...overrides,
  } as Message
}

function buildNodes(messages: Message[]): Map<string, MessageNode> {
  return buildGraphFromMessages(messages).nodes
}

function flatten(tree: DecryptedTreeNode[]): DecryptedTreeNode[] {
  // Iterative on purpose — the 15k-chain test would otherwise blow the
  // stack inside the test helper instead of the code under test.
  const out: DecryptedTreeNode[] = []
  const stack = [...tree].reverse()
  while (stack.length > 0) {
    const node = stack.pop() as DecryptedTreeNode
    out.push(node)
    for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i])
  }
  return out
}

describe('buildDisplayTree', () => {
  // The walks must be iterative — a linear chat's depth equals its
  // message count and the product targets 5-10k-message chats.
  it('builds and lays out a 15,000-node linear chain without a RangeError', () => {
    const COUNT = 15_000
    const messages: Message[] = []
    for (let i = 0; i < COUNT; i += 1) {
      messages.push(
        makeMessage({
          id: `m${i}`,
          sender: i % 2 === 0 ? 'user' : 'assistant',
          timestamp: ts(i),
          parent_message_id: i === 0 ? undefined : `m${i - 1}`,
        }),
      )
    }
    const nodes = buildNodes(messages)

    const build = buildDisplayTree(nodes, `m${COUNT - 1}`, BUILD_CONFIG)
    expect(build.tree).toHaveLength(1)
    expect(build.treeNodeMap.size).toBe(COUNT)
    expect(build.treeNodeMap.get(`m${COUNT - 1}`)?.depth).toBe(COUNT - 1)
    // Every node sits on the active path of a linear chain.
    expect(build.treeNodeMap.get('m0')?.is_on_active_path).toBe(true)
    expect(build.treeNodeMap.get(`m${COUNT - 1}`)?.is_on_active_path).toBe(true)
    // A chain's subtree width collapses to a single node width.
    expect(build.subtreeWidths.get('m0')).toBe(BUILD_CONFIG.nodeSize)

    const layout = layoutDisplayTree(build.tree, build.subtreeWidths, LAYOUT_CONFIG)
    expect(layout.nodes).toHaveLength(COUNT)
    expect(layout.connections).toHaveLength(COUNT - 1)
    // Deepest node: padding + depth * vSpacing.
    const leafPos = layout.nodes[layout.nodes.length - 1]
    expect(leafPos.node.id).toBe(`m${COUNT - 1}`)
    expect(leafPos.y).toBe(LAYOUT_CONFIG.padding + (COUNT - 1) * LAYOUT_CONFIG.vSpacing)
    expect(layout.dimensions.height).toBe(
      (COUNT - 1) * LAYOUT_CONFIG.vSpacing + LAYOUT_CONFIG.nodeSize + LAYOUT_CONFIG.padding * 2,
    )
  })

  // The raw (possibly empty) content and the contentLoaded flag are
  // threaded through so the render layer can distinguish loading vs failed.
  it('threads contentLoaded and keeps unhydrated content empty', () => {
    const messages = [
      makeMessage({ id: 'root', sender: 'user', timestamp: ts(0), content: '' }),
      makeMessage({ id: 'child', sender: 'assistant', timestamp: ts(1), parent_message_id: 'root', content: 'hello' }),
    ]
    const nodes = buildNodes(messages)
    const rootNode = nodes.get('root')
    if (!rootNode) throw new Error('missing root node')
    nodes.set('root', { ...rootNode, contentLoaded: false })

    const { treeNodeMap } = buildDisplayTree(nodes, 'child', BUILD_CONFIG)

    expect(treeNodeMap.get('root')?.content).toBe('')
    expect(treeNodeMap.get('root')?.contentLoaded).toBe(false)
    expect(treeNodeMap.get('child')?.content).toBe('hello')
    expect(treeNodeMap.get('child')?.contentLoaded).toBeUndefined()
  })

  it('sorts siblings ascending by timestamp', () => {
    const messages = [
      makeMessage({ id: 'root', sender: 'user', timestamp: ts(0) }),
      makeMessage({ id: 'newest', sender: 'assistant', timestamp: ts(9), parent_message_id: 'root' }),
      makeMessage({ id: 'oldest', sender: 'assistant', timestamp: ts(1), parent_message_id: 'root' }),
      makeMessage({ id: 'middle', sender: 'assistant', timestamp: ts(5), parent_message_id: 'root' }),
    ]
    const nodes = buildNodes(messages)

    const { tree } = buildDisplayTree(nodes, 'newest', BUILD_CONFIG)

    expect(tree[0].children.map((c) => c.id)).toEqual(['oldest', 'middle', 'newest'])
  })
})

describe('layoutDisplayTree', () => {
  function buildFixture() {
    const messages = [
      makeMessage({ id: 'root', sender: 'user', timestamp: ts(0) }),
      makeMessage({ id: 'left', sender: 'assistant', timestamp: ts(1), parent_message_id: 'root' }),
      makeMessage({ id: 'right', sender: 'assistant', timestamp: ts(2), parent_message_id: 'root' }),
      makeMessage({ id: 'left-child', sender: 'user', timestamp: ts(3), parent_message_id: 'left' }),
    ]
    const nodes = buildNodes(messages)
    return buildDisplayTree(nodes, 'left-child', BUILD_CONFIG)
  }

  it('positions nodes in depth-first pre-order', () => {
    const { tree, subtreeWidths } = buildFixture()
    const layout = layoutDisplayTree(tree, subtreeWidths, LAYOUT_CONFIG)
    expect(layout.nodes.map((n) => n.node.id)).toEqual(['root', 'left', 'left-child', 'right'])
  })

  it('centers parents over their children and normalizes to the padding origin', () => {
    const { tree, subtreeWidths } = buildFixture()
    const layout = layoutDisplayTree(tree, subtreeWidths, LAYOUT_CONFIG)

    const byId = new Map(layout.nodes.map((n) => [n.node.id, n]))
    const root = byId.get('root')
    const left = byId.get('left')
    const right = byId.get('right')
    const leftChild = byId.get('left-child')
    if (!root || !left || !right || !leftChild) throw new Error('missing layout entries')

    // Rows advance by vSpacing per depth, starting at the padding.
    expect(root.y).toBe(60)
    expect(left.y).toBe(60 + 64)
    expect(right.y).toBe(60 + 64)
    expect(leftChild.y).toBe(60 + 128)

    // The leftmost node starts at the padding after normalization.
    const minX = Math.min(...layout.nodes.map((n) => n.x))
    expect(minX).toBe(60)

    // Root is centered over its two children's combined width.
    expect(root.x).toBe((left.x + right.x) / 2)
    // A single child is centered under its parent.
    expect(leftChild.x).toBe(left.x)
    // Siblings are packed one subtree-width + gap apart.
    expect(right.x - left.x).toBe(56 + 16)

    // Connections: one per non-root node, anchored bottom-center of the
    // parent to top-center of the child.
    expect(layout.connections).toHaveLength(3)
    const rootToLeft = layout.connections.find((c) => c.toNodeId === 'left')
    if (!rootToLeft) throw new Error('missing root→left connection')
    expect(rootToLeft.fromX).toBe(root.x + 28)
    expect(rootToLeft.fromY).toBe(root.y + 56)
    expect(rootToLeft.toX).toBe(left.x + 28)
    expect(rootToLeft.toY).toBe(left.y)
    expect(rootToLeft.isActive).toBe(true)
  })

  it('returns the empty-tree placeholder dimensions', () => {
    const layout = layoutDisplayTree([], new Map(), LAYOUT_CONFIG)
    expect(layout.nodes).toEqual([])
    expect(layout.connections).toEqual([])
    expect(layout.dimensions).toEqual({ width: 200, height: 200 })
  })

  it('keeps every built node exactly once in the layout (wide fan-out)', () => {
    const messages: Message[] = [makeMessage({ id: 'root', sender: 'user', timestamp: ts(0) })]
    for (let i = 0; i < 120; i += 1) {
      messages.push(
        makeMessage({ id: `fan${i}`, sender: 'assistant', timestamp: ts(i + 1), parent_message_id: 'root' }),
      )
    }
    const nodes = buildNodes(messages)
    const build = buildDisplayTree(nodes, 'fan0', BUILD_CONFIG)
    const layout = layoutDisplayTree(build.tree, build.subtreeWidths, LAYOUT_CONFIG)

    expect(layout.nodes).toHaveLength(121)
    expect(new Set(layout.nodes.map((n) => n.node.id)).size).toBe(121)
    expect(flatten(build.tree)).toHaveLength(121)
    // Root spans the fan: 120 leaves + 119 gaps.
    expect(build.subtreeWidths.get('root')).toBe(120 * 56 + 119 * 16)
  })
})
