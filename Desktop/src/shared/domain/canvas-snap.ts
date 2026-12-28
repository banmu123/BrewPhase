/**
 * Record 节点拖动软吸附（Phase 3 Batch 5.6）。
 *
 * 纯函数：世界坐标输入与输出，无 IO、无时间、无随机、不修改输入对象。
 * 吸附阈值由 Renderer 按当前 Stage 缩放换算后传入（10 屏幕像素 → 世界单位），
 * 本模块只按传入的 thresholdX / thresholdY 判定，不让屏幕像素进入几何层。
 *
 * 规则：
 * - 支持左/右边缘、水平中心线、上/下边缘、垂直中心线，即 start / center / end
 *   三组锚点两两比较；
 * - 只有绝对距离 ≤ 阈值才吸附；不做网格吸附，不移动其他节点；
 * - X 轴与 Y 轴分别独立选择最近锚点；
 * - 确定性：候选按稳定 ID 排序；距离相同按固定优先级（同类型锚点 → movingAnchor
 *   start/center/end → candidateAnchor start/center/end → candidateId 字典序）裁决；
 * - 幂等：`computeCanvasSnap(computeCanvasSnap(input))` 的坐标与第一次一致。
 */

export type SnapAnchor = 'start' | 'center' | 'end'
/** 'x' 表示 X 轴对齐（垂直参考线），'y' 表示 Y 轴对齐（水平参考线）。 */
export type SnapAxis = 'x' | 'y'

export type SnapNodeBox = {
  id: string
  x: number
  y: number
  width: number
  height: number
}

export type SnapGuide = {
  /** 参考线方向：'x' → 垂直线（世界 x 坐标）；'y' → 水平线（世界 y 坐标）。 */
  axis: SnapAxis
  /** 参考线所在的世界坐标（= 吸附后移动节点对应锚点的坐标）。 */
  position: number
  movingAnchor: SnapAnchor
  candidateAnchor: SnapAnchor
  candidateId: string
  /** 应用在移动节点上的世界位移（对齐线 - 移动锚点线）；正值向右/下。 */
  delta: number
}

export type CanvasSnapInput = {
  moving: SnapNodeBox
  candidates: readonly SnapNodeBox[]
  /** 世界坐标阈值；省略时使用 DEFAULT_CANVAS_SNAP_THRESHOLD。 */
  thresholdX?: number
  thresholdY?: number
}

export type CanvasSnapResult = {
  x: number
  y: number
  guides: SnapGuide[]
  snappedX: boolean
  snappedY: boolean
}

/** 产品视觉规则：吸附触发距离为 10 个屏幕像素。 */
export const CANVAS_SNAP_SCREEN_THRESHOLD_PX = 10
/** 纯函数默认世界阈值（渲染层始终传入换算后的阈值）。 */
export const DEFAULT_CANVAS_SNAP_THRESHOLD = 10

const ANCHORS: readonly SnapAnchor[] = ['start', 'center', 'end']
const ANCHOR_RANK: Record<SnapAnchor, number> = { start: 0, center: 1, end: 2 }

function anchorLine(box: SnapNodeBox, axis: SnapAxis, anchor: SnapAnchor): number {
  const base = axis === 'x' ? box.x : box.y
  const size = axis === 'x' ? box.width : box.height
  if (anchor === 'start') return base
  if (anchor === 'center') return base + size / 2
  return base + size
}

function isUsableBox(box: SnapNodeBox): boolean {
  return (
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height) &&
    box.width >= 0 &&
    box.height >= 0
  )
}

