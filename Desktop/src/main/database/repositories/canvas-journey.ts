import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../client'
import {
  agentJourneyEdges,
  agentJourneyEvents,
  canvasJourneyPlacements,
  journeyRecordLinks
} from '../schema'
import { computeJourneyGeometry, type JourneyGeometry } from '../../../shared/domain/journey-placement-geometry'
import type { Rect } from '../../../shared/domain/placement'
import { canvasArrangeOccupiedFingerprintFromSnapshot } from './canvas-occupied-snapshot'

/**
 * Journey 在画布上的摆位（`canvas_journey_placements`）。
 *
 * **纯展示层**：这里任何写入都不改 `sequence`、`agent_journey_edges`
 * 或 `journey_record_links`——拖动只挪坐标，业务关系一个字节都不动。
 *
 * 一张表两种行，由 `eventId` 是否为空区分：
 * - `eventId === null` → Journey Group 分组行（整组位置/尺寸/折叠）
 * - `eventId !== null` → 组内事件节点行（节点位置）
 * 数据库用两个**部分唯一索引**分别兜底（`(canvas_id, journey_id)` 与
 * `(canvas_id, event_id)`），SQLite 里 `NULL` 不参与普通唯一索引，
 * 所以不能只靠一个 `UNIQUE(canvas_id, event_id)`。
 *
 * 不写 `recordChange`：本表不进 change_log / iOS 同步（local-first）。
 */

export type JourneyPlacement = {
  id: string
  canvasId: string
  journeyId: string
  eventId: string | null
  positionX: number
  positionY: number
  width: number
  height: number
  zIndex: number
  collapsed: boolean
  /** 手动布局标记：分组=整组拖动过；事件=该事件单独拖动过（Migration 27）。 */
  isPositionManual: boolean
  updatedAt: number
}

type Row = typeof canvasJourneyPlacements.$inferSelect

function toPlacement(row: Row): JourneyPlacement {
  return {
    id: row.id,
    canvasId: row.canvasId,
    journeyId: row.journeyId,
    eventId: row.eventId,
    positionX: row.positionX,
    positionY: row.positionY,
    width: row.width,
    height: row.height,
    zIndex: row.zIndex,
    collapsed: row.collapsed,
    isPositionManual: row.isPositionManual,
    updatedAt: row.updatedAt
  }
}

/**
 * 组级自动移动准入（§19 派生谓词）：分组行与组内全部事件行都未被手动固定。
 * 手动整组拖动不受此限；它会把分组与全部事件一起标为 manual=1。
 */
export function isJourneyGroupAutoMovable(
  group: Pick<JourneyPlacement, 'isPositionManual'>,
  events: ReadonlyArray<Pick<JourneyPlacement, 'isPositionManual'>>
): boolean {
  return !group.isPositionManual && events.every((event) => !event.isPositionManual)
}

/** 某块画布上的全部 Journey 摆位（分组行在前，事件行按 sequence 排在后由调用方拼）。 */
export function listPlacements(db: Db, canvasId: string): JourneyPlacement[] {
  return db
    .select()
    .from(canvasJourneyPlacements)
    .where(eq(canvasJourneyPlacements.canvasId, canvasId))
    .all()
    .map(toPlacement)
}

export function getGroupPlacement(
  db: Db,
  canvasId: string,
  journeyId: string
): JourneyPlacement | null {
  const row = db
    .select()
    .from(canvasJourneyPlacements)
    .where(
      and(
        eq(canvasJourneyPlacements.canvasId, canvasId),
        eq(canvasJourneyPlacements.journeyId, journeyId),
        isNull(canvasJourneyPlacements.eventId)
      )
    )
    .get()
  return row ? toPlacement(row) : null
}

export function listEventPlacements(
  db: Db,
  canvasId: string,
  journeyId: string
): JourneyPlacement[] {
  return db
    .select()
    .from(canvasJourneyPlacements)
    .where(
      and(
        eq(canvasJourneyPlacements.canvasId, canvasId),
        eq(canvasJourneyPlacements.journeyId, journeyId),
        sql`${canvasJourneyPlacements.eventId} is not null`
      )
    )
    .all()
    .map(toPlacement)
}

/**
 * 把一条 Journey 放进画布：写分组行，并为每个事件写节点行。
 *
 * 坐标约定（**两种，别混**）：
 * - `group.positionX/Y` 是分组左上角的**画布绝对坐标**；
 * - `nodes[].positionX/Y` 是各事件节点的**画布绝对坐标**
 *   （= 分组原点 + `layoutJourneyEvents` 给出的组内偏移），
 *   与普通 Record Node 同一坐标系，才能共存、对齐、互相连接。
 *
 * 幂等：分组行已存在就只补缺失的事件行（同一块画布重复拖入不报错、不重复）。
 * 返回是否是**首次**放置——调用方据此决定要不要 fit 到视口。
 */
