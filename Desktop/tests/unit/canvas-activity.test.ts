import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  affectedNodeIdsOf,
  canvasActivityEventSchema,
  type CanvasActivityEvent
} from '../../src/shared/contracts'
import { CanvasActivityHub } from '../../src/main/application/events/canvas-activity-hub'
import {
  edgePulses,
  pulseDots,
  pulsePhase,
  pulsePositions,
  prefersReducedMotion,
  staticEmphasisOpacity
} from '../../src/renderer/src/features/canvas/canvas-edge-pulse'
import { getCanvasEdgeGeometry, pointOnQuadratic } from '../../src/shared/domain/canvas-edge-geometry'

/**
 * Canvas Activity（Phase 1）：
 * - 事件契约：类型正确、必需字段完整、来源固定 'mcp'、无效载荷拒绝；
 * - Hub：环形缓存（50 条 / 5 分钟）、订阅、按画布 recent；
 * - 脉冲：双向相位落在真实曲线上、到期停止、reduced-motion 静态降级。
 */

const UUID_A = 'a1a1a1a1-1111-4111-8111-000000000001'
const UUID_B = 'a1a1a1a1-1111-4111-8111-000000000002'
const UUID_C = 'a1a1a1a1-1111-4111-8111-000000000003'

function sampleEvent(overrides: Partial<CanvasActivityEvent> = {}): CanvasActivityEvent {
  return {
    eventId: UUID_A,
    canvasId: UUID_C,
    source: 'mcp',
    operation: {
      kind: 'edge_created',
      edgeId: UUID_B,
      fromNodeId: UUID_A,
      toNodeId: 'a1a1a1a1-1111-4111-8111-000000000009',
      relationshipType: 'related'
    },
    timestamp: 1_700_000_000_000,
    affectedNodeIds: [UUID_A, 'a1a1a1a1-1111-4111-8111-000000000009'],
    ...overrides
  }
}

describe('canvasActivityEventSchema', () => {
  it('合法事件通过校验', () => {
    expect(canvasActivityEventSchema.safeParse(sampleEvent()).success).toBe(true)
  })

  it('source 不能伪造：非 mcp 枚举值拒绝', () => {
    const forged = sampleEvent({ source: 'user' as never })
    expect(canvasActivityEventSchema.safeParse(forged).success).toBe(false)
  })

  it('缺少必需字段拒绝（node_added 无坐标 / edge_created 无关系类型）', () => {
    const missingCoords = sampleEvent({
      operation: { kind: 'node_added', nodeId: UUID_A, recordId: UUID_B, title: 'x', y: 0 } as never
    })
    expect(canvasActivityEventSchema.safeParse(missingCoords).success).toBe(false)
    const missingType = sampleEvent({
      operation: {
        kind: 'edge_created',
        edgeId: UUID_B,
        fromNodeId: UUID_A,
        toNodeId: UUID_C,
        relationshipType: ''
      } as never
    })
    expect(canvasActivityEventSchema.safeParse(missingType).success).toBe(false)
  })

  it('非法 uuid / 非有限坐标拒绝', () => {
    const badUuid = sampleEvent({ canvasId: 'not-a-uuid' })
    expect(canvasActivityEventSchema.safeParse(badUuid).success).toBe(false)
    const badCoord = sampleEvent({
      operation: {
        kind: 'node_added',
        nodeId: UUID_A,
        recordId: UUID_B,
        title: 't',
        x: Number.NaN,
        y: 0
      } as never
    })
    expect(canvasActivityEventSchema.safeParse(badCoord).success).toBe(false)
  })

  it('nodes_arranged 空位移数组拒绝（没有真实移动就不该有事件）', () => {
    const emptyMoves = sampleEvent({ operation: { kind: 'nodes_arranged', moves: [] } as never })
    expect(canvasActivityEventSchema.safeParse(emptyMoves).success).toBe(false)
  })
})

describe('affectedNodeIdsOf', () => {
  it('各操作映射正确的受影响节点', () => {
    expect(affectedNodeIdsOf({ kind: 'node_added', nodeId: UUID_A, recordId: UUID_B, title: 't', x: 0, y: 0 })).toEqual([UUID_A])
    expect(
      affectedNodeIdsOf({ kind: 'edge_created', edgeId: UUID_C, fromNodeId: UUID_A, toNodeId: UUID_B, relationshipType: 'related' })
    ).toEqual([UUID_A, UUID_B])
    expect(affectedNodeIdsOf({ kind: 'nodes_arranged', moves: [{ nodeId: UUID_A, fromX: 0, fromY: 0, toX: 1, toY: 1 }] })).toEqual([UUID_A])
    expect(affectedNodeIdsOf({ kind: 'note_created', noteId: UUID_C, title: 'n', x: 0, y: 0 })).toEqual([])
    expect(affectedNodeIdsOf({ kind: 'node_annotated', nodeId: UUID_A })).toEqual([UUID_A])
  })
})

