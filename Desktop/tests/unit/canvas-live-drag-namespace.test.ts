import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  canvasLiveDragKey,
  liveDrag,
  parseLiveDragKey,
  type ChangedLiveDragKeys,
  type LiveDragKey
} from '../../src/renderer/src/features/canvas/canvas-live-drag'
import { getCanvasEdgeGeometry, type CanvasEdgeNodeBox } from '../../src/shared/domain/canvas-edge-geometry'

/**
 * Batch 5.1 — LiveDrag 命名空间隔离与回归。
 * 全部使用真实 LiveDragStore 与可控 rAF 桩，不 mock Store 行为。
 */

describe('canvasLiveDragKey 工厂与类型约束', () => {
  it('三类 Key 前缀互不为前缀，相同原始 ID 永不冲突', () => {
    const node = canvasLiveDragKey.node('shared')
    const journey = canvasLiveDragKey.journey('shared')
    const event = canvasLiveDragKey.journeyEvent('shared')
    expect(node).toBe('node:shared')
    expect(journey).toBe('journey:shared')
    expect(event).toBe('journey-event:shared')
    expect(new Set([node, journey, event]).size).toBe(3)
    expect(parseLiveDragKey(node)).toEqual({ kind: 'node', id: 'shared' })
    expect(parseLiveDragKey(journey)).toEqual({ kind: 'journey', id: 'shared' })
    expect(parseLiveDragKey(event)).toEqual({ kind: 'journey-event', id: 'shared' })
  })

  it('parseLiveDragKey 拒绝裸 ID 与未知命名空间', () => {
    expect(parseLiveDragKey('shared')).toBeNull()
    expect(parseLiveDragKey('node')).toBeNull()
    expect(parseLiveDragKey('journeyEvent:shared')).toBeNull()
  })

  it('Store 在运行时拒绝绕过工厂的裸字符串', () => {
    const bare = 'shared' as unknown as LiveDragKey
    expect(() => liveDrag.set(bare, 1, 2)).toThrow(/canvasLiveDragKey/)
    expect(() => liveDrag.clear(bare)).toThrow(/canvasLiveDragKey/)
    expect(() => liveDrag.getKeySnapshot(bare)).toThrow(/canvasLiveDragKey/)
    expect(() => liveDrag.subscribeKey(bare, vi.fn())).toThrow(/canvasLiveDragKey/)
  })
})

