import { and, eq } from 'drizzle-orm'
import type {
  Canvas,
  CanvasJourneyEventUnpinInput,
  CanvasJourneyEventUnpinResult,
  CanvasJourneyGroupUnpinResult,
  CanvasJourneyUnpinInput,
  CanvasJourneyUnpinRowSnapshot,
  CanvasNode,
  CanvasNodeDropApplied,
  CanvasNodeDropInput,
  CanvasNodeDropResult,
  CanvasNodeDropSnapshot,
  CanvasNodeDropStatus,
  CanvasNodeWithRecord,
  CanvasNote
} from '../../../shared/contracts'
import type {
  CanvasActivityEvent,
  CanvasActivityMove,
  CanvasActivityOperation,
  CanvasActivityTrigger
} from '../../../shared/contracts'
import { affectedNodeIdsOf } from '../../../shared/contracts'
import { intersects, nextNodeOrigin, type Rect } from '../../../shared/domain/placement'
import {
  CANVAS_DROP_AVOIDANCE_GAP,
  canvasDropAvoidanceLocalBounds,
  computeCanvasDropAvoidance,
  MAX_MOVED_NODES,
  MAX_SINGLE_NODE_SHIFT,
  type CanvasDropAvoidanceMove
} from '../../../shared/domain/canvas-drop-avoidance'
import { arrangeGroupsWithPinned, type ArrangeGroup } from '../../../shared/domain/canvas-arrange'
import {
  summaryOfCanvasLayoutPlan,
  validateCanvasLayoutPlan,
  type CanvasLayoutMode,
  type CanvasLayoutPlan,
  type CanvasLayoutRedoInput,
  type CanvasLayoutRedoResult,
  type CanvasLayoutStatusResult,
  type CanvasLayoutSummary
} from '../../../shared/domain/canvas-layout-plan'
import {
  buildCanvasLayoutPlan,
  CanvasLayoutRegistry,
  readCanvasArrangeSnapshot,
  type CanvasJourneyUnpinUndoRecord,
  type CanvasUndoEntry,
  type CanvasUndoRecord,
  type CanvasUndoSource,
  type CanvasUndoStage,
  type JourneyHistoryEntry,
  type JourneyHistoryRotation
} from './canvas-layout'
import { layoutJourneyEvents } from '../../../shared/domain/journey-layout'
import { baseJourneyGroupBox } from '../../../shared/domain/journey-placement-geometry'
import type { Db } from '../../database/client'
import {
  addNode,
  CanvasNodeMoveError,
  canvasArrangeOccupiedFingerprint,
  createCanvas,
  createNote,
  listCanvases,
  listNodes,
  listNotes,
  listStrokes,
  moveNodes,
  setAnnotation,
  updateNote,
  type CanvasNodeMove
} from '../../database/repositories/canvas'
import { canonicalPair, linkNodes, listEdges, unlinkNodes } from '../../database/repositories/canvas-edge'
import {
  applyJourneyManualSnapshot,
  getGroupPlacement,
  isJourneyGroupAutoMovable,
  listPlacements,
  moveJourneyEvent,
  moveJourneyGroupWithEvents,
  placeJourney,
  readJourneyGeometryBundle,
  readPlacementBundle,
  removeJourneyFromCanvas as removeJourneyFromCanvasRow,
  setJourneyCollapsed,
  unpinJourney,
  unpinJourneyEvent,
  type JourneyManualSnapshotInput,
  type JourneyManualSnapshotResult,
  type JourneyPlacement,
  type JourneyPlacementCas,
  type JourneyPlacementExpected
} from '../../database/repositories/canvas-journey'
import {
  selectEdges,
  selectEvents,
  selectJourney,
  type AgentJourney,
  type AgentJourneyEdge,
  type AgentJourneyEvent
} from '../../database/repositories/agent-journeys'
import { listLinksForJourney } from '../../database/repositories/agent-journey-supplements'
import { parseJourneyMetadataJson } from '../../../shared/contracts/entities/agent-journey'
import { canvasNodes, canvasNotes, canvases, records } from '../../database/schema'
import type { ApplicationEvents } from '../events/application-events'
import type { CanvasActivityPublisher } from '../events/canvas-activity-hub'
import { ApplicationError } from '../errors'

/**
 * 画布的业务入口：读取 + 受控写入（创建画布 / 添加记录节点 / 便签增改 /
 * 节点备注）。摆放位置由 `nextNodeOrigin` 计算——AI 永远不接触屏幕坐标。
 *
 * 删除类操作（画布、节点、便签）V1 不开放。
 *
 * Canvas Activity（Phase 1）：写方法接受可选的 `trigger`（由 MCP Handler
 * 在**认证之后**传入的常量）。提供时，方法在**数据库写入成功之后**发布
 * 类型安全的操作事件（经 ApplicationEvents 同款纪律的 publisher）；
 * 不提供（或 no-op）则不发。手动用户操作走 IPC 直连 Repository，
 * 不经过本类——天然不会被标记成 AI 操作。
 */

const NOTE_WIDTH = 220
const NOTE_HEIGHT = 180
/** Drop operationId 进程内去重：有界容量 + TTL，不跨进程重启持久化。 */
const DROP_OPERATION_TTL_MS = 120_000
const DROP_OPERATION_MAX = 256
/**
 * IEEE-754 安全整数边界：超过此量级 `rect.x + width + gap` 会丢失 gap 精度，
 * 可能使 `placement.intersects` 误判为 clear。这不是新的画布坐标限制，
 * 而是纯数值精度防护，与既有 `z.number().finite()` 契约叠加。
 */
const MAX_SAFE_DROP_COORD = Number.MAX_SAFE_INTEGER

export class CanvasService {
  /** 主进程会话内登记：单画布单待确认计划 + 单步撤销，不持久化、无 Migration 28。 */
  private readonly layoutRegistry: CanvasLayoutRegistry
  /** 进程内 Drop operationId 去重（有界 + 过期）：不宣称跨进程重启 exactly-once。 */
  private readonly dropOperations = new Map<
    string,
    { fingerprint: string; result: CanvasNodeDropResult; at: number }
  >()

  constructor(
    private readonly db: Db,
    private readonly deviceId: string,
    private readonly events: ApplicationEvents,
    private readonly activity?: CanvasActivityPublisher,
    private readonly now: () => number = Date.now
  ) {
    this.layoutRegistry = new CanvasLayoutRegistry(now)
  }

  /** 数据库提交成功后发布事件；未注入 publisher（旧构造 / 测试）时静默跳过。 */
  private publishActivity(
    trigger: CanvasActivityTrigger | undefined,
    canvasId: string,
    operation: CanvasActivityOperation
  ): void {
    if (!trigger || !this.activity) return
    const event: CanvasActivityEvent = {
      eventId: crypto.randomUUID(),
      canvasId,
      source: trigger.source,
      operation,
      timestamp: Date.now(),
      affectedNodeIds: affectedNodeIdsOf(operation)
    }
    this.activity.publish(event)
  }

  /** 记录标题（node_added 的展示字段；截断到契约上限）。 */
  private recordTitle(recordId: string): string {
    const row = this.db.select({ title: records.title }).from(records).where(eq(records.id, recordId)).get()
    return (row?.title ?? '').slice(0, 200)
  }

  listForMcp() {
    const items = listCanvases(this.db).map((canvas) => ({
      ...canvasDto(canvas),
      node_count: listNodes(this.db, canvas.id).length,
      note_count: listNotes(this.db, canvas.id).length
    }))
    return { items }
  }

  getForMcp(canvasId: string) {
    const canvas = requireCanvas(this.db, canvasId)
    const nodes = listNodes(this.db, canvasId)
    const notes = listNotes(this.db, canvasId)
    // 笔迹只给元数据：点集是渲染细节，AI 不需要，也不该承担响应体成本。
    const strokes = listStrokes(this.db, canvasId).map((stroke) => ({
      id: stroke.id,
      color: stroke.color,
      width: stroke.width,
      point_count: Math.floor(stroke.points.length / 2),
      z_index: stroke.zIndex
    }))
    return {
      canvas: canvasDto(canvas),
      nodes: nodes.map(nodeDto),
      notes: notes.map(noteDto),
      edges: listEdges(this.db, canvasId).map(edgeDto),
      strokes
    }
  }

  createForMcp(input: { name: string; note?: string }) {
    const canvas = createCanvas(this.db, this.deviceId, input.name.trim(), input.note ?? '')
    this.events.emit('canvas')
    return canvasDto(canvas)
  }

  addRecordForMcp(
    input: { canvasId: string; recordId: string; annotation?: string },
    trigger?: CanvasActivityTrigger
  ) {
    requireCanvas(this.db, input.canvasId)
    requireRecord(this.db, input.recordId)

    const existing = this.db
      .select()
      .from(canvasNodes)
      .where(and(eq(canvasNodes.canvasId, input.canvasId), eq(canvasNodes.recordId, input.recordId)))
      .get()

    if (existing) {
      // no-op 路径：节点已存在且备注没变 → 不发事件（幂等重放不重复触发动画）
      if (input.annotation !== undefined && input.annotation !== existing.annotation) {
        setAnnotation(this.db, this.deviceId, existing.id, input.annotation)
      }
      const annotationChanged = input.annotation !== undefined && input.annotation !== existing.annotation
      const node = this.db.select().from(canvasNodes).where(eq(canvasNodes.id, existing.id)).get()!
      if (annotationChanged) {
        this.events.emit('canvas')
        this.publishActivity(trigger, input.canvasId, {
          kind: 'node_annotated',
          nodeId: existing.id
        })
      }
      return { node: nodeDto(nodeFromRow(node)), created: false }
    }

    const node = addNode(this.db, this.deviceId, input.canvasId, input.recordId)
    if (input.annotation !== undefined && input.annotation.trim()) {
      setAnnotation(this.db, this.deviceId, node.id, input.annotation)
    }
    const latest = this.db.select().from(canvasNodes).where(eq(canvasNodes.id, node.id)).get()!
    this.events.emit('canvas')
    this.publishActivity(trigger, input.canvasId, {
      kind: 'node_added',
      nodeId: node.id,
      recordId: input.recordId,
      title: this.recordTitle(input.recordId),
      x: latest.positionX,
      y: latest.positionY
    })
    return { node: nodeDto(nodeFromRow(latest)), created: true }
  }

  createNoteForMcp(
    input: { canvasId: string; title: string; body: string; color?: string },
    trigger?: CanvasActivityTrigger
  ) {
    requireCanvas(this.db, input.canvasId)
    const occupied = listNotes(this.db, input.canvasId).map((note) => ({
      x: note.positionX,
      y: note.positionY,
      width: note.width,
      height: note.height
    }))
    const origin = nextNodeOrigin({ occupied, width: NOTE_WIDTH, height: NOTE_HEIGHT })
    const note = createNote(this.db, this.deviceId, {
      canvasId: input.canvasId,
      positionX: origin.x,
      positionY: origin.y,
      title: input.title.trim(),
      body: input.body,
      color: input.color
    })
    this.events.emit('canvas')
    this.publishActivity(trigger, input.canvasId, {
      kind: 'note_created',
      noteId: note.id,
      title: note.title.slice(0, 200),
      x: note.positionX,
      y: note.positionY
    })
    return noteDto(note)
  }

