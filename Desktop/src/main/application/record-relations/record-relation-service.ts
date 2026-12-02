import { and, eq } from 'drizzle-orm'
import { z, ZodError } from 'zod'
import { ApplicationError } from '../errors'
import type { Db } from '../../database/client'
import { recordRelations } from '../../database/schema'
import {
  RELATION_REVIEW_DECISION_STATUS,
  proposeRelationInputSchema,
  relationQueryOptionsSchema,
  reviewRelationInputSchema,
  type ProposeRelationInput,
  type RecordRelation,
  type RecordRelationStatus,
  type RelationQueryOptions,
  type ReviewRelationInput
} from '../../../shared/contracts/entities/record-relation'
import {
  createRelation,
  getRelation,
  listRelationsByStatus,
  listRelationsForRecord,
  RecordRelationError
} from '../../database/repositories/record-relations'

/**
 * RecordRelationService：全局知识关系（Knowledge Network）的**唯一业务入口**。
 *
 * 三条不可绕过的规则：
 * 1. **创建关系 ≠ 确认关系**：`proposeRelation` 写入的一律是 proposed，
 *    连 status 字段都不接受（P0-FIX-01）。
 * 2. **来源不可伪造**：`source` 由这里根据可信 actor 推导，Agent 无法通过
 *    输入字段把自己写成「用户手工建立」。
 * 3. **状态只能走状态机**：proposed → confirmed / rejected 只经过
 *    `reviewRelation`；仓储层没有任何改 status 的方法。
 *
 * 本服务只允许在 Main 进程内构造使用：Renderer 没有数据库，MCP / IPC
 * 入口必须自己先完成认证，再用下面的 actor 工厂声明可信身份。
 */

// ================================================================
// 可信调用方身份
// ================================================================

/**
 * 运行时令牌：只有本模块的工厂能造出合法 actor。
 *
 * 为什么不只靠 TS 类型：`{ kind: 'user' }` 这样的字面量在类型上很容易
 * 蒙混（尤其是 `as any`），而审核权限是整个模型的核心不变量。带上
 * 一个不导出的 symbol，伪造对象在运行时也过不了 `isTrustedActor`。
 */
const TRUSTED_ACTOR_TOKEN: unique symbol = Symbol('brewphase.record-relation.trusted-actor')

export type RelationActor =
  | {
      readonly kind: 'user'
      readonly clientId: null
      readonly [TRUSTED_ACTOR_TOKEN]: typeof TRUSTED_ACTOR_TOKEN
    }
  | {
      readonly kind: 'agent'
      readonly clientId: string
      readonly [TRUSTED_ACTOR_TOKEN]: typeof TRUSTED_ACTOR_TOKEN
    }

/**
 * 用户身份：只能由 Main 进程的用户操作路径（IPC handler、桌面 UI 动作）构造。
 * 当前架构没有用户登录体系，因此「用户」的可信边界就是 Main 进程本身。
 */
export function userRelationActor(): RelationActor {
  return { kind: 'user', clientId: null, [TRUSTED_ACTOR_TOKEN]: TRUSTED_ACTOR_TOKEN }
}

/**
 * Agent 身份：MCP 入口在 token 认证成功后，用 `AuthenticatedClient.id`
 * 构造。`clientId` 会写进 created_by_client_id，用于追溯是谁提议的。
 */
export function agentRelationActor(clientId: string): RelationActor {
  if (typeof clientId !== 'string' || clientId.trim().length === 0) {
    throw new RecordRelationServiceError('VALIDATION_ERROR', 'agent actor requires a client id')
  }
  return {
    kind: 'agent',
    clientId: clientId.trim(),
    [TRUSTED_ACTOR_TOKEN]: TRUSTED_ACTOR_TOKEN
  }
}

function isTrustedActor(actor: unknown): actor is RelationActor {
  if (typeof actor !== 'object' || actor === null) return false
  const candidate = actor as Record<PropertyKey, unknown>
  return candidate[TRUSTED_ACTOR_TOKEN] === TRUSTED_ACTOR_TOKEN
}