export function placeJourney(
  db: Db,
  input: {
    canvasId: string
    journeyId: string
    group: { positionX: number; positionY: number; width: number; height: number }
    nodes: readonly { eventId: string; positionX: number; positionY: number; width: number; height: number }[]
    now: number
  }
): { created: boolean } {
  const existing = getGroupPlacement(db, input.canvasId, input.journeyId)
  const placedEventIds = new Set(
    listEventPlacements(db, input.canvasId, input.journeyId).map((item) => item.eventId)
  )

  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    if (!existing) {
      scoped
        .insert(canvasJourneyPlacements)
        .values({
          id: crypto.randomUUID(),
          canvasId: input.canvasId,
          journeyId: input.journeyId,
          eventId: null,
          positionX: input.group.positionX,
          positionY: input.group.positionY,
          width: input.group.width,
          height: input.group.height,
          zIndex: 0,
          collapsed: false,
          isPositionManual: false,
          updatedAt: input.now
        })
        .run()
    }
    for (const node of input.nodes) {
      if (placedEventIds.has(node.eventId)) continue
      scoped
        .insert(canvasJourneyPlacements)
        .values({
          id: crypto.randomUUID(),
          canvasId: input.canvasId,
          journeyId: input.journeyId,
          eventId: node.eventId,
          positionX: node.positionX,
          positionY: node.positionY,
          width: node.width,
          height: node.height,
          zIndex: 0,
          collapsed: false,
          isPositionManual: false,
          updatedAt: input.now
        })
        .run()
    }
  })

  return { created: existing === null }
}

/**
 * 挪动分组：只改分组行的绝对位置，组内事件行一并平移（保持相对关系）。
 *
 * `manual` 由调用方显式指定：
 * - `true`（用户手动拖动整组）：分组行与**全部**事件行写 `is_position_manual=1`；
 * - `false`（自动移动）：仅当 `isJourneyGroupAutoMovable` 为真时允许，否则抛错；
 *   所有行的 manual 保持 0。
 */
/**
 * 旧持久化状态基线：坐标 + updated_at 联合 CAS，绝不单独依赖毫秒时间戳。
 *
 * Batch 6.1 扩展：可选 `expectedIsPositionManual`。提供时 SQL UPDATE 的 WHERE
 * 原子追加 `is_position_manual = ?`；省略时旧调用方 SQL 语义完全不变。
 */
export type JourneyPlacementCas = {
  expectedPositionX: number
  expectedPositionY: number
  expectedUpdatedAt: number
  expectedIsPositionManual?: boolean
}

function withCasConditions(
  conditions: SQL[],
  expected: JourneyPlacementCas | undefined
): SQL[] {
  if (!expected) return conditions
  const next = [
    ...conditions,
    eq(canvasJourneyPlacements.positionX, expected.expectedPositionX),
    eq(canvasJourneyPlacements.positionY, expected.expectedPositionY),
    eq(canvasJourneyPlacements.updatedAt, expected.expectedUpdatedAt)
  ]
  if (expected.expectedIsPositionManual !== undefined) {
    next.push(eq(canvasJourneyPlacements.isPositionManual, expected.expectedIsPositionManual))
  }
  return next
}

export type JourneyGroupMoveResult = {
  /** 分组行权威摆位。 */
  group: JourneyPlacement
  /** 同一事务内被 delta 平移后的全部事件行权威摆位（含更新后的 updated_at）。 */
  events: JourneyPlacement[]
}

/**
 * 挪动分组（Batch 5.5.1）：与 `moveJourneyGroup` 同一事务，但同时返回关联
 * Event 的权威 placement，供 Renderer 交接 Event 的 CAS 确认基线。
 */
export function moveJourneyGroupWithEvents(
  db: Db,
  input: {
    canvasId: string
    journeyId: string
    positionX: number
    positionY: number
    now: number
    manual: boolean
    /** 省略时保持旧行为；传入时在 SQL UPDATE 的 WHERE 内原子比对。 */
    expected?: JourneyPlacementCas
  }
): JourneyGroupMoveResult | null {
  return db.transaction((tx) => {
    const scoped = tx as unknown as Db
    const group = getGroupPlacement(scoped, input.canvasId, input.journeyId)
    if (!group) return null
    if (!input.manual) {
      const events = listEventPlacements(scoped, input.canvasId, input.journeyId)
      if (!isJourneyGroupAutoMovable(group, events)) {
        throw new Error('journey group is pinned; automatic move is not allowed')
      }
    }
    const deltaX = input.positionX - group.positionX
    const deltaY = input.positionY - group.positionY
    const baseConditions = [
      eq(canvasJourneyPlacements.canvasId, input.canvasId),
      eq(canvasJourneyPlacements.journeyId, input.journeyId),
      isNull(canvasJourneyPlacements.eventId)
    ]
    const result = scoped
      .update(canvasJourneyPlacements)
      .set({
        positionX: input.positionX,
        positionY: input.positionY,
        isPositionManual: input.manual,
        updatedAt: input.now
      })
      .where(and(...withCasConditions(baseConditions, input.expected)))
      .run()
    if (result.changes !== 1) {
      throw new Error('STALE_RECORD: journey group placement state changed')
    }
    if (deltaX !== 0 || deltaY !== 0 || input.manual) {
      scoped
        .update(canvasJourneyPlacements)
        .set({
          positionX: sql`${canvasJourneyPlacements.positionX} + ${deltaX}`,
          positionY: sql`${canvasJourneyPlacements.positionY} + ${deltaY}`,
          isPositionManual: input.manual,
          updatedAt: input.now
        })
        .where(
          and(
            eq(canvasJourneyPlacements.canvasId, input.canvasId),
            eq(canvasJourneyPlacements.journeyId, input.journeyId),
            sql`${canvasJourneyPlacements.eventId} is not null`
          )
        )
        .run()
    }
    const updatedGroup = getGroupPlacement(scoped, input.canvasId, input.journeyId)
    if (!updatedGroup) return null
    return {
      group: updatedGroup,
      events: listEventPlacements(scoped, input.canvasId, input.journeyId)
    }
  })
}