  updateNoteForMcp(input: {
    noteId: string
    expectedUpdatedAt: number
    title?: string
    body?: string
    color?: string
  }) {
    const current = this.db.select().from(canvasNotes).where(eq(canvasNotes.id, input.noteId)).get()
    if (!current) throw new ApplicationError('NOT_FOUND', `note ${input.noteId} not found`)
    if (current.updatedAt !== input.expectedUpdatedAt) {
      throw new ApplicationError(
        'STALE_RECORD',
        `note changed since ${input.expectedUpdatedAt} (now ${current.updatedAt}); re-read and retry`
      )
    }
    const merged: CanvasNote = {
      id: current.id,
      canvasID: current.canvasId,
      title: input.title !== undefined ? input.title.trim() : current.title,
      body: input.body !== undefined ? input.body : current.body,
      color: input.color !== undefined ? input.color : current.color,
      positionX: current.positionX,
      positionY: current.positionY,
      width: current.width,
      height: current.height,
      createdAt: current.createdAt,
      updatedAt: current.updatedAt
    }
    const updated = updateNote(this.db, this.deviceId, merged)
    this.events.emit('canvas')
    return noteDto(updated)
  }

  annotateNodeForMcp(
    input: { nodeId: string; annotation: string },
    trigger?: CanvasActivityTrigger
  ) {
    const node = this.db.select().from(canvasNodes).where(eq(canvasNodes.id, input.nodeId)).get()
    if (!node) throw new ApplicationError('NOT_FOUND', `canvas node ${input.nodeId} not found`)
    // 备注相同 = no-op：不发生 Activity（写入路径保持既有行为不变）
    const changed = node.annotation !== input.annotation
    setAnnotation(this.db, this.deviceId, input.nodeId, input.annotation)
    const latest = this.db.select().from(canvasNodes).where(eq(canvasNodes.id, input.nodeId)).get()!
    this.events.emit('canvas')
    if (changed) {
      this.publishActivity(trigger, node.canvasId, { kind: 'node_annotated', nodeId: input.nodeId })
    }
    return nodeDto(nodeFromRow(latest))
  }

  /** 两个节点间建边（幂等：同一对节点重复建只返回首条）。 */
  linkNodesForMcp(
    input: {
      canvasId: string
      fromNodeId: string
      toNodeId: string
      relationshipType?: string
    },
    trigger?: CanvasActivityTrigger
  ) {
    requireCanvas(this.db, input.canvasId)
    try {
      const result = linkNodes(
        this.db,
        this.deviceId,
        input.canvasId,
        input.fromNodeId,
        input.toNodeId,
        input.relationshipType ?? 'related'
      )
      if (result.created) {
        this.events.emit('canvas')
        // 只有真正新建才发事件：重复请求返回首条边但不重复触发动画
        this.publishActivity(trigger, input.canvasId, {
          kind: 'edge_created',
          edgeId: result.edge.id,
          fromNodeId: result.edge.fromNodeID,
          toNodeId: result.edge.toNodeID,
          relationshipType: result.edge.relationshipType
        })
      }
      return { ...edgeDto(result.edge), created: result.created }
    } catch (cause) {
      throw new ApplicationError('VALIDATION_ERROR', (cause as Error).message)
    }
  }

  /** 解边（幂等：不存在也返回 removed=false）。 */
  unlinkNodesForMcp(
    input: { canvasId: string; fromNodeId: string; toNodeId: string },
    trigger?: CanvasActivityTrigger
  ) {
    requireCanvas(this.db, input.canvasId)
    try {
      // 事件要带被删边的真实数据（id + 规范化端点）：解链前查一次既有边。
      // repo 的 unlinkNodes 返回 { removed }——保持其形状不变，不为此改契约。
      const pair = canonicalPair(input.fromNodeId, input.toNodeId)
      const existing = listEdges(this.db, input.canvasId).find(
        (edge) => edge.fromNodeID === pair.from && edge.toNodeID === pair.to
      )
      const result = unlinkNodes(
        this.db,
        this.deviceId,
        input.canvasId,
        input.fromNodeId,
        input.toNodeId
      )
      if (result.removed) {
        this.events.emit('canvas')
        // 不存在的关系删除（removed=false）不发成功事件
        if (existing) {
          this.publishActivity(trigger, input.canvasId, {
            kind: 'edge_removed',
            edgeId: existing.id,
            fromNodeId: existing.fromNodeID,
            toNodeId: existing.toNodeID
          })
        }
      }
      return result
    } catch (cause) {
      throw new ApplicationError('VALIDATION_ERROR', (cause as Error).message)
    }
  }

  /**
   * 按分组方案重排画布上的普通节点：组内聚簇网格、组间垂直成带。
   * AI 只给「哪些记录是一组」，坐标由 `arrangeGroupsWithPinned` 纯函数计算。
   * 未入组的节点与便签保持原位（布局会避让它们）。
   *
   * Phase 3 Batch 3 / C4：`is_position_manual=1` 的节点默认跳过且以真实矩形作为静态
   * 障碍物参与避让（`skipped_pinned`）；只有 `overridePinned=true` 显式授权时才解除
   * 固定（`unpinned_node_ids`），并与坐标写入同事务提交。
   */
  arrangeNodesForMcp(
    input: { canvasId: string; groups: ArrangeGroup[]; overridePinned?: boolean },
    trigger?: CanvasActivityTrigger
  ) {
    requireCanvas(this.db, input.canvasId)
    const overridePinned = input.overridePinned === true
    const nodes = listNodes(this.db, input.canvasId)
    // before 状态来自数据库读取（不是 AI 或 Renderer 猜的）
    const beforeById = new Map(
      nodes.map((node) => [
        node.id,
        {
          x: node.positionX,
          y: node.positionY,
          width: node.width,
          height: node.height,
          isPositionManual: node.isPositionManual
        }
      ])
    )
    // MCP 与 Desktop LayoutPlan 共用同一份 occupied 口径（含真实 Journey 视觉占用）。
    const occupied: Rect[] = readCanvasArrangeSnapshot(this.db, input.canvasId).occupied
    const plan = arrangeGroupsWithPinned({
      nodes: nodes.map((node) => ({
        id: node.id,
        recordId: node.recordID,
        width: node.width,
        height: node.height,
        positionX: node.positionX,
        positionY: node.positionY
      })),
      groups: input.groups,
      occupied,
      pinnedIds: nodes.filter((node) => node.isPositionManual).map((node) => node.id),
      overridePinned
    })
    if (plan.layoutError) {
      throw new ApplicationError('VALIDATION_ERROR', plan.layoutError)
    }
    const results = plan.results
    const skippedPinned = plan.skippedPinnedIds.length
    if (results.length === 0) {
      return {
        moved: 0,
        nodes: [],
        skipped_pinned: skippedPinned,
        unpinned_node_ids: []
      }
    }
    const unpinnedNodeIds = overridePinned
      ? results
          .filter((item) => beforeById.get(item.id)?.isPositionManual)
          .map((item) => item.id)
      : []
    const updates = results.map((item) => {
      const before = beforeById.get(item.id)
      if (!before) {
        throw new Error(`canvas node missing before arrange: ${item.id}`)
      }
      return {
        id: item.id,
        positionX: item.x,
        positionY: item.y,
        expectedPositionX: before.x,
        expectedPositionY: before.y,
        expectedIsPositionManual: before.isPositionManual,
        expectedWidth: before.width,
        expectedHeight: before.height,
        clearManual: before.isPositionManual
      }
    })
    const expectedOccupiedFingerprint = canvasArrangeOccupiedFingerprint(
      this.db,
      input.canvasId,
      results.map((item) => item.id)
    )
    try {
      moveNodes(this.db, this.deviceId, input.canvasId, updates, expectedOccupiedFingerprint)
    } catch (cause) {
      throw new ApplicationError('STALE_RECORD', `canvas arrange rejected: ${(cause as Error).message}`)
    }
    // 只有真实发生位移的节点才进事件；布局结果与原位重合的节点不发
    const moves: CanvasActivityMove[] = []
    for (const item of results) {
      const before = beforeById.get(item.id)
      if (before && (before.x !== item.x || before.y !== item.y)) {
        moves.push({ nodeId: item.id, fromX: before.x, fromY: before.y, toX: item.x, toY: item.y })
      }
    }
    if (results.length > 0) this.events.emit('canvas')
    if (moves.length > 0) {
      this.publishActivity(trigger, input.canvasId, { kind: 'nodes_arranged', moves })
    }
    return {
      moved: results.length,
      nodes: results.map((item) => ({ node_id: item.id, position_x: item.x, position_y: item.y })),
      skipped_pinned: skippedPinned,
      unpinned_node_ids: unpinnedNodeIds
    }
  }

  // ================================================================
  // Phase 3 Batch 4：LayoutPlan / Auto Arrange / 二次确认 / 会话撤销
  //
  // 规划只读、执行原子、撤销按 after 状态 CAS；与 MCP Arrange 共用
  // `arrangeGroupsWithPinned` + `canvasArrangeOccupiedFingerprint` + `moveNodes`。
  // ================================================================

  /** HUD 轻量状态查询：是否可撤销/可重做、可恢复的 token、是否有待确认计划。 */
  getCanvasLayoutStatus(canvasId: string): CanvasLayoutStatusResult {
    requireCanvas(this.db, canvasId)
    const undoable = this.layoutRegistry.getUndoable(canvasId)
    const redoable = this.layoutRegistry.getRedoable(canvasId)
    return {
      canUndo: undoable !== null,
      undoToken: undoable?.undoToken ?? null,
      canRedo: redoable !== null,
      redoToken: redoable?.redoToken ?? null,
      pendingPlan: this.layoutRegistry.hasPendingPlan(canvasId)
    }
  }

  /** 删除画布 / 数据清空时清理会话内计划与撤销槽。 */
  forgetCanvasLayout(canvasId: string): void {
    this.layoutRegistry.clearCanvas(canvasId)
  }

  /** 取消确认弹窗：只清除主进程对应 planId，不改数据库、不影响已有 Undo。 */
  cancelCanvasLayoutPlan(input: { canvasId: string; planId: string }): {
    cancelled: boolean
    canUndo: boolean
    undoToken: string | null
  } {
    requireCanvas(this.db, input.canvasId)
    const cancelled = this.layoutRegistry.cancelPlan(input.canvasId, input.planId)
    const undo = this.layoutRegistry.getUndoable(input.canvasId)
    return { cancelled, canUndo: undo !== null, undoToken: undo?.undoToken ?? null }
  }

