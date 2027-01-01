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
import { readJourneyGeometryBundle } from '../../database/repositories/canvas-journey'
import { listEdges } from '../../database/repositories/canvas-edge'

/**
 * Phase 3 Batch 4 / 5.7.3.1：主进程内的 LayoutPlan / Drop 统一 Undo 登记表（会话内内存态，不持久化）。
 *
 * - 每块画布至多一个待确认计划（新预览使旧 token 失效），TTL 120s；
 * - 每块画布至多一条当前操作记录（layout-plan / drop-avoidance 共用单槽，
 *   最近一次真实写入 ≥1 行的操作覆盖旧记录；零变化操作不覆盖）；
 * - 记录带 stage 状态机：did（可撤销）⇄ undone（已撤销，保留快照；markUndone 签发
 *   redoToken 供 Redo，markRedone 消费 redoToken 并签发新 undoToken）；
 * - 进程退出自然清空；Renderer 只持有 token，无法构造或修改坐标。
 */
export type CanvasUndoEntry = {
  id: string
  before: { positionX: number; positionY: number; isPositionManual: boolean }
  after: { positionX: number; positionY: number; isPositionManual: boolean }
  expectedWidth: number
  expectedHeight: number
}

/** 操作来源：LayoutPlan 自动整理 / Record Drop 局部避让（Batch 5.7.3.1）。 */
export type CanvasUndoSource = 'layout-plan' | 'drop-avoidance'
/** 单步操作阶段：did = 已执行可撤销；undone = 已撤销待 Redo（Batch 5.7.3.2）。 */
export type CanvasUndoStage = 'did' | 'undone'

/** Journey Unpin 历史的操作范围：单个 Event 行 / 整组（分组行 + 全部 Event 行）。 */
export type JourneyHistoryScope = 'journey-event' | 'journey-group'

/** Journey 历史中每行的当前权威 CAS 基线（Drizzle/Repository 字段名口径的 camelCase 镜像）。 */
export type JourneyHistoryExpected = {
  positionX: number
  positionY: number
  updatedAt: number
  isPositionManual: boolean
}

/**
 * Journey Unpin 历史记录中的单行快照（Batch 6.3.2）：
 * - `beforeManual` / `afterManual` 是逻辑端点（Undo 目标 / Redo 目标）；
 * - `expected` 是**当前 stage** 下数据库应有的权威基线（含 updatedAt），每次成功
 *   Undo / Redo 后必须整行替换为 Repository 返回的 `after` 值（时间戳轮换）。
 */
export type JourneyHistoryEntry = {
  kind: 'journey-group' | 'journey-event'
  /** `canvas_journey_placements.id` */
  placementId: string
  /** 分组行 null；事件行 eventId */
  eventId: string | null
  journeyId: string
  expected: JourneyHistoryExpected
  beforeManual: boolean
  afterManual: boolean
}

/** 节点坐标 / 尺寸历史记录（LayoutPlan / Record Drop 共用；Batch 5.7.3.1）。 */
export type CanvasNodeUndoRecord = {
  undoToken: string
  /** 成功 Undo 后签发，供 Batch 5.7.3.2 Redo 消费；did 阶段恒为 null。 */
  redoToken: string | null
  canvasId: string
  source: CanvasUndoSource
  stage: CanvasUndoStage
  /** layout-plan 来源的溯源 planId；drop 来源为 null。 */
  sourcePlanId: string | null
  /** drop-avoidance 来源的溯源 operationId；layout-plan 来源为 null。 */
  sourceOperationId: string | null
  /** 提交时的静态障碍指纹（排除全部受影响节点）；Undo/Redo 必须复核这一快照而非重新生成。 */
  occupiedFingerprint: string
  entries: CanvasUndoEntry[]
  /** 判别联合互斥标记：节点记录永不携带 Journey 条目。 */
  journeyEntries?: never
}

/**
 * Journey Manual Unpin 历史记录（Batch 6.3.2，按 `source: 'journey-unpin'` 判别）：
 * - 只由 `unpinJourneyEventOnCanvas` / `unpinJourneyOnCanvas` 在 `changed === true` 时登记；
 * - 整组记录保存分组行 + **全部** Event 行（含本次未变化的行），满足
 *   `applyJourneyManualSnapshot` 的完整成员集合校验；
 * - 与节点记录共享同一单槽 / stage / token 状态机，但执行分支完全独立，
 *   永不进入 `moveNodes`。
 */
