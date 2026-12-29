import { intersects, type Rect } from './placement'
import { validateArrangeLayout } from './canvas-arrange'

/**
 * Phase 3 Batch 4：统一 LayoutPlan 数据结构与纯校验器。
 *
 * 规划（纯计算）与执行（主进程事务写入）严格分离：
 * - 规划结果是不可变计划，包含每个移动节点的 before / after 与全部 CAS 条件；
 * - Renderer 只持有 planId 与摘要，不构造、不改写坐标；
 * - 执行前由主进程复核 digest、Canvas 归属、pinned 政策、静态障碍指纹与几何合法性。
 */

export type CanvasLayoutMode = 'tidy' | 'restore'

export type CanvasLayoutBefore = {
  positionX: number
  positionY: number
  isPositionManual: boolean
}

export type CanvasLayoutMove = {
  nodeId: string
  before: CanvasLayoutBefore
  after: { positionX: number; positionY: number }
  expectedWidth: number
  expectedHeight: number
}

export type CanvasLayoutPlan = {
  planId: string
  canvasId: string
  mode: CanvasLayoutMode
  /** 是否显式授权解除手动固定；默认 false，绝不由普通点击推导为 true。 */
  overridePinned: boolean
  moves: CanvasLayoutMove[]
  /** 本次规划点名、因手动固定被跳过的节点数（不是整块画布的固定节点总数）。 */
  skippedPinned: number
  /** 计划中实际从 manual=1 变为 0 的节点（仅在 overridePinned=true 时非空）。 */
  unpinnedNodeIds: string[]
  /** 目标坐标与当前坐标完全一致的计划项数量（解除固定项不计入无变化）。 */
  unchangedCount: number
  /** 规划时读取的静态占用指纹；执行时在 SQLite 写锁内复核，防止过期计划。 */
  occupiedFingerprint: string
  /** 非空即无合法布局，禁止登记与执行。 */
  layoutError: string | null
  /** 对计划内容做稳定摘要，用于检测过期/篡改。 */
  digest: string
}

/** 返回给 Renderer 的只读摘要：不含完整坐标与 CAS 字段。 */
export type CanvasLayoutSummary = {
  planId: string | null
  canvasId: string
  mode: CanvasLayoutMode
  plannedCount: number
  changedCount: number
  unchangedCount: number
  skippedPinned: number
  unpinnedNodeIds: string[]
  layoutError: string | null
  canUndo: boolean
}

