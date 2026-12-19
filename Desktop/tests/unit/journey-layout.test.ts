import { describe, expect, it } from 'vitest'
import {
  JOURNEY_NODE_SIZE,
  collapsedGroupHeight,
  eventLocalToCanvasAbsolute,
  journeyGroupBox,
  journeyGroupRect,
  journeyLaneLayout,
  journeyVerticalSlot,
  journeyWrapLaneY,
  type JourneyLaneRect,
  layoutJourneyEvents,
  type JourneyLayoutEdge,
  type JourneyLayoutEvent
} from '@shared/domain/journey-layout'

/**
 * Journey 确定性布局（§8）的纯函数单测。
 *
 * 这里守住三件事：
 * 1. **确定性**——同一份输入永远得到同一份坐标（重开画布不能跳位）；
 * 2. **sequence 是主轴**——列号随 sequence 单调，永不重叠；
 * 3. **只有非相邻的分叉关系才换行**——时间上相邻的节点不会因为挨着就分叉，
 *    业务 Edge 与时间顺序必须分得开。
 */

const SIZE = JOURNEY_NODE_SIZE

function events(...specs: Array<[id: string, sequence: number, type?: string]>): JourneyLayoutEvent[] {
  return specs.map(([id, sequence, eventType]) => ({
    id,
    sequence,
    eventType: eventType ?? 'execution'
  }))
}

describe('layoutJourneyEvents', () => {
  it('空输入返回空数组', () => {
    expect(layoutJourneyEvents([], [])).toEqual([])
  })

  it('单个事件落在原点', () => {
    const nodes = layoutJourneyEvents(events(['a', 1]))
    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({ eventId: 'a', x: 0, y: 0, column: 0, row: 0 })
  })

  it('列号由 sequence 决定，与传入顺序无关（确定性）', () => {
    const forward = layoutJourneyEvents(events(['a', 1], ['b', 2], ['c', 3]))
    const shuffled = layoutJourneyEvents(events(['c', 3], ['a', 1], ['b', 2]))
    expect(shuffled).toEqual(forward)
    expect(forward.map((node) => node.column)).toEqual([0, 1, 2])
  })

  it('同一份输入重复计算逐字节相同（重开画布不跳位）', () => {
    const input = events(['a', 1], ['b', 2], ['c', 3], ['d', 4])
    const edges: JourneyLayoutEdge[] = [
      { fromEventId: 'b', toEventId: 'a', relationshipType: 'depends_on' },
      { fromEventId: 'd', toEventId: 'b', relationshipType: 'revises' }
    ]
    const first = layoutJourneyEvents(input, edges)
    const second = layoutJourneyEvents(input, edges)
    expect(second).toEqual(first)
  })

  it('列号唯一：任意两行不重叠', () => {
    const nodes = layoutJourneyEvents(
      events(['a', 1], ['b', 2], ['c', 3], ['d', 4], ['e', 5])
    )
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i]
        const b = nodes[j]
        const overlap =
          a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
        expect(overlap, `节点 ${a.eventId} 与 ${b.eventId} 重叠`).toBe(false)
      }
    }
  })

  it('无边时全部留在主干（row 0）', () => {
    const nodes = layoutJourneyEvents(events(['a', 1], ['b', 2], ['c', 3]))
    expect(nodes.every((node) => node.row === 0)).toBe(true)
  })

  it('depends_on 是主干关系：不换行', () => {
    const nodes = layoutJourneyEvents(
      events(['a', 1], ['b', 2], ['c', 3]),
      [{ fromEventId: 'c', toEventId: 'a', relationshipType: 'depends_on' }]
    )
    expect(nodes.every((node) => node.row === 0)).toBe(true)
  })

  it('非相邻的 revises 触发分叉：起点换到目标的下一行', () => {
    // a(1) b(2) c(3) d(4)，d 修订 a → 非相邻 → d 换行
    const nodes = layoutJourneyEvents(
      events(['a', 1], ['b', 2], ['c', 3], ['d', 4]),
      [{ fromEventId: 'd', toEventId: 'a', relationshipType: 'revises' }]
    )
    const byId = new Map(nodes.map((node) => [node.eventId, node]))
    expect(byId.get('d')!.row).toBe(1)
    expect(byId.get('a')!.row).toBe(0)
    expect(byId.get('b')!.row).toBe(0)
  })

  it('相邻的 branch_from 不换行（它就是普通下一步）', () => {
    const nodes = layoutJourneyEvents(
      events(['a', 1], ['b', 2]),
      [{ fromEventId: 'b', toEventId: 'a', relationshipType: 'branch_from' }]
    )
    expect(nodes.every((node) => node.row === 0)).toBe(true)
  })

  it('retries 分叉后再分叉：行号继续累加', () => {
    const nodes = layoutJourneyEvents(
      events(['a', 1], ['b', 2], ['c', 3], ['d', 4], ['e', 5]),
      [
        { fromEventId: 'c', toEventId: 'a', relationshipType: 'retries' },
        { fromEventId: 'e', toEventId: 'a', relationshipType: 'retries' }
      ]
    )
    const byId = new Map(nodes.map((node) => [node.eventId, node]))
    expect(byId.get('c')!.row).toBe(1)
    // e 也指向 a（row 0）→ row 1；两条都指 a 时取 max，不会跳到 2
    expect(byId.get('e')!.row).toBe(1)
    expect(byId.get('b')!.row).toBe(0)
    expect(byId.get('d')!.row).toBe(0)
  })

  it('边的两端不在结果里时被忽略（不抛错）', () => {
    const nodes = layoutJourneyEvents(
      events(['a', 1], ['b', 2]),
      [{ fromEventId: 'ghost', toEventId: 'a', relationshipType: 'revises' }]
    )
    expect(nodes).toHaveLength(2)
    expect(nodes.every((node) => node.row === 0)).toBe(true)
  })

  it('分叉节点与主干节点不重叠', () => {
    const nodes = layoutJourneyEvents(
      events(['a', 1], ['b', 2], ['c', 3], ['d', 4]),
      [{ fromEventId: 'd', toEventId: 'a', relationshipType: 'revises' }]
    )
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i]
        const b = nodes[j]
        const overlap =
          a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
        expect(overlap, `${a.eventId} 与 ${b.eventId} 重叠`).toBe(false)
      }
    }
  })

  it('列间距与行间距至少留出空隙', () => {
    const nodes = layoutJourneyEvents(
      events(['a', 1], ['b', 2], ['c', 3]),
      [{ fromEventId: 'c', toEventId: 'a', relationshipType: 'revises' }]
    )
    const [first, second] = nodes
    expect(second.x - (first.x + first.width)).toBeGreaterThan(0)
    const rowOne = nodes.find((node) => node.row === 1)!
    const rowZero = nodes.find((node) => node.row === 0)!
    expect(rowOne.y - (rowZero.y + rowZero.height)).toBeGreaterThan(0)
  })

  it('节点尺寸是统一默认值', () => {
    const nodes = layoutJourneyEvents(events(['a', 1], ['b', 2]))
    for (const node of nodes) {
      expect(node.width).toBe(SIZE.width)
      expect(node.height).toBe(SIZE.height)
    }
  })
})

