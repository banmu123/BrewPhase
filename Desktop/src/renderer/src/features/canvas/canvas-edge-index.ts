import type { CanvasEdge } from '@shared/contracts'

/**
 * CanvasEdge 邻接索引（§24.1 / §3.1 / §14）。
 *
 * Phase 2 仅处理 `canvas_edges`（无向知识关联边）；Journey 有向关系
 * 不进入本索引（§24.3）。索引为推导式：每次输入变化整体重建，
 * 不维护可变增量，因此不存在「漏增删」导致的陈旧索引。
 */

export type EdgeIndex = {
  /** nodeId → 关联 edgeId 集合 */
  byNode: Map<string, Set<string>>
  /** edgeId → 两端 nodeId（O(1) 反查） */
  byEdge: Map<string, { fromNodeId: string; toNodeId: string }>
  /** 仅含两端节点都存在的有效边 */
  validEdgeIds: Set<string>
}

export function buildEdgeIndex(
  edges: readonly CanvasEdge[],
  nodeIds: ReadonlySet<string>
): EdgeIndex {
  const byNode = new Map<string, Set<string>>()
  const byEdge = new Map<string, { fromNodeId: string; toNodeId: string }>()
  const validEdgeIds = new Set<string>()

  for (const edge of edges) {
    byEdge.set(edge.id, { fromNodeId: edge.fromNodeID, toNodeId: edge.toNodeID })
    // 同一节点自环在几何内核中恒返回 null（§19.5 / §24.7）：不进入有效边集合，
    // 保证「每条有效边在两个端点的 byNode 各出现一次」的索引不变量。
    if (edge.fromNodeID === edge.toNodeID) continue
    const fromKnown = nodeIds.has(edge.fromNodeID)
    const toKnown = nodeIds.has(edge.toNodeID)
    if (!fromKnown || !toKnown) continue
    validEdgeIds.add(edge.id)
    for (const nodeId of [edge.fromNodeID, edge.toNodeID]) {
      let set = byNode.get(nodeId)
      if (!set) {
        set = new Set<string>()
        byNode.set(nodeId, set)
      }
      set.add(edge.id)
    }
  }

  return { byNode, byEdge, validEdgeIds }
}

/** 节点变化时受影响的边：与任一变动节点相邻的全部有效边。 */
export function affectedEdgeIds(index: EdgeIndex, changedNodeIds: Iterable<string>): Set<string> {
  const affected = new Set<string>()
  for (const nodeId of changedNodeIds) {
    const edges = index.byNode.get(nodeId)
    if (!edges) continue
    for (const edgeId of edges) affected.add(edgeId)
  }
  return affected
}
