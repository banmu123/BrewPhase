import { describe, expect, it } from 'vitest'
import {
  CANVAS_DROP_AVOIDANCE_DIRECTIONS,
  CANVAS_DROP_AVOIDANCE_GAP,
  LOCAL_SEARCH_MARGIN,
  MAX_MOVED_NODES,
  MAX_PROPAGATION_DEPTH,
  MAX_SINGLE_NODE_SHIFT,
  canvasDropAvoidanceLocalBounds,
  computeCanvasDropAvoidance,
  isInsideCanvasDropAvoidanceBounds,
  type CanvasDropAvoidanceDrop,
  type CanvasDropAvoidanceInput,
  type CanvasDropAvoidanceNode,
  type CanvasDropAvoidancePlan
} from '../../src/shared/domain/canvas-drop-avoidance'
import { intersects, PLACEMENT, type Rect } from '../../src/shared/domain/placement'

/**
 * Batch 5.7.1：Record 节点 Drop 后局部避让纯函数求解器。
 *
 * 覆盖基础几何、四方向、确定性 Tie-break、固定障碍保护、有界连锁、
 * 无解降级与数据安全。所有 resolved 方案都经完整几何校验。
 */

function drop(
  id = 'A',
  x = 0,
  y = 0,
  width = 240,
  height = 180
): CanvasDropAvoidanceDrop {
  return { id, x, y, width, height }
}

function node(
  id: string,
  positionX: number,
  positionY: number,
  width = 100,
  height = 100,
  isPositionManual = false
): CanvasDropAvoidanceNode {
  return { id, positionX, positionY, width, height, isPositionManual }
}

function rectOf(node: CanvasDropAvoidanceNode): Rect {
  return { x: node.positionX, y: node.positionY, width: node.width, height: node.height }
}

function assertValidResolvedPlan(input: CanvasDropAvoidanceInput, plan: CanvasDropAvoidancePlan): void {
  expect(plan.status).toBe('resolved')
  expect(plan.unresolvedConflicts).toBe(0)
  expect(plan.moves.length).toBeGreaterThan(0)
  expect(plan.moves.length).toBeLessThanOrEqual(MAX_MOVED_NODES)

  const ids = plan.moves.map((move) => move.id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids).not.toContain(input.drop.id)
  expect(ids).toEqual([...ids].sort())

  const nodeById = new Map(input.nodes.map((item) => [item.id, item]))
  const finalRects: Array<{ id: string; rect: Rect }> = [
    { id: input.drop.id, rect: { x: input.drop.x, y: input.drop.y, width: input.drop.width, height: input.drop.height } }
  ]
  for (const item of input.nodes) {
    if (item.id === input.drop.id) continue
    finalRects.push({ id: item.id, rect: rectOf(item) })
  }
  for (const move of plan.moves) {
    const original = nodeById.get(move.id)
    if (!original) throw new Error(`missing node ${move.id}`)
    expect(move.from).toEqual({ x: original.positionX, y: original.positionY })
    const distance = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
    expect(distance).toBeLessThanOrEqual(MAX_SINGLE_NODE_SHIFT)
    expect(
      isInsideCanvasDropAvoidanceBounds(
        { x: move.to.x, y: move.to.y, width: original.width, height: original.height },
        input.drop
      )
    ).toBe(true)
    const index = finalRects.findIndex((entry) => entry.id === move.id)
    finalRects[index] = {
      id: move.id,
      rect: { x: move.to.x, y: move.to.y, width: original.width, height: original.height }
    }
  }

  const gap = input.gap ?? CANVAS_DROP_AVOIDANCE_GAP
  const affected = new Set([input.drop.id, ...ids])
  for (let i = 0; i < finalRects.length; i += 1) {
    for (let j = i + 1; j < finalRects.length; j += 1) {
      if (!affected.has(finalRects[i].id) && !affected.has(finalRects[j].id)) continue
      expect(intersects(finalRects[i].rect, finalRects[j].rect, gap)).toBe(false)
    }
  }
  for (const obstacle of input.staticObstacles ?? []) {
    for (const entry of finalRects) {
      if (!affected.has(entry.id)) continue
      expect(intersects(entry.rect, obstacle, gap)).toBe(false)
    }
  }
}

