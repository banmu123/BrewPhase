import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  canvasJourneyEventUnpinSchema,
  canvasJourneyUnpinSchema,
  type CanvasJourney,
  type CanvasJourneyPlacement
} from '@shared/contracts'
import {
  buildJourneyEventUnpinExpected,
  buildJourneyUnpinExpectedGroup,
  classifyJourneyUnpinError,
  isJourneyUnpinStaleError,
  summarizeJourneyUnpin
} from '../../src/renderer/src/features/canvas/journey-unpin-ui'

/**
 * Phase 3 Batch 6.3.3.1：Journey Unpin UI 纯逻辑测试。
 *
 * 真实 DTO 字段（canvasJourneyPlacementSchema）：
 * - `journey.placement` 是分组行（event_id === null）；
 * - `journey.nodes` 是事件摆位（event_id !== null）；
 * - expected 合约只有 positionX / positionY / updatedAt，不含 is_position_manual。
 */

const CANVAS_ID = '11111111-1111-4111-8111-111111111111'
const JOURNEY_ID = '22222222-2222-4222-8222-222222222222'

function makePlacement(overrides: Partial<CanvasJourneyPlacement> = {}): CanvasJourneyPlacement {
  return {
    id: randomUUID(),
    canvas_id: CANVAS_ID,
    journey_id: JOURNEY_ID,
    event_id: null,
    position_x: 100,
    position_y: 200,
    width: 240,
    height: 120,
    z_index: 0,
    collapsed: false,
    is_position_manual: false,
    updated_at: 1_700_000_000_000,
    ...overrides
  }
}

function makeEventPlacement(
  overrides: Partial<CanvasJourneyPlacement> = {}
): CanvasJourneyPlacement {
  return makePlacement({ event_id: randomUUID(), ...overrides })
}

function makeJourney(
  params: {
    placement?: Partial<CanvasJourneyPlacement>
    nodes?: CanvasJourneyPlacement[]
    events?: CanvasJourney['events']
  } = {}
): CanvasJourney {
  return {
    placement: makePlacement(params.placement),
    journey: null,
    events: params.events ?? [],
    edges: [],
    nodes: params.nodes ?? [],
    links: []
  }
}

// ================================================================
// A. 固定状态摘要
// ================================================================

