import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  edgePulses,
  pulseDots,
  pulsePhase,
  pulsePositions
} from '../../src/renderer/src/features/canvas/canvas-edge-pulse'
import { getCanvasEdgeGeometry, pointOnQuadratic } from '../../src/shared/domain/canvas-edge-geometry'

/**
 * 光点逐帧刷新（P1）：验证**帧通知通道**真的在工作，而不只是生命周期标记。
 *
 * 早期实现的 bug：ticker 只在「脉冲过期」时 notify，中间帧不通知渲染层，
 * 于是 `pulsePhase(pulse, Date.now())` 虽然能算出位置却没人重渲染——光点静止。
 * 这里用可控 rAF 驱动器逐帧推进，断言订阅者每帧被通知、光点位置逐帧变化。
 */

const EDGE_A = 'e1e1e1e1-1111-4111-8111-000000000001'
const EDGE_B = 'e1e1e1e1-1111-4111-8111-000000000002'
const START = 1_000_000

type FrameDriver = {
  step: (ms: number) => void
  pending: () => number
}

/** 可控 rAF：step() = 推进时钟 + 执行本帧排程（tick 内新排的留在队列里）。 */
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

const GEOMETRY = getCanvasEdgeGeometry(
  { positionX: 0, positionY: 0, width: 240, height: 180 },
  { positionX: 520, positionY: 320, width: 240, height: 180 }
)!