/** 在 B 的右/下/左/上四个候选位置中，仅保留指定方向可用，其余由静态障碍封闭。 */
function onlyDirectionInput(free: 'right' | 'down' | 'left' | 'up'): CanvasDropAvoidanceInput {
  const a = drop('A', 0, 0, 240, 180)
  if (free === 'right') {
    return {
      drop: a,
      nodes: [node('B', 248, 0)],
      staticObstacles: [
        { x: 240, y: 196, width: 200, height: 100 },
        { x: -260, y: -100, width: 200, height: 300 },
        { x: 200, y: -300, width: 300, height: 200 }
      ]
    }
  }
  if (free === 'down') {
    return {
      drop: a,
      nodes: [node('B', 0, 188)],
      staticObstacles: [
        { x: -200, y: -300, width: 500, height: 200 },
        { x: 256, y: 100, width: 200, height: 300 },
        { x: -300, y: 100, width: 200, height: 300 }
      ]
    }
  }
  if (free === 'left') {
    return {
      drop: a,
      nodes: [node('B', -92, 0)],
      staticObstacles: [
        { x: 256, y: -100, width: 200, height: 300 },
        { x: -200, y: 196, width: 300, height: 100 },
        { x: -200, y: -300, width: 300, height: 200 }
      ]
    }
  }
  return {
    drop: a,
    nodes: [node('B', 0, -92)],
    staticObstacles: [
      { x: 0, y: 196, width: 300, height: 200 },
      { x: 256, y: -200, width: 200, height: 300 },
      { x: -300, y: -200, width: 200, height: 300 }
    ]
  }
}