// ================================================================
// 错误
// ================================================================

export type RecordRelationServiceErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'INVALID_STATE_TRANSITION'
  | 'REVIEW_FORBIDDEN'
  | 'CONCURRENT_REVIEW_CONFLICT'

/**
 * 业务错误：继承 ApplicationError，让 MCP / IPC 层把 code 原样透出去。
 * 未来 Renderer 需要按 code 区分「没找到」「状态已变」「没权限」「并发冲突」。
 */
export class RecordRelationServiceError extends ApplicationError {
  constructor(
    code: RecordRelationServiceErrorCode,
    message: string
  ) {
    super(code, message)
    this.name = 'RecordRelationServiceError'
  }
}

const recordIdSchema = z.string().uuid()

function parseInput<T>(parse: () => T): T {
  try {
    return parse()
  } catch (error) {
    if (error instanceof ZodError) {
      const message = error.issues
        .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
        .join('; ')
      throw new RecordRelationServiceError('VALIDATION_ERROR', message)
    }
    throw error
  }
}

/** 仓储错误 → Service 错误（数据库层不依赖 application 层，这里做一次翻译）。 */
function translateRepositoryError(error: unknown): never {
  if (error instanceof RecordRelationError) {
    if (error.code === 'NOT_FOUND') {
      throw new RecordRelationServiceError('NOT_FOUND', error.message)
    }
    throw new RecordRelationServiceError('VALIDATION_ERROR', error.message)
  }
  throw error
}

// ================================================================
// 状态机
// ================================================================

export type ReviewRelationResult = {
  relation: RecordRelation
  /** true = 这条关系此前已经由同一个决策审核过，本次没有产生任何写入。 */
  alreadyReviewed: boolean
}

export type ProposeRelationResult = {
  relation: RecordRelation
  /** false = 相同端点 + 类型已存在，返回的是原关系（不覆盖内容、不重置状态）。 */
  created: boolean
}

/**
 * 唯一的状态写入口：原子条件更新。
 *
 * `where id = ? and status = 'proposed'` 是并发保护的核心——两个审核请求
 * 同时到达时，只有一个能把 proposed 改走，另一个拿到 `changes = 0`，
 * 由 `reviewRelation` 翻译成幂等结果或并发冲突。
 *
 * 刻意不接受任意 status：目标只能是审核的两个终态，起点只能是 proposed。
 * 这就是「Repository 不提供任意改状态方法」的落地方式。
 */
export function transitionProposedRelation(
  db: Db,
  relationId: string,
  targetStatus: Extract<RecordRelationStatus, 'confirmed' | 'rejected'>,
  now: number
): boolean {
  const result = db
    .update(recordRelations)
    .set({ status: targetStatus, reviewedAt: now, updatedAt: now })
    .where(
      and(eq(recordRelations.id, relationId), eq(recordRelations.status, 'proposed'))
    )
    .run()
  return result.changes > 0
}

// ================================================================
// Service
// ================================================================

export class RecordRelationService {
  constructor(private readonly db: Db) {}

  /**
   * 提议一条关系（Agent 发现关联 / 用户手工建立）。
   *
   * - `source` 由 actor 推导，输入里的 source 会被 strict schema 拒绝；
   * - 一律写 proposed，不接受 status / reviewed_at；
   * - 重复提议返回原关系，不覆盖 reason / evidence，也不把终态拉回待审核。
   */
  proposeRelation(
    actor: RelationActor,
    input: unknown,
    now: number = Date.now()
  ): ProposeRelationResult {
    if (!isTrustedActor(actor)) {
      throw new RecordRelationServiceError(
        'REVIEW_FORBIDDEN',
        'relation actor is not a trusted main-process identity'
      )
    }
    const parsed: ProposeRelationInput = parseInput(() => proposeRelationInputSchema.parse(input))

    try {
      return createRelation(
        this.db,
        {
          source_record_id: parsed.source_record_id,
          target_record_id: parsed.target_record_id,
          relationship_type: parsed.relationship_type,
          source: actor.kind,
          reason: parsed.reason,
          evidence: parsed.evidence,
          created_by_client_id: actor.kind === 'agent' ? actor.clientId : null
        },
        now
      )
    } catch (error) {
      return translateRepositoryError(error)
    }
  }

