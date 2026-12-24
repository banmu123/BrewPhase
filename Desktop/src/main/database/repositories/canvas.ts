import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { Canvas, CanvasNode, CanvasNodeWithRecord, CanvasNote, CanvasStroke, RecordCarrier } from '../../../shared/contracts'
import { nextNodeOrigin } from '../../../shared/domain/placement'
import type { Db } from '../client'
import { canvasNodes, canvasNotes, canvasStrokes, canvases, records } from '../schema'
import { recordChange } from './sync-log'

/**
 * 画布读写。节点只存世界坐标与引用；同一画布内同一记录只允许一个节点
 * （数据库有唯一索引兜底，这里先查再插，避免把约束错误抛给用户）。
 */

/** iOS `CanvasNodeStore.defaultSize` 的同一套默认尺寸。 */
const DEFAULT_SIZES: Record<RecordCarrier, { width: number; height: number }> = {
  image: { width: 220, height: 280 },
  video: { width: 240, height: 210 },
  link: { width: 240, height: 220 },
  text: { width: 220, height: 170 }
}

export function listCanvases(db: Db): Canvas[] {
  return db.select().from(canvases).orderBy(desc(canvases.updatedAt)).all().map(toCanvas)
}

export function createCanvas(db: Db, deviceId: string, name: string, note = ''): Canvas {
  const id = crypto.randomUUID()
  const at = Date.now()
  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped.insert(canvases).values({ id, name, note, createdAt: at, updatedAt: at }).run()
    recordChange(scoped, { deviceId, entityType: 'canvas', entityId: id, operation: 'create' })
  })
  return toCanvas(db.select().from(canvases).where(eq(canvases.id, id)).get()!)
}

/** 删画布：外键级联带走节点与笔迹，记录不受影响。 */
export function deleteCanvas(db: Db, deviceId: string, id: string): void {
  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped.delete(canvases).where(eq(canvases.id, id)).run()
    recordChange(scoped, { deviceId, entityType: 'canvas', entityId: id, operation: 'delete' })
  })
}

export function listNodes(db: Db, canvasId: string): CanvasNodeWithRecord[] {
  const rows = db
    .select({
      node: canvasNodes,
      title: records.title,
      carrier: records.carrier,
      mediaPath: records.mediaPath,
      previewPath: records.previewPath,
      note: records.note,
      sourceName: records.sourceName,
      summary: records.summary,
      provider: records.provider,
      platformContentID: records.platformContentId,
      /** 远程封面（抓元数据时写入的官方缩略图）：Canvas 卡片没本地预览时用它。 */
      thumbnailURLString: records.thumbnailUrlString,
      urlString: records.urlString,
      recordUpdatedAt: records.updatedAt
    })
    .from(canvasNodes)
    .innerJoin(records, eq(records.id, canvasNodes.recordId))
    .where(eq(canvasNodes.canvasId, canvasId))
    .orderBy(asc(canvasNodes.zIndex), asc(canvasNodes.createdAt))
    .all()

  return rows.map((row) => ({
    ...toNode(row.node),
    recordTitle: row.title,
    recordCarrier: row.carrier,
    recordMediaPath: row.mediaPath,
    recordPreviewPath: row.previewPath,
    recordNote: row.note,
    recordSourceName: row.sourceName,
    recordSummary: row.summary,
    recordProvider: row.provider,
    recordPlatformContentID: row.platformContentID,
    recordThumbnailURL: row.thumbnailURLString,
    recordURLString: row.urlString,
    recordUpdatedAt: row.recordUpdatedAt
  }))
}

