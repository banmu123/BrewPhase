import { describe, expect, it } from 'vitest'
import {
  CanvasOperationCoordinator,
  type CanvasOperationKind,
  type CanvasOperationLease
} from '../../src/renderer/src/features/canvas/canvas-operation-coordinator'

/**
 * Phase 3 Batch 6.3.3.1：CanvasOperationCoordinator 单元测试。
 *
 * 全部直接使用真实 Coordinator 实例与真实订阅回调，不 mock 协调器本身。
 */

const CANVAS_A = '11111111-1111-4111-8111-111111111111'
const CANVAS_B = '22222222-2222-4222-8222-222222222222'

describe('CanvasOperationCoordinator — A. 基本生命周期', () => {
  it('初始 snapshot 为 null，acquire 后返回 Lease、owns 为 true，release 后清空', () => {
    const coordinator = new CanvasOperationCoordinator()
    expect(coordinator.snapshot(CANVAS_A)).toBeNull()

    const lease = coordinator.tryAcquire(CANVAS_A, 'layout-undo')
    expect(lease).not.toBeNull()
    expect(lease).toMatchObject({
      id: 1,
      canvasId: CANVAS_A,
      kind: 'layout-undo'
    })
    expect(Object.isFrozen(lease)).toBe(true)

    expect(coordinator.snapshot(CANVAS_A)).toBe(lease)
    expect(coordinator.owns(lease!)).toBe(true)

    expect(coordinator.release(lease!)).toBe(true)
    expect(coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(coordinator.owns(lease!)).toBe(false)
  })

  it('五种 kind 均可获取 lease 并原样记录', () => {
    const kinds: readonly CanvasOperationKind[] = [
      'layout-confirm',
      'layout-undo',
      'layout-redo',
      'journey-unpin-event',
      'journey-unpin-journey'
    ]
    const coordinator = new CanvasOperationCoordinator()
    for (const kind of kinds) {
      const lease = coordinator.tryAcquire(CANVAS_A, kind)
      expect(lease).not.toBeNull()
      expect(lease!.kind).toBe(kind)
      expect(coordinator.snapshot(CANVAS_A)?.kind).toBe(kind)
      expect(coordinator.release(lease!)).toBe(true)
    }
  })

  it('snapshot 在租约存续期间返回同一冻结引用，且不能通过返回值篡改', () => {
    const coordinator = new CanvasOperationCoordinator()
    const lease = coordinator.tryAcquire(CANVAS_A, 'layout-confirm')!
    expect(coordinator.snapshot(CANVAS_A)).toBe(lease)
    expect(coordinator.snapshot(CANVAS_A)).toBe(lease)

    const forged = coordinator.snapshot(CANVAS_A) as { kind: string; id: number }
    expect(() => {
      forged.kind = 'layout-redo'
    }).toThrow(TypeError)
    expect(coordinator.snapshot(CANVAS_A)).toBe(lease)
    expect(coordinator.snapshot(CANVAS_A)?.kind).toBe('layout-confirm')
  })

  it('重复 release 同一 lease 第二次返回 false 且状态保持 null', () => {
    const coordinator = new CanvasOperationCoordinator()
    const lease = coordinator.tryAcquire(CANVAS_A, 'layout-redo')!
    expect(coordinator.release(lease)).toBe(true)
    expect(coordinator.release(lease)).toBe(false)
    expect(coordinator.snapshot(CANVAS_A)).toBeNull()
  })
})

describe('CanvasOperationCoordinator — B. 同 Canvas 互斥', () => {
  it('同 Canvas 第二次 acquire 返回 null，原 Lease 仍有效，释放后可重新获取', () => {
    const coordinator = new CanvasOperationCoordinator()
    const first = coordinator.tryAcquire(CANVAS_A, 'layout-undo')!
    expect(first).not.toBeNull()

    const second = coordinator.tryAcquire(CANVAS_A, 'journey-unpin-event')
    expect(second).toBeNull()
    const third = coordinator.tryAcquire(CANVAS_A, 'layout-undo')
    expect(third).toBeNull()

    expect(coordinator.snapshot(CANVAS_A)).toBe(first)
    expect(coordinator.owns(first)).toBe(true)

    expect(coordinator.release(first)).toBe(true)
    const next = coordinator.tryAcquire(CANVAS_A, 'journey-unpin-journey')
    expect(next).not.toBeNull()
    expect(next!.id).toBeGreaterThan(first.id)
    expect(coordinator.snapshot(CANVAS_A)).toBe(next)
  })

  it('无效 canvasId 或非法 kind 不会获取成功、不会改变状态', () => {
    const coordinator = new CanvasOperationCoordinator()
    expect(coordinator.tryAcquire('', 'layout-undo')).toBeNull()
    expect(coordinator.tryAcquire('   ', 'layout-undo')).toBeNull()
    expect(coordinator.tryAcquire(undefined as unknown as string, 'layout-undo')).toBeNull()
    expect(coordinator.tryAcquire(null as unknown as string, 'layout-undo')).toBeNull()
    expect(coordinator.tryAcquire(123 as unknown as string, 'layout-undo')).toBeNull()

    expect(coordinator.snapshot(CANVAS_A)).toBeNull()
    const lease = coordinator.tryAcquire(CANVAS_A, 'layout-undo')!
    expect(coordinator.tryAcquire(CANVAS_A, 'not-a-kind' as CanvasOperationKind)).toBeNull()
    expect(coordinator.tryAcquire(CANVAS_A, '' as CanvasOperationKind)).toBeNull()
    expect(coordinator.snapshot(CANVAS_A)).toBe(lease)
  })
})

describe('CanvasOperationCoordinator — C. 跨 Canvas 隔离', () => {
  it('不同 Canvas 可同时持有 Lease，A/B snapshot 互不影响，释放 A 不影响 B', () => {
    const coordinator = new CanvasOperationCoordinator()
    const leaseA = coordinator.tryAcquire(CANVAS_A, 'layout-undo')!
    const leaseB = coordinator.tryAcquire(CANVAS_B, 'layout-redo')!

    expect(leaseA).not.toBeNull()
    expect(leaseB).not.toBeNull()
    expect(leaseA.id).not.toBe(leaseB.id)
    expect(coordinator.snapshot(CANVAS_A)).toBe(leaseA)
    expect(coordinator.snapshot(CANVAS_B)).toBe(leaseB)
    expect(coordinator.owns(leaseA)).toBe(true)
    expect(coordinator.owns(leaseB)).toBe(true)

    expect(coordinator.release(leaseA)).toBe(true)
    expect(coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(coordinator.snapshot(CANVAS_B)).toBe(leaseB)
    expect(coordinator.owns(leaseA)).toBe(false)
    expect(coordinator.owns(leaseB)).toBe(true)

    expect(coordinator.release(leaseB)).toBe(true)
    expect(coordinator.snapshot(CANVAS_B)).toBeNull()
  })

  it('Canvas A 的 Lease 不能被 Canvas B 的释放操作释放', () => {
    const coordinator = new CanvasOperationCoordinator()
    const leaseA = coordinator.tryAcquire(CANVAS_A, 'layout-confirm')!
    const leaseB = coordinator.tryAcquire(CANVAS_B, 'layout-confirm')!

    expect(coordinator.release({ ...leaseA, canvasId: CANVAS_B } as CanvasOperationLease)).toBe(false)
    expect(coordinator.snapshot(CANVAS_A)).toBe(leaseA)
    expect(coordinator.snapshot(CANVAS_B)).toBe(leaseB)
    expect(coordinator.owns(leaseA)).toBe(true)
    expect(coordinator.owns(leaseB)).toBe(true)

    expect(coordinator.release(leaseA)).toBe(true)
    expect(coordinator.release(leaseB)).toBe(true)
  })
})

describe('CanvasOperationCoordinator — D. 旧 Lease 保护', () => {
  it('旧 Lease 的迟到 release 返回 false，新 Lease 保持有效', () => {
    const coordinator = new CanvasOperationCoordinator()
    const oldLease = coordinator.tryAcquire(CANVAS_A, 'layout-undo')!
    expect(coordinator.release(oldLease)).toBe(true)

    const newLease = coordinator.tryAcquire(CANVAS_A, 'journey-unpin-event')!
    expect(newLease).not.toBe(oldLease)
    expect(newLease.id).toBeGreaterThan(oldLease.id)

    expect(coordinator.release(oldLease)).toBe(false)
    expect(coordinator.snapshot(CANVAS_A)).toBe(newLease)
    expect(coordinator.owns(newLease)).toBe(true)
    expect(coordinator.owns(oldLease)).toBe(false)
  })

  it('多轮跨 Canvas 交替后，历史旧 Lease 均无法释放当前 Lease', () => {
    const coordinator = new CanvasOperationCoordinator()
    const history: CanvasOperationLease[] = []
    for (let round = 0; round < 5; round += 1) {
      const leaseA = coordinator.tryAcquire(CANVAS_A, 'layout-undo')!
      const leaseB = coordinator.tryAcquire(CANVAS_B, 'layout-redo')!
      history.push(leaseA, leaseB)
      expect(coordinator.release(leaseA)).toBe(true)
      expect(coordinator.release(leaseB)).toBe(true)
    }
    const current = coordinator.tryAcquire(CANVAS_A, 'layout-confirm')!
    for (const stale of history) {
      expect(coordinator.release(stale)).toBe(false)
    }
    expect(coordinator.snapshot(CANVAS_A)).toBe(current)
  })
})

describe('CanvasOperationCoordinator — E. Lease 身份校验', () => {
  it('伪造对象、错误 id / kind / canvasId 均不能释放或认领当前 Lease', () => {
    const coordinator = new CanvasOperationCoordinator()
    const lease = coordinator.tryAcquire(CANVAS_A, 'layout-undo')!

    const forgedSameShape: CanvasOperationLease = {
      id: lease.id,
      canvasId: lease.canvasId,
      kind: lease.kind
    }
    expect(forgedSameShape).not.toBe(lease)
    expect(coordinator.release(forgedSameShape)).toBe(false)
    expect(coordinator.owns(forgedSameShape)).toBe(false)

    expect(coordinator.release({ ...lease, id: lease.id + 1 } as CanvasOperationLease)).toBe(false)
    expect(coordinator.owns({ ...lease, id: lease.id + 1 } as CanvasOperationLease)).toBe(false)

    expect(coordinator.release({ ...lease, kind: 'layout-redo' } as CanvasOperationLease)).toBe(false)
    expect(coordinator.owns({ ...lease, kind: 'layout-redo' } as CanvasOperationLease)).toBe(false)

    expect(coordinator.release({ ...lease, canvasId: CANVAS_B } as CanvasOperationLease)).toBe(false)
    expect(coordinator.owns({ ...lease, canvasId: CANVAS_B } as CanvasOperationLease)).toBe(false)

    expect(coordinator.snapshot(CANVAS_A)).toBe(lease)
    expect(coordinator.owns(lease)).toBe(true)
  })

  it('null / undefined / 原始值不能释放或认领 Lease', () => {
    const coordinator = new CanvasOperationCoordinator()
    const lease = coordinator.tryAcquire(CANVAS_A, 'layout-confirm')!

    for (const invalid of [null, undefined, 0, 'lease', true] as unknown[]) {
      expect(coordinator.release(invalid as CanvasOperationLease)).toBe(false)
      expect(coordinator.owns(invalid as CanvasOperationLease)).toBe(false)
    }
    expect(coordinator.snapshot(CANVAS_A)).toBe(lease)
  })

  it('另一个 Coordinator 实例的 Lease 不能释放本实例的 Lease', () => {
    const first = new CanvasOperationCoordinator()
    const second = new CanvasOperationCoordinator()
    const lease = first.tryAcquire(CANVAS_A, 'layout-undo')!
    const other = second.tryAcquire(CANVAS_A, 'layout-undo')!

    expect(lease.id).toBe(other.id)
    expect(first.release(other)).toBe(false)
    expect(first.snapshot(CANVAS_A)).toBe(lease)
    expect(second.snapshot(CANVAS_A)).toBe(other)
    expect(second.release(other)).toBe(true)
  })
})

describe('CanvasOperationCoordinator — F. 订阅机制', () => {
  it('acquire / release 成功各通知一次，失败不通知', () => {
    const coordinator = new CanvasOperationCoordinator()
    const events: string[] = []
    const unsubscribe = coordinator.subscribe(() => {
      const snap = coordinator.snapshot(CANVAS_A)
      events.push(snap ? `acquire:${snap.kind}` : 'release')
    })

    const lease = coordinator.tryAcquire(CANVAS_A, 'layout-undo')!
    expect(events).toEqual(['acquire:layout-undo'])
    // 失败 acquire 不通知
    expect(coordinator.tryAcquire(CANVAS_A, 'layout-redo')).toBeNull()
    expect(events).toEqual(['acquire:layout-undo'])

    expect(coordinator.release(lease)).toBe(true)
    expect(events).toEqual(['acquire:layout-undo', 'release'])
    // 失败 release 不通知
    expect(coordinator.release(lease)).toBe(false)
    expect(events).toEqual(['acquire:layout-undo', 'release'])

    unsubscribe()
  })

  it('通知发生在状态更新之后：监听器回调时 snapshot 已是新状态', () => {
    const coordinator = new CanvasOperationCoordinator()
    const observed: Array<CanvasOperationLease | null> = []
    coordinator.subscribe(() => {
      observed.push(coordinator.snapshot(CANVAS_A))
    })

    const lease = coordinator.tryAcquire(CANVAS_A, 'journey-unpin-event')!
    expect(observed).toEqual([lease])
    coordinator.release(lease)
    expect(observed).toEqual([lease, null])
  })

  it('unsubscribe 后不再通知，且可重复调用不出错；其余订阅者不受影响', () => {
    const coordinator = new CanvasOperationCoordinator()
    let firstCount = 0
    let secondCount = 0
    const unsubscribeFirst = coordinator.subscribe(() => {
      firstCount += 1
    })
    coordinator.subscribe(() => {
      secondCount += 1
    })

    const lease = coordinator.tryAcquire(CANVAS_A, 'layout-undo')!
    expect(firstCount).toBe(1)
    expect(secondCount).toBe(1)

    unsubscribeFirst()
    unsubscribeFirst()
    expect(() => unsubscribeFirst()).not.toThrow()

    coordinator.release(lease)
    expect(firstCount).toBe(1)
    expect(secondCount).toBe(2)

    const next = coordinator.tryAcquire(CANVAS_A, 'layout-redo')!
    expect(firstCount).toBe(1)
    expect(secondCount).toBe(3)
    coordinator.release(next)
  })

  it('某个订阅者抛异常不会破坏状态，也不会阻止其他订阅者收到通知', () => {
    const coordinator = new CanvasOperationCoordinator()
    const calls: string[] = []
    coordinator.subscribe(() => {
      calls.push('bad')
      throw new Error('subscriber failure')
    })
    coordinator.subscribe(() => {
      calls.push('good')
    })

    let lease: CanvasOperationLease | null = null
    expect(() => {
      lease = coordinator.tryAcquire(CANVAS_A, 'layout-confirm')
    }).not.toThrow()
    expect(lease).not.toBeNull()
    expect(coordinator.snapshot(CANVAS_A)).toBe(lease)
    expect(coordinator.owns(lease!)).toBe(true)
    expect(calls).toEqual(['bad', 'good'])

    calls.length = 0
    expect(() => coordinator.release(lease!)).not.toThrow()
    expect(coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(coordinator.owns(lease!)).toBe(false)
    expect(calls).toEqual(['bad', 'good'])
  })

  it('监听器在通知中 unsubscribe 自己：本轮之后不再收到后续通知', () => {
    const coordinator = new CanvasOperationCoordinator()
    let count = 0
    const unsubscribe = coordinator.subscribe(() => {
      count += 1
      unsubscribe()
    })

    const lease = coordinator.tryAcquire(CANVAS_A, 'layout-undo')!
    expect(count).toBe(1)
    coordinator.release(lease)
    expect(count).toBe(1)
  })
})

describe('CanvasOperationCoordinator — A3. 同步通知重入保护', () => {
  it('A3-1 同步 acquire 通知中尝试 release：被拒绝且 Lease 保持有效、无第二轮通知', () => {
    const coordinator = new CanvasOperationCoordinator()
    let notificationCount = 0
    let reentrantReleaseResult: boolean | undefined
    let sawLease: CanvasOperationLease | null = null

    coordinator.subscribe(() => {
      notificationCount += 1
      const active = coordinator.snapshot(CANVAS_A)
      sawLease = active
      if (active && reentrantReleaseResult === undefined) {
        reentrantReleaseResult = coordinator.release(active)
      }
    })

    const lease = coordinator.tryAcquire(CANVAS_A, 'journey-unpin-event')
    expect(lease).not.toBeNull()
    expect(reentrantReleaseResult).toBe(false)
    // 通知回调内没有引发第二轮通知
    expect(notificationCount).toBe(1)
    expect(sawLease).toBe(lease)
    expect(coordinator.snapshot(CANVAS_A)).toBe(lease)
    expect(coordinator.owns(lease!)).toBe(true)

    // 通知结束后正常调用方释放成功（说明通知标志已复位）
    expect(coordinator.release(lease!)).toBe(true)
    expect(notificationCount).toBe(2)
    expect(coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(coordinator.owns(lease!)).toBe(false)
  })

  it('A3-2 同步通知中尝试 acquire 其他 Canvas：被拒绝且不消耗 nextId、不触发嵌套通知', () => {
    const coordinator = new CanvasOperationCoordinator()
    let notificationCount = 0
    let reentrantAcquireB: CanvasOperationLease | null = null
    let observedA: CanvasOperationLease | null = null
    let armed = true

    coordinator.subscribe(() => {
      notificationCount += 1
      if (!armed) return
      armed = false
      observedA = coordinator.snapshot(CANVAS_A)
      reentrantAcquireB = coordinator.tryAcquire(CANVAS_B, 'layout-undo')
    })

    const leaseA = coordinator.tryAcquire(CANVAS_A, 'journey-unpin-event')
    expect(leaseA).not.toBeNull()
    expect(notificationCount).toBe(1)
    expect(observedA).toBe(leaseA)
    expect(reentrantAcquireB).toBeNull()
    expect(coordinator.snapshot(CANVAS_A)).toBe(leaseA)
    expect(coordinator.owns(leaseA!)).toBe(true)
    expect(coordinator.snapshot(CANVAS_B)).toBeNull()

    // 通知结束后 Canvas B 可正常获取；ID 只比 A 大 1，说明失败重入未消耗 nextId
    expect(coordinator.release(leaseA!)).toBe(true)
    expect(notificationCount).toBe(2)
    const leaseB = coordinator.tryAcquire(CANVAS_B, 'layout-undo')
    expect(leaseB).not.toBeNull()
    expect(leaseB!.id).toBe(leaseA!.id + 1)
    expect(coordinator.owns(leaseB!)).toBe(true)
    expect(coordinator.snapshot(CANVAS_B)).toBe(leaseB)
    expect(notificationCount).toBe(3)
  })

  it('A3-3 多个订阅者按订阅顺序各收到一次通知，重入 release 为 false 且无嵌套重复', () => {
    const coordinator = new CanvasOperationCoordinator()
    const order: string[] = []
    let firstCalls = 0
    let secondCalls = 0
    let firstReleaseResult: boolean | undefined
    let firstSnapshot: CanvasOperationLease | null = null
    let secondSnapshot: CanvasOperationLease | null = null

    coordinator.subscribe(() => {
      firstCalls += 1
      order.push('first')
      const active = coordinator.snapshot(CANVAS_A)
      firstSnapshot = active
      if (active) firstReleaseResult = coordinator.release(active)
    })
    coordinator.subscribe(() => {
      secondCalls += 1
      order.push('second')
      secondSnapshot = coordinator.snapshot(CANVAS_A)
    })

    const lease = coordinator.tryAcquire(CANVAS_A, 'layout-confirm')
    expect(lease).not.toBeNull()
    expect(firstCalls).toBe(1)
    expect(secondCalls).toBe(1)
    expect(order).toEqual(['first', 'second'])
    expect(firstSnapshot).toBe(lease)
    expect(secondSnapshot).toBe(lease)
    expect(firstReleaseResult).toBe(false)
    expect(coordinator.snapshot(CANVAS_A)).toBe(lease)
    expect(coordinator.owns(lease!)).toBe(true)

    order.length = 0
    firstSnapshot = null
    secondSnapshot = null
    expect(coordinator.release(lease!)).toBe(true)
    expect(firstCalls).toBe(2)
    expect(secondCalls).toBe(2)
    expect(order).toEqual(['first', 'second'])
    expect(firstSnapshot).toBeNull()
    expect(secondSnapshot).toBeNull()
    expect(coordinator.snapshot(CANVAS_A)).toBeNull()
  })

  it('A3-4 订阅者异常后通知标志在 finally 复位，后续 release 与新操作正常', () => {
    const coordinator = new CanvasOperationCoordinator()
    let goodCalls = 0
    coordinator.subscribe(() => {
      throw new Error('subscriber failure')
    })
    coordinator.subscribe(() => {
      goodCalls += 1
    })

    let first: CanvasOperationLease | null = null
    expect(() => {
      first = coordinator.tryAcquire(CANVAS_A, 'layout-undo')
    }).not.toThrow()
    expect(first).not.toBeNull()
    expect(goodCalls).toBe(1)
    expect(coordinator.snapshot(CANVAS_A)).toBe(first)
    expect(coordinator.owns(first!)).toBe(true)

    expect(coordinator.release(first!)).toBe(true)
    expect(goodCalls).toBe(2)
    expect(coordinator.snapshot(CANVAS_A)).toBeNull()

    const next = coordinator.tryAcquire(CANVAS_A, 'layout-redo')
    expect(next).not.toBeNull()
    expect(next!.id).toBe(first!.id + 1)
    expect(coordinator.owns(next!)).toBe(true)
    expect(goodCalls).toBe(3)
    expect(coordinator.release(next!)).toBe(true)
    expect(goodCalls).toBe(4)
  })

  it('A3-5 通知结束后跨 Canvas 同时持有与独立释放能力不退化', () => {
    const coordinator = new CanvasOperationCoordinator()
    const observed: string[] = []
    coordinator.subscribe(() => {
      const a = coordinator.snapshot(CANVAS_A)
      const b = coordinator.snapshot(CANVAS_B)
      observed.push(`${a?.kind ?? 'none'}|${b?.kind ?? 'none'}`)
    })

    const leaseA = coordinator.tryAcquire(CANVAS_A, 'journey-unpin-event')
    const leaseB = coordinator.tryAcquire(CANVAS_B, 'layout-undo')
    expect(leaseA).not.toBeNull()
    expect(leaseB).not.toBeNull()
    expect(coordinator.snapshot(CANVAS_A)).toBe(leaseA)
    expect(coordinator.snapshot(CANVAS_B)).toBe(leaseB)
    expect(coordinator.owns(leaseA!)).toBe(true)
    expect(coordinator.owns(leaseB!)).toBe(true)
    expect(observed).toEqual([
      'journey-unpin-event|none',
      'journey-unpin-event|layout-undo'
    ])

    expect(coordinator.release(leaseA!)).toBe(true)
    expect(coordinator.snapshot(CANVAS_A)).toBeNull()
    expect(coordinator.snapshot(CANVAS_B)).toBe(leaseB)
    expect(coordinator.owns(leaseB!)).toBe(true)

    expect(coordinator.release(leaseB!)).toBe(true)
    expect(coordinator.snapshot(CANVAS_B)).toBeNull()
    expect(coordinator.owns(leaseA!)).toBe(false)
    expect(coordinator.owns(leaseB!)).toBe(false)
  })
})

describe('CanvasOperationCoordinator — G. 多轮操作', () => {
  it('同一 Canvas 连续 acquire/release 多轮：ID 单调递增、无历史 Lease 泄漏', () => {
    const coordinator = new CanvasOperationCoordinator()
    const issued: CanvasOperationLease[] = []
    let lastId = 0

    for (let round = 0; round < 32; round += 1) {
      const kind: CanvasOperationKind = round % 2 === 0 ? 'layout-undo' : 'journey-unpin-journey'
      const lease = coordinator.tryAcquire(CANVAS_A, kind)
      expect(lease).not.toBeNull()
      expect(lease!.id).toBe(lastId + 1)
      lastId = lease!.id
      issued.push(lease!)
      expect(coordinator.snapshot(CANVAS_A)).toBe(lease)
      expect(coordinator.tryAcquire(CANVAS_A, 'layout-redo')).toBeNull()
      expect(coordinator.release(lease!)).toBe(true)
      expect(coordinator.snapshot(CANVAS_A)).toBeNull()
      expect(coordinator.owns(lease!)).toBe(false)
    }

    // 全部历史 lease 都无法操作当前（空）状态
    for (const old of issued) {
      expect(coordinator.release(old)).toBe(false)
      expect(coordinator.owns(old)).toBe(false)
    }
  })

  it('多 Canvas 交错多轮互不干扰且各自状态独立', () => {
    const coordinator = new CanvasOperationCoordinator()
    const leaseA = coordinator.tryAcquire(CANVAS_A, 'layout-undo')!
    expect(coordinator.tryAcquire(CANVAS_B, 'layout-undo')).not.toBeNull()
    const leaseB = coordinator.snapshot(CANVAS_B)!
    expect(coordinator.release(leaseA)).toBe(true)
    expect(coordinator.snapshot(CANVAS_B)).toBe(leaseB)
    expect(coordinator.tryAcquire(CANVAS_A, 'journey-unpin-event')).not.toBeNull()
    expect(coordinator.release(leaseB)).toBe(true)
    expect(coordinator.snapshot(CANVAS_B)).toBeNull()
    expect(coordinator.snapshot(CANVAS_A)?.kind).toBe('journey-unpin-event')
  })
})