export function moveJourneyGroup(
  db: Db,
  input: {
    canvasId: string
    journeyId: string
    positionX: number
    positionY: number
    now: number
    manual: boolean
    /** 省略时保持旧行为；传入时在 SQL UPDATE 的 WHERE 内原子比对。 */
    expected?: JourneyPlacementCas
  }
): JourneyPlacement | null {
  return moveJourneyGroupWithEvents(db, input)?.group ?? null
}

/**
 * 挪动单个事件节点：只写这一行，**绝不碰** sequence、业务 Edge 或分组行。
 *
 * `manual` 由调用方显式指定：
 * - `true`（用户手动拖动事件）：本事件行写 `is_position_manual=1`，分组行不变；
 * - `false`（组内自动整理/tidy）：仅当本事件行 manual=0 时允许（分组已固定也允许），
 *   已固定事件抛错、绝不被自动整理覆盖。
 * 无论哪种模式都包在单事务内。
 */
export function moveJourneyEvent(
  db: Db,
  input: {
    canvasId: string
    eventId: string
    positionX: number
    positionY: number
    now: number
    manual: boolean
    /** 省略时保持旧行为；传入时在 SQL UPDATE 的 WHERE 内原子比对。 */
    expected?: JourneyPlacementCas
  }
): JourneyPlacement | null {
  return db.transaction((tx) => {
    const scoped = tx as unknown as Db
    const row = scoped
      .select()
      .from(canvasJourneyPlacements)
      .where(
        and(
          eq(canvasJourneyPlacements.canvasId, input.canvasId),
          eq(canvasJourneyPlacements.eventId, input.eventId)
        )
      )
      .get()
    if (!row) return null
    if (!input.manual && row.isPositionManual) {
      throw new Error('journey event is pinned; automatic move is not allowed')
    }
    const result = scoped
      .update(canvasJourneyPlacements)
      .set({
        positionX: input.positionX,
        positionY: input.positionY,
        isPositionManual: input.manual,
        updatedAt: input.now
      })
      .where(and(...withCasConditions([eq(canvasJourneyPlacements.id, row.id)], input.expected)))
      .run()
    if (result.changes !== 1) {
      throw new Error('STALE_RECORD: journey event placement state changed')
    }
    const updated = scoped
      .select()
      .from(canvasJourneyPlacements)
      .where(eq(canvasJourneyPlacements.id, row.id))
      .get()
    return updated ? toPlacement(updated) : null
  })
}

// ================================================================
// Batch 6.1：Journey Manual Unpin（纯 Manual 标记操作，不动坐标）
// ================================================================

/**
 * 必含 Manual 状态的完整基线快照：Unpin 必须同时用坐标、更新时间与 Manual 状态
 * 在 SQL WHERE 内做 CAS——只比坐标会被「重新固定 / 解除固定」竞态绕过。
 */
export type JourneyPlacementExpected = JourneyPlacementCas & {
  expectedIsPositionManual: boolean
}

/** 单 Event Unpin 输入：必须提供目标归属（Canvas + Journey + Event）与行级 CAS 快照。 */
export type JourneyEventUnpinInput = JourneyPlacementExpected & {
  canvasId: string
  journeyId: string
  eventId: string
  /** 实际写入时的新 `updated_at`（无变化不写入、不推进）。 */
  now: number
}

/** 整组 Unpin 的单个 Event 基线快照。 */
export type JourneyUnpinExpectedEvent = JourneyPlacementExpected & {
  eventId: string
}

/**
 * 整组 Unpin 输入：分组行快照 + **完整** Event 成员集合快照。
 * `expectedEvents` 必须与数据库当前该 Journey 在本画布的 Event 行一一对应
 * （集合比较、顺序无关）；新增/删除/转移任意成员都会整体 STALE 拒绝。
 */
export type JourneyUnpinInput = {
  canvasId: string
  journeyId: string
  now: number
  expectedGroup: JourneyPlacementExpected
  expectedEvents: readonly JourneyUnpinExpectedEvent[]
}

/**
 * 单行 Unpin 前后快照。
 * `changed === false` 时 `before` 与 `after` 内容完全一致（含 `updatedAt`）——该行零写入。
 */
export type JourneyPlacementUnpinSnapshot = {
  before: JourneyPlacement
  after: JourneyPlacement
  /** 本行 `isPositionManual` 是否由 true 实际变为 false。 */
  changed: boolean
}

export type JourneyEventUnpinResult = JourneyPlacementUnpinSnapshot & {
  /**
   * Batch 6.3.1：同一事务内写后（或幂等读取时）计算的权威占用指纹。
   * 供 Batch 6.3.2 登记 History 使用；Batch 6.2 Service 暂不向 Renderer 暴露。
   */
  occupiedFingerprint: string
}

