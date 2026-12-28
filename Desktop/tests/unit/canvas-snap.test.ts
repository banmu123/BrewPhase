import { describe, expect, it } from 'vitest'
import {
  CANVAS_SNAP_SCREEN_THRESHOLD_PX,
  computeCanvasSnap,
  type CanvasSnapInput,
  type SnapNodeBox
} from '../../src/shared/domain/canvas-snap'

/**
 * Batch 5.6：Record 节点软吸附纯函数。
 *
 * 覆盖边缘 / 中心锚点、阈值边界、双轴、多候选与平局确定性、幂等性、
 * 输入不可变、非法数值，以及 0.5x / 1x / 2x 下「10 屏幕像素」阈值语义一致。
 */

function box(partial: Partial<SnapNodeBox> & { id: string }): SnapNodeBox {
  return { x: 0, y: 0, width: 100, height: 100, ...partial }
}

function snap(input: CanvasSnapInput) {
  return computeCanvasSnap(input)
}

describe('computeCanvasSnap：边缘与中心锚点', () => {
  it('左边缘吸附：移动节点 start 对齐候选节点 start', () => {
    const moving = box({ id: 'm', x: 100, y: 0 })
    const candidate = box({ id: 'c', x: 107, y: 500, width: 300, height: 100 })
    const result = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })

    expect(result.snappedX).toBe(true)
    expect(result.snappedY).toBe(false)
    expect(result.x).toBeCloseTo(107, 6)
    expect(result.y).toBe(0)
    expect(result.guides).toHaveLength(1)
    expect(result.guides[0]).toMatchObject({
      axis: 'x',
      position: 107,
      movingAnchor: 'start',
      candidateAnchor: 'start',
      candidateId: 'c',
      delta: 7
    })
  })

  it('右边缘吸附：移动节点 end 对齐候选节点 end', () => {
    const moving = box({ id: 'm', x: 595, y: 0 })
    const candidate = box({ id: 'c', x: 400, y: 500, width: 300, height: 100 })
    const result = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })

    expect(result.snappedX).toBe(true)
    expect(result.x).toBeCloseTo(600, 6)
    expect(result.guides[0]).toMatchObject({
      axis: 'x',
      position: 700,
      movingAnchor: 'end',
      candidateAnchor: 'end',
      delta: 5
    })
  })

  it('水平中心线吸附：移动节点 centerX 对齐候选节点 centerX', () => {
    const moving = box({ id: 'm', x: 395, y: 0 })
    const candidate = box({ id: 'c', x: 300, y: 500, width: 300, height: 100 })
    const result = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })

    expect(result.snappedX).toBe(true)
    expect(result.x).toBeCloseTo(400, 6)
    expect(result.guides[0]).toMatchObject({
      axis: 'x',
      position: 450,
      movingAnchor: 'center',
      candidateAnchor: 'center',
      delta: 5
    })
  })

  it('上边缘吸附：移动节点 start 对齐候选节点 start（Y 轴）', () => {
    const moving = box({ id: 'm', x: 0, y: 100 })
    const candidate = box({ id: 'c', x: 500, y: 107, width: 100, height: 200 })
    const result = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })

    expect(result.snappedY).toBe(true)
    expect(result.snappedX).toBe(false)
    expect(result.y).toBeCloseTo(107, 6)
    expect(result.guides[0]).toMatchObject({
      axis: 'y',
      position: 107,
      movingAnchor: 'start',
      candidateAnchor: 'start',
      delta: 7
    })
  })

  it('下边缘吸附：移动节点 end 对齐候选节点 end（Y 轴）', () => {
    const moving = box({ id: 'm', x: 0, y: 595 })
    const candidate = box({ id: 'c', x: 500, y: 100, width: 100, height: 600 })
    const result = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })

    expect(result.snappedY).toBe(true)
    expect(result.y).toBeCloseTo(600, 6)
    expect(result.guides[0]).toMatchObject({
      axis: 'y',
      position: 700,
      movingAnchor: 'end',
      candidateAnchor: 'end',
      delta: 5
    })
  })

  it('垂直中心线吸附：移动节点 centerY 对齐候选节点 centerY', () => {
    const moving = box({ id: 'm', x: 0, y: 345 })
    const candidate = box({ id: 'c', x: 500, y: 100, width: 100, height: 600 })
    const result = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })

    expect(result.snappedY).toBe(true)
    expect(result.y).toBeCloseTo(350, 6)
    expect(result.guides[0]).toMatchObject({
      axis: 'y',
      position: 400,
      movingAnchor: 'center',
      candidateAnchor: 'center',
      delta: 5
    })
  })
})