function normalizeThreshold(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  // 非法阈值退化为 0：宁可不吸附，也不让 NaN / 负数把坐标推飞。
  return Number.isFinite(value) && value >= 0 ? value : 0
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

type AnchorMatch = {
  absDelta: number
  delta: number
  line: number
  movingAnchor: SnapAnchor
  candidateAnchor: SnapAnchor
  candidateId: string
}

function compareMatch(a: AnchorMatch, b: AnchorMatch): number {
  if (a.absDelta !== b.absDelta) return a.absDelta - b.absDelta
  // 1) 同类型锚点（start-start / center-center / end-end）优先
  const aSame = a.movingAnchor === a.candidateAnchor ? 0 : 1
  const bSame = b.movingAnchor === b.candidateAnchor ? 0 : 1
  if (aSame !== bSame) return aSame - bSame
  // 2) 移动节点锚点固定优先级 start → center → end
  const aMoving = ANCHOR_RANK[a.movingAnchor]
  const bMoving = ANCHOR_RANK[b.movingAnchor]
  if (aMoving !== bMoving) return aMoving - bMoving
  // 3) 候选锚点固定优先级 start → center → end
  const aCandidate = ANCHOR_RANK[a.candidateAnchor]
  const bCandidate = ANCHOR_RANK[b.candidateAnchor]
  if (aCandidate !== bCandidate) return aCandidate - bCandidate
  // 4) 候选 ID 字典序（候选已按 ID 排序，这里仍显式比较保证确定性）
  return compareText(a.candidateId, b.candidateId)
}

function pickAxisMatch(
  moving: SnapNodeBox,
  candidates: readonly SnapNodeBox[],
  axis: SnapAxis,
  threshold: number
): AnchorMatch | null {
  let best: AnchorMatch | null = null
  for (const candidate of candidates) {
    for (const movingAnchor of ANCHORS) {
      const movingLine = anchorLine(moving, axis, movingAnchor)
      for (const candidateAnchor of ANCHORS) {
        const line = anchorLine(candidate, axis, candidateAnchor)
        const delta = line - movingLine
        const absDelta = Math.abs(delta)
        if (!Number.isFinite(absDelta) || absDelta > threshold) continue
        const next: AnchorMatch = {
          absDelta,
          delta,
          line,
          movingAnchor,
          candidateAnchor,
          candidateId: candidate.id
        }
        if (!best || compareMatch(next, best) < 0) best = next
      }
    }
  }
  return best
}

/**
 * 计算软吸附结果。输入不被修改；非法输入不会产生 NaN / Infinity 坐标。
 */
export function computeCanvasSnap(input: CanvasSnapInput): CanvasSnapResult {
  const raw = input.moving
  const baseX = Number.isFinite(raw.x) ? raw.x : 0
  const baseY = Number.isFinite(raw.y) ? raw.y : 0
  const width = Number.isFinite(raw.width) ? raw.width : NaN
  const height = Number.isFinite(raw.height) ? raw.height : NaN
  // 非法移动盒不吸附，只返回有限坐标（不把 NaN / Infinity 往下传）。
  if (
    !Number.isFinite(raw.x) ||
    !Number.isFinite(raw.y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 0 ||
    height < 0
  ) {
    return { x: baseX, y: baseY, guides: [], snappedX: false, snappedY: false }
  }

  const moving: SnapNodeBox = { id: raw.id, x: baseX, y: baseY, width, height }
  const candidates = input.candidates
    .filter((candidate) => candidate.id !== moving.id && isUsableBox(candidate))
    .slice()
    .sort(
      (a, b) =>
        compareText(a.id, b.id) ||
        a.x - b.x ||
        a.y - b.y ||
        a.width - b.width ||
        a.height - b.height
    )

  const thresholdX = normalizeThreshold(input.thresholdX, DEFAULT_CANVAS_SNAP_THRESHOLD)
  const thresholdY = normalizeThreshold(input.thresholdY, DEFAULT_CANVAS_SNAP_THRESHOLD)
  const matchX = pickAxisMatch(moving, candidates, 'x', thresholdX)
  const matchY = pickAxisMatch(moving, candidates, 'y', thresholdY)

  const guides: SnapGuide[] = []
  if (matchX) {
    guides.push({
      axis: 'x',
      position: matchX.line,
      movingAnchor: matchX.movingAnchor,
      candidateAnchor: matchX.candidateAnchor,
      candidateId: matchX.candidateId,
      delta: matchX.delta
    })
  }
  if (matchY) {
    guides.push({
      axis: 'y',
      position: matchY.line,
      movingAnchor: matchY.movingAnchor,
      candidateAnchor: matchY.candidateAnchor,
      candidateId: matchY.candidateId,
      delta: matchY.delta
    })
  }

  return {
    x: matchX ? moving.x + matchX.delta : moving.x,
    y: matchY ? moving.y + matchY.delta : moving.y,
    guides,
    snappedX: matchX !== null,
    snappedY: matchY !== null
  }
}
