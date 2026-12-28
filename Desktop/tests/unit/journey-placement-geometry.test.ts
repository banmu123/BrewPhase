import { describe, expect, it } from 'vitest'
import {
  baseJourneyGroupBox,
  computeCanvasJourneyGeometry,
  computeJourneyGeometry,
  isAdjacentJourneyEvent,
  subtractJourneyTray,
  type JourneyGeometryEvent,
  type JourneyGeometryLink
} from '../../src/shared/domain/journey-placement-geometry'
import {
  JOURNEY_GROUP_HEADER,
  JOURNEY_GROUP_HEAD_GAP,
  JOURNEY_GROUP_INSET,
  JOURNEY_GROUP_MIN_BOX_WIDTH,
  JOURNEY_GROUP_PAD,
  JOURNEY_NODE_SIZE
} from '../../src/shared/domain/journey-layout'

/** Batch 5.2：统一 Journey 视觉几何、Event 越界与静态占用并集。 */
const ORIGIN = { x: 500, y: 400 }

function event(eventId: string, sequence: number, x = 0, y = 0): JourneyGeometryEvent {
  return {
    eventId,
    sequence,
    positionX: ORIGIN.x + x,
    positionY: ORIGIN.y + y,
    width: JOURNEY_NODE_SIZE.width,
    height: JOURNEY_NODE_SIZE.height
  }
}

function base(overrides: Partial<Parameters<typeof computeJourneyGeometry>[0]> = {}) {
  return computeJourneyGeometry({
    originX: ORIGIN.x,
    originY: ORIGIN.y,
    events: [event('e1', 1), event('e2', 2, 340, 0)],
    edges: [],
    links: [],
    collapsed: false,
    ...overrides
  })
}