describe('edge pulse frame channel', () => {
  let driver: FrameDriver

  beforeEach(() => {
    edgePulses.clearAll()
    driver = installFrameDriver()
  })

  afterEach(() => {
    edgePulses.clearAll()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('start 立即通知一帧并排入 ticker（光点不等下一帧）', () => {
    const frames: number[] = []
    const unsubscribe = edgePulses.subscribeFrame(() => frames.push(edgePulses.getFrameSnapshot()))
    edgePulses.start(EDGE_A, START)
    expect(frames).toHaveLength(1)
    expect(driver.pending()).toBe(1)
    unsubscribe()
  })

  it('脉冲期间每帧都通知连线层订阅者（不是只在结束时通知）', () => {
    const frames: number[] = []
    const unsubscribe = edgePulses.subscribeFrame(() => frames.push(1))
    edgePulses.start(EDGE_A, START)
    for (let i = 0; i < 5; i += 1) driver.step(16)
    // start 的那一次 + 5 个中间帧
    expect(frames).toHaveLength(6)
    unsubscribe()
  })

  it('不同时间点的光点位置确实发生变化（真实移动，不是静态点）', () => {
    edgePulses.start(EDGE_A, START)
    const early = edgePulses.get(EDGE_A, START + 80)!
    const late = edgePulses.get(EDGE_A, START + 600)!
    const earlyDots = pulseDots(GEOMETRY, pulsePhase(early, START + 80)!)
    const lateDots = pulseDots(GEOMETRY, pulsePhase(late, START + 600)!)

    // 双向扩散：两个点都朝相反方向移动了明显距离
    const moved0 = Math.hypot(earlyDots[0].x - lateDots[0].x, earlyDots[0].y - lateDots[0].y)
    const moved1 = Math.hypot(earlyDots[1].x - lateDots[1].x, earlyDots[1].y - lateDots[1].y)
    expect(moved0).toBeGreaterThan(20)
    expect(moved1).toBeGreaterThan(20)
    // 反向：两个 t 分别向起点（减小）与终点（增大）扩散
    const earlyT = pulsePositions(pulsePhase(early, START + 80)!)[0].t
    const lateT = pulsePositions(pulsePhase(late, START + 600)!)[0].t
    expect(earlyT).toBeLessThan(0.5)
    expect(lateT).toBeGreaterThan(0)
    expect(lateT).toBeLessThan(earlyT) // 随相位推进持续向起点靠拢
  })

  it('任意时刻的光点都落在真实贝塞尔曲线上（含节点被拖动后的新几何）', () => {
    const movedGeometry = getCanvasEdgeGeometry(
      { positionX: 320, positionY: 140, width: 240, height: 180 },
      { positionX: 40, positionY: 520, width: 240, height: 180 }
    )!
    for (const geometry of [GEOMETRY, movedGeometry]) {
      for (const offset of [0, 120, 400, 780]) {
        const now = START + offset
        edgePulses.start(EDGE_A, START)
        const pulse = edgePulses.get(EDGE_A, now)!
        const phase = pulsePhase(pulse, now)!
        const dots = pulseDots(geometry, phase)
        pulsePositions(phase).forEach(({ t }, index) => {
          const expected = pointOnQuadratic(geometry.from, geometry.control, geometry.to, t)
          expect(dots[index].x).toBeCloseTo(expected.x, 6)
          expect(dots[index].y).toBeCloseTo(expected.y, 6)
        })
        edgePulses.clearAll()
      }
    }
  })

  it('约 900ms 后脉冲结束，ticker 完全停止（无活动脉冲时零 RAF）', () => {
    edgePulses.start(EDGE_A, START)
    driver.step(700)
    expect(edgePulses.activeCount()).toBe(1)
    expect(driver.pending()).toBe(1)

    driver.step(250) // 累计 950ms > 900ms
    expect(edgePulses.activeCount()).toBe(0)
    expect(driver.pending()).toBe(0)
    expect(edgePulses.get(EDGE_A)).toBeNull()
  })

  it('结束后再推进时间不会复活动画', () => {
    edgePulses.start(EDGE_A, START)
    driver.step(1_000)
    const framesAfterEnd = (() => {
      let count = 0
      const unsubscribe = edgePulses.subscribeFrame(() => {
        count += 1
      })
      for (let i = 0; i < 5; i += 1) driver.step(16)
      unsubscribe()
      return count
    })()
    expect(framesAfterEnd).toBe(0)
  })

  it('页面级订阅只在开始 / 结束各通知一次，不逐帧 setState', () => {
    const pageCalls: number[] = []
    const unsubscribe = edgePulses.subscribe(() => pageCalls.push(Date.now()))
    edgePulses.start(EDGE_A, START)
    // 480ms 内 30 帧
    for (let i = 0; i < 30; i += 1) driver.step(16)
    expect(pageCalls).toHaveLength(1)
    // 跨过 900ms：结束那一下再通知一次
    driver.step(500)
    expect(pageCalls).toHaveLength(2)
    unsubscribe()
  })

  it('reduced-motion：不产生运动光点，也不逐帧通知（只到期抹一次）', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) })
    const frames: number[] = []
    const unsubscribe = edgePulses.subscribeFrame(() => frames.push(1))
    edgePulses.start(EDGE_A, START)

    const pulse = edgePulses.get(EDGE_A, START + 100)
    expect(pulse).not.toBeNull()
    expect(pulse!.span).toBe(0)
    expect(pulsePhase(pulse!, START + 100)).toBeNull()

    expect(frames).toHaveLength(0)
    for (let i = 0; i < 10; i += 1) driver.step(16)
    expect(frames).toHaveLength(0)

    // 到期时通知一次（把静态强调抹掉），随后 ticker 停止
    driver.step(1_000)
    expect(frames).toHaveLength(1)
    expect(driver.pending()).toBe(0)
    unsubscribe()
  })

  it('多条边同时创建：动画互不覆盖，各自独立结束', () => {
    edgePulses.start(EDGE_A, START)
    edgePulses.start(EDGE_B, START)
    expect(edgePulses.activeCount()).toBe(2)

    driver.step(300)
    expect(edgePulses.get(EDGE_A, START + 300)).not.toBeNull()
    expect(edgePulses.get(EDGE_B, START + 300)).not.toBeNull()

    // 一条先过期（startedAt 不同）：另一条仍在
    edgePulses.start(EDGE_B, START + 300)
    driver.step(700)
    expect(edgePulses.get(EDGE_A, START + 1_000)).toBeNull()
    expect(edgePulses.get(EDGE_B, START + 1_000)).not.toBeNull()

    driver.step(400)
    expect(edgePulses.activeCount()).toBe(0)
    expect(driver.pending()).toBe(0)
  })

  it('clearAll 取消 ticker 并抹掉光点（卸载兜底）', () => {
    edgePulses.start(EDGE_A, START)
    expect(driver.pending()).toBe(1)
    edgePulses.clearAll()
    expect(driver.pending()).toBe(0)
    expect(edgePulses.activeCount()).toBe(0)
    expect(edgePulses.get(EDGE_A)).toBeNull()
    // clearAll 后帧订阅者被通知一次（抹除残留光点）
    const frames: number[] = []
    const unsubscribe = edgePulses.subscribeFrame(() => frames.push(1))
    edgePulses.start(EDGE_B, START)
    edgePulses.clearAll()
    expect(frames.length).toBeGreaterThanOrEqual(2) // start 一次 + clear 一次
    unsubscribe()
  })
})