  /**
   * 只读预览：生成 LayoutPlan 并登记单次 planId，绝不写任何数据库行。
   * `overridePinned` 默认 false；true 只能由用户额外确认后显式传入。
   */
  previewCanvasLayout(input: {
    canvasId: string
    mode: CanvasLayoutMode
    overridePinned?: boolean
  }): CanvasLayoutSummary {
    requireCanvas(this.db, input.canvasId)
    const overridePinned = input.overridePinned === true
    const snapshot = readCanvasArrangeSnapshot(this.db, input.canvasId)
    const plan = buildCanvasLayoutPlan({
      db: this.db,
      canvasId: input.canvasId,
      mode: input.mode,
      overridePinned,
      snapshot
    })
    if (!plan.layoutError) this.layoutRegistry.savePlan(plan)
    return summaryOfCanvasLayoutPlan({
      ...plan,
      canUndo: this.layoutRegistry.getUndoable(input.canvasId) !== null
    })
  }

  /**
   * 确认执行：只接受主进程登记的 planId，不重算、不扩大/缩小范围。
   * 复核 digest、Canvas 归属、pinned 政策、静态障碍指纹与行级 CAS；
   * 任一失败整事务回滚、删除旧 token，返回 STALE_PLAN 让 UI 重新预览。
   */
  applyCanvasLayout(input: { canvasId: string; planId: string }): {
    planId: string
    applied: number
    changed: number
    changedIds: string[]
    unpinnedNodeIds: string[]
    moves: CanvasActivityMove[]
    undoToken: string | null
    canUndo: boolean
  } {
    requireCanvas(this.db, input.canvasId)
    const plan = this.layoutRegistry.consumePlan(input.canvasId, input.planId)
    if (!plan) {
      throw new ApplicationError(
        'STALE_RECORD',
        'PLAN_EXPIRED: layout plan expired or replaced; regenerate preview'
      )
    }
    const movedIds = plan.moves.map((move) => move.nodeId)
    const snapshot = readCanvasArrangeSnapshot(this.db, input.canvasId)
    const currentFingerprint = canvasArrangeOccupiedFingerprint(this.db, input.canvasId, movedIds)
    const movedSet = new Set(movedIds)
    const staticRects: Rect[] = [
      ...snapshot.occupied,
      ...snapshot.nodes
        .filter((node) => !movedSet.has(node.id))
        .map((node) => ({
          x: node.positionX,
          y: node.positionY,
          width: node.width,
          height: node.height
        }))
    ]
    const validationError = validateCanvasLayoutPlan(plan, {
      canvasId: input.canvasId,
      nodeCanvasById: new Map(snapshot.nodes.map((node) => [node.id, node.canvasID])),
      staticRects,
      occupiedFingerprint: currentFingerprint
    })
    if (validationError) {
      throw new ApplicationError('STALE_RECORD', `STALE_PLAN: ${validationError}`)
    }

    const allMoves: CanvasNodeMove[] = plan.moves.map((move) => ({
      id: move.nodeId,
      positionX: move.after.positionX,
      positionY: move.after.positionY,
      expectedPositionX: move.before.positionX,
      expectedPositionY: move.before.positionY,
      expectedIsPositionManual: move.before.isPositionManual,
      expectedWidth: move.expectedWidth,
      expectedHeight: move.expectedHeight,
      clearManual: move.before.isPositionManual
    }))
    const updates = allMoves.filter(
      (move) =>
        move.expectedPositionX !== move.positionX ||
        move.expectedPositionY !== move.positionY ||
        // 显式解除固定时，即使目标坐标与当前相同也必须落库清除 manual。
        move.clearManual
    )
    try {
      moveNodes(this.db, this.deviceId, input.canvasId, updates, plan.occupiedFingerprint, {
        verifyMoves: allMoves
      })
    } catch (cause) {
      // token 已消费：旧计划不可重放，UI 必须重新预览。
      throw new ApplicationError(
        'STALE_RECORD',
        `STALE_PLAN: ${(cause as Error).message}`
      )
    }

    const moved: CanvasActivityMove[] = []
    const unpinnedNodeIds = updates.filter((update) => update.clearManual).map((update) => update.id)
    for (const update of updates) {
      if (update.expectedPositionX !== update.positionX || update.expectedPositionY !== update.positionY) {
        moved.push({
          nodeId: update.id,
          fromX: update.expectedPositionX,
          fromY: update.expectedPositionY,
          toX: update.positionX,
          toY: update.positionY
        })
      }
    }
    if (updates.length === 0) {
      // 无变化计划不写库，也不得覆盖此前已存在的有效 Undo 记录。
      const undo = this.layoutRegistry.getUndoable(input.canvasId)
      return {
        planId: plan.planId,
        applied: 0,
        changed: 0,
        changedIds: [],
        unpinnedNodeIds: [],
        moves: [],
        undoToken: undo?.undoToken ?? null,
        canUndo: undo !== null
      }
    }
    // 撤销快照覆盖全部计划节点（含坐标未变的节点），保证 Undo 的 CAS 与
    // 静态障碍指纹排除集与本次提交完全一致。
    const entries: CanvasUndoEntry[] = allMoves.map((move) => ({
      id: move.id,
      before: {
        positionX: move.expectedPositionX,
        positionY: move.expectedPositionY,
        isPositionManual: move.expectedIsPositionManual ?? false
      },
      after: {
        positionX: move.positionX,
        positionY: move.positionY,
        isPositionManual: false
      },
      expectedWidth: move.expectedWidth ?? 0,
      expectedHeight: move.expectedHeight ?? 0
    }))
    const undoRecord: CanvasUndoRecord = {
      undoToken: crypto.randomUUID(),
      redoToken: null,
      canvasId: input.canvasId,
      source: 'layout-plan' satisfies CanvasUndoSource,
      stage: 'did' satisfies CanvasUndoStage,
      sourcePlanId: plan.planId,
      sourceOperationId: null,
      occupiedFingerprint: plan.occupiedFingerprint,
      entries
    }
    this.layoutRegistry.setUndo(undoRecord)
    this.events.emit('canvas')
    return {
      planId: plan.planId,
      applied: updates.length,
      changed: moved.length,
      changedIds: moved.map((item) => item.nodeId),
      unpinnedNodeIds,
      moves: moved,
      undoToken: undoRecord.undoToken,
      canUndo: true
    }
  }

  /**
   * 一步会话撤销：按记录 `source` 分派到节点历史（layout-plan / drop-avoidance）
   * 或 Journey Manual Unpin 历史（Batch 6.3.2）。两类记录共用同一单槽与 token /
   * stage 状态机，但执行路径完全独立：Journey 记录绝不进入 `moveNodes`。
   *
   * 节点分支保持不变：按本次成功提交的 after 状态 CAS 恢复 before 坐标与 manual，
   * 任一受影响行或静态障碍已变化 → 整批回滚、清除这条失效记录、不产生部分结果；
   * 成功后记录翻转为 undone 并签发 Redo Token。
   */
  undoCanvasLayout(input: { canvasId: string; undoToken: string }): {
    undone: number
    changedIds: string[]
    canUndo: boolean
  } {
    requireCanvas(this.db, input.canvasId)
    const record = this.layoutRegistry.getUndo(input.canvasId)
    if (!record || record.stage !== 'did' || record.undoToken !== input.undoToken) {
      // token 不匹配 / 已撤销的记录：不清除——保护可能存在的更新有效记录（含 undone Redo 槽）。
      throw new ApplicationError('STALE_RECORD', 'STALE_UNDO: no active undo record')
    }
    if (record.source === 'journey-unpin') {
      return this.undoJourneyManualUnpin(record)
    }
    if (record.entries.length === 0) {
      throw new ApplicationError('STALE_RECORD', 'STALE_UNDO: no active undo record')
    }
    const nodes = listNodes(this.db, input.canvasId)
    const byId = new Map(nodes.map((node) => [node.id, node]))
    const verifyMoves: CanvasNodeMove[] = []
    for (const entry of record.entries) {
      const row = byId.get(entry.id)
      if (!row || row.canvasID !== input.canvasId) {
        // 三重精确匹配（canvasId + stage + token）：只清除当前已验证的失效记录。
        this.layoutRegistry.clearStaleRecord(input.canvasId, { stage: 'did', token: record.undoToken })
        throw new ApplicationError('STALE_RECORD', 'STALE_UNDO: canvas node missing')
      }
      verifyMoves.push({
        id: entry.id,
        positionX: entry.before.positionX,
        positionY: entry.before.positionY,
        expectedPositionX: entry.after.positionX,
        expectedPositionY: entry.after.positionY,
        expectedIsPositionManual: entry.after.isPositionManual,
        // 必须使用提交时快照的历史宽高，不能读取当前值；否则无法检测后续尺寸变更。
        expectedWidth: entry.expectedWidth,
        expectedHeight: entry.expectedHeight,
        targetIsPositionManual: entry.before.isPositionManual
      })
    }
    // 仅恢复本次真正修改过的行；未变化的计划项仍参与 CAS 与指纹排除集校验。
    const restoreUpdates = verifyMoves.filter(
      (move) =>
        move.expectedPositionX !== move.positionX ||
        move.expectedPositionY !== move.positionY ||
        (move.targetIsPositionManual ?? false) !== (move.expectedIsPositionManual ?? false)
    )
    try {
      moveNodes(this.db, this.deviceId, input.canvasId, restoreUpdates, record.occupiedFingerprint, {
        verifyMoves
      })
    } catch (cause) {
      this.layoutRegistry.clearStaleRecord(input.canvasId, { stage: 'did', token: record.undoToken })
      throw new ApplicationError('STALE_RECORD', `STALE_UNDO: ${(cause as Error).message}`)
    }
    // did → undone：保留 entries / fingerprint，签发 Redo Token；本批次不暴露 Redo IPC。
    this.layoutRegistry.markUndone(input.canvasId, record.undoToken)
    this.events.emit('canvas')
    return {
      undone: restoreUpdates.length,
      changedIds: restoreUpdates.map((update) => update.id),
      canUndo: false
    }
  }