export function addNode(db: Db, deviceId: string, canvasId: string, recordId: string): CanvasNode {
  const existing = db
    .select()
    .from(canvasNodes)
    .where(and(eq(canvasNodes.canvasId, canvasId), eq(canvasNodes.recordId, recordId)))
    .get()
  if (existing) return toNode(existing)

  const record = db.select().from(records).where(eq(records.id, recordId)).get()
  if (!record) throw new Error('record not found')
  const canvas = db.select().from(canvases).where(eq(canvases.id, canvasId)).get()
  if (!canvas) throw new Error('canvas not found')

  const size = DEFAULT_SIZES[record.carrier as RecordCarrier] ?? DEFAULT_SIZES.text
  const occupied = db
    .select({ x: canvasNodes.positionX, y: canvasNodes.positionY, width: canvasNodes.width, height: canvasNodes.height })
    .from(canvasNodes)
    .where(eq(canvasNodes.canvasId, canvasId))
    .all()
  // 4 列网格换行：默认参数几乎横着排到第 60 列，MCP 连续添加会排成一条长龙。
  const origin = nextNodeOrigin({ occupied, width: size.width, height: size.height, maxColumns: 4 })
  const maxZ = db
    .select({ z: sql<number>`coalesce(max(${canvasNodes.zIndex}), 0)` })
    .from(canvasNodes)
    .where(eq(canvasNodes.canvasId, canvasId))
    .get()?.z

  const id = crypto.randomUUID()
  const at = Date.now()

  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped
      .insert(canvasNodes)
      .values({
        id,
        canvasId,
        recordId,
        positionX: origin.x,
        positionY: origin.y,
        width: size.width,
        height: size.height,
        zIndex: (maxZ ?? 0) + 1,
        annotation: '',
        isPositionManual: false,
        createdAt: at,
        updatedAt: at
      })
      .run()
    touchCanvas(scoped, canvasId, at)
    recordChange(scoped, { deviceId, entityType: 'canvasNode', entityId: id, operation: 'create' })
    recordChange(scoped, { deviceId, entityType: 'canvas', entityId: canvasId, operation: 'update' })
  })

  return toNode(db.select().from(canvasNodes).where(eq(canvasNodes.id, id)).get()!)
}

/**
 * 写单节点位置。
 *
 * `manual` 必须由调用方显式指定（Phase 3 Batch 1）：
 * - 用户拖拽（`canvas:node:move`）→ `true`（坐标与 `is_position_manual=1` 同事务写入）；
 * - 程序化落位（`canvas:node:place`：addImage / addPicked 搬入视口）→ `false`，
 *   只改坐标并保持 `is_position_manual=0`，不把自动落位误标为手动。
 *
 * 拖动结束才调用：一次拖动只写一次库，过程中只改渲染层的内存状态。
 */
export function moveNode(
  db: Db,
  deviceId: string,
  id: string,
  positionX: number,
  positionY: number,
  manual: boolean
): void {
  if (!Number.isFinite(positionX) || !Number.isFinite(positionY)) throw new Error('invalid position')
  const node = db.select().from(canvasNodes).where(eq(canvasNodes.id, id)).get()
  if (!node) return
  const at = Date.now()

  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped
      .update(canvasNodes)
      .set({ positionX, positionY, isPositionManual: manual, updatedAt: at })
      .where(eq(canvasNodes.id, id))
      .run()
    touchCanvas(scoped, node.canvasId, at)
    recordChange(scoped, { deviceId, entityType: 'canvasNode', entityId: id, operation: 'update' })
  })
}

export type CanvasNodeMove = {
  id: string
  positionX: number
  positionY: number
  /** CAS 预期值：调用方读取到的当前坐标；与库里不一致时整批拒绝。 */
  expectedPositionX: number
  expectedPositionY: number
}

/**
 * 批量挪动（`arrange_canvas_nodes` 用）：一个事务、一次 touchCanvas、逐行 change。
 *
 * 归属与并发保护：
 * - 先校验每个 id 都属于 `canvasId`（缺失/跨画布/重复 id 一律拒绝，零写入）；
 * - UPDATE 条件包含 `canvas_id` 与 before 坐标（CAS）；任何一行 `changes !== 1`
 *   立即抛错并由事务整体回滚，避免覆盖并发修改；
 * - 只允许改 `position_x/position_y`（+ `updated_at`）。
 */
export function moveNodes(
  db: Db,
  deviceId: string,
  canvasId: string,
  updates: readonly CanvasNodeMove[]
): void {
  if (updates.length === 0) return
  const seen = new Set<string>()
  for (const update of updates) {
    if (!Number.isFinite(update.positionX) || !Number.isFinite(update.positionY)) {
      throw new Error('invalid position')
    }
    if (
      !Number.isFinite(update.expectedPositionX) ||
      !Number.isFinite(update.expectedPositionY)
    ) {
      throw new Error('invalid expected position')
    }
    if (seen.has(update.id)) throw new Error(`duplicate canvas node: ${update.id}`)
    seen.add(update.id)
  }
  const at = Date.now()
  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    const rows = scoped
      .select({
        id: canvasNodes.id,
        canvasId: canvasNodes.canvasId,
        positionX: canvasNodes.positionX,
        positionY: canvasNodes.positionY
      })
      .from(canvasNodes)
      .where(inArray(canvasNodes.id, [...seen]))
      .all()
    const owned = new Map(
      rows.filter((row) => row.canvasId === canvasId).map((row) => [row.id, row])
    )
    for (const update of updates) {
      const row = owned.get(update.id)
      if (!row) throw new Error(`canvas node not found in canvas: ${update.id}`)
      if (
        row.positionX !== update.expectedPositionX ||
        row.positionY !== update.expectedPositionY
      ) {
        throw new Error(`canvas node position changed: ${update.id}`)
      }
    }
    for (const update of updates) {
      const result = scoped
        .update(canvasNodes)
        .set({
          positionX: update.positionX,
          positionY: update.positionY,
          // 程序化布局（MCP arrange / 自动整理）永不把节点标成手动固定。
          isPositionManual: false,
          updatedAt: at
        })
        .where(
          and(
            eq(canvasNodes.id, update.id),
            eq(canvasNodes.canvasId, canvasId),
            eq(canvasNodes.positionX, update.expectedPositionX),
            eq(canvasNodes.positionY, update.expectedPositionY)
          )
        )
        .run()
      if (result.changes !== 1) {
        throw new Error(`canvas node position changed: ${update.id}`)
      }
      recordChange(scoped, { deviceId, entityType: 'canvasNode', entityId: update.id, operation: 'update' })
    }
    touchCanvas(scoped, canvasId, at)
  })
}

