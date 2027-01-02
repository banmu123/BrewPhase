import { describe, expect, it } from 'vitest'
import type {
  CanvasJourney,
  CanvasJourneyEventUnpinInput,
  CanvasJourneyEventUnpinResult,
  CanvasJourneyGroupUnpinResult,
  CanvasJourneyPlacement,
  CanvasJourneyUnpinInput
} from '@shared/contracts'
import type { CanvasLayoutStatusResult } from '@shared/domain/canvas-layout-plan'
import { CanvasOperationCoordinator } from '../../src/renderer/src/features/canvas/canvas-operation-coordinator'
import {
  createHistoryRefreshRegistry,
  createJourneyUnpinHandlers,
  createStatusRefreshRequest,
  type CanvasContentLoadResult,
  type JourneyUnpinHandlerDependencies,
  type JourneyUnpinHandlerResult
} from '../../src/renderer/src/features/canvas/journey-unpin-handlers'

/**
 * Phase 3 Batch 6.3.3.3：Journey Unpin Handler 编排单测。
 *
 * 全部使用真实 CanvasOperationCoordinator 实例与真实 journey-unpin-ui 纯函数
 * （expected 构造 / STALE 分类经 handler 真实调用，不 mock）；注入的仅是
 * Renderer 编排协作者（IPC 发送、loadContent、History Refresh），用可控
 * Promise 验证时序：Lease 在 loadContent 与 History Refresh 完成前必须仍然
 * 有效，两者完成后才释放。Main 数据库事务行为由既有集成测试覆盖
 * （journey-unpin-service / journey-unpin-history / journey-manual-snapshot），
 * 本文件不用 Mock 替代 Main 行为。
 */

const CANVAS_A = '11111111-1111-4111-8111-111111111111'
const CANVAS_B = '22222222-2222-4222-8222-222222222222'
const JOURNEY_A = '33333333-3333-4333-8333-333333333333'
const EVENT_1 = '44444444-4444-4444-8444-444444444444'
const EVENT_2 = '55555555-5555-4555-8555-555555555555'
const EVENT_3 = '66666666-6666-4666-8666-666666666666'

let placementCounter = 0
function placementOf(
  overrides: Partial<CanvasJourneyPlacement> & { event_id: string | null }
): CanvasJourneyPlacement {
  placementCounter += 1
  return {
    id: `placement-${placementCounter}`,
    canvas_id: CANVAS_A,
    journey_id: JOURNEY_A,
    position_x: 0,
    position_y: 0,
    width: 320,
    height: 200,
    z_index: 0,
    collapsed: false,
    is_position_manual: false,
    updated_at: 1000,
    ...overrides
  }
}

/** 真实 CanvasJourney DTO：placement 为分组行，nodes 为全部事件摆位（含未固定）。 */
function journeyDto(group: CanvasJourneyPlacement, events: CanvasJourneyPlacement[]): CanvasJourney {
  return { placement: group, journey: null, events: [], edges: [], nodes: events, links: [] }
}

function pinnedEvent(eventId: string, updatedAt: number): CanvasJourneyPlacement {
  return placementOf({ event_id: eventId, is_position_manual: true, updated_at: updatedAt })
}

function freeEvent(eventId: string, updatedAt: number): CanvasJourneyPlacement {
  return placementOf({ event_id: eventId, is_position_manual: false, updated_at: updatedAt })
}

// ---- 可控 Promise 协作者 --------------------------------------------------

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (cause: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 推进微任务队列，让 handler 的 await 续体跑完到下一个挂起点。 */
async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve()
}

function unpinEventResult(changed: boolean): CanvasJourneyEventUnpinResult {
  const row = pinnedEvent(EVENT_1, 2000)
  return {
    kind: 'event',
    canvasId: CANVAS_A,
    journeyId: JOURNEY_A,
    eventId: EVENT_1,
    changed,
    snapshot: {
      kind: 'event',
      eventId: EVENT_1,
      before: row,
      after: { ...row, is_position_manual: false, updated_at: changed ? 3000 : row.updated_at },
      changed
    },
    group: placementOf({ event_id: null, is_position_manual: true }),
    groupAutoMovable: false
  }
}