describe('computeCanvasSnap：阈值与边界', () => {
  it('阈值边界：距离等于阈值吸附，超过阈值不吸附', () => {
    const candidate = box({ id: 'c', x: 0, y: 500, width: 200, height: 100 })
    const atBoundary = box({ id: 'm', x: 190, y: 0 })
    const snapped = snap({ moving: atBoundary, candidates: [candidate], thresholdX: 10, thresholdY: 10 })
    expect(snapped.snappedX).toBe(true)
    expect(snapped.x).toBeCloseTo(200, 6)

    const justOutside = box({ id: 'm', x: 189.99, y: 0 })
    const notSnapped = snap({ moving: justOutside, candidates: [candidate], thresholdX: 10, thresholdY: 10 })
    expect(notSnapped.snappedX).toBe(false)
    expect(notSnapped.x).toBeCloseTo(189.99, 6)
    expect(notSnapped.guides).toEqual([])
  })

  it('超出阈值：不吸附、不产生参考线', () => {
    const moving = box({ id: 'm', x: 100, y: 100 })
    const candidate = box({ id: 'c', x: 130, y: 180, width: 300, height: 300 })
    const result = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })
    expect(result).toEqual({ x: 100, y: 100, guides: [], snappedX: false, snappedY: false })
  })

  it('X / Y 双轴同时吸附，参考线按 x → y 输出', () => {
    const moving = box({ id: 'm', x: 293, y: 295 })
    const candidate = box({ id: 'c', x: 300, y: 300, width: 200, height: 200 })
    const result = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })
    expect(result.snappedX).toBe(true)
    expect(result.snappedY).toBe(true)
    expect(result.x).toBeCloseTo(300, 6)
    expect(result.y).toBeCloseTo(300, 6)
    expect(result.guides.map((guide) => guide.axis)).toEqual(['x', 'y'])
    expect(result.guides[0].position).toBe(300)
    expect(result.guides[1].position).toBe(300)
  })

  it('多候选节点：优先最近锚点，不做网格吸附', () => {
    const moving = box({ id: 'm', x: 497, y: 0 })
    const far = box({ id: 'a', x: 500, y: 500, width: 100, height: 100 })
    const farther = box({ id: 'b', x: 503, y: 900, width: 100, height: 100 })
    const nearest = box({ id: 'c', x: 495, y: 1300, width: 100, height: 100 })
    const result = snap({ moving, candidates: [far, farther, nearest], thresholdX: 10, thresholdY: 10 })
    expect(result.x).toBeCloseTo(495, 6)
    expect(result.guides[0].candidateId).toBe('c')
    expect(result.guides[0].delta).toBeCloseTo(-2, 6)
  })

  it('相同距离确定性平局：按固定锚点优先级与候选 ID 字典序裁决', () => {
    const moving = box({ id: 'm', x: 100, y: 0 })
    const a = box({ id: 'a', x: 105, y: 500, width: 300, height: 100 })
    const b = box({ id: 'b', x: 95, y: 900, width: 300, height: 100 })
    const result = snap({ moving, candidates: [b, a], thresholdX: 10, thresholdY: 10 })
    // 距离同为 5：同类型 start-start，候选 ID 字典序 a < b → 选 a（+5）
    expect(result.x).toBeCloseTo(105, 6)
    expect(result.guides[0]).toMatchObject({
      candidateId: 'a',
      movingAnchor: 'start',
      candidateAnchor: 'start',
      delta: 5
    })
  })

  it('同距离时同类型锚点优先于跨类型锚点', () => {
    const moving = box({ id: 'm', x: 0, y: 0, width: 100, height: 100 })
    // 候选 left=5 / center=55 / right=105：moving 的 start 到候选 start 距离 5（同类型），
    // 到候选 center 距离 55（跨类型，超出）；构造跨类型平局：
    const candidate = box({ id: 'c', x: 5, y: 500, width: 190, height: 100 })
    // 候选 anchors: 5, 100, 195；moving anchors: 0, 50, 100
    // moving end(100) vs candidate center(100) delta 0（跨类型）；moving start(0) vs candidate start(5) delta 5
    // 0 更近，应选 end-center delta 0；再增加同距离场景：把 moving 右移 5 → anchors 5,55,105
    // 候选 anchors 5,100,195：moving start 5 vs candidate start 5 delta 0（同类型）
    const second = box({ id: 'm2', x: 5, y: 0 })
    const r1 = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })
    expect(r1.x).toBeCloseTo(0, 6) // end-center 0 → 不移动
    expect(r1.guides[0]).toMatchObject({
      movingAnchor: 'end',
      candidateAnchor: 'center',
      delta: 0
    })
    const r2 = snap({ moving: second, candidates: [candidate], thresholdX: 10, thresholdY: 10 })
    expect(r2.guides[0]).toMatchObject({
      movingAnchor: 'start',
      candidateAnchor: 'start',
      delta: 0
    })
  })

  it('候选 ID 排序稳定：输入顺序不同结果相同', () => {
    const candidates = [
      box({ id: 'c', x: 300, y: 0 }),
      box({ id: 'a', x: 100, y: 0 }),
      box({ id: 'b', x: 200, y: 0 })
    ]
    const moving = box({ id: 'm', x: 97, y: 0 })
    const first = snap({ moving, candidates, thresholdX: 10, thresholdY: 10 })
    const second = snap({ moving, candidates: [...candidates].reverse(), thresholdX: 10, thresholdY: 10 })
    expect(first).toEqual(second)
    expect(first.x).toBeCloseTo(100, 6)
    expect(first.guides[0].candidateId).toBe('a')
  })

  it('空候选：坐标不变、无参考线', () => {
    const result = snap({ moving: box({ id: 'm', x: 10, y: 20 }), candidates: [] })
    expect(result).toEqual({ x: 10, y: 20, guides: [], snappedX: false, snappedY: false })
  })

  it('自身 ID 出现在候选中时被忽略（不会与自身吸附）', () => {
    const moving = box({ id: 'm', x: 100, y: 100 })
    const result = snap({ moving, candidates: [{ ...moving }], thresholdX: 10, thresholdY: 10 })
    expect(result.guides).toEqual([])
    expect(result.x).toBe(100)
    expect(result.y).toBe(100)
  })

  it('负坐标同样按世界坐标吸附', () => {
    const moving = box({ id: 'm', x: -100, y: -200 })
    const candidate = box({ id: 'c', x: -93, y: -180, width: 300, height: 300 })
    const result = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })
    expect(result.x).toBeCloseTo(-93, 6)
    expect(result.y).toBe(-200)
    expect(result.guides).toHaveLength(1)
    expect(result.guides[0].movingAnchor).toBe('start')
  })

  it('零宽高边界：不崩溃、输出有限且按点锚点吸附', () => {
    const moving = box({ id: 'm', x: 0, y: 0, width: 0, height: 0 })
    const candidate = box({ id: 'c', x: 5, y: 6, width: 100, height: 100 })
    const result = snap({ moving, candidates: [candidate], thresholdX: 10, thresholdY: 10 })
    expect(Number.isFinite(result.x)).toBe(true)
    expect(Number.isFinite(result.y)).toBe(true)
    expect(result.x).toBeCloseTo(5, 6)
    expect(result.y).toBeCloseTo(6, 6)
    expect(result.guides).toHaveLength(2)
  })

  it('非有限数值：不产生 NaN / Infinity，非法候选被忽略', () => {
    const candidate = box({ id: 'c', x: 500, y: 500 })
    const badCandidate = box({ id: 'b', x: Number.NaN, y: 0 })
    const badMoving = box({ id: 'm', x: Number.NaN, y: 12 })
    const badResult = snap({ moving: badMoving, candidates: [candidate, badCandidate], thresholdX: 10, thresholdY: 10 })
    expect(badResult.guides).toEqual([])
    expect(badResult.x).toBe(0)
    expect(badResult.y).toBe(12)

    const badSize = box({ id: 'm2', x: 10, y: 10, width: Number.POSITIVE_INFINITY, height: 100 })
    const badSizeResult = snap({ moving: badSize, candidates: [candidate], thresholdX: 10, thresholdY: 10 })
    expect(Number.isFinite(badSizeResult.x)).toBe(true)
    expect(Number.isFinite(badSizeResult.y)).toBe(true)
    expect(badSizeResult.guides).toEqual([])

    const normal = box({ id: 'm3', x: 493, y: 0 })
    const withBadCandidate = snap({
      moving: normal,
      candidates: [badCandidate, candidate],
      thresholdX: 10,
      thresholdY: 10
    })
    expect(withBadCandidate.x).toBeCloseTo(500, 6)
    expect(withBadCandidate.guides[0].candidateId).toBe('c')

    const withBadThreshold = snap({
      moving: normal,
      candidates: [candidate],
      thresholdX: Number.NaN,
      thresholdY: Number.NaN
    })
    expect(withBadThreshold.x).toBe(493)
    expect(withBadThreshold.guides).toEqual([])
  })

  it('吸附幂等：对结果再次吸附，坐标不变', () => {
    const candidates = [
      box({ id: 'c1', x: 107, y: 500, width: 300, height: 100 }),
      box({ id: 'c2', x: 600, y: 300, width: 300, height: 100 })
    ]
    const moving = box({ id: 'm', x: 100, y: 297 })
    const first = snap({ moving, candidates, thresholdX: 10, thresholdY: 10 })
    expect(first.x).toBeCloseTo(107, 6)
    expect(first.y).toBeCloseTo(300, 6)
    const second = snap({
      moving: { ...moving, x: first.x, y: first.y },
      candidates,
      thresholdX: 10,
      thresholdY: 10
    })
    expect(second.x).toBeCloseTo(first.x, 6)
    expect(second.y).toBeCloseTo(first.y, 6)
  })

  it('不修改输入对象与候选数组', () => {
    const moving = box({ id: 'm', x: 100, y: 100 })
    const candidates = [
      box({ id: 'b', x: 105, y: 500 }),
      box({ id: 'a', x: 300, y: 500 })
    ]
    const input: CanvasSnapInput = { moving, candidates, thresholdX: 10, thresholdY: 10 }
    const before = JSON.stringify(input)
    snap(input)
    expect(JSON.stringify(input)).toBe(before)
    expect(candidates.map((item) => item.id)).toEqual(['b', 'a'])
  })
})

