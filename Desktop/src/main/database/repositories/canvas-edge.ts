import { and, eq } from 'drizzle-orm'
import type { CanvasEdge } from '../../../shared/contracts'
import type { Db } from '../client'
import { canvasEdges, canvasNodes } from '../schema'
import { recordChange } from './sync-log'

/**
 * 画布节点关联边的读写（Desktop-only，同 canvasNote 模式：写 change_log
 * 仅为 wipe 一致性，iOS 无对应模型不消费）。
 *
 * 同一画布同一对节点只允许一条边：写入前把两端规范化成字典序，
 * 数据库的 (canvas_id, from_node_id, to_node_id) 唯一索引兜底。
 */

export type CanvasEdgeRow = {
  id: string
  canvasId: string
  fromNodeId: string
  toNodeId: string
  relationshipType: string
  createdAt: number
  updatedAt: number
}

function toEdge(row: typeof canvasEdges.$inferSelect): CanvasEdge {
  return {
    id: row.id,
    canvasID: row.canvasId,
    fromNodeID: row.fromNodeId,
    toNodeID: row.toNodeId,
    relationshipType: row.relationshipType,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

/** 两端字典序规范化：(b, a) 与 (a, b) 是同一条边。 */
export function canonicalPair(a: string, b: string): { from: string; to: string } {
  return a <= b ? { from: a, to: b } : { from: b, to: a }
}

export function listEdges(db: Db, canvasId: string): CanvasEdge[] {
  return db
    .select()
    .from(canvasEdges)
    .where(eq(canvasEdges.canvasId, canvasId))
    .all()
    .map(toEdge)
}

/**
 * 建边。两端必须是**同一画布**上的节点且不是自己；已存在的同对边
 * 原样返回（`created: false`），关系类型不同的重复请求也只保留首条——
 * 改关系类型走后续的更新，不在这条路径里做覆盖。
 */
export function linkNodes(
  db: Db,
  deviceId: string,
  canvasId: string,
  fromNodeId: string,
  toNodeId: string,
  relationshipType: string
): { edge: CanvasEdge; created: boolean } {
  if (fromNodeId === toNodeId) throw new Error('cannot link a node to itself')
  const a = db
    .select({ canvasId: canvasNodes.canvasId })
    .from(canvasNodes)
    .where(eq(canvasNodes.id, fromNodeId))
    .get()
  const b = db
    .select({ canvasId: canvasNodes.canvasId })
    .from(canvasNodes)
    .where(eq(canvasNodes.id, toNodeId))
    .get()
  if (!a || !b) throw new Error('node not found')
  if (a.canvasId !== canvasId || b.canvasId !== canvasId) {
    throw new Error('both nodes must belong to the given canvas')
  }

  const pair = canonicalPair(fromNodeId, toNodeId)
  const existing = db
    .select()
    .from(canvasEdges)
    .where(
      and(
        eq(canvasEdges.canvasId, canvasId),
        eq(canvasEdges.fromNodeId, pair.from),
        eq(canvasEdges.toNodeId, pair.to)
      )
    )
    .get()
  if (existing) return { edge: toEdge(existing), created: false }

  const id = crypto.randomUUID()
  const at = Date.now()
  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped
      .insert(canvasEdges)
      .values({
        id,
        canvasId,
        fromNodeId: pair.from,
        toNodeId: pair.to,
        relationshipType: relationshipType.trim() || 'related',
        createdAt: at,
        updatedAt: at
      })
      .run()
    recordChange(scoped, { deviceId, entityType: 'canvasEdge', entityId: id, operation: 'create' })
  })
  return { edge: toEdge(db.select().from(canvasEdges).where(eq(canvasEdges.id, id)).get()!), created: true }
}

/** 解链。幂等：本来就没有这条边也返回 removed=false，不报错。 */
export function unlinkNodes(
  db: Db,
  deviceId: string,
  canvasId: string,
  fromNodeId: string,
  toNodeId: string
): { removed: boolean } {
  if (fromNodeId === toNodeId) return { removed: false }
  const pair = canonicalPair(fromNodeId, toNodeId)
  const existing = db
    .select({ id: canvasEdges.id })
    .from(canvasEdges)
    .where(
      and(
        eq(canvasEdges.canvasId, canvasId),
        eq(canvasEdges.fromNodeId, pair.from),
        eq(canvasEdges.toNodeId, pair.to)
      )
    )
    .get()
  if (!existing) return { removed: false }
  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped.delete(canvasEdges).where(eq(canvasEdges.id, existing.id)).run()
    recordChange(scoped, { deviceId, entityType: 'canvasEdge', entityId: existing.id, operation: 'delete' })
  })
  return { removed: true }
}