function unpinJourneyResult(changed: boolean): CanvasJourneyGroupUnpinResult {
  const group = placementOf({ event_id: null, is_position_manual: true, updated_at: 2000 })
  return {
    kind: 'group',
    canvasId: CANVAS_A,
    journeyId: JOURNEY_A,
    changed,
    group: {
      kind: 'group',
      eventId: null,
      before: group,
      after: { ...group, is_position_manual: false, updated_at: changed ? 3000 : group.updated_at },
      changed
    },
    events: [],
    groupAutoMovable: false
  }
}

// ---- Harness ---------------------------------------------------------------

function createHarness() {
  const coordinator = new CanvasOperationCoordinator()
  const journey: { current: CanvasJourney | null } = { current: null }
  const activeCanvas: { current: string | null } = { current: CANVAS_A }
  const alive: { current: boolean } = { current: true }
  const interactionBlocked = { current: false }

  const unpinEventCalls: CanvasJourneyEventUnpinInput[] = []
  const unpinJourneyCalls: CanvasJourneyUnpinInput[] = []
  const loadCalls: Array<{ canvasId: string; silent: boolean }> = []
  const historyRefreshCalls: string[] = []
  const order: string[] = []

  const unpinEventQueue: Array<Deferred<CanvasJourneyEventUnpinResult>> = []
  const unpinJourneyQueue: Array<Deferred<CanvasJourneyGroupUnpinResult>> = []
  const loadQueue: Array<Deferred<CanvasContentLoadResult>> = []
  const historyQueue: Array<Deferred<boolean>> = []

  // release 观测：Coordinator 的同步通知在 release 时快照为 null。
  coordinator.subscribe(() => {
    if (coordinator.snapshot(CANVAS_A) === null) order.push('released')
  })

  const deps: JourneyUnpinHandlerDependencies = {
    coordinator,
    getCanvasId: () => activeCanvas.current,
    isActiveCanvas: (canvasId) => alive.current && activeCanvas.current === canvasId,
    // 按 journeyId 选取（模拟 CanvasPage：journeys 是当前活动画布的列表）；
    // canvas 身份交由 handler 自行校验（防御 DTO 层次错位）。
    getJourney: (_canvasId, journeyId) => {
      const item = journey.current
      if (!item || item.placement.journey_id !== journeyId) return null
      return item
    },
    unpinEvent: (input) => {
      unpinEventCalls.push(input)
      order.push('send-event')
      const next = deferred<CanvasJourneyEventUnpinResult>()
      unpinEventQueue.push(next)
      return next.promise
    },
    unpinJourney: (input) => {
      unpinJourneyCalls.push(input)
      order.push('send-group')
      const next = deferred<CanvasJourneyGroupUnpinResult>()
      unpinJourneyQueue.push(next)
      return next.promise
    },
    loadContent: (canvasId, silent) => {
      loadCalls.push({ canvasId, silent })
      order.push('load')
      const next = deferred<CanvasContentLoadResult>()
      loadQueue.push(next)
      return next.promise
    },
    requestHistoryRefresh: (canvasId) => {
      historyRefreshCalls.push(canvasId)
      order.push('history')
      const next = deferred<boolean>()
      historyQueue.push(next)
      return next.promise
    },
    isInteractionBlocked: () => interactionBlocked.current
  }

  const handlers = createJourneyUnpinHandlers(deps)

  return {
    coordinator,
    handlers,
    journey,
    activeCanvas,
    alive,
    interactionBlocked,
    unpinEventCalls,
    unpinJourneyCalls,
    loadCalls,
    historyRefreshCalls,
    order,
    unpinEventQueue,
    unpinJourneyQueue,
    loadQueue,
    historyQueue,
    /** 设置当前已渲染的 Journey DTO（模拟 CanvasPage 的 journeys state）。 */
    setJourneyFixture(item: CanvasJourney | null): void {
      journey.current = item
    }
  }
}

type Harness = ReturnType<typeof createHarness>

// ================================================================
// A. Busy
// ================================================================

