/**
 * Canvas 关联边几何（唯一公式来源）。
 *
 * 渲染（CanvasEdgesLayer）、实时拖动跟随与单元 / E2E 测试共用这一份计算，
 * 禁止在组件里复制贝塞尔公式。输入输出都是**世界坐标**，与视口缩放无关——
 * 缩放只发生在 Stage 变换层。
 */

/** 参与连线几何的节点盒（CanvasNode / CanvasNodeWithRecord 的最小投影）。 */
export type CanvasEdgeNodeBox = {
  /** 节点身份：正式渲染必填（无向规范化），独立 API / 旧测试可选。 */
  id?: string
  positionX: number
  positionY: number
  width: number
  height: number
}

export type CanvasEdgePoint = { x: number; y: number }

export type CanvasEdgeGeometry = {
  /** 曲线起点：from 节点中心。 */
  from: CanvasEdgePoint
  /** 曲线终点：to 节点中心。 */
  to: CanvasEdgePoint
  /** 二次贝塞尔控制点：中点沿法线抬升。 */
  control: CanvasEdgePoint
  /** 曲线 t=0.5 处：关系标签 / 删除控件的锚点。 */
  label: CanvasEdgePoint
  /** 两端中心距离（世界坐标）。 */
  length: number
}

/** 控制点弧度：随距离增长但封顶——短连线几乎直、长连线明显弓起。 */
const MAX_BOW = 48
const BOW_RATIO = 0.18

/**
 * 由两端节点盒计算一条边的几何描述。
 *
 * 两端中心重合（异常数据）时返回 null，调用方跳过该边、不悬空画线。
 * 弧线朝向由两端相对位置决定：左右交换后法线方向随之翻转，几何始终连续。
 *
 * @deprecated Phase 2→4 兼容冻结：Phase 2 生产渲染仍使用本函数，行为与签名
 * 保持不变；Phase 4 原子切换渲染调用方后移除（§2.4 / §2.6）。
 */
export function getCanvasEdgeGeometry(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox
): CanvasEdgeGeometry | null {
  const from = {
    x: fromNode.positionX + fromNode.width / 2,
    y: fromNode.positionY + fromNode.height / 2
  }
  const to = {
    x: toNode.positionX + toNode.width / 2,
    y: toNode.positionY + toNode.height / 2
  }
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  if (length < 1) return null
  const bow = Math.min(MAX_BOW, length * BOW_RATIO)
  const control = {
    x: (from.x + to.x) / 2 + (-dy / length) * bow,
    y: (from.y + to.y) / 2 + (dx / length) * bow
  }
  // 二次贝塞尔 t=0.5 处 = 0.25·起点 + 0.5·控制点 + 0.25·终点
  const label = {
    x: 0.25 * from.x + 0.5 * control.x + 0.25 * to.x,
    y: 0.25 * from.y + 0.5 * control.y + 0.25 * to.y
  }
  return { from, to, control, label, length }
}

/**
 * 二次贝塞尔上 t 处的点（测试 / 命中采样用）。
 * @deprecated 同 `getCanvasEdgeGeometry`：Phase 4 原子切换后随旧区一并移除。
 */
export function pointOnQuadratic(
  start: CanvasEdgePoint,
  control: CanvasEdgePoint,
  end: CanvasEdgePoint,
  t: number
): CanvasEdgePoint {
  const u = 1 - t
  return {
    x: u * u * start.x + 2 * u * t * control.x + t * t * end.x,
    y: u * u * start.y + 2 * u * t * control.y + t * t * end.y
  }
}

// =====================================================================
// Phase 2 正式区：统一连接几何内核（架构文档 §24.1–§24.9）。
// 上面旧区为 Phase 2→4 兼容冻结（@deprecated 语义由调用方文档约束），
// 本区为后续唯一公式来源；禁止修改旧区。
// =====================================================================

/** 锚点所在侧。 */
export type AnchorSide = 'top' | 'right' | 'bottom' | 'left'
export type ConnectionMode = 'undirected' | 'directed'

/** 单侧槽位（方案 A：不含 pitch，实际间距由 `deriveAnchorPitch` 推导）。 */
export type AnchorSlot = { index: number; count: number; side: AnchorSide }

/** 锚点布局常量（§24.1）。 */
export const ANCHOR_LAYOUT = {
  PAD: 16,
  NOMINAL_PITCH: 14,
  MIN_PITCH: 4,
  EPS: 1e-6,
  ARROW_GAP: 3,
  ARROW_SIZE: 6.5,
  HANDLE_MIN: 24,
  HANDLE_MAX: 220,
  HANDLE_RATIO: 0.42,
  CROWD_DAMP: 0.15,
  HANDLE_FLOOR: 12
} as const

