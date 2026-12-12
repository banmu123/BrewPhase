import type { Db } from '../../database/client'
import {
  claimForExecution,
  expireProposal,
  getProposal,
  listExpiredProposals,
  listInterruptedProposals,
  markOutcomeUnknown,
  markSucceeded,
  type WriteOperation
} from '../../database/repositories/mcp-write-operations'
import { digestParams } from '../../database/repositories/mcp-idempotency'

/**
 * Remote 写入的**事务编排基础**（P1 基础设施，尚未接入任何写工具）。
 *
 * ## 为什么必须是 `BEGIN IMMEDIATE`
 *
 * 这一段是「先读状态、再改状态、再写业务数据」的典型形状。SQLite 默认的
 * `BEGIN DEFERRED` 会先拿读锁，等到真正要写时才尝试升级成写锁——升级失败
 * 直接 `SQLITE_BUSY`，**且不会走 busy_timeout 重试**（升级死锁无法靠等待
 * 化解）。`BEGIN IMMEDIATE` 一开始就拿写锁，冲突时按 busy_timeout 排队。
 *
 * ## 为什么状态和业务写入必须在同一事务
 *
 * 如果先提交 `executing` 再开第二个事务写业务数据，就出现了一个
 * 「执行中、但业务结果未知」的持久状态，崩溃后无法判断到底写没写。
 * 放在同一事务里，崩溃 = 一起回滚，库里的 `approved` 就是「还没写」的
 * 确切证据。这也是为什么**启动扫描不能把 `executing` 一律改成 `failed`**。
 *
 * ## 与 Local 路径的关系
 *
 * Local 的 `mcp_idempotency`（`(client_id, idempotency_key)`）语义完全不动：
 * 那条链路的幂等键由客户端提供，本模块不参与、不改写、不共用表。
 */

export type ClaimedWriteOutcome<T> =
  /** 抢到执行权并成功提交。 */
  | { kind: 'executed'; result: T; operation: WriteOperation }
  /** 同一条提案此前已成功：返回持久记录，**不重复执行**。 */
  | { kind: 'replayed'; operation: WriteOperation }
  /** 另一个请求正在执行（或不合法状态），调用方不得执行。 */
  | { kind: 'not_claimable'; operation: WriteOperation | null; reason: NotClaimableReason }

export type NotClaimableReason =
  | 'not_found'
  | 'grant_mismatch'
  | 'tool_mismatch'
  | 'params_mismatch'
  | 'already_executing'
  | 'terminated'

export type WriteOperationRequest = {
  proposalId: string
  /** 已通过 Cloud 授权链验证的 Grant id；**不接受客户端自报的 user id**。 */
  grantId: string
  toolName: string
  /** 规范化参数的 sha256，必须与落提案时同一个实现（`digestParams`）。 */
  paramsDigest: string
}

export type ExecuteResult = {
  entityType: string | null
  entityId: string | null
  data: unknown
  /**
   * 业务结果类型（P2-B2B-4.2）：`created` = 真的新建了实体，
   * `existing_reused` = 复用了既有实体（同名标签）。
   *
   * 必须由 handler 从**真实服务返回值**给出，不能靠「entity_id 是否已存在」
   * 之类的事后推断——推断在并发下会错。无此概念的工具留空。
   */
  resultKind?: 'created' | 'existing_reused' | null
}

/**
 * 在单个 `BEGIN IMMEDIATE` 事务里完成：校验 → 抢占 → 执行业务 → 落结果。
 *
 * `execute` 抛异常时整笔回滚：业务写入与 `executing` 一起消失，提案退回
 * `approved`，**可以安全重试**——这是「事务内执行」相对「先提交状态再执行」
 * 的核心好处。
 */