describe('journeyGroupRect', () => {
  it('无节点时给出可点选的最小尺寸（不是 0×0）', () => {
    const rect = journeyGroupRect([])
    expect(rect.width).toBeGreaterThan(0)
    expect(rect.height).toBeGreaterThan(0)
  })

  it('包围盒盖住全部节点 + 留白', () => {
    const nodes = layoutJourneyEvents(events(['a', 1], ['b', 2], ['c', 3]))
    const rect = journeyGroupRect(nodes)
    const maxRight = Math.max(...nodes.map((node) => node.x + node.width))
    const maxBottom = Math.max(...nodes.map((node) => node.y + node.height))
    expect(rect.width).toBeGreaterThan(maxRight)
    expect(rect.height).toBeGreaterThan(maxBottom)
  })

  it('含分叉时高度跟着长（分叉节点在下一行）', () => {
    const flat = journeyGroupRect(layoutJourneyEvents(events(['a', 1], ['b', 2])))
    const forked = journeyGroupRect(
      layoutJourneyEvents(
        events(['a', 1], ['b', 2], ['c', 3], ['d', 4]),
        [{ fromEventId: 'd', toEventId: 'a', relationshipType: 'revises' }]
      )
    )
    expect(forked.height).toBeGreaterThan(flat.height)
  })
})

describe('collapsedGroupHeight', () => {
  it('折叠后只剩标题栏高度', () => {
    expect(collapsedGroupHeight()).toBeLessThan(
      journeyGroupRect(layoutJourneyEvents(events(['a', 1], ['b', 2]))).height
    )
  })
})