describe('computeCanvasDropAvoidance：基础几何与间距边界', () => {
  it('1. 两个节点直接重叠：邻近自动节点被避让', () => {
    const input: CanvasDropAvoidanceInput = { drop: drop(), nodes: [node('B', 0, 0)] }
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    // 100×100 节点：左移/上移 116 < 下移 196 < 右移 256，left(2) < up(3) → left。
    expect(plan.moves).toEqual([{ id: 'B', from: { x: 0, y: 0 }, to: { x: -116, y: 0 } }])
  })

  it('2. 两个节点间距小于 gap：触发避让', () => {
    const input: CanvasDropAvoidanceInput = { drop: drop(), nodes: [node('B', 248, 0)] }
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    expect(plan.moves[0].to).toEqual({ x: 256, y: 0 })
  })

  it('3. 两个节点间距恰好等于 gap：不冲突、clear、零写入', () => {
    const input: CanvasDropAvoidanceInput = { drop: drop(), nodes: [node('B', 256, 0)] }
    expect(computeCanvasDropAvoidance(input)).toEqual({
      moves: [],
      unresolvedConflicts: 0,
      status: 'clear'
    })
  })

  it('4. 两个节点间距大于 gap：clear', () => {
    const input: CanvasDropAvoidanceInput = { drop: drop(), nodes: [node('B', 300, 300)] }
    expect(computeCanvasDropAvoidance(input).status).toBe('clear')
  })

  it('5. 不同宽高节点：碰撞与避让按真实矩形计算', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 0, 0, 100, 300)]
    }
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    // 100×300 节点：左移/上移 116 < 下移 196 < 右移 256，left(2) < up(3) → left。
    expect(plan.moves[0].to).toEqual({ x: -116, y: 0 })
  })

  it('6. 不同矩形尺寸组合：完整方案无间距违规', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [
        node('B', 0, 0, 100, 60),
        node('C', 248, 40, 200, 80),
        node('D', 40, 160, 120, 120)
      ],
      staticObstacles: [{ x: 500, y: 0, width: 80, height: 320 }]
    }
    const plan = computeCanvasDropAvoidance(input)
    if (plan.status === 'resolved') assertValidResolvedPlan(input, plan)
    expect(['resolved', 'degraded']).toContain(plan.status)
  })

  it('7. 负坐标：按世界坐标正确避让', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', -500, -400),
      nodes: [node('B', -500, -400)]
    }
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    expect(plan.moves[0].to).toEqual({ x: -616, y: -400 })
  })

  it('8. 零宽高及非法负宽高：不产生移动与非有限坐标', () => {
    const zeroDrop = computeCanvasDropAvoidance({
      drop: drop('A', 0, 0, 0, 180),
      nodes: [node('B', 0, 0)]
    })
    expect(zeroDrop.status).toBe('degraded')
    expect(zeroDrop.moves).toEqual([])

    const negativeDrop = computeCanvasDropAvoidance({
      drop: drop('A', 0, 0, -240, 180),
      nodes: [node('B', 0, 0)]
    })
    expect(negativeDrop.status).toBe('degraded')
    expect(negativeDrop.moves).toEqual([])

    const invalidNodes = computeCanvasDropAvoidance({
      drop: drop(),
      nodes: [node('Z0', 0, 0, 0, 100), node('N1', 0, 0, -10, 100), node('B', 0, 0)]
    })
    assertValidResolvedPlan(
      { drop: drop(), nodes: [node('B', 0, 0)] },
      invalidNodes
    )
    expect(invalidNodes.moves.map((move) => move.id)).toEqual(['B'])
  })

  it('9. NaN / Infinity：不崩溃、不输出非有限坐标', () => {
    const badDrop = computeCanvasDropAvoidance({
      drop: drop('A', Number.NaN, 0),
      nodes: [node('B', 0, 0)]
    })
    expect(badDrop.status).toBe('degraded')
    expect(badDrop.moves).toEqual([])

    const plan = computeCanvasDropAvoidance({
      drop: drop(),
      nodes: [
        node('X', Number.NaN, 0),
        node('Y', 0, Number.POSITIVE_INFINITY),
        node('Z', 0, 0, Number.POSITIVE_INFINITY, 100),
        node('B', 0, 0)
      ],
      staticObstacles: [{ x: Number.NaN, y: 0, width: 100, height: 100 }]
    })
    expect(plan.status).toBe('resolved')
    expect(plan.moves.map((move) => move.id)).toEqual(['B'])
    for (const move of plan.moves) {
      expect(Number.isFinite(move.to.x)).toBe(true)
      expect(Number.isFinite(move.to.y)).toBe(true)
    }
  })

  it('最小间距语义复用 intersects(a, b, gap)：小于冲突、等于不冲突、大于不冲突', () => {
    const gap = PLACEMENT.gap
    expect(CANVAS_DROP_AVOIDANCE_GAP).toBe(gap)
    const a = { x: 0, y: 0, width: 240, height: 180 }
    expect(intersects(a, { x: 240 + gap - 0.01, y: 0, width: 100, height: 100 }, gap)).toBe(true)
    expect(intersects(a, { x: 240 + gap, y: 0, width: 100, height: 100 }, gap)).toBe(false)
    expect(intersects(a, { x: 240 + gap + 1, y: 0, width: 100, height: 100 }, gap)).toBe(false)
  })

  it('局部边界包含边界本身，外扩 1px 即视为范围外', () => {
    const a = drop('A', 100, 200, 240, 180)
    const bounds = canvasDropAvoidanceLocalBounds(a)
    expect(bounds).toEqual({
      x: 100 - LOCAL_SEARCH_MARGIN,
      y: 200 - LOCAL_SEARCH_MARGIN,
      width: 240 + LOCAL_SEARCH_MARGIN * 2,
      height: 180 + LOCAL_SEARCH_MARGIN * 2
    })
    expect(
      isInsideCanvasDropAvoidanceBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, a)
    ).toBe(true)
    expect(
      isInsideCanvasDropAvoidanceBounds({ x: bounds.x - 1, y: bounds.y, width: 100, height: 100 }, a)
    ).toBe(false)
    expect(
      isInsideCanvasDropAvoidanceBounds({ x: bounds.x + bounds.width - 100 + 1, y: bounds.y, width: 100, height: 100 }, a)
    ).toBe(false)
  })
})