  /**
   * 一步会话重做（Batch 5.7.3.2，layout-plan / drop-avoidance 共用）：
   * 以 Registry 保存的原始 `after` 快照为唯一目标（expected = before / target = after），
   * 绝不重新运行布局或避让算法。全部 entries 参与 verifyMoves（CAS + 指纹排除集），
   * 仅真实差异行提交写库。事务成功后 markRedone 翻转 stage 并签发新 Undo Token。
   *
   * 同步性说明：requireCanvas / Registry 读取 / moveNodes / markRedone 全部为同步
   * better-sqlite3 调用，无任何 await 交错窗口；getRedoable 与 markRedone 之间
   * 不可能插入其他 handler 回合，Token 精确匹配从结构上排除「库已写、Registry
   * 未翻转」的不一致。
   */
  redoCanvasOperation(input: CanvasLayoutRedoInput): CanvasLayoutRedoResult {
    requireCanvas(this.db, input.canvasId)
    const record = this.layoutRegistry.getRedoable(input.canvasId)
    if (!record || record.redoToken !== input.redoToken) {
      // Token 不匹配 / 无可重做记录：不清除——保护可能存在的更新有效记录。
      return {
        status: 'stale_redo',
        canvasId: input.canvasId,
        undoToken: null,
        redone: 0,
        changedIds: []
      }
    }
    if (record.source === 'journey-unpin') {
      return this.redoJourneyManualUnpin(record, input.redoToken)
    }
    if (record.entries.length === 0) {
      return {
        status: 'stale_redo',
        canvasId: input.canvasId,
        undoToken: null,
        redone: 0,
        changedIds: []
      }
    }
    const nodes = listNodes(this.db, input.canvasId)
    const byId = new Map(nodes.map((node) => [node.id, node]))
    const verifyMoves: CanvasNodeMove[] = []
    for (const entry of record.entries) {
      const row = byId.get(entry.id)
      if (!row || row.canvasID !== input.canvasId) {
        // 受影响节点缺失：三重精确匹配清理，整组零写入。
        this.layoutRegistry.clearStaleRecord(input.canvasId, { stage: 'undone', token: record.redoToken })
        return {
          status: 'node_missing',
          canvasId: input.canvasId,
          undoToken: null,
          redone: 0,
          changedIds: []
        }
      }
      verifyMoves.push({
        id: entry.id,
        positionX: entry.after.positionX,
        positionY: entry.after.positionY,
        expectedPositionX: entry.before.positionX,
        expectedPositionY: entry.before.positionY,
        expectedIsPositionManual: entry.before.isPositionManual,
        // 历史宽高仅作 CAS 基线，Redo 不恢复 width / height。
        expectedWidth: entry.expectedWidth,
        expectedHeight: entry.expectedHeight,
        targetIsPositionManual: entry.after.isPositionManual
      })
    }
    // 仅提交 before → after 存在真实差异的行，避免为无变化行重复写 change_log。
    const redoUpdates = verifyMoves.filter(
      (move) =>
        move.expectedPositionX !== move.positionX ||
        move.expectedPositionY !== move.positionY ||
        (move.targetIsPositionManual ?? false) !== (move.expectedIsPositionManual ?? false)
    )
    try {
      moveNodes(this.db, this.deviceId, input.canvasId, redoUpdates, record.occupiedFingerprint, {
        verifyMoves
      })
    } catch (cause) {
      if (cause instanceof CanvasNodeMoveError && cause.code !== 'INVALID_MOVE') {
        // 确定的数据冲突（CAS / 指纹 / 缺失）：整组已回滚，三重精确匹配清除失效记录。
        this.layoutRegistry.clearStaleRecord(input.canvasId, { stage: 'undone', token: record.redoToken })
        return {
          status: cause.code === 'NODE_MISSING' ? 'node_missing' : 'stale_redo',
          canvasId: input.canvasId,
          undoToken: null,
          redone: 0,
          changedIds: []
        }
      }
      // INVALID_MOVE（编程性错误）与其他数据库异常：事务已回滚、stage 未变、
      // 不生成 Token、不清除可能仍有效的记录——不把一切异常都伪装成 stale_redo。
      throw cause
    }
    const redone = this.layoutRegistry.markRedone(input.canvasId, input.redoToken)
    if (!redone) {
      // 结构上不可达（同步执行 + 入口已验证 Token）；一旦发生必须显式暴露，
      // 不得静默返回成功或 stale_redo 掩盖「库已写、Registry 未翻转」。
      throw new ApplicationError(
        'STALE_RECORD',
        'REDO_REGISTRY_MISMATCH: database committed but registry transition failed'
      )
    }
    this.events.emit('canvas')
    return {
      status: 'applied',
      canvasId: input.canvasId,
      undoToken: redone.undoToken,
      redone: redoUpdates.length,
      changedIds: redoUpdates.map((update) => update.id)
    }
  }

  /**
   * Batch 6.3.2：Journey Manual Unpin 历史 Undo（`source === 'journey-unpin'` 专用分支）。
   *
   * 顺序：构造完整 Snapshot（目标 manual = beforeManual，expected / 指纹取记录当前值）
   * → `applyJourneyManualSnapshot` 单事务校验并写入 → Repository 已提交 → Registry
   * 轮换 expected / occupiedFingerprint / token → emit('canvas')。
   * 逻辑 STALE（含 placement 缺失）→ 三重匹配清槽后抛 `STALE_UNDO`；
   * 普通数据库异常（SQLite 驱动错误 / 事务回滚）→ 不清槽、不轮换、不 emit、原样抛出。
   */
  private undoJourneyManualUnpin(record: CanvasJourneyUnpinUndoRecord): {
    undone: number
    changedIds: string[]
    canUndo: boolean
  } {
    const canvasId = record.canvasId
    const throwStale = (detail: string): never => {
      this.layoutRegistry.clearStaleRecord(canvasId, { stage: 'did', token: record.undoToken })
      throw new ApplicationError('STALE_RECORD', `STALE_UNDO: ${detail}`)
    }
    const snapshotInput = buildJourneyManualSnapshotInput(record, 'undo', this.now())
    if (snapshotInput === null) throwStale('invalid journey history record')
    let result: JourneyManualSnapshotResult | null
    try {
      result = applyJourneyManualSnapshot(this.db, snapshotInput!)
    } catch (cause) {
      if (isJourneyManualSnapshotStale(cause)) throwStale(cause.message)
      throw cause
    }
    if (!result) throwStale('journey placement missing')
    const rotation = rotateJourneyHistory(record, result!)
    if (!rotation) {
      throw new ApplicationError(
        'STALE_RECORD',
        'UNDO_REGISTRY_MISMATCH: repository rows do not match journey history'
      )
    }
    const updated = this.layoutRegistry.markJourneyUndone(canvasId, record.undoToken, rotation)
    if (!updated) {
      // 结构上不可达（同步执行 + 入口已验证 token/stage/source）；一旦发生必须显式暴露，
      // 不得静默返回成功或掩盖「库已写、Registry 未翻转」。
      throw new ApplicationError(
        'STALE_RECORD',
        'UNDO_REGISTRY_MISMATCH: database committed but registry transition failed'
      )
    }
    this.events.emit('canvas')
    const changed = result!.rows.filter((row) => row.changed)
    return {
      undone: changed.length,
      changedIds: changed.map((row) => row.placementId),
      canUndo: false
    }
  }

  /**
   * Batch 6.3.2：Journey Manual Unpin 历史 Redo（`source === 'journey-unpin'` 专用分支）。
   *
   * 目标 manual = afterManual，expected / 指纹取记录当前轮换后的基线。
   * 逻辑 STALE / placement 缺失 → 三重匹配清槽并返回 `stale_redo`（不新增 IPC 状态值）；
   * 普通数据库异常 → 不清槽、不轮换、不 emit、原样抛出。
   */
  private redoJourneyManualUnpin(
    record: CanvasJourneyUnpinUndoRecord,
    redoToken: string
  ): CanvasLayoutRedoResult {
    const canvasId = record.canvasId
    const staleResult = (): CanvasLayoutRedoResult => {
      this.layoutRegistry.clearStaleRecord(canvasId, { stage: 'undone', token: redoToken })
      return { status: 'stale_redo', canvasId, undoToken: null, redone: 0, changedIds: [] }
    }
    const snapshotInput = buildJourneyManualSnapshotInput(record, 'redo', this.now())
    if (snapshotInput === null) return staleResult()
    let result: JourneyManualSnapshotResult | null
    try {
      result = applyJourneyManualSnapshot(this.db, snapshotInput)
    } catch (cause) {
      if (isJourneyManualSnapshotStale(cause)) return staleResult()
      throw cause
    }
    if (!result) return staleResult()
    const rotation = rotateJourneyHistory(record, result)
    if (!rotation) {
      throw new ApplicationError(
        'STALE_RECORD',
        'REDO_REGISTRY_MISMATCH: repository rows do not match journey history'
      )
    }
    const updated = this.layoutRegistry.markJourneyRedone(canvasId, redoToken, rotation)
    if (!updated) {
      throw new ApplicationError(
        'STALE_RECORD',
        'REDO_REGISTRY_MISMATCH: database committed but registry transition failed'
      )
    }
    this.events.emit('canvas')
    const changed = result.rows.filter((row) => row.changed)
    return {
      status: 'applied',
      canvasId,
      undoToken: updated.undoToken,
      redone: changed.length,
      changedIds: changed.map((row) => row.placementId)
    }
  }

  private static dropResult(
    status: CanvasNodeDropStatus,
    applied: CanvasNodeDropApplied[],
    initialDropConflicts: number,
    operationId: string,
    changed: boolean,
    undoToken: string | null
  ): CanvasNodeDropResult {
    return { status, applied, initialDropConflicts, operationId, changed, undoToken }
  }

  /**
   * Batch 5.7.3.1（P3-2）：基于 Main 权威快照精确统计 Drop 初始冲突数——
   * Drop 目标矩形与「自身以外全部 Record 节点 + 全部 Notes / Journey occupied」
   * 按 `placement.intersects`（gap 语义）的配对数量，每个配对只计一次。
   * 不复用 `plan.unresolvedConflicts`（其口径含求解器内部冲突，degraded 时含义不同）。
   */
  private static countInitialDropConflicts(
    nodes: readonly CanvasNodeWithRecord[],
    occupied: readonly Rect[],
    drop: { id: string; x: number; y: number; width: number; height: number }
  ): number {
    const dropRect: Rect = { x: drop.x, y: drop.y, width: drop.width, height: drop.height }
    let count = 0
    for (const node of nodes) {
      if (node.id === drop.id) continue
      if (
        intersects(
          dropRect,
          { x: node.positionX, y: node.positionY, width: node.width, height: node.height },
          CANVAS_DROP_AVOIDANCE_GAP
        )
      ) {
        count += 1
      }
    }
    for (const rect of occupied) {
      if (intersects(dropRect, rect, CANVAS_DROP_AVOIDANCE_GAP)) count += 1
    }
    return count
  }

  private static dropOperationFingerprint(input: CanvasNodeDropInput): string {
    return [
      input.canvasId,
      input.nodeId,
      input.targetX,
      input.targetY,
      input.expectedPositionX,
      input.expectedPositionY,
      input.expectedIsPositionManual ? 1 : 0,
      input.expectedWidth,
      input.expectedHeight
    ].join('|')
  }

  private static dropSnapshotOf(node: {
    positionX: number
    positionY: number
    isPositionManual: boolean
    width: number
    height: number
  }): CanvasNodeDropSnapshot {
    return {
      x: node.positionX,
      y: node.positionY,
      isPositionManual: node.isPositionManual,
      width: node.width,
      height: node.height
    }
  }

  /** 数值精度防护：任何坐标或尺寸越过安全整数范围即拒绝写库，不让 intersects 静默误判。 */
  private static assertSafeDropGeometry(
    rects: readonly { x: number; y: number; width?: number; height?: number }[]
  ): void {
    for (const rect of rects) {
      if (
        !Number.isFinite(rect.x) ||
        !Number.isFinite(rect.y) ||
        Math.abs(rect.x) > MAX_SAFE_DROP_COORD ||
        Math.abs(rect.y) > MAX_SAFE_DROP_COORD ||
        (rect.width !== undefined && (!Number.isFinite(rect.width) || rect.width <= 0)) ||
        (rect.height !== undefined && (!Number.isFinite(rect.height) || rect.height <= 0))
      ) {
        throw new ApplicationError('VALIDATION_ERROR', 'unsafe canvas geometry')
      }
    }
  }