export type JourneyUnpinResult = {
  /** 任意一行 `isPositionManual` 是否由 true 实际变为 false。 */
  changed: boolean
  /** 分组行完整快照。 */
  group: JourneyPlacementUnpinSnapshot
  /** 全部 Event 行完整快照（按 `eventId` 稳定升序；未变化的行同样保留原快照）。 */
  events: JourneyPlacementUnpinSnapshot[]
  /**
   * Batch 6.3.1：同一事务内写后（或幂等读取时）计算的权威占用指纹。
   * 供 Batch 6.3.2 登记 History 使用；Batch 6.2 Service 暂不向 Renderer 暴露。
   */
  occupiedFingerprint: string
}

/**
 * Batch 6.3.1：双向 Manual Snapshot 单行预期（身份 + 完整 CAS 基线）。
 * `placementId` 是 `canvas_journey_placements.id`，必须与数据库实际行一致。
 */
export type JourneyManualSnapshotTarget = {
  placementId: string
  expected: JourneyPlacementExpected
  targetIsPositionManual: boolean
}

export type JourneyManualSnapshotEventTarget = JourneyManualSnapshotTarget & {
  eventId: string
}

/**
 * 双向 Manual Snapshot 作用域：
 * - `event`：只操作单个 Event 行；
 * - `group`：分组行 + **完整** Event 成员集合（必须包含当前全部 Event，
 *   含本次不更新的行），Group 与每个 Event 各自持有独立 target。
 */
export type JourneyManualSnapshotScope =
  | ({ kind: 'event'; eventId: string } & JourneyManualSnapshotTarget)
  | {
      kind: 'group'
      expectedGroup: JourneyManualSnapshotTarget
      expectedEvents: readonly JourneyManualSnapshotEventTarget[]
    }

export type JourneyManualSnapshotInput = {
  canvasId: string
  journeyId: string
  /** 实际写入行的新 `updated_at`（无变化行不写入、不推进）。 */
  now: number
  /** 写入前必须在同一事务内复核的静态占用 / 几何指纹。 */
  expectedOccupiedFingerprint: string
  scope: JourneyManualSnapshotScope
}

export type JourneyManualSnapshotRow = {
  kind: 'group' | 'event'
  eventId: string | null
  placementId: string
  before: JourneyPlacement
  after: JourneyPlacement
  changed: boolean
}

export type JourneyManualSnapshotResult = {
  changed: boolean
  /** 整组：分组行在前，随后全部 Event 行按 eventId 稳定升序（含未变化行）。 */
  rows: JourneyManualSnapshotRow[]
  /** 事务内写后重新计算的权威指纹（对应本次写后 / 无变化状态）。 */
  occupiedFingerprint: string
}

function compareJourneyEventId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** 应用层先验：与 SQL CAS 条件同口径；不一致抛 `STALE_RECORD`（Service 会映射为 STALE_RECORD）。 */
function assertJourneyPlacementSnapshot(
  placement: JourneyPlacement,
  expected: JourneyPlacementExpected,
  label: string
): void {
  if (
    placement.positionX !== expected.expectedPositionX ||
    placement.positionY !== expected.expectedPositionY ||
    placement.updatedAt !== expected.expectedUpdatedAt ||
    placement.isPositionManual !== expected.expectedIsPositionManual
  ) {
    throw new Error(`STALE_RECORD: ${label} placement state changed`)
  }
}

/**
 * 事务内复核 Event 实体归属：即使 placement 行尚未迁移，Event 已被转移到其他
 * Journey 也必须拒绝（Batch 6.1 语义，6.3.1 新原语复用）。
 */
function assertJourneyEventOwnership(
  scoped: Db,
  eventIds: readonly string[],
  journeyId: string,
  message: string
): void {
  if (eventIds.length === 0) return
  const ownerRows = scoped
    .select({ id: agentJourneyEvents.id, journeyId: agentJourneyEvents.journeyId })
    .from(agentJourneyEvents)
    .where(inArray(agentJourneyEvents.id, [...eventIds]))
    .all()
  const journeyByEventId = new Map(ownerRows.map((row) => [row.id, row.journeyId]))
  if (eventIds.some((eventId) => journeyByEventId.get(eventId) !== journeyId)) {
    throw new Error(`STALE_RECORD: ${message}`)
  }
}

/**
 * 在同一 db / transaction 内读取完整几何快照并计算权威指纹。
 * 与 `canvasArrangeOccupiedFingerprint(db, canvasId, [])` 同口径（不排除任何节点）。
 */
function occupiedFingerprintInTransaction(scoped: Db, canvasId: string): string {
  return canvasArrangeOccupiedFingerprintFromSnapshot(
    scoped,
    canvasId,
    [],
    readJourneyGeometryBundle(scoped, canvasId).records
  )
}

/**
 * 事务内单行 Manual 写入（Batch 6.1 Unpin 与 Batch 6.3.1 双向原语共用）：
 * - 目标 Manual 与当前相同 → 零写入、不推进 `updated_at`、`changed:false`，
 *   `before` 与 `after` 同值但为两个独立对象；
 * - 否则只改 `is_position_manual` 与 `updated_at`，坐标 / 尺寸 / zIndex / collapsed /
 *   成员关系不动；UPDATE 的 WHERE 带完整 CAS（placement id、canvas、journey、
 *   event 归属、position_x、position_y、updated_at、is_position_manual）。
 */