/** FNV-1a 稳定摘要（纯函数、无 Node 依赖、无时间参与）。 */
function stableDigest(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export function computeCanvasLayoutDigest(plan: Omit<CanvasLayoutPlan, 'digest'>): string {
  const body = JSON.stringify({
    canvasId: plan.canvasId,
    mode: plan.mode,
    overridePinned: plan.overridePinned,
    moves: plan.moves.map((move) => [
      move.nodeId,
      move.before.positionX,
      move.before.positionY,
      move.before.isPositionManual ? 1 : 0,
      move.after.positionX,
      move.after.positionY,
      move.expectedWidth,
      move.expectedHeight
    ]),
    skippedPinned: plan.skippedPinned,
    unpinnedNodeIds: plan.unpinnedNodeIds,
    unchangedCount: plan.unchangedCount,
    occupiedFingerprint: plan.occupiedFingerprint,
    layoutError: plan.layoutError
  })
  return stableDigest(body)
}

export function summaryOfCanvasLayoutPlan(
  input: Omit<CanvasLayoutPlan, 'digest'> & { digest?: string; canUndo?: boolean }
): CanvasLayoutSummary {
  const changedCount = input.moves.filter(
    (move) =>
      move.before.positionX !== move.after.positionX || move.before.positionY !== move.after.positionY
  ).length
  return {
    planId: input.layoutError ? null : input.planId,
    canvasId: input.canvasId,
    mode: input.mode,
    plannedCount: input.moves.length,
    changedCount,
    unchangedCount: input.unchangedCount,
    skippedPinned: input.skippedPinned,
    unpinnedNodeIds: [...input.unpinnedNodeIds],
    layoutError: input.layoutError,
    canUndo: input.canUndo ?? false
  }
}

export type CanvasLayoutApplyResult = {
  planId: string
  applied: number
  changed: number
  changedIds: string[]
  unpinnedNodeIds: string[]
  moves: Array<{ nodeId: string; fromX: number; fromY: number; toX: number; toY: number }>
  undoToken: string | null
  canUndo: boolean
}

export type CanvasLayoutUndoResult = {
  undone: number
  changedIds: string[]
  canUndo: boolean
}

/** Batch 5.7.3.2：Canvas Redo 请求——只携带画布与 Token，目标坐标只能来自 Registry 快照。 */
export type CanvasLayoutRedoInput = {
  canvasId: string
  redoToken: string
}

export type CanvasLayoutRedoResult = {
  /** applied = 重放成功；stale_redo = Token 不匹配或数据冲突；node_missing = 受影响节点缺失。 */
  status: 'applied' | 'stale_redo' | 'node_missing'
  canvasId: string
  /** Redo 成功后新签发的 Undo Token；失败时为 null。 */
  undoToken: string | null
  redone: number
  changedIds: string[]
}

export type CanvasLayoutStatusResult = {
  canUndo: boolean
  /** 当前画布有效撤销 token；无记录时为 null，仅含 token 不含坐标/manual 明细。 */
  undoToken: string | null
  /** Batch 5.7.3.2：stage=undone 时可 Redo。 */
  canRedo: boolean
  /** 当前画布有效 Redo token；did/无记录时为 null。 */
  redoToken: string | null
  pendingPlan: boolean
}

/** 计划快照（执行前复核所需的最小只读视图）。 */
export type CanvasLayoutValidationSnapshot = {
  canvasId: string
  /** 全画布节点 id → 所属 canvasId；用于拒绝跨 Canvas 计划。 */
  nodeCanvasById: Map<string, string>
  /** 规划时参与避让的静态矩形（便签 / Journey 分组盒 / 未入组节点）。 */
  staticRects: Rect[]
  /** 当前静态障碍指纹；与计划指纹不一致即视为计划过期。 */
  occupiedFingerprint: string
}

/**
 * 纯校验：返回错误原因；返回 null 表示计划合法且未过期。
 * 不访问数据库、不写任何状态。
 */
export function validateCanvasLayoutPlan(
  plan: CanvasLayoutPlan,
  snapshot: CanvasLayoutValidationSnapshot
): string | null {
  if (!plan.planId) return 'layout plan missing planId'
  if (plan.canvasId !== snapshot.canvasId) return 'layout plan canvas mismatch'
  if (plan.mode !== 'tidy' && plan.mode !== 'restore') return 'layout plan invalid mode'
  if (plan.layoutError) return `layout plan has layout error: ${plan.layoutError}`
  if (plan.digest !== computeCanvasLayoutDigest(plan)) return 'layout plan digest mismatch'
  if (plan.occupiedFingerprint !== snapshot.occupiedFingerprint) {
    return 'layout plan occupied obstacles changed'
  }
  if (!Number.isInteger(plan.skippedPinned) || plan.skippedPinned < 0) {
    return 'layout plan invalid skippedPinned'
  }

  const seen = new Set<string>()
  const plannedRects: Array<Rect & { id: string }> = []
  for (const move of plan.moves) {
    if (!move.nodeId || seen.has(move.nodeId)) return `layout plan duplicate or empty node: ${move.nodeId}`
    seen.add(move.nodeId)
    if (snapshot.nodeCanvasById.get(move.nodeId) !== snapshot.canvasId) {
      return `layout plan node does not belong to canvas: ${move.nodeId}`
    }
    const values = [
      move.before.positionX,
      move.before.positionY,
      move.after.positionX,
      move.after.positionY,
      move.expectedWidth,
      move.expectedHeight
    ]
    if (values.some((value) => !Number.isFinite(value))) {
      return `layout plan invalid coordinate or size: ${move.nodeId}`
    }
    if (move.expectedWidth <= 0 || move.expectedHeight <= 0) {
      return `layout plan invalid size: ${move.nodeId}`
    }
    plannedRects.push({
      id: move.nodeId,
      x: move.after.positionX,
      y: move.after.positionY,
      width: move.expectedWidth,
      height: move.expectedHeight
    })
  }

  const expectedUnpinned = plan.overridePinned
    ? plan.moves.filter((move) => move.before.isPositionManual).map((move) => move.nodeId)
    : []
  if (
    expectedUnpinned.length !== plan.unpinnedNodeIds.length ||
    expectedUnpinned.some((id, index) => id !== plan.unpinnedNodeIds[index])
  ) {
    return 'layout plan unpinned node set mismatch'
  }
  if (!plan.overridePinned && plan.moves.some((move) => move.before.isPositionManual)) {
    return 'layout plan attempts to move a pinned node without authorization'
  }

  // 复用 Batch 3 的几何校验口径：有限正数矩形、计划互不重叠、不侵入静态占用。
  const geometryError = validateArrangeLayout(plannedRects, snapshot.staticRects)
  if (geometryError) return geometryError
  for (const rect of plannedRects) {
    if (snapshot.staticRects.some((other) => intersects(rect, other))) {
      return `layout plan node ${rect.id} intersects a static rectangle`
    }
  }
  return null
}