describe('eventLocalToCanvasAbsolute（拖拽落库坐标转换）', () => {
  it('局部坐标加回分组原点 = 画布绝对坐标', () => {
    expect(eventLocalToCanvasAbsolute({ x: 40, y: 25 }, { x: 500, y: 300 })).toEqual({ x: 540, y: 325 })
  })

  it('是 localOf（position − origin）的逆运算：往返无损', () => {
    const origin = { x: 320, y: 180 }
    const absolute = { x: 917, y: 456 }
    const local = { x: absolute.x - origin.x, y: absolute.y - origin.y }
    expect(eventLocalToCanvasAbsolute(local, origin)).toEqual(absolute)
  })

  it('分组原点为 0 时是恒等变换（普通节点不会因此偏移）', () => {
    const p = { x: 123, y: 78 }
    expect(eventLocalToCanvasAbsolute(p, { x: 0, y: 0 })).toEqual(p)
  })

  it('负向拖动（局部坐标为负）仍能正确换算，不会跳到容器外', () => {
    // 回归：漏加 origin 时，卡片重渲染会再减一次 origin，落到原点左侧/上方
    const origin = { x: 600, y: 400 }
    const local = { x: -30, y: -15 }
    const absolute = eventLocalToCanvasAbsolute(local, origin)
    expect(absolute).toEqual({ x: 570, y: 385 })
    // 反推回局部坐标必须等于拖动位置，而不是 offset 掉 origin
    expect({ x: absolute.x - origin.x, y: absolute.y - origin.y }).toEqual(local)
  })
})

describe('journeyGroupBox（托盘四向扩张）', () => {
  it('全部卡片在原点右下方时，盒与旧布局一致（minX=minY=0）', () => {
    const box = journeyGroupBox([
      { x: 0, y: 0, width: 264, height: 160 },
      { x: 340, y: 216, width: 264, height: 160 }
    ])
    expect(box.x).toBe(-18)
    expect(box.y).toBe(-70)
    expect(box.width).toBe(340 + 264 + 36)
    expect(box.height).toBe(216 + 160 + 88)
  })

  it('卡片拖到原点上方/左方时，盒向上/左扩张包住它', () => {
    const box = journeyGroupBox([
      { x: 0, y: 0, width: 264, height: 160 },
      { x: 200, y: -300, width: 264, height: 160 }
    ])
    // 跨度 = maxY(160) - minY(-300) = 460；高 = 跨度 + top(70) + bottom(18)
    expect(box.y).toBe(-370) // -300 - top(70)
    expect(box.height).toBe(548)
    const boxLeft = journeyGroupBox([
      { x: -120, y: 0, width: 264, height: 160 }
    ])
    // 卡片从 -120 延伸到 144（跨度 264）；盒左缘 = -120 - left(18)
    expect(boxLeft.x).toBe(-138)
    // 宽 = 264 + 36 = 300 < 最小宽度 → 取 320
    expect(boxLeft.width).toBe(320)
  })

  it('卡片被拖散很远时盒覆盖全部（max 也跟随）', () => {
    const box = journeyGroupBox([
      { x: -50, y: -80, width: 264, height: 160 },
      { x: 900, y: 700, width: 264, height: 160 }
    ])
    expect(box.x).toBe(-68)
    expect(box.y).toBe(-150)
    // 跨度 x = (900+264) - (-50) = 1214；宽 = 1214 + 36
    expect(box.width).toBe(1250)
    // 跨度 y = (700+160) - (-80) = 940；高 = 940 + 88
    expect(box.height).toBe(1028)
  })

  it('空分组退回最小盒（标题条 + 一张卡的尺寸，位于原点上方）', () => {
    const box = journeyGroupBox([])
    expect(box.x).toBe(-18)
    expect(box.y).toBe(-70)
    expect(box.width).toBe(264 + 36)
    expect(box.height).toBe(70 + 160 + 18)
  })

  it('跨度很小（卡片叠在一起）时盒宽不小于最小宽度', () => {
    const box = journeyGroupBox([
      { x: 40, y: 40, width: 264, height: 160 },
      { x: 60, y: 60, width: 264, height: 160 }
    ])
    expect(box.width).toBe(320)
  })
})

