import { describe, expect, it } from 'vitest'
import {
  eventCanvasToLocal,
  eventLocalToCanvasAbsolute
} from '@shared/domain/journey-placement'

describe('Journey 组内局部坐标 ↔ 画布绝对坐标（Phase 3 §19）', () => {
  it('局部 → 绝对 → 局部 往返无损（含负局部坐标）', () => {
    const originX = 412.5
    const originY = -88
    for (const [localX, localY] of [
      [0, 0],
      [340, 120],
      [-18, -70],
      [1234.25, 567.75]
    ]) {
      const absolute = eventLocalToCanvasAbsolute({ originX, originY, localX, localY })
      expect(absolute).toEqual({ x: originX + localX, y: originY + localY })
      const local = eventCanvasToLocal({
        originX,
        originY,
        canvasX: absolute.x,
        canvasY: absolute.y
      })
      expect(local.x).toBeCloseTo(localX, 12)
      expect(local.y).toBeCloseTo(localY, 12)
    }
  })

  it('拖动计算：局部坐标 + 分组原点 = 绝对坐标；不会把局部坐标直接当绝对坐标', () => {
    const origin = { x: 600, y: 400 }
    const local = { x: 340, y: 120 }
    const absolute = eventLocalToCanvasAbsolute({
      originX: origin.x,
      originY: origin.y,
      localX: local.x,
      localY: local.y
    })
    expect(absolute).toEqual({ x: 940, y: 520 })
    expect(absolute).not.toEqual(local)
  })

  it('Group 平移后同一局部位移得到的新绝对坐标只差一个 delta（无累积误差）', () => {
    const originBefore = { x: 100, y: 200 }
    const local = { x: 264, y: 160 }
    const before = eventLocalToCanvasAbsolute({
      originX: originBefore.x,
      originY: originBefore.y,
      localX: local.x,
      localY: local.y
    })
    const originAfter = { x: 100 + 120, y: 200 + 60 }
    const after = eventLocalToCanvasAbsolute({
      originX: originAfter.x,
      originY: originAfter.y,
      localX: local.x,
      localY: local.y
    })
    expect(after.x - before.x).toBe(120)
    expect(after.y - before.y).toBe(60)
    const localAfter = eventCanvasToLocal({
      originX: originAfter.x,
      originY: originAfter.y,
      canvasX: after.x,
      canvasY: after.y
    })
    expect(localAfter).toEqual(local)
  })
})
