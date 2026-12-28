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
/** 旧持久化状态基线：坐标 + updated_at 联合 CAS，绝不单独依赖毫秒时间戳。 */
export type JourneyPlacementCas = {
  expectedPositionX: number
  expectedPositionY: number
  expectedUpdatedAt: number
}

function withCasConditions(
  conditions: SQL[],
  expected: JourneyPlacementCas | undefined
): SQL[] {
  if (!expected) return conditions
  return [
    ...conditions,
    eq(canvasJourneyPlacements.positionX, expected.expectedPositionX),
    eq(canvasJourneyPlacements.positionY, expected.expectedPositionY),
    eq(canvasJourneyPlacements.updatedAt, expected.expectedUpdatedAt)
  ]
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