/** 独立 API / 单测 / 手动连线预览上下文；`mode` 必填（P1-3）。 */
export type ConnectionContext = {
  mode: ConnectionMode
  sourceSlot?: AnchorSlot
  targetSlot?: AnchorSlot
  sourceSide?: AnchorSide
  targetSide?: AnchorSide
  /** 后续 Journey 有向集成阶段保留；Phase 2 CanvasEdge 恒不传。 */
  backEdge?: boolean
  /** 仅独立 API 受控测试/预览；合法范围见 §24.9，正式渲染禁用。 */
  slotPitchOverride?: number
}

/** 正式 CanvasEdge 渲染上下文：槽位必填、节点必带 id、禁用 override 与 backEdge。 */
export type FormalConnectionContext = {
  mode: 'undirected'
  sourceSlot: AnchorSlot
  targetSlot: AnchorSlot
  sourceSide?: AnchorSide
  targetSide?: AnchorSide
  backEdge?: never
  slotPitchOverride?: never
}
export type FormalNodeBox = CanvasEdgeNodeBox & { id: string }

export type ConnectionArrow = { x: number; y: number; angle: number; size: number }

export type ConnectionGeometry = {
  from: CanvasEdgePoint
  to: CanvasEdgePoint
  sourceSide: AnchorSide
  targetSide: AnchorSide
  c1: CanvasEdgePoint
  c2: CanvasEdgePoint
  bezierPoints: [number, number, number, number, number, number, number, number]
  label: CanvasEdgePoint
  bounds: { x: number; y: number; width: number; height: number }
  arrow: ConnectionArrow | null
  /** 两端锚点欧氏弦长（非弧长；Phase 2 不计算弧长）。 */
  chordLength: number
}

function assertFiniteBox(box: CanvasEdgeNodeBox, label: string): void {
  if (![box.positionX, box.positionY, box.width, box.height].every(Number.isFinite)) {
    throw new Error(`non-finite geometry input: ${label}`)
  }
  if (box.width <= 0 || box.height <= 0) throw new Error(`invalid geometry input: ${label}`)
}

function assertFinitePoint(point: CanvasEdgePoint, label: string): void {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error(`non-finite geometry input: ${label}`)
  }
}

function assertSlot(slot: AnchorSlot, label: string): void {
  if (!Number.isInteger(slot.index) || !Number.isInteger(slot.count) ||
      slot.index < 0 || slot.count <= 0 || slot.index >= slot.count) {
    throw new Error(`invalid slot input: ${label}`)
  }
}

function sideLengthOf(box: CanvasEdgeNodeBox, side: AnchorSide): number {
  return side === 'left' || side === 'right' ? box.height : box.width
}

function outwardNormal(side: AnchorSide): CanvasEdgePoint {
  switch (side) {
    case 'left': return { x: -1, y: 0 }
    case 'right': return { x: 1, y: 0 }
    case 'top': return { x: 0, y: -1 }
    case 'bottom': return { x: 0, y: 1 }
  }
}

/**
 * 单侧最大视觉可分辨槽位数（容量单一来源；几何内核与槽位分配器共用）。
 * 非法 / 非有限边长一律视为 0 容量。
 */
export function deriveAnchorSlotCapacity(sideLength: number): number {
  if (!Number.isFinite(sideLength)) return 0
  const usable = sideLength - 2 * ANCHOR_LAYOUT.PAD
  if (usable <= 0) return 0
  return Math.floor(usable / ANCHOR_LAYOUT.MIN_PITCH) + 1
}

/**
 * 单侧实际间距推导（方案 A 唯一来源；分配器与几何内核共用）。
 * 返回 `null` 表示该侧无法容纳 `count` 个可分辨槽位（容量不足 / 非法输入）。
 */
export function deriveAnchorPitch(sideLength: number, count: number): number | null {
  if (!Number.isFinite(sideLength) || !Number.isInteger(count) || count <= 0) return null
  const usable = sideLength - 2 * ANCHOR_LAYOUT.PAD
  const maxDistinguishable = deriveAnchorSlotCapacity(sideLength)
  if (maxDistinguishable === 0 || count > maxDistinguishable) return null
  if (count <= 1) return 0
  if ((count - 1) * ANCHOR_LAYOUT.NOMINAL_PITCH <= usable) return ANCHOR_LAYOUT.NOMINAL_PITCH
  return usable / (count - 1)
}