/** 从画布移除节点：只删引用，源记录原样保留。 */
export function resizeNode(db: Db, deviceId: string, id: string, width: number, height: number): void {
  const at = Date.now()
  const row = db.select().from(canvasNodes).where(eq(canvasNodes.id, id)).get()
  if (!row) return
  db.transaction((tx) => {
    tx.update(canvasNodes).set({ width, height, updatedAt: at }).where(eq(canvasNodes.id, id)).run()
    recordChange(tx, { deviceId, entityType: 'canvasNode', entityId: id, operation: 'update' })
    touchCanvas(tx, row.canvasId, at)
  })
}

export function setAnnotation(db: Db, deviceId: string, id: string, annotation: string): void {
  const at = Date.now()
  const row = db.select().from(canvasNodes).where(eq(canvasNodes.id, id)).get()
  if (!row) return
  db.transaction((tx) => {
    tx.update(canvasNodes)
      .set({ annotation: annotation.trim().slice(0, 2000), updatedAt: at })
      .where(eq(canvasNodes.id, id))
      .run()
    recordChange(tx, { deviceId, entityType: 'canvasNode', entityId: id, operation: 'update' })
    touchCanvas(tx, row.canvasId, at)
  })
}

export function removeNode(db: Db, deviceId: string, id: string): void {
  const node = db.select().from(canvasNodes).where(eq(canvasNodes.id, id)).get()
  if (!node) return
  const at = Date.now()
  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped.delete(canvasNodes).where(eq(canvasNodes.id, id)).run()
    touchCanvas(scoped, node.canvasId, at)
    recordChange(scoped, { deviceId, entityType: 'canvasNode', entityId: id, operation: 'delete' })
  })
}

function touchCanvas(db: Db, canvasId: string, at: number): void {
  db.update(canvases).set({ updatedAt: at }).where(eq(canvases.id, canvasId)).run()
}

type CanvasRow = typeof canvases.$inferSelect
type NodeRow = typeof canvasNodes.$inferSelect

