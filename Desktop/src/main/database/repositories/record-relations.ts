import { and, desc, eq, inArray, or } from 'drizzle-orm'
import { z, ZodError } from 'zod'
import {
  SYMMETRIC_RECORD_RELATION_TYPES,
  createRecordRelationInputSchema,
  recordRelationStatusSchema,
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
 * 本文件**不提供任何修改 status 的方法**：创建一律落 proposed，
 * proposed → confirmed/rejected 只能走 `RecordRelationService.reviewRelation`
 * 的状态机（P1），避免一个通用 update 绕过审核权限与并发保护。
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
        // 创建关系不等于确认关系：写入路径不允许指定状态。
        status: 'proposed',
        source: parsed.source,
        reason: parsed.reason,
        evidenceJson: parsed.evidence === null ? null : JSON.stringify(parsed.evidence),
        createdByClientId: parsed.created_by_client_id,
        createdAt: now,
        updatedAt: now,
        reviewedAt: null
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
 * 方向语义：
 * - 有向关系（references / supports / produces / validates）保持真实方向——
 *   incoming 只匹配 target、outgoing 只匹配 source。
 * - 对称关系（contradicts / related_to）在存储时被规范成字典序端点，
 *   那个顺序**只是存储约定、没有语义**，所以它在三个方向上都必须可见，
 *   否则「A 与 B 相关」会因为 UUID 大小关系而只对其中一端可见。
 *
 * 两种条件用 OR 合并后仍是单表单行匹配，同一行不会被返回两次。
 */
export function listRelationsForRecord(
  db: Db,
  recordID: string,
  options: RelationQueryOptions = {}
): RecordRelation[] {
  const parsedRecordID = parseOrThrow(() => recordIdSchema.parse(recordID))
  const query = parseOrThrow(() => relationQueryOptionsSchema.parse(options))
  const direction = query.direction

  const eitherEndpoint = or(
    eq(recordRelations.sourceRecordId, parsedRecordID),
    eq(recordRelations.targetRecordId, parsedRecordID)
  )
  const symmetricInvolvingRecord = and(
    inArray(recordRelations.relationshipType, [...SYMMETRIC_RECORD_RELATION_TYPES]),
    eitherEndpoint
  )

  const endpoint =
    direction === 'incoming'
      ? or(eq(recordRelations.targetRecordId, parsedRecordID), symmetricInvolvingRecord)
      : direction === 'outgoing'
        ? or(eq(recordRelations.sourceRecordId, parsedRecordID), symmetricInvolvingRecord)
        : eitherEndpoint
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

/**
 * 按状态跨记录列出关系（待审核列表用）。
 *
 * 只读查询：本文件仍然**没有任何修改 status 的方法**——状态推进只能走
 * Relation Service 的审核状态机。
 */
export function listRelationsByStatus(
  db: Db,
  status: RecordRelationStatus,
  options: RelationQueryOptions = {}
): RecordRelation[] {
  const parsedStatus = parseOrThrow(() => recordRelationStatusSchema.parse(status))
  const query = parseOrThrow(() => relationQueryOptionsSchema.parse(options))

  const conditions = [eq(recordRelations.status, parsedStatus)]
  if (query.relationshipType) {
    conditions.push(eq(recordRelations.relationshipType, query.relationshipType))
  }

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