export type CanvasJourneyUnpinUndoRecord = {
  undoToken: string
  redoToken: string | null
  canvasId: string
  source: 'journey-unpin'
  stage: CanvasUndoStage
  /** Journey Unpin 不来自 LayoutPlan / Drop 操作；保留字段仅为统一读取（恒为 null）。 */
  sourcePlanId: null
  sourceOperationId: null
  /** 当前 stage 对应状态的完整画布占用指纹（Repository 事务内写后返回）。 */
  occupiedFingerprint: string
  /** 恒为空数组：Journey 变化行只存于 `journeyEntries`，结构上不进入节点执行路径。 */
  entries: CanvasUndoEntry[]
  scope: JourneyHistoryScope
  journeyId: string
  /** 单 Event：1 行；整组：分组行 + 全部 Event 行（顺序与 Repository rows 一致）。 */
  journeyEntries: JourneyHistoryEntry[]
}

/** 判别联合：按 `source` 区分节点历史（layout-plan / drop-avoidance）与 Journey Unpin 历史。 */
export type CanvasUndoRecord = CanvasNodeUndoRecord | CanvasJourneyUnpinUndoRecord

/** Journey 成功 Undo / Redo 后允许写回 Registry 的轮换数据（仅来自 Repository 返回）。 */
export type JourneyHistoryRotation = {
  journeyEntries: JourneyHistoryEntry[]
  occupiedFingerprint: string
}

type StoredPlan = { canvasId: string; plan: CanvasLayoutPlan; createdAt: number }

export class CanvasLayoutRegistry {
  /** 计划有效期：严格小于 120000ms 有效，达到 120000ms 即过期。 */
  static readonly PLAN_TTL_MS = 120_000

  private readonly plans = new Map<string, StoredPlan>()
  private readonly planIdByCanvas = new Map<string, string>()
  private readonly undoByCanvas = new Map<string, CanvasUndoRecord>()

  constructor(private readonly now: () => number = Date.now) {}

  private static isExpired(stored: StoredPlan, now: number): boolean {
    return now - stored.createdAt >= CanvasLayoutRegistry.PLAN_TTL_MS
  }

  private removePlan(canvasId: string, planId: string): void {
    this.plans.delete(planId)
    if (this.planIdByCanvas.get(canvasId) === planId) this.planIdByCanvas.delete(canvasId)
  }

  savePlan(plan: CanvasLayoutPlan, now = this.now()): void {
    // 单画布单槽：重新预览即作废旧 token，避免用户依据旧摘要确认新计划。
    const previous = this.planIdByCanvas.get(plan.canvasId)
    if (previous) this.plans.delete(previous)
    this.plans.set(plan.planId, { canvasId: plan.canvasId, plan, createdAt: now })
    this.planIdByCanvas.set(plan.canvasId, plan.planId)
  }

  getPlan(canvasId: string, planId: string, now = this.now()): CanvasLayoutPlan | null {
    return this.consumePlan(canvasId, planId, now, false)
  }

  /**
   * 消费计划：强制校验 TTL 与 Canvas 归属；过期计划被清理并返回 null，
   * 绝不进入 Repository 写入。`consume` 为 true 时同步删除有效计划。
   */
  consumePlan(canvasId: string, planId: string, now = this.now(), consume = true): CanvasLayoutPlan | null {
    const stored = this.plans.get(planId)
    if (!stored || stored.canvasId !== canvasId) return null
    if (CanvasLayoutRegistry.isExpired(stored, now)) {
      this.removePlan(canvasId, planId)
      return null
    }
    if (consume) this.removePlan(canvasId, planId)
    return stored.plan
  }

  hasPendingPlan(canvasId: string, now = this.now()): boolean {
    return this.getPlan(canvasId, this.planIdByCanvas.get(canvasId) ?? '', now) !== null
  }

  /** 取消指定待确认计划：只删对应 planId，不改数据库、不影响已有 Undo；重复调用幂等。 */
  cancelPlan(canvasId: string, planId: string): boolean {
    const stored = this.plans.get(planId)
    if (!stored || stored.canvasId !== canvasId) return false
    this.removePlan(canvasId, planId)
    return true
  }

