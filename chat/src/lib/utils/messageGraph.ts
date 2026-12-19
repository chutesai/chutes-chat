/**
 * Pure message-graph utility functions.
 *
 * These operate on a `Map<string, MessageNode>` and never touch React state,
 * the DOM, or the network. They are used by the zustand store and by
 * selectors. Every sibling is a real branch and every node takes part in
 * leaf resolution.
 */

import type { Message } from '@/lib/types'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type NodeStatus = 'stored' | 'pending' | 'streaming' | 'failed'

export interface MessageNode {
  id: string
  parentId: string | null
  childIds: string[]
  message: Message
  status: NodeStatus
  /**
   * When false, the message body has not been fetched/decrypted yet (the
   * metadata-first tree load). Absent / true means the content is loaded.
   */
  contentLoaded?: boolean
}

export interface NodeInsertInput {
  message: Message
  parentId: string | null
  status: NodeStatus
  contentLoaded?: boolean
}

interface GraphData {
  nodes: Map<string, MessageNode>
}

// ---------------------------------------------------------------------------
// Build graph from a flat message array
// ---------------------------------------------------------------------------

/**
 * Convert a flat array of decrypted messages into a node map with
 * parent/child links. A message whose `parent_message_id` isn't in the array
 * becomes a root (its `message.parent_message_id` is preserved so it can be
 * reconnected when the parent arrives). Cycles are prevented server-side.
 */
export function buildGraphFromMessages(messages: Message[]): GraphData {
  const nodes = new Map<string, MessageNode>()

  for (const msg of messages) {
    nodes.set(msg.id, {
      id: msg.id,
      parentId: msg.parent_message_id ?? null,
      childIds: [],
      message: msg,
      status: 'stored',
    })
  }

  for (const node of nodes.values()) {
    if (node.parentId && nodes.has(node.parentId)) {
      const parent = nodes.get(node.parentId)!
      if (!parent.childIds.includes(node.id)) parent.childIds.push(node.id)
    } else if (node.parentId && !nodes.has(node.parentId)) {
      if (process.env.NODE_ENV !== 'production') {
        console.warn('buildGraphFromMessages: orphaning node', node.id, '— parent', node.parentId, 'not in graph')
      }
      // Null the graph-level parentId so traversal treats this as a root,
      // but keep `message.parent_message_id` for later reconnection.
      node.parentId = null
    }
  }

  return { nodes }
}

// ---------------------------------------------------------------------------
// Traversal helpers
// ---------------------------------------------------------------------------

/** Walk from `leafId` up to the root; IDs in root→leaf order. */
export function getActivePath(nodes: Map<string, MessageNode>, leafId: string | null): string[] {
  if (!leafId || !nodes.has(leafId)) return []
  const path: string[] = []
  const visited = new Set<string>()
  let current = leafId

  while (current) {
    if (visited.has(current)) break
    visited.add(current)
    const node = nodes.get(current)
    if (!node) break
    path.push(current)
    if (!node.parentId) break
    current = node.parentId
  }

  path.reverse()
  return path
}

/** All messages on the active branch in root-to-leaf order. */
export function getActiveMessages(nodes: Map<string, MessageNode>, leafId: string | null): Message[] {
  return getActivePath(nodes, leafId)
    .map((id) => nodes.get(id)?.message)
    .filter((m): m is Message => !!m)
}

/** All sibling IDs (including the node itself) sharing the same parent, oldest first. */
export function getSiblingIds(nodes: Map<string, MessageNode>, nodeId: string): string[] {
  const node = nodes.get(nodeId)
  if (!node) return []

  let ids: string[]
  if (!node.parentId) {
    ids = []
    for (const n of nodes.values()) {
      if (!n.parentId || !nodes.has(n.parentId)) ids.push(n.id)
    }
  } else {
    const parent = nodes.get(node.parentId)
    ids = parent ? parent.childIds.filter((id) => nodes.has(id)) : [nodeId]
  }

  ids.sort((a, b) => compareByTimestamp(nodes, a, b))
  return ids
}