/** 沿侧边切向的锚点坐标（`along` 轴）+ 该侧边线上的法向坐标。 */
function anchorPoint(box: CanvasEdgeNodeBox, side: AnchorSide, slot: AnchorSlot, pitch: number): CanvasEdgePoint {
  const sideLength = sideLengthOf(box, side)
  const usable = sideLength - 2 * ANCHOR_LAYOUT.PAD
  const offset = (slot.index - (slot.count - 1) / 2) * pitch
  const along = usable / 2 + offset + ANCHOR_LAYOUT.PAD
  switch (side) {
    case 'left': return { x: box.positionX, y: box.positionY + along }
    case 'right': return { x: box.positionX + box.width, y: box.positionY + along }
    case 'top': return { x: box.positionX + along, y: box.positionY }
    case 'bottom': return { x: box.positionX + along, y: box.positionY + box.height }
  }
}

/** 三次贝塞尔 B(t)；有限 `t` 自动 clamp 到 [0,1]，恒返回点；非法输入抛可诊断异常。 */
export function pointOnCubic(
  p0: CanvasEdgePoint,
  c1: CanvasEdgePoint,
  c2: CanvasEdgePoint,
  p3: CanvasEdgePoint,
  t: number
): CanvasEdgePoint {
  assertFinitePoint(p0, 'p0'); assertFinitePoint(c1, 'c1')
  assertFinitePoint(c2, 'c2'); assertFinitePoint(p3, 'p3')
  if (!Number.isFinite(t)) throw new Error('non-finite cubic input: t')
  const tt = Math.min(1, Math.max(0, t))
  const u = 1 - tt
  const w0 = u * u * u
  const w1 = 3 * u * u * tt
  const w2 = 3 * u * tt * tt
  const w3 = tt * tt * tt
  return {
    x: w0 * p0.x + w1 * c1.x + w2 * c2.x + w3 * p3.x,
    y: w0 * p0.y + w1 * c1.y + w2 * c2.y + w3 * p3.y
  }
}

/** 三次贝塞尔切向 B'(t)；零切线或非有限输入返回 {x:0,y:0}，绝不产生 NaN。 */
export function cubicTangent(
  p0: CanvasEdgePoint,
  c1: CanvasEdgePoint,
  c2: CanvasEdgePoint,
  p3: CanvasEdgePoint,
  t: number
): CanvasEdgePoint {
  if (![p0.x, p0.y, c1.x, c1.y, c2.x, c2.y, p3.x, p3.y, t].every(Number.isFinite)) {
    return { x: 0, y: 0 }
  }
  const tt = Math.min(1, Math.max(0, t))
  const u = 1 - tt
  return {
    x: 3 * u * u * (c1.x - p0.x) + 6 * u * tt * (c2.x - c1.x) + 3 * tt * tt * (p3.x - c2.x),
    y: 3 * u * u * (c1.y - p0.y) + 6 * u * tt * (c2.y - c1.y) + 3 * tt * tt * (p3.y - c2.y)
  }
}