  setUndo(record: CanvasUndoRecord): void {
    this.undoByCanvas.set(record.canvasId, record)
  }

  /**
   * 读取方法统一返回深拷贝快照（Batch 5.7.3.2 补充约束 §3）：
   * 不把 Registry 内部可变对象暴露给外部调用者，Service 构造 Undo/Redo 更新集合
   * 时的任何意外修改都不会影响 entries / source / operationId / occupiedFingerprint。
   * Token 状态只能经 markUndone / markRedone / setUndo / clearStaleRecord 转换。
   *
   * Batch 6.3.2：Journey 记录同样逐行深拷贝 `journeyEntries` 与每行 `expected`
   * （以及空的 `entries` 数组），外部修改快照不得影响内部记录。
   */
  private static snapshotRecord(record: CanvasUndoRecord): CanvasUndoRecord {
    if (record.source === 'journey-unpin') {
      return {
        ...record,
        entries: [],
        journeyEntries: CanvasLayoutRegistry.cloneJourneyEntries(record.journeyEntries)
      }
    }
    return {
      ...record,
      entries: record.entries.map((entry) => ({
        ...entry,
        before: { ...entry.before },
        after: { ...entry.after }
      }))
    }
  }

  private static cloneJourneyEntries(
    entries: readonly JourneyHistoryEntry[]
  ): JourneyHistoryEntry[] {
    return entries.map((entry) => ({
      ...entry,
      expected: { ...entry.expected }
    }))
  }

  /** 校验轮换数据与当前记录逐行同构（身份 / 顺序一致），防止 Registry 接受错位轮换。 */
  private static isMatchingJourneyRotation(
    record: CanvasJourneyUnpinUndoRecord,
    rotation: JourneyHistoryRotation
  ): boolean {
    if (rotation.journeyEntries.length !== record.journeyEntries.length) return false
    return record.journeyEntries.every((entry, index) => {
      const next = rotation.journeyEntries[index]
      return (
        next !== undefined &&
        next.kind === entry.kind &&
        next.placementId === entry.placementId &&
        next.eventId === entry.eventId &&
        next.journeyId === entry.journeyId &&
        next.beforeManual === entry.beforeManual &&
        next.afterManual === entry.afterManual
      )
    })
  }

  getUndo(canvasId: string): CanvasUndoRecord | null {
    const record = this.undoByCanvas.get(canvasId)
    return record ? CanvasLayoutRegistry.snapshotRecord(record) : null
  }

  /** 仅返回仍可撤销（stage = did）的记录快照；undone 记录保留在槽内等待 Redo。 */
  getUndoable(canvasId: string): CanvasUndoRecord | null {
    const record = this.undoByCanvas.get(canvasId)
    return record && record.stage === 'did' ? CanvasLayoutRegistry.snapshotRecord(record) : null
  }

  /**
   * Undo 成功后的阶段翻转：did → undone，并签发新的 Redo Token。
   * 仅当记录存在、仍处于 did 且 token 精确匹配时生效；其余情况返回 null 且不改动记录，
   * 保证迟到的旧 Undo 请求无法破坏较新的有效记录。
   */
  markUndone(canvasId: string, undoToken: string): CanvasUndoRecord | null {
    const record = this.undoByCanvas.get(canvasId)
    if (!record || record.stage !== 'did' || record.undoToken !== undoToken) return null
    const updated: CanvasUndoRecord = {
      ...record,
      stage: 'undone',
      redoToken: randomUUID()
    }
    this.undoByCanvas.set(canvasId, updated)
    return updated
  }

  /** 仅返回可 Redo（stage = undone）的记录快照；did 阶段与其他 Canvas 的记录不可访问。 */
  getRedoable(canvasId: string): CanvasUndoRecord | null {
    const record = this.undoByCanvas.get(canvasId)
    return record && record.stage === 'undone' ? CanvasLayoutRegistry.snapshotRecord(record) : null
  }