describe('journeyLaneLayout（底部通道分层）', () => {
  it('业务边与跨记录线的层段互不重叠（段间有间隙）', () => {
    const lane = journeyLaneLayout(3, 2)
    const businessYs = [0, 1, 2].map(lane.businessLaneOffset)
    const linkYs = [0, 1].map(lane.linkLaneOffset)
    // 业务边层段全部低于第一条跨记录线
    for (const y of businessYs) expect(y).toBeLessThan(linkYs[0])
    // 段间至少留出间隙的一半，视觉可分
    expect(linkYs[0] - Math.max(...businessYs)).toBeGreaterThanOrEqual(6)
    // 段内递增、间距一致
    expect(businessYs).toEqual([14, 26, 38])
    expect(linkYs).toEqual([14 + 36 + 10, 14 + 36 + 10 + 12])
  })

  it('reserve 覆盖全部层段并留出底部收尾', () => {
    const lane = journeyLaneLayout(3, 2)
    const lowest = lane.linkLaneOffset(1)
    expect(lane.reserve).toBeGreaterThanOrEqual(lowest + 12)
    // 与旧公式对比：旧实现只按业务边数预留，跨记录线会掉出通道
    const oldReserve = 30 + Math.max(3 - 1, 0) * 11 + 30
    expect(lane.reserve).toBeGreaterThanOrEqual(oldReserve)
  })

  it('两类都为 0 时通道高度为 0（不占盒高）', () => {
    expect(journeyLaneLayout(0, 0).reserve).toBe(0)
  })

  it('只有跨记录线没有业务边时，层段从顶部直接开始', () => {
    const lane = journeyLaneLayout(0, 2)
    expect(lane.linkLaneOffset(0)).toBe(14)
    expect(lane.linkLaneOffset(1)).toBe(26)
    expect(lane.reserve).toBe(14 + 24 + 12)
  })
})

describe('journeyWrapLaneY（回环横段避卡）', () => {
  const card = (x: number, y: number): JourneyLaneRect => ({ x, y, width: 264, height: 160 })
  it('候选位无卡片时直接采用（贴近源卡片下方）', () => {
    const y = journeyWrapLaneY(200, [card(1000, 0)], 600)
    expect(y).toBe(200)
  })
  it('候选位落在中间卡片身上时逐层下移到腾空', () => {
    // 卡片占 y 100~260；碰撞探测点取卡片中心 x → 188 起逐层 +16 到 268 腾空
    const y = journeyWrapLaneY(188, [card(50, 100)], 600)
    expect(y).toBe(268)
  })
  it('连续多张卡片时逐层跳过所有遮挡', () => {
    const y = journeyWrapLaneY(100, [card(50, 100), card(50, 280)], 900)
    // 步长 16：…244 → 260（撞卡1 底边界）→ 276（两卡之间空隙）腾空返回
    expect(y).toBe(276)
  })
  it('避让到达通道顶（ceiling）就停，不会无限下移', () => {
    const y = journeyWrapLaneY(100, [card(50, 100), card(50, 300), card(50, 500)], 460)
    // 276 落在 260~280 的空隙，未到 ceiling 就已腾空
    expect(y).toBe(276)
    // 空隙全被堵死时才顶到 ceiling：一张从 90 一直盖过 460 的高卡片
    const tight = journeyWrapLaneY(100, [{ x: 50, y: 90, width: 264, height: 480 }], 460)
    expect(tight).toBe(460)
  })
})

describe('journeyVerticalSlot（折线竖段找空隙）', () => {
  const card = (x: number, y: number): JourneyLaneRect => ({ x, y, width: 264, height: 160 })
  it('中点无遮挡时取中点', () => {
    expect(journeyVerticalSlot(0, 800, [card(1000, 0)], 80)).toBe(400)
  })
  it('中点被卡片挡住时在区间内找最近空隙', () => {
    // 区间 [0,800] 中点 400 落在卡片 (300~564)；380 左侧最近空隙 → 288
    const x = journeyVerticalSlot(0, 800, [card(300, 0)], 80)
    expect(x).toBeLessThan(300)
  })
  it('两端卡片自身不算遮挡（起点终点必须可达）', () => {
    // 竖段 x 贴着端点卡片边是常态：中点空旷即可
    expect(journeyVerticalSlot(0, 200, [card(-264, 0)], 80)).toBe(100)
  })
})
