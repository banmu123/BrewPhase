import { and, desc, eq, inArray, or } from 'drizzle-orm'
import { z, ZodError } from 'zod'
import {
  createRecordRelationInputSchema,
  recordRelationTypeSchema,
  relationEvidenceSchema,
  relationQueryOptionsSchema,
  type RecordRelation,
  type RecordRelationSource,
  type RecordRelationStatus,
  type RecordRelationType,
  type RelationEvidence,
  type RelationQueryOptions
} from '../../../shared/contracts/entities/record-relation'
import { canonicalRelationEndpoints } from '../../../shared/domain/record-relation'
import type { Db } from '../client'
import { recordRelations, records } from '../schema'

/**
 * 全局 Record ↔ Record 关系仓储（Knowledge Network P0）。
 *
 * 领域边界：
 * - 两端直接指向 records，与 Canvas / Journey 无外键、无生命周期耦合；
 * - 写操作**不写 change_log / sync_meta**——本地知识资产，本阶段不进同步协议；
 * - 对称关系在写入边界规范化端点（与调用方无关），有向关系保留原始方向；
 * - 重复写入返回已存在的那条（`created: false`），数据库唯一索引兜底并发。
 *
 * 本阶段刻意不提供修改状态 / 修改关系的方法：proposed → confirmed/rejected
 * 的审核规则属于 P1，不能用一个通用 update 绕过未来的权限控制。
 */

export type RecordRelationErrorCode = 'VALIDATION_ERROR' | 'NOT_FOUND'

export class RecordRelationError extends Error {
  constructor(
    readonly code: RecordRelationErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'RecordRelationError'
  }
}

export type CreateRecordRelationResult = {
  relation: RecordRelation
  /** false = 相同端点 + 类型已存在，返回的是原记录。 */
  created: boolean
}

const recordIdSchema = z.string().uuid()

const pairLookupSchema = z
  .object({
    source_record_id: recordIdSchema,
    target_record_id: recordIdSchema,
    relationship_type: recordRelationTypeSchema
  })
  .strict()

const betweenRecordsSchema = z.array(recordIdSchema).min(2).max(100)

function validationMessage(error: ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ')
}

function parseOrThrow<T>(parse: () => T): T {
  try {
    return parse()
  } catch (error) {
    if (error instanceof ZodError) {
      throw new RecordRelationError('VALIDATION_ERROR', validationMessage(error))
    }
    throw error
  }
}

/**
 * 写入一条关系。
 *
 * 校验顺序：结构（zod）→ 自关联 → 证据只能引用两端 → 两端 Record 真实存在
 * → 插入（唯一索引防重）。存在性检查与插入在同一个事务里，better-sqlite3
 * 同步执行，中间没有可插入的窗口；并发重复写入由唯一索引最终兜底。
 */
export function createRelation(
  db: Db,
  input: unknown,
  now: number = Date.now()
): CreateRecordRelationResult {
  const parsed = parseOrThrow(() => createRecordRelationInputSchema.parse(input))

  const endpoints = canonicalRelationEndpoints(
    parsed.source_record_id,
    parsed.target_record_id,
    parsed.relationship_type
  )
  const sourceRecordID = endpoints.sourceRecordID
  const targetRecordID = endpoints.targetRecordID
  if (sourceRecordID === targetRecordID) {
    throw new RecordRelationError('VALIDATION_ERROR', 'a record cannot relate to itself')
  }
  if (parsed.evidence) {
    const allowed = new Set([sourceRecordID, targetRecordID])
    for (const item of parsed.evidence) {
      if (!allowed.has(item.record_id)) {
        throw new RecordRelationError(
          'VALIDATION_ERROR',
          'evidence may only reference the two records of this relation'
        )
      }
    }
  }

  return db.transaction((tx) => {
    const scoped = tx as unknown as Db
    const ids = [...new Set([sourceRecordID, targetRecordID])]
    const found = scoped
      .select({ id: records.id })
      .from(records)
      .where(inArray(records.id, ids))
      .all()
    if (found.length !== ids.length) {
      throw new RecordRelationError('NOT_FOUND', 'one or both records do not exist')
    }

    const inserted = scoped
      .insert(recordRelations)
      .values({
        id: crypto.randomUUID(),
        sourceRecordId: sourceRecordID,
        targetRecordId: targetRecordID,
        relationshipType: parsed.relationship_type,
        status: parsed.status,
        source: parsed.source,
        reason: parsed.reason,
        evidenceJson: parsed.evidence === null ? null : JSON.stringify(parsed.evidence),
        createdByClientId: parsed.created_by_client_id,
        createdAt: now,
        updatedAt: now,
        reviewedAt: parsed.reviewed_at
      })
      .onConflictDoNothing({
        target: [
          recordRelations.sourceRecordId,
          recordRelations.targetRecordId,
          recordRelations.relationshipType
        ]
      })
      .run()

    const row = scoped
      .select()
      .from(recordRelations)
      .where(
        and(
          eq(recordRelations.sourceRecordId, sourceRecordID),
          eq(recordRelations.targetRecordId, targetRecordID),
          eq(recordRelations.relationshipType, parsed.relationship_type)
        )
      )
      .get()
    if (!row) {
      // 唯一索引兜底后仍读不到，说明数据层出了意料之外的问题，不能静默返回空。
      throw new Error('record relation insert did not produce a row')
    }
    return { relation: toRelation(row), created: inserted.changes > 0 }
  })
}