describe('liveDrag 命名空间隔离', () => {
  let rafQueue: Array<() => void>
  let cancelCalls: number

  beforeEach(() => {
    rafQueue = []
    cancelCalls = 0
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: () => void) => {
      rafQueue.push(cb)
      return rafQueue.length
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
      cancelCalls += 1
      rafQueue.splice(id - 1, 1)
    }))
    liveDrag.clearAll()
  })

  afterEach(() => {
    liveDrag.clearAll()
    vi.unstubAllGlobals()
  })

  function flushFrame(): void {
    const pending = [...rafQueue]
    rafQueue = []
    for (const cb of pending) cb()
  }

  it('相同原始 ID 在 node / journey / journey-event 中可独立设置', () => {
    const node = canvasLiveDragKey.node('shared')
    const journey = canvasLiveDragKey.journey('shared')
    const event = canvasLiveDragKey.journeyEvent('shared')
    liveDrag.set(node, 1, 2)
    liveDrag.set(journey, 30, 40)
    liveDrag.set(event, 500, 600)
    flushFrame()
    expect(liveDrag.getSnapshot().size).toBe(3)
    expect(liveDrag.getKeySnapshot(node)).toEqual({ x: 1, y: 2 })
    expect(liveDrag.getKeySnapshot(journey)).toEqual({ x: 30, y: 40 })
    expect(liveDrag.getKeySnapshot(event)).toEqual({ x: 500, y: 600 })
  })

  it('三类命名空间互不触发订阅，changed 集合只包含实际变动 Key', () => {
    const node = canvasLiveDragKey.node('shared')
    const journey = canvasLiveDragKey.journey('shared')
    const event = canvasLiveDragKey.journeyEvent('shared')
    const nodeListener = vi.fn()
    const journeyListener = vi.fn()
    const eventListener = vi.fn()
    const changed: Array<ChangedLiveDragKeys> = []
    liveDrag.subscribeKey(node, nodeListener)
    liveDrag.subscribeKey(journey, journeyListener)
    liveDrag.subscribeKey(event, eventListener)
    liveDrag.subscribeChanged((set) => changed.push(set))

    liveDrag.set(node, 10, 20)
    flushFrame()
    expect(nodeListener).toHaveBeenCalledTimes(1)
    expect(nodeListener).toHaveBeenCalledWith({ x: 10, y: 20 })
    expect(journeyListener).not.toHaveBeenCalled()
    expect(eventListener).not.toHaveBeenCalled()
    expect(changed).toEqual([new Set([node])])

    liveDrag.set(journey, 30, 40)
    flushFrame()
    expect(nodeListener).toHaveBeenCalledTimes(1)
    expect(journeyListener).toHaveBeenCalledTimes(1)
    expect(eventListener).not.toHaveBeenCalled()
    expect(changed[1]).toEqual(new Set([journey]))

    liveDrag.set(event, 50, 60)
    flushFrame()
    expect(nodeListener).toHaveBeenCalledTimes(1)
    expect(journeyListener).toHaveBeenCalledTimes(1)
    expect(eventListener).toHaveBeenCalledTimes(1)
    expect(changed[2]).toEqual(new Set([event]))
  })

  it('单独 clear 不影响同 ID 的其他命名空间，也不取消其他命名空间 pending 帧', () => {
    const node = canvasLiveDragKey.node('shared')
    const journey = canvasLiveDragKey.journey('shared')
    const event = canvasLiveDragKey.journeyEvent('shared')
    const journeyListener = vi.fn()
    liveDrag.subscribeKey(journey, journeyListener)
    liveDrag.set(node, 1, 2)
    liveDrag.set(journey, 3, 4)
    flushFrame()
    journeyListener.mockClear() // 首次 flush 的合法通知已断言，下面只观察 clear 后的增量
    liveDrag.set(node, 9, 9)
    liveDrag.set(event, 7, 8)
    expect(rafQueue).toHaveLength(1)

    liveDrag.clear(node)
    expect(cancelCalls).toBe(0) // journey-event 仍有 pending，帧不可取消
    expect(rafQueue).toHaveLength(1)
    expect(liveDrag.getKeySnapshot(node)).toBeNull()
    expect(liveDrag.getKeySnapshot(journey)).toEqual({ x: 3, y: 4 })
    flushFrame()
    expect(liveDrag.getKeySnapshot(event)).toEqual({ x: 7, y: 8 })
    expect(journeyListener).not.toHaveBeenCalled() // journey 坐标未变
    expect(liveDrag.getChangedSnapshot()).toEqual(new Set([event]))

    liveDrag.clear(journey)
    expect(liveDrag.getKeySnapshot(journey)).toBeNull()
    expect(liveDrag.getKeySnapshot(event)).toEqual({ x: 7, y: 8 })
  })

  it('clearAll 清除全部命名空间并通知所有订阅者 null', () => {
    const node = canvasLiveDragKey.node('shared')
    const journey = canvasLiveDragKey.journey('shared')
    const event = canvasLiveDragKey.journeyEvent('shared')
    const nodeListener = vi.fn()
    const journeyListener = vi.fn()
    const eventListener = vi.fn()
    liveDrag.subscribeKey(node, nodeListener)
    liveDrag.subscribeKey(journey, journeyListener)
    liveDrag.subscribeKey(event, eventListener)
    liveDrag.set(node, 1, 2)
    liveDrag.set(journey, 3, 4)
    liveDrag.set(event, 5, 6)
    flushFrame()
    liveDrag.set(journey, 100, 200) // 清之前留下一个 pending 帧

    liveDrag.clearAll()
    expect(cancelCalls).toBe(1)
    expect(rafQueue).toHaveLength(0)
    expect(liveDrag.getSnapshot().size).toBe(0)
    expect(liveDrag.getKeySnapshot(node)).toBeNull()
    expect(liveDrag.getKeySnapshot(journey)).toBeNull()
    expect(liveDrag.getKeySnapshot(event)).toBeNull()
    expect(nodeListener).toHaveBeenLastCalledWith(null)
    expect(journeyListener).toHaveBeenLastCalledWith(null)
    expect(eventListener).toHaveBeenLastCalledWith(null)
    expect(liveDrag.getChangedSnapshot()).toEqual(new Set([node, journey, event]))
  })
})