/** 控制点凸包保守包围盒（保证完全包含曲线）。 */
export function cubicBounds(
  p0: CanvasEdgePoint,
  c1: CanvasEdgePoint,
  c2: CanvasEdgePoint,
  p3: CanvasEdgePoint
): { x: number; y: number; width: number; height: number } {
  const minX = Math.min(p0.x, c1.x, c2.x, p3.x)
  const minY = Math.min(p0.y, c1.y, c2.y, p3.y)
  const maxX = Math.max(p0.x, c1.x, c2.x, p3.x)
  const maxY = Math.max(p0.y, c1.y, c2.y, p3.y)
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/** 无向模式（canonical 顺序）的四象限默认锚点方向；中心重合兜底 `right → left`。 */
export function deriveUndirectedDefaultSides(
  a: CanvasEdgeNodeBox,
  b: CanvasEdgeNodeBox
): { sourceSide: AnchorSide; targetSide: AnchorSide } {
  const ax = a.positionX + a.width / 2
  const ay = a.positionY + a.height / 2
  const bx = b.positionX + b.width / 2
  const by = b.positionY + b.height / 2
  const dx = bx - ax
  const dy = by - ay
  if (dx === 0 && dy === 0) return { sourceSide: 'right', targetSide: 'left' }
  if (Math.abs(dx) >= 1.1 * Math.abs(dy)) {
    return dx > 0
      ? { sourceSide: 'right', targetSide: 'left' }
      : { sourceSide: 'left', targetSide: 'right' }
  }
  return dy > 0
    ? { sourceSide: 'bottom', targetSide: 'top' }
    : { sourceSide: 'top', targetSide: 'bottom' }
}

/** 有向模式（caller 顺序）的四象限默认锚点方向；保持真实 from → to。 */
function deriveDirectedSides(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox
): { sourceSide: AnchorSide; targetSide: AnchorSide } {
  const dx = toNode.positionX + toNode.width / 2 - (fromNode.positionX + fromNode.width / 2)
  const dy = toNode.positionY + toNode.height / 2 - (fromNode.positionY + fromNode.height / 2)
  if (dx === 0 && dy === 0) return { sourceSide: 'right', targetSide: 'left' }
  if (Math.abs(dx) >= 1.1 * Math.abs(dy)) {
    return dx > 0
      ? { sourceSide: 'right', targetSide: 'left' }
      : { sourceSide: 'left', targetSide: 'right' }
  }
  return dy > 0
    ? { sourceSide: 'bottom', targetSide: 'top' }
    : { sourceSide: 'top', targetSide: 'bottom' }
}

function handleLength(chord: number, crowd: number): number {
  const base = Math.min(
    ANCHOR_LAYOUT.HANDLE_MAX,
    Math.max(ANCHOR_LAYOUT.HANDLE_MIN, ANCHOR_LAYOUT.HANDLE_RATIO * chord)
  )
  return Math.max(ANCHOR_LAYOUT.HANDLE_FLOOR, base / (1 + ANCHOR_LAYOUT.CROWD_DAMP * crowd))
}

function canonicalKeyOf(box: CanvasEdgeNodeBox): string {
  return JSON.stringify([box.id ?? '', box.positionX, box.positionY, box.width, box.height])
}

/** 无向模式规范化：两端键相等时拒绝（无法证明交换对称）。 */
function canonicalize(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox
): { canonical: [CanvasEdgeNodeBox, CanvasEdgeNodeBox]; reversed: boolean } {
  const keyA = canonicalKeyOf(fromNode)
  const keyB = canonicalKeyOf(toNode)
  if (keyA === keyB) throw new Error('non-canonical undirected pair')
  return keyA <= keyB
    ? { canonical: [fromNode, toNode], reversed: false }
    : { canonical: [toNode, fromNode], reversed: true }
}

function resolveSlot(
  slot: AnchorSlot | undefined,
  explicitSide: AnchorSide | undefined,
  derived: AnchorSide,
  label: string
): { side: AnchorSide; slot: AnchorSlot } {
  if (explicitSide && slot && slot.side !== explicitSide) {
    throw new Error(`invalid side conflict: ${label}`)
  }
  const resolvedSide = explicitSide ?? slot?.side ?? derived
  const resolvedSlot = slot ?? { index: 0, count: 1, side: resolvedSide }
  assertSlot(resolvedSlot, label)
  if (resolvedSlot.side !== resolvedSide) throw new Error(`invalid side conflict: ${label}`)
  return { side: resolvedSide, slot: resolvedSlot }
}

type ResolvedEndpoint = { side: AnchorSide; slot: AnchorSlot }

/**
 * 无向模式统一解析：默认锚点方向一律在 **canonical 顺序**上推导（保证 `(A,B)` 与
 * `(B,A)` 得到同一 canonical 几何），调用方显式提供的 side / slot 按其所属
 * 节点映射到 canonical 顺序。缓存键与几何构建共用本函数（§24.6 / §24.9）。
 */
function resolveUndirected(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox,
  context: ConnectionContext
): {
  canonical: [CanvasEdgeNodeBox, CanvasEdgeNodeBox]
  reversed: boolean
  source: ResolvedEndpoint
  target: ResolvedEndpoint
} {
  const { canonical, reversed } = canonicalize(fromNode, toNode)
  const derived = deriveUndirectedDefaultSides(canonical[0], canonical[1])
  const canonicalSourceCtx = reversed
    ? { slot: context.targetSlot, side: context.targetSide }
    : { slot: context.sourceSlot, side: context.sourceSide }
  const canonicalTargetCtx = reversed
    ? { slot: context.sourceSlot, side: context.sourceSide }
    : { slot: context.targetSlot, side: context.targetSide }
  const source = resolveSlot(canonicalSourceCtx.slot, canonicalSourceCtx.side, derived.sourceSide, 'source')
  const target = resolveSlot(canonicalTargetCtx.slot, canonicalTargetCtx.side, derived.targetSide, 'target')
  return { canonical, reversed, source, target }
}

/**
 * 无向边两端节点的默认锚点侧（按 canonical 顺序推导后映射回调用方）；
 * 供槽位分配器使用，保证分配侧与几何内核完全一致。无法规范化时返回 null。
 */
export function deriveUndirectedEndpointSides(
  a: CanvasEdgeNodeBox,
  b: CanvasEdgeNodeBox
): { sideOfA: AnchorSide; sideOfB: AnchorSide } | null {
  try {
    const { canonical, reversed } = canonicalize(a, b)
    const derived = deriveUndirectedDefaultSides(canonical[0], canonical[1])
    return reversed
      ? { sideOfA: derived.targetSide, sideOfB: derived.sourceSide }
      : { sideOfA: derived.sourceSide, sideOfB: derived.targetSide }
  } catch {
    return null
  }
}

function validatePitchOverride(
  override: number,
  sourceSideLength: number,
  targetSideLength: number,
  sourceCount: number,
  targetCount: number
): void {
  if (!Number.isFinite(override) || override <= 0) throw new Error('invalid slot pitch override')
  if (sourceCount <= 1 && targetCount <= 1) {
    throw new Error('invalid slot pitch override: single slot needs no override')
  }
  const check = (sideLength: number, count: number): void => {
    if (count <= 1) return // 单槽居中，间距不参与几何
    const usable = sideLength - 2 * ANCHOR_LAYOUT.PAD
    if (usable <= 0) throw new Error('invalid slot pitch override: no usable span')
    const maxPitch = usable / (count - 1)
    if (override < ANCHOR_LAYOUT.MIN_PITCH || override > maxPitch) {
      throw new Error('invalid slot pitch override: out of legal range')
    }
  }
  check(sourceSideLength, sourceCount)
  check(targetSideLength, targetCount)
}

function isCurveDegenerate(
  p0: CanvasEdgePoint, c1: CanvasEdgePoint, c2: CanvasEdgePoint, p3: CanvasEdgePoint
): boolean {
  const points = [p0, c1, c2, p3]
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      if (Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y) >= ANCHOR_LAYOUT.EPS) {
        return false
      }
    }
  }
  return true
}

