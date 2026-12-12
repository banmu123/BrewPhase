import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, or } from 'drizzle-orm'
import type { Db } from '../client'
import { mcpWriteOperations } from '../schema'

/**
 * Remote MCP **写入提案**的持久状态存取（L2 幂等基础设施）。
 *
 * ## 这一层解决什么
 *
 * Remote 客户端重试时，Cloud 每次都会生成新的 `delivery_id`（`forwarder.ts`
 * 里是 `req_` + 随机 6 字节），所以 **Cloud 无法判断两次派发是不是同一次逻辑
 * 操作**。能跨重试稳定的身份只能落在 Desktop 侧：用户确认时生成
 * `proposal_id`，此后所有「这条提案执行到哪了」都靠它定位。
 *
 * ## 并发控制的落点
 *
 * 所有状态流转都是 **条件 UPDATE**，返回值只看 `changes`：
 * `approved → executing` 只有抢占成功的那一次 `changes === 1`。
 * **不允许先 SELECT 判断、再无条件 UPDATE** —— 那中间有窗口，两个并发
 * 请求会同时认为自己抢到了。这里每一条更新都把前置状态写进 `WHERE`。
 *
 * ## 只存摘要，不存正文
 *
 * `params_digest` / `result_digest` 都是 sha256。幂等要回答的是「是不是同一次
 * 操作」，不是把用户内容在库里再存一份——那会凭空多出一个隐私副本。
 */

export const WRITE_OPERATION_STATUSES = [
  'pending_approval',
  'approved',
  'executing',
  'succeeded',
  'failed',
  'rejected',
  'expired',
  'outcome_unknown'
] as const

export type WriteOperationStatus = (typeof WRITE_OPERATION_STATUSES)[number]

/** 已经进入终态、不会再变化的集合。 */
const TERMINAL_STATUSES: WriteOperationStatus[] = [
  'succeeded',
  'failed',
  'rejected',
  'expired',
  'outcome_unknown'
]

/**
 * 可以被 TTL 扫描置为 `expired` 的状态。
 *
 * 只含**尚未开始执行**的两个状态：`succeeded` 绝不能因为时间过了就被改写
 * （那会把「已经写进业务表」的结果抹掉），`executing` 属于异常残留，另有
 * `outcome_unknown` 处理路径。
 */
const EXPIRABLE_STATUSES: WriteOperationStatus[] = ['pending_approval', 'approved']

export type WriteOperation = {
  proposalId: string
  grantId: string
  clientId: string
  toolName: string
  paramsDigest: string
  status: WriteOperationStatus
  entityType: string | null
  entityId: string | null
  resultDigest: string | null
  /** 最后一层拒绝/失败时的稳定错误码（P2-B2B-2）；未失败为 null。 */
  lastErrorCode: string | null
  /** 被失效的原因（P2-B2B-3.2，migration 23）；未失效为 null。 */
  invalidationReason: string | null
  /**
   * 业务结果类型（P2-B2B-4.2，migration 24）：`created` = 本次真的新建了实体，
   * `existing_reused` = 复用了既有实体（同名标签）。无此概念的工具为 null。
   */
  resultKind: string | null
  createdAt: number
  updatedAt: number
  expiresAt: number | null
}

function toOperation(row: typeof mcpWriteOperations.$inferSelect): WriteOperation {
  return {
    proposalId: row.proposalId,
    grantId: row.grantId,
    clientId: row.clientId,
    toolName: row.toolName,
    paramsDigest: row.paramsDigest,
    status: row.status as WriteOperationStatus,
    entityType: row.entityType,
    entityId: row.entityId,
    resultDigest: row.resultDigest,
    lastErrorCode: row.lastErrorCode,
    invalidationReason: row.invalidationReason,
    resultKind: row.resultKind,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt
  }
}

export function isTerminalStatus(status: WriteOperationStatus): boolean {
  return TERMINAL_STATUSES.includes(status)
}

/**
 * 「自然过期」的唯一判定（P2-B2B-5.2.1）。
 *
 * get_write_status 的有效状态、confirm 的拒绝检查、findActiveDuplicate 的
 * 活动过滤，三处必须用**同一个**边界（`expires_at <= now`），否则会出现
 * 「状态查询说 expired、重复请求却返回 pending_approval」的自相矛盾。
 * 数据库里的 `persisted_status` 可能仍是 pending_approval——那是惰性物化，
 * 不是有效状态。
 */