describe('liveDrag 坐标行为与 Node 回归', () => {
  let rafQueue: Array<() => void>
  let rafCalls: number
  let cancelCalls: number

  beforeEach(() => {
    rafQueue = []
    rafCalls = 0
    cancelCalls = 0
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: () => void) => {
      rafCalls += 1
      rafQueue.push(cb)
      return rafQueue.length
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
      cancelCalls += 1
      rafQueue.splice(id - 1, 1)
    }))
    liveDrag.clearAll()
  })

  afterEach(() => {
    liveDrag.clearAll()
    vi.unstubAllGlobals()
  })

  function flushFrame(): void {
    const pending = [...rafQueue]
    rafQueue = []
    for (const cb of pending) cb()
  }

  it('RAF 内多次坐标变化合并为最后值，且同坐标去重按 Key 独立判断', () => {
    const node = canvasLiveDragKey.node('n1')
    const journey = canvasLiveDragKey.journey('n1')
    const listener = vi.fn()
    liveDrag.subscribeKey(node, listener)
    liveDrag.set(node, 1, 1)
    liveDrag.set(node, 2, 2)
    liveDrag.set(node, 3, 3)
    expect(rafCalls).toBe(1)
    flushFrame()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith({ x: 3, y: 3 })
    const changedRef = liveDrag.getChangedSnapshot()

    // journey 命名空间写入不影响 node 的去重判断
    liveDrag.set(journey, 3, 3)
    flushFrame()
    expect(liveDrag.getKeySnapshot(node)).toEqual({ x: 3, y: 3 })
    expect(liveDrag.getChangedSnapshot()).not.toBe(changedRef)
    expect(listener).toHaveBeenCalledTimes(1)
    liveDrag.set(node, 3, 3)
    expect(rafCalls).toBe(2) // 仅 journey 那一次调度
    expect(liveDrag.getChangedSnapshot()).toEqual(new Set([journey]))
  })

  it('同一 Key 的多个订阅者均收到更新，unsubscribe 后不再收到', () => {
    const node = canvasLiveDragKey.node('n1')
    const a = vi.fn()
    const b = vi.fn()
    const unsubA = liveDrag.subscribeKey(node, a)
    const unsubB = liveDrag.subscribeKey(node, b)
    liveDrag.set(node, 10, 20)
    flushFrame()
    expect(a).toHaveBeenCalledWith({ x: 10, y: 20 })
    expect(b).toHaveBeenCalledWith({ x: 10, y: 20 })
    unsubA()
    liveDrag.set(node, 30, 40)
    flushFrame()
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(2)
    expect(b).toHaveBeenLastCalledWith({ x: 30, y: 40 })
    unsubB()
  })

  it('普通 Record Node 拖拽：dragstart → liveMove → dragend clear 无残留', () => {
    const node = canvasLiveDragKey.node('record-1')
    const finalX = 420
    const finalY = 260
    liveDrag.set(node, 100, 100) // onDragStart
    liveDrag.set(node, 200, 180) // onLiveMove
    liveDrag.set(node, finalX, finalY)
    expect(rafQueue).toHaveLength(1)
    flushFrame()
    expect(liveDrag.getKeySnapshot(node)).toEqual({ x: finalX, y: finalY })
    // CanvasPage.onMoved：先 clear 再 setNodes
    liveDrag.clear(node)
    expect(cancelCalls).toBe(0) // 无 pending 帧可取消
    expect(rafQueue).toHaveLength(0)
    expect(liveDrag.getKeySnapshot(node)).toBeNull()
    expect(liveDrag.getSnapshot().size).toBe(0)
    expect(liveDrag.getChangedSnapshot()).toEqual(new Set([node]))
  })

  it('Canvas 连线订阅的 node Key 临时坐标驱动几何跟随', () => {
    const fromKey = canvasLiveDragKey.node('from')
    const toKey = canvasLiveDragKey.node('to')
    const fromNode: CanvasEdgeNodeBox = { positionX: 0, positionY: 0, width: 200, height: 120 }
    const toNode: CanvasEdgeNodeBox = { positionX: 400, positionY: 0, width: 200, height: 120 }
    const geometryAt = (): ReturnType<typeof getCanvasEdgeGeometry> => {
      const fromLive = liveDrag.getKeySnapshot(fromKey)
      const toLive = liveDrag.getKeySnapshot(toKey)
      return getCanvasEdgeGeometry(
        fromLive ? { ...fromNode, positionX: fromLive.x, positionY: fromLive.y } : fromNode,
        toLive ? { ...toNode, positionX: toLive.x, positionY: toLive.y } : toNode
      )
    }
    const before = geometryAt()!
    liveDrag.set(fromKey, 100, 50)
    flushFrame()
    const after = geometryAt()!
    expect(after.from).not.toEqual(before.from)
    expect(after.from.x).toBeGreaterThan(before.from.x)
    liveDrag.clear(fromKey)
    expect(geometryAt()!.from).toEqual(before.from)
  })

  it('Layout Transition 按 node Key 逐帧过渡并在结束时清空临时态', () => {
    const key = canvasLiveDragKey.node('layout-node')
    const intermediate: Array<{ x: number; y: number } | null> = []
    const unsubscribe = liveDrag.subscribeKey(key, (pos) => intermediate.push(pos))
    // 起点读取当前实时坐标（无则回退事件起点），再逐帧写入插值，最后 clear
    const start = liveDrag.getKeySnapshot(key) ?? { x: 0, y: 0 }
    const target = { x: 300, y: 200 }
    for (const t of [0.25, 0.5, 0.75, 1]) {
      liveDrag.set(key, start.x + (target.x - start.x) * t, start.y + (target.y - start.y) * t)
      flushFrame()
    }
    expect(liveDrag.getKeySnapshot(key)).toEqual(target)
    expect(intermediate).toEqual([
      { x: 75, y: 50 },
      { x: 150, y: 100 },
      { x: 225, y: 150 },
      { x: 300, y: 200 }
    ])
    liveDrag.clear(key)
    expect(liveDrag.getKeySnapshot(key)).toBeNull()
    expect(intermediate[intermediate.length - 1]).toBeNull()
    unsubscribe()
  })

  it('卸载兜底 clearAll 后无残留坐标、无 RAF，退订后订阅集合释放', () => {
    const keys: LiveDragKey[] = [
      canvasLiveDragKey.node('n1'),
      canvasLiveDragKey.journey('g1'),
      canvasLiveDragKey.journeyEvent('e1')
    ]
    const unsubscribes = keys.map((key) => liveDrag.subscribeKey(key, vi.fn()))
    for (const key of keys) liveDrag.set(key, 10, 20)
    flushFrame()
    liveDrag.set(keys[0], 99, 99) // 再制造一个 pending RAF
    for (const unsub of unsubscribes) unsub()
    liveDrag.clearAll()
    expect(cancelCalls).toBeGreaterThan(0)
    expect(rafQueue).toHaveLength(0)
    expect(liveDrag.getSnapshot().size).toBe(0)
    expect(liveDrag.getChangedSnapshot().size).toBe(3)
  })
})
