import { randomUUID } from 'node:crypto'
import type { Rect } from '../../../shared/domain/placement'
import { buildCanvasGraphLayout } from '../../../shared/domain/canvas-graph-layout'
import {
  computeCanvasLayoutDigest,
  type CanvasLayoutMode,
  type CanvasLayoutMove,
  type CanvasLayoutPlan
} from '../../../shared/domain/canvas-layout-plan'
import type { Db } from '../../database/client'
import {
  canvasArrangeOccupiedFingerprint,
  listNodes
} from '../../database/repositories/canvas'
import { listNotes } from '../../database/repositories/canvas'
import { listPlacements } from '../../database/repositories/canvas-journey'
import { listEdges } from '../../database/repositories/canvas-edge'

/**
 * Phase 3 Batch 4：主进程内的 LayoutPlan / Undo 登记表（会话内内存态，不持久化）。
 *
 * - 每块画布至多一个待确认计划（新预览使旧 token 失效），TTL 120s；
 * - 每块画布至多一步撤销记录（最近一次成功提交、且真实写入 ≥1 行的 Desktop 布局）；
 * - 进程退出自然清空；Renderer 只持有 token，无法构造或修改坐标。
 */
export type CanvasUndoEntry = {
  id: string
  before: { positionX: number; positionY: number; isPositionManual: boolean }
  after: { positionX: number; positionY: number; isPositionManual: boolean }
  expectedWidth: number
  expectedHeight: number
}

export type CanvasUndoRecord = {
  undoToken: string
  canvasId: string
  sourcePlanId: string
  /** 提交时的静态障碍指纹（排除全部计划节点）；Undo 必须复核这一快照而非重新生成。 */
  occupiedFingerprint: string
  entries: CanvasUndoEntry[]
}

type StoredPlan = { canvasId: string; plan: CanvasLayoutPlan; createdAt: number }

export class CanvasLayoutRegistry {
  static readonly PLAN_TTL_MS = 120_000

  private readonly plans = new Map<string, StoredPlan>()
  private readonly planIdByCanvas = new Map<string, string>()
  private readonly undoByCanvas = new Map<string, CanvasUndoRecord>()

  savePlan(plan: CanvasLayoutPlan, now = Date.now()): void {
    // 单画布单槽：重新预览即作废旧 token，避免用户依据旧摘要确认新计划。
    const previous = this.planIdByCanvas.get(plan.canvasId)
    if (previous) this.plans.delete(previous)
    this.plans.set(plan.planId, { canvasId: plan.canvasId, plan, createdAt: now })
    this.planIdByCanvas.set(plan.canvasId, plan.planId)
  }

  getPlan(canvasId: string, planId: string, now = Date.now()): CanvasLayoutPlan | null {
    const stored = this.plans.get(planId)
    if (!stored || stored.canvasId !== canvasId) return null
    if (now - stored.createdAt > CanvasLayoutRegistry.PLAN_TTL_MS) {
      this.consumePlan(canvasId, planId)
      return null
    }
    return stored.plan
  }

  consumePlan(canvasId: string, planId: string): CanvasLayoutPlan | null {
    const stored = this.plans.get(planId)
    if (!stored || stored.canvasId !== canvasId) return null
    this.plans.delete(planId)
    if (this.planIdByCanvas.get(canvasId) === planId) this.planIdByCanvas.delete(canvasId)
    return stored.plan
  }

  hasPendingPlan(canvasId: string): boolean {
    const planId = this.planIdByCanvas.get(canvasId)
    return planId !== undefined && this.plans.has(planId)
  }

  setUndo(record: CanvasUndoRecord): void {
    this.undoByCanvas.set(record.canvasId, record)
  }

  getUndo(canvasId: string): CanvasUndoRecord | null {
    return this.undoByCanvas.get(canvasId) ?? null
  }

  clearUndo(canvasId: string): void {
    this.undoByCanvas.delete(canvasId)
  }