function samplesCoincide(p0: CanvasEdgePoint, c1: CanvasEdgePoint, c2: CanvasEdgePoint, p3: CanvasEdgePoint): boolean {
  const samples = [0.25, 0.5, 0.75].map((t) => pointOnCubic(p0, c1, c2, p3, t))
  for (let i = 0; i < samples.length; i += 1) {
    for (let j = i + 1; j < samples.length; j += 1) {
      if (Math.hypot(samples[i].x - samples[j].x, samples[i].y - samples[j].y) >= ANCHOR_LAYOUT.EPS) {
        return false
      }
    }
  }
  return true
}

/** 曲线穿盒判定的内部容差：边界上的合法接触不算进入盒内部。 */
const BOX_INTERIOR_EPS = 1e-6
/** 曲线穿盒判定的采样段数（曲线光滑，32 段弦近似足以覆盖交叉）。 */
const CURVE_BOX_SEGMENTS = 32

/**
 * 线段是否进入轴对齐矩形**开区间内部**（边界接触不算）。
 * 参数区间裁剪：分别求 x / y 严格落在 (lo, hi) 内的 t 区间并取交。
 */
function segmentEntersOpenInterior(
  a: CanvasEdgePoint,
  b: CanvasEdgePoint,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number
): boolean {
  let t0 = 0
  let t1 = 1
  const clipAxis = (start: number, delta: number, lo: number, hi: number): boolean => {
    if (lo >= hi) return false
    if (Math.abs(delta) < 1e-12) return start > lo && start < hi
    const ta = (lo - start) / delta
    const tb = (hi - start) / delta
    const low = Math.min(ta, tb)
    const high = Math.max(ta, tb)
    t0 = Math.max(t0, low)
    t1 = Math.min(t1, high)
    return t0 < t1
  }
  if (!clipAxis(a.x, b.x - a.x, minX + BOX_INTERIOR_EPS, maxX - BOX_INTERIOR_EPS)) return false
  if (!clipAxis(a.y, b.y - a.y, minY + BOX_INTERIOR_EPS, maxY - BOX_INTERIOR_EPS)) return false
  return t0 < t1
}

/**
 * 最终三次贝塞尔曲线是否穿过节点盒内部（§P1-3）。
 * 先用控制点凸包包围盒快速排除（正常外凸曲线零采样开销），
 * 仅当包围盒与盒内部相交时按 32 段折线做开区间裁剪。
 */