// `new Date(...).getTime()` per comparison dominates sort cost on large
// sibling fan-outs; timestamp strings are bounded by message count, so an
// uncapped memo is safe.
const timestampEpochCache = new Map<string, number>()

/** Memoized `new Date(timestamp).getTime()`. NaN (unparseable) is cached too. */
export function getTimestampEpoch(timestamp: string): number {
  let epoch = timestampEpochCache.get(timestamp)
  if (epoch === undefined) {
    epoch = new Date(timestamp).getTime()
    timestampEpochCache.set(timestamp, epoch)
  }
  return epoch
}

/**
 * Ascending by timestamp (oldest first). Unparseable timestamps sort after
 * valid ones; ties break by lexicographic id.
 */
export function compareByTimestamp(nodes: Map<string, MessageNode>, a: string, b: string): number {
  const na = nodes.get(a)
  const nb = nodes.get(b)
  if (!na && !nb) return a.localeCompare(b)
  if (!na) return 1
  if (!nb) return -1
  const ta = getTimestampEpoch(na.message.timestamp)
  const tb = getTimestampEpoch(nb.message.timestamp)
  const taValid = !isNaN(ta)
  const tbValid = !isNaN(tb)
  if (!taValid && !tbValid) return a.localeCompare(b)
  if (!taValid) return 1
  if (!tbValid) return -1
  if (ta !== tb) return ta - tb
  return a.localeCompare(b)
}

/**
 * The newest leaf reachable from `nodeId` (descending into the newest child
 * at each level), or null when `nodeId` isn't in the graph.
 *
 * Iterative so a 5–10k-message linear chat doesn't blow the call stack.
 */
export function findNewestLeaf(nodes: Map<string, MessageNode>, nodeId: string): string | null {
  if (!nodes.has(nodeId)) return null
  const visited = new Set<string>()
  let current = nodeId
  while (true) {
    visited.add(current)
    const node = nodes.get(current)
    if (!node) return current
    const children = node.childIds.filter((cid) => nodes.has(cid) && !visited.has(cid))
    if (children.length === 0) return current
    children.sort((a, b) => compareByTimestamp(nodes, a, b))
    current = children[children.length - 1]
  }
}

/** Whether `nodeId` has at least one loaded child. */
export function hasLoadedDescendant(nodes: Map<string, MessageNode>, nodeId: string): boolean {
  const node = nodes.get(nodeId)
  return !!node && node.childIds.some((cid) => nodes.has(cid))
}

/** The newest leaf at or below `nodeId`; `nodeId` itself when it isn't loaded. */
export function findLeaf(nodes: Map<string, MessageNode>, nodeId: string): string {
  return findNewestLeaf(nodes, nodeId) ?? nodeId
}

/** The newest leaf of the newest root, or null for an empty graph. */
export function findNewestRootLeaf(nodes: Map<string, MessageNode>): string | null {
  const roots = [...nodes.values()]
    .filter((n) => !n.parentId || !nodes.has(n.parentId))
    .map((n) => n.id)
    .sort((a, b) => compareByTimestamp(nodes, b, a))
  for (const rootId of roots) {
    const leaf = findNewestLeaf(nodes, rootId)
    if (leaf) return leaf
  }
  return null
}