export function isEffectivelyExpired(
  operation: Pick<WriteOperation, 'status' | 'expiresAt'>,
  now: number
): boolean {
  return (
    (operation.status === 'pending_approval' || operation.status === 'approved') &&
    operation.expiresAt !== null &&
    operation.expiresAt <= now
  )
}

/**
 * 落一条提案。`proposal_id` 重复会由主键直接拒绝（抛异常），
 * 不做 `onConflictDoNothing` —— 重复的提案 id 是调用方的 bug，
 * 静默吞掉会让「谁才是真正的提案」变得不可判。
 */
export function createProposal(
  db: Db,
  input: {
    proposalId: string
    grantId: string
    clientId: string
    toolName: string
    paramsDigest: string
    status?: WriteOperationStatus
    expiresAt?: number | null
    now?: number
  }
): WriteOperation {
  const now = input.now ?? Date.now()
  const status = input.status ?? 'pending_approval'
  db.insert(mcpWriteOperations)
    .values({
      proposalId: input.proposalId,
      grantId: input.grantId,
      clientId: input.clientId,
      toolName: input.toolName,
      paramsDigest: input.paramsDigest,
      status,
      entityType: null,
      entityId: null,
      resultDigest: null,
      lastErrorCode: null,
      invalidationReason: null,
      resultKind: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: input.expiresAt ?? null
    })
    .run()
  return {
    proposalId: input.proposalId,
    grantId: input.grantId,
    clientId: input.clientId,
    toolName: input.toolName,
    paramsDigest: input.paramsDigest,
    status,
    entityType: null,
    entityId: null,
    resultDigest: null,
    lastErrorCode: null,
    invalidationReason: null,
    resultKind: null,
    createdAt: now,
    updatedAt: now,
    expiresAt: input.expiresAt ?? null
  }
}

export function getProposal(db: Db, proposalId: string): WriteOperation | null {
  const row = db
    .select()
    .from(mcpWriteOperations)
    .where(eq(mcpWriteOperations.proposalId, proposalId))
    .get()
  return row ? toOperation(row) : null
}

/** 通用条件流转：把 `from` 写进 WHERE，返回是否真的改到了 1 行。 */
function transition(
  db: Db,
  proposalId: string,
  from: WriteOperationStatus | WriteOperationStatus[],
  patch: Partial<typeof mcpWriteOperations.$inferInsert>,
  now: number
): boolean {
  const fromList = Array.isArray(from) ? from : [from]
  const result = db
    .update(mcpWriteOperations)
    .set({ ...patch, updatedAt: now })
    .where(
      and(
        eq(mcpWriteOperations.proposalId, proposalId),
        inArray(mcpWriteOperations.status, fromList)
      )
    )
    .run()
  return result.changes === 1
}

/** 用户确认：`pending_approval → approved`。重复点击第二次返回 false。 */
export function approveProposal(db: Db, proposalId: string, now = Date.now()): boolean {
  return transition(db, proposalId, 'pending_approval', { status: 'approved' }, now)
}

/** 用户拒绝：`pending_approval → rejected`。已批准的提案不能被拒绝。 */
export function rejectProposal(db: Db, proposalId: string, now = Date.now()): boolean {
  return transition(db, proposalId, 'pending_approval', { status: 'rejected' }, now)
}

/** TTL 到期：只对未开始执行的提案生效。 */
export function expireProposal(db: Db, proposalId: string, now = Date.now()): boolean {
  return transition(db, proposalId, EXPIRABLE_STATUSES, { status: 'expired' }, now)
}

/**
 * 抢占执行权：`approved → executing`。
 *
 * **这是整套并发控制的唯一入口。** 返回 `true` 才允许调用 Application Service；
 * 返回 `false` 说明别人已经抢到（或状态已经变了），调用方必须重新读状态，
 * 不能再自己判断一次然后执行。
 */
export function claimForExecution(db: Db, proposalId: string, now = Date.now()): boolean {
  return transition(db, proposalId, 'approved', { status: 'executing' }, now)
}