describe('summarizeJourneyUnpin — A. 固定状态摘要', () => {
  it('Group 固定、所有 Event 未固定', () => {
    const nodes = [
      makeEventPlacement({ is_position_manual: false }),
      makeEventPlacement({ is_position_manual: false })
    ]
    const summary = summarizeJourneyUnpin(makeJourney({ placement: { is_position_manual: true }, nodes }))
    expect(summary).toEqual({
      groupIsManual: true,
      manualEventCount: 0,
      totalEventCount: 2,
      canUnpinJourney: true
    })
  })

  it('Group 未固定、部分 Event 固定', () => {
    const nodes = [
      makeEventPlacement({ is_position_manual: true }),
      makeEventPlacement({ is_position_manual: false }),
      makeEventPlacement({ is_position_manual: true })
    ]
    const summary = summarizeJourneyUnpin(
      makeJourney({ placement: { is_position_manual: false }, nodes })
    )
    expect(summary).toEqual({
      groupIsManual: false,
      manualEventCount: 2,
      totalEventCount: 3,
      canUnpinJourney: true
    })
  })

  it('Group 与 Event 全部固定', () => {
    const nodes = [
      makeEventPlacement({ is_position_manual: true }),
      makeEventPlacement({ is_position_manual: true })
    ]
    const summary = summarizeJourneyUnpin(makeJourney({ placement: { is_position_manual: true }, nodes }))
    expect(summary).toEqual({
      groupIsManual: true,
      manualEventCount: 2,
      totalEventCount: 2,
      canUnpinJourney: true
    })
  })

  it('Group 与 Event 全部未固定', () => {
    const nodes = [
      makeEventPlacement({ is_position_manual: false }),
      makeEventPlacement({ is_position_manual: false })
    ]
    const summary = summarizeJourneyUnpin(
      makeJourney({ placement: { is_position_manual: false }, nodes })
    )
    expect(summary).toEqual({
      groupIsManual: false,
      manualEventCount: 0,
      totalEventCount: 2,
      canUnpinJourney: false
    })
  })

  it('空 Journey（无任何事件摆位）', () => {
    const unpinned = summarizeJourneyUnpin(
      makeJourney({ placement: { is_position_manual: false }, nodes: [] })
    )
    expect(unpinned).toEqual({
      groupIsManual: false,
      manualEventCount: 0,
      totalEventCount: 0,
      canUnpinJourney: false
    })
    const groupPinned = summarizeJourneyUnpin(
      makeJourney({ placement: { is_position_manual: true }, nodes: [] })
    )
    expect(groupPinned).toEqual({
      groupIsManual: true,
      manualEventCount: 0,
      totalEventCount: 0,
      canUnpinJourney: true
    })
  })

  it('journey.events 有内容但无事件摆位时，事件总数只看 placement（nodes）', () => {
    const journey = makeJourney({
      placement: { is_position_manual: false },
      nodes: [],
      events: [
        {
          id: randomUUID(),
          journey_id: JOURNEY_ID,
          sequence: 1,
          type: 'tool_call',
          title: 'event',
          summary: '',
          metadata: null,
          created_at: 1,
          updated_at: 1
        } as unknown as CanvasJourney['events'][number]
      ]
    })
    expect(summarizeJourneyUnpin(journey)).toEqual({
      groupIsManual: false,
      manualEventCount: 0,
      totalEventCount: 0,
      canUnpinJourney: false
    })
  })

  it('is_position_manual 缺失（undefined / 无字段）一律视为未固定', () => {
    const groupMissing = makePlacement()
    delete (groupMissing as { is_position_manual?: boolean }).is_position_manual
    const nodeMissing = makeEventPlacement()
    delete (nodeMissing as { is_position_manual?: boolean }).is_position_manual
    const summary = summarizeJourneyUnpin({
      ...makeJourney(),
      placement: groupMissing,
      nodes: [nodeMissing]
    })
    expect(summary).toEqual({
      groupIsManual: false,
      manualEventCount: 0,
      totalEventCount: 1,
      canUnpinJourney: false
    })
  })

  it('非严格布尔值（truthy 但不等于 true）不算固定', () => {
    const weirdValues = [1, 'true', {}, [], 'yes', 0, null] as unknown[]
    for (const value of weirdValues) {
      const group = makePlacement({ is_position_manual: value as boolean })
      const node = makeEventPlacement({ is_position_manual: value as boolean })
      const summary = summarizeJourneyUnpin({
        ...makeJourney(),
        placement: group,
        nodes: [node]
      })
      expect(summary.groupIsManual).toBe(false)
      expect(summary.manualEventCount).toBe(0)
      expect(summary.totalEventCount).toBe(1)
      expect(summary.canUnpinJourney).toBe(false)
    }
  })

  it('严格 true 才计数：混合有效布尔与非法值', () => {
    const nodes = [
      makeEventPlacement({ is_position_manual: true }),
      makeEventPlacement({ is_position_manual: 1 as unknown as boolean }),
      makeEventPlacement({ is_position_manual: 'true' as unknown as boolean }),
      makeEventPlacement({ is_position_manual: false }),
      makeEventPlacement({ is_position_manual: true })
    ]
    const summary = summarizeJourneyUnpin(
      makeJourney({ placement: { is_position_manual: true }, nodes })
    )
    expect(summary).toEqual({
      groupIsManual: true,
      manualEventCount: 2,
      totalEventCount: 5,
      canUnpinJourney: true
    })
  })
})

// ================================================================
// B. 单 Event expected
// ================================================================