export function getRelation(db: Db, id: string): RecordRelation | null {
  const row = db.select().from(recordRelations).where(eq(recordRelations.id, id)).get()
  return row ? toRelation(row) : null
}

/**
 * 按单条记录查关系。
 *
 * direction = incoming 只查入向、outgoing 只查出向、both 两端都算
 * （对称关系规范化后只会落在其中一端，both 才能完整读到）。
 */
export function listRelationsForRecord(
  db: Db,
  recordID: string,
  options: RelationQueryOptions = {}
): RecordRelation[] {
  const parsedRecordID = parseOrThrow(() => recordIdSchema.parse(recordID))
  const query = parseOrThrow(() => relationQueryOptionsSchema.parse(options))
  const direction = query.direction

  const endpoint =
    direction === 'incoming'
      ? eq(recordRelations.targetRecordId, parsedRecordID)
      : direction === 'outgoing'
        ? eq(recordRelations.sourceRecordId, parsedRecordID)
        : or(
            eq(recordRelations.sourceRecordId, parsedRecordID),
            eq(recordRelations.targetRecordId, parsedRecordID)
          )
  if (!endpoint) throw new RecordRelationError('VALIDATION_ERROR', 'invalid direction')

  const conditions = [endpoint]
  if (query.relationshipType) {
    conditions.push(eq(recordRelations.relationshipType, query.relationshipType))
  }
  if (query.status) conditions.push(eq(recordRelations.status, query.status))

  return db
    .select()
    .from(recordRelations)
    .where(and(...conditions))
    .orderBy(desc(recordRelations.createdAt), desc(recordRelations.id))
    .limit(query.limit)
    .offset(query.offset)
    .all()
    .map(toRelation)
}

/**
 * 查若干个 Record 之间（两端都在集合内）的关系。
 * 传两个 id 即「这两个记录之间的关系」，有向关系两个方向各是一条。
 */
export function listRelationsBetween(
  db: Db,
  recordIDs: string[],
  options: RelationQueryOptions = {}
): RecordRelation[] {
  const parsedIDs = parseOrThrow(() => betweenRecordsSchema.parse(recordIDs))
  const uniqueIDs = [...new Set(parsedIDs)]
  if (uniqueIDs.length < 2) {
    throw new RecordRelationError('VALIDATION_ERROR', 'at least two distinct record ids are required')
  }
  const query = parseOrThrow(() => relationQueryOptionsSchema.parse(options))

  const conditions = [
    inArray(recordRelations.sourceRecordId, uniqueIDs),
    inArray(recordRelations.targetRecordId, uniqueIDs)
  ]
  if (query.relationshipType) {
    conditions.push(eq(recordRelations.relationshipType, query.relationshipType))
  }
  if (query.status) conditions.push(eq(recordRelations.status, query.status))

  return db
    .select()
    .from(recordRelations)
    .where(and(...conditions))
    .orderBy(desc(recordRelations.createdAt), desc(recordRelations.id))
    .limit(query.limit)
    .offset(query.offset)
    .all()
    .map(toRelation)
}

/**
 * 精确查一条关系。对称关系会先规范化端点，所以
 * findByPair(A, B, 'related_to') 与 findByPair(B, A, 'related_to') 等价。
 */
export function findRelationByPair(
  db: Db,
  sourceRecordID: string,
  targetRecordID: string,
  relationshipType: RecordRelationType
): RecordRelation | null {
  const parsed = parseOrThrow(() =>
    pairLookupSchema.parse({
      source_record_id: sourceRecordID,
      target_record_id: targetRecordID,
      relationship_type: relationshipType
    })
  )
  const endpoints = canonicalRelationEndpoints(
    parsed.source_record_id,
    parsed.target_record_id,
    parsed.relationship_type
  )
  const row = db
    .select()
    .from(recordRelations)
    .where(
      and(
        eq(recordRelations.sourceRecordId, endpoints.sourceRecordID),
        eq(recordRelations.targetRecordId, endpoints.targetRecordID),
        eq(recordRelations.relationshipType, parsed.relationship_type)
      )
    )
    .get()
  return row ? toRelation(row) : null
}

/** 删除一条关系。幂等：id 不存在不报错。 */
export function deleteRelation(db: Db, id: string): void {
  db.delete(recordRelations).where(eq(recordRelations.id, id)).run()
}

type RecordRelationRow = typeof recordRelations.$inferSelect

function toRelation(row: RecordRelationRow): RecordRelation {
  return {
    id: row.id,
    source_record_id: row.sourceRecordId,
    target_record_id: row.targetRecordId,
    relationship_type: row.relationshipType as RecordRelationType,
    status: row.status as RecordRelationStatus,
    source: row.source as RecordRelationSource,
    reason: row.reason,
    evidence: parseStoredEvidence(row.evidenceJson),
    created_by_client_id: row.createdByClientId,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    reviewed_at: row.reviewedAt
  }
}

/**
 * 读出证据：写成什么样就信什么样是不行的——历史行可能被手工改过。
 * 解析失败按「没有证据」返回（不把损坏 JSON 抛给调用方），但写入路径
 * 永远只写通过 schema 的内容，正常数据不会走到这里。
 */
function parseStoredEvidence(raw: string | null): RelationEvidence | null {
  if (!raw) return null
  try {
    const parsed = relationEvidenceSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
