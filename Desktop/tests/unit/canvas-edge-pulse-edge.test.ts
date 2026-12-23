import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { edgePulses } from '../../src/renderer/src/features/canvas/canvas-edge-pulse'

/**
 * EdgePulse 边级订阅契约（P1-1）。
 *
 * CanvasEdgeItem 不再订阅全局帧通道，只订阅本 edgeId 的边级通道：
 * - 某条边脉冲时，其他边零通知；
 * - 多条边同时脉冲互不干扰；
 * - 到期 / clearAll 只对相关边发一次清理通知；
 * - reduced-motion 无运动帧通知（仅开始状态 + 到期清理各一次）；
 * - 退订释放、空闲时 RAF 完全停止。
 */

const START = 1_000_000

type FrameDriver = {
  step: (ms: number) => void
  pending: () => number
}

function installFrameDriver(): FrameDriver {
  vi.useFakeTimers()
  vi.setSystemTime(START)
  let nextId = 1
  const queue = new Map<number, () => void>()
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
    const id = nextId
    nextId += 1
    queue.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    queue.delete(id)
  })
  return {
    step(ms: number) {
      const callbacks = [...queue.values()]
      queue.clear()
      vi.advanceTimersByTime(ms)
      for (const callback of callbacks) callback()
    },
    pending: () => queue.size
  }
}

function edgeId(index: number): string {
  return `edge-${String(index).padStart(3, '0')}`
}