function applyJourneyManualWrite(
  scoped: Db,
  before: JourneyPlacement,
  expected: JourneyPlacementExpected,
  targetIsPositionManual: boolean,
  scope: { canvasId: string; journeyId: string; now: number }
): JourneyPlacementUnpinSnapshot {
  if (before.isPositionManual === targetIsPositionManual) {
    return { before, after: { ...before }, changed: false }
  }
  const conditions = [
    eq(canvasJourneyPlacements.id, before.id),
    eq(canvasJourneyPlacements.canvasId, scope.canvasId),
    eq(canvasJourneyPlacements.journeyId, scope.journeyId),
    ...(before.eventId === null
      ? [isNull(canvasJourneyPlacements.eventId)]
      : [eq(canvasJourneyPlacements.eventId, before.eventId)])
  ]
  const result = scoped
    .update(canvasJourneyPlacements)
    .set({ isPositionManual: targetIsPositionManual, updatedAt: scope.now })
    .where(and(...withCasConditions(conditions, expected)))
    .run()
  if (result.changes !== 1) {
    throw new Error('STALE_RECORD: journey placement state changed')
  }
  const updated = scoped
    .select()
    .from(canvasJourneyPlacements)
    .where(eq(canvasJourneyPlacements.id, before.id))
    .get()
  if (!updated) {
    throw new Error('STALE_RECORD: journey placement disappeared after unpin')
  }
  return { before, after: toPlacement(updated), changed: true }
}

/**
 * 单 Event Unpin（Batch 6.1）：把目标 Event 行的 `is_position_manual` 由 1 置 0。
 *
 * - 只改 `is_position_manual` 与 `updated_at`：坐标、分组行、其他事件行、
 *   成员关系、尺寸、折叠状态全部不变；不写 `change_log`、不 touch Canvas。
 * - `updated_at` 遵循本表既有规范：任何实际写入都推进为 `now`；无变化不写。
 * - 约定：
 *   - 目标行不存在（含跨 Canvas / 不属于该 Journey / 已删除）→ 返回 `null`，零写入；
 *   - 行存在但坐标 / `updated_at` / Manual 任一与预期不符 → 抛 `STALE_RECORD`，零写入；
 *   - 行存在且快照一致、当前本就未固定（expected=false）→ `changed:false` 幂等返回，零写入；
 *   - 行已固定（expected=true）→ UPDATE 后返回 `changed:true` 与完整 before/after。
 */
export function unpinJourneyEvent(
  db: Db,
  input: JourneyEventUnpinInput
): JourneyEventUnpinResult | null {
  const expected: JourneyPlacementExpected = {
    expectedPositionX: input.expectedPositionX,
    expectedPositionY: input.expectedPositionY,
    expectedUpdatedAt: input.expectedUpdatedAt,
    expectedIsPositionManual: input.expectedIsPositionManual
  }
  return db.transaction((tx) => {
    const scoped = tx as unknown as Db
    const row = scoped
      .select()
      .from(canvasJourneyPlacements)
      .where(
        and(
          eq(canvasJourneyPlacements.canvasId, input.canvasId),
          eq(canvasJourneyPlacements.journeyId, input.journeyId),
          eq(canvasJourneyPlacements.eventId, input.eventId)
        )
      )
      .get()
    if (!row) return null
    // 归属复核：Event 已被转移到其他 Journey 时（即使 placement 行尚未迁移）拒绝
    assertJourneyEventOwnership(
      scoped,
      [input.eventId],
      input.journeyId,
      'journey event ownership changed'
    )
    const before = toPlacement(row)
    assertJourneyPlacementSnapshot(before, expected, 'journey event')
    const snapshot = applyJourneyManualWrite(scoped, before, expected, false, {
      canvasId: input.canvasId,
      journeyId: input.journeyId,
      now: input.now
    })
    return {
      ...snapshot,
      // 事务内写后（或幂等读取时）的权威指纹：Batch 6.3.2 History 登记的精确基线。
      occupiedFingerprint: occupiedFingerprintInTransaction(scoped, input.canvasId)
    }
  })
}

/**
 * 整组 Journey Unpin（Batch 6.1）：**整组解除固定 = 分组行 + 该 Journey 全部 Event 行
 * 统一 `is_position_manual = 0`**。
 *
 * 单事务执行（顺序固定）：
 * 1. 读分组行（不存在返回 `null`）；
 * 2. 读全部 Event 行并按 `eventId` 稳定排序；
 * 3. 完整成员集合校验：当前 Event ID 集合与 `expectedEvents` 必须完全一致，
 *    且每个 Event 仍归属该 Journey（已转移到其他 Journey 也拒绝）；
 * 4. 逐行校验完整 expected 快照（坐标 / `updated_at` / Manual）；
 * 5. 仅对仍固定（manual=1）的行执行带完整 CAS 的条件 UPDATE，并逐行校验 changes===1；
 * 6. 读回权威行，返回逐行 before/after 完整快照（混合初始状态原样保留）。
 *
 * 任意一行失败（CAS 不匹配、成员集合变化、SQL 约束/触发器错误）整个事务回滚，
 * 不会留下部分解除。无任何 manual 需要清除时 `changed:false`、零写入（不推进 `updated_at`）。
 * 不写 `change_log`、不 touch Canvas、不修改坐标 / 成员关系 / 尺寸 / 折叠等字段。
 */
