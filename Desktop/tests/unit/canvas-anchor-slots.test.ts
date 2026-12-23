import { describe, expect, it } from 'vitest'
import type { CanvasEdge } from '../../src/shared/contracts'
import { buildEdgeIndex, type EdgeIndex } from '../../src/renderer/src/features/canvas/canvas-edge-index'
import { buildAnchorSlots } from '../../src/renderer/src/features/canvas/canvas-anchor-slots'
import type { FormalNodeBox } from '../../src/shared/domain/canvas-edge-geometry'

function edge(id: string, from: string, to: string, relationshipType = 'related'): CanvasEdge {
  return {
    id,
    canvasID: 'canvas-1',
    fromNodeID: from,
    toNodeID: to,
    relationshipType,
    createdAt: 0,
    updatedAt: 0
  }
}

function hub(count: number, sideLength = 48): { edges: CanvasEdge[]; boxes: Map<string, FormalNodeBox> } {
  // hub 在左侧，叶子在右侧同一水平线：全部落在 hub.right / leaf.left
  const boxes = new Map<string, FormalNodeBox>([
    ['hub', { id: 'hub', positionX: 0, positionY: 0, width: sideLength, height: sideLength }]
  ])
  const edges: CanvasEdge[] = []
  for (let i = 0; i < count; i += 1) {
    const leafId = `leaf${i}`
    boxes.set(leafId, { id: leafId, positionX: 400, positionY: i * 4, width: sideLength, height: sideLength })
    edges.push(edge(`e${i}`, 'hub', leafId, `rel-${String(i).padStart(2, '0')}`))
  }
  return { edges, boxes }
}

function build(edges: CanvasEdge[], boxes: Map<string, FormalNodeBox>) {
  const nodeIds = new Set(boxes.keys())
  const edgeIndex: EdgeIndex = buildEdgeIndex(edges, nodeIds)
  return buildAnchorSlots({ edges, edgeIndex, nodeBoxes: boxes })
}