describe('computeCanvasDropAvoidance：方向选择与确定性', () => {
  it.each(['right', 'down', 'left', 'up'] as const)(
    '10. 只有 %s 方向有合法空间时选择该方向',
    (free) => {
      const input = onlyDirectionInput(free)
      const plan = computeCanvasDropAvoidance(input)
      assertValidResolvedPlan(input, plan)
      expect(plan.moves).toHaveLength(1)
      const target = plan.moves[0].to
      if (free === 'right') expect(target).toEqual({ x: 256, y: 0 })
      if (free === 'down') expect(target).toEqual({ x: 0, y: 196 })
      if (free === 'left') expect(target).toEqual({ x: -116, y: 0 })
      if (free === 'up') expect(target).toEqual({ x: 0, y: -116 })
    }
  )

  it('14. 四方向都有空间时按距离与方向序确定性选择 left', () => {
    const input: CanvasDropAvoidanceInput = { drop: drop(), nodes: [node('B', 0, 0)] }
    const plan = computeCanvasDropAvoidance(input)
    expect(plan.moves[0].to).toEqual({ x: -116, y: 0 })
  })

  it('15. 多个候选计划同分时按方向序 Right → Down → Left → Up 裁决', () => {
    // 240×180 节点：down(0,196) 与 up(0,-196) 距离同为 196²，方向序 down(1) < up(3)。
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 0, 0, 240, 180)]
    }
    expect(computeCanvasDropAvoidance(input).moves[0].to).toEqual({ x: 0, y: 196 })

    // 100×100 节点：left(-116,0) 与 up(0,-116) 距离同为 116²，方向序 left(2) < up(3)。
    const tieInput: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 0, 0, 100, 100)]
    }
    expect(computeCanvasDropAvoidance(tieInput).moves[0].to).toEqual({ x: -116, y: 0 })
  })

  it('15b. 相同几何、不同输入顺序得到完全一致的计划', () => {
    const nodes = [
      node('C', 248, 0),
      node('B', 0, 188),
      node('D', 0, 0, 100, 60)
    ]
    const first = computeCanvasDropAvoidance({ drop: drop(), nodes })
    const second = computeCanvasDropAvoidance({ drop: drop(), nodes: [...nodes].reverse() })
    expect(first).toEqual(second)
    assertValidResolvedPlan({ drop: drop(), nodes }, first)
  })

  it('16. 同一输入连续运行 100 次输出完全一致', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop(),
      nodes: [node('D', 0, 0), node('B', 248, 0), node('C', 0, 188)]
    }
    const first = computeCanvasDropAvoidance(input)
    for (let index = 0; index < 100; index += 1) {
      expect(computeCanvasDropAvoidance(input)).toEqual(first)
    }
  })

  it('方向常量顺序锁定为 Right → Down → Left → Up', () => {
    expect([...CANVAS_DROP_AVOIDANCE_DIRECTIONS]).toEqual(['right', 'down', 'left', 'up'])
  })
})

describe('computeCanvasDropAvoidance：固定障碍保护', () => {
  it('17. Drop 节点为绝对锚点，即便 nodes 中 isPositionManual=false 也不移动', () => {
    const a = drop('A', 0, 0)
    const input: CanvasDropAvoidanceInput = {
      drop: a,
      nodes: [
        { id: 'A', positionX: 0, positionY: 0, width: 240, height: 180, isPositionManual: false },
        node('B', 0, 0)
      ]
    }
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    expect(plan.moves.map((move) => move.id)).toEqual(['B'])
    expect(a).toEqual({ id: 'A', x: 0, y: 0, width: 240, height: 180 })
  })

  it('18. Manual 节点不被移动：与 Drop 冲突时降级', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop(),
      nodes: [node('B', 0, 0, 100, 100, true), node('C', 0, 0, 100, 60, false)]
    }
    const plan = computeCanvasDropAvoidance(input)
    expect(plan.status).toBe('degraded')
    expect(plan.moves).toEqual([])
    expect(plan.unresolvedConflicts).toBe(2)
  })

  it('19. 多个 Manual 节点形成阻挡：无完整方案时降级', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop(),
      nodes: [
        node('B', 0, 0, 100, 100, false),
        // 围绕 B 的四向一圈 Manual 节点，外侧候选已超过 MAX_SINGLE_NODE_SHIFT。
        node('M1', 256, 0, 100, 100, true),
        node('M2', 0, 196, 100, 100, true),
        node('M3', -116, 0, 100, 100, true),
        node('M4', 0, -116, 100, 100, true),
        node('M5', -232, 0, 100, 100, true),
        node('M6', 0, 312, 100, 100, true),
        node('M7', 0, -232, 100, 100, true)
      ]
    }
    const plan = computeCanvasDropAvoidance(input)
    expect(plan.status).toBe('degraded')
    expect(plan.moves).toEqual([])
  })

  it('20. Notes 静态障碍不被穿越', () => {
    const input = onlyDirectionInput('right')
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    expect(plan.moves[0].to).toEqual({ x: 256, y: 0 })
    for (const obstacle of input.staticObstacles ?? []) {
      expect(intersects({ ...plan.moves[0].to, width: 100, height: 100 }, obstacle, PLACEMENT.gap)).toBe(false)
    }
  })

  it('21. Journey occupied 静态障碍不被穿越', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 248, 0)],
      // 模拟 Journey Group 视觉占用包围盒，封闭右/左/上，仅下方放行。
      staticObstacles: [
        { x: 240, y: 196, width: 400, height: 120 },
        { x: -260, y: -100, width: 200, height: 300 },
        { x: 200, y: -300, width: 300, height: 200 }
      ]
    }
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    expect(plan.moves[0].to).toEqual({ x: 256, y: 0 })
  })

  it('22. 局部范围外节点仍作为固定障碍且不被移动', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [
        node('B', 248, 0),
        node('F', 900, -200, 240, 300, false) // x=900 > localBounds.right=880 → 范围外固定障碍
      ]
    }
    expect(isInsideCanvasDropAvoidanceBounds(rectOf(input.nodes[1]), input.drop)).toBe(false)
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    expect(plan.moves.map((move) => move.id)).toEqual(['B'])
  })
})