describe('computeJourneyGeometry：内容原点与视觉托盘', () => {
  it('托盘从内容原点向左上延伸 JOURNEY_GROUP_INSET，包含标题条', () => {
    const g = base()
    expect(JOURNEY_GROUP_INSET).toEqual({ x: JOURNEY_GROUP_PAD, y: JOURNEY_GROUP_HEADER + JOURNEY_GROUP_HEAD_GAP })
    expect(g.trayLocal).toEqual({
      x: -JOURNEY_GROUP_INSET.x,
      y: -JOURNEY_GROUP_INSET.y,
      width: g.boxWidth,
      height: g.boxHeight
    })
    expect(g.tray).toEqual({
      x: ORIGIN.x - JOURNEY_GROUP_INSET.x,
      y: ORIGIN.y - JOURNEY_GROUP_INSET.y,
      width: g.boxWidth,
      height: g.boxHeight
    })
    // 两个事件：第二列 x=340、宽 264 → contentW=604，加左右 PAD=18*2
    expect(g.contentWidth).toBe(604)
    expect(g.boxWidth).toBe(604 + JOURNEY_GROUP_PAD * 2)
    expect(g.contentHeight).toBe(JOURNEY_NODE_SIZE.height)
    expect(g.boxHeight).toBe(
      JOURNEY_GROUP_HEADER + JOURNEY_GROUP_HEAD_GAP + JOURNEY_NODE_SIZE.height + JOURNEY_GROUP_PAD
    )
    expect(g.laneReserve).toBe(0)
  })

  it('事件很少时托盘不小于 MIN_BOX_WIDTH', () => {
    const g = base({ events: [event('e1', 1)] })
    expect(g.boxWidth).toBe(Math.max(JOURNEY_NODE_SIZE.width + JOURNEY_GROUP_PAD * 2, JOURNEY_GROUP_MIN_BOX_WIDTH))
  })

  it('折叠态只计实际可见托盘，但保留全部隐藏事件位置', () => {
    const expanded = base()
    const collapsed = base({ collapsed: true })
    expect(collapsed.boxHeight).toBe(JOURNEY_GROUP_HEADER + JOURNEY_GROUP_HEAD_GAP + 34)
    expect(collapsed.boxHeight).toBeLessThan(expanded.boxHeight)
    expect(collapsed.occupiedRects).toEqual([collapsed.tray])
    expect(collapsed.visualBounds).toEqual(collapsed.tray)
    expect(collapsed.events.map((item) => item.absolute)).toEqual(expanded.events.map((item) => item.absolute))
  })

  it('非相邻业务边与跨记录关系数量改变底部通道高度', () => {
    const events = [event('e1', 1), event('e2', 2, 340, 0), event('e3', 3, 680, 0), event('e4', 4, 1020, 0)]
    const plain = base({ events })
    const withEdge = base({ events, edges: [{ fromEventId: 'e4', toEventId: 'e1' }] })
    const withTwoEdges = base({
      events,
      edges: [
        { fromEventId: 'e4', toEventId: 'e1' },
        { fromEventId: 'e3', toEventId: 'e1' }
      ]
    })
    const withLink = base({ events, links: [{ id: 'l1', eventId: 'e1', recordId: 'r1' }] })
    expect(plain.nonAdjacentEdgeCount).toBe(0)
    expect(plain.laneReserve).toBe(0)
    expect(withEdge.nonAdjacentEdgeCount).toBe(1)
    expect(withEdge.laneReserve).toBe(60)
    expect(withEdge.boxHeight).toBeGreaterThan(plain.boxHeight)
    expect(withTwoEdges.laneReserve).toBe(71)
    expect(withLink.laneReserve).toBe(60)
    expect(withLink.boxHeight).toBeGreaterThan(plain.boxHeight)
    // 相邻业务边不占底部通道
    const adjacent = base({ events, edges: [{ fromEventId: 'e1', toEventId: 'e2' }] })
    expect(adjacent.laneReserve).toBe(0)
    expect(isAdjacentJourneyEvent('e1', 'e2', new Map(events.map((e, i) => [e.eventId, i])))).toBe(true)
  })

  it('确定性：输入顺序打乱仍得到相同几何与指纹数据', () => {
    const events = [event('e1', 1), event('e2', 2, 340, 0), event('e3', 3, 680, 0)]
    const a = computeJourneyGeometry({
      originX: ORIGIN.x,
      originY: ORIGIN.y,
      events,
      edges: [{ fromEventId: 'e3', toEventId: 'e1' }],
      links: [{ id: 'l1', eventId: 'e1', recordId: 'r1' }, { id: 'l2', eventId: 'e2', recordId: 'r2' }],
      collapsed: false
    })
    const b = computeJourneyGeometry({
      originX: ORIGIN.x,
      originY: ORIGIN.y,
      events: [...events].reverse(),
      edges: [{ fromEventId: 'e3', toEventId: 'e1' }],
      links: [{ id: 'l2', eventId: 'e2', recordId: 'r2' }, { id: 'l1', eventId: 'e1', recordId: 'r1' }],
      collapsed: false
    })
    expect(a).toEqual(b)
    expect(a.occupiedRects).toEqual(b.occupiedRects)
    expect(a.visualBounds).toEqual(b.visualBounds)
  })
})

