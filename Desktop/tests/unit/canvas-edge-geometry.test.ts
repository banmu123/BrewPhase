import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getCanvasEdgeGeometry,
  pointOnQuadratic,
  type CanvasEdgeNodeBox
} from '../../src/shared/domain/canvas-edge-geometry'
import { canvasLiveDragKey, liveDrag } from '../../src/renderer/src/features/canvas/canvas-live-drag'

/**
 * Canvas 连线几何（唯一公式来源）+ 拖拽实时坐标 store：
 * - 几何：世界坐标计算，缩放无关；近 / 远、四方向、左右交换都要合法；
 * - 标签锚点与曲线共享同一份数据；
 * - store：rAF 合并快照、clear 取消 pending 帧、卸载清空。
 */

function box(x: number, y: number, width = 240, height = 180): CanvasEdgeNodeBox {
  return { positionX: x, positionY: y, width, height }
}

describe('getCanvasEdgeGeometry', () => {
  it('近距连线：几何合法（控制点在两端之间附近，长度>0）', () => {
    const geometry = getCanvasEdgeGeometry(box(0, 0), box(120, 40))
    expect(geometry).not.toBeNull()
    const { from, to, control, label, length } = geometry!
    expect(from).toEqual({ x: 120, y: 90 })
    expect(to).toEqual({ x: 240, y: 130 })
    expect(length).toBeCloseTo(Math.hypot(120, 40), 6)
    expect(Number.isFinite(control.x)).toBe(true)
    expect(Number.isFinite(control.y)).toBe(true)
    // 短连线弧度几乎直：控制点离中点不超过封顶 48
    const midX = (from.x + to.x) / 2
    const midY = (from.y + to.y) / 2
    expect(Math.hypot(control.x - midX, control.y - midY)).toBeLessThanOrEqual(48 + 1e-6)
  })

  it('远距连线：弧度封顶在 48（控制点距中点 = 48）', () => {
    const geometry = getCanvasEdgeGeometry(box(0, 0), box(2000, 0))
    const { from, to, control } = geometry!
    const midX = (from.x + to.x) / 2
    expect(control.x).toBeCloseTo(midX, 6)
    expect(Math.abs(control.y - (from.y + to.y) / 2)).toBeCloseTo(48, 6)
  })

  it('节点向四个方向移动：曲线终点正确跟随', () => {
    const from = box(0, 0)
    const moves: Array<[number, number]> = [
      [400, 0], // 右
      [-400, 0], // 左（to 在 from 左侧）
      [0, 600], // 下
      [0, -600] // 上
    ]
    for (const [x, y] of moves) {
      const geometry = getCanvasEdgeGeometry(from, box(x, y))
      expect(geometry).not.toBeNull()
      expect(geometry!.to.x).toBe(x + 120)
      expect(geometry!.to.y).toBe(y + 90)
      expect(Number.isFinite(geometry!.control.x)).toBe(true)
      expect(Number.isFinite(geometry!.label.y)).toBe(true)
    }
  })

  it('两端左右交换：无 NaN、无异常坐标，标签仍落在曲线 t=0.5 处', () => {
    const a = box(0, 0)
    const b = box(500, 300)
    const forward = getCanvasEdgeGeometry(a, b)!
    const backward = getCanvasEdgeGeometry(b, a)!
    for (const geometry of [forward, backward]) {
      for (const point of [geometry.from, geometry.to, geometry.control, geometry.label]) {
        expect(Number.isNaN(point.x)).toBe(false)
        expect(Number.isNaN(point.y)).toBe(false)
        expect(Number.isFinite(point.x)).toBe(true)
        expect(Number.isFinite(point.y)).toBe(true)
      }
      const mid = pointOnQuadratic(geometry.from, geometry.control, geometry.to, 0.5)
      expect(geometry.label.x).toBeCloseTo(mid.x, 6)
      expect(geometry.label.y).toBeCloseTo(mid.y, 6)
    }
  })

  it('标签位置始终由同一条曲线计算（任意端点下 t=0.5 都重合）', () => {
    const cases: Array<[CanvasEdgeNodeBox, CanvasEdgeNodeBox]> = [
      [box(10, 20), box(90, 500)],
      [box(-300, -200), box(800, 700)],
      [box(0, 0, 90, 90), box(60, 60, 90, 90)], // 部分重叠但中心不重合
      [box(1000, 1000), box(1000, 1400)] // 纯垂直
    ]
    for (const [from, to] of cases) {
      const geometry = getCanvasEdgeGeometry(from, to)!
      const mid = pointOnQuadratic(geometry.from, geometry.control, geometry.to, 0.5)
      expect(geometry.label.x).toBeCloseTo(mid.x, 6)
      expect(geometry.label.y).toBeCloseTo(mid.y, 6)
    }
  })

  it('端点重合返回 null（不画悬空线）', () => {
    // 两个节点盒完全重叠 → 中心重合 → length < 1
    expect(getCanvasEdgeGeometry(box(0, 0), box(0, 0))).toBeNull()
    expect(getCanvasEdgeGeometry(box(50, 50, 100, 100), box(50, 50, 100, 100))).toBeNull()
  })

  it('缩放不进入世界坐标：同一输入任何缩放下几何一致', () => {
    const from = box(0, 0)
    const to = box(600, 200)
    // 几何函数不接收缩放参数——世界坐标结果天然缩放无关。
    // 这里用两次调用 + 深比较断言「同一输入 → 同一输出」的纯函数性质。
    expect(getCanvasEdgeGeometry(from, to)).toEqual(getCanvasEdgeGeometry(from, to))
    const geometry = getCanvasEdgeGeometry(from, to)!
    // 数值只由世界坐标决定（换算成屏幕是渲染层 worldToScreen 的事）
    expect(geometry.from).toEqual({ x: 120, y: 90 })
    expect(geometry.to).toEqual({ x: 720, y: 290 })
  })
})