/** 执行成功：`executing → succeeded`，同时落实体与结果摘要。 */
export function markSucceeded(
  db: Db,
  proposalId: string,
  input: {
    entityType: string | null
    entityId: string | null
    resultDigest: string | null
    /** 业务结果类型（P2-B2B-4.2）；无此概念的工具传 null/省略。 */
    resultKind?: string | null
    now?: number
  }
): boolean {
  const now = input.now ?? Date.now()
  return transition(
    db,
    proposalId,
    'executing',
    {
      status: 'succeeded',
      entityType: input.entityType,
      entityId: input.entityId,
      resultDigest: input.resultDigest,
      resultKind: input.resultKind ?? null,
      // 终态不再需要过期时间：留着会让扫描误以为还没结束。
      expiresAt: null
    },
    now
  )
}

/** 执行失败（**终态**，不重试）：`executing → failed`，并落稳定错误码。 */
export function markFailed(
  db: Db,
  proposalId: string,
  options: { errorCode?: string | null; now?: number } = {}
): boolean {
  const now = options.now ?? Date.now()
  return transition(
    db,
    proposalId,
    'executing',
    { status: 'failed', lastErrorCode: options.errorCode ?? null, expiresAt: null },
    now
  )
}

/**
 * 把「持久化的 executing」标记为结果未知。
 *
 * 正常设计下 `executing` 只存在于未提交事务中，崩溃会连业务写入一起回滚，
 * 库里不该看到它。真看到了，说明实现偏离了设计（比如先提交 executing 再开
 * 业务事务），此时**业务结果无法判定**——只能告警，不能自动重试。
 */
export function markOutcomeUnknown(db: Db, proposalId: string, now = Date.now()): boolean {
  return transition(
    db,
    proposalId,
    'executing',
    { status: 'outcome_unknown', expiresAt: null },
    now
  )
}

/**
 * 终止一条**已批准但未执行完**的提案（业务校验失败、Grant 撤销等）。
 *
 * 与 `markFailed` 的区别：`markFailed` 只从 `executing` 出发，是执行器内部的
 * 收尾；这里从 `approved` 出发，用于「确认之后、执行之前」就注定失败的场景
 * ——否则它会一直停在 approved，让用户反复点确认反复失败。
 * `errorCode`（P2-B2B-2）落 `last_error_code`，让失败类别可以从库里判定。
 */
export function failProposal(
  db: Db,
  proposalId: string,
  options: { errorCode?: string | null; now?: number } = {}
): boolean {
  const now = options.now ?? Date.now()
  return transition(
    db,
    proposalId,
    ['approved', 'executing'],
    { status: 'failed', lastErrorCode: options.errorCode ?? null, expiresAt: null },
    now
  )
}

/**
 * 未执行提案涉及的 grant_id 去重列表（P2-B2B-3.2）。
 *
 * 用途：`hello_ok` 全量快照到达后，把「不在快照里」的 grant 名下提案作废。
 * 跨重连也成立——断线会清空内存中的 grant 表，只有库里的 grant_id 是稳定的。
 */
export function listExpirableGrantIds(db: Db): string[] {
  const rows = db
    .select({ grantId: mcpWriteOperations.grantId })
    .from(mcpWriteOperations)
    .where(inArray(mcpWriteOperations.status, EXPIRABLE_STATUSES))
    .groupBy(mcpWriteOperations.grantId)
    .all()
  return rows.map((row) => row.grantId)
}

/** 单条失效（只从两个未执行状态出发）。返回是否真的改到 1 行。 */
export function invalidateProposal(
  db: Db,
  proposalId: string,
  reason: string,
  now = Date.now()
): boolean {
  return transition(
    db,
    proposalId,
    EXPIRABLE_STATUSES,
    { status: 'expired', invalidationReason: reason, expiresAt: null },
    now
  )
}

/**
 * 批量失效（P2-B2B-3.2）：把**还没开始执行**的提案转入 `expired` 并落失效原因。
 *
 * ## 范围只可能是 Remote
 *
 * `mcp_write_operations` 只由 Remote 写入路径（`RemoteWriteService.propose`）
 * 与开发期 Seed 写入；Local MCP 的写工具**从不**经过这张表（Local 直接调
 * `TOOL_HANDLERS`，没有提案概念）。因此「全表失效」= 「Remote 提案失效」，
 * 不需要再加来源列；`grantId` 过滤就是按授权范围失效。
 *
 * ## 为什么必须有条件 + 检查 changes
 *
 * `WHERE status IN ('pending_approval','approved')` 是唯一的安全边界：
 * `executing` / `succeeded` / `failed` / `outcome_unknown` / 已 `expired` 的行
 * 一行都不能动。返回受影响行数，调用方据此判断"事件是否真的改变了什么"
 * （重复投递第二次必然是 0）。
 */
