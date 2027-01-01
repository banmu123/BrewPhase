import { asc, eq } from 'drizzle-orm'
import type { Db } from '../client'
import { canvasNodes, canvasNotes } from '../schema'
import {
  calculateCanvasArrangeOccupiedFingerprint,
  type CanvasOccupiedFingerprintJourney
} from './canvas-occupied-fingerprint'

/**
 * Phase 3 Batch 6.3.1：Canvas 静态占用指纹的 Repository 数据读取层。
 *
 * 只负责从指定 db / transaction 读取节点与便签的权威快照并交给纯计算层；
 * Journey geometry fingerprints 由调用方注入（`canvas.ts` 从
 * `readJourneyGeometryBundle` 读取，`canvas-journey.ts` 在同一事务内读取），
 * 从而保持依赖方向单向：canvas.ts → canvas-journey.ts，canvas-journey.ts →
 * 本模块 → 纯计算模块，不产生循环依赖，也不复制指纹算法。
 *
 * 查询排序（`orderBy(asc(id))`）与抽取前完全一致；纯计算层仍会按同一
 * id 码元序复排，确保结果不依赖 SQL 默认返回顺序。
 */
export function canvasArrangeOccupiedFingerprintFromSnapshot(
  db: Db,
  canvasId: string,
  excludedNodeIds: readonly string[],
  journeys: readonly CanvasOccupiedFingerprintJourney[]
): string {
  const nodeRows = db
    .select({
      id: canvasNodes.id,
      positionX: canvasNodes.positionX,
      positionY: canvasNodes.positionY,
      width: canvasNodes.width,
      height: canvasNodes.height,
      isPositionManual: canvasNodes.isPositionManual
    })
    .from(canvasNodes)
    .where(eq(canvasNodes.canvasId, canvasId))
    .orderBy(asc(canvasNodes.id))
    .all()
  const noteRows = db
    .select({
      id: canvasNotes.id,
      positionX: canvasNotes.positionX,
      positionY: canvasNotes.positionY,
      width: canvasNotes.width,
      height: canvasNotes.height
    })
    .from(canvasNotes)
    .where(eq(canvasNotes.canvasId, canvasId))
    .orderBy(asc(canvasNotes.id))
    .all()
  return calculateCanvasArrangeOccupiedFingerprint({
    nodes: nodeRows,
    notes: noteRows,
    journeys,
    excludedNodeIds
  })
}
