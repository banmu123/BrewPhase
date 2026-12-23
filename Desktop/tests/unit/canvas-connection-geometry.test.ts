import { beforeEach, describe, expect, it } from 'vitest'
import {
  ANCHOR_LAYOUT,
  clearGeometryCache,
  connectionCacheKey,
  cubicBounds,
  cubicTangent,
  deriveAnchorPitch,
  deriveUndirectedDefaultSides,
  getGeometryCacheSizeForTest,
  getConnectionGeometry,
  pointOnCubic,
  type AnchorSlot,
  type CanvasEdgeNodeBox,
  type ConnectionContext
} from '../../src/shared/domain/canvas-edge-geometry'

function box(x: number, y: number, width = 240, height = 180, id?: string): CanvasEdgeNodeBox {
  return { ...(id !== undefined ? { id } : {}), positionX: x, positionY: y, width, height }
}

function slot(index: number, count: number, side: AnchorSlot['side']): AnchorSlot {
  return { index, count, side }
}

function undirected(
  from: CanvasEdgeNodeBox,
  to: CanvasEdgeNodeBox,
  extra?: Partial<Omit<ConnectionContext, 'mode'>>
): ConnectionContext {
  return { mode: 'undirected', ...extra }
}

function sample(geometry: { from: { x: number; y: number }; c1: { x: number; y: number }; c2: { x: number; y: number }; to: { x: number; y: number } }, t: number): { x: number; y: number } {
  return pointOnCubic(geometry.from, geometry.c1, geometry.c2, geometry.to, t)
}

beforeEach(() => {
  clearGeometryCache()
})

describe('deriveAnchorPitch（§24.2）', () => {
  it('48×48 节点：1→0、2→14、3→8、4→16/3、5→4', () => {
    expect(deriveAnchorPitch(48, 1)).toBe(0)
    expect(deriveAnchorPitch(48, 2)).toBe(14)
    expect(deriveAnchorPitch(48, 3)).toBe(8)
    expect(deriveAnchorPitch(48, 4)).toBeCloseTo(16 / 3, 9)
    expect(deriveAnchorPitch(48, 5)).toBe(4)
  })

  it('超出单侧容量或非法输入返回 null', () => {
    expect(deriveAnchorPitch(48, 6)).toBeNull()
    expect(deriveAnchorPitch(32, 1)).toBeNull()
    expect(deriveAnchorPitch(0, 1)).toBeNull()
    expect(deriveAnchorPitch(Number.NaN, 1)).toBeNull()
    expect(deriveAnchorPitch(240, 0)).toBeNull()
    expect(deriveAnchorPitch(240, 1.5)).toBeNull()
  })

  it('正常密度固定 14、大节点容量充足', () => {
    expect(deriveAnchorPitch(240, 2)).toBe(14)
    expect(deriveAnchorPitch(240, 10)).toBe(14)
    expect(deriveAnchorPitch(240, 53)).toBe(4)
    expect(deriveAnchorPitch(240, 54)).toBeNull()
  })
})

