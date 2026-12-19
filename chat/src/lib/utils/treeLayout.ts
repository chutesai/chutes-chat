/**
 * Pure tree-view build + layout walks.
 *
 * Both walks use explicit stacks instead of recursion: a linear chat's tree
 * depth equals its message count, and one-frame-per-level recursion blows
 * V8's ~10-13k-frame call stack on long chats.
 */

import type { MessageNode } from './messageGraph'
import { compareByTimestamp, getActivePath } from './messageGraph'

/** A display-tree node (decrypted content plus layout bookkeeping). */
export interface DecryptedTreeNode {
  id: string
  sender: 'user' | 'assistant'
  model?: string
  timestamp: string
  is_on_active_path: boolean
  content: string
  /** False while the metadata-first load hasn't hydrated this node's body. */
  contentLoaded?: boolean
  children: DecryptedTreeNode[]
  depth: number
  siblingIndex: number
  totalSiblings: number
}

export interface TreeBuildConfig {
  nodeSize: number
  hGap: number
}

export interface TreeBuildResult {
  tree: DecryptedTreeNode[]
  treeNodeMap: Map<string, DecryptedTreeNode>
  subtreeWidths: Map<string, number>
}

/**
 * Build the display tree (plus per-id lookup map and subtree widths) from
 * the graph store's node map in a single pass. Roots and each node's
 * children are sorted ascending by timestamp; subtree width is
 * max(nodeSize, sum(child widths) + gaps).
 */
export function buildDisplayTree(
  graphNodes: Map<string, MessageNode>,
  activeLeafId: string | null,
  config: TreeBuildConfig,
): TreeBuildResult {
  const treeNodeMap = new Map<string, DecryptedTreeNode>()
  const subtreeWidths = new Map<string, number>()
  const tree: DecryptedTreeNode[] = []

  if (graphNodes.size === 0) return { tree, treeNodeMap, subtreeWidths }

  const { nodeSize, hGap } = config
  const activePathSet = new Set(getActivePath(graphNodes, activeLeafId))

  const sortIdsByTimestamp = (ids: string[]) =>
    [...ids].sort((a, b) => compareByTimestamp(graphNodes, a, b))

  const createBuilt = (graphNode: MessageNode, depth: number, siblingIndex: number): DecryptedTreeNode => {
    const msg = graphNode.message
    const built: DecryptedTreeNode = {
      id: msg.id,
      sender: msg.sender,
      model: msg.model,
      timestamp: msg.timestamp,
      is_on_active_path: activePathSet.has(msg.id),
      // Keep the raw (possibly empty) content: the render layer tells
      // "still hydrating" (contentLoaded === false) apart from a failed load.
      content: msg.content || '',
      contentLoaded: graphNode.contentLoaded,
      children: [],
      depth,
      siblingIndex,
      totalSiblings: 0,
    }
    treeNodeMap.set(built.id, built)
    return built
  }

  // Post-order over an explicit stack. `expanded: false` frames expand a
  // node's sorted children (each appended to the parent's `children` in
  // order); `expanded: true` frames run after the whole subtree and fix up
  // sibling counts and the subtree width bottom-up.
  type Frame = { graphNode: MessageNode; built: DecryptedTreeNode; expanded: boolean }
  const stack: Frame[] = []

  const append = (graphNode: MessageNode, target: DecryptedTreeNode[], depth: number) => {
    const built = createBuilt(graphNode, depth, target.length)
    target.push(built)
    stack.push({ graphNode, built, expanded: false })
  }

  const rootIds: string[] = []
  for (const node of graphNodes.values()) {
    if (!node.parentId || !graphNodes.has(node.parentId)) rootIds.push(node.id)
  }
  for (const rid of sortIdsByTimestamp(rootIds)) {
    const node = graphNodes.get(rid)
    if (node) append(node, tree, 0)
  }

  while (stack.length > 0) {
    const frame = stack.pop() as Frame
    if (!frame.expanded) {
      stack.push({ graphNode: frame.graphNode, built: frame.built, expanded: true })
      for (const cid of sortIdsByTimestamp(frame.graphNode.childIds)) {
        const child = graphNodes.get(cid)
        if (child) append(child, frame.built.children, frame.built.depth + 1)
      }
      continue
    }

    const { built } = frame
    const children = built.children
    for (let i = 0; i < children.length; i += 1) {
      children[i].totalSiblings = children.length
      children[i].siblingIndex = i
    }

    let width: number
    if (children.length === 0) {
      width = nodeSize
    } else {
      let total = 0
      for (const c of children) total += subtreeWidths.get(c.id) ?? nodeSize
      width = Math.max(nodeSize, total + (children.length - 1) * hGap)
    }
    subtreeWidths.set(built.id, width)
  }

  for (let i = 0; i < tree.length; i += 1) {
    tree[i].totalSiblings = tree.length
    tree[i].siblingIndex = i
  }

  return { tree, treeNodeMap, subtreeWidths }
}