function curveEntersBoxInterior(
  p0: CanvasEdgePoint,
  c1: CanvasEdgePoint,
  c2: CanvasEdgePoint,
  p3: CanvasEdgePoint,
  bounds: { x: number; y: number; width: number; height: number },
  box: CanvasEdgeNodeBox
): boolean {
  const minX = box.positionX
  const maxX = box.positionX + box.width
  const minY = box.positionY
  const maxY = box.positionY + box.height
  if (
    bounds.x >= maxX - BOX_INTERIOR_EPS ||
    bounds.x + bounds.width <= minX + BOX_INTERIOR_EPS ||
    bounds.y >= maxY - BOX_INTERIOR_EPS ||
    bounds.y + bounds.height <= minY + BOX_INTERIOR_EPS
  ) {
    return false
  }
  let prev = p0
  for (let i = 1; i <= CURVE_BOX_SEGMENTS; i += 1) {
    const next = pointOnCubic(p0, c1, c2, p3, i / CURVE_BOX_SEGMENTS)
    if (segmentEntersOpenInterior(prev, next, minX, maxX, minY, maxY)) return true
    prev = next
  }
  return false
}

function buildGeometry(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox,
  sourceSide: AnchorSide,
  targetSide: AnchorSide,
  sourceSlot: AnchorSlot,
  targetSlot: AnchorSlot,
  slotPitchOverride: number | undefined
): ConnectionGeometry {
  assertFiniteBox(fromNode, 'fromNode')
  assertFiniteBox(toNode, 'toNode')
  assertSlot(sourceSlot, 'sourceSlot')
  assertSlot(targetSlot, 'targetSlot')

  const sourceSideLength = sideLengthOf(fromNode, sourceSide)
  const targetSideLength = sideLengthOf(toNode, targetSide)
  let sourcePitch: number
  let targetPitch: number
  if (slotPitchOverride !== undefined) {
    validatePitchOverride(slotPitchOverride, sourceSideLength, targetSideLength, sourceSlot.count, targetSlot.count)
    sourcePitch = slotPitchOverride
    targetPitch = slotPitchOverride
  } else {
    const derivedSource = deriveAnchorPitch(sourceSideLength, sourceSlot.count)
    const derivedTarget = deriveAnchorPitch(targetSideLength, targetSlot.count)
    if (derivedSource === null || derivedTarget === null) {
      throw new Error('anchor capacity exceeded')
    }
    sourcePitch = derivedSource
    targetPitch = derivedTarget
  }

  const p0 = anchorPoint(fromNode, sourceSide, sourceSlot, sourcePitch)
  const p3 = anchorPoint(toNode, targetSide, targetSlot, targetPitch)
  if (Math.hypot(p3.x - p0.x, p3.y - p0.y) < ANCHOR_LAYOUT.EPS) {
    throw new Error('degenerate connection: coincident anchors')
  }
  const chordLength = Math.hypot(p3.x - p0.x, p3.y - p0.y)
  const crowd = sourceSlot.count + targetSlot.count - 2
  const handle = handleLength(chordLength, crowd)
  const n0 = outwardNormal(sourceSide)
  const n3 = outwardNormal(targetSide)
  const c1 = { x: p0.x + n0.x * handle, y: p0.y + n0.y * handle }
  const c2 = { x: p3.x + n3.x * handle, y: p3.y + n3.y * handle }
  const label = pointOnCubic(p0, c1, c2, p3, 0.5)
  const bounds = cubicBounds(p0, c1, c2, p3)
  if (isCurveDegenerate(p0, c1, c2, p3) || samplesCoincide(p0, c1, c2, p3)) {
    throw new Error('degenerate connection: flat curve')
  }
  // 连接路径有效性：曲线不得穿过任一端节点盒内部（含重叠节点、边界离开后回穿）。
  if (
    curveEntersBoxInterior(p0, c1, c2, p3, bounds, fromNode) ||
    curveEntersBoxInterior(p0, c1, c2, p3, bounds, toNode)
  ) {
    throw new Error('invalid connection: curve crosses node interior')
  }

  return {
    from: p0,
    to: p3,
    sourceSide,
    targetSide,
    c1,
    c2,
    bezierPoints: [p0.x, p0.y, c1.x, c1.y, c2.x, c2.y, p3.x, p3.y],
    label,
    bounds,
    arrow: null,
    chordLength
  }
}