export function runClaimedWriteOperation<T extends ExecuteResult>(
  db: Db,
  request: WriteOperationRequest,
  execute: (scoped: Db) => T,
  /**
   * P2-B2B-5.3B.1：COMMIT 之前的最后一次校验。
   *
   * `execute` 只覆盖「业务 SQL 之前」；`markSucceeded` 之后事务就要提交，
   * 中间还有一段真实耗时。执行授权若在此时已经过期，抛错让整笔回滚，
   * 而不是把一个越权的业务写入提交出去。
   *
   * 这里**不允许**有 await：回调必须同步，且必须排在 `markSucceeded` 之后、
   * 事务返回（即 COMMIT）之前。
   */
  beforeCommit?: (scoped: Db) => void
): ClaimedWriteOutcome<T> {
  return db.transaction(
    (tx): ClaimedWriteOutcome<T> => {
      const scoped = tx as unknown as Db
      const before = getProposal(scoped, request.proposalId)
      if (!before) {
        return { kind: 'not_claimable', operation: null, reason: 'not_found' }
      }
      if (before.grantId !== request.grantId) {
        return { kind: 'not_claimable', operation: before, reason: 'grant_mismatch' }
      }
      if (before.toolName !== request.toolName) {
        return { kind: 'not_claimable', operation: before, reason: 'tool_mismatch' }
      }
      if (before.paramsDigest !== request.paramsDigest) {
        return { kind: 'not_claimable', operation: before, reason: 'params_mismatch' }
      }
      if (before.status === 'succeeded') {
        return { kind: 'replayed', operation: before }
      }
      if (before.status === 'executing') {
        return { kind: 'not_claimable', operation: before, reason: 'already_executing' }
      }
      if (before.status !== 'approved') {
        return { kind: 'not_claimable', operation: before, reason: 'terminated' }
      }

      // 唯一抢占点：条件 UPDATE 的 changes 才是判据，不看上面的读取结果。
      if (!claimForExecution(scoped, request.proposalId)) {
        const current = getProposal(scoped, request.proposalId)
        return {
          kind: 'not_claimable',
          operation: current,
          reason: current?.status === 'executing' ? 'already_executing' : 'terminated'
        }
      }

      const result = execute(scoped)

      const ok = markSucceeded(scoped, request.proposalId, {
        entityType: result.entityType,
        entityId: result.entityId,
        resultDigest: digestParams(result.data),
        resultKind: result.resultKind ?? null
      })
      if (!ok) {
        // 抢到了执行权却更新不到 succeeded：说明同一事务里有人改过状态，
        // 这是实现级异常。抛出去让整笔回滚，绝不提交半截状态。
        throw new Error('write operation claim lost before markSucceeded')
      }

      const after = getProposal(scoped, request.proposalId)
      if (!after) throw new Error('write operation disappeared after commit')
      // 落状态成功之后、事务返回（COMMIT）之前：授权窗口的最后一道闸。
      beforeCommit?.(scoped)
      return { kind: 'executed', result, operation: after }
    },
    { behavior: 'immediate' }
  )
}

export type RecoveryReport = {
  expired: string[]
  outcomeUnknown: string[]
}

/**
 * 启动扫描。**只做两件安全的事**：
 *
 * 1. 过期的 `pending_approval` / `approved` → `expired`（用户没确认，业务没写，
 *    改掉不会丢结果）；
 * 2. 持久化的 `executing` → `outcome_unknown`，**交给告警，绝不自动重试**。
 *
 * `succeeded` 不在扫描范围内：它是终态，任何时间推移都不该改变它。
 */
export function recoverInterruptedWriteOperations(
  db: Db,
  now = Date.now()
): RecoveryReport {
  const expired: string[] = []
  const outcomeUnknown: string[] = []

  for (const operation of listExpiredProposals(db, now)) {
    if (expireProposal(db, operation.proposalId, now)) expired.push(operation.proposalId)
  }

  for (const operation of listInterruptedProposals(db)) {
    if (markOutcomeUnknown(db, operation.proposalId, now)) {
      outcomeUnknown.push(operation.proposalId)
    }
  }

  return { expired, outcomeUnknown }
}
