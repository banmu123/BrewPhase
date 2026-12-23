import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { liveDrag } from '../../src/renderer/src/features/canvas/canvas-live-drag'

/**
 * `subscribeChanged` / `getChangedSnapshot` 增量通知契约（§24.5 / §15.2）。
 * 既有 7 个 liveDrag 单测原样保留（canvas-edge-geometry.test.ts），此处只追加。
 */

describe('liveDrag changed 通道', () => {
  let rafQueue: Array<() => void>
  beforeEach(() => {
    rafQueue = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: () => void) => {
      rafQueue.push(cb)
      return rafQueue.length
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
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

  it('flush 每帧恰好通知一次，changed 为去重后的变动节点集合', () => {
    const changed: Array<ReadonlySet<string>> = []
    liveDrag.subscribeChanged((set) => changed.push(set))
    liveDrag.set('a', 1, 1)
    liveDrag.set('a', 2, 2)
    liveDrag.set('b', 3, 3)
    flushFrame()
    expect(changed).toHaveLength(1)
    expect(changed[0]).toEqual(new Set(['a', 'b']))
    expect(liveDrag.getChangedSnapshot()).toEqual(new Set(['a', 'b']))
  })

  it('同节点重复 set 合并为一次通知', () => {
    const nodeA = vi.fn()
    liveDrag.subscribeNode('a', nodeA)
    liveDrag.set('a', 1, 1)
    liveDrag.set('a', 2, 2)
    liveDrag.set('a', 3, 3)
    flushFrame()
    expect(nodeA).toHaveBeenCalledTimes(1)
    expect(nodeA).toHaveBeenCalledWith({ x: 3, y: 3 })
  })

  it('clear：changedSnapshot = {nodeId}，并通知 subscribeChanged 与该节点订阅者 null', () => {
    const changed: Array<ReadonlySet<string>> = []
    const nodeA = vi.fn()
    liveDrag.subscribeChanged((set) => changed.push(set))
    liveDrag.subscribeNode('a', nodeA)
    liveDrag.set('a', 1, 1)
    flushFrame()
    liveDrag.clear('a')
    expect(changed).toHaveLength(2)
    expect(changed[1]).toEqual(new Set(['a']))
    expect(nodeA).toHaveBeenLastCalledWith(null)
    expect(liveDrag.getNodeSnapshot('a')).toBeNull()
  })

  it('clearAll：所有已订阅节点收到 null，changed 包含全部已清除节点', () => {
    const changed: Array<ReadonlySet<string>> = []
    const nodeA = vi.fn()
    const nodeB = vi.fn()
    liveDrag.subscribeChanged((set) => changed.push(set))
    liveDrag.subscribeNode('a', nodeA)
    liveDrag.subscribeNode('b', nodeB)
    liveDrag.set('a', 1, 1)
    liveDrag.set('b', 2, 2)
    flushFrame()
    liveDrag.clearAll()
    expect(changed[changed.length - 1]).toEqual(new Set(['a', 'b']))
    expect(nodeA).toHaveBeenLastCalledWith(null)
    expect(nodeB).toHaveBeenLastCalledWith(null)
  })

  it('退订后不再通知；无订阅者时资源释放', () => {
    const changed: Array<ReadonlySet<string>> = []
    const unsubscribe = liveDrag.subscribeChanged((set) => changed.push(set))
    unsubscribe()
    liveDrag.set('a', 1, 1)
    flushFrame()
    expect(changed).toHaveLength(0)
  })

  it('仅 pending、快照为空时 clearAll 不触发通知', () => {
    const changed: Array<ReadonlySet<string>> = []
    liveDrag.subscribeChanged((set) => changed.push(set))
    liveDrag.set('a', 1, 1)
    liveDrag.clearAll() // 未 flush：没有任何节点曾向订阅者发布过坐标
    flushFrame()
    expect(changed).toHaveLength(0)
    expect(liveDrag.getChangedSnapshot()).toEqual(new Set())
  })

  it('getChangedSnapshot 引用稳定：无变化时返回同一对象', () => {
    const first = liveDrag.getChangedSnapshot()
    expect(liveDrag.getChangedSnapshot()).toBe(first)
    liveDrag.set('a', 1, 1)
    flushFrame()
    expect(liveDrag.getChangedSnapshot()).not.toBe(first)
  })
})

describe('liveDrag 相同坐标去重（P2-2）', () => {
  let pendingFrames: Array<() => void>
  let rafCalls: number
  let nextId: number

  beforeEach(() => {
    pendingFrames = []
    rafCalls = 0
    nextId = 1
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: () => void) => {
      rafCalls += 1
      const id = nextId
      nextId += 1
      pendingFrames.push(cb)
      return id
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn(() => {
      // 仅用于断言取消发生；具体队列清理由 test 需要时手动同步
    }))
    liveDrag.clearAll()
  })

  afterEach(() => {
    liveDrag.clearAll()
    vi.unstubAllGlobals()
  })

  function flush(): void {
    const callbacks = [...pendingFrames]
    pendingFrames = []
    for (const cb of callbacks) cb()
  }

  it('与已发布快照坐标相同：不调度 RAF、不产生通知', () => {
    const changed = vi.fn()
    const nodeA = vi.fn()
    liveDrag.subscribeChanged(changed)
    liveDrag.subscribeNode('a', nodeA)
    liveDrag.set('a', 10, 20)
    flush()
    expect(rafCalls).toBe(1)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(nodeA).toHaveBeenCalledTimes(1)
    const snapshotRef = liveDrag.getChangedSnapshot()

    liveDrag.set('a', 10, 20)
    expect(rafCalls).toBe(1)
    expect(pendingFrames).toHaveLength(0)
    flush()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(nodeA).toHaveBeenCalledTimes(1)
    expect(liveDrag.getChangedSnapshot()).toBe(snapshotRef)
  })

  it('与 pending 坐标相同：不重复写入、不重复调度', () => {
    const changed = vi.fn()
    liveDrag.subscribeChanged(changed)
    liveDrag.set('a', 5, 6)
    liveDrag.set('a', 5, 6)
    liveDrag.set('a', 5, 6)
    expect(rafCalls).toBe(1)
    flush()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(changed).toHaveBeenCalledWith(new Set(['a']))
  })

  it('移动后回到已发布坐标：flush 不产生变化通知，保留旧快照', () => {
    liveDrag.set('a', 10, 10)
    flush()
    const changed = vi.fn()
    const nodeA = vi.fn()
    liveDrag.subscribeChanged(changed)
    liveDrag.subscribeNode('a', nodeA)
    const snapshotRef = liveDrag.getChangedSnapshot()

    liveDrag.set('a', 30, 30)
    liveDrag.set('a', 10, 10)
    flush()
    expect(changed).not.toHaveBeenCalled()
    expect(nodeA).not.toHaveBeenCalled()
    expect(liveDrag.getNodeSnapshot('a')).toEqual({ x: 10, y: 10 })
    expect(liveDrag.getChangedSnapshot()).toBe(snapshotRef)
  })

  it('不同坐标连续写入保留最后值；多节点同帧仍合并', () => {
    const changed = vi.fn()
    const nodeA = vi.fn()
    liveDrag.subscribeChanged(changed)
    liveDrag.subscribeNode('a', nodeA)
    liveDrag.set('a', 1, 1)
    liveDrag.set('a', 2, 2)
    liveDrag.set('a', 3, 3)
    liveDrag.set('b', 4, 4)
    expect(rafCalls).toBe(1)
    flush()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(nodeA).toHaveBeenCalledTimes(1)
    expect(nodeA).toHaveBeenCalledWith({ x: 3, y: 3 })
    expect(liveDrag.getNodeSnapshot('b')).toEqual({ x: 4, y: 4 })
  })

  it('clear 仍可清理 pending：未 flush 的重复写入被取消，不通知', () => {
    const changed = vi.fn()
    liveDrag.subscribeChanged(changed)
    liveDrag.set('a', 7, 7)
    liveDrag.set('a', 7, 7)
    liveDrag.clear('a')
    flush()
    expect(changed).not.toHaveBeenCalled()
    expect(liveDrag.getNodeSnapshot('a')).toBeNull()
  })
})