describe('edge pulse 边级订阅（P1-1）', () => {
  let driver: FrameDriver
  let subscriptions: Array<() => void>

  beforeEach(() => {
    edgePulses.clearAll()
    driver = installFrameDriver()
    subscriptions = []
  })

  afterEach(() => {
    for (const unsubscribe of subscriptions) unsubscribe()
    subscriptions = []
    edgePulses.clearAll()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  function track(id: string): ReturnType<typeof vi.fn> {
    const listener = vi.fn()
    subscriptions.push(edgePulses.subscribeEdgeFrame(id, listener))
    return listener
  }

  it('100 条边只启动 1 条脉冲：只有对应边收到帧更新', () => {
    const listeners = Array.from({ length: 100 }, (_, i) => track(edgeId(i)))
    const beforeSnapshot = listeners.map((_, i) => edgePulses.getEdgeFrameSnapshot(edgeId(i)))
    edgePulses.start(edgeId(0), START)

    expect(listeners[0]).toHaveBeenCalledTimes(1)
    for (let i = 1; i < 100; i += 1) expect(listeners[i]).not.toHaveBeenCalled()
    expect(edgePulses.getEdgeFrameSnapshot(edgeId(0))).toBeGreaterThan(beforeSnapshot[0])
    expect(edgePulses.getEdgeFrameSnapshot(edgeId(1))).toBe(beforeSnapshot[1])

    for (let frame = 0; frame < 5; frame += 1) driver.step(16)
    expect(listeners[0]).toHaveBeenCalledTimes(6)
    for (let i = 1; i < 100; i += 1) expect(listeners[i]).not.toHaveBeenCalled()
  })

  it('100 条边同时启动 3 条脉冲：只有这 3 条边收到帧更新', () => {
    const listeners = Array.from({ length: 100 }, (_, i) => track(edgeId(i)))
    edgePulses.start(edgeId(0), START)
    edgePulses.start(edgeId(42), START)
    edgePulses.start(edgeId(99), START)
    for (let frame = 0; frame < 5; frame += 1) driver.step(16)

    for (let i = 0; i < 100; i += 1) {
      if (i === 0 || i === 42 || i === 99) {
        expect(listeners[i]).toHaveBeenCalledTimes(6)
      } else {
        expect(listeners[i]).not.toHaveBeenCalled()
      }
    }
  })

  it('脉冲到期：相关边各收到一次清理通知，未受影响边零通知，ticker 停止', () => {
    const expiredListener = track(edgeId(0))
    const activeListener = track(edgeId(1))
    const idleListener = track(edgeId(2))
    const states: Array<boolean> = []
    subscriptions.push(
      edgePulses.subscribeEdgeFrame(edgeId(0), () => {
        states.push(edgePulses.get(edgeId(0), Date.now()) !== null)
      })
    )
    edgePulses.start(edgeId(0), START)
    edgePulses.start(edgeId(1), START)
    driver.step(500)
    const expiredBefore = expiredListener.mock.calls.length
    // 900ms 到期：edge-000 清理通知一次，edge-001 仍运动
    driver.step(450)
    expect(expiredListener.mock.calls.length).toBe(expiredBefore + 1)
    expect(states[states.length - 1]).toBe(false)
    expect(edgePulses.get(edgeId(0), Date.now())).toBeNull()
    expect(activeListener.mock.calls.length).toBeGreaterThan(expiredBefore)
    expect(idleListener).not.toHaveBeenCalled()

    // 另一条过期后 ticker 完全停止
    driver.step(500)
    expect(edgePulses.get(edgeId(1), Date.now())).toBeNull()
    const afterAllExpired = activeListener.mock.calls.length
    driver.step(500)
    expect(activeListener.mock.calls.length).toBe(afterAllExpired)
    expect(driver.pending()).toBe(0)
  })

  it('reduced-motion：无运动帧通知（仅开始状态与到期清理）', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) })
    const listener = track(edgeId(5))
    edgePulses.start(edgeId(5), START)
    // 开始：仅一次静态强调状态通知，不是运动帧
    expect(listener).toHaveBeenCalledTimes(1)
    for (let frame = 0; frame < 10; frame += 1) driver.step(16)
    expect(listener).toHaveBeenCalledTimes(1)
    // 到期：清理通知一次后 ticker 停止
    driver.step(1_000)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(edgePulses.get(edgeId(5), Date.now())).toBeNull()
    expect(driver.pending()).toBe(0)
  })

  it('clearAll：所有相关边收到一次清理通知，其他边不受影响', () => {
    const listenerA = track(edgeId(0))
    const listenerB = track(edgeId(1))
    const listenerIdle = track(edgeId(2))
    edgePulses.start(edgeId(0), START)
    edgePulses.start(edgeId(1), START)
    edgePulses.clearAll()
    expect(listenerA).toHaveBeenCalledTimes(2)
    expect(listenerB).toHaveBeenCalledTimes(2)
    expect(listenerIdle).not.toHaveBeenCalled()
    expect(edgePulses.get(edgeId(0), Date.now())).toBeNull()
    expect(edgePulses.get(edgeId(1), Date.now())).toBeNull()
    expect(driver.pending()).toBe(0)
  })

  it('退订清理：卸载后无遗留订阅且不再收到通知', () => {
    const id = edgeId(7)
    const first = vi.fn()
    const second = vi.fn()
    const unsubscribeFirst = edgePulses.subscribeEdgeFrame(id, first)
    const unsubscribeSecond = edgePulses.subscribeEdgeFrame(id, second)
    expect(edgePulses.getEdgeFrameSubscriberCountForTest(id)).toBe(2)
    unsubscribeFirst()
    expect(edgePulses.getEdgeFrameSubscriberCountForTest(id)).toBe(1)
    unsubscribeSecond()
    expect(edgePulses.getEdgeFrameSubscriberCountForTest(id)).toBe(0)

    edgePulses.start(id, START)
    for (let frame = 0; frame < 5; frame += 1) driver.step(16)
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
  })

  it('空闲时 RAF 完全停止：无脉冲后不再排程', () => {
    expect(driver.pending()).toBe(0)
    const listener = track(edgeId(3))
    edgePulses.start(edgeId(3), START)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(driver.pending()).toBe(1)
    driver.step(1_000)
    expect(edgePulses.activeCount(Date.now())).toBe(0)
    expect(driver.pending()).toBe(0)
    for (let i = 0; i < 5; i += 1) driver.step(16)
    expect(driver.pending()).toBe(0)
  })
})