describe('buildJourneyEventUnpinExpected — B. 单 Event expected 构造', () => {
  it('严格映射 position_x / position_y / updated_at，ID 正确且不含多余字段', () => {
    const eventId = randomUUID()
    const placement = makePlacement({
      event_id: eventId,
      position_x: 12.5,
      position_y: -30,
      updated_at: 1_700_123_456_789
    })
    const journey = makeJourney({ nodes: [placement] })

    const result = buildJourneyEventUnpinExpected(journey, eventId)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.eventId).toBe(eventId)
    expect(result.expected).toEqual({
      positionX: 12.5,
      positionY: -30,
      updatedAt: 1_700_123_456_789
    })
    expect(Object.keys(result.expected).sort()).toEqual(['positionX', 'positionY', 'updatedAt'])
    expect('is_position_manual' in result.expected).toBe(false)
    expect('eventId' in result.expected).toBe(false)

    // 真实 IPC schema 校验通过（含 .strict()）
    const parsed = canvasJourneyEventUnpinSchema.safeParse({
      canvasId: CANVAS_ID,
      journeyId: JOURNEY_ID,
      eventId,
      expected: result.expected
    })
    expect(parsed.success).toBe(true)
  })

  it('坐标 0 与负数、时间戳保持原值，不发生隐式转换', () => {
    const eventId = randomUUID()
    const placement = makePlacement({
      event_id: eventId,
      position_x: 0,
      position_y: 0,
      updated_at: 0
    })
    const result = buildJourneyEventUnpinExpected(
      makeJourney({ nodes: [placement] }),
      eventId
    )
    expect(result).toEqual({
      ok: true,
      eventId,
      expected: { positionX: 0, positionY: 0, updatedAt: 0 }
    })
    const parsed = canvasJourneyEventUnpinSchema.safeParse({
      canvasId: CANVAS_ID,
      journeyId: JOURNEY_ID,
      eventId,
      expected: result.ok ? result.expected : undefined
    })
    expect(parsed.success).toBe(true)
  })

  it('is_position_manual 无论 true / false 都不进入 expected（合约 expected 无 manual 字段）', () => {
    const eventId = randomUUID()
    const manualResult = buildJourneyEventUnpinExpected(
      makeJourney({ nodes: [makePlacement({ event_id: eventId, is_position_manual: true })] }),
      eventId
    )
    const autoResult = buildJourneyEventUnpinExpected(
      makeJourney({ nodes: [makePlacement({ event_id: eventId, is_position_manual: false })] }),
      eventId
    )
    expect(manualResult.ok).toBe(true)
    expect(autoResult.ok).toBe(true)
    if (manualResult.ok && autoResult.ok) {
      expect(manualResult.expected).toEqual(autoResult.expected)
    }
  })

  it('目标事件摆位缺失时拒绝生成（不返回部分 expected）', () => {
    const journey = makeJourney({ nodes: [makeEventPlacement()] })
    const missingId = randomUUID()
    const result = buildJourneyEventUnpinExpected(journey, missingId)
    expect(result).toEqual({ ok: false, reason: 'missing-placement' })
    expect('expected' in result).toBe(false)
  })

  it('eventId 为空或非字符串时拒绝生成', () => {
    const journey = makeJourney({ nodes: [makeEventPlacement()] })
    expect(buildJourneyEventUnpinExpected(journey, '')).toEqual({
      ok: false,
      reason: 'missing-event-id'
    })
    expect(buildJourneyEventUnpinExpected(journey, undefined as unknown as string)).toEqual({
      ok: false,
      reason: 'missing-event-id'
    })
  })

  it('必要基线缺失或非法时拒绝（不填 0、不自动生成 updated_at）', () => {
    const eventId = randomUUID()
    const base = { event_id: eventId }

    const invalidPositions = [
      undefined,
      null,
      '12',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY
    ] as unknown[]
    for (const value of invalidPositions) {
      const x = buildJourneyEventUnpinExpected(
        makeJourney({ nodes: [makePlacement({ ...base, position_x: value as number })] }),
        eventId
      )
      expect(x).toEqual({ ok: false, reason: 'invalid-position' })
      const y = buildJourneyEventUnpinExpected(
        makeJourney({ nodes: [makePlacement({ ...base, position_y: value as number })] }),
        eventId
      )
      expect(y).toEqual({ ok: false, reason: 'invalid-position' })
    }

    const invalidTimestamps = [
      undefined,
      null,
      '1700000000000',
      1.5,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY
    ] as unknown[]
    for (const value of invalidTimestamps) {
      const result = buildJourneyEventUnpinExpected(
        makeJourney({ nodes: [makePlacement({ ...base, updated_at: value as number })] }),
        eventId
      )
      expect(result).toEqual({ ok: false, reason: 'invalid-updated-at' })
      expect('expected' in result).toBe(false)
    }
  })

  it('placement 身份与所属 Journey / Canvas 不一致时拒绝生成', () => {
    const eventId = randomUUID()

    const wrongJourney = makeJourney({
      nodes: [makePlacement({ event_id: eventId, journey_id: randomUUID() })]
    })
    expect(buildJourneyEventUnpinExpected(wrongJourney, eventId)).toEqual({
      ok: false,
      reason: 'placement-identity-mismatch'
    })

    const wrongCanvas = makeJourney({
      nodes: [makePlacement({ event_id: eventId, canvas_id: randomUUID() })]
    })
    expect(buildJourneyEventUnpinExpected(wrongCanvas, eventId)).toEqual({
      ok: false,
      reason: 'placement-identity-mismatch'
    })

    const badGroup = makeJourney({
      placement: { event_id: randomUUID() },
      nodes: [makePlacement({ event_id: eventId })]
    })
    expect(buildJourneyEventUnpinExpected(badGroup, eventId)).toEqual({
      ok: false,
      reason: 'placement-identity-mismatch'
    })

    const missingPlacementId = makeJourney({
      nodes: [makePlacement({ event_id: eventId, id: '' })]
    })
    expect(buildJourneyEventUnpinExpected(missingPlacementId, eventId)).toEqual({
      ok: false,
      reason: 'placement-identity-mismatch'
    })
  })

  it('分组行 placement 缺失时拒绝生成', () => {
    const journey = {
      ...makeJourney({ nodes: [makeEventPlacement()] }),
      placement: undefined
    } as unknown as CanvasJourney
    expect(buildJourneyEventUnpinExpected(journey, randomUUID())).toEqual({
      ok: false,
      reason: 'missing-placement'
    })
  })
})

