import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import type { Db } from '../client'
import { mcpAckOutbox } from '../schema'

/**
 * P2-B2B-5.6：ACK Outbox 的持久层。
 *
 * 这一层只做四件事：入队（同一业务事务内）、取到期项、记录一次尝试、
 * 删除已确认项。**不做 HTTP**、**不申请 Lease**、**不碰业务表**。
 *
 * 所有写入都带「已到期」或主键条件，避免两个 Worker 实例同时抓走同一行
 * 互相覆盖（本机只有一个 Worker，但重启瞬间可能有两个进程短暂重叠）。
 */

export type AckOutboxRow = {
  outboxId: string
  leaseId: string
  proposalId: string
  result: 'completed' | 'aborted'
  operationStatus: string
  attempts: number
}

export type EnqueueAckInput = {
  leaseId: string
  proposalId: string
  result: 'completed' | 'aborted'
  operationStatus: string
  now?: number
}

/**
 * 入队。**必须在业务写入的同一个 SQLite 事务里调用**。
 *
 * `onConflictDoNothing` 的语义：同一个 `lease_id` 已经有一条待发任务时，
 * 重复入队不算错误、也不产生第二条——例如「同一提案重放确认」时，
 * 事务根本不会走到这里（`replayed` 分支不执行），但并发保护仍然需要。
 *
 * 返回 `true` = 这次真的插入了一行；`false` = 该 Lease 已有任务（幂等）。
 * 任何底层异常都向上抛：调用方（事务）必须整笔回滚，**不允许**让业务
 * 提交成功而 ACK 待办丢失。
 */
export function enqueueAckOutbox(db: Db, input: EnqueueAckInput): boolean {
  const now = input.now ?? Date.now()
  const result = db
    .insert(mcpAckOutbox)
    .values({
      outboxId: randomUUID(),
      leaseId: input.leaseId,
      proposalId: input.proposalId,
      result: input.result,
      operationStatus: input.operationStatus,
      createdAt: now,
      // attempts 从 0 开始；首次投递不等待（next_attempt_at = now）。
      attempts: 0,
      nextAttemptAt: now,
      lastAttemptAt: null,
      lastError: null,
      lastHttpStatus: null,
      permanentError: null
    })
    .onConflictDoNothing({ target: mcpAckOutbox.leaseId })
    .run()
  return result.changes > 0
}

/** 取到期且未永久失败的项。按 `next_attempt_at` 升序，先到期的先发。 */
export function listDueAckOutbox(db: Db, now: number, limit = 10): AckOutboxRow[] {
  const rows = db
    .select({
      outboxId: mcpAckOutbox.outboxId,
      leaseId: mcpAckOutbox.leaseId,
      proposalId: mcpAckOutbox.proposalId,
      result: mcpAckOutbox.result,
      operationStatus: mcpAckOutbox.operationStatus,
      attempts: mcpAckOutbox.attempts
    })
    .from(mcpAckOutbox)
    .where(and(isNull(mcpAckOutbox.permanentError), lte(mcpAckOutbox.nextAttemptAt, now)))
    .orderBy(asc(mcpAckOutbox.nextAttemptAt))
    .limit(limit)
    .all()
  // schema 里 `result` 是 text（CHECK 约束在 SQL 层），这里收窄一次，
  // 让调用方不必对 DB 的字符串做二次判断。
  return rows.map((row) => ({ ...row, result: row.result === 'aborted' ? 'aborted' : 'completed' }))
}

/**
 * 记录一次失败尝试。
 *
 * `attempts` 由 SQL 自增而不是读-改-写：即使两个进程同时处理同一行，
 * 计数也不会互相覆盖。
 */
export function recordAckAttempt(
  db: Db,
  outboxId: string,
  input: {
    nextAttemptAt: number
    error: string
    httpStatus: number | null
    now?: number
  }
): void {
  const now = input.now ?? Date.now()
  db.update(mcpAckOutbox)
    .set({
      attempts: sql`${mcpAckOutbox.attempts} + 1`,
      nextAttemptAt: input.nextAttemptAt,
      lastAttemptAt: now,
      lastError: input.error,
      lastHttpStatus: input.httpStatus
    })
    .where(eq(mcpAckOutbox.outboxId, outboxId))
    .run()
}

/**
 * 标记永久失败：保留行（可诊断），不再重试。
 *
 * 只有 Cloud 明确告知「这条 ACK 永远不会被接受」时才用——例如 404
 * `NOT_FOUND`（Lease 在 Cloud 上不存在或不属于本设备）与 400
 * `invalid_arguments`（请求体不合法）。网络错误、401、5xx **绝不**走这里。
 */
export function markAckPermanent(
  db: Db,
  outboxId: string,
  input: { error: string; httpStatus: number | null; now?: number }
): void {
  const now = input.now ?? Date.now()
  db.update(mcpAckOutbox)
    .set({
      attempts: sql`${mcpAckOutbox.attempts} + 1`,
      lastAttemptAt: now,
      lastError: input.error,
      lastHttpStatus: input.httpStatus,
      permanentError: input.error
    })
    .where(eq(mcpAckOutbox.outboxId, outboxId))
    .run()
}

/** 删除已确认送达的项。`permanent_error` 的行永远不会走到这里。 */
export function deleteAckOutbox(db: Db, outboxId: string): void {
  db.delete(mcpAckOutbox).where(eq(mcpAckOutbox.outboxId, outboxId)).run()
}

/** 诊断用计数：未完成 / 永久失败。不含任何业务内容。 */
export function ackOutboxCounts(db: Db): { pending: number; permanent: number } {
  const rows = db
    .select({
      permanent: sql<number>`sum(case when ${mcpAckOutbox.permanentError} is null then 0 else 1 end)`,
      pending: sql<number>`sum(case when ${mcpAckOutbox.permanentError} is null then 1 else 0 end)`
    })
    .from(mcpAckOutbox)
    .all()
  const row = rows[0]
  return { pending: Number(row?.pending ?? 0), permanent: Number(row?.permanent ?? 0) }
}