describe('JourneyUnpinHandlers — A. Busy（零 IPC、零状态副作用）', () => {
  it('A1 已有 HUD Lease 时 Unpin 返回 busy，不发送 IPC、不触碰现有 Lease', async () => {
    const h = createHarness()
    const hudLease = h.coordinator.tryAcquire(CANVAS_A, 'layout-undo')!
    const result = await h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    expect(result).toEqual({ status: 'busy' })
    expect(h.unpinEventCalls).toHaveLength(0)
    expect(h.loadCalls).toHaveLength(0)
    expect(h.historyRefreshCalls).toHaveLength(0)
    expect(h.coordinator.snapshot(CANVAS_A)).toBe(hudLease)
    expect(h.coordinator.release(hudLease)).toBe(true)
  })

  it('A2 单 Event 与 Group Unpin 互斥：在途 Event 操作期间整组返回 busy', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    // Event 在途期间 Group 被拒
    const pendingEvent = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    expect(h.unpinEventCalls).toHaveLength(1)
    expect(await h.handlers.unpinJourney(JOURNEY_A)).toEqual({ status: 'busy' })
    expect(h.unpinJourneyCalls).toHaveLength(0)
    // Event 完成释放后，Group 在途期间 Event 也被拒
    h.unpinEventQueue[0]!.resolve(unpinEventResult(false))
    expect(await pendingEvent).toEqual({ status: 'unchanged' })
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
    const pendingGroup = h.handlers.unpinJourney(JOURNEY_A)
    expect(h.unpinJourneyCalls).toHaveLength(1)
    expect(await h.handlers.unpinEvent(JOURNEY_A, EVENT_2)).toEqual({ status: 'busy' })
    expect(h.unpinEventCalls).toHaveLength(1)
    h.unpinJourneyQueue[0]!.resolve(unpinJourneyResult(false))
    expect(await pendingGroup).toEqual({ status: 'unchanged' })
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('A3 同 Canvas 双击只发送一次 IPC，第二次返回 busy', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const first = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    const second = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    expect(h.unpinEventCalls).toHaveLength(1)
    expect(await second).toEqual({ status: 'busy' })
    h.unpinEventQueue[0]!.resolve(unpinEventResult(false))
    expect(await first).toEqual({ status: 'unchanged' })
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('A4 交互守卫阻止获取 Lease：busy 且零 IPC、零 Lease', async () => {
    const h = createHarness()
    h.interactionBlocked.current = true
    const result = await h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    expect(result).toEqual({ status: 'busy' })
    expect(h.unpinEventCalls).toHaveLength(0)
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('A5 页面已卸载（alive=false）或无活动画布：入口即 busy，零 IPC', async () => {
    const h = createHarness()
    h.alive.current = false
    expect(await h.handlers.unpinEvent(JOURNEY_A, EVENT_1)).toEqual({ status: 'busy' })
    h.alive.current = true
    h.activeCanvas.current = null
    expect(await h.handlers.unpinJourney(JOURNEY_A)).toEqual({ status: 'busy' })
    expect(h.unpinEventCalls).toHaveLength(0)
    expect(h.unpinJourneyCalls).toHaveLength(0)
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(h.coordinator.snapshot(CANVAS_B)).toBeNull()
  })

  it('A6 画布切换后对旧 Journey 调用：新活动画布上找不到该 Journey → invalid-expected，零 IPC', async () => {
    const h = createHarness()
    // 画布已切到 B 且 B 上没有 JOURNEY_A（journey.current 为 null）：
    // 旧 Journey 的事件不会被误操作到其他 Journey。
    h.activeCanvas.current = CANVAS_B
    const result = await h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    expect(result).toEqual({ status: 'invalid-expected', reason: 'missing-journey' })
    expect(h.unpinEventCalls).toHaveLength(0)
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(h.coordinator.snapshot(CANVAS_B)).toBeNull()
  })
})

// ================================================================
// B. Expected 构造（真实 journey-unpin-ui 纯函数）
// ================================================================

describe('JourneyUnpinHandlers — B. expected 构造与零 IPC 失败', () => {
  it('B1 单 Event expected 严格映射三个合约字段', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true, updated_at: 444 }), [
        pinnedEvent(EVENT_1, 111)
      ])
    )
    h.journey.current!.nodes[0]!.position_x = 1.5
    h.journey.current!.nodes[0]!.position_y = -2
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    expect(h.unpinEventCalls).toEqual([
      {
        canvasId: CANVAS_A,
        journeyId: JOURNEY_A,
        eventId: EVENT_1,
        expected: { positionX: 1.5, positionY: -2, updatedAt: 111 }
      }
    ])
    h.unpinEventQueue[0]!.resolve(unpinEventResult(false))
    expect(await pending).toEqual({ status: 'unchanged' })
  })

  it('B2 整组 expected 包含分组行 + 全部事件摆位（含未固定行）并按 eventId 升序', async () => {
    const h = createHarness()
    const events = [freeEvent(EVENT_2, 222), pinnedEvent(EVENT_3, 333), pinnedEvent(EVENT_1, 111)]
    events[0]!.position_x = 3.5
    events[0]!.position_y = -4
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true, updated_at: 444 }), events)
    )
    const pending = h.handlers.unpinJourney(JOURNEY_A)
    expect(h.unpinJourneyCalls).toHaveLength(1)
    const input = h.unpinJourneyCalls[0]!
    expect(input.canvasId).toBe(CANVAS_A)
    expect(input.journeyId).toBe(JOURNEY_A)
    expect(input.expected?.group).toEqual({ positionX: 0, positionY: 0, updatedAt: 444 })
    expect(input.expected?.events.map((item) => item.eventId)).toEqual([EVENT_1, EVENT_2, EVENT_3])
    expect(input.expected?.events).toEqual([
      { eventId: EVENT_1, positionX: 0, positionY: 0, updatedAt: 111 },
      { eventId: EVENT_2, positionX: 3.5, positionY: -4, updatedAt: 222 },
      { eventId: EVENT_3, positionX: 0, positionY: 0, updatedAt: 333 }
    ])
    h.unpinJourneyQueue[0]!.resolve(unpinJourneyResult(false))
    expect(await pending).toEqual({ status: 'unchanged' })
  })

  it('B3 Event 不在当前 Journey 的 nodes 中：invalid-expected，零 IPC，Lease 已释放', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_2, 111)])
    )
    const result = await h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    expect(result).toEqual({ status: 'invalid-expected', reason: 'missing-placement' })
    expect(h.unpinEventCalls).toHaveLength(0)
    expect(h.loadCalls).toHaveLength(0)
    expect(h.historyRefreshCalls).toHaveLength(0)
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('B4 Journey 与目标 Canvas 身份不匹配：invalid-expected，零 IPC', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(
        placementOf({ canvas_id: CANVAS_B, event_id: null, is_position_manual: true }),
        [pinnedEvent(EVENT_1, 111)]
      )
    )
    const result = await h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    expect(result).toEqual({ status: 'invalid-expected', reason: 'placement-identity-mismatch' })
    expect(h.unpinEventCalls).toHaveLength(0)
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('B5 当前 Journey 已不存在（DTO 缺失）：invalid-expected，零 IPC', async () => {
    const h = createHarness()
    h.journey.current = null
    const result = await h.handlers.unpinJourney(JOURNEY_A)
    expect(result).toEqual({ status: 'invalid-expected', reason: 'missing-journey' })
    expect(h.unpinJourneyCalls).toHaveLength(0)
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('B6 空 Journey（无事件摆位）：整组 expected 为 group + 空数组，正常发送 IPC', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true, updated_at: 444 }), [])
    )
    const pending = h.handlers.unpinJourney(JOURNEY_A)
    expect(h.unpinJourneyCalls[0]!.expected).toEqual({
      group: { positionX: 0, positionY: 0, updatedAt: 444 },
      events: []
    })
    h.unpinJourneyQueue[0]!.resolve(unpinJourneyResult(false))
    expect(await pending).toEqual({ status: 'unchanged' })
  })
})