// ================================================================
// C. Group expected
// ================================================================

describe('buildJourneyUnpinExpectedGroup — C. 整组 expected 构造', () => {
  it('包含分组行与全部事件摆位（含未固定行），且通过真实 IPC schema 校验', () => {
    const eventA = randomUUID()
    const eventB = randomUUID()
    const eventC = randomUUID()
    const nodes = [
      makePlacement({
        event_id: eventA,
        position_x: 1,
        position_y: 2,
        updated_at: 111,
        is_position_manual: true
      }),
      makePlacement({
        event_id: eventB,
        position_x: 3.5,
        position_y: -4,
        updated_at: 222,
        is_position_manual: false
      }),
      makePlacement({
        event_id: eventC,
        position_x: 5,
        position_y: 6,
        updated_at: 333,
        is_position_manual: true
      })
    ]
    const journey = makeJourney({
      placement: {
        position_x: 10,
        position_y: 20,
        updated_at: 444,
        is_position_manual: true
      },
      nodes
    })

    const result = buildJourneyUnpinExpectedGroup(journey)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const sortedIds = [eventA, eventB, eventC].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    expect(result.expected.group).toEqual({ positionX: 10, positionY: 20, updatedAt: 444 })
    expect(result.expected.events.map((item) => item.eventId)).toEqual(sortedIds)
    expect(new Map(result.expected.events.map((item) => [item.eventId, item]))).toEqual(
      new Map([
        [eventA, { eventId: eventA, positionX: 1, positionY: 2, updatedAt: 111 }],
        [eventB, { eventId: eventB, positionX: 3.5, positionY: -4, updatedAt: 222 }],
        [eventC, { eventId: eventC, positionX: 5, positionY: 6, updatedAt: 333 }]
      ])
    )
    // 未固定行（B）同样在基线内
    expect(result.expected.events.some((item) => item.eventId === eventB)).toBe(true)
    expect(result.expected.events).toHaveLength(3)
    expect(new Set(result.expected.events.map((item) => item.eventId)).size).toBe(3)

    // 输出严格只含合约字段（无 placementId / kind / is_position_manual）
    expect(Object.keys(result.expected).sort()).toEqual(['events', 'group'])
    expect(Object.keys(result.expected.group).sort()).toEqual([
      'positionX',
      'positionY',
      'updatedAt'
    ])
    for (const item of result.expected.events) {
      expect(Object.keys(item).sort()).toEqual(['eventId', 'positionX', 'positionY', 'updatedAt'])
    }

    const parsed = canvasJourneyUnpinSchema.safeParse({
      canvasId: CANVAS_ID,
      journeyId: JOURNEY_ID,
      expected: result.expected
    })
    expect(parsed.success).toBe(true)
  })

  it('输入顺序变化（逆序 nodes）不造成遗漏且输出一致', () => {
    const nodes = Array.from({ length: 5 }, (_, index) =>
      makePlacement({
        event_id: randomUUID(),
        position_x: index,
        position_y: index * 2,
        updated_at: index * 100,
        is_position_manual: index % 2 === 0
      })
    )
    const journey = makeJourney({ nodes })
    const reversed = makeJourney({ nodes: [...nodes].reverse() })
    const first = buildJourneyUnpinExpectedGroup(journey)
    const second = buildJourneyUnpinExpectedGroup(reversed)
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (first.ok && second.ok) {
      expect(second.expected).toEqual(first.expected)
      expect(first.expected.events).toHaveLength(5)
    }
  })

  it('空事件列表（空 Journey）是合法的：仅包含分组行', () => {
    const journey = makeJourney({
      placement: { position_x: 7, position_y: 8, updated_at: 9 },
      nodes: []
    })
    const result = buildJourneyUnpinExpectedGroup(journey)
    expect(result).toEqual({
      ok: true,
      expected: {
        group: { positionX: 7, positionY: 8, updatedAt: 9 },
        events: []
      }
    })
    const parsed = canvasJourneyUnpinSchema.safeParse({
      canvasId: CANVAS_ID,
      journeyId: JOURNEY_ID,
      expected: result.ok ? result.expected : undefined
    })
    expect(parsed.success).toBe(true)
  })

  it('重复 event_id 拒绝整组构造', () => {
    const eventId = randomUUID()
    const nodes = [
      makePlacement({ event_id: eventId }),
      makePlacement({ event_id: eventId })
    ]
    const result = buildJourneyUnpinExpectedGroup(makeJourney({ nodes }))
    expect(result).toEqual({ ok: false, reason: 'duplicate-event-id' })
    expect('expected' in result).toBe(false)
  })

  it('重复 placement.id 拒绝整组构造', () => {
    const sharedPlacementId = randomUUID()
    const nodes = [
      makePlacement({ id: sharedPlacementId, event_id: randomUUID() }),
      makePlacement({ id: sharedPlacementId, event_id: randomUUID() })
    ]
    const result = buildJourneyUnpinExpectedGroup(makeJourney({ nodes }))
    expect(result).toEqual({ ok: false, reason: 'duplicate-placement-id' })
    expect('expected' in result).toBe(false)
  })

  it('事件摆位缺少 event_id 时拒绝（不静默跳过）', () => {
    const nodes = [
      makePlacement({ event_id: null }),
      makePlacement({ event_id: randomUUID() })
    ]
    const result = buildJourneyUnpinExpectedGroup(makeJourney({ nodes }))
    expect(result).toEqual({ ok: false, reason: 'missing-event-id' })

    const blank = makeJourney({ nodes: [makePlacement({ event_id: '' })] })
    expect(buildJourneyUnpinExpectedGroup(blank)).toEqual({
      ok: false,
      reason: 'missing-event-id'
    })
  })

  it('成员 placement 身份与分组行不一致时整组失败', () => {
    const wrongJourney = makeJourney({
      nodes: [
        makePlacement({ event_id: randomUUID() }),
        makePlacement({ event_id: randomUUID(), journey_id: randomUUID() })
      ]
    })
    expect(buildJourneyUnpinExpectedGroup(wrongJourney)).toEqual({
      ok: false,
      reason: 'placement-identity-mismatch'
    })

    const wrongCanvas = makeJourney({
      nodes: [makePlacement({ event_id: randomUUID(), canvas_id: randomUUID() })]
    })
    expect(buildJourneyUnpinExpectedGroup(wrongCanvas)).toEqual({
      ok: false,
      reason: 'placement-identity-mismatch'
    })
  })

  it('分组行不是分组行（event_id 非 null）时整组失败', () => {
    const result = buildJourneyUnpinExpectedGroup(
      makeJourney({
        placement: { event_id: randomUUID() },
        nodes: [makePlacement({ event_id: randomUUID() })]
      })
    )
    expect(result).toEqual({ ok: false, reason: 'placement-identity-mismatch' })
  })

  it('任一行必要字段非法时整组失败，不返回部分 expected', () => {
    const badPosition = makeJourney({
      nodes: [
        makePlacement({ event_id: randomUUID() }),
        makePlacement({ event_id: randomUUID(), position_x: Number.NaN })
      ]
    })
    expect(buildJourneyUnpinExpectedGroup(badPosition)).toEqual({
      ok: false,
      reason: 'invalid-position'
    })
    expect('expected' in buildJourneyUnpinExpectedGroup(badPosition)).toBe(false)

    const badTimestamp = makeJourney({
      nodes: [
        makePlacement({ event_id: randomUUID(), updated_at: 1.5 }),
        makePlacement({ event_id: randomUUID() })
      ]
    })
    expect(buildJourneyUnpinExpectedGroup(badTimestamp)).toEqual({
      ok: false,
      reason: 'invalid-updated-at'
    })

    const badGroup = makeJourney({
      placement: { updated_at: -1 },
      nodes: [makePlacement({ event_id: randomUUID() })]
    })
    expect(buildJourneyUnpinExpectedGroup(badGroup)).toEqual({
      ok: false,
      reason: 'invalid-updated-at'
    })
  })

  it('分组行缺失时拒绝构造', () => {
    const journey = {
      ...makeJourney({ nodes: [makeEventPlacement()] }),
      placement: undefined
    } as unknown as CanvasJourney
    expect(buildJourneyUnpinExpectedGroup(journey)).toEqual({
      ok: false,
      reason: 'missing-placement'
    })
  })
})