describe('liveDrag store', () => {
  const nodeKey = canvasLiveDragKey.node
  let rafQueue: Array<() => void>
  let rafSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    rafQueue = []
    rafSpy = vi.fn((cb: () => void) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    // 与真实行为一致：cancel 把回调移出队列（clear 才能真正拦下 pending 帧）
    vi.stubGlobal('requestAnimationFrame', rafSpy)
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

  it('set 合并到每帧一次快照替换并通知订阅者', () => {
    const listener = vi.fn()
    const unsubscribe = liveDrag.subscribe(listener)
    liveDrag.set(nodeKey('a'), 10, 20)
    expect(listener).not.toHaveBeenCalled() // 未到帧：不通知
    liveDrag.set(nodeKey('b'), 30, 40)
    expect(rafQueue).toHaveLength(1) // 两次 set 共享同一帧
    flushFrame()
    expect(listener).toHaveBeenCalledTimes(1)
    const snapshot = liveDrag.getSnapshot()
    expect(snapshot.get(nodeKey('a'))).toEqual({ x: 10, y: 20 })
    expect(snapshot.get(nodeKey('b'))).toEqual({ x: 30, y: 40 })
    unsubscribe()
  })

  it('clear 取消 pending 帧：dragend 的最终位置不被旧坐标覆盖', () => {
    const listener = vi.fn()
    liveDrag.subscribe(listener)
    liveDrag.set(nodeKey('a'), 10, 20)
    expect(rafQueue).toHaveLength(1)
    liveDrag.clear(nodeKey('a'))
    expect(rafQueue).toHaveLength(0) // pending RAF 已取消
    flushFrame()
    expect(listener).not.toHaveBeenCalled()
    expect(liveDrag.getSnapshot().has(nodeKey('a'))).toBe(false)
  })

  it('快照引用稳定：无 flush 时 getSnapshot 返回同一对象', () => {
    const first = liveDrag.getSnapshot()
    expect(liveDrag.getSnapshot()).toBe(first)
    liveDrag.set(nodeKey('a'), 1, 2)
    flushFrame()
    expect(liveDrag.getSnapshot()).not.toBe(first)
  })

  it('clearAll 清空快照与 pending（卸载兜底）', () => {
    liveDrag.set(nodeKey('a'), 1, 2)
    liveDrag.clearAll()
    expect(rafQueue).toHaveLength(0)
    expect(liveDrag.getSnapshot().size).toBe(0)
  })
})