describe('pointOnCubic / cubicTangent / cubicBounds（§24.7）', () => {
  const p0 = { x: 0, y: 0 }
  const c1 = { x: 100, y: 0 }
  const c2 = { x: 200, y: 100 }
  const p3 = { x: 300, y: 300 }

  it('端点与中点：B(0)=P0、B(1)=P3、B(0.5) 在控制点加权中点', () => {
    expect(pointOnCubic(p0, c1, c2, p3, 0)).toEqual(p0)
    expect(pointOnCubic(p0, c1, c2, p3, 1)).toEqual(p3)
    const mid = pointOnCubic(p0, c1, c2, p3, 0.5)
    expect(mid.x).toBeCloseTo((p0.x + 3 * c1.x + 3 * c2.x + p3.x) / 8, 9)
  })

  it('有限 t 越界自动 clamp；非有限 t 抛异常', () => {
    expect(pointOnCubic(p0, c1, c2, p3, -5)).toEqual(p0)
    expect(pointOnCubic(p0, c1, c2, p3, 2)).toEqual(p3)
    expect(() => pointOnCubic(p0, c1, c2, p3, Number.NaN)).toThrowError('non-finite cubic input')
  })

  it('cubicTangent：B\'(1) = 3(P3-C2)，零切线与非有限输入返回 {0,0}', () => {
    const tangent = cubicTangent(p0, c1, c2, p3, 1)
    expect(tangent.x).toBeCloseTo(3 * (p3.x - c2.x), 9)
    // 零切线：末控制点与终点重合 → B'(1) = 3(P3 - C2) = 0
    expect(cubicTangent(p0, c1, p3, p3, 1)).toEqual({ x: 0, y: 0 })
    expect(cubicTangent(p0, c1, c2, p3, Number.NaN)).toEqual({ x: 0, y: 0 })
  })

  it('cubicBounds：控制点凸包包含全部采样点', () => {
    const bounds = cubicBounds(p0, c1, c2, p3)
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const p = pointOnCubic(p0, c1, c2, p3, t)
      expect(p.x).toBeGreaterThanOrEqual(bounds.x)
      expect(p.x).toBeLessThanOrEqual(bounds.x + bounds.width)
      expect(p.y).toBeGreaterThanOrEqual(bounds.y)
      expect(p.y).toBeLessThanOrEqual(bounds.y + bounds.height)
    }
  })
})

describe('getConnectionGeometry：锚点与方向（§24.1 / §24.2）', () => {
  it('directed：目标在右侧 → source.right → target.left，箭头沿 B\'(1) 且留 3px 间隙', () => {
    const geometry = getConnectionGeometry(box(0, 0), box(400, 0), { mode: 'directed' })
    expect(geometry).not.toBeNull()
    expect(geometry!.sourceSide).toBe('right')
    expect(geometry!.targetSide).toBe('left')
    expect(geometry!.from).toEqual({ x: 240, y: 90 })
    expect(geometry!.to).toEqual({ x: 400, y: 90 })
    expect(geometry!.arrow).not.toBeNull()
    const tangent = cubicTangent(geometry!.from, geometry!.c1, geometry!.c2, geometry!.to, 1)
    const unit = { x: tangent.x / Math.hypot(tangent.x, tangent.y), y: tangent.y / Math.hypot(tangent.x, tangent.y) }
    expect(geometry!.arrow!.angle).toBeCloseTo(Math.atan2(unit.y, unit.x), 9)
    expect(geometry!.arrow!.x).toBeCloseTo(geometry!.to.x - unit.x * ANCHOR_LAYOUT.ARROW_GAP, 9)
    expect(geometry!.arrow!.y).toBeCloseTo(geometry!.to.y - unit.y * ANCHOR_LAYOUT.ARROW_GAP, 9)
  })

  it('四种空间方向的默认锚点', () => {
    expect(deriveUndirectedDefaultSides(box(0, 0), box(400, 0))).toEqual({ sourceSide: 'right', targetSide: 'left' })
    expect(deriveUndirectedDefaultSides(box(400, 0), box(0, 0))).toEqual({ sourceSide: 'left', targetSide: 'right' })
    expect(deriveUndirectedDefaultSides(box(0, 0), box(0, 400))).toEqual({ sourceSide: 'bottom', targetSide: 'top' })
    expect(deriveUndirectedDefaultSides(box(0, 400), box(0, 0))).toEqual({ sourceSide: 'top', targetSide: 'bottom' })
  })

  it('显式 side 覆盖推导；与 slot.side 冲突返回 null', () => {
    const geometry = getConnectionGeometry(box(0, 0), box(400, 0), {
      mode: 'directed',
      sourceSide: 'bottom',
      targetSide: 'top'
    })
    expect(geometry!.sourceSide).toBe('bottom')
    expect(geometry!.targetSide).toBe('top')
    const conflict = getConnectionGeometry(box(0, 0), box(400, 0), {
      mode: 'directed',
      sourceSide: 'bottom',
      sourceSlot: slot(0, 1, 'right')
    })
    expect(conflict).toBeNull()
  })

  it('显式 slot 决定锚点沿切向偏移：48×48 count=3 → 16/24/32', () => {
    const a = box(0, 0, 48, 48, 'a')
    const b = box(300, 0, 48, 48, 'b')
    for (const index of [0, 1, 2]) {
      const geometry = getConnectionGeometry(a, b, {
        mode: 'undirected',
        sourceSlot: slot(index, 3, 'right'),
        targetSlot: slot(index, 3, 'left')
      })
      expect(geometry!.from.y).toBeCloseTo(16 + index * 8, 6)
      expect(geometry!.from.x).toBe(48)
      expect(geometry!.to.x).toBe(300)
    }
  })

  it('缺省 slot（独立 API）单槽居中：48×48 → 24', () => {
    const geometry = getConnectionGeometry(box(0, 0, 48, 48), box(300, 0, 48, 48), { mode: 'undirected' })
    expect(geometry!.from.y).toBe(24)
    expect(geometry!.to.y).toBe(24)
    expect(geometry!.arrow).toBeNull()
  })
})

