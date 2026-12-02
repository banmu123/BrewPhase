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
 * 写入参数。
 *
 * `status` 允许在创建时给出（导入已确认知识 / Agent 提议都走同一条写入路径），
 * 但本阶段**不提供任何改状态接口**——proposed → confirmed/rejected 的审核
 * 规则属于 P1，不能用一个通用 update 绕过未来的权限控制。
 */
export const createRecordRelationInputSchema = z
  .object({
    source_record_id: z.string().uuid(),
    target_record_id: z.string().uuid(),
    relationship_type: recordRelationTypeSchema,
    status: recordRelationStatusSchema.default('proposed'),
    source: recordRelationSourceSchema,
    reason: z.string().trim().min(1).max(2_000),
    evidence: relationEvidenceSchema.nullable().default(null),
    created_by_client_id: z.string().min(1).max(200).nullable().default(null),
    reviewed_at: z.number().int().nullable().default(null)
  })
  .strict()
  .refine((value) => value.source_record_id !== value.target_record_id, {
    message: 'a record cannot relate to itself',
    path: ['target_record_id']
  })
export type CreateRecordRelationInput = z.infer<typeof createRecordRelationInputSchema>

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