describe('buildAnchorSlots（§24.3，仅 CanvasEdge）', () => {
  it('单条边：两端独立分配，方向按四象限推导', () => {
    const boxes = new Map<string, FormalNodeBox>([
      ['a', { id: 'a', positionX: 0, positionY: 0, width: 240, height: 180 }],
      ['b', { id: 'b', positionX: 600, positionY: 300, width: 240, height: 180 }]
    ])
    const { slotMap, overflow } = build([edge('e1', 'a', 'b')], boxes)
    expect(overflow.total).toBe(0)
    const aSlots = slotMap.get('a')!.get('right')!
    const bSlots = slotMap.get('b')!.get('left')!
    expect(aSlots.get('e1')).toEqual({ index: 0, count: 1, side: 'right' })
    expect(bSlots.get('e1')).toEqual({ index: 0, count: 1, side: 'left' })
  })

  it('48×48 / 8 条同侧：原侧最多 5 条，其余 3 条换侧，无重合无越界', () => {
    const { edges, boxes } = hub(8)
    const { slotMap, overflow } = build(edges, boxes)
    expect(overflow.total).toBe(0)
    const bySide = slotMap.get('hub')!
    const right = bySide.get('right')!
    expect(right.size).toBe(5)
    for (const slot of right.values()) expect(slot.count).toBe(5)
    const overflowSides = ['bottom', 'left', 'top'].filter((side) => bySide.has(side as never))
    const overflowCount = overflowSides.reduce((sum, side) => sum + bySide.get(side as never)!.size, 0)
    expect(overflowCount).toBe(3)
    // 所有已分配锚点不越界（48×48 → [16,32]）
    for (const byEdge of bySide.values()) {
      for (const slot of byEdge.values()) {
        expect(slot.count).toBeLessThanOrEqual(5)
      }
    }
  })

  it('48×48 / 20 条：四侧合计容量 20 全部分配；21 条起计入 sideSaturated', () => {
    const { edges, boxes } = hub(20)
    const { slotMap, overflow } = build(edges, boxes)
    expect(overflow.total).toBe(0)
    let allocated = 0
    for (const slots of slotMap.get('hub')!.values()) {
      allocated += slots.size
      for (const slot of slots.values()) expect(slot.count).toBeLessThanOrEqual(5)
    }
    expect(allocated).toBe(20)

    const over = hub(21)
    const extra = build(over.edges, over.boxes)
    expect(extra.overflow.total).toBe(1)
    expect(extra.overflow.byReason.sideSaturated).toBe(1)
  })

  it('32×32 节点：usable=0，全部边不分配并计入 overflow', () => {
    const boxes = new Map<string, FormalNodeBox>([
      ['hub', { id: 'hub', positionX: 0, positionY: 0, width: 32, height: 32 }],
      ['leaf', { id: 'leaf', positionX: 400, positionY: 0, width: 240, height: 180 }]
    ])
    const { slotMap, overflow } = build([edge('e1', 'hub', 'leaf')], boxes)
    expect(overflow.total).toBe(1)
    expect(slotMap.get('hub')).toBeUndefined()
  })

  it('不同侧互不污染：同节点右 3 条 + 底 2 条 count 独立', () => {
    const boxes = new Map<string, FormalNodeBox>([
      ['hub', { id: 'hub', positionX: 0, positionY: 0, width: 240, height: 180 }],
      ['r1', { id: 'r1', positionX: 500, positionY: 0, width: 240, height: 180 }],
      ['r2', { id: 'r2', positionX: 500, positionY: 200, width: 240, height: 180 }],
      ['r3', { id: 'r3', positionX: 500, positionY: 400, width: 240, height: 180 }],
      ['b1', { id: 'b1', positionX: 0, positionY: 500, width: 240, height: 180 }],
      ['b2', { id: 'b2', positionX: 300, positionY: 500, width: 240, height: 180 }]
    ])
    const { slotMap } = build(
      [edge('r1', 'hub', 'r1'), edge('r2', 'hub', 'r2'), edge('r3', 'hub', 'r3'), edge('b1', 'hub', 'b1'), edge('b2', 'hub', 'b2')],
      boxes
    )
    expect(slotMap.get('hub')!.get('right')!.size).toBe(3)
    expect(slotMap.get('hub')!.get('bottom')!.size).toBe(2)
    for (const slot of slotMap.get('hub')!.get('right')!.values()) expect(slot.count).toBe(3)
    for (const slot of slotMap.get('hub')!.get('bottom')!.values()) expect(slot.count).toBe(2)
  })

  it('稳定排序：同输入重复构建结果一致；增删边后相关侧重排', () => {
    const first = hub(8)
    const firstRun = build(first.edges, first.boxes)
    const secondRun = build(first.edges, first.boxes)
    expect(secondRun.slotMap).toEqual(firstRun.slotMap)

    const reduced = build(first.edges.slice(0, 7), first.boxes)
    const reducedHub = reduced.slotMap.get('hub')!
    let total = 0
    for (const slots of reducedHub.values()) total += slots.size
    expect(total).toBe(7)
  })

  it('两端必须齐备：缺任一端槽位的边计入 overflow 且不出现在 SlotMap', () => {
    // 32×32 叶子使其端无法分配，hub 端正常 → 整条边不分配
    const boxes = new Map<string, FormalNodeBox>([
      ['hub', { id: 'hub', positionX: 0, positionY: 0, width: 240, height: 180 }],
      ['tiny', { id: 'tiny', positionX: 500, positionY: 0, width: 32, height: 32 }]
    ])
    const { slotMap, overflow } = build([edge('e1', 'hub', 'tiny')], boxes)
    expect(overflow.total).toBe(1)
    expect(slotMap.get('hub')).toBeUndefined()
    expect(slotMap.get('tiny')).toBeUndefined()
  })
})