// ================================================================
// C. changed=true 的完整时序（Lease 存续贯穿 loadContent 与 History Barrier）
// ================================================================

describe('JourneyUnpinHandlers — C. changed=true 顺序与 Lease 存续', () => {
  it('C1 全链时序：acquire → send → load applied → history → release，且 Lease 在两个屏障完成前始终有效', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    // IPC 在途：Lease 有效
    expect(h.coordinator.snapshot(CANVAS_A)).not.toBeNull()
    expect(h.order).toEqual(['send-event'])

    h.unpinEventQueue[0]!.resolve(unpinEventResult(true))
    await flush()
    // loadContent 在途：Lease 仍有效，History 尚未请求
    expect(h.order).toEqual(['send-event', 'load'])
    expect(h.coordinator.snapshot(CANVAS_A)).not.toBeNull()
    expect(h.historyRefreshCalls).toHaveLength(0)

    h.loadQueue[0]!.resolve({ status: 'applied' })
    await flush()
    // History 屏障在途：Lease 仍有效（不能提前释放）
    expect(h.order).toEqual(['send-event', 'load', 'history'])
    expect(h.coordinator.snapshot(CANVAS_A)).not.toBeNull()

    h.historyQueue[0]!.resolve(true)
    const result = await pending
    expect(result).toEqual({ status: 'changed', historyRefreshed: true, casSynced: true })
    expect(h.order).toEqual(['send-event', 'load', 'history', 'released'])
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(h.loadCalls).toEqual([{ canvasId: CANVAS_A, silent: true }])
    expect(h.historyRefreshCalls).toEqual([CANVAS_A])
  })

  it('C2 整组 changed=true 同样先刷新后屏障再释放，historyRefreshed=false 如实返回', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinJourney(JOURNEY_A)
    h.unpinJourneyQueue[0]!.resolve(unpinJourneyResult(true))
    await flush()
    expect(h.loadCalls).toHaveLength(1)
    h.loadQueue[0]!.resolve({ status: 'applied' })
    await flush()
    expect(h.historyRefreshCalls).toHaveLength(1)
    h.historyQueue[0]!.resolve(false) // HUD 查询失败 / 不匹配：如实 false
    const result = await pending
    expect(result).toEqual({ status: 'changed', historyRefreshed: false, casSynced: true })
    expect(h.order).toEqual(['send-group', 'load', 'history', 'released'])
  })
})