function buildDirectedGeometry(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox,
  sourceSide: AnchorSide,
  targetSide: AnchorSide,
  sourceSlot: AnchorSlot,
  targetSlot: AnchorSlot,
  slotPitchOverride: number | undefined
): ConnectionGeometry {
  const geometry = buildGeometry(fromNode, toNode, sourceSide, targetSide, sourceSlot, targetSlot, slotPitchOverride)
  const tangent = cubicTangent(geometry.from, geometry.c1, geometry.c2, geometry.to, 1)
  if (Math.hypot(tangent.x, tangent.y) < ANCHOR_LAYOUT.EPS) {
    throw new Error('degenerate connection: zero end tangent')
  }
  const len = Math.hypot(tangent.x, tangent.y)
  const unit = { x: tangent.x / len, y: tangent.y / len }
  geometry.arrow = {
    x: geometry.to.x - unit.x * ANCHOR_LAYOUT.ARROW_GAP,
    y: geometry.to.y - unit.y * ANCHOR_LAYOUT.ARROW_GAP,
    angle: Math.atan2(unit.y, unit.x),
    size: ANCHOR_LAYOUT.ARROW_SIZE
  }
  return geometry
}

/** 方向恢复：反向调用返回全新对象，互换全部方向语义字段；无方向字段保持不变。 */
function clonePoint(point: CanvasEdgePoint): CanvasEdgePoint {
  return { x: point.x, y: point.y }
}

/** 深拷贝：返回对象与缓存内部对象、以及其所有嵌套对象完全独立（P1-2）。 */
function cloneGeometry(geometry: ConnectionGeometry): ConnectionGeometry {
  return {
    from: clonePoint(geometry.from),
    to: clonePoint(geometry.to),
    sourceSide: geometry.sourceSide,
    targetSide: geometry.targetSide,
    c1: clonePoint(geometry.c1),
    c2: clonePoint(geometry.c2),
    bezierPoints: [
      geometry.bezierPoints[0], geometry.bezierPoints[1],
      geometry.bezierPoints[2], geometry.bezierPoints[3],
      geometry.bezierPoints[4], geometry.bezierPoints[5],
      geometry.bezierPoints[6], geometry.bezierPoints[7]
    ],
    label: clonePoint(geometry.label),
    bounds: {
      x: geometry.bounds.x,
      y: geometry.bounds.y,
      width: geometry.bounds.width,
      height: geometry.bounds.height
    },
    arrow: geometry.arrow
      ? {
          x: geometry.arrow.x,
          y: geometry.arrow.y,
          angle: geometry.arrow.angle,
          size: geometry.arrow.size
        }
      : null,
    chordLength: geometry.chordLength
  }
}

function restoreDirection(geometry: ConnectionGeometry, reversed: boolean): ConnectionGeometry {
  const cloned = cloneGeometry(geometry)
  if (!reversed) return cloned
  const from = cloned.from
  cloned.from = cloned.to
  cloned.to = from
  const c1 = cloned.c1
  cloned.c1 = cloned.c2
  cloned.c2 = c1
  const sourceSide = cloned.sourceSide
  cloned.sourceSide = cloned.targetSide
  cloned.targetSide = sourceSide
  cloned.bezierPoints = [
    cloned.from.x, cloned.from.y,
    cloned.c1.x, cloned.c1.y,
    cloned.c2.x, cloned.c2.y,
    cloned.to.x, cloned.to.y
  ]
  return cloned
}

const GEOMETRY_CACHE_MAX = 4096
const geometryCache = new Map<string, ConnectionGeometry>()

/** 测试专用：当前缓存条目数。 */
export function getGeometryCacheSizeForTest(): number {
  return geometryCache.size
}

/** 测试 / 切画布 / 卸载：清空几何缓存。 */
export function clearGeometryCache(): void {
  geometryCache.clear()
}

/** 19 字段键序列化：完整 IEEE-754 数值、仅规范 -0、不做坐标量化。 */
function serializeKey(
  mode: ConnectionMode,
  source: ResolvedEndpoint,
  target: ResolvedEndpoint,
  backEdge: boolean | undefined,
  slotPitchOverride: number | undefined,
  first: CanvasEdgeNodeBox,
  second: CanvasEdgeNodeBox
): string {
  const n = (v: number): number => (Object.is(v, -0) ? 0 : v)
  return JSON.stringify([
    mode,                                   // 1
    source.side,                            // 2
    target.side,                            // 3
    source.slot.index,                      // 4
    source.slot.count,                      // 5
    source.slot.side,                       // 6
    target.slot.index,                      // 7
    target.slot.count,                      // 8
    target.slot.side,                       // 9
    backEdge ? 1 : 0,                       // 10
    slotPitchOverride ?? null,              // 11
    n(first.positionX), n(first.positionY), n(first.width), n(first.height),   // 12–15
    n(second.positionX), n(second.positionY), n(second.width), n(second.height) // 16–19
  ])
}