  /** 求解器输出的结构与数值复核：不可信邻居位置一律降级为空，绝不写入非法坐标。 */
  private static validatedDropMoves(
    plan: { status: string; moves: readonly CanvasDropAvoidanceMove[] },
    nodes: ReadonlyMap<string, CanvasNodeWithRecord>,
    dropId: string,
    dropX: number,
    dropY: number,
    dropWidth: number,
    dropHeight: number
  ): CanvasDropAvoidanceMove[] {
    if (plan.status !== 'resolved' || plan.moves.length === 0 || plan.moves.length > MAX_MOVED_NODES) {
      return []
    }
    const bounds = canvasDropAvoidanceLocalBounds({
      id: dropId,
      x: dropX,
      y: dropY,
      width: dropWidth,
      height: dropHeight
    })
    const seen = new Set<string>()
    for (const move of plan.moves) {
      if (seen.has(move.id) || move.id === dropId) return []
      seen.add(move.id)
      const node = nodes.get(move.id)
      if (!node || node.isPositionManual) return []
      if (!Number.isFinite(move.to.x) || !Number.isFinite(move.to.y)) return []
      if (
        Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y) > MAX_SINGLE_NODE_SHIFT ||
        move.to.x < bounds.x ||
        move.to.y < bounds.y ||
        move.to.x + node.width > bounds.x + bounds.width ||
        move.to.y + node.height > bounds.y + bounds.height
      ) {
        return []
      }
    }
    return [...plan.moves]
  }

  private cacheDropResult(
    input: CanvasNodeDropInput,
    fingerprint: string,
    result: CanvasNodeDropResult,
    now: number
  ): CanvasNodeDropResult {
    for (const [key, entry] of this.dropOperations) {
      if (now - entry.at >= DROP_OPERATION_TTL_MS) this.dropOperations.delete(key)
    }
    if (!this.dropOperations.has(input.operationId) && this.dropOperations.size >= DROP_OPERATION_MAX) {
      const oldest = this.dropOperations.keys().next().value
      if (oldest !== undefined) this.dropOperations.delete(oldest)
    }
    this.dropOperations.set(input.operationId, { fingerprint, result, at: now })
    return result
  }

  /**
   * Record Drop 唯一提交入口（Batch 5.7.2 / 5.7.3.1）：
   * Main 以 SQLite 权威快照校验 DragStart 基线、构造 Domain 输入、调用纯函数求解器，
   * 再用 `moveNodes` 单事务 + 逐行 CAS + 静态占用指纹一次提交全部位置变化。
   * 零有效变化 Drop 走快速路径（零写库、零历史）；有实际变化的整组 `applied`
   * 登记为一条 drop-avoidance Undo 记录并返回 undoToken。
   * 不发布 `app:changed`：用户拖拽结果由 IPC 返回值整组同步给 Renderer。
   */
  commitNodeDrop(input: CanvasNodeDropInput): CanvasNodeDropResult {
    requireCanvas(this.db, input.canvasId)
    const now = this.now()
    const fingerprint = CanvasService.dropOperationFingerprint(input)
    const cached = this.dropOperations.get(input.operationId)
    if (cached) {
      if (now - cached.at < DROP_OPERATION_TTL_MS) {
        return cached.fingerprint === fingerprint
          ? cached.result
          : CanvasService.dropResult('stale_drop', [], 0, input.operationId, false, null)
      }
      this.dropOperations.delete(input.operationId)
    }
    CanvasService.assertSafeDropGeometry([
      {
        x: input.targetX,
        y: input.targetY,
        width: input.expectedWidth,
        height: input.expectedHeight
      },
      {
        x: input.expectedPositionX,
        y: input.expectedPositionY,
        width: input.expectedWidth,
        height: input.expectedHeight
      }
    ])

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const snapshot = readCanvasArrangeSnapshot(this.db, input.canvasId)
      CanvasService.assertSafeDropGeometry([
        ...snapshot.nodes.map((node) => ({
          x: node.positionX,
          y: node.positionY,
          width: node.width,
          height: node.height
        })),
        ...snapshot.occupied
      ])
      const byId = new Map(snapshot.nodes.map((node) => [node.id, node]))
      const dropped = byId.get(input.nodeId)
      if (!dropped || dropped.canvasID !== input.canvasId) {
        return this.cacheDropResult(
          input,
          fingerprint,
          CanvasService.dropResult('node_missing', [], 0, input.operationId, false, null),
          now
        )
      }
      const before = CanvasService.dropSnapshotOf(dropped)
      if (
        before.x !== input.expectedPositionX ||
        before.y !== input.expectedPositionY ||
        before.isPositionManual !== input.expectedIsPositionManual ||
        before.width !== input.expectedWidth ||
        before.height !== input.expectedHeight
      ) {
        return this.cacheDropResult(
          input,
          fingerprint,
          CanvasService.dropResult('stale_drop', [], 0, input.operationId, false, null),
          now
        )
      }

      // Batch 5.7.3.1（P3-2）：每次权威快照读取后、调用求解器前，基于真实 Drop 矩形
      // 重新统计初始冲突数；clear / resolved / degraded / 防御降级 / 重试路径各自准确。
      const initialDropConflicts = CanvasService.countInitialDropConflicts(
        snapshot.nodes,
        snapshot.occupied,
        {
          id: input.nodeId,
          x: input.targetX,
          y: input.targetY,
          width: dropped.width,
          height: dropped.height
        }
      )

      const plan = computeCanvasDropAvoidance({
        drop: {
          id: input.nodeId,
          x: input.targetX,
          y: input.targetY,
          width: dropped.width,
          height: dropped.height
        },
        nodes: snapshot.nodes.map((node) => ({
          id: node.id,
          positionX: node.positionX,
          positionY: node.positionY,
          width: node.width,
          height: node.height,
          isPositionManual: node.isPositionManual
        })),
        staticObstacles: snapshot.occupied
      })
      const moves = CanvasService.validatedDropMoves(
        plan,
        byId,
        input.nodeId,
        input.targetX,
        input.targetY,
        dropped.width,
        dropped.height
      )
      const status: CanvasNodeDropStatus = plan.status === 'resolved' && moves.length === 0 ? 'degraded' : plan.status
      const updates: CanvasNodeMove[] = [
        {
          id: input.nodeId,
          positionX: input.targetX,
          positionY: input.targetY,
          expectedPositionX: input.expectedPositionX,
          expectedPositionY: input.expectedPositionY,
          expectedIsPositionManual: input.expectedIsPositionManual,
          expectedWidth: input.expectedWidth,
          expectedHeight: input.expectedHeight,
          targetIsPositionManual: true
        },
        ...moves.map((move) => {
          const node = byId.get(move.id)!
          return {
            id: move.id,
            positionX: move.to.x,
            positionY: move.to.y,
            expectedPositionX: node.positionX,
            expectedPositionY: node.positionY,
            expectedIsPositionManual: false,
            expectedWidth: node.width,
            expectedHeight: node.height,
            targetIsPositionManual: false
          }
        })
      ]
      // Batch 5.7.3.1（P3-1）：过滤零有效变化行。坐标与 manual 全等的行不进入事务，
      // 不重复产生 change_log / touchCanvas，也不进入 Undo 历史。
      // 只有整组全部行都无变化时才是零有效变化 Drop（不能只比较被拖节点）。
      const hasStateChange = (update: CanvasNodeMove): boolean =>
        update.positionX !== update.expectedPositionX ||
        update.positionY !== update.expectedPositionY ||
        (update.targetIsPositionManual ?? false) !== (update.expectedIsPositionManual ?? false)
      const effectiveUpdates = updates.filter(hasStateChange)
      if (effectiveUpdates.length === 0) {
        // 零有效变化 Drop：不调用 moveNodes、不写 change_log、不 touchCanvas、
        // 不创建/不覆盖 Undo 记录（保留现有 did/undone 状态供 5.7.3.2）。
        return this.cacheDropResult(
          input,
          fingerprint,
          CanvasService.dropResult(status, [], initialDropConflicts, input.operationId, false, null),
          now
        )
      }
      const applied: CanvasNodeDropApplied[] = effectiveUpdates.map((update) => ({
        id: update.id,
        before: CanvasService.dropSnapshotOf(byId.get(update.id)!),
        after: {
          x: update.positionX,
          y: update.positionY,
          isPositionManual: update.targetIsPositionManual ?? false,
          width: byId.get(update.id)!.width,
          height: byId.get(update.id)!.height
        }
      }))
      // 提交前以「真实受影响节点」为排除集计算指纹，并在事务成功后原样保存到 Undo
      // 记录——事务成功即证明该指纹与提交时刻的外部布局一致；此后 Notes / Journey /
      // 其他节点变化由 Undo/Redo 复核该指纹拒绝，受影响节点自身变化由逐行 CAS 拒绝。
      const occupiedFingerprint = canvasArrangeOccupiedFingerprint(
        this.db,
        input.canvasId,
        effectiveUpdates.map((update) => update.id)
      )
      try {
        moveNodes(this.db, this.deviceId, input.canvasId, effectiveUpdates, occupiedFingerprint)
        // Batch 5.7.3.1：整组 applied 登记为一条 drop-avoidance Undo 记录（did 阶段）。
        const undoRecord: CanvasUndoRecord = {
          undoToken: crypto.randomUUID(),
          redoToken: null,
          canvasId: input.canvasId,
          source: 'drop-avoidance' satisfies CanvasUndoSource,
          stage: 'did' satisfies CanvasUndoStage,
          sourcePlanId: null,
          sourceOperationId: input.operationId,
          occupiedFingerprint,
          entries: effectiveUpdates.map((update) => ({
            id: update.id,
            before: {
              positionX: update.expectedPositionX,
              positionY: update.expectedPositionY,
              isPositionManual: update.expectedIsPositionManual ?? false
            },
            after: {
              positionX: update.positionX,
              positionY: update.positionY,
              isPositionManual: update.targetIsPositionManual ?? false
            },
            expectedWidth: update.expectedWidth ?? 0,
            expectedHeight: update.expectedHeight ?? 0
          }))
        }
        this.layoutRegistry.setUndo(undoRecord)
        return this.cacheDropResult(
          input,
          fingerprint,
          CanvasService.dropResult(
            status,
            applied,
            initialDropConflicts,
            input.operationId,
            true,
            undoRecord.undoToken
          ),
          now
        )
      } catch (cause) {
        if (!(cause instanceof CanvasNodeMoveError) || cause.code === 'INVALID_MOVE') throw cause
        const retryable =
          cause.code === 'CAS_CONFLICT' ||
          cause.code === 'STATIC_OBSTACLES_CHANGED' ||
          cause.code === 'NODE_MISSING'
        if (!retryable || attempt === 1) {
          return this.cacheDropResult(
            input,
            fingerprint,
            CanvasService.dropResult(
              cause.code === 'NODE_MISSING' ? 'node_missing' : 'drop_conflict',
              [],
              initialDropConflicts,
              input.operationId,
              false,
              null
            ),
            now
          )
        }
        // 有界重试仅重算邻居与静态障碍；被拖节点基线在下一轮仍强制复核。
      }
    }
    return this.cacheDropResult(
      input,
      fingerprint,
      CanvasService.dropResult('drop_conflict', [], 0, input.operationId, false, null),
      now
    )
  }

  /** 幂等重放用：只读单个实体（不存在时 NOT_FOUND）。 */
  getCanvasBase(canvasId: string) {
    return canvasDto(requireCanvas(this.db, canvasId))
  }

  // ================================================================
  // Journey 在画布上的摆位（Canvas 展示适配层）
  //
  // 领域分工（ADR-R6-03 选 A）：
  // - Journey 的**内容**（事件/业务 Edge/笔记/跨记录关系）永远来自 Journey 领域表，
  //   本类只读不写它们；
  // - 本类只写 `canvas_journey_placements`——纯展示层，拖动只挪坐标，
  //   **永不**改 `sequence` 或 `agent_journey_edges`。
  // - 不写 recordChange：摆位不进 change_log / iOS 同步。
  // ================================================================

  /** 某块画布上已放置的全部 Journey（分组 + 组内事件摆位 + 摘要）。 */
  journeysForCanvas(canvasId: string) {
    requireCanvas(this.db, canvasId)
    const placements = listPlacements(this.db, canvasId)
    const groups = placements.filter((item) => item.eventId === null)
    const eventPlacements = placements.filter((item) => item.eventId !== null)

    return groups.map((group) => {
      const journey = selectJourney(this.db, group.journeyId)
      const events = journey ? selectEvents(this.db, journey.id) : []
      return {
        placement: placementDto(group),
        journey: journey ? journeyDto(journey) : null,
        events: events.map(journeyEventDto),
        edges: journey ? selectEdges(this.db, journey.id).map(journeyEdgeDto) : [],
        nodes: eventPlacements
          .filter((item) => item.journeyId === group.journeyId)
          .map(placementDto),
        // 跨记录关系随画布一起返回：渲染层画线要用，不必再发一轮请求。
        links: listLinksForJourney(this.db, group.journeyId).map((link) => ({
          id: link.id,
          journey_id: link.journeyId,
          event_id: link.eventId,
          record_id: link.recordId,
          relationship_type: link.relationshipType,
          created_at: link.createdAt,
          updated_at: link.updatedAt
        }))
      }
    })
  }

  /**
   * 把一条 Journey 放进画布。
   *
   * 布局在这里算（`layoutJourneyEvents` 纯函数）：同一份 events + edges
   * 永远得到同一份坐标，重开画布不跳位。事件行存**画布绝对坐标**
   * （分组原点 + 组内偏移），与普通 Record Node 同一坐标系。
   *
   * 首次放置时用 `nextNodeOrigin` 避开已有节点/便签/其他 Journey 分组。
   */
  placeJourneyOnCanvas(input: { canvasId: string; journeyId: string }) {
    requireCanvas(this.db, input.canvasId)
    const journey = selectJourney(this.db, input.journeyId)
    if (!journey) {
      throw new ApplicationError('NOT_FOUND', `journey ${input.journeyId} not found`)
    }
    const existing = getGroupPlacement(this.db, input.canvasId, input.journeyId)
    if (existing) {
      // 已经在画布上：不重复放置，把现状原样返回（幂等）。
      return { created: false, ...this.journeysForCanvas(input.canvasId).find(
        (item) => item.placement.id === existing.id
      )! }
    }

    const events = selectEvents(this.db, journey.id)
    const edges = selectEdges(this.db, journey.id)
    const links = listLinksForJourney(this.db, journey.id)
    const relative = layoutJourneyEvents(events, edges)
    // 基础尺寸由统一 Geometry Domain 推导：纳入首次放置前已建立的跨记录 links，
    // 与后续渲染 / readJourneyGeometryBundle 的 lane reserve 口径完全一致（不含手动偏移）。
    const box = baseJourneyGroupBox({
      events: relative.map((node) => ({
        eventId: node.eventId,
        sequence: events.find((event) => event.id === node.eventId)?.sequence ?? 0,
        positionX: node.x,
        positionY: node.y,
        width: node.width,
        height: node.height
      })),
      edges: edges.map((edge) => ({
        fromEventId: edge.fromEventId,
        toEventId: edge.toEventId
      })),
      links: links.map((link) => ({
        id: link.id,
        eventId: link.eventId,
        recordId: link.recordId
      }))
    })

    // 已占用：普通节点 + 便签 + 其他 Journey 的真实视觉占用（含超出托盘的 Event）。
    const occupied: Rect[] = [
      ...listNodes(this.db, input.canvasId).map((node) => ({
        x: node.positionX,
        y: node.positionY,
        width: node.width,
        height: node.height
      })),
      ...listNotes(this.db, input.canvasId).map((note) => ({
        x: note.positionX,
        y: note.positionY,
        width: note.width,
        height: note.height
      })),
      ...readJourneyGeometryBundle(this.db, input.canvasId).occupied
    ]
    // 避让算的是**整个分组盒**（含标题条），落位写的是**内容原点**——
    // 两者相差 JOURNEY_GROUP_INSET。不减这个量，新分组的标题条会压到上方节点。
    const boxOrigin = nextNodeOrigin({ occupied, width: box.width, height: box.height })
    const originX = boxOrigin.x + box.originInset.x
    const originY = boxOrigin.y + box.originInset.y
    const now = Date.now()

    placeJourney(this.db, {
      canvasId: input.canvasId,
      journeyId: journey.id,
      group: {
        positionX: originX,
        positionY: originY,
        width: box.width,
        height: box.height
      },
      nodes: relative.map((node) => ({
        eventId: node.eventId,
        positionX: originX + node.x,
        positionY: originY + node.y,
        width: node.width,
        height: node.height
      })),
      now
    })

    this.events.emit('canvas')
    const placed = this.journeysForCanvas(input.canvasId).find(
      (item) => item.placement.journey_id === journey.id
    )
    if (!placed) throw new ApplicationError('INTERNAL_ERROR', 'failed to place journey on canvas')
    return { created: true, ...placed }
  }

  /**
   * 挪动分组（Batch 5.5.1 详细返回）：同一事务返回分组行 + 关联 Event 的权威
   * placement，供 Renderer 交接 Event 的 CAS 确认基线（不伪造 updated_at）。
   */
  moveJourneyGroupOnCanvasWithEvents(input: {
    canvasId: string
    journeyId: string
    positionX: number
    positionY: number
    expected?: JourneyPlacementCas
  }) {
    assertFinitePosition(input.positionX, input.positionY)
    let moved: ReturnType<typeof moveJourneyGroupWithEvents>
    try {
      moved = moveJourneyGroupWithEvents(this.db, {
        canvasId: input.canvasId,
        journeyId: input.journeyId,
        positionX: input.positionX,
        positionY: input.positionY,
        now: Date.now(),
        // 画布上的整组拖动是用户显式操作：分组与全部事件一起固定。
        manual: true,
        expected: input.expected
      })
    } catch (cause) {
      throw mapJourneyPlacementError(cause)
    }
    if (!moved) {
      throw new ApplicationError(
        'NOT_FOUND',
        `journey ${input.journeyId} is not on canvas ${input.canvasId}`
      )
    }
    this.events.emit('canvas')
    return {
      placement: placementDto(moved.group),
      events: moved.events.map(placementDto)
    }
  }

  /** 挪动分组：分组行改绝对位置，组内事件行同步平移（保持相对关系）。 */
  moveJourneyGroupOnCanvas(input: {
    canvasId: string
    journeyId: string
    positionX: number
    positionY: number
    expected?: JourneyPlacementCas
  }) {
    return this.moveJourneyGroupOnCanvasWithEvents(input).placement
  }

  /** 挪动单个事件节点：只写这一行，sequence 与业务 Edge 一个字节都不动。 */
  moveJourneyEventOnCanvas(input: {
    canvasId: string
    eventId: string
    positionX: number
    positionY: number
    expected?: JourneyPlacementCas
  }) {
    assertFinitePosition(input.positionX, input.positionY)
    let updated: JourneyPlacement | null
    try {
      updated = moveJourneyEvent(this.db, {
        canvasId: input.canvasId,
        eventId: input.eventId,
        positionX: input.positionX,
        positionY: input.positionY,
        now: Date.now(),
        // 用户单独拖动事件：只固定该事件行，分组行 manual 不变。
        manual: true,
        expected: input.expected
      })
    } catch (cause) {
      throw mapJourneyPlacementError(cause)
    }
    if (!updated) {
      throw new ApplicationError(
        'NOT_FOUND',
        `event ${input.eventId} has no placement on canvas ${input.canvasId}`
      )
    }
    this.events.emit('canvas')
    return placementDto(updated)
  }

  /** 折叠 / 展开整组：只改分组行的 collapsed，事件摆位不动。 */
  setJourneyCollapsedOnCanvas(input: {
    canvasId: string
    journeyId: string
    collapsed: boolean
  }) {
    const updated = setJourneyCollapsed(this.db, {
      canvasId: input.canvasId,
      journeyId: input.journeyId,
      collapsed: input.collapsed,
      now: Date.now()
    })
    if (!updated) {
      throw new ApplicationError(
        'NOT_FOUND',
        `journey ${input.journeyId} is not on canvas ${input.canvasId}`
      )
    }
    this.events.emit('canvas')
    return placementDto(updated)
  }

  /**
   * 把 Journey 从画布移除：**只删摆位**。
   * Journey、事件、业务 Edge、笔记、跨记录关系全部保留——画布是视图，不是数据归属。
   */
  removeJourneyFromCanvas(input: { canvasId: string; journeyId: string }) {
    const result = removeJourneyFromCanvasRow(this.db, input.canvasId, input.journeyId)
    if (result.removed) this.events.emit('canvas')
    return result
  }

  /**
   * Batch 6.2：解除单个 Event 的固定（只把该行 `is_position_manual` 由 1 置 0）。
   *
   * 安全边界：
   * - Canvas 存在性先校验；目标 Event 必须在目标 Canvas + Journey 的权威摆位里，
   *   否则 NOT_FOUND（跨 Canvas / 跨 Journey / 已删除都走这里）。
   * - `expected`（可选）只用于对照**当前权威快照**做 stale 校验，不进入写入目标；
   *   Repository 的 expected 永远由 Service 从数据库实际值构建，`manual` 固定为
   *   数据库实际值 `true`，绝不接收 Renderer 提交的 manual / 目标坐标。
   * - 当前已未固定 → 幂等成功 `changed:false`，零写库、零通知。
   * - 成功后只在真实变化时 `emit('canvas')`（发生在 Repository 事务提交之后）；
   *   不写 change_log、不 touch Canvas。
   */
  unpinJourneyEventOnCanvas(input: CanvasJourneyEventUnpinInput): CanvasJourneyEventUnpinResult {
    requireCanvas(this.db, input.canvasId)
    const bundle = readPlacementBundle(this.db, input.canvasId, input.journeyId)
    if (!bundle.group) {
      throw new ApplicationError(
        'NOT_FOUND',
        `journey ${input.journeyId} is not on canvas ${input.canvasId}`
      )
    }
    const events = [...bundle.events].sort((left, right) =>
      compareJourneyEventId(left.eventId!, right.eventId!)
    )
    const target = events.find((row) => row.eventId === input.eventId)
    if (!target) {
      throw new ApplicationError(
        'NOT_FOUND',
        `event ${input.eventId} has no placement on journey ${input.journeyId} in canvas ${input.canvasId}`
      )
    }
    if (input.expected) {
      assertExpectedPlacement(target, input.expected, `journey event ${input.eventId}`)
    }
    if (!target.isPositionManual) {
      return {
        kind: 'event',
        canvasId: input.canvasId,
        journeyId: input.journeyId,
        eventId: input.eventId,
        changed: false,
        snapshot: rowSnapshot('event', input.eventId, target, target, false),
        group: placementDto(bundle.group),
        groupAutoMovable: isJourneyGroupAutoMovable(bundle.group, events)
      }
    }

    // 时间源在读取与写入之间求值一次；保留该调用点便于测试注入并发变更。
    const now = this.now()
    let result: ReturnType<typeof unpinJourneyEvent>
    try {
      result = unpinJourneyEvent(this.db, {
        canvasId: input.canvasId,
        journeyId: input.journeyId,
        eventId: input.eventId,
        ...expectedOfPlacement(target),
        now
      })
    } catch (cause) {
      throw mapJourneyPlacementError(cause)
    }
    if (!result) {
      // 读取后目标行被删除：Repository 零写入返回 null → NOT_FOUND。
      throw new ApplicationError(
        'NOT_FOUND',
        `event ${input.eventId} has no placement on journey ${input.journeyId} in canvas ${input.canvasId}`
      )
    }
    if (result.changed) {
      // Batch 6.3.2：仅在真实变化且事务已提交后登记历史（权威 before/after + 事务内指纹）。
      this.layoutRegistry.setUndo(
        buildJourneyUnpinHistoryRecord({
          canvasId: input.canvasId,
          journeyId: input.journeyId,
          scope: 'journey-event',
          occupiedFingerprint: result.occupiedFingerprint,
          journeyEntries: [
            journeyHistoryEntryFromPlacement('journey-event', result.before, result.after)
          ]
        })
      )
      this.events.emit('canvas')
    }
    const postEvents = events.map((row) =>
      row.eventId === input.eventId ? result.after : row
    )
    return {
      kind: 'event',
      canvasId: input.canvasId,
      journeyId: input.journeyId,
      eventId: input.eventId,
      changed: result.changed,
      snapshot: rowSnapshot('event', input.eventId, result.before, result.after, result.changed),
      group: placementDto(bundle.group),
      groupAutoMovable: isJourneyGroupAutoMovable(bundle.group, postEvents)
    }
  }

  /**
   * Batch 6.2：解除整组 Journey 固定（分组行 + 全部 Event 行统一 `manual=0`）。
   *
   * 安全边界：
   * - 完整成员集合、逐行坐标 / updated_at / manual 快照全部由 Service 从数据库
   *   权威读取后交给 Repository 单事务 `unpinJourney` 复核；**绝不**拆成多个
   *   单 Event 调用。任何成员新增 / 删除 / 转移或行快照变化 → 整组拒绝 STALE_RECORD。
   * - Group 与全部 Event 都已未固定 → 幂等成功 `changed:false`，零写库、零通知。
   * - 成功后只在真实变化时 `emit('canvas')`；不写 change_log、不 touch Canvas。
   */
  unpinJourneyOnCanvas(input: CanvasJourneyUnpinInput): CanvasJourneyGroupUnpinResult {
    requireCanvas(this.db, input.canvasId)
    const bundle = readPlacementBundle(this.db, input.canvasId, input.journeyId)
    if (!bundle.group) {
      throw new ApplicationError(
        'NOT_FOUND',
        `journey ${input.journeyId} is not on canvas ${input.canvasId}`
      )
    }
    const group = bundle.group
    const events = [...bundle.events].sort((left, right) =>
      compareJourneyEventId(left.eventId!, right.eventId!)
    )
    if (input.expected) {
      assertExpectedPlacement(group, input.expected.group, `journey group ${input.journeyId}`)
      const expectedById = new Map(input.expected.events.map((row) => [row.eventId, row]))
      if (
        input.expected.events.length !== events.length ||
        expectedById.size !== events.length ||
        events.some((row) => !expectedById.has(row.eventId!))
      ) {
        throw new ApplicationError(
          'STALE_RECORD',
          'STALE_RECORD: journey placement member set changed since expected snapshot'
        )
      }
      for (const row of events) {
        assertExpectedPlacement(
          row,
          expectedById.get(row.eventId!)!,
          `journey event ${row.eventId}`
        )
      }
    }
    const anyPinned = group.isPositionManual || events.some((row) => row.isPositionManual)
    if (!anyPinned) {
      return {
        kind: 'group',
        canvasId: input.canvasId,
        journeyId: input.journeyId,
        changed: false,
        group: rowSnapshot('group', null, group, group, false),
        events: events.map((row) =>
          rowSnapshot('event', row.eventId!, row, row, false)
        ),
        groupAutoMovable: isJourneyGroupAutoMovable(group, events)
      }
    }

    const now = this.now()
    let result: ReturnType<typeof unpinJourney>
    try {
      result = unpinJourney(this.db, {
        canvasId: input.canvasId,
        journeyId: input.journeyId,
        now,
        expectedGroup: expectedOfPlacement(group),
        expectedEvents: events.map((row) => ({
          eventId: row.eventId!,
          ...expectedOfPlacement(row)
        }))
      })
    } catch (cause) {
      throw mapJourneyPlacementError(cause)
    }
    if (!result) {
      throw new ApplicationError(
        'NOT_FOUND',
        `journey ${input.journeyId} is not on canvas ${input.canvasId}`
      )
    }
    if (result.changed) {
      // Batch 6.3.2：整组历史必须保存分组行 + **全部** Event 行（含本次未变化行），
      // 以满足 `applyJourneyManualSnapshot` 的完整成员集合校验。
      this.layoutRegistry.setUndo(
        buildJourneyUnpinHistoryRecord({
          canvasId: input.canvasId,
          journeyId: input.journeyId,
          scope: 'journey-group',
          occupiedFingerprint: result.occupiedFingerprint,
          journeyEntries: [
            journeyHistoryEntryFromPlacement(
              'journey-group',
              result.group.before,
              result.group.after
            ),
            ...result.events.map((entry) =>
              journeyHistoryEntryFromPlacement('journey-event', entry.before, entry.after)
            )
          ]
        })
      )
      this.events.emit('canvas')
    }
    return {
      kind: 'group',
      canvasId: input.canvasId,
      journeyId: input.journeyId,
      changed: result.changed,
      group: rowSnapshot(
        'group',
        null,
        result.group.before,
        result.group.after,
        result.group.changed
      ),
      events: result.events.map((entry) =>
        rowSnapshot(
          'event',
          entry.before.eventId!,
          entry.before,
          entry.after,
          entry.changed
        )
      ),
      groupAutoMovable: isJourneyGroupAutoMovable(
        result.group.after,
        result.events.map((entry) => entry.after)
      )
    }
  }

  getNodeForMcp(nodeId: string) {
    const node = this.db.select().from(canvasNodes).where(eq(canvasNodes.id, nodeId)).get()
    if (!node) throw new ApplicationError('NOT_FOUND', `canvas node ${nodeId} not found`)
    return nodeDto(nodeFromRow(node))
  }

  getNoteForMcp(noteId: string) {
    const note = this.db.select().from(canvasNotes).where(eq(canvasNotes.id, noteId)).get()
    if (!note) throw new ApplicationError('NOT_FOUND', `note ${noteId} not found`)
    return noteDto({
      id: note.id,
      canvasID: note.canvasId,
      title: note.title,
      body: note.body,
      color: note.color,
      positionX: note.positionX,
      positionY: note.positionY,
      width: note.width,
      height: note.height,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt
    })
  }
}