// ================================================================
// D. loadContent 竞争（superseded / failed / inactive 均不冒充成功）
// ================================================================

describe('JourneyUnpinHandlers — D. 权威重读竞争与有界重试', () => {
  it('D1 superseded 后以新请求重试并取得 applied：casSynced=true', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.unpinEventQueue[0]!.resolve(unpinEventResult(true))
    await flush()
    h.loadQueue[0]!.resolve({ status: 'superseded' })
    await flush()
    expect(h.loadCalls).toHaveLength(2) // 有界重试发起了第二次权威重读
    h.loadQueue[1]!.resolve({ status: 'applied' })
    await flush()
    h.historyQueue[0]!.resolve(true)
    const result = await pending
    expect(result).toEqual({ status: 'changed', historyRefreshed: true, casSynced: true })
  })

  it('D2 三次尝试全部 superseded：casSynced=false、History 屏障仍执行、Lease 释放', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.unpinEventQueue[0]!.resolve(unpinEventResult(true))
    await flush()
    for (let i = 0; i < 3; i += 1) {
      expect(h.loadCalls).toHaveLength(i + 1)
      h.loadQueue[i]!.resolve({ status: 'superseded' })
      await flush()
    }
    expect(h.loadCalls).toHaveLength(3) // 有界：不超过 MAX_AUTHORITATIVE_LOAD_ATTEMPTS
    expect(h.historyRefreshCalls).toHaveLength(1)
    h.historyQueue[0]!.resolve(true)
    const result = await pending
    expect(result).toEqual({ status: 'changed', historyRefreshed: true, casSynced: false })
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('D3 failed 后重试取得 applied：casSynced=true', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.unpinEventQueue[0]!.resolve(unpinEventResult(true))
    await flush()
    h.loadQueue[0]!.resolve({ status: 'failed', message: 'query boom' })
    await flush()
    expect(h.loadCalls).toHaveLength(2)
    h.loadQueue[1]!.resolve({ status: 'applied' })
    await flush()
    h.historyQueue[0]!.resolve(true)
    const result = await pending
    expect(result).toEqual({ status: 'changed', historyRefreshed: true, casSynced: true })
  })

  it('D4 load 返回 inactive（重读期间画布失效）：立即停止刷新，casSynced=false、historyRefreshed=false', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.unpinEventQueue[0]!.resolve(unpinEventResult(true))
    await flush()
    h.loadQueue[0]!.resolve({ status: 'inactive' })
    // inactive 语义 = 重读期间画布失效：与真实 isActiveCanvas 判定保持一致
    h.alive.current = false
    await flush()
    // inactive 后不再发起第二次重读，也不再请求 History 屏障
    expect(h.loadCalls).toHaveLength(1)
    expect(h.historyRefreshCalls).toHaveLength(0)
    const result = await pending
    expect(result).toEqual({ status: 'changed', historyRefreshed: false, casSynced: false })
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('D5 IPC 成功后画布已切换：零重读、零屏障、如实返回 false 并释放自己的 Lease', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.unpinEventQueue[0]!.resolve(unpinEventResult(true))
    h.activeCanvas.current = CANVAS_B // IPC 返回后、续体运行前切换画布
    await flush()
    expect(h.loadCalls).toHaveLength(0)
    expect(h.historyRefreshCalls).toHaveLength(0)
    const result = await pending
    expect(result).toEqual({ status: 'changed', historyRefreshed: false, casSynced: false })
    expect(h.order).toEqual(['send-event', 'released'])
    // 旧画布 Lease 已释放；新画布可立即获取自己的 Lease
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(h.coordinator.snapshot(CANVAS_B)).toBeNull()
    const leaseB = h.coordinator.tryAcquire(CANVAS_B, 'journey-unpin-event')
    expect(leaseB).not.toBeNull()
  })
})