/**
 * 19 字段缓存键（§24.9）。无向模式在 canonical 顺序上写入 side / slot / 节点盒，
 * `(A,B)` 与 `(B,A)` 命中同一条目；有向按 caller 顺序。
 * 内部辅助函数：非法输入抛可诊断异常，不负责决定 Canvas 是否崩溃。
 */
export function connectionCacheKey(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox,
  context: ConnectionContext
): string {
  assertFiniteBox(fromNode, 'fromNode')
  assertFiniteBox(toNode, 'toNode')
  if (context.slotPitchOverride !== undefined && !Number.isFinite(context.slotPitchOverride)) {
    throw new Error('invalid slot pitch override')
  }
  if (context.mode === 'undirected') {
    const resolved = resolveUndirected(fromNode, toNode, context)
    return serializeKey(
      'undirected',
      resolved.source,
      resolved.target,
      context.backEdge,
      context.slotPitchOverride,
      resolved.canonical[0],
      resolved.canonical[1]
    )
  }
  if (context.mode !== 'directed') throw new Error('invalid connection mode')
  const derived = deriveDirectedSides(fromNode, toNode)
  const source = resolveSlot(context.sourceSlot, context.sourceSide, derived.sourceSide, 'source')
  const target = resolveSlot(context.targetSlot, context.targetSide, derived.targetSide, 'target')
  return serializeKey(
    'directed',
    source,
    target,
    context.backEdge,
    context.slotPitchOverride,
    fromNode,
    toNode
  )
}

/**
 * 统一连接几何（§24 正式契约）。
 * 公开 API：非法输入 / 退化一律返回 `null`，不写缓存、不向渲染层传播异常。
 */
function cacheGet(key: string): ConnectionGeometry | undefined {
  const cached = geometryCache.get(key)
  if (!cached) return undefined
  geometryCache.delete(key)
  geometryCache.set(key, cached)
  return cached
}

function cacheSet(key: string, geometry: ConnectionGeometry): void {
  if (geometryCache.size >= GEOMETRY_CACHE_MAX) {
    const oldest = geometryCache.keys().next().value
    if (oldest !== undefined) geometryCache.delete(oldest)
  }
  geometryCache.set(key, geometry)
}

export function getConnectionGeometry(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox,
  context: ConnectionContext
): ConnectionGeometry | null {
  try {
    if (context === null || typeof context !== 'object') return null
    assertFiniteBox(fromNode, 'fromNode')
    assertFiniteBox(toNode, 'toNode')
    // 同一节点 ID 自环：无向 / 有向均不画（§19.5 / §24.7）。
    if (fromNode.id !== undefined && toNode.id !== undefined && fromNode.id === toNode.id) {
      return null
    }
    if (context.mode === 'undirected') {
      const resolved = resolveUndirected(fromNode, toNode, context)
      const key = connectionCacheKey(fromNode, toNode, context)
      const cached = cacheGet(key)
      if (cached) return restoreDirection(cached, resolved.reversed)
      const canonicalGeometry = buildGeometry(
        resolved.canonical[0], resolved.canonical[1],
        resolved.source.side, resolved.target.side,
        resolved.source.slot, resolved.target.slot,
        context.slotPitchOverride
      )
      cacheSet(key, canonicalGeometry)
      return restoreDirection(canonicalGeometry, resolved.reversed)
    }
    if (context.mode !== 'directed') return null

    const derived = deriveDirectedSides(fromNode, toNode)
    const source = resolveSlot(context.sourceSlot, context.sourceSide, derived.sourceSide, 'source')
    const target = resolveSlot(context.targetSlot, context.targetSide, derived.targetSide, 'target')
    // 有向模式同样使用 19 字段 LRU（键含 mode → 与无向隔离）；方向保持真实 from → to。
    const key = connectionCacheKey(fromNode, toNode, context)
    const cached = cacheGet(key)
    if (cached) return cloneGeometry(cached)
    const geometry = buildDirectedGeometry(
      fromNode, toNode, source.side, target.side, source.slot, target.slot, context.slotPitchOverride
    )
    cacheSet(key, geometry)
    return cloneGeometry(geometry)
  } catch {
    return null
  }
}