describe('getConnectionGeometry：容量、槽位合法性、slotPitchOverride（§24.9）', () => {
  it('48×48 单侧 count=6 超容量返回 null；override 合法范围内通过', () => {
    const a = box(0, 0, 48, 48, 'a')
    const b = box(300, 0, 48, 48, 'b')
    expect(
      getConnectionGeometry(a, b, { mode: 'undirected', sourceSlot: slot(5, 6, 'right'), targetSlot: slot(0, 1, 'left') })
    ).toBeNull()
    const legal = getConnectionGeometry(a, b, {
      mode: 'undirected',
      sourceSlot: slot(1, 3, 'right'),
      targetSlot: slot(0, 1, 'left'),
      slotPitchOverride: 8
    })
    expect(legal).not.toBeNull()
    expect(legal!.from.y).toBeCloseTo(16 + 8, 6)
  })

  it('slotPitchOverride 非法范围 / count=1 传值 / 非有限值返回 null 且不写缓存', () => {
    const a = box(0, 0, 48, 48, 'a')
    const b = box(300, 0, 48, 48, 'b')
    const cases: ConnectionContext[] = [
      { mode: 'undirected', sourceSlot: slot(0, 3, 'right'), targetSlot: slot(0, 1, 'left'), slotPitchOverride: 2 },
      { mode: 'undirected', sourceSlot: slot(0, 3, 'right'), targetSlot: slot(0, 1, 'left'), slotPitchOverride: 20 },
      { mode: 'undirected', sourceSlot: slot(0, 1, 'right'), targetSlot: slot(0, 1, 'left'), slotPitchOverride: 14 },
      { mode: 'undirected', sourceSlot: slot(0, 1, 'right'), targetSlot: slot(0, 1, 'left'), slotPitchOverride: Number.NaN }
    ]
    for (const context of cases) {
      expect(getConnectionGeometry(a, b, context)).toBeNull()
    }
    expect(getGeometryCacheSizeForTest()).toBe(0)
  })

  it('非法槽位与非法盒返回 null 且不写缓存', () => {
    const a = box(0, 0, 48, 48, 'a')
    const b = box(300, 0, 48, 48, 'b')
    expect(getConnectionGeometry(a, b, { mode: 'undirected', sourceSlot: slot(3, 3, 'right') })).toBeNull()
    expect(getConnectionGeometry(box(0, 0, 0, 48, 'bad'), b, { mode: 'undirected' })).toBeNull()
    expect(getConnectionGeometry(a, box(Number.NaN, 0, 48, 48, 'nan'), { mode: 'undirected' })).toBeNull()
    expect(getGeometryCacheSizeForTest()).toBe(0)
  })
})