export function appendNodes(
  currentNodes: Map<string, MessageNode>,
  entries: NodeInsertInput[],
): { nodes: Map<string, MessageNode>; insertedIds: string[] } {
  if (entries.length === 0) return { nodes: currentNodes, insertedIds: [] }

  const nodes = new Map(currentNodes)
  const insertedIds: string[] = []
  const pendingEntries: NodeInsertInput[] = []

  for (const entry of entries) {
    if (nodes.has(entry.message.id)) {
      if (process.env.NODE_ENV !== 'production') {
        console.warn(`addNode: duplicate ID "${entry.message.id}" — skipping`)
      }
      continue
    }
    insertedIds.push(entry.message.id)
    pendingEntries.push(entry)
    nodes.set(entry.message.id, {
      id: entry.message.id,
      parentId: null,
      childIds: [],
      message: entry.message,
      status: entry.status,
      contentLoaded: entry.contentLoaded,
    })
  }

  for (const entry of pendingEntries) {
    let resolvedParentId = entry.parentId
    if (resolvedParentId && !nodes.has(resolvedParentId)) {
      if (process.env.NODE_ENV !== 'production') {
        console.warn(`addNode: parentId "${resolvedParentId}" not found — treating as root`)
      }
      // Null only the graph-level parentId; `message.parent_message_id`
      // keeps the real server-side parent for reroll parent resolution and
      // later reconnection.
      resolvedParentId = null
    }
    const existing = nodes.get(entry.message.id)
    if (!existing) continue
    nodes.set(entry.message.id, {
      ...existing,
      parentId: resolvedParentId,
      message: entry.message,
      status: entry.status,
      contentLoaded: entry.contentLoaded ?? existing.contentLoaded,
    })
  }

  for (const id of insertedIds) {
    const node = nodes.get(id)
    if (!node?.parentId) continue
    const parent = nodes.get(node.parentId)
    if (!parent || parent.childIds.includes(id)) continue
    nodes.set(node.parentId, { ...parent, childIds: [...parent.childIds, id] })
  }

  // A parent can arrive after its child (full-tree metadata is additive):
  // reconnect every root that preserved a server-side parent id once that
  // parent is present.
  for (const snapshot of nodes.values()) {
    const desiredParentId = snapshot.message.parent_message_id
    if (snapshot.parentId || !desiredParentId || desiredParentId === snapshot.id) continue
    if (!nodes.has(desiredParentId)) continue

    let cursor: string | null = desiredParentId
    let createsCycle = false
    const visited = new Set<string>()
    while (cursor) {
      if (cursor === snapshot.id) {
        createsCycle = true
        break
      }
      if (visited.has(cursor)) break
      visited.add(cursor)
      cursor = nodes.get(cursor)?.parentId ?? null
    }
    if (createsCycle) continue

    const node = nodes.get(snapshot.id)
    const parent = nodes.get(desiredParentId)
    if (!node || !parent) continue
    nodes.set(snapshot.id, { ...node, parentId: desiredParentId })
    if (!parent.childIds.includes(snapshot.id)) {
      nodes.set(desiredParentId, { ...parent, childIds: [...parent.childIds, snapshot.id] })
    }
  }

  return { nodes, insertedIds }
}

// ---------------------------------------------------------------------------
// Mutations (return new Maps – the store decides when to apply)
// ---------------------------------------------------------------------------

/** Remove a node (and optionally all descendants). Without cascade, children move up to the parent. */
export function removeNode(
  nodes: Map<string, MessageNode>,
  nodeId: string,
  cascade: boolean,
): Map<string, MessageNode> {
  const node = nodes.get(nodeId)
  if (!node) return nodes

  const next = new Map(nodes)
  const toRemove = new Set<string>([nodeId])

  if (cascade) {
    const stack = [nodeId]
    while (stack.length > 0) {
      const current = stack.pop()!
      toRemove.add(current)
      const n = next.get(current)
      if (n) {
        for (const childId of n.childIds) {
          if (!toRemove.has(childId)) stack.push(childId)
        }
      }
    }
  } else {
    for (const childId of node.childIds) {
      const child = next.get(childId)
      if (child) {
        next.set(childId, {
          ...child,
          parentId: node.parentId,
          message: { ...child.message, parent_message_id: node.parentId ?? undefined },
        })
        if (node.parentId) {
          const grandparent = next.get(node.parentId)
          if (grandparent && !grandparent.childIds.includes(childId)) {
            next.set(node.parentId, { ...grandparent, childIds: [...grandparent.childIds, childId] })
          }
        }
      }
    }
  }

  if (node.parentId) {
    const parent = next.get(node.parentId)
    if (parent) {
      next.set(node.parentId, { ...parent, childIds: parent.childIds.filter((cid) => cid !== nodeId) })
    }
  }

  for (const id of toRemove) next.delete(id)
  return next
}