export function invalidateProposals(
  db: Db,
  input: {
    reason: string
    /** 只失效这个 Grant 的提案；不传 = 全部（仅限全局关闭/设备撤销/换账号）。 */
    grantId?: string
    now?: number
  }
): { changed: number; proposalIds: string[] } {
  const now = input.now ?? Date.now()
  // 先取候选 id：SQLite 的 UPDATE 不返回被改的行，而渲染层要知道该撤掉哪些卡片。
  // 候选集很小（只有未执行的行，且 TTL 120s 会持续清理），所以下面逐条走
  // `transition`（每条自带 `WHERE status IN (...)`）——比一条批量 UPDATE 更
  // 容易证明"到底哪几行真的改了"，也不会把并发确认中的行误报给 UI。
  const rows = db
    .select({ proposalId: mcpWriteOperations.proposalId })
    .from(mcpWriteOperations)
    .where(
      input.grantId === undefined
        ? inArray(mcpWriteOperations.status, EXPIRABLE_STATUSES)
        : and(
            eq(mcpWriteOperations.grantId, input.grantId),
            inArray(mcpWriteOperations.status, EXPIRABLE_STATUSES)
          )
    )
    .all()

  const proposalIds: string[] = []
  for (const row of rows) {
    if (invalidateProposal(db, row.proposalId, input.reason, now)) {
      proposalIds.push(row.proposalId)
    }
  }
  return { changed: proposalIds.length, proposalIds }
}

/**
 * 全部仍在等待用户确认的提案（启动时用来作废——正文只存在内存里）。
 */
export function listPendingProposals(db: Db): WriteOperation[] {
  return db
    .select()
    .from(mcpWriteOperations)
    .where(eq(mcpWriteOperations.status, 'pending_approval'))
    .orderBy(desc(mcpWriteOperations.createdAt))
    .all()
    .map(toOperation)
}

/**
 * 最近**执行失败**的提案（P2-B2B-4.3）。
 *
 * 只服务于「失败卡片」：渲染层在确认被拒后要把卡片切成终态，重载后也要能
 * 恢复，所以由主进程按 `updated_at` 给出近期失败行，而不是让渲染层自己记。
 *
 * 只取 `failed` / `outcome_unknown`：自然过期与策略失效有各自的展示路径，
 * 而且启动扫描会把历史 pending 一次性置为 expired——如果把它们也列进来，
 * 每次开应用都会弹一叠「已过期」卡片。
 */
export function listFinishedProposals(db: Db, since: number, limit = 20): WriteOperation[] {
  return db
    .select()
    .from(mcpWriteOperations)
    .where(
      and(
        or(
          inArray(mcpWriteOperations.status, ['failed', 'outcome_unknown']),
          // P2-B2B-4.4：被策略/授权作废的提案也要能恢复展示（否则重载后
          // 卡片凭空消失，用户会以为写成功了）。只取**有原因**的 expired：
          // 自然过期与启动扫描写入的行 reason 为 null，不在此列。
          and(
            eq(mcpWriteOperations.status, 'expired'),
            isNotNull(mcpWriteOperations.invalidationReason)
          )
        ),
        gte(mcpWriteOperations.updatedAt, since)
      )
    )
    .orderBy(desc(mcpWriteOperations.updatedAt))
    .limit(limit)
    .all()
    .map(toOperation)
}

/**
 * 全部 `approved` 提案（P2-B2B-2 启动扫描用）。
 *
 * `approved` 持久存在的唯一途径是「用户确认后、业务事务开始前进程中断」；
 * 重启后正文（内存 payload）必然丢失，这类行**不可能再执行**，启动扫描会把
 * 它们全部转入 `expired`（见 `RemoteWriteService.recoverOnStartup`）。
 */
export function listApprovedProposals(db: Db): WriteOperation[] {
  return db
    .select()
    .from(mcpWriteOperations)
    .where(eq(mcpWriteOperations.status, 'approved'))
    .orderBy(desc(mcpWriteOperations.createdAt))
    .all()
    .map(toOperation)
}

