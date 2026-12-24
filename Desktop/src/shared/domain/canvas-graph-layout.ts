import { arrangeGroupsWithPinned, type ArrangeGroup, type ArrangeNode, type ArrangeResult } from './canvas-arrange'
import type { Rect } from './placement'
import type { CanvasLayoutMode } from './canvas-layout-plan'

/**
 * Phase 3 Batch 4：Canvas 图布局规划（纯函数，不写库、不读时间）。
 *
 * 统一复用 Batch 3 的 `arrangeGroupsWithPinned`（pinned 跳过 + 真实矩形静态避让 +
 * `nextNodeOrigin` + `validateArrangeLayout`），不另起一套 pinned 判断：
 *
 * - `tidy`（自动整理）：以当前视觉阅读顺序（行带 → x → id）紧凑排布未固定节点，
 *   尽量保持原有阅读次序，仅做局部整理；
 * - `restore`（恢复自动布局）：按真实 `canvas_edges` 的连通分量与度数/BFS 顺序
 *   重排默认布局，使相连记录聚簇；默认仍保留 pinned，且不包含 Journey。
 *
 * 两者都按稳定 ID 排序，相同输入必然得到相同输出。
 */

export type CanvasGraphNode = {
  id: string
  recordId: string
  positionX: number
  positionY: number
  width: number
  height: number
  isPositionManual: boolean
}

export type CanvasGraphEdge = {
  fromNodeId: string
  toNodeId: string
}

export type CanvasGraphLayoutInput = {
  mode: CanvasLayoutMode
  nodes: readonly CanvasGraphNode[]
  edges: readonly CanvasGraphEdge[]
  occupied: readonly Rect[]
  pinnedIds?: readonly string[]
  overridePinned?: boolean
  anchor?: { x: number; y: number }
}

export type CanvasGraphLayoutOutput = {
  results: ArrangeResult[]
  skippedPinnedIds: string[]
  staticRects: Rect[]
  layoutError: string | null
}

function validRect(rect: Rect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  )
}

/** 当前视觉阅读顺序：行带（40px）→ x → id，稳定且不受亚像素抖动影响。 */
function tidyOrder(nodes: readonly CanvasGraphNode[]): string[] {
  return [...nodes]
    .sort((a, b) => {
      const rowA = Math.round(a.positionY / 40)
      const rowB = Math.round(b.positionY / 40)
      if (rowA !== rowB) return rowA - rowB
      if (a.positionX !== b.positionX) return a.positionX - b.positionX
      return a.id.localeCompare(b.id)
    })
    .map((node) => node.recordId)
}

/** 真实图关系顺序：Union-Find 连通分量 → 分量内按度数/BFS → 孤立节点按 id。 */
function graphOrder(nodes: readonly CanvasGraphNode[], edges: readonly CanvasGraphEdge[]): string[] {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const ids = [...byId.keys()].sort((a, b) => a.localeCompare(b))
  const parent = new Map(ids.map((id) => [id, id]))
  const find = (id: string): string => {
    let root = id
    while (parent.get(root) !== root) root = parent.get(root)!
    let cursor = id
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor)!
      parent.set(cursor, root)
      cursor = next
    }
    return root
  }
  const union = (a: string, b: string): void => {
    const rootA = find(a)
    const rootB = find(b)
    if (rootA !== rootB) parent.set(rootB, rootA)
  }

  const neighbors = new Map<string, Set<string>>(ids.map((id) => [id, new Set<string>()]))
  for (const edge of edges) {
    if (!byId.has(edge.fromNodeId) || !byId.has(edge.toNodeId) || edge.fromNodeId === edge.toNodeId) {
      continue
    }
    neighbors.get(edge.fromNodeId)!.add(edge.toNodeId)
    neighbors.get(edge.toNodeId)!.add(edge.fromNodeId)
    union(edge.fromNodeId, edge.toNodeId)
  }

  const degreeOf = (id: string): number => neighbors.get(id)!.size
  const compareNodes = (a: string, b: string): number => {
    const degreeDiff = degreeOf(b) - degreeOf(a)
    return degreeDiff !== 0 ? degreeDiff : a.localeCompare(b)
  }

  const components = new Map<string, string[]>()
  for (const id of ids) {
    const root = find(id)
    const list = components.get(root) ?? []
    list.push(id)
    components.set(root, list)
  }
  const sortedRoots = [...components.keys()].sort((a, b) =>
    (components.get(a)![0] ?? '').localeCompare(components.get(b)![0] ?? '')
  )

  const ordered: string[] = []
  for (const root of sortedRoots) {
    const members = components.get(root)!.sort(compareNodes)
    const visited = new Set<string>()
    const queue: string[] = []
    // 分量起点：度数最高、id 最小；每个连通分量独立 BFS，不跨分量连线。
    const seed = members[0]
    queue.push(seed)
    visited.add(seed)
    while (queue.length > 0) {
      const current = queue.shift()!
      ordered.push(current)
      const sortedNeighbors = [...neighbors.get(current)!].filter((id) => !visited.has(id)).sort(compareNodes)
      for (const next of sortedNeighbors) {
        visited.add(next)
        queue.push(next)
      }
    }
    for (const member of members) {
      if (!visited.has(member)) {
        visited.add(member)
        ordered.push(member)
      }
    }
  }
  return ordered.map((id) => byId.get(id)!.recordId)
}

export function buildCanvasGraphLayout(input: CanvasGraphLayoutInput): CanvasGraphLayoutOutput {
  const nodes: ArrangeNode[] = input.nodes.map((node) => ({
    id: node.id,
    recordId: node.recordId,
    width: node.width,
    height: node.height,
    positionX: node.positionX,
    positionY: node.positionY
  }))
  const occupied: Rect[] = [...input.occupied]

  for (const node of nodes) {
    if (!validRect({ x: node.positionX, y: node.positionY, width: node.width, height: node.height })) {
      return {
        results: [],
        skippedPinnedIds: [],
        staticRects: occupied,
        layoutError: `invalid node geometry: ${node.id}`
      }
    }
  }
  for (const rect of occupied) {
    if (!validRect(rect)) {
      return { results: [], skippedPinnedIds: [], staticRects: occupied, layoutError: 'invalid static obstacle geometry' }
    }
  }

  const recordIds =
    input.mode === 'restore'
      ? graphOrder(input.nodes, input.edges)
      : tidyOrder(input.nodes)
  const groups: ArrangeGroup[] = [{ label: 'canvas', recordIds }]
  const anchor =
    input.anchor ??
    (input.mode === 'tidy' && input.nodes.length > 0
      ? {
          x: Math.min(...input.nodes.map((node) => node.positionX)),
          y: Math.min(...input.nodes.map((node) => node.positionY))
        }
      : { x: 0, y: 0 })

  return arrangeGroupsWithPinned({
    nodes,
    groups,
    occupied,
    anchor,
    pinnedIds: input.pinnedIds,
    overridePinned: input.overridePinned
  })
}