function toCanvas(row: CanvasRow): Canvas {
  return {
    id: row.id,
    name: row.name,
    note: row.note,
    isSample: row.isSample,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function toNode(row: NodeRow): CanvasNode {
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

// MARK: - 便签（画布上的自由想法，独立于 Records）

export function listNotes(db: Db, canvasId: string): CanvasNote[] {
  return db
    .select()
    .from(canvasNotes)
    .where(eq(canvasNotes.canvasId, canvasId))
    .orderBy(asc(canvasNotes.createdAt))
    .all()
    .map(toNote)
}

export function createNote(
  db: Db,
  deviceId: string,
  input: {
    canvasId: string
    positionX: number
    positionY: number
    /** 可选：MCP 一次调用就带正文；Renderer 的新建便签不传，走默认空值。 */
    title?: string
    body?: string
    color?: string
  }
): CanvasNote {
  const id = crypto.randomUUID()
  const at = Date.now()
  db.transaction((tx) => {
    tx.insert(canvasNotes)
      .values({
        id,
        canvasId: input.canvasId,
        title: input.title ?? '',
        body: input.body ?? '',
        color: input.color ?? '#f6f2df',
        positionX: input.positionX,
        positionY: input.positionY,
        createdAt: at,
        updatedAt: at
      })
      .run()
    recordChange(tx, { deviceId, entityType: 'canvasNote', entityId: id, operation: 'create' })
    touchCanvas(tx, input.canvasId, at)
  })
  return toNote(db.select().from(canvasNotes).where(eq(canvasNotes.id, id)).get()!)
}

export function updateNote(db: Db, deviceId: string, note: CanvasNote): CanvasNote {
  const at = Date.now()
  db.transaction((tx) => {
    tx.update(canvasNotes)
      .set({
        title: note.title,
        body: note.body,
        color: note.color,
        positionX: note.positionX,
        positionY: note.positionY,
        width: note.width,
        height: note.height,
        updatedAt: at
      })
      .where(eq(canvasNotes.id, note.id))
      .run()
    recordChange(tx, { deviceId, entityType: 'canvasNote', entityId: note.id, operation: 'update' })
    touchCanvas(tx, note.canvasID, at)
  })
  return toNote(db.select().from(canvasNotes).where(eq(canvasNotes.id, note.id)).get()!)
}

export function removeNote(db: Db, deviceId: string, id: string): void {
  const row = db.select().from(canvasNotes).where(eq(canvasNotes.id, id)).get()
  if (!row) return
  const at = Date.now()
  db.transaction((tx) => {
    tx.delete(canvasNotes).where(eq(canvasNotes.id, id)).run()
    recordChange(tx, { deviceId, entityType: 'canvasNote', entityId: id, operation: 'delete' })
    touchCanvas(tx, row.canvasId, at)
  })
}

// MARK: - 笔迹（自由绘制；points 是世界坐标的扁平数组）

export function listStrokes(db: Db, canvasId: string): CanvasStroke[] {
  return db
    .select()
    .from(canvasStrokes)
    .where(eq(canvasStrokes.canvasId, canvasId))
    .orderBy(asc(canvasStrokes.createdAt))
    .all()
    .map(toStroke)
}

export function saveStroke(db: Db, deviceId: string, stroke: CanvasStroke): CanvasStroke {
  const at = Date.now()
  const values = {
    id: stroke.id,
    canvasId: stroke.canvasID,
    toolType: stroke.toolType,
    points: JSON.stringify(stroke.points),
    color: stroke.color,
    width: stroke.width,
    opacity: stroke.opacity,
    zIndex: stroke.zIndex,
    createdAt: stroke.createdAt,
    updatedAt: at
  }
  db.transaction((tx) => {
    tx.insert(canvasStrokes)
      .values(values)
      .onConflictDoUpdate({ target: canvasStrokes.id, set: { ...values, id: undefined } })
      .run()
    const existed = db.select().from(canvasStrokes).where(eq(canvasStrokes.id, stroke.id)).get()
    recordChange(tx, {
      deviceId,
      entityType: 'canvasStroke',
      entityId: stroke.id,
      operation: existed ? 'update' : 'create'
    })
    touchCanvas(tx, stroke.canvasID, at)
  })
  return toStroke(db.select().from(canvasStrokes).where(eq(canvasStrokes.id, stroke.id)).get()!)
}

export function removeStroke(db: Db, deviceId: string, id: string): void {
  const row = db.select().from(canvasStrokes).where(eq(canvasStrokes.id, id)).get()
  if (!row) return
  const at = Date.now()
  db.transaction((tx) => {
    tx.delete(canvasStrokes).where(eq(canvasStrokes.id, id)).run()
    recordChange(tx, { deviceId, entityType: 'canvasStroke', entityId: id, operation: 'delete' })
    touchCanvas(tx, row.canvasId, at)
  })
}

// MARK: - 画布改名

export function renameCanvas(db: Db, deviceId: string, id: string, name: string): Canvas {
  const at = Date.now()
  db.transaction((tx) => {
    tx.update(canvases).set({ name: name.trim(), updatedAt: at }).where(eq(canvases.id, id)).run()
    recordChange(tx, { deviceId, entityType: 'canvas', entityId: id, operation: 'update' })
  })
  return toCanvas(db.select().from(canvases).where(eq(canvases.id, id)).get()!)
}

// MARK: - 行映射

function toNote(row: typeof canvasNotes.$inferSelect): CanvasNote {
  return {
    id: row.id,
    canvasID: row.canvasId,
    title: row.title,
    body: row.body,
    color: row.color,
    positionX: row.positionX,
    positionY: row.positionY,
    width: row.width,
    height: row.height,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function toStroke(row: typeof canvasStrokes.$inferSelect): CanvasStroke {
  return {
    id: row.id,
    canvasID: row.canvasId,
    toolType: row.toolType === 'eraser' ? 'eraser' : 'pen',
    points: JSON.parse(row.points) as number[],
    color: row.color,
    width: row.width,
    opacity: row.opacity,
    zIndex: row.zIndex,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}