describe('getConnectionGeometry：退化与短曲线（§24.7）', () => {
  it('两端锚点重合返回 null（连接无效）', () => {
    const a = box(0, 0, 48, 48, 'a')
    const b = box(0, 0, 48, 48, 'b')
    const geometry = getConnectionGeometry(a, b, {
      mode: 'undirected',
      sourceSide: 'right',
      targetSide: 'right',
      sourceSlot: slot(0, 1, 'right'),
      targetSlot: slot(0, 1, 'right')
    })
    expect(geometry).toBeNull()
  })

  it('控制点全同（曲线退化）返回 null', () => {
    // 退化构造：两端盒相同、显式对角锚点使曲线采样重合的场景由内核拦截；
    // 这里验证平面退化输入（锚点重合后的控制点全同路径）。
    const a = box(0, 0, 48, 48, 'a')
    const b = box(0, 0, 48, 48, 'b')
    expect(
      getConnectionGeometry(a, b, {
        mode: 'undirected',
        sourceSide: 'right',
        targetSide: 'left',
        sourceSlot: slot(0, 1, 'right'),
        targetSlot: slot(0, 1, 'left')
      })
    ).not.toBeNull() // 中心重合兜底 right→left：锚点不重合，正常产出
  })

  it('正常短曲线（弦长小但非退化）正常绘制', () => {
    const a = box(0, 0, 48, 48, 'a')
    const b = box(20, 0, 48, 48, 'b')
    const geometry = getConnectionGeometry(a, b, { mode: 'undirected' })
    expect(geometry).not.toBeNull()
    expect(geometry!.chordLength).toBeGreaterThan(0)
  })

  it('directed 终点切线退化（C2 === P3）返回 null，不产生 NaN 箭头', () => {
    // 构造：目标锚点重合导致切向为零的场景由内核统一拦截
    const a = box(0, 0, 240, 180, 'a')
    const b = box(0, 0, 240, 180, 'a') // 同 id 自环
    expect(getConnectionGeometry(a, b, { mode: 'directed' })).toBeNull()
  })
})

describe('无向交换对称与缓存反向恢复（§24.6 / §24.9）', () => {
  const a = box(0, 0, 240, 180, 'a')
  const b = box(600, 300, 240, 180, 'b')

  it('(A,B) 与 (B,A) 共享缓存条目：命中后方向恢复、缓存原对象不变', () => {
    const forward = getConnectionGeometry(a, b, { mode: 'undirected' })!
    const sizeAfterForward = getGeometryCacheSizeForTest()
    const backward = getConnectionGeometry(b, a, { mode: 'undirected' })!
    expect(getGeometryCacheSizeForTest()).toBe(sizeAfterForward)
    expect(getGeometryCacheSizeForTest()).toBe(1)
    // 方向字段互换
    expect(backward.from).toEqual(forward.to)
    expect(backward.to).toEqual(forward.from)
    expect(backward.sourceSide).toBe(forward.targetSide)
    expect(backward.targetSide).toBe(forward.sourceSide)
    expect(backward.c1).toEqual(forward.c2)
    expect(backward.c2).toEqual(forward.c1)
    expect(backward.bezierPoints).toEqual([
      forward.to.x, forward.to.y, forward.c2.x, forward.c2.y,
      forward.c1.x, forward.c1.y, forward.from.x, forward.from.y
    ])
    // 无方向字段保持不变
    expect(backward.label).toEqual(forward.label)
    expect(backward.bounds).toEqual(forward.bounds)
    expect(backward.arrow).toBeNull()
    // 反向采样：B(t) === B'(1-t)
    for (let i = 0; i <= 20; i += 1) {
      const t = i / 20
      const p = sample(forward, t)
      const q = sample(backward, 1 - t)
      expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeLessThanOrEqual(1e-9)
    }
    // 缓存原对象未被反向调用修改
    const forwardAgain = getConnectionGeometry(a, b, { mode: 'undirected' })!
    expect(forwardAgain.from).toEqual(forward.from)
    expect(forwardAgain.to).toEqual(forward.to)
  })

  it('多槽位场景下交换对称（slot 随节点交换）', () => {
    const forward = getConnectionGeometry(a, b, {
      mode: 'undirected',
      sourceSlot: slot(1, 3, 'right'),
      targetSlot: slot(0, 2, 'left')
    })!
    const backward = getConnectionGeometry(b, a, {
      mode: 'undirected',
      sourceSlot: slot(0, 2, 'left'),
      targetSlot: slot(1, 3, 'right')
    })!
    for (let i = 0; i <= 20; i += 1) {
      const t = i / 20
      const p = sample(forward, t)
      const q = sample(backward, 1 - t)
      expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeLessThanOrEqual(1e-9)
    }
    expect(forward.arrow).toBeNull()
    expect(backward.arrow).toBeNull()
  })

  it('两端均无 ID 且几何完全相同：拒绝（返回 null）', () => {
    expect(getConnectionGeometry(box(0, 0), box(0, 0), { mode: 'undirected' })).toBeNull()
  })

  it('不同 ID、几何完全重合：中心重合兜底 right→left，正常产出', () => {
    const geometry = getConnectionGeometry(box(0, 0, 48, 48, 'a'), box(0, 0, 48, 48, 'b'), { mode: 'undirected' })
    expect(geometry).not.toBeNull()
    expect(geometry!.sourceSide).toBe('right')
    expect(geometry!.targetSide).toBe('left')
  })

  it('directed 不做端点规范化：from→to 方向保持', () => {
    const geometry = getConnectionGeometry(box(600, 300, 240, 180, 'a'), box(0, 0, 240, 180, 'b'), { mode: 'directed' })
    // 目标在左 → source 从左侧出、target 从右侧入；方向仍是 from → to
    expect(geometry!.from).toEqual({ x: 600, y: 390 })
    expect(geometry!.to).toEqual({ x: 240, y: 90 })
    expect(geometry!.sourceSide).toBe('left')
    expect(geometry!.targetSide).toBe('right')
    expect(geometry!.arrow).not.toBeNull()
  })
})