/**
 * Order `ids` deepest first (ties: newest first), the order the server's
 * batch delete runs in, so each step re-parents onto a node that exists.
 */
export function orderDeepestFirst(nodes: Map<string, MessageNode>, ids: readonly string[]): string[] {
  const depthOf = (id: string): number => {
    let depth = 0
    const visited = new Set<string>()
    let cursor = nodes.get(id)?.parentId ?? null
    while (cursor && nodes.has(cursor) && !visited.has(cursor)) {
      visited.add(cursor)
      depth += 1
      cursor = nodes.get(cursor)?.parentId ?? null
    }
    return depth
  }
  const unique = Array.from(new Set(ids))
  const depth = new Map(unique.map((id) => [id, depthOf(id)]))
  return unique.sort((a, b) => (depth.get(b)! - depth.get(a)!) || compareByTimestamp(nodes, b, a))
}

/**
 * Remove several nodes, each as {@link removeNode} without cascade would
 * (children move up to the parent), in the given order, cloning once. Pass
 * the server's batch-delete order (deepest first). Ids not in the graph are
 * skipped.
 */
export function removeNodesReparenting(
  nodes: Map<string, MessageNode>,
  orderedIds: readonly string[],
): Map<string, MessageNode> {
  const next = new Map(nodes)
  for (const nodeId of orderedIds) {
    const node = next.get(nodeId)
    if (!node) continue
    const parent = node.parentId ? next.get(node.parentId) : undefined

    for (const childId of node.childIds) {
      const child = next.get(childId)
      if (!child) continue
      // A root whose parent isn't loaded still has one on the server; keep
      // pointing the child at it so appendNodes can reconnect it later.
      const serverParentId = node.parentId ?? node.message.parent_message_id ?? undefined
      next.set(childId, {
        ...child,
        parentId: node.parentId,
        message: { ...child.message, parent_message_id: serverParentId },
      })
    }

    if (node.parentId && parent) {
      const childIds = parent.childIds.filter((cid) => cid !== nodeId)
      for (const childId of node.childIds) {
        if (next.has(childId) && !childIds.includes(childId)) childIds.push(childId)
      }
      next.set(node.parentId, { ...parent, childIds })
    }

    next.delete(nodeId)
  }
  return next
}

/**
 * A new active leaf after a node deletion: the newest sibling's newest leaf,
 * then the parent's; for a root, the newest other root's.
 */
export function pickNewLeafAfterDelete(
  nodes: Map<string, MessageNode>,
  deletedNodeId: string,
  deletedNode: MessageNode,
): string | null {
  if (deletedNode.parentId) {
    const parent = nodes.get(deletedNode.parentId)
    if (parent) {
      const sortedSiblings = [...parent.childIds]
        .filter((cid) => cid !== deletedNodeId && nodes.has(cid))
        .sort((a, b) => compareByTimestamp(nodes, a, b))
      for (let i = sortedSiblings.length - 1; i >= 0; i -= 1) {
        const siblingLeaf = findNewestLeaf(nodes, sortedSiblings[i])
        if (siblingLeaf) return siblingLeaf
      }
    }
    return findNewestLeaf(nodes, deletedNode.parentId)
  }
  const roots = [...nodes.values()]
    .filter((n) => n.id !== deletedNodeId && (!n.parentId || !nodes.has(n.parentId)))
    .map((n) => n.id)
    .sort((a, b) => compareByTimestamp(nodes, a, b))
  for (let i = roots.length - 1; i >= 0; i -= 1) {
    const rootLeaf = findNewestLeaf(nodes, roots[i])
    if (rootLeaf) return rootLeaf
  }
  return null
}
