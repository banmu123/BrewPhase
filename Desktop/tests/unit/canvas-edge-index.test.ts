import { describe, expect, it } from 'vitest'
import type { CanvasEdge } from '../../src/shared/contracts'
import { affectedEdgeIds, buildEdgeIndex } from '../../src/renderer/src/features/canvas/canvas-edge-index'

function edge(id: string, from: string, to: string): CanvasEdge {
  return {
    id,
    canvasID: 'canvas-1',
    fromNodeID: from,
    toNodeID: to,
    relationshipType: 'related',
    createdAt: 0,
    updatedAt: 0
  }
}

describe('buildEdgeIndex（§3.1 / §24.3）', () => {
  it('基础索引：byNode / byEdge / validEdgeIds 正确', () => {
    const index = buildEdgeIndex(
      [edge('e1', 'a', 'b'), edge('e2', 'b', 'c')],
      new Set(['a', 'b', 'c'])
    )
    expect([...index.byNode.get('b')!].sort()).toEqual(['e1', 'e2'])
    expect(index.byEdge.get('e1')).toEqual({ fromNodeId: 'a', toNodeId: 'b' })
    expect([...index.validEdgeIds].sort()).toEqual(['e1', 'e2'])
  })

  it('悬空边被过滤：端点不在 nodeIds 中则不进入 validEdgeIds', () => {
    const index = buildEdgeIndex([edge('e1', 'a', 'ghost')], new Set(['a']))
    expect(index.validEdgeIds.size).toBe(0)
    expect(index.byNode.has('ghost')).toBe(false)
  })

  it('不变量：Σ|byNode| = 2 × validEdgeIds，且 byNode 每项端点一致', () => {
    const edges = [edge('e1', 'a', 'b'), edge('e2', 'b', 'c'), edge('e3', 'c', 'a'), edge('e4', 'a', 'a')]
    const index = buildEdgeIndex(edges, new Set(['a', 'b', 'c']))
    let total = 0
    for (const [nodeId, edgeIds] of index.byNode) {
      for (const edgeId of edgeIds) {
        const endpoints = index.byEdge.get(edgeId)!
        expect(endpoints.fromNodeId === nodeId || endpoints.toNodeId === nodeId).toBe(true)
        total += 1
      }
    }
    expect(total).toBe(2 * index.validEdgeIds.size)
  })

  it('affectedEdgeIds：单节点移动只影响相邻边', () => {
    const index = buildEdgeIndex(
      [edge('e1', 'a', 'b'), edge('e2', 'b', 'c'), edge('e3', 'd', 'e')],
      new Set(['a', 'b', 'c', 'd', 'e'])
    )
    expect([...affectedEdgeIds(index, ['b'])].sort()).toEqual(['e1', 'e2'])
    expect(affectedEdgeIds(index, ['d'])).toEqual(new Set(['e3']))
    expect(affectedEdgeIds(index, ['ghost'])).toEqual(new Set())
  })
})