// ================================================================
// D. 错误分类
// ================================================================

describe('Journey Unpin 错误分类 — D. STALE 语义', () => {
  it('Error("STALE_RECORD: ...") 分类为 stale', () => {
    const error = new Error('STALE_RECORD: journey event placement state changed')
    expect(isJourneyUnpinStaleError(error)).toBe(true)
    expect(classifyJourneyUnpinError(error)).toBe('stale')
  })

  it('沿用既有 includes 语义：消息任意位置包含 STALE_RECORD 即 stale', () => {
    for (const message of [
      'STALE_RECORD: x',
      'prefix STALE_RECORD suffix',
      'STALE_UNDO: STALE_RECORD: no active undo record'
    ]) {
      expect(classifyJourneyUnpinError(new Error(message))).toBe('stale')
    }
  })

  it('普通 Error 与空消息分类为 error', () => {
    expect(classifyJourneyUnpinError(new Error('boom'))).toBe('error')
    expect(classifyJourneyUnpinError(new Error(''))).toBe('error')
    expect(isJourneyUnpinStaleError(new Error('NOT_FOUND: canvas missing'))).toBe(false)
  })

  it('非 Error 输入一律分类为 error（不扩大既有语义）', () => {
    const inputs: unknown[] = [
      'STALE_RECORD: string',
      { message: 'STALE_RECORD: object' },
      null,
      undefined,
      0,
      true,
      ['STALE_RECORD']
    ]
    for (const input of inputs) {
      expect(isJourneyUnpinStaleError(input)).toBe(false)
      expect(classifyJourneyUnpinError(input)).toBe('error')
    }
  })

  it('不检查 cause 链：外层 Error 自身消息不含 STALE_RECORD 时为 error', () => {
    const wrapped = new Error('wrapper', {
      cause: new Error('STALE_RECORD: inner')
    })
    expect(classifyJourneyUnpinError(wrapped)).toBe('error')
  })

  it('非标准 name 但仍是 Error 且消息包含 STALE_RECORD 时仍为 stale', () => {
    const error = new Error('STALE_RECORD: stale')
    error.name = 'ApplicationError'
    expect(classifyJourneyUnpinError(error)).toBe('stale')
  })
})