  clearCanvas(canvasId: string): void {
    const planId = this.planIdByCanvas.get(canvasId)
    if (planId) this.plans.delete(planId)
    this.planIdByCanvas.delete(canvasId)
    this.undoByCanvas.delete(canvasId)
  }
}

/** 规划读取的只读快照：与 MCP arrange 同一套 occupied 口径（不重写 pinned 规则）。 */
export type CanvasArrangeSnapshot = {
  nodes: ReturnType<typeof listNodes>
  edges: ReturnType<typeof listEdges>
  occupied: Rect[]
  pinnedIds: string[]
}

export function readCanvasArrangeSnapshot(db: Db, canvasId: string): CanvasArrangeSnapshot {
  const nodes = listNodes(db, canvasId)
  const edges = listEdges(db, canvasId)
  const occupied: Rect[] = [
    ...listNotes(db, canvasId).map((note) => ({
      x: note.positionX,
      y: note.positionY,
      width: note.width,
      height: note.height
    })),
    ...listPlacements(db, canvasId)
      .filter((item) => item.eventId === null)
      .map((item) => ({
        x: item.positionX,
        y: item.positionY,
        width: item.width,
        height: item.height
      }))
  ]
  return {
    nodes,
    edges,
    occupied,
    pinnedIds: nodes.filter((node) => node.isPositionManual).map((node) => node.id)
  }
}

/**
 * 规划（只读）：计算计划项、跳过数、解除固定集合与指纹；不写任何数据库行。
 * 目标坐标由 `buildCanvasGraphLayout` 产生，全部 CAS 字段来自当前数据库快照。
 */
export function buildCanvasLayoutPlan(input: {
  db: Db
  canvasId: string
  mode: CanvasLayoutMode
  overridePinned: boolean
  snapshot: CanvasArrangeSnapshot
  planId?: string
}): CanvasLayoutPlan {
  const { canvasId, mode, overridePinned, snapshot } = input
  const nodes = snapshot.nodes
  const layout = buildCanvasGraphLayout({
    mode,
    nodes: nodes.map((node) => ({
      id: node.id,
      recordId: node.recordID,
      positionX: node.positionX,
      positionY: node.positionY,
      width: node.width,
      height: node.height,
      isPositionManual: node.isPositionManual
    })),
    edges: snapshot.edges.map((edge) => ({
      fromNodeId: edge.fromNodeID,
      toNodeId: edge.toNodeID
    })),
    occupied: snapshot.occupied,
    pinnedIds: snapshot.pinnedIds,
    overridePinned
  })
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const moves: CanvasLayoutMove[] = layout.results.map((result) => {
    const node = byId.get(result.id)!
    return {
      nodeId: node.id,
      before: {
        positionX: node.positionX,
        positionY: node.positionY,
        isPositionManual: node.isPositionManual
      },
      after: { positionX: result.x, positionY: result.y },
      expectedWidth: node.width,
      expectedHeight: node.height
    }
  })
  const unpinnedNodeIds = overridePinned
    ? moves.filter((move) => move.before.isPositionManual).map((move) => move.nodeId)
    : []
  const unchangedCount = moves.filter(
    (move) =>
      move.before.positionX === move.after.positionX &&
      move.before.positionY === move.after.positionY &&
      !overridePinned
  ).length
  const occupiedFingerprint = canvasArrangeOccupiedFingerprint(
    input.db,
    canvasId,
    moves.map((move) => move.nodeId)
  )
  const base = {
    planId: input.planId ?? randomUUID(),
    canvasId,
    mode,
    overridePinned,
    moves,
    skippedPinned: layout.skippedPinnedIds.length,
    unpinnedNodeIds,
    unchangedCount,
    occupiedFingerprint,
    layoutError: layout.layoutError
  }
  return { ...base, digest: computeCanvasLayoutDigest(base) }
}