  /**
   * Redo 成功后的阶段翻转：undone → did，签发新的 Undo Token 并清空 redoToken。
   * 仅当记录存在、仍处于 undone 且 redoToken 精确匹配时生效；其余情况返回 null
   * 且不改动记录，保证旧 Redo 请求无法操作或破坏较新的有效记录。
   */
  markRedone(canvasId: string, redoToken: string): CanvasUndoRecord | null {
    const record = this.undoByCanvas.get(canvasId)
    if (!record || record.stage !== 'undone' || record.redoToken !== redoToken) return null
    const updated: CanvasUndoRecord = {
      ...record,
      undoToken: randomUUID(),
      stage: 'did',
      redoToken: null
    }
    this.undoByCanvas.set(canvasId, updated)
    return updated
  }

  /**
   * Batch 6.3.2：Journey 记录 Undo 成功后的状态转换 + 基线轮换。
   * 仅当记录存在、`source === 'journey-unpin'`、仍处于 did 且 undoToken 精确匹配、
   * 轮换数据与当前记录逐行同构时生效；其余情况返回 null 且不改动记录。
   * 轮换的 `journeyEntries`（含最新 expected.updatedAt）与 `occupiedFingerprint`
   * 必须来自 Repository 事务成功返回的权威结果。
   */
  markJourneyUndone(
    canvasId: string,
    undoToken: string,
    rotation: JourneyHistoryRotation
  ): CanvasJourneyUnpinUndoRecord | null {
    const record = this.undoByCanvas.get(canvasId)
    if (
      !record ||
      record.source !== 'journey-unpin' ||
      record.stage !== 'did' ||
      record.undoToken !== undoToken ||
      !CanvasLayoutRegistry.isMatchingJourneyRotation(record, rotation)
    ) {
      return null
    }
    const updated: CanvasJourneyUnpinUndoRecord = {
      ...record,
      stage: 'undone',
      redoToken: randomUUID(),
      journeyEntries: CanvasLayoutRegistry.cloneJourneyEntries(rotation.journeyEntries),
      occupiedFingerprint: rotation.occupiedFingerprint
    }
    this.undoByCanvas.set(canvasId, updated)
    return CanvasLayoutRegistry.snapshotRecord(updated) as CanvasJourneyUnpinUndoRecord
  }

  /**
   * Batch 6.3.2：Journey 记录 Redo 成功后的状态转换 + 基线轮换。
   * 仅当记录存在、`source === 'journey-unpin'`、仍处于 undone 且 redoToken 精确匹配、
   * 轮换数据与当前记录逐行同构时生效；成功时签发新 undoToken、清空 redoToken、
   * stage 恢复 did。
   */
  markJourneyRedone(
    canvasId: string,
    redoToken: string,
    rotation: JourneyHistoryRotation
  ): CanvasJourneyUnpinUndoRecord | null {
    const record = this.undoByCanvas.get(canvasId)
    if (
      !record ||
      record.source !== 'journey-unpin' ||
      record.stage !== 'undone' ||
      record.redoToken !== redoToken ||
      !CanvasLayoutRegistry.isMatchingJourneyRotation(record, rotation)
    ) {
      return null
    }
    const updated: CanvasJourneyUnpinUndoRecord = {
      ...record,
      undoToken: randomUUID(),
      stage: 'did',
      redoToken: null,
      journeyEntries: CanvasLayoutRegistry.cloneJourneyEntries(rotation.journeyEntries),
      occupiedFingerprint: rotation.occupiedFingerprint
    }
    this.undoByCanvas.set(canvasId, updated)
    return CanvasLayoutRegistry.snapshotRecord(updated) as CanvasJourneyUnpinUndoRecord
  }

  /**
   * 失效记录的精确清理（Batch 5.7.3.2 补充约束 §4）：
   * 仅当 canvasId + stage + token 三重匹配时才删除记录——防止任何迟到请求
   * 在记录已被新操作覆盖后误清新历史。不匹配时返回 false 且不改动 Registry。
   */
  clearStaleRecord(canvasId: string, expected: { stage: CanvasUndoStage; token: string }): boolean {
    const record = this.undoByCanvas.get(canvasId)
    if (!record || record.stage !== expected.stage) return false
    const token = expected.stage === 'did' ? record.undoToken : record.redoToken
    if (token !== expected.token) return false
    this.undoByCanvas.delete(canvasId)
    return true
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
    // Journey 实际视觉占用：托盘 ∪ 超出托盘的可见 Event，折叠态仅托盘；
    // 与视口适配、canvasArrangeOccupiedFingerprint 共用同一 Geometry Domain。
    ...readJourneyGeometryBundle(db, canvasId).occupied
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