export function unpinJourney(
  db: Db,
  input: JourneyUnpinInput
): JourneyUnpinResult | null {
  const expectedByEventId = new Map<string, JourneyUnpinExpectedEvent>()
  for (const item of input.expectedEvents) {
    if (expectedByEventId.has(item.eventId)) {
      throw new Error(`journey unpin expected events contain duplicate eventId: ${item.eventId}`)
    }
    expectedByEventId.set(item.eventId, item)
  }
  const expectedEventIds = [...expectedByEventId.keys()].sort(compareJourneyEventId)

  return db.transaction((tx) => {
    const scoped = tx as unknown as Db

    // 1. 分组行（event_id IS NULL）
    const groupRow = getGroupPlacement(scoped, input.canvasId, input.journeyId)
    if (!groupRow) return null

    // 2. 全部 Event 行，按 eventId 稳定排序（不依赖 SQL 未指定的默认行顺序）
    const eventRows = listEventPlacements(scoped, input.canvasId, input.journeyId)
      .sort((a, b) => compareJourneyEventId(a.eventId!, b.eventId!))
    const actualEventIds = eventRows.map((row) => row.eventId!)

    // 3. 完整成员集合校验：新增 / 删除 / 转移任意成员都整体拒绝
    if (
      actualEventIds.length !== expectedEventIds.length ||
      actualEventIds.some((eventId, index) => eventId !== expectedEventIds[index])
    ) {
      throw new Error('STALE_RECORD: journey placement member set changed')
    }
    // Event 归属复核：事件已被转移到其他 Journey 时即使 placement 行尚未迁移也拒绝
    assertJourneyEventOwnership(
      scoped,
      actualEventIds,
      input.journeyId,
      'journey placement event ownership changed'
    )

    // 4. 逐行完整快照校验
    assertJourneyPlacementSnapshot(groupRow, input.expectedGroup, 'journey group')
    for (const row of eventRows) {
      const expected = expectedByEventId.get(row.eventId!)
      if (!expected) throw new Error('STALE_RECORD: journey placement member set changed')
      assertJourneyPlacementSnapshot(row, expected, 'journey event')
    }

    // 5. 只对仍固定的行做条件 UPDATE；未固定的行零写入（Batch 6.3.1 共享 helper）
    const scope = { canvasId: input.canvasId, journeyId: input.journeyId, now: input.now }
    const group = applyJourneyManualWrite(scoped, groupRow, input.expectedGroup, false, scope)
    const events = eventRows.map((row) =>
      applyJourneyManualWrite(
        scoped,
        row,
        expectedByEventId.get(row.eventId!)!,
        false,
        scope
      )
    )

    // 6. 返回完整 before/after 快照（含未变化行）与事务内写后权威指纹
    return {
      changed: group.changed || events.some((item) => item.changed),
      group,
      events,
      occupiedFingerprint: occupiedFingerprintInTransaction(scoped, input.canvasId)
    }
  })
}

/**
 * 双向 Journey Manual Snapshot 原语（Batch 6.3.1）：
 * 在单事务内把指定行（单 Event 或 Group + 完整 Event 成员集合）的
 * `is_position_manual` 从当前状态切换到每行独立的 `targetIsPositionManual`。
 *
 * 仅供内部 History Service（Batch 6.3.2 Undo / Redo）使用，不作为 Renderer
 * 写接口公开；Batch 6.1 的 `unpinJourneyEvent` / `unpinJourney` 语义保持不变。
 *
 * 事务内顺序：
 * 1. 读权威行（缺失返回 `null`；身份 / 成员集合 / 归属不符抛 `STALE_RECORD`）；
 * 2. 逐行校验 expected 快照（坐标 / `updated_at` / Manual）；
 * 3. 以同一 db / transaction 计算当前指纹并与 `expectedOccupiedFingerprint` 比对；
 * 4. 只对目标 Manual 与当前不同的行执行带完整 CAS 的条件 UPDATE（无变化行零写入、
 *    不推进 `updated_at`）；
 * 5. 读回权威行（返回完整 before/after，含未变化行）；
 * 6. 在同一事务内重新计算写后指纹并返回（提交前完成）。
 *
 * 任意一步失败整个事务回滚；不写 `change_log`、不 touch Canvas、不修改坐标 /
 * 尺寸 / zIndex / collapsed / 成员关系。
 */