describe('buildAnchorSlots 输入校验（P2-1）', () => {
  const leafBox: FormalNodeBox = { id: 'leaf', positionX: 400, positionY: 0, width: 120, height: 120 }

  const invalidHubCases: Array<[string, FormalNodeBox]> = [
    ['positionX NaN', { id: 'hub', positionX: Number.NaN, positionY: 0, width: 48, height: 48 }],
    ['positionY Infinity', { id: 'hub', positionX: 0, positionY: Number.POSITIVE_INFINITY, width: 48, height: 48 }],
    ['positionX -Infinity', { id: 'hub', positionX: Number.NEGATIVE_INFINITY, positionY: 0, width: 48, height: 48 }],
    ['width 0', { id: 'hub', positionX: 0, positionY: 0, width: 0, height: 48 }],
    ['height 0', { id: 'hub', positionX: 0, positionY: 0, width: 48, height: 0 }],
    ['width 负', { id: 'hub', positionX: 0, positionY: 0, width: -48, height: 48 }],
    ['height 负', { id: 'hub', positionX: 0, positionY: 0, width: 48, height: -48 }],
    ['width NaN', { id: 'hub', positionX: 0, positionY: 0, width: Number.NaN, height: 48 }],
    ['id 为空', { id: '', positionX: 0, positionY: 0, width: 48, height: 48 }]
  ]

  for (const [label, invalidHub] of invalidHubCases) {
    it(`非法节点盒（${label}）：不分配槽位、计入 overflow、无 NaN`, () => {
      const boxes = new Map<string, FormalNodeBox>([
        ['hub', invalidHub],
        ['leaf', leafBox]
      ])
      const { slotMap, overflow } = build([edge('e1', 'hub', 'leaf')], boxes)
      expect(overflow.total).toBe(1)
      expect(overflow.byReason.sideSaturated).toBe(1)
      expect(slotMap.get('hub')).toBeUndefined()
      expect(slotMap.get('leaf')).toBeUndefined()
      for (const bySide of slotMap.values()) {
        for (const slots of bySide.values()) {
          for (const slot of slots.values()) {
            expect(Number.isFinite(slot.index)).toBe(true)
            expect(Number.isFinite(slot.count)).toBe(true)
          }
        }
      }
    })
  }

  it('Map key 与 box.id 不一致：整条边视为非法并计入 overflow', () => {
    const boxes = new Map<string, FormalNodeBox>([
      ['hub', { id: 'other', positionX: 0, positionY: 0, width: 240, height: 180 }],
      ['leaf', leafBox]
    ])
    const { slotMap, overflow } = build([edge('e1', 'hub', 'leaf')], boxes)
    expect(overflow.total).toBe(1)
    expect(slotMap.get('hub')).toBeUndefined()
    expect(slotMap.get('leaf')).toBeUndefined()
  })

  it('目标端非法节点盒（NaN 坐标）同样不分配', () => {
    const boxes = new Map<string, FormalNodeBox>([
      ['hub', { id: 'hub', positionX: 0, positionY: 0, width: 240, height: 180 }],
      ['leaf', { id: 'leaf', positionX: Number.NaN, positionY: 0, width: 120, height: 120 }]
    ])
    const { slotMap, overflow } = build([edge('e1', 'hub', 'leaf')], boxes)
    expect(overflow.total).toBe(1)
    expect(slotMap.get('hub')).toBeUndefined()
    expect(slotMap.get('leaf')).toBeUndefined()
  })

  it('正常 48×48 与 240×180 节点：仍按容量规则正常分配', () => {
    const normal48 = hub(2, 48)
    const built48 = build(normal48.edges, normal48.boxes)
    expect(built48.overflow.total).toBe(0)
    expect(built48.slotMap.get('hub')!.get('right')!.size).toBe(2)
    for (const slot of built48.slotMap.get('hub')!.get('right')!.values()) {
      expect(slot).toMatchObject({ count: 2, side: 'right' })
      expect(slot.index === 0 || slot.index === 1).toBe(true)
    }

    const boxes = new Map<string, FormalNodeBox>([
      ['hub', { id: 'hub', positionX: 0, positionY: 0, width: 240, height: 180 }]
    ])
    const edges: CanvasEdge[] = []
    for (let i = 0; i < 8; i += 1) {
      const leafId = `leaf${i}`
      boxes.set(leafId, { id: leafId, positionX: 600, positionY: i * 40, width: 240, height: 180 })
      edges.push(edge(`e${i}`, 'hub', leafId, `rel-${i}`))
    }
    const built240 = build(edges, boxes)
    expect(built240.overflow.total).toBe(0)
    const right = built240.slotMap.get('hub')!.get('right')!
    expect(right.size).toBe(8)
    const indices = [...right.values()].map((slot) => slot.index).sort((a, b) => a - b)
    expect(indices).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    for (const slot of right.values()) expect(slot.count).toBe(8)
  })
})
