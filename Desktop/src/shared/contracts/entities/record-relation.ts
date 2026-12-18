import { z } from 'zod'

/**
 * 全局 Record ↔ Record 知识关系（Knowledge Network P0）。
 *
 * 这是**领域资产**，不是 Canvas 的展示数据：关系两端直接指向 records，
 * 与画布、节点、Journey 都没有外键。画布上的 `canvas_edges` 是另一套
 * 展示层连线，两套不互转。
 *
 * 字段命名沿用既有实体契约的 `snake_case`；`evidence` 在数据库里是
 * `evidence_json` 文本，读出时解析为数组（写入前必过下面的 schema）。
 */

/** 第一版固定六种关系类型。 */
export const RECORD_RELATION_TYPES = [
  'references',
  'supports',
  'produces',
  'validates',
  'contradicts',
  'related_to'
] as const
export const recordRelationTypeSchema = z.enum(RECORD_RELATION_TYPES)
export type RecordRelationType = z.infer<typeof recordRelationTypeSchema>

/**
 * 对称关系：A→B 与 B→A 描述的是同一个事实，写入时必须规范化端点。
 * 其余四种是有向关系，反向是另一条独立关系。
 */
export const SYMMETRIC_RECORD_RELATION_TYPES = ['contradicts', 'related_to'] as const

export const RECORD_RELATION_STATUSES = ['proposed', 'confirmed', 'rejected'] as const
export const recordRelationStatusSchema = z.enum(RECORD_RELATION_STATUSES)
export type RecordRelationStatus = z.infer<typeof recordRelationStatusSchema>

/** 关系来源：Agent 提议或用户手工建立。 */
export const RECORD_RELATION_SOURCES = ['agent', 'user'] as const
export const recordRelationSourceSchema = z.enum(RECORD_RELATION_SOURCES)
export type RecordRelationSource = z.infer<typeof recordRelationSourceSchema>

/**
 * 证据条目：只引用关系两端的 Record，不复制正文。
 *
 * `strict()` 是刻意的：多带的字段（例如整段 note/summary）必须被拒绝，
 * 否则「证据」会变成第二份记录正文。`excerpt` 限长同理。
 */
export const relationEvidenceItemSchema = z
  .object({
    record_id: z.string().uuid(),
    field: z.string().min(1).max(100).optional(),
    excerpt: z.string().max(500).optional()
  })
  .strict()
export type RelationEvidenceItem = z.infer<typeof relationEvidenceItemSchema>

export const relationEvidenceSchema = z.array(relationEvidenceItemSchema).max(20)
export type RelationEvidence = z.infer<typeof relationEvidenceSchema>

/** 仓储返回的关系实体。 */
export const recordRelationSchema = z.object({
  id: z.string().uuid(),
  source_record_id: z.string().uuid(),
  target_record_id: z.string().uuid(),
  relationship_type: recordRelationTypeSchema,
  status: recordRelationStatusSchema,
  source: recordRelationSourceSchema,
  reason: z.string(),
  /** `evidence_json` 解析结果；NULL / 非法 JSON 都按「没有证据」返回。 */
  evidence: relationEvidenceSchema.nullable(),
  created_by_client_id: z.string().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
  reviewed_at: z.number().int().nullable()
})
export type RecordRelation = z.infer<typeof recordRelationSchema>

/**
 * 仓储写入参数。
 *
 * **创建关系不等于确认关系**：这里刻意没有 `status` 与 `reviewed_at`。
 * 所有写入一律落 `proposed` / `reviewed_at = null`，状态只能由
 * Relation Service 的审核状态机推进（P1）。`strict()` 让「顺便传个
 * status: 'confirmed'」直接变成 VALIDATION_ERROR，而不是被悄悄忽略。
 *
 * `source` 保留在仓储层（调用方已确定来源）；面向 Agent / UI 的
 * Service 入口不接受 `source`，由可信身份推导。
 */
export const createRecordRelationInputSchema = z
  .object({
    source_record_id: z.string().uuid(),
    target_record_id: z.string().uuid(),
    relationship_type: recordRelationTypeSchema,
    source: recordRelationSourceSchema,
    reason: z.string().trim().min(1).max(2_000),
    evidence: relationEvidenceSchema.nullable().default(null),
    created_by_client_id: z.string().min(1).max(200).nullable().default(null)
  })
  .strict()
  .refine((value) => value.source_record_id !== value.target_record_id, {
    message: 'a record cannot relate to itself',
    path: ['target_record_id']
  })
export type CreateRecordRelationInput = z.infer<typeof createRecordRelationInputSchema>

/**
 * 提议关系的 Service 入口参数：**没有 `source`**。
 *
 * 来源由 Service 从可信调用方身份（user / agent）推导，
 * Agent 因此无法通过输入字段伪造「用户手工建立」的关系。
 */
export const proposeRelationInputSchema = z
  .object({
    source_record_id: z.string().uuid(),
    target_record_id: z.string().uuid(),
    relationship_type: recordRelationTypeSchema,
    reason: z.string().trim().min(1).max(2_000),
    evidence: relationEvidenceSchema.nullable().default(null)
  })
  .strict()
  .refine((value) => value.source_record_id !== value.target_record_id, {
    message: 'a record cannot relate to itself',
    path: ['target_record_id']
  })
export type ProposeRelationInput = z.infer<typeof proposeRelationInputSchema>

/**
 * 审核决策：第一版只有两种终态。不存在「回到 proposed」的决策——
 * 状态机不提供重置，重新提议也不会把终态关系拉回待审核。
 */
export const RECORD_RELATION_REVIEW_DECISIONS = ['confirm', 'reject'] as const
export const recordRelationReviewDecisionSchema = z.enum(RECORD_RELATION_REVIEW_DECISIONS)
export type RecordRelationReviewDecision = z.infer<typeof recordRelationReviewDecisionSchema>

/** decision → 目标状态（唯一映射，Service 与未来的 UI 共用）。 */
export const RELATION_REVIEW_DECISION_STATUS: Record<
  RecordRelationReviewDecision,
  RecordRelationStatus
> = {
  confirm: 'confirmed',
  reject: 'rejected'
}

/** 审核入口参数。actor 身份不在这里——它必须由可信 Main 进程提供。 */
export const reviewRelationInputSchema = z
  .object({
    relation_id: z.string().uuid(),
    decision: recordRelationReviewDecisionSchema
  })
  .strict()
export type ReviewRelationInput = z.infer<typeof reviewRelationInputSchema>

export const RECORD_RELATION_DIRECTIONS = ['incoming', 'outgoing', 'both'] as const
export const recordRelationDirectionSchema = z.enum(RECORD_RELATION_DIRECTIONS)
export type RecordRelationDirection = z.infer<typeof recordRelationDirectionSchema>

/**
 * 查询选项。limit 上限与 Records 列表一致（200），避免无边界读取。
 * `direction` 只影响「按单条记录查」：入向 / 出向 / 两端都算。
 */
export const relationQueryOptionsSchema = z
  .object({
    relationshipType: recordRelationTypeSchema.optional(),
    status: recordRelationStatusSchema.optional(),
    direction: recordRelationDirectionSchema.default('both'),
    limit: z.number().int().min(1).max(200).default(50),
    offset: z.number().int().min(0).default(0)
  })
  .strict()
export type RelationQueryOptions = z.input<typeof relationQueryOptionsSchema>