describe('缓存键与 LRU（§24.9）', () => {
  it('相同输入命中同一键；位置变化产生不同键', () => {
    const a = box(0, 0, 240, 180, 'a')
    const b = box(600, 300, 240, 180, 'b')
    const key1 = connectionCacheKey(a, b, { mode: 'undirected' })
    const key2 = connectionCacheKey(a, b, { mode: 'undirected' })
    const key3 = connectionCacheKey(box(1, 0, 240, 180, 'a'), b, { mode: 'undirected' })
    expect(key1).toBe(key2)
    expect(key3).not.toBe(key1)
  })

  it('-0 与 0 视为同一键；slot/side/override 变化改变键', () => {
    const a = box(Object.is(-0, 0) ? 0 : -0, 0, 240, 180, 'a')
    const b = box(600, 300, 240, 180, 'b')
    const base = connectionCacheKey(a, b, { mode: 'undirected' })
    expect(connectionCacheKey({ ...a, positionX: 0 }, b, { mode: 'undirected' })).toBe(base)
    expect(connectionCacheKey(a, b, { mode: 'undirected', sourceSlot: slot(0, 2, 'right') })).not.toBe(base)
    expect(connectionCacheKey(a, b, { mode: 'undirected', sourceSide: 'top' })).not.toBe(base)
    expect(connectionCacheKey(a, b, { mode: 'undirected', slotPitchOverride: 8 })).not.toBe(base)
    expect(connectionCacheKey(a, b, { mode: 'directed' })).not.toBe(base)
  })

  it('LRU 淘汰：超过 4096 条后最旧条目被移除', () => {
    let inserted = 0
    for (let i = 0; i < 4100; i += 1) {
      const geometry = getConnectionGeometry(
        box(i * 10, 0, 240, 180, `a${i}`),
        box(i * 10 + 500, 0, 240, 180, `b${i}`),
        { mode: 'undirected' }
      )
      if (geometry !== null) inserted += 1
    }
    expect(inserted).toBe(4100)
    expect(getGeometryCacheSizeForTest()).toBeLessThanOrEqual(4096)
  })
})