describe('computeJourneyGeometry：Event 越界与占用并集', () => {
  const tray = { x: 482, y: 330, width: 640, height: 248 }

  it('托盘内 Event 不产生额外占用（避免重复障碍）', () => {
    const g = base()
    expect(g.occupiedRects).toEqual([g.tray])
    expect(g.outsideRects).toEqual([])
    expect(g.visualBounds).toEqual(g.tray)
  })

  it('Event 向左 / 上 / 右 / 下移动：托盘随右/下扩张，左/上越界进入 outsideRects，四方向均纳入 visualBounds', () => {
    const cases = [
      { dx: -120, dy: 0, expectOutside: true },
      { dx: 0, dy: -100, expectOutside: true },
      { dx: 500, dy: 0, expectOutside: false },
      { dx: 0, dy: 300, expectOutside: false }
    ]
    for (const { dx, dy, expectOutside } of cases) {
      const g = base({ events: [event('e1', 1), event('e2', 2, dx, dy)] })
      if (expectOutside) expect(g.outsideRects.length).toBeGreaterThan(0)
      else expect(g.outsideRects).toEqual([])
      for (const part of g.outsideRects) expect(part.width).toBeGreaterThan(0)
      for (const part of g.outsideRects) expect(part.height).toBeGreaterThan(0)
      // 托盘外片段与托盘本身不相交（严格空间并集）
      for (const part of g.outsideRects) {
        const overlaps =
          part.x < g.tray.x + g.tray.width &&
          g.tray.x < part.x + part.width &&
          part.y < g.tray.y + g.tray.height &&
          g.tray.y < part.y + part.height
        expect(overlaps).toBe(false)
      }
      const bounds = g.visualBounds
      const e2 = g.events.find((item) => item.eventId === 'e2')!.absolute
      expect(bounds.x).toBeLessThanOrEqual(Math.min(g.tray.x, e2.x))
      expect(bounds.y).toBeLessThanOrEqual(Math.min(g.tray.y, e2.y))
      expect(bounds.x + bounds.width).toBeGreaterThanOrEqual(Math.max(g.tray.x + g.tray.width, e2.x + e2.width))
      expect(bounds.y + bounds.height).toBeGreaterThanOrEqual(Math.max(g.tray.y + g.tray.height, e2.y + e2.height))
    }
  })

  it('Event 与托盘仅部分交叠：四边条形扣除后无重叠覆盖', () => {
    const g = base({ events: [event('e1', 1, -100, -90)] })
    // 同时越过左边界与上边界：左侧全高条 + 上方中间条
    expect(g.outsideRects).toHaveLength(2)
    const [left, top] = g.outsideRects
    expect(left.x).toBe(ORIGIN.x - 100)
    expect(left.width).toBe(tray.x - (ORIGIN.x - 100))
    expect(left.height).toBe(JOURNEY_NODE_SIZE.height)
    expect(top.x).toBe(tray.x)
    expect(top.y).toBe(ORIGIN.y - 90)
    expect(top.height).toBe(tray.y - (ORIGIN.y - 90))
  })

  it('多 Event 越界：所有越界片段并集进入 occupiedRects', () => {
    const g = base({
      events: [
        event('e1', 1),
        event('e2', 2, -200, 0),
        event('e3', 3, -40, -140),
        event('e4', 4, 0, -220)
      ]
    })
    expect(g.outsideRects.length).toBeGreaterThanOrEqual(3)
    expect(g.occupiedRects).toEqual([g.tray, ...g.outsideRects])
    expect(g.visualBounds.x).toBeLessThan(g.tray.x)
    expect(g.visualBounds.y).toBeLessThan(g.tray.y)
  })

  it('subtractJourneyTray：完全在托盘外时返回原矩形、完全在内时返回空', () => {
    const inside = { x: tray.x + 20, y: tray.y + 20, width: 100, height: 80 }
    const outside = { x: tray.x + tray.width + 40, y: tray.y + 10, width: 100, height: 80 }
    expect(subtractJourneyTray(inside, tray)).toEqual([])
    expect(subtractJourneyTray(outside, tray)).toEqual([outside])
  })
})