describe('computeCanvasDropAvoidance：有界连锁避让', () => {
  it('23. 两节点直接冲突：单次避让即可消解', () => {
    const input: CanvasDropAvoidanceInput = { drop: drop(), nodes: [node('B', 248, 0)] }
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    expect(plan.moves).toHaveLength(1)
  })

  it('24. 三节点连锁冲突：允许自动节点形成移动依赖（B 推 C）', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 248, 0), node('C', 256, 0)],
      // 封闭 B 的右以外方向，强制 B 进入 C 所在位置，从而触发 C 的连锁移动。
      staticObstacles: [
        { x: 240, y: 196, width: 200, height: 100 },
        { x: -260, y: -100, width: 200, height: 300 },
        { x: 200, y: -300, width: 300, height: 200 }
      ]
    }
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    expect(plan.moves).toEqual([
      { id: 'B', from: { x: 248, y: 0 }, to: { x: 256, y: 0 } },
      { id: 'C', from: { x: 256, y: 0 }, to: { x: 372, y: 0 } }
    ])
  })

  it('25a. 连锁路径被 Manual 节点阻断：Manual 不移动，改走其他合法方向', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 248, 0), node('C', 256, 0, 100, 100, true)]
    }
    const plan = computeCanvasDropAvoidance(input)
    assertValidResolvedPlan(input, plan)
    expect(plan.moves.map((move) => move.id)).toEqual(['B'])
  })

  it('25b. 连锁路径被 Manual 节点完全阻断：降级且零邻近移动', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 248, 0), node('C', 256, 0, 100, 100, true)],
      staticObstacles: [
        { x: 240, y: 196, width: 200, height: 100 },
        { x: -260, y: -100, width: 200, height: 300 },
        { x: 200, y: -300, width: 300, height: 200 },
        { x: 372, y: 0, width: 400, height: 100 }, // 封闭 Manual C 右侧的后续候选
        { x: 240, y: 312, width: 200, height: 100 } // 封闭下侧 312
      ]
    }
    const plan = computeCanvasDropAvoidance(input)
    expect(plan.status).toBe('degraded')
    expect(plan.moves).toEqual([])
  })

  it('26. 达到最大传播深度（2）：必须传播到第三层时降级', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 248, 0), node('C', 256, 0), node('D', 688, 0)],
      staticObstacles: [
        { x: -100, y: -120, width: 1200, height: 100 }, // 上墙
        { x: -100, y: -236, width: 1200, height: 100 }, // 外层上墙（封闭 -236）
        { x: -100, y: 196, width: 1200, height: 100 }, // 下墙
        { x: -100, y: 312, width: 1200, height: 100 }, // 外层下墙（封闭 312）
        { x: -300, y: -120, width: 200, height: 300 }, // 左墙
        { x: 372, y: 0, width: 100, height: 100 }, // 阻断 B/C 直接跳过 C
        { x: 488, y: 0, width: 100, height: 100 } // 阻断 C 停在 488
      ]
    }
    expect(MAX_PROPAGATION_DEPTH).toBe(2)
    const plan = computeCanvasDropAvoidance(input)
    expect(plan.status).toBe('degraded')
    expect(plan.moves).toEqual([])
  })

  it('27. 达到最大可移动节点数（6）：7 个独立冲突无完整方案则降级', () => {
    const seven = Array.from({ length: 7 }, (_, index) =>
      node(`N${index}`, 232, index * 26, 100, 10)
    )
    const six = seven.slice(0, MAX_MOVED_NODES)
    const solvable: CanvasDropAvoidanceInput = { drop: drop(), nodes: six }
    const solved = computeCanvasDropAvoidance(solvable)
    assertValidResolvedPlan(solvable, solved)
    expect(solved.moves).toHaveLength(MAX_MOVED_NODES)

    const overLimit: CanvasDropAvoidanceInput = { drop: drop(), nodes: seven }
    const plan = computeCanvasDropAvoidance(overLimit)
    expect(plan.status).toBe('degraded')
    expect(plan.moves).toEqual([])
    expect(plan.unresolvedConflicts).toBe(7)
  })

  it('28. 超过最大单节点移动距离（320）：所有合法候选均超限时降级', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 0, 0, 240, 180)],
      staticObstacles: [
        { x: 256, y: 0, width: 240, height: 180 },
        { x: 0, y: 196, width: 240, height: 180 },
        { x: -256, y: 0, width: 240, height: 180 },
        { x: 0, y: -196, width: 240, height: 180 }
      ]
    }
    expect(MAX_SINGLE_NODE_SHIFT).toBe(320)
    const plan = computeCanvasDropAvoidance(input)
    expect(plan.status).toBe('degraded')
    expect(plan.moves).toEqual([])
  })

  it('29. 循环依赖不会造成死循环：互相阻挡的可移动节点具备确定性结果', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 248, 0), node('C', 256, 0)],
      staticObstacles: [
        { x: -300, y: -120, width: 200, height: 300 },
        { x: 256, y: -116, width: 100, height: 100 },
        { x: 256, y: 116, width: 100, height: 100 }
      ]
    }
    const first = computeCanvasDropAvoidance(input)
    expect(['resolved', 'degraded']).toContain(first.status)
    if (first.status === 'resolved') assertValidResolvedPlan(input, first)
    for (let index = 0; index < 20; index += 1) {
      expect(computeCanvasDropAvoidance(input)).toEqual(first)
    }
  })

  it('30. 无完整合法方案时返回 degraded 且 moves 为空', () => {
    const input: CanvasDropAvoidanceInput = {
      drop: drop('A', 0, 0, 240, 180),
      nodes: [node('B', 0, 0), node('C', 256, 0, 100, 100, true)],
      staticObstacles: [
        { x: 0, y: 196, width: 240, height: 180 },
        { x: -256, y: 0, width: 240, height: 180 },
        { x: 0, y: -196, width: 240, height: 180 },
        { x: 0, y: -312, width: 240, height: 180 }
      ]
    }
    const plan = computeCanvasDropAvoidance(input)
    expect(plan.status).toBe('degraded')
    expect(plan.moves).toEqual([])
    expect(plan.unresolvedConflicts).toBeGreaterThan(0)
  })
})