// ================================================================
// E. History Refresh Barrier（registry / 屏障原语 / handler 消费）
// ================================================================

describe('JourneyUnpinHandlers — E. History Refresh Barrier', () => {
  it('E1 屏障 false（HUD 查询失败）时 handler 返回 historyRefreshed=false 且释放 Lease', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.unpinEventQueue[0]!.resolve(unpinEventResult(true))
    await flush()
    h.loadQueue[0]!.resolve({ status: 'applied' })
    await flush()
    h.historyQueue[0]!.resolve(false)
    const result = await pending
    expect(result).toEqual({ status: 'changed', historyRefreshed: false, casSynced: true })
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('E2 createHistoryRefreshRegistry：无注册时 request 立即 false（不等待不存在的 UI）', async () => {
    const registry = createHistoryRefreshRegistry()
    expect(registry.current()).toBeNull()
    await expect(registry.request(CANVAS_A)).resolves.toBe(false)
  })

  it('E3 createHistoryRefreshRegistry：注册后 request 委托给刷新函数', async () => {
    const registry = createHistoryRefreshRegistry()
    const calls: string[] = []
    registry.register(async (canvasId) => {
      calls.push(canvasId)
      return true
    })
    await expect(registry.request(CANVAS_A)).resolves.toBe(true)
    expect(calls).toEqual([CANVAS_A])
  })

  it('E4 G4 身份保护：旧 HUD 的 cleanup 不清除新 HUD 的注册', async () => {
    const registry = createHistoryRefreshRegistry()
    const oldCalls: string[] = []
    const freshCalls: string[] = []
    const unregisterOld = registry.register(async (canvasId) => {
      oldCalls.push(canvasId)
      return true
    })
    registry.register(async (canvasId) => {
      freshCalls.push(canvasId)
      return false
    })
    unregisterOld() // 旧 HUD cleanup 晚于新注册执行
    expect(registry.current()).not.toBeNull()
    await expect(registry.request(CANVAS_A)).resolves.toBe(false)
    expect(oldCalls).toHaveLength(0)
    expect(freshCalls).toEqual([CANVAS_A])
  })

  it('E5 当前注册的 cleanup 正常清空；重复 cleanup 幂等无害', async () => {
    const registry = createHistoryRefreshRegistry()
    const unregister = registry.register(async () => true)
    unregister()
    expect(registry.current()).toBeNull()
    await expect(registry.request(CANVAS_A)).resolves.toBe(false)
    unregister() // 再次调用：槽内已是 null，无害
    expect(registry.current()).toBeNull()
  })

  it('E6 createStatusRefreshRequest：Canvas 不匹配立即 false，不推进 seq、不查询', async () => {
    let seqCount = 0
    let fetchCount = 0
    let failClosedCount = 0
    const refresh = createStatusRefreshRequest({
      getCanvasId: () => CANVAS_A,
      nextSeq: () => ++seqCount,
      isCurrentSeq: (seq) => seq === seqCount,
      fetchStatus: async () => {
        fetchCount += 1
        return { canUndo: true, undoToken: 'token', canRedo: false, redoToken: null, pendingPlan: false }
      },
      failClosed: () => {
        failClosedCount += 1
      }
    })
    await expect(refresh(CANVAS_B)).resolves.toBe(false)
    expect(seqCount).toBe(0)
    expect(fetchCount).toBe(0)
    expect(failClosedCount).toBe(0)
  })

  it('E7 createStatusRefreshRequest：查询成功返回 true', async () => {
    const status: CanvasLayoutStatusResult = {
      canUndo: true,
      undoToken: 'undo-token',
      canRedo: false,
      redoToken: null,
      pendingPlan: false
    }
    const refresh = createStatusRefreshRequest({
      getCanvasId: () => CANVAS_A,
      nextSeq: () => 1,
      isCurrentSeq: () => true,
      fetchStatus: async () => status,
      failClosed: () => undefined
    })
    await expect(refresh(CANVAS_A)).resolves.toBe(true)
  })

  it('E8 createStatusRefreshRequest：被更高序列取代返回 false 且不 fail-closed', async () => {
    let seq = 0
    let failClosedCount = 0
    const refresh = createStatusRefreshRequest({
      getCanvasId: () => CANVAS_A,
      nextSeq: () => ++seq,
      isCurrentSeq: (value) => value === seq,
      fetchStatus: async () => {
        seq += 1 // 模拟屏障在途期间更高序列请求推进了 seqRef
        return { canUndo: true, undoToken: 'token', canRedo: false, redoToken: null, pendingPlan: false }
      },
      failClosed: () => {
        failClosedCount += 1
      }
    })
    await expect(refresh(CANVAS_A)).resolves.toBe(false)
    expect(failClosedCount).toBe(0)
  })

  it('E9 createStatusRefreshRequest：查询失败 fail-closed 清空 Token 并返回 false', async () => {
    let failClosedCount = 0
    const refresh = createStatusRefreshRequest({
      getCanvasId: () => CANVAS_A,
      nextSeq: () => 1,
      isCurrentSeq: () => true,
      fetchStatus: async () => null,
      failClosed: () => {
        failClosedCount += 1
      }
    })
    await expect(refresh(CANVAS_A)).resolves.toBe(false)
    expect(failClosedCount).toBe(1)
  })
})

// ================================================================
// F. changed=false（Main 已确认零写入）
// ================================================================

describe('JourneyUnpinHandlers — F. changed=false 幂等路径', () => {
  it('F1 changed=false：不重读 DTO、不请求 History、不产生第二次 IPC，返回 unchanged', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinJourney(JOURNEY_A)
    expect(h.unpinJourneyCalls).toHaveLength(1)
    h.unpinJourneyQueue[0]!.resolve(unpinJourneyResult(false))
    const result = await pending
    expect(result).toEqual({ status: 'unchanged' })
    expect(h.unpinJourneyCalls).toHaveLength(1) // 无第二次 IPC
    expect(h.loadCalls).toHaveLength(0)
    expect(h.historyRefreshCalls).toHaveLength(0)
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('F2 幂等之后可以立即再次发起操作（Lease 已完整释放）', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const first = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.unpinEventQueue[0]!.resolve(unpinEventResult(false))
    expect(await first).toEqual({ status: 'unchanged' })
    const second = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    expect(h.unpinEventCalls).toHaveLength(2)
    h.unpinEventQueue[1]!.resolve(unpinEventResult(false))
    expect(await second).toEqual({ status: 'unchanged' })
  })
})

// ================================================================
// G. STALE / 普通错误（分类复用 journey-unpin-ui，恢复链完整）
// ================================================================

describe('JourneyUnpinHandlers — G. STALE 与普通错误的恢复路径', () => {
  it('G1 STALE：保留原始消息，权威重读 + History 屏障后释放 Lease', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.unpinEventQueue[0]!.reject(new Error('STALE_RECORD: journey event placement changed'))
    await flush()
    expect(h.loadCalls).toHaveLength(1)
    h.loadQueue[0]!.resolve({ status: 'applied' })
    await flush()
    expect(h.historyRefreshCalls).toHaveLength(1)
    h.historyQueue[0]!.resolve(true)
    const result = await pending
    expect(result).toEqual({
      status: 'stale',
      message: 'STALE_RECORD: journey event placement changed',
      historyRefreshed: true,
      casSynced: true
    })
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('G2 普通错误：不伪装成 STALE，保留原始消息并执行权威恢复', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinJourney(JOURNEY_A)
    h.unpinJourneyQueue[0]!.reject(new Error('database disk I/O error'))
    await flush()
    h.loadQueue[0]!.resolve({ status: 'applied' })
    await flush()
    h.historyQueue[0]!.resolve(false)
    const result = await pending
    expect(result).toEqual({
      status: 'error',
      message: 'database disk I/O error',
      historyRefreshed: false,
      casSynced: true
    })
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('G3 非 Error 拒绝值：按普通错误分类，消息不丢失', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.unpinEventQueue[0]!.reject('raw failure string')
    await flush()
    h.loadQueue[0]!.resolve({ status: 'inactive' })
    // inactive 语义 = 重读期间画布失效：屏障跳过（与真实 isActiveCanvas 一致）
    h.alive.current = false
    const result = await pending
    expect(result).toEqual({
      status: 'error',
      message: 'raw failure string',
      historyRefreshed: false,
      casSynced: false
    })
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('G4 画布已切换后的失败路径：跳过恢复、如实返回 false 并只释放自己的 Lease', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.unpinEventQueue[0]!.reject(new Error('STALE_RECORD: journey event placement changed'))
    h.activeCanvas.current = CANVAS_B
    await flush()
    expect(h.loadCalls).toHaveLength(0)
    expect(h.historyRefreshCalls).toHaveLength(0)
    const result = await pending
    expect(result).toEqual({
      status: 'stale',
      message: 'STALE_RECORD: journey event placement changed',
      historyRefreshed: false,
      casSynced: false
    })
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(h.coordinator.snapshot(CANVAS_B)).toBeNull()
  })
})

// ================================================================
// H. A→B→A 异步生命周期（Batch 6.3.3.4 §八）
// ================================================================

describe('JourneyUnpinHandlers — H. A→B→A：旧请求在切回后完成且互不污染', () => {
  it('H1 A 挂起期间切到 B 再切回 A，放行 IPC 后按原有流程完成，B 零污染、无第二次 Unpin', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    // 1. Canvas A 发起 Unpin，IPC 挂起（Lease 在 A 上）。
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    expect(h.unpinEventCalls).toHaveLength(1)
    expect(h.coordinator.snapshot(CANVAS_A)).not.toBeNull()

    // 2-3. 挂起期间页面切到 Canvas B：A 的在途 lease 属于 A，不阻塞 B；
    //      B 上可以正常获取自己的 lease（正常切换逻辑）。
    h.activeCanvas.current = CANVAS_B
    const leaseB = h.coordinator.tryAcquire(CANVAS_B, 'layout-undo')
    expect(leaseB).not.toBeNull()
    h.coordinator.release(leaseB!)

    // 4. 切回 Canvas A：旧请求的 isActiveCanvas(A) 重新为 true——
    //    其全部后续动作只是幂等权威读（loadContent / layoutStatus）与
    //    按对象身份的 lease 释放，不存在任何基于旧快照的写入。
    h.activeCanvas.current = CANVAS_A

    // 5. 释放 A 的 IPC：Handler 按原有流程完成 changed → 权威重读 → 屏障 → 释放。
    h.unpinEventQueue[0]!.resolve(unpinEventResult(true))
    await flush()
    expect(h.loadCalls).toEqual([{ canvasId: CANVAS_A, silent: true }])
    h.loadQueue[0]!.resolve({ status: 'applied' })
    await flush()
    expect(h.historyRefreshCalls).toEqual([CANVAS_A])
    h.historyQueue[0]!.resolve(true)
    const result = await pending
    expect(result).toEqual({ status: 'changed', historyRefreshed: true, casSynced: true })
    expect(h.order).toEqual(['send-event', 'load', 'history', 'released'])

    // 6-11. Lease 释放、B 零污染（无 load / history 调用、无 lease 残留）、
    //       没有第二次 Unpin、没有重复写入。
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(h.coordinator.snapshot(CANVAS_B)).toBeNull()
    expect(h.loadCalls.every((call) => call.canvasId === CANVAS_A)).toBe(true)
    expect(h.historyRefreshCalls.every((canvasId) => canvasId === CANVAS_A)).toBe(true)
    expect(h.unpinEventCalls).toHaveLength(1)
  })

  it('H2 A 挂起期间停留在 B（未切回）放行 IPC：跳过刷新、如实返回 false，切回后权威查询收敛', async () => {
    const h = createHarness()
    h.setJourneyFixture(
      journeyDto(placementOf({ event_id: null, is_position_manual: true }), [pinnedEvent(EVENT_1, 111)])
    )
    const pending = h.handlers.unpinEvent(JOURNEY_A, EVENT_1)
    h.activeCanvas.current = CANVAS_B
    h.unpinEventQueue[0]!.resolve(unpinEventResult(true))
    await flush()
    const result = await pending
    expect(result).toEqual({ status: 'changed', historyRefreshed: false, casSynced: false })
    expect(h.loadCalls).toHaveLength(0)
    expect(h.historyRefreshCalls).toHaveLength(0)
    expect(h.coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(h.coordinator.snapshot(CANVAS_B)).toBeNull()
    expect(h.unpinEventCalls).toHaveLength(1)
  })
})