export function applyJourneyManualSnapshot(
  db: Db,
  input: JourneyManualSnapshotInput
): JourneyManualSnapshotResult | null {
  const scope = input.scope
  if (scope.kind === 'group') {
    const seenEventIds = new Set<string>()
    for (const item of scope.expectedEvents) {
      if (seenEventIds.has(item.eventId)) {
        throw new Error(
          `journey manual snapshot expected events contain duplicate eventId: ${item.eventId}`
        )
      }
      seenEventIds.add(item.eventId)
    }
  }

  return db.transaction((tx) => {
    const scoped = tx as unknown as Db

    if (scope.kind === 'event') {
      const row = scoped
        .select()
        .from(canvasJourneyPlacements)
        .where(eq(canvasJourneyPlacements.id, scope.placementId))
        .get()
      if (!row) return null
      // Canvas / Journey / Event / Placement 四重身份必须全部一致（拒绝跨 Canvas / Journey 写入）
      if (
        row.canvasId !== input.canvasId ||
        row.journeyId !== input.journeyId ||
        row.eventId !== scope.eventId
      ) {
        throw new Error('STALE_RECORD: journey event placement identity changed')
      }
      assertJourneyEventOwnership(
        scoped,
        [scope.eventId],
        input.journeyId,
        'journey event ownership changed'
      )
      const before = toPlacement(row)
      assertJourneyPlacementSnapshot(before, scope.expected, 'journey event')
      if (occupiedFingerprintInTransaction(scoped, input.canvasId) !== input.expectedOccupiedFingerprint) {
        throw new Error('STALE_RECORD: canvas occupied fingerprint changed')
      }
      const snapshot = applyJourneyManualWrite(
        scoped,
        before,
        scope.expected,
        scope.targetIsPositionManual,
        { canvasId: input.canvasId, journeyId: input.journeyId, now: input.now }
      )
      return {
        changed: snapshot.changed,
        rows: [
          {
            kind: 'event' as const,
            eventId: scope.eventId,
            placementId: before.id,
            before: snapshot.before,
            after: snapshot.after,
            changed: snapshot.changed
          }
        ],
        occupiedFingerprint: occupiedFingerprintInTransaction(scoped, input.canvasId)
      }
    }

    // Group scope：分组行 + 完整 Event 成员集合（含本次不更新的行）
    const groupRow = getGroupPlacement(scoped, input.canvasId, input.journeyId)
    if (!groupRow) return null
    if (groupRow.id !== scope.expectedGroup.placementId) {
      throw new Error('STALE_RECORD: journey group placement identity changed')
    }
    const eventRows = listEventPlacements(scoped, input.canvasId, input.journeyId).sort((a, b) =>
      compareJourneyEventId(a.eventId!, b.eventId!)
    )
    const actualEventIds = eventRows.map((row) => row.eventId!)
    const expectedSorted = [...scope.expectedEvents].sort((a, b) =>
      compareJourneyEventId(a.eventId, b.eventId)
    )
    if (
      actualEventIds.length !== expectedSorted.length ||
      actualEventIds.some((eventId, index) => eventId !== expectedSorted[index].eventId)
    ) {
      throw new Error('STALE_RECORD: journey placement member set changed')
    }
    assertJourneyEventOwnership(
      scoped,
      actualEventIds,
      input.journeyId,
      'journey placement event ownership changed'
    )
    assertJourneyPlacementSnapshot(groupRow, scope.expectedGroup.expected, 'journey group')
    const expectedByEventId = new Map(expectedSorted.map((item) => [item.eventId, item]))
    for (const row of eventRows) {
      const item = expectedByEventId.get(row.eventId!)!
      if (row.id !== item.placementId) {
        throw new Error('STALE_RECORD: journey event placement identity changed')
      }
      assertJourneyPlacementSnapshot(row, item.expected, 'journey event')
    }
    if (occupiedFingerprintInTransaction(scoped, input.canvasId) !== input.expectedOccupiedFingerprint) {
      throw new Error('STALE_RECORD: canvas occupied fingerprint changed')
    }

    const writeScope = { canvasId: input.canvasId, journeyId: input.journeyId, now: input.now }
    const groupSnapshot = applyJourneyManualWrite(
      scoped,
      groupRow,
      scope.expectedGroup.expected,
      scope.expectedGroup.targetIsPositionManual,
      writeScope
    )
    const eventSnapshots = eventRows.map((row) => {
      const item = expectedByEventId.get(row.eventId!)!
      const snapshot = applyJourneyManualWrite(
        scoped,
        row,
        item.expected,
        item.targetIsPositionManual,
        writeScope
      )
      return {
        kind: 'event' as const,
        eventId: row.eventId,
        placementId: row.id,
        before: snapshot.before,
        after: snapshot.after,
        changed: snapshot.changed
      }
    })
    const rows: JourneyManualSnapshotRow[] = [
      {
        kind: 'group',
        eventId: null,
        placementId: groupRow.id,
        before: groupSnapshot.before,
        after: groupSnapshot.after,
        changed: groupSnapshot.changed
      },
      ...eventSnapshots
    ]
    return {
      changed: rows.some((row) => row.changed),
      rows,
      occupiedFingerprint: occupiedFingerprintInTransaction(scoped, input.canvasId)
    }
  })
}

/** 折叠 / 展开整组：只改分组行，事件行位置不动。 */
export function setJourneyCollapsed(
  db: Db,
  input: { canvasId: string; journeyId: string; collapsed: boolean; now: number }
): JourneyPlacement | null {
  const group = getGroupPlacement(db, input.canvasId, input.journeyId)
  if (!group) return null
  db.update(canvasJourneyPlacements)
    .set({ collapsed: input.collapsed, updatedAt: input.now })
    .where(eq(canvasJourneyPlacements.id, group.id))
    .run()
  return getGroupPlacement(db, input.canvasId, input.journeyId)
}

/**
 * 把 Journey 从画布移除：删分组行 + 事件行。
 * **只删摆位**——Journey、事件、关系、笔记一律保留（画布是视图，不是数据归属）。
 */
export function removeJourneyFromCanvas(
  db: Db,
  canvasId: string,
  journeyId: string
): { removed: boolean } {
  const group = getGroupPlacement(db, canvasId, journeyId)
  if (!group) return { removed: false }
  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped
      .delete(canvasJourneyPlacements)
      .where(
        and(
          eq(canvasJourneyPlacements.canvasId, canvasId),
          eq(canvasJourneyPlacements.journeyId, journeyId)
        )
      )
      .run()
  })
  return { removed: true }
}