export interface PositionedTreeNode {
  node: DecryptedTreeNode
  x: number
  y: number
}

export interface TreeConnection {
  fromX: number
  fromY: number
  toX: number
  toY: number
  isActive: boolean
  toNodeId: string
}

export interface TreeLayoutConfig {
  nodeSize: number
  hGap: number
  vSpacing: number
  padding: number
}

export interface TreeLayoutResult {
  nodes: PositionedTreeNode[]
  connections: TreeConnection[]
  dimensions: { width: number; height: number }
}

/**
 * Top-down position assignment: each node is centered over its children,
 * siblings are packed left-to-right using the precomputed subtree widths,
 * and the result is normalized so the tree starts at (padding, padding).
 */
export function layoutDisplayTree(
  tree: DecryptedTreeNode[],
  subtreeWidths: Map<string, number>,
  config: TreeLayoutConfig,
): TreeLayoutResult {
  const { nodeSize, hGap, vSpacing, padding } = config
  const nodePositions: PositionedTreeNode[] = []
  const connectionLines: TreeConnection[] = []

  if (tree.length === 0) {
    return { nodes: [], connections: [], dimensions: { width: 200, height: 200 } }
  }

  // Pre-order over an explicit stack; sibling frames are pushed in reverse
  // so they pop left-to-right (`nodes` keeps DFS pre-order).
  type Frame = {
    node: DecryptedTreeNode
    centerX: number
    y: number
    parentPos?: { x: number; y: number }
  }
  const stack: Frame[] = []

  const rootWidths = tree.map((root) => subtreeWidths.get(root.id) || nodeSize)
  const totalRootWidth =
    rootWidths.reduce((sum, w) => sum + w, 0) + (tree.length - 1) * hGap
  let rootStartX = -totalRootWidth / 2
  const rootFrames: Frame[] = tree.map((root, idx) => {
    const rootWidth = rootWidths[idx]
    const frame: Frame = { node: root, centerX: rootStartX + rootWidth / 2, y: 0 }
    rootStartX += rootWidth + hGap
    return frame
  })
  for (let i = rootFrames.length - 1; i >= 0; i -= 1) stack.push(rootFrames[i])

  while (stack.length > 0) {
    const { node, centerX, y, parentPos } = stack.pop() as Frame
    const x = centerX - nodeSize / 2
    nodePositions.push({ node, x, y })

    if (parentPos) {
      connectionLines.push({
        fromX: parentPos.x + nodeSize / 2,
        fromY: parentPos.y + nodeSize,
        toX: centerX,
        toY: y,
        isActive: node.is_on_active_path,
        toNodeId: node.id,
      })
    }

    if (node.children.length > 0) {
      const childWidths = node.children.map(
        (child) => subtreeWidths.get(child.id) || nodeSize,
      )
      const totalChildWidth = childWidths.reduce((sum, w) => sum + w, 0)
      const gaps = (node.children.length - 1) * hGap
      const totalWidth = totalChildWidth + gaps

      let childStartX = centerX - totalWidth / 2
      const childFrames: Frame[] = node.children.map((child, idx) => {
        const childWidth = childWidths[idx]
        const frame: Frame = {
          node: child,
          centerX: childStartX + childWidth / 2,
          y: y + vSpacing,
          parentPos: { x, y },
        }
        childStartX += childWidth + hGap
        return frame
      })
      for (let i = childFrames.length - 1; i >= 0; i -= 1) stack.push(childFrames[i])
    }
  }

  // Calculate bounds
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  nodePositions.forEach(({ x, y }) => {
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x + nodeSize)
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y + nodeSize)
  })

  // Normalize positions so the tree starts at (padding, padding)
  const offsetX = padding - minX
  const offsetY = padding - minY

  nodePositions.forEach((pos) => {
    pos.x += offsetX
    pos.y += offsetY
  })

  connectionLines.forEach((conn) => {
    conn.fromX += offsetX
    conn.fromY += offsetY
    conn.toX += offsetX
    conn.toY += offsetY
  })

  return {
    nodes: nodePositions,
    connections: connectionLines,
    dimensions: {
      width: maxX - minX + padding * 2,
      height: maxY - minY + padding * 2,
    },
  }
}