  getRelation(id: string): RecordRelation | null {
    const parsedID = parseInput(() => recordIdSchema.parse(id))
    return getRelation(this.db, parsedID)
  }

  /** 单条 Record 的关系；direction 默认 both，limit 默认 50 / 上限 200。 */
  listRelationsForRecord(
    recordId: string,
    options: RelationQueryOptions = {}
  ): RecordRelation[] {
    try {
      return listRelationsForRecord(this.db, recordId, options)
    } catch (error) {
      return translateRepositoryError(error)
    }
  }

  /** 待审核列表：status 固定 proposed，调用方不能把它改成别的状态。 */
  listPendingRelations(options: RelationQueryOptions = {}): RecordRelation[] {
    const query = parseInput(() => relationQueryOptionsSchema.parse(options))
    try {
      return listRelationsByStatus(this.db, 'proposed', {
        relationshipType: query.relationshipType,
        limit: query.limit,
        offset: query.offset
      })
    } catch (error) {
      return translateRepositoryError(error)
    }
  }

  /**
   * 审核：proposed → confirmed / rejected。
   *
   * 权限：只有 user actor 能审核（Agent 只能提议）。
   * 幂等：同一决策重复执行返回 alreadyReviewed，不重复写时间戳。
   * 冲突：相反决策、或并发抢占时返回明确错误，绝不覆盖已有结果。
   */
  reviewRelation(
    actor: RelationActor,
    input: unknown,
    now: number = Date.now()
  ): ReviewRelationResult {
    if (!isTrustedActor(actor)) {
      throw new RecordRelationServiceError(
        'REVIEW_FORBIDDEN',
        'relation actor is not a trusted main-process identity'
      )
    }
    if (actor.kind !== 'user') {
      throw new RecordRelationServiceError(
        'REVIEW_FORBIDDEN',
        'only the user can confirm or reject a relation'
      )
    }

    const parsed: ReviewRelationInput = parseInput(() => reviewRelationInputSchema.parse(input))
    const targetStatus = RELATION_REVIEW_DECISION_STATUS[parsed.decision]
    if (targetStatus === 'proposed') {
      // 类型上已经不可能，保留一道运行时兜底：状态机不允许回到 proposed。
      throw new RecordRelationServiceError(
        'INVALID_STATE_TRANSITION',
        'a relation cannot be moved back to proposed'
      )
    }

    return this.db.transaction((transaction) => {
      const scoped = transaction as unknown as Db
      const current = getRelation(scoped, parsed.relation_id)
      if (!current) {
        throw new RecordRelationServiceError(
          'NOT_FOUND',
          `record relation ${parsed.relation_id} does not exist`
        )
      }

      if (current.status === targetStatus) {
        // 同一决策重复执行：幂等成功，不改 reviewed_at / updated_at。
        return { relation: current, alreadyReviewed: true }
      }
      if (current.status !== 'proposed') {
        throw new RecordRelationServiceError(
          'INVALID_STATE_TRANSITION',
          `record relation is ${current.status}; only proposed relations can be reviewed`
        )
      }

      const applied = transitionProposedRelation(scoped, current.id, targetStatus, now)
      if (!applied) {
        // 读到这里之间被别人改掉了（并发审核）。
        const after = getRelation(scoped, current.id)
        if (after && after.status === targetStatus) {
          return { relation: after, alreadyReviewed: true }
        }
        throw new RecordRelationServiceError(
          'CONCURRENT_REVIEW_CONFLICT',
          'record relation was reviewed concurrently; re-read and retry'
        )
      }

      const updated = getRelation(scoped, current.id)
      if (!updated) {
        throw new Error('review transition produced no row')
      }
      return { relation: updated, alreadyReviewed: false }
    })
  }
}