/** 分组行 + 事件行一起读，供渲染层一次性拿到摆位。 */
export function readPlacementBundle(
  db: Db,
  canvasId: string,
  journeyId: string
): { group: JourneyPlacement | null; events: JourneyPlacement[] } {
  return {
    group: getGroupPlacement(db, canvasId, journeyId),
    events: listEventPlacements(db, canvasId, journeyId)
  }
}

export type JourneyGeometryRecord = {
  journeyId: string
  geometry: JourneyGeometry
  /** 该 Journey 全部几何输入 + 派生占用的确定性指纹片段。 */
  fingerprint: string
}

export type JourneyGeometryBundle = {
  records: readonly JourneyGeometryRecord[]
  /** 全部 Journey 的静态占用矩形（托盘 ∪ 超出托盘的可见 Event 部分）。 */
  occupied: Rect[]
}

/**
 * 从真实数据库读取一块画布所有 Journey 的几何输入，并用统一 Geometry Domain
 * 计算实际视觉占用与确定性指纹。
 *
 * 指纹纳入：分组行（ID/位置/基础尺寸/collapsed/manual）、事件摆位行
 * （ID/eventId/位置/尺寸/manual）、事件 sequence、业务边（ID/两端/类型）、
 * 跨记录关系（ID/event/record/类型）以及派生 occupied 矩形。
 * 任何会影响空间的输入变化都会改变指纹，从而使基于旧快照的 LayoutPlan 失效。
 */
export function readJourneyGeometryBundle(db: Db, canvasId: string): JourneyGeometryBundle {
  const placements = listPlacements(db, canvasId)
  const groups = placements
    .filter((item) => item.eventId === null)
    .sort((a, b) => a.journeyId.localeCompare(b.journeyId) || a.id.localeCompare(b.id))
  if (groups.length === 0) return { records: [], occupied: [] }

  const journeyIds = groups.map((group) => group.journeyId)
  const eventRows = db
    .select({
      id: agentJourneyEvents.id,
      journeyId: agentJourneyEvents.journeyId,
      sequence: agentJourneyEvents.sequence
    })
    .from(agentJourneyEvents)
    .where(inArray(agentJourneyEvents.journeyId, journeyIds))
    .orderBy(asc(agentJourneyEvents.id))
    .all()
  const edgeRows = db
    .select({
      id: agentJourneyEdges.id,
      journeyId: agentJourneyEdges.journeyId,
      fromEventId: agentJourneyEdges.fromEventId,
      toEventId: agentJourneyEdges.toEventId,
      relationshipType: agentJourneyEdges.relationshipType
    })
    .from(agentJourneyEdges)
    .where(inArray(agentJourneyEdges.journeyId, journeyIds))
    .orderBy(asc(agentJourneyEdges.id))
    .all()
  const linkRows = db
    .select({
      id: journeyRecordLinks.id,
      journeyId: journeyRecordLinks.journeyId,
      eventId: journeyRecordLinks.eventId,
      recordId: journeyRecordLinks.recordId,
      relationshipType: journeyRecordLinks.relationshipType
    })
    .from(journeyRecordLinks)
    .where(inArray(journeyRecordLinks.journeyId, journeyIds))
    .orderBy(asc(journeyRecordLinks.id))
    .all()

  const sequenceByEvent = new Map(eventRows.map((row) => [row.id, row.sequence]))
  const records: JourneyGeometryRecord[] = []
  const occupied: Rect[] = []

  for (const group of groups) {
    const groupEvents = placements
      .filter((item) => item.eventId !== null && item.journeyId === group.journeyId)
      .sort((a, b) => a.id.localeCompare(b.id))
    const edges = edgeRows.filter((row) => row.journeyId === group.journeyId)
    const links = linkRows.filter((row) => row.journeyId === group.journeyId)
    const geometry = computeJourneyGeometry({
      originX: group.positionX,
      originY: group.positionY,
      events: groupEvents.map((item) => ({
        eventId: item.eventId!,
        sequence: sequenceByEvent.get(item.eventId!) ?? 0,
        positionX: item.positionX,
        positionY: item.positionY,
        width: item.width,
        height: item.height
      })),
      edges,
      links,
      collapsed: group.collapsed
    })
    const rect = (r: Rect): string => `${r.x},${r.y},${r.width},${r.height}`
    const fingerprint = [
      `jg:${group.id}:${group.journeyId}:${group.positionX},${group.positionY},${group.width},${group.height},${group.collapsed ? 1 : 0},${group.isPositionManual ? 1 : 0}`,
      ...groupEvents.map((item) =>
        `je:${item.id}:${item.eventId}:${item.positionX},${item.positionY},${item.width},${item.height},${item.isPositionManual ? 1 : 0},s:${sequenceByEvent.get(item.eventId!) ?? 0}`
      ),
      ...edges.map((row) => `ee:${row.id}:${row.fromEventId}->${row.toEventId}:${row.relationshipType}`),
      ...links.map((row) => `rl:${row.id}:${row.eventId}->${row.recordId}:${row.relationshipType}`),
      ...geometry.occupiedRects.map((r, index) => `jo:${index}:${rect(r)}`)
    ].join('|')
    records.push({ journeyId: group.journeyId, geometry, fingerprint })
    occupied.push(...geometry.occupiedRects)
  }
  return { records, occupied }
}