describe('computeCanvasDropAvoidance：数据安全', () => {
  const sample: CanvasDropAvoidanceInput = {
    drop: drop('A', 0, 0, 240, 180),
    nodes: [node('B', 248, 0), node('C', 256, 0), node('M', 0, 300, 100, 100, true)],
    staticObstacles: [{ x: 600, y: 0, width: 80, height: 80 }]
  }

  it('31. 输入对象与数组未被修改', () => {
    const before = JSON.stringify(sample)
    computeCanvasDropAvoidance(sample)
    expect(JSON.stringify(sample)).toBe(before)
  })

  it('32-33. 不修改节点宽高与 isPositionManual', () => {
    const snapshot = sample.nodes.map((item) => ({ ...item }))
    const plan = computeCanvasDropAvoidance(sample)
    expect(sample.nodes).toEqual(snapshot)
    expect(plan.status).toBe('resolved')
    for (const move of plan.moves) {
      const original = sample.nodes.find((item) => item.id === move.id)!
      expect(original.width).toBeGreaterThan(0)
      expect(original.height).toBeGreaterThan(0)
      expect(typeof original.isPositionManual).toBe('boolean')
    }
  })

  it('34-35. 输出节点 ID 唯一且不包含 Drop 节点', () => {
    const plan = computeCanvasDropAvoidance(sample)
    const ids = plan.moves.map((move) => move.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).not.toContain('A')
  })

  it('36. 输出位移均满足最大距离上限', () => {
    const plan = computeCanvasDropAvoidance(sample)
    for (const move of plan.moves) {
      expect(Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)).toBeLessThanOrEqual(
        MAX_SINGLE_NODE_SHIFT
      )
    }
  })

  it('37. resolved 输出经过完整碰撞与间距验证', () => {
    assertValidResolvedPlan(sample, computeCanvasDropAvoidance(sample))
  })
})