/**
 * 受限去重查询（P2-B2B-2，契约冻结 §5.2）。
 *
 * 键 = `(grant_id, client_id, tool_name, params_digest)`，全部来自服务端
 * 可信上下文与解析后参数。`client_id` 显式参与匹配：虽然 Grant → Client
 * 是建表固定列（`cloud/src/db/schema.ts:288`，无 UPDATE 路径），把 client
 * 放进 WHERE 让「跨 Client 共享」在 SQL 层就不可能，而不是只靠不变量说明。
 *
 * 返回需要处理的既有行（按优先级 `outcome_unknown > pending_approval >
 * approved`）；没有需要处理的行（只有 succeeded/rejected/expired/failed）
 * 返回 `null`——那些状态允许重新发起新提案。
 */
export function findActiveDuplicate(
  db: Db,
  input: { grantId: string; clientId: string; toolName: string; paramsDigest: string },
  now: number = Date.now()
): WriteOperation | null {
  const rows = db
    .select()
    .from(mcpWriteOperations)
    .where(
      and(
        eq(mcpWriteOperations.grantId, input.grantId),
        eq(mcpWriteOperations.clientId, input.clientId),
        eq(mcpWriteOperations.toolName, input.toolName),
        eq(mcpWriteOperations.paramsDigest, input.paramsDigest),
        inArray(mcpWriteOperations.status, ['pending_approval', 'approved', 'outcome_unknown']),
        // P2-B2B-5.2.1：与 get_write_status / confirm 用同一条「自然过期」边界。
        // `expires_at` 已过去的 pending/approved 行在库里还躺着（惰性物化），
        // 但它们不是活动提案——复用它们会让重复请求拿到一个永远确认不了的
        // pending_approval。outcome_unknown 行 expires_at 为 null，不受影响。
        or(isNull(mcpWriteOperations.expiresAt), gt(mcpWriteOperations.expiresAt, now))
      )
    )
    .orderBy(desc(mcpWriteOperations.createdAt))
    .all()
  if (rows.length === 0) return null
  const priority: Record<string, number> = {
    outcome_unknown: 0,
    pending_approval: 1,
    approved: 2
  }
  const sorted = [...rows].sort(
    (a, b) =>
      (priority[a.status] ?? 99) - (priority[b.status] ?? 99) || b.createdAt - a.createdAt
  )
  return toOperation(sorted[0])
}

/** 待过期的提案（只读查询，供启动扫描决定要动哪些行）。 */
export function listExpiredProposals(db: Db, now = Date.now()): WriteOperation[] {
  return db
    .select()
    .from(mcpWriteOperations)
    .where(
      and(
        inArray(mcpWriteOperations.status, EXPIRABLE_STATUSES),
        isNotNull(mcpWriteOperations.expiresAt),
        lte(mcpWriteOperations.expiresAt, now)
      )
    )
    .orderBy(mcpWriteOperations.expiresAt)
    .all()
    .map(toOperation)
}

/** 持久化的 `executing`（设计上不该出现；出现即告警）。 */
export function listInterruptedProposals(db: Db): WriteOperation[] {
  return db
    .select()
    .from(mcpWriteOperations)
    .where(eq(mcpWriteOperations.status, 'executing'))
    .orderBy(mcpWriteOperations.updatedAt)
    .all()
    .map(toOperation)
}

/**
 * 短窗口内的「相似操作」查询，**只用于确认卡上的提示**。
 *
 * 刻意不实现成去重：同一个 URL 完全可能是用户主动要保存的第二条记录，
 * 静默丢弃是错的；这里只回答「最近 N 秒内有没有参数完全一样、且已成功的
 * 提案」，由 UI 决定怎么提示。
 */
export function findRecentSuccessfulDuplicates(
  db: Db,
  input: { grantId: string; toolName: string; paramsDigest: string; since: number }
): WriteOperation[] {
  return db
    .select()
    .from(mcpWriteOperations)
    .where(
      and(
        eq(mcpWriteOperations.grantId, input.grantId),
        eq(mcpWriteOperations.toolName, input.toolName),
        eq(mcpWriteOperations.paramsDigest, input.paramsDigest),
        eq(mcpWriteOperations.status, 'succeeded'),
        isNotNull(mcpWriteOperations.createdAt)
      )
    )
    .orderBy(desc(mcpWriteOperations.createdAt))
    .all()
    .filter((row) => row.createdAt >= input.since)
    .map(toOperation)
}