describe('computeCanvasSnap：屏幕像素阈值的缩放一致性', () => {
  const scales = [0.5, 1, 2]
  const screenThreshold = CANVAS_SNAP_SCREEN_THRESHOLD_PX

  it.each(scales)('缩放 %sx：7 屏幕像素内吸附、12 屏幕像素外不吸附', (scale) => {
    const thresholdWorld = screenThreshold / scale
    const candidate = box({ id: 'c', x: 500, y: 500, width: 100, height: 100 })

    // 相同屏幕距离 7px：世界偏移 = 7 / scale ≤ 10 / scale → 吸附
    const insideOffsetWorld = 7 / scale
    const inside = snap({
      moving: box({ id: 'm', x: candidate.x + insideOffsetWorld, y: 0, width: 100, height: 100 }),
      candidates: [candidate],
      thresholdX: thresholdWorld,
      thresholdY: thresholdWorld
    })
    expect(inside.snappedX).toBe(true)
    expect(inside.x).toBeCloseTo(candidate.x, 6)
    expect(inside.guides[0].position).toBe(500)

    // 相同屏幕距离 12px：世界偏移 = 12 / scale > 10 / scale → 不吸附
    const outsideOffsetWorld = 12 / scale
    const rawX = candidate.x + outsideOffsetWorld
    const outside = snap({
      moving: box({ id: 'm', x: rawX, y: 0, width: 100, height: 100 }),
      candidates: [candidate],
      thresholdX: thresholdWorld,
      thresholdY: thresholdWorld
    })
    expect(outside.snappedX).toBe(false)
    expect(outside.x).toBeCloseTo(rawX, 6)
    expect(outside.guides).toEqual([])
  })

  it('阈值未随缩放换算时行为不同（证明换算由调用方传入而非写死世界值）', () => {
    const candidate = box({ id: 'c', x: 500, y: 500, width: 100, height: 100 })
    const scale = 2
    const at12Screen = box({ id: 'm', x: candidate.x + 12 / scale, y: 0 })
    expect(
      snap({ moving: at12Screen, candidates: [candidate], thresholdX: 10 / scale, thresholdY: 10 / scale })
        .snappedX
    ).toBe(false)
    expect(
      snap({ moving: at12Screen, candidates: [candidate], thresholdX: 10, thresholdY: 10 }).snappedX
    ).toBe(true)
  })
})