describe('CanvasActivityHub', () => {
  it('publish 通知订阅者，recent 按画布过滤且新→旧', () => {
    const hub = new CanvasActivityHub()
    const received: CanvasActivityEvent[] = []
    hub.subscribe((event) => received.push(event))
    const first = sampleEvent({ eventId: UUID_A, canvasId: UUID_C, timestamp: 1 })
    const second = sampleEvent({ eventId: UUID_B, canvasId: UUID_C, timestamp: 2 })
    const otherCanvas = sampleEvent({ eventId: UUID_C, canvasId: 'b2b2b2b2-2222-4222-8222-000000000002', timestamp: 3 })
    hub.publish(first)
    hub.publish(second)
    hub.publish(otherCanvas)
    expect(received).toHaveLength(3)
    const recent = hub.recent(UUID_C)
    expect(recent.map((event) => event.eventId)).toEqual([UUID_B, UUID_A])
  })

  it('缓存上限 50 条：超过后最旧的被丢弃', () => {
    const hub = new CanvasActivityHub()
    for (let index = 0; index < 55; index += 1) {
      hub.publish(
        sampleEvent({
          eventId: `a1a1a1a1-1111-4111-8111-0000000000${String(index).padStart(2, '0')}`,
          timestamp: index
        })
      )
    }
    const recent = hub.recent(UUID_C)
    expect(recent).toHaveLength(50)
    expect(recent[0].eventId).toBe('a1a1a1a1-1111-4111-8111-000000000054')
  })

  it('TTL 5 分钟：过期事件从 recent 消失', () => {
    const hub = new CanvasActivityHub()
    hub.publish(sampleEvent({ timestamp: 0 }))
    expect(hub.recent(UUID_C, Date.now())).toHaveLength(1)
    // recent 的 now 参数由调用方传入：模拟 6 分钟后读取
    expect(hub.recent(UUID_C, Date.now() + 6 * 60 * 1000)).toHaveLength(0)
  })

  it('订阅可退订', () => {
    const hub = new CanvasActivityHub()
    const received: CanvasActivityEvent[] = []
    const unsubscribe = hub.subscribe((event) => received.push(event))
    hub.publish(sampleEvent())
    unsubscribe()
    hub.publish(sampleEvent({ eventId: UUID_B }))
    expect(received).toHaveLength(1)
  })
})

describe('edge pulse', () => {
  beforeEach(() => {
    edgePulses.clearAll()
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: () => void) => {
      // 不自动执行：测试直接用可控时间调 get / phase
      void cb
      return 1
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
  })

  afterEach(() => {
    edgePulses.clearAll()
    vi.unstubAllGlobals()
  })

  it('start 后 get 返回脉冲，过期后返回 null（ticker 到期即停的语义）', () => {
    const start = 1_000_000
    edgePulses.start(UUID_B, start)
    expect(edgePulses.get(UUID_B, start + 500)).not.toBeNull()
    expect(edgePulses.get(UUID_B, start + 1_200)).toBeNull()
  })

  it('双向相位：phase 0 两点都在中点，phase 1 抵达两端', () => {
    expect(pulsePositions(0)).toEqual([
      { t: 0.5, opacity: 1 },
      { t: 0.5, opacity: 1 }
    ])
    const ends = pulsePositions(1)
    expect(ends[0].t).toBeCloseTo(0, 6)
    expect(ends[1].t).toBeCloseTo(1, 6)
    expect(ends[0].opacity).toBeCloseTo(0, 6)
  })

  it('光点落在真实曲线上（与 pointOnQuadratic 同一位置）', () => {
    const geometry = getCanvasEdgeGeometry(
      { positionX: 0, positionY: 0, width: 240, height: 180 },
      { positionX: 500, positionY: 300, width: 240, height: 180 }
    )!
    const phase = 0.4
    const positions = pulsePositions(phase)
    const dots = pulseDots(geometry, phase)
    expect(dots).toHaveLength(positions.length)
    positions.forEach(({ t }, index) => {
      const expected = pointOnQuadratic(geometry.from, geometry.control, geometry.to, t)
      expect(dots[index].x).toBeCloseTo(expected.x, 6)
      expect(dots[index].y).toBeCloseTo(expected.y, 6)
    })
  })

  it('phase 越界（事件已过期瞬间）返回 null', () => {
    const pulse = { startedAt: 0, duration: 100, span: 1 }
    expect(pulsePhase(pulse, -1)).toBeNull()
    expect(pulsePhase(pulse, 50)).not.toBeNull()
    expect(pulsePhase(pulse, 101)).toBeNull()
  })

  it('prefers-reduced-motion：脉冲降级为静态强调（span=0，无运动相位）', () => {
    vi.stubGlobal('window', { matchMedia: (query: string) => ({ matches: query.includes('reduce') }) })
    expect(prefersReducedMotion()).toBe(true)
    const start = 0
    edgePulses.start(UUID_B, start)
    const pulse = edgePulses.get(UUID_B, start + 100)
    expect(pulse).not.toBeNull()
    expect(pulse!.span).toBe(0)
    expect(pulsePhase(pulse!, start + 100)).toBeNull() // 没有运动相位
    // 静态强调透明度随时间淡出
    expect(staticEmphasisOpacity(pulse!, start)).toBeCloseTo(0.6, 6)
    expect(staticEmphasisOpacity(pulse!, start + 100)).toBeLessThan(0.6)
  })

  it('clearAll 清空全部脉冲', () => {
    edgePulses.start(UUID_B, 0)
    edgePulses.start(UUID_C, 0)
    edgePulses.clearAll()
    expect(edgePulses.get(UUID_B, 10)).toBeNull()
    expect(edgePulses.get(UUID_C, 10)).toBeNull()
  })
})