describe('baseJourneyGroupBox：首次放置与统一几何同源', () => {
  const events = [event('e1', 1), event('e2', 2, 340, 0), event('e3', 3, 680, 0), event('e4', 4, 1020, 0)]
  const links: JourneyGeometryLink[] = [
    { id: 'l1', eventId: 'e1', recordId: 'r1' },
    { id: 'l2', eventId: 'e2', recordId: 'r2' },
    { id: 'l3', eventId: 'e1', recordId: 'r2' }
  ]

  function expected(edgeList: { fromEventId: string; toEventId: string }[], linkList: JourneyGeometryLink[]) {
    return computeJourneyGeometry({
      originX: 0,
      originY: 0,
      events,
      edges: edgeList,
      links: linkList,
      collapsed: false
    })
  }

  it('无 links 时不增加 lane reserve，与统一几何一致', () => {
    const box = baseJourneyGroupBox({ events, edges: [], links: [] })
    const geometry = expected([], [])
    expect(geometry.laneReserve).toBe(0)
    expect({ width: box.width, height: box.height }).toEqual({ width: geometry.boxWidth, height: geometry.boxHeight })
    expect(box.originInset).toEqual(JOURNEY_GROUP_INSET)
  })

  it('已有一个 link 时纳入 60px lane reserve，与统一几何一致', () => {
    const one = links.slice(0, 1)
    const box = baseJourneyGroupBox({ events, edges: [], links: one })
    const geometry = expected([], one)
    expect(geometry.laneReserve).toBe(60)
    expect({ width: box.width, height: box.height }).toEqual({ width: geometry.boxWidth, height: geometry.boxHeight })
    expect(box.height).toBe(baseJourneyGroupBox({ events, edges: [], links: [] }).height + 60)
  })

  it('多个 links 不叠加独立通道；非相邻业务边仍按既有公式增加高度', () => {
    const noLinks = baseJourneyGroupBox({ events, edges: [], links: [] })
    const oneLink = baseJourneyGroupBox({ events, edges: [], links: links.slice(0, 1) })
    const threeLinks = baseJourneyGroupBox({ events, edges: [], links })
    expect(threeLinks.height).toBe(oneLink.height)
    expect(threeLinks.width).toBe(oneLink.width)
    expect(threeLinks.height).toBe(noLinks.height + 60)

    for (const edgeList of [
      [{ fromEventId: 'e4', toEventId: 'e1' }],
      [{ fromEventId: 'e4', toEventId: 'e1' }, { fromEventId: 'e3', toEventId: 'e1' }]
    ]) {
      const box = baseJourneyGroupBox({ events, edges: edgeList, links })
      const geometry = expected(edgeList, links)
      expect(geometry.laneReserve).toBe(edgeList.length === 1 ? 60 : 71)
      expect({ width: box.width, height: box.height }).toEqual({ width: geometry.boxWidth, height: geometry.boxHeight })
    }
  })
})

describe('computeCanvasJourneyGeometry：DTO 映射', () => {
  it('snake_case DTO 与纯几何输入得到同一结果', () => {
    const dto = {
      placement: { position_x: ORIGIN.x, position_y: ORIGIN.y, collapsed: false },
      events: [
        { id: 'e1', sequence: 1 },
        { id: 'e2', sequence: 2 }
      ],
      edges: [{ from_event_id: 'e2', to_event_id: 'e1', relationship_type: 'branch_from' }],
      links: [{ id: 'l1', event_id: 'e1', record_id: 'r1' }],
      nodes: [
        { event_id: null, position_x: ORIGIN.x, position_y: ORIGIN.y, width: 300, height: 248 },
        { event_id: 'e1', position_x: ORIGIN.x, position_y: ORIGIN.y, width: 264, height: 160 },
        { event_id: 'e2', position_x: ORIGIN.x + 340, position_y: ORIGIN.y, width: 264, height: 160 }
      ]
    }
    const fromDto = computeCanvasJourneyGeometry(dto)
    const fromPure = computeJourneyGeometry({
      originX: ORIGIN.x,
      originY: ORIGIN.y,
      events: [event('e1', 1), event('e2', 2, 340, 0)],
      edges: [{ fromEventId: 'e2', toEventId: 'e1' }],
      links: [{ id: 'l1', eventId: 'e1', recordId: 'r1' }],
      collapsed: false
    })
    expect(fromDto).toEqual(fromPure)
  })
})
