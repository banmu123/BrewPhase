import { describe, expect, it } from 'vitest'
import {
  arrangeGroupsWithPinned,
  GROUP_COLUMNS,
  type ArrangeNode
} from '@shared/domain/canvas-arrange'
import { intersects } from '@shared/domain/placement'

function node(id: string, recordId: string, x = 0, y = 0, width = 220, height = 170): ArrangeNode {
  return { id, recordId, width, height, positionX: x, positionY: y }
}

function rectOf(item: ArrangeResultLike, node: ArrangeNode) {
  return { x: item.x, y: item.y, width: node.width, height: node.height }
}

type ArrangeResultLike = { id: string; x: number; y: number }

describe('arrangeGroupsWithPinned（C4 静态矩形避让）', () => {
  it('默认跳过 pinned 节点并精确统计 skippedPinnedIds，pinned 坐标不变', () => {
    const nodes = [
      node('n-a', 'r-a', 0, 0),
      node('n-b', 'r-b', 100, 0),
      node('n-c', 'r-c', 200, 0),
      node('n-d', 'r-d', 300, 0)
    ]
    const params = {
      nodes,
      groups: [{ recordIds: ['r-a', 'r-b', 'r-c', 'r-d'] }],
      pinnedIds: ['n-a']
    }
    const plan = arrangeGroupsWithPinned(params)
    expect(plan.skippedPinnedIds).toEqual(['n-a'])
    expect(plan.results.map((item) => item.id)).toEqual(['n-b', 'n-c', 'n-d'])
    expect(plan.layoutError).toBeNull()
    expect(plan.results.length).toBe(GROUP_COLUMNS)
    expect(plan.staticRects.some((rect) => rect.x === 0 && rect.y === 0 && rect.width === 220 && rect.height === 170)).toBe(true)
    for (const item of plan.results) {
      const rect = rectOf(item, nodes.find((candidate) => candidate.id === item.id)!)
      expect(rect.x).toBeGreaterThanOrEqual(220)
      expect(plan.staticRects.every((staticRect) => !intersects(rect, staticRect))).toBe(true)
    }
    // 确定性
    expect(plan.results).toEqual(arrangeGroupsWithPinned(params).results)
  })

  it('pinned 位于画布中央时，自动节点整体避开该矩形', () => {
    const nodes = [node('p', 'rp', 400, 300, 300, 260), node('a', 'ra'), node('b', 'rb')]
    const plan = arrangeGroupsWithPinned({ nodes, groups: [{ recordIds: ['ra', 'rb'] }], pinnedIds: ['p'] })
    expect(plan.skippedPinnedIds).toEqual([])
    expect(plan.layoutError).toBeNull()
    const pinnedRect = { x: 400, y: 300, width: 300, height: 260 }
    for (const item of plan.results) {
      expect(intersects(rectOf(item, nodes.find((n) => n.id === item.id)!), pinnedRect)).toBe(false)
    }
  })

  it('全部节点 pinned：结果为空、skippedPinnedIds 覆盖全部请求成员、零布局', () => {
    const nodes = [node('a', 'ra', 10, 20), node('b', 'rb', 30, 40)]
    const plan = arrangeGroupsWithPinned({
      nodes,
      groups: [{ recordIds: ['ra', 'rb'] }],
      pinnedIds: ['a', 'b']
    })
    expect(plan.results).toEqual([])
    expect(plan.skippedPinnedIds).toEqual(['a', 'b'])
    expect(plan.layoutError).toBeNull()
  })

  it('overridePinned=true：固定节点重新参与布局且 skippedPinnedIds 为空', () => {
    const nodes = [node('a', 'ra', 10, 20), node('b', 'rb', 30, 40)]
    const plan = arrangeGroupsWithPinned({
      nodes,
      groups: [{ recordIds: ['ra', 'rb'] }],
      pinnedIds: ['a'],
      overridePinned: true
    })
    expect(plan.skippedPinnedIds).toEqual([])
    expect(plan.results.map((item) => item.id)).toEqual(['a', 'b'])
    expect(plan.layoutError).toBeNull()
  })

  it('skippedPinnedIds 只统计请求实际点名的固定节点，不含未入组固定节点', () => {
    const nodes = [node('a', 'ra', 0, 0), node('b', 'rb', 10, 10), node('p', 'rp', 500, 500)]
    const plan = arrangeGroupsWithPinned({
      nodes,
      groups: [{ recordIds: ['ra'] }],
      pinnedIds: ['a', 'p']
    })
    expect(plan.skippedPinnedIds).toEqual(['a'])
    expect(plan.results).toEqual([])
  })
})