// MARK: - 存在性检查与 DTO

function requireCanvas(db: Db, canvasId: string): Canvas {
  const row = db.select().from(canvases).where(eq(canvases.id, canvasId)).get()
  if (!row) throw new ApplicationError('NOT_FOUND', `canvas ${canvasId} not found`)
  return {
    id: row.id,
    name: row.name,
    note: row.note,
    isSample: row.isSample,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function requireRecord(db: Db, recordId: string): void {
  const row = db.select({ id: records.id }).from(records).where(eq(records.id, recordId)).get()
  if (!row) throw new ApplicationError('NOT_FOUND', `record ${recordId} not found`)
}

function canvasDto(canvas: Canvas) {
  return {
    id: canvas.id,
    name: canvas.name,
    note: canvas.note,
    created_at: canvas.createdAt,
    updated_at: canvas.updatedAt
  }
}

/** drizzle 行 → 契约节点（canvasId→canvasID 等字段名映射只在这一次转换里）。 */
function nodeFromRow(row: typeof canvasNodes.$inferSelect): CanvasNode {
  return {
    id: row.id,
    canvasID: row.canvasId,
    recordID: row.recordId,
    positionX: row.positionX,
    positionY: row.positionY,
    width: row.width,
    height: row.height,
    zIndex: row.zIndex,
    annotation: row.annotation,
    isPositionManual: row.isPositionManual,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function nodeDto(
  node: CanvasNode | CanvasNodeWithRecord
) {
  const withRecord = node as CanvasNodeWithRecord
  return {
    id: node.id,
    canvas_id: node.canvasID,
    record_id: node.recordID,
    position_x: node.positionX,
    position_y: node.positionY,
    width: node.width,
    height: node.height,
    z_index: node.zIndex,
    annotation: node.annotation,
    is_position_manual: node.isPositionManual ?? false,
    record: withRecord.recordTitle !== undefined
      ? {
          title: withRecord.recordTitle,
          carrier: withRecord.recordCarrier,
          source_name: withRecord.recordSourceName,
          summary: withRecord.recordSummary,
          url: withRecord.recordURLString ?? null,
          has_media: Boolean(withRecord.recordMediaPath || withRecord.recordPreviewPath)
        }
      : null,
    created_at: node.createdAt,
    updated_at: node.updatedAt
  }
}

function noteDto(note: CanvasNote) {
  return {
    id: note.id,
    canvas_id: note.canvasID,
    title: note.title,
    body: note.body,
    color: note.color,
    position_x: note.positionX,
    position_y: note.positionY,
    width: note.width,
    height: note.height,
    created_at: note.createdAt,
    updated_at: note.updatedAt
  }
}

function edgeDto(edge: {
  id: string
  canvasID: string
  fromNodeID: string
  toNodeID: string
  relationshipType: string
  createdAt: number
  updatedAt: number
}) {
  return {
    id: edge.id,
    canvas_id: edge.canvasID,
    from_node_id: edge.fromNodeID,
    to_node_id: edge.toNodeID,
    relationship_type: edge.relationshipType,
    created_at: edge.createdAt,
    updated_at: edge.updatedAt
  }
}

// MARK: - Journey 融合 DTO

function mapJourneyPlacementError(cause: unknown): unknown {
  if (cause instanceof Error && cause.message.startsWith('STALE_RECORD:')) {
    return new ApplicationError('STALE_RECORD', cause.message)
  }
  return cause
}

/** SQLite 驱动层异常（含触发器 RAISE(ABORT)）与 Repository 逻辑 stale 的区分依据。 */
function isSqliteDriverError(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false
  const code = (cause as { code?: unknown }).code
  return typeof code === 'string' && code.startsWith('SQLITE_')
}

/**
 * Batch 6.3.2：`applyJourneyManualSnapshot` 的逻辑冲突（placement 缺失以外的全部
 * STALE 条件）统一以普通 `Error` + `STALE_RECORD: ` 前缀表达。这里额外要求
 * 「非 SQLite 驱动错误、非 ApplicationError」，避免把触发器错误（即使消息以
 * `STALE_RECORD: ` 开头）或调用方错误误判为可清理的逻辑 stale。
 */
function isJourneyManualSnapshotStale(cause: unknown): cause is Error {
  return (
    cause instanceof Error &&
    cause.name === 'Error' &&
    !isSqliteDriverError(cause) &&
    cause.message.startsWith('STALE_RECORD: ')
  )
}

/** 从 Repository 权威 before/after 构造 Journey 历史行快照（expected 取 after）。 */
function journeyHistoryEntryFromPlacement(
  kind: 'journey-group' | 'journey-event',
  before: JourneyPlacement,
  after: JourneyPlacement
): JourneyHistoryEntry {
  return {
    kind,
    placementId: after.id,
    eventId: after.eventId,
    journeyId: after.journeyId,
    expected: {
      positionX: after.positionX,
      positionY: after.positionY,
      updatedAt: after.updatedAt,
      isPositionManual: after.isPositionManual
    },
    beforeManual: before.isPositionManual,
    afterManual: after.isPositionManual
  }
}

/** 构造待登记的 Journey Unpin 历史记录（仅由 changed === true 的 Unpin 结果调用）。 */
function buildJourneyUnpinHistoryRecord(input: {
  canvasId: string
  journeyId: string
  scope: 'journey-event' | 'journey-group'
  occupiedFingerprint: string
  journeyEntries: JourneyHistoryEntry[]
}): CanvasJourneyUnpinUndoRecord {
  return {
    undoToken: crypto.randomUUID(),
    redoToken: null,
    canvasId: input.canvasId,
    source: 'journey-unpin',
    stage: 'did',
    sourcePlanId: null,
    sourceOperationId: null,
    occupiedFingerprint: input.occupiedFingerprint,
    entries: [],
    scope: input.scope,
    journeyId: input.journeyId,
    journeyEntries: input.journeyEntries
  }
}

function expectedFromJourneyHistory(entry: JourneyHistoryEntry): JourneyPlacementExpected {
  return {
    expectedPositionX: entry.expected.positionX,
    expectedPositionY: entry.expected.positionY,
    expectedUpdatedAt: entry.expected.updatedAt,
    expectedIsPositionManual: entry.expected.isPositionManual
  }
}

/**
 * 从 Journey 历史记录构造 Repository 双向原语输入：
 * Undo 目标 = `beforeManual`，Redo 目标 = `afterManual`；expected 与指纹取记录当前基线。
 * 记录结构不完整（不应发生）返回 null，由调用方按对应 stale 语义处理。
 */
function buildJourneyManualSnapshotInput(
  record: CanvasJourneyUnpinUndoRecord,
  mode: 'undo' | 'redo',
  now: number
): JourneyManualSnapshotInput | null {
  const targetManual = (entry: JourneyHistoryEntry): boolean =>
    mode === 'undo' ? entry.beforeManual : entry.afterManual
  if (record.scope === 'journey-event') {
    if (record.journeyEntries.length !== 1) return null
    const entry = record.journeyEntries[0]!
    if (entry.kind !== 'journey-event' || entry.eventId === null) return null
    return {
      canvasId: record.canvasId,
      journeyId: record.journeyId,
      now,
      expectedOccupiedFingerprint: record.occupiedFingerprint,
      scope: {
        kind: 'event',
        eventId: entry.eventId,
        placementId: entry.placementId,
        expected: expectedFromJourneyHistory(entry),
        targetIsPositionManual: targetManual(entry)
      }
    }
  }
  const groupEntry = record.journeyEntries.find((entry) => entry.kind === 'journey-group')
  const eventEntries = record.journeyEntries.filter((entry) => entry.kind === 'journey-event')
  if (!groupEntry || groupEntry.eventId !== null) return null
  if (record.journeyEntries.length !== 1 + eventEntries.length) return null
  if (eventEntries.some((entry) => entry.eventId === null)) return null
  if (new Set(eventEntries.map((entry) => entry.eventId!)).size !== eventEntries.length) return null
  return {
    canvasId: record.canvasId,
    journeyId: record.journeyId,
    now,
    expectedOccupiedFingerprint: record.occupiedFingerprint,
    scope: {
      kind: 'group',
      expectedGroup: {
        placementId: groupEntry.placementId,
        expected: expectedFromJourneyHistory(groupEntry),
        targetIsPositionManual: targetManual(groupEntry)
      },
      expectedEvents: eventEntries.map((entry) => ({
        eventId: entry.eventId!,
        placementId: entry.placementId,
        expected: expectedFromJourneyHistory(entry),
        targetIsPositionManual: targetManual(entry)
      }))
    }
  }
}

/**
 * 用 Repository 返回的权威 rows 轮换历史记录的全部 expected（含 updatedAt）与指纹。
 * rows 必须与记录逐行同构（kind / eventId / placementId 一致），否则返回 null——
 * 结构上不可达；显式暴露而不是静默接受错位基线。
 */
function rotateJourneyHistory(
  record: CanvasJourneyUnpinUndoRecord,
  result: JourneyManualSnapshotResult
): JourneyHistoryRotation | null {
  const rows = result.rows
  if (rows.length !== record.journeyEntries.length) return null
  const byPlacementId = new Map(rows.map((row) => [row.placementId, row]))
  if (byPlacementId.size !== rows.length) return null
  const rotated: JourneyHistoryEntry[] = []
  for (const entry of record.journeyEntries) {
    const row = byPlacementId.get(entry.placementId)
    if (!row) return null
    const expectedKind = entry.kind === 'journey-group' ? 'group' : 'event'
    if (row.kind !== expectedKind || row.eventId !== entry.eventId) return null
    rotated.push({
      ...entry,
      expected: {
        positionX: row.after.positionX,
        positionY: row.after.positionY,
        updatedAt: row.after.updatedAt,
        isPositionManual: row.after.isPositionManual
      }
    })
  }
  return {
    journeyEntries: rotated,
    occupiedFingerprint: result.occupiedFingerprint
  }
}

/** 稳定 eventId 排序（UTF-16 码元序，与 Repository 返回顺序口径一致）。 */
function compareJourneyEventId(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** 从数据库权威摆位构建 Repository expected 快照（manual 永远来自实际值）。 */
function expectedOfPlacement(placement: JourneyPlacement): JourneyPlacementExpected {
  return {
    expectedPositionX: placement.positionX,
    expectedPositionY: placement.positionY,
    expectedUpdatedAt: placement.updatedAt,
    expectedIsPositionManual: placement.isPositionManual
  }
}

/** 校验 Renderer 可选 expected（只比对坐标与 updated_at；不接收 manual / 目标坐标）。 */
function assertExpectedPlacement(
  placement: JourneyPlacement,
  expected: { positionX: number; positionY: number; updatedAt: number },
  label: string
): void {
  if (
    placement.positionX !== expected.positionX ||
    placement.positionY !== expected.positionY ||
    placement.updatedAt !== expected.updatedAt
  ) {
    throw new ApplicationError(
      'STALE_RECORD',
      `STALE_RECORD: ${label} placement changed since expected snapshot`
    )
  }
}

/** 单行 Unpin 权威前后快照（DTO 化）；before/after 各自独立对象。 */
function rowSnapshot(
  kind: 'group' | 'event',
  eventId: string | null,
  before: JourneyPlacement,
  after: JourneyPlacement,
  changed: boolean
): CanvasJourneyUnpinRowSnapshot {
  return {
    kind,
    eventId,
    before: placementDto(before),
    after: placementDto(after),
    changed
  }
}

function assertFinitePosition(positionX: number, positionY: number): void {
  if (!Number.isFinite(positionX) || !Number.isFinite(positionY)) {
    throw new ApplicationError('VALIDATION_ERROR', 'position must be finite numbers')
  }
}

function placementDto(placement: JourneyPlacement) {
  return {
    id: placement.id,
    canvas_id: placement.canvasId,
    journey_id: placement.journeyId,
    event_id: placement.eventId,
    position_x: placement.positionX,
    position_y: placement.positionY,
    width: placement.width,
    height: placement.height,
    z_index: placement.zIndex,
    collapsed: placement.collapsed,
    is_position_manual: placement.isPositionManual,
    updated_at: placement.updatedAt
  }
}

function journeyDto(journey: AgentJourney) {
  return {
    id: journey.id,
    title: journey.title,
    goal: journey.goal,
    status: journey.status,
    source_agent: journey.sourceAgent,
    model: journey.model,
    created_at: journey.createdAt,
    updated_at: journey.updatedAt,
    completed_at: journey.completedAt
  }
}

function journeyEventDto(event: AgentJourneyEvent) {
  return {
    id: event.id,
    journey_id: event.journeyId,
    sequence: event.sequence,
    event_type: event.eventType,
    role: event.role,
    status: event.status,
    title: event.title,
    summary: event.summary,
    content: event.content,
    reason: event.reason,
    source_agent: event.sourceAgent,
    model: event.model,
    // Canvas 侧此前也断链——节点要显示「2 个文件 · 3 项验证」
    // 这类关键辅助信息，Inspector 要展示证据来源，都得先拿到这两个字段。
    evidence_level: event.evidenceLevel,
    occurred_at: event.occurredAt,
    updated_at: event.updatedAt,
    metadata: parseJourneyMetadataJson(event.metadata)
  }
}

function journeyEdgeDto(edge: AgentJourneyEdge) {
  return {
    id: edge.id,
    journey_id: edge.journeyId,
    from_event_id: edge.fromEventId,
    to_event_id: edge.toEventId,
    relationship_type: edge.relationshipType,
    created_at: edge.createdAt
  }
}
