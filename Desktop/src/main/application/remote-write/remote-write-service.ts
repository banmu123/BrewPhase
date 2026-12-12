import { randomUUID } from 'node:crypto'
import type { ToolExecutionContext } from '../../../shared/contracts/mcp'
import {
  isRemoteWriteTool,
  type RemoteWriteDecision,
  type RemoteWriteField,
  type RemoteWriteFinishedNotice,
  type RemoteWriteInvalidationReason,
  type RemoteWritePolicyState,
  type RemoteWriteProposal,
  type RemoteWriteRefusalCode,
  type RemoteWriteStatus,
  type RemoteWriteToolName
} from '../../../shared/contracts/remote-write'
import { TOOL_HANDLERS } from '../mcp-tools/handlers'
import {
  REMOTE_WRITE_STRICT_INPUTS,
  type ToolName
} from '../../../shared/mcp/tool-schemas'
import type { Db } from '../../database/client'
import type { RemoteWriteGuardResult } from '../../remote/remote-write-guard'
import { digestParams } from '../../database/repositories/mcp-idempotency'
import { enqueueAckOutbox } from '../../database/repositories/ack-outbox'
import {
  approveProposal,
  createProposal,
  expireProposal,
  failProposal,
  findActiveDuplicate,
  findRecentSuccessfulDuplicates,
  getProposal,
  invalidateProposal,
  invalidateProposals,
  isEffectivelyExpired,
  listApprovedProposals,
  listExpirableGrantIds,
  listFinishedProposals,
  listPendingProposals,
  rejectProposal,
  type WriteOperation
} from '../../database/repositories/mcp-write-operations'
import { getRecord } from '../../database/repositories/records'
import type { ExecutionLease, LeaseContext } from '../../remote/lease-client'
import { ApplicationEvents, type AppDomain } from '../events/application-events'
import { isApplicationError } from '../errors'
import {
  recoverInterruptedWriteOperations,
  runClaimedWriteOperation
} from '../mcp-tools/write-operation-runner'
import type { ToolServices } from '../mcp-tools/tool-services'
import { RecordService } from '../records/record-service'

/**
 * Remote MCP 写入的**提案生命周期**（P2-A：Desktop 内闭环）。
 *
 * ## 为什么要绕一层 proposal
 *
 * Remote 客户端重试时 Cloud 每次都会生成新的 `delivery_id`，客户端也不保证
 * 复用任何稳定键。所以「这一次到底是不是同一次写入」只能由 **Desktop 在
 * 用户确认时**定下来：确认那一刻生成/沿用 `proposal_id`，之后所有事情
 * （抢占、执行、回放）都以它为准。
 *
 * ## 这里刻意不做的事
 *
 * - **不开放任何远程入口**：`REMOTE_TOOLS` / `REMOTE_SCOPES` / Cloud
 *   `allowed_tools` 全部未动，本服务目前只能被主进程内部（含测试）调用。
 * - **不实现 L1**：`create_record` 的 `idempotency_key` 仍只是工具参数，
 *   没有写进 `mcp_idempotency`。真正的持久幂等靠本文件的 proposal 表。
 * - **不把 120 秒窗口当幂等**：它只产出确认卡上的一句提示。
 *
 * ## 确认状态与内容放在哪
 *
 * 待写入的正文**只存在内存**（`payloads`）：库里只留摘要，不为用户内容
 * 多造一份副本。代价是进程重启后待确认提案无法执行——启动扫描会把它们
 * 置为 `expired`，让客户端重新发起，而不是给一个「点了也没用」的按钮。
 */

export type RemoteWriteGrantGuard = (grantId: string) => RemoteWriteGuardResult

export type RemoteWriteServiceOptions = {
  /** 注入时钟：测试用，生产用 `Date.now`。 */
  now?: () => number
  /** 提案有效期（毫秒）。超时后确认会被拒绝并置 `expired`。 */
  ttlMs?: number
  /**
   * Grant 是否仍然有效。**P2-B2B-2 起必填**：生产路径上不存在默认放行。
   * 生产实现在 `index.ts` 装配——桥接 `remote-service.ts` 的真实撤销状态源
   * （`evaluateRemoteWriteGuard`，按 grantId → grant_ctx 反查
   * `revokedContexts` 并校验 bound user）；查询不到授权状态时必须返回
   * `context_not_ready`（fail-closed），本服务不提供默认放行。
   * P2-B2B-5.3C.2：返回结构化原因——「无法确认」（断线）与「确证已撤销」
   * 对外拒绝码不同，前者 `AUTHORIZATION_UNAVAILABLE`、后者 `GRANT_REVOKED`。
   */
  grantGuard: RemoteWriteGrantGuard
  /**
   * 当前**远程写入策略**（P2-B2B-3.2）。**必填**，与 `grantGuard` 同一条纪律：
   * 生产路径上不存在「默认允许写入」。
   *
   * 生产实现在 `index.ts` 装配——读到的是 `remote-service` 持有的连接态策略：
   * Cloud 在每条连接建立后下发 `write_policy`；连接一断就回到 `known:false`。
   * 因此「断线 / 从未同步 / Cloud 明确关闭」都会拒绝确认，而不是沿用旧快照。
   */
  writePolicy: () => RemoteWritePolicyState
  /** P2-B2B-5.3B：Lease issuer 必须与本进程 Cloud origin 逐字符一致。 */
  expectedLeaseIssuer?: string
  /** 当前登录用户 id；Lease 的 user_id 必须与之逐字符一致。 */
  currentUserId?: () => string | null
  /** 提案被失效时通知渲染层（撤卡片 / 显示原因）。 */
  onInvalidated?: (event: { proposalIds: string[]; reason: RemoteWriteInvalidationReason }) => void
  /** 新提案通知（主进程 → 渲染层）。 */
  onProposal?: (proposal: RemoteWriteProposal) => void
  /** 与 Records 服务共用的元数据补全队列。 */
  scheduleMetadata?: (recordIds: string[]) => void
}

export type ProposeInput = {
  grantId: string
  clientId: string
  toolName: string
  params: unknown
  /** 客户端重试时带上同一个 id，可避免重复提案；不带则由 Desktop 生成。 */
  proposalId?: string
}

export type ProposeResult =
  | { ok: true; proposal: RemoteWriteProposal; deduped: boolean }
  | {
      ok: false
      code: RemoteWriteRefusalCode
      message: string
      /**
       * P2-B2B-2.1：`OUTCOME_UNKNOWN` 拒绝时携带**既有**操作 id（不是新建），
       * 让 MCP 结果能告诉 AI 去核实哪一笔真实状态。绝不由本字段触发重放。
       */
      proposalId?: string
    }

type ProposalPayload = {
  toolName: RemoteWriteToolName
  params: Record<string, unknown>
}

/** 记录「这一笔写动过哪些域」，提交后再真正广播，回滚就不发。 */
class RecordingEvents extends ApplicationEvents {
  readonly domains: AppDomain[] = []
  override emit(domain: AppDomain): void {
    this.domains.push(domain)
  }
}

const DEFAULT_TTL_MS = 120_000
/** 疑似重复提示的窗口；**只提示**，不做去重。 */
const DUPLICATE_WINDOW_MS = 120_000

/**
 * P2-B2B-5.3B.1：执行授权的时间预算。
 *
 * `LEASE_MIN_REMAINING_MS`：进入 SQLite 写事务之前至少要剩这么多剩余寿命，
 * 否则这笔事务注定在授权到期前做不完，直接拒绝（fail-closed），不排队。
 *
 * `LEASE_COMMIT_MARGIN_MS`：COMMIT 前那次校验要求「距到期还有这么多」，
 * 用来覆盖「校验通过 → 真正 COMMIT」之间的固定开销。
 *
 * Cloud 侧的 `DRAIN_GRACE_MS` 必须 ≥ 这两个值加上时钟偏差容忍；
 * 两边的常量在报告里成对记录，任何一侧单独放大都会让 drain 失去意义。
 */
const LEASE_MIN_REMAINING_MS = 250
const LEASE_COMMIT_MARGIN_MS = 100

/** Lease 在事务内失效：必须回滚，且对外报 LEASE_EXPIRED 而不是 EXECUTION_FAILED。 */
class LeaseExpiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LeaseExpiredError'
  }
}
const PREVIEW_LIMIT = 160

/**
 * 失败类别（P2-B2B-2）：可重新提案 vs 必须先核实结果。
 *
 * 不单独建 `failure_class` 列——所有 `failed` 行都来自两条受控路径：
 * 「确认后执行前拒绝」（guard）或「事务内异常回滚」（有证据未提交）。
 * 用稳定错误码经本函数映射即可可靠判类，无需冗余存储。
 */
export type WriteFailureClass =
  | 'validation_failed'
  | 'rejected_before_execution'
  | 'execution_failed_no_commit'
  | 'outcome_unknown'

export function failureClassFor(code: RemoteWriteRefusalCode): WriteFailureClass {
  // P2-B2B-2.1：**先按码逐个显式分类**，未知码一律落到最保守的
  // `outcome_unknown`（不可自动重试），不再有「默认可重试」的隐式出口。
  switch (code) {
    // 确定性校验失败：事务未开始或已回滚，有证据未提交。
    case 'VALIDATION_ERROR':
    case 'STALE_RECORD':
    case 'MISSING_REFERENCE':
      return 'validation_failed'
    // 执行前拒绝：业务 Handler 从未被调用，有证据未提交。
    case 'GRANT_REVOKED':
    case 'NOT_FOUND':
    case 'NOT_PENDING':
    case 'EXPIRED':
    case 'REJECTED':
    case 'PAYLOAD_UNAVAILABLE':
    case 'ALREADY_EXECUTING':
    case 'PROPOSAL_CONFLICT':
      return 'rejected_before_execution'
    // 事务内异常：BEGIN IMMEDIATE 回滚，业务写入与 executing 一起消失。
    case 'EXECUTION_FAILED':
      return 'execution_failed_no_commit'
    // 结果本身无法判定——**唯一不可自动重试的类别**。
    case 'OUTCOME_UNKNOWN':
      return 'outcome_unknown'
    default:
      // 未识别的新码（例如未来新增但忘记更新本表）→ 保守，禁止自动重试。
      return 'outcome_unknown'
  }
}

/** `getStatus()` 的服务层返回类型（不注册成 MCP 工具，见方法注释）。 */
export type RemoteWriteStatusResult =
  | { ok: false; code: 'NOT_FOUND'; message: string }
  | {
      ok: true
      status: RemoteWriteStatus
      proposal_id: string
      tool: RemoteWriteToolName
      created_at?: number
      expires_at?: string | null
      entity_type?: string | null
      entity_id?: string | null
      finished_at?: number
      replayable?: boolean
      /**
       * P2-B2B-4.2：业务结果类型。`created` = 本次真的新建了实体；
       * `existing_reused` = 复用了既有实体（同名标签）。
       * 只有具备该概念的工具（create_tag）在 `succeeded` 时出现。
       */
      result_kind?: 'created' | 'existing_reused'
      error_code?: RemoteWriteRefusalCode
      failure_class?: WriteFailureClass
      /** 被失效的原因（仅 `expired` 且由失效机制写入时出现）。 */
      invalidation_reason?: RemoteWriteInvalidationReason
      /**
       * P2-B2B-4.1：给 AI 的三条安全语义，按真实持久化状态映射。
       *
       * - `may_have_committed`：这个状态**是否可能已经写入**（`succeeded` 与
       *   `executing`/`outcome_unknown` 为真）；
       * - `retryable`：是否可以安全地重新发起同一写请求（拒绝/过期/可确定的
       *   执行失败为真；结果未知一律为假）；
       * - `next_action`：只在语义明确的两态给出，避免自造状态词表。
       */
      may_have_committed: boolean
      retryable: boolean
      next_action?: 'confirm_in_desktop' | 'verify_business_state'
      requires_manual_verification?: boolean
    }

export class RemoteWriteService {
  private readonly payloads = new Map<string, ProposalPayload>()
  private readonly now: () => number
  private readonly ttlMs: number
  /** 本次确认的 Lease 单调截止时间；事务内每次业务写入前复核。 */
  private activeLeaseDeadlineMono: number | null = null
  /**
   * P2-B2B-5.6：本次确认所用的 Lease id。
   *
   * 只为了在**业务事务内**写一条 ACK 待办：`lease_id` 是 Cloud 侧完成确认的
   * 唯一键。它与 `activeLeaseDeadlineMono` 同生共死——`confirm()` 入口清零，
   * `leaseRefusal()` 校验通过后赋值。
   */
  private activeLeaseId: string | null = null
  /**
   * Lease 的 issuer / user 绑定。默认是**空串**：真实 Cloud 签发的 Lease 一定
   * 带非空 issuer 与 uuid 用户，因此「装配层忘了注入」的结果是 LEASE_INVALID
   * （fail-closed），不是跳过校验。
   */
  private leaseIssuer: string = ''
  private leaseUser: () => string | null = () => ''
  /**
   * Lease 绑定的设备 id（Cloud 侧 `mcp_devices.id`，与本地 change-log 的
   * `deviceId` 不是同一个东西）。
   *
   * 默认取本地 id：**故意**让它与任何真实 Lease 都对不上——装配层忘了注入
   * 时结果是 LEASE_INVALID（fail-closed），而不是「跳过设备校验」。
   */
  private leaseDeviceId: string
  private readonly grantGuard: RemoteWriteGrantGuard
  private readonly writePolicy: () => RemoteWritePolicyState
  private readonly onInvalidated?: (event: {
    proposalIds: string[]
    reason: RemoteWriteInvalidationReason
  }) => void
  private readonly onProposal?: (proposal: RemoteWriteProposal) => void
  private readonly scheduleMetadata: (recordIds: string[]) => void

  constructor(
    private readonly db: Db,
    private readonly deviceId: string,
    private readonly events: ApplicationEvents,
    private readonly services: ToolServices,
    options: RemoteWriteServiceOptions
  ) {
    this.now = options.now ?? (() => Date.now())
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.leaseIssuer = options.expectedLeaseIssuer ?? ''
    this.leaseUser = options.currentUserId ?? (() => '')
    this.leaseDeviceId = this.deviceId
    // P2-B2B-2：授权校验是必填依赖，没有默认放行。构造时缺失直接抛错，
    // 让「忘了接 guard」在启动时就爆炸，而不是在生产里放行写入。
    if (typeof options.grantGuard !== 'function') {
      throw new Error('RemoteWriteService requires an explicit grantGuard (fail-closed)')
    }
    // P2-B2B-3.2：策略同样是必填。缺失 = 无法确认写入是否被允许 = 全部拒绝。
    if (typeof options.writePolicy !== 'function') {
      throw new Error('RemoteWriteService requires an explicit writePolicy (fail-closed)')
    }
    this.grantGuard = options.grantGuard
    this.writePolicy = options.writePolicy
    this.onInvalidated = options.onInvalidated
    this.onProposal = options.onProposal
    this.scheduleMetadata = options.scheduleMetadata ?? (() => {})
  }

  // MARK: - 提案

  propose(input: ProposeInput): ProposeResult {
    if (!isRemoteWriteTool(input.toolName)) {
      return refuse('VALIDATION_ERROR', `tool is not open to remote write: ${input.toolName}`)
    }
    const toolName = input.toolName
    // Remote 边界用 **strict** 派生校验（P2-B2B-2，契约冻结 §2.4）：未知键
    // 显式拒绝——`approved / confirm / auto_approve / grant_id / user_id /
    // device_id` 等伪造身份或状态字段进不了提案、进不了 digest。
    // Local stdio 用的 `TOOL_DEFINITIONS[...].input`（strip 语义）不受影响。
    const strictInput = REMOTE_WRITE_STRICT_INPUTS[toolName]
    const parsed = strictInput.safeParse(input.params ?? {})
    if (!parsed.success) {
      const first = parsed.error.issues[0]
      return refuse(
        'VALIDATION_ERROR',
        first ? `${first.path.join('.') || 'params'}: ${first.message}` : 'invalid params'
      )
    }
    let params = parsed.data as Record<string, unknown>

    /**
     * P2-B2B-4.3：`update_record` 的**可信版本快照**。
     *
     * 这是本轮唯一改变写入语义的地方，所以把理由写在代码里：
     *
     * - 版本号只能由 Desktop 读本机 SQLite 得到。调用方（AI）没有
     *   `records:read`，本来也读不到；就算传了一个，也在这里被**覆盖**，
     *   不进快照、不进摘要、不进乐观锁。
     * - 存在性检查与取版本是**同一次只读**，发生在建提案之前：不存在的
     *   record 直接拒绝，不会留下一条「确认后才失败」的幽灵提案。
     * - 快照随后与参数一起进 `params_digest`，所以「同一 record + 同一 patch +
     *   同一版本」才算重复请求；记录被改过之后，同样的 patch 会生成新提案
     *   （旧提案的快照已经陈旧，不该被复用）。
     * - 确认时 `updateForMcp` 用这个快照做乐观锁比较，读与写在同一事务内
     *   （`runClaimedWriteOperation` 的 BEGIN IMMEDIATE）。
     */
    if (toolName === 'update_record') {
      const recordId = params.record_id as string
      const current = getRecord(this.db, recordId)
      if (!current) {
        return refuse('NOT_FOUND', `record ${recordId} not found`)
      }
      params = { ...params, expected_updated_at: current.updatedAt }
    }

    const paramsDigest = digestParams(params)
    const proposalId = input.proposalId?.trim() || randomUUID()
    const now = this.now()

    /**
     * P2-B2B-5.2.1：去重检查与提案创建放进**同一个 `BEGIN IMMEDIATE`**。
     *
     * 旧实现是两条独立 autocommit 语句，正确性完全依赖「主线程在这里不让出」
     * ——单线程下确实不可交错，但那是进程级事实，不是数据库事实。放进写锁
     * 事务后，这条保证多了一层库级防线：哪怕未来有人在两步之间引入 await，
     * 并发创建也会被 SQLite 写锁串行化，而不是查完都「无重复」再各插一条。
     *
     * 事务里只做读与一次 INSERT，不做任何业务写入、不发事件——所有副作用
     * （payloads、onProposal）留在事务提交之后。
     */
    type GateOutcome =
      | { kind: 'created'; operation: WriteOperation }
      | { kind: 'same-id-deduped'; operation: WriteOperation }
      | { kind: 'same-id-conflict' }
      | { kind: 'same-id-expired'; operation: WriteOperation }
      | { kind: 'duplicate'; operation: WriteOperation }
      | { kind: 'outcome-unknown'; operation: WriteOperation }

    const gate = this.db.transaction((tx): GateOutcome => {
      // 同 id 再来一次：只有「完全相同」才算重复提案；不一致就是调用方的 bug，
      // 绝不能让它把之前的提案内容悄悄换掉。
      const existing = getProposal(tx, proposalId)
      if (existing) {
        // client_id 也参与比较：同 id 换一个客户端来提交，按冲突处理，
        // 不允许后到者改写「这条提案属于谁」。
        const same =
          existing.grantId === input.grantId &&
          existing.clientId === input.clientId &&
          existing.toolName === toolName &&
          existing.paramsDigest === paramsDigest
        if (!same) return { kind: 'same-id-conflict' }
        // P2-B2B-5.2.1：同 id 但已自然过期 → 拒绝并如实报告 EXPIRED，
        // 绝不返回一个确认不了的 pending_approval（同主键也无法新建）。
        if (isEffectivelyExpired(existing, now)) {
          return { kind: 'same-id-expired', operation: existing }
        }
        return { kind: 'same-id-deduped', operation: existing }
      }

      // 受限去重（P2-B2B-2，契约冻结 §5.2）：键 `(grant_id, client_id,
      // tool_name, params_digest)` 全部来自服务端可信上下文与解析后参数，
      // 绝不从请求体读取身份。pending / approved 复用既有提案（deduped=true）；
      // outcome_unknown 拒绝新提案（可能已写入，必须先核实）；已自然过期的
      // 行在 findActiveDuplicate 内被排除（P2-B2B-5.2.1）→ 走新建。
      // 这里**从不静默丢弃**合法请求。
      const duplicate = findActiveDuplicate(
        tx,
        {
          grantId: input.grantId,
          clientId: input.clientId,
          toolName,
          paramsDigest
        },
        now
      )
      if (duplicate) {
        if (duplicate.status === 'outcome_unknown') {
          // P2-B2B-2.1：携带既有 proposal id 供 AI 核实，绝不新建提案/重放 handler。
          return { kind: 'outcome-unknown', operation: duplicate }
        }
        return { kind: 'duplicate', operation: duplicate }
      }

      const createdAt = now
      return {
        kind: 'created',
        operation: createProposal(tx, {
          proposalId,
          grantId: input.grantId,
          clientId: input.clientId,
          toolName,
          paramsDigest,
          status: 'pending_approval',
          expiresAt: createdAt + this.ttlMs,
          now: createdAt
        })
      }
    }, { behavior: 'immediate' })

    switch (gate.kind) {
      case 'same-id-conflict':
        return refuse('PROPOSAL_CONFLICT', 'proposal id already used for a different request')
      case 'same-id-expired':
        return refuse(
          'EXPIRED',
          `proposal ${gate.operation.proposalId} has expired; send a new request instead of reusing this proposal id`,
          gate.operation.proposalId
        )
      case 'outcome-unknown':
        return {
          ok: false,
          code: 'OUTCOME_UNKNOWN',
          message:
            'an identical request previously ended with an unknown outcome; the business state may have been committed — verify it before any retry',
          proposalId: gate.operation.proposalId
        }
      case 'same-id-deduped':
      case 'duplicate': {
        const operation = gate.operation
        const payload = this.payloads.get(operation.proposalId)
        if (payload) {
          // 复用必须如实反映既有状态：approved 不伪装成 pending_approval。
          return { ok: true, proposal: this.viewOf(operation, payload.params), deduped: true }
        }
        // 同进程内 active 行必有 payload；走到这里说明实现偏离设计——拒绝而不是猜。
        return refuse(
          'PAYLOAD_UNAVAILABLE',
          'the existing proposal content is no longer available (app restarted); ask the client to resend'
        )
      }
      case 'created':
        break
    }

    const operation = gate.operation
    this.payloads.set(proposalId, { toolName, params })

    const proposal = this.viewOf(operation, params)
    this.onProposal?.(proposal)
    return { ok: true, proposal, deduped: false }
  }

  /** 待确认提案（只读）。 */
  /**
   * 最近结束（终态）的提案摘要（P2-B2B-4.3）。
   *
   * 只给渲染层做「终态卡片 + 重载恢复」用：不含参数、不含 payload；默认窗口
   * 10 分钟，够覆盖「用户刚点了确认、看到失败、又重载一次界面」的场景，
   * 又不会把历史失败全倒出来。
   *
   * 含三类：`failed`、`outcome_unknown`，以及**带失效原因**的 `expired`
   * （授权撤销 / 策略关闭）。最后这类不带上就出现「重载后卡片凭空消失」，
   * 用户会以为写成功了（P2-B2B-4.4 修复）。自然过期的 expired 原因为 null，
   * 不在其列。
   */
  listRecent(withinMs = 10 * 60_000): RemoteWriteFinishedNotice[] {
    const since = this.now() - withinMs
    return listFinishedProposals(this.db, since).map((row) => ({
      proposalId: row.proposalId,
      toolName: row.toolName as RemoteWriteToolName,
      status: row.status,
      finishedAt: row.updatedAt,
      ...(row.lastErrorCode ? { errorCode: row.lastErrorCode as RemoteWriteRefusalCode } : {}),
      ...(row.invalidationReason
        ? { invalidationReason: row.invalidationReason as RemoteWriteInvalidationReason }
        : {})
    }))
  }

  list(): RemoteWriteProposal[] {
    return listPendingProposals(this.db)
      .map((operation) => {
        const payload = this.payloads.get(operation.proposalId)
        return payload ? this.viewOf(operation, payload.params) : null
      })
      .filter((item): item is RemoteWriteProposal => item !== null)
  }

  /**
   * 启动扫描：把上一个进程留下的待确认提案作废。
   *
   * 正文不在库里，重启后它们**无法执行**；留着只会给用户一个点了也失败的
   * 按钮。这里宁可让客户端重发一次，也不做「看起来还在等」的假象。
   *
   * P2-B2B-2 补齐 `approved` 场景：用户在最后确认后、业务事务开始前进程被
   * SIGKILL 时，库里会持久存在 `approved` 行。重启后原始参数（内存 payload）
   * 必然已经丢失，**不能**仅凭 approved 状态重新调用 Handler——那等于猜测
   * 或重建业务参数。这里把全部 approved 一并转入 `expired`（安全终态），
   * AI 与 UI 通过真实状态看到「已失效，请重新发起」（契约冻结 §4.4）。
   */
  recoverOnStartup(): { expired: string[]; outcomeUnknown: string[] } {
    const base = recoverInterruptedWriteOperations(this.db, this.now())
    const expired = [...base.expired]
    for (const operation of listPendingProposals(this.db)) {
      if (expireProposal(this.db, operation.proposalId, this.now())) {
        expired.push(operation.proposalId)
      }
    }
    for (const operation of listApprovedProposals(this.db)) {
      if (expireProposal(this.db, operation.proposalId, this.now())) {
        expired.push(operation.proposalId)
      }
    }
    this.payloads.clear()
    return { expired, outcomeUnknown: base.outcomeUnknown }
  }

  /**
   * 只读状态查询（为后续 `get_write_status` MCP 工具保留的服务层接口）。
   *
   * **本阶段不注册成对外工具**（`REMOTE_TOOLS` 未动），也不经 IPC 暴露给
   * Renderer。归属过滤由调用方用**已认证上下文**的 grantId/clientId 强制：
   * 不属于当前 Grant 的提案统一返回 `NOT_FOUND`（不区分不存在与不属于你，
   * 避免 proposal id 存在性探针）。返回字段按契约冻结 §4.3，**不含正文、
   * digest、grant/client 原文**。
   */
  getStatus(
    proposalId: string,
    identity: { grantId: string; clientId: string }
  ): RemoteWriteStatusResult {
    const row = getProposal(this.db, proposalId)
    if (
      !row ||
      row.grantId !== identity.grantId ||
      row.clientId !== identity.clientId
    ) {
      return { ok: false, code: 'NOT_FOUND', message: 'proposal not found' }
    }
    /**
     * 有效状态（P2-B2B-4.2）：库里的 `expired` 是**惰性物化**的——只有用户点
     * 确认或启动扫描才会写。查询是只读的，不能为了对外好看去改库；但对外也
     * 不能把一条已经过了截止时间、按钮点不动的提案说成 `pending`。
     *
     * 所以在这里按 `expires_at` 现算一次：`status` 一律表示**有效状态**，
     * 与 UI 的 disabled 判定、Confirm Handler 的拒绝判定用同一个边界
     * （`expiresAt <= now`）。数据库里的 `persisted_status` 可能仍是
     * `pending_approval`，这是已知且被文档化的时间差。
     */
    const now = this.now()
    // P2-B2B-5.2.1：有效状态判定收敛到 isEffectivelyExpired——与确认入口、
    // 去重过滤共用同一条 `expires_at <= now` 边界。
    const effective: RemoteWriteStatus = isEffectivelyExpired(row, now)
      ? 'expired'
      : row.status
    const base = {
      status: effective,
      proposal_id: row.proposalId,
      tool: row.toolName as RemoteWriteToolName
    }

    if (effective !== row.status) {
      // 惰性过期：确定没有写入，也确定不会再执行（确认端有同一道时间检查）。
      return {
        ok: true,
        ...base,
        created_at: row.createdAt,
        expires_at: row.expiresAt === null ? null : new Date(row.expiresAt).toISOString(),
        // 刻意不给 finished_at：库里的 updated_at 还是创建时间，那是错的时间点。
        may_have_committed: false,
        retryable: true
      }
    }

    switch (row.status) {
      case 'pending_approval':
      case 'approved':
        return {
          ok: true,
          ...base,
          created_at: row.createdAt,
          expires_at: row.expiresAt === null ? null : new Date(row.expiresAt).toISOString(),
          may_have_committed: false,
          retryable: false,
          next_action: 'confirm_in_desktop'
        }
      case 'executing':
        // 架构上不可观察（同步事务内），真出现即实现偏离设计——如实返回原态，
        // 不伪装成功，也不自动重试。
        return {
          ok: true,
          ...base,
          created_at: row.createdAt,
          expires_at: null,
          may_have_committed: true,
          retryable: false,
          next_action: 'verify_business_state'
        }
      case 'succeeded':
        return {
          ok: true,
          ...base,
          entity_type: row.entityType,
          entity_id: row.entityId,
          finished_at: row.updatedAt,
          replayable: true,
          may_have_committed: true,
          retryable: false,
          // P2-B2B-4.2：只有真实存在该概念的提案才有这个字段。取值用显式
          // 白名单，库里出现意外值就当作「没有结论」，不把脏数据透给 AI。
          ...(row.resultKind === 'created' || row.resultKind === 'existing_reused'
            ? { result_kind: row.resultKind }
            : {})
        }
      case 'rejected':
      case 'expired':
      case 'failed':
        return {
          ok: true,
          ...base,
          finished_at: row.updatedAt,
          // 拒绝/过期：确定没有写入，可安全重新发起；失败按分类判定。
          may_have_committed: false,
          retryable:
            row.status === 'failed' && row.lastErrorCode
              ? failureClassFor(row.lastErrorCode as RemoteWriteRefusalCode) !== 'outcome_unknown'
              : true,
          // P2-B2B-3.2：失效原因单独给（与执行失败不同维度）。
          ...(row.status === 'expired' && row.invalidationReason
            ? { invalidation_reason: row.invalidationReason as RemoteWriteInvalidationReason }
            : {}),
          ...(row.status === 'failed' && row.lastErrorCode
            ? {
                error_code: row.lastErrorCode as RemoteWriteRefusalCode,
                failure_class: failureClassFor(row.lastErrorCode as RemoteWriteRefusalCode)
              }
            : {})
        }
      case 'outcome_unknown':
        return {
          ok: true,
          ...base,
          finished_at: row.updatedAt,
          may_have_committed: true,
          retryable: false,
          next_action: 'verify_business_state',
          requires_manual_verification: true
        }
    }
  }

  // MARK: - 失效（P2-B2B-3.2）

  /**
   * 失效全部未执行的 Remote 提案（全局关闭 / 设备撤销 / 换账号）。
   *
   * 只动 `pending_approval` 与 `approved`；`executing` 及任何终态行一行不碰。
   * 返回真的被改到的 proposal id，供渲染层撤卡片。
   */
  invalidateAll(reason: RemoteWriteInvalidationReason): string[] {
    const result = invalidateProposals(this.db, { reason, now: this.now() })
    for (const proposalId of result.proposalIds) this.payloads.delete(proposalId)
    if (result.proposalIds.length > 0) {
      this.onInvalidated?.({ proposalIds: result.proposalIds, reason })
    }
    return result.proposalIds
  }

  /**
   * 失效「不在给定集合里」的 Grant 名下的未执行提案（P2-B2B-3.2）。
   *
   * `hello_ok` 是全量快照：快照里没有的授权就是 Cloud 侧已经没有的授权。
   * 断线会清空内存 grant 表，所以不能靠"对比上一次内存快照"来发现撤销，
   * 只能拿库里的 `grant_id` 与当前快照求差集。
   */
  invalidateGrantsExcept(liveGrantIds: ReadonlySet<string>, reason: RemoteWriteInvalidationReason): string[] {
    const released: string[] = []
    for (const grantId of listExpirableGrantIds(this.db)) {
      if (liveGrantIds.has(grantId)) continue
      released.push(...this.invalidateGrant(grantId, reason))
    }
    return released
  }

  /** 失效某个 Grant 名下的未执行提案（Grant 撤销）。 */
  invalidateGrant(grantId: string, reason: RemoteWriteInvalidationReason): string[] {
    const result = invalidateProposals(this.db, { grantId, reason, now: this.now() })
    for (const proposalId of result.proposalIds) this.payloads.delete(proposalId)
    if (result.proposalIds.length > 0) {
      this.onInvalidated?.({ proposalIds: result.proposalIds, reason })
    }
    return result.proposalIds
  }

  // MARK: - 确认 / 拒绝

  /**
   * 远程写入策略检查（P2-B2B-3.2）。返回 `null` = 可以继续；否则为拒绝原因。
   *
   * 三态而不是布尔：`known:false`（从未同步 / 连接已断）与
   * `known:true, enabled:false`（Cloud 明确关闭）必须给用户不同的解释，
   * 但对执行来说都是拒绝。**不存在默认允许**。
   */
  private policyRefusal(): { code: RemoteWriteRefusalCode; message: string } | null {
    const policy = this.writePolicy()
    if (!policy.known) {
      return {
        code: 'AUTHORIZATION_UNAVAILABLE',
        message:
          'the remote write policy could not be confirmed (link not connected or policy not synced); nothing was executed'
      }
    }
    if (!policy.enabled) {
      return {
        code: 'REMOTE_WRITE_DISABLED',
        message: 'remote write has been turned off by the server; nothing was executed'
      }
    }
    return null
  }

  /** 单条失效 + 通知渲染层（内部用）。 */
  private invalidateOne(proposalId: string, reason: RemoteWriteInvalidationReason): boolean {
    const changed = invalidateProposal(this.db, proposalId, reason, this.now())
    if (changed) {
      this.payloads.delete(proposalId)
      this.onInvalidated?.({ proposalIds: [proposalId], reason })
    }
    return changed
  }

  /** 供 IPC 在发起第二次确认前向 Cloud 申请 Lease；只读，不含正文。 */
  getLeaseContext(proposalId: string): LeaseContext | null {
    const row = getProposal(this.db, proposalId)
    if (!row) return null
    // 只有还能推进的提案才值得向 Cloud 要授权：终态提案会被 confirm 直接
    // 回放/拒绝，为它签一条 Lease 只会让 drain 白等一个 TTL。
    if (row.status !== 'pending_approval' && row.status !== 'approved') return null
    if (row.expiresAt !== null && row.expiresAt <= this.now()) return null
    return {
      grantId: row.grantId,
      clientId: row.clientId,
      proposalId: row.proposalId,
      toolName: row.toolName,
      paramsDigest: row.paramsDigest,
      grantEpoch: this.currentGrantEpoch(row.grantId)
    }
  }

  /** P2-B2B-5.3B：Cloud origin 与当前用户由装配层在账户服务就绪后注入。 */
  setLeaseBinding(issuer: string, currentUserId: () => string | null): void {
    this.leaseIssuer = issuer
    this.leaseUser = currentUserId
  }

  /** 远端配对设备 id（与本地 change-log 的 db.deviceId 不是同一个）。 */
  setLeaseDeviceId(deviceId: string | null): void {
    if (deviceId) this.leaseDeviceId = deviceId
  }

  /** Grant epoch 权威值来自已安装的授权快照，由外部注入。 */
  private grantEpochOf: (grantId: string) => number = () => 1
  setGrantEpochSource(fn: (grantId: string) => number): void {
    this.grantEpochOf = fn
  }
  private currentGrantEpoch(grantId: string): number {
    return this.grantEpochOf(grantId)
  }

  /**
   * P2-B2B-5.3B：第二次确认必须携带 Cloud 在线执行 Lease。
   * 没有有效 Lease 时 fail-closed——绝不退回旧的本地快照执行。
   */
  /**
   * 执行授权的完整校验（P2-B2B-5.3B.1）。
   *
   * 只在**会推进执行**的两个状态（pending_approval / approved）调用：
   * 终态提案走回放或拒绝，不需要、也不应该为它签一条 Lease。
   * 任何一项不符都返回 refuse，调用方直接返回，绝不落 approved。
   */
  private leaseRefusal(
    row: WriteOperation,
    proposalId: string,
    lease: ExecutionLease | undefined
  ): RemoteWriteDecision | null {
    if (!lease) {
      return this.refuseDecision(proposalId, 'LEASE_REQUIRED', 'online execution lease is required')
    }
    const expectedIssuer = this.leaseIssuer
    const bindingOk =
      lease.grant_id === row.grantId &&
      lease.client_id === row.clientId &&
      lease.device_id === this.leaseDeviceId &&
      lease.user_id === this.leaseUser() &&
      lease.proposal_id === proposalId &&
      lease.tool_name === row.toolName &&
      lease.params_digest === row.paramsDigest &&
      lease.grant_epoch === this.currentGrantEpoch(row.grantId) &&
      lease.audience === 'brewphase-desktop' &&
      lease.issuer === expectedIssuer
    if (!bindingOk) {
      return this.refuseDecision(
        proposalId,
        'LEASE_INVALID',
        'execution lease does not match this proposal or origin'
      )
    }
    // 服务端时间与本机单调时钟结合：只用未过期的剩余寿命，避免时钟偏差放大窗口。
    const remainingMs = lease.expires_at_ms - Date.now()
    if (remainingMs < LEASE_MIN_REMAINING_MS) {
      return this.refuseDecision(
        proposalId,
        'LEASE_EXPIRED',
        'execution lease has too little time left to run this write'
      )
    }
    this.activeLeaseDeadlineMono = performance.now() + remainingMs
    this.activeLeaseId = lease.lease_id
    return null
  }

  confirm(proposalId: string, lease?: ExecutionLease): RemoteWriteDecision {
    this.activeLeaseDeadlineMono = null
    this.activeLeaseId = null
    const now = this.now()
    const row = getProposal(this.db, proposalId)
    if (!row) return this.refuseDecision(proposalId, 'NOT_FOUND', 'unknown proposal')

    switch (row.status) {
      case 'succeeded':
        return {
          kind: 'replayed',
          proposalId,
          entityType: row.entityType,
          entityId: row.entityId
        }
      case 'rejected':
        return this.refuseDecision(proposalId, 'REJECTED', 'the user rejected this proposal')
      case 'expired':
        return this.refuseDecision(proposalId, 'EXPIRED', 'this proposal has expired')
      case 'outcome_unknown':
        return this.refuseDecision(
          proposalId,
          'OUTCOME_UNKNOWN',
          'the previous run may have written data; ask the client to re-read before retrying'
        )
      case 'executing':
        return this.refuseDecision(
          proposalId,
          'ALREADY_EXECUTING',
          'this proposal is already being executed'
        )
      case 'failed':
        return this.refuseDecision(
          proposalId,
          'EXECUTION_FAILED',
          'this proposal already failed; ask the client to create a new one'
        )
      case 'pending_approval':
        if (row.expiresAt !== null && row.expiresAt <= now) {
          expireProposal(this.db, proposalId, now)
          return this.refuseDecision(proposalId, 'EXPIRED', 'this proposal has expired')
        }
        if (!this.payloads.has(proposalId)) {
          // 内容已随进程消失：作废，而不是让用户白点一次。
          expireProposal(this.db, proposalId, now)
          return this.refuseDecision(
            proposalId,
            'PAYLOAD_UNAVAILABLE',
            'the request content is no longer available (app restarted); ask the client to resend'
          )
        }
        // P2-B2B-3.2：策略检查放在用户点确认的这一刻，而不是只在创建时检查。
        // 顺序刻意在 guard **之前**：断线时 guard 也会失败，但那时更准确的
        // 解释是「授权状态无法确认」而不是「授权已被撤销」——后者是断言，
        // 前者才是事实。
        // 「明确关闭」→ 顺手把这条提案失效（原因写库，UI 有据可依）；
        // 「无法确认」→ 不改状态（可能只是瞬时断线，重连后仍在 TTL 内可确认）。
        {
          const refusal = this.policyRefusal()
          if (refusal) {
            if (refusal.code === 'REMOTE_WRITE_DISABLED') {
              this.invalidateOne(proposalId, 'remote_write_disabled')
            }
            return this.refuseDecision(proposalId, refusal.code, refusal.message)
          }
        }
        {
          const guard = this.grantGuard(row.grantId)
          if (!guard.ok) {
            if (guard.reason === 'context_not_ready') {
              // P2-B2B-5.3C.2：「无法确认」不是「已撤销」。与 policyRefusal
              // 同一条纪律——不改状态（可能只是瞬时断线，重连后仍在 TTL 内
              // 可确认），只如实拒绝。
              return this.refuseDecision(
                proposalId,
                'AUTHORIZATION_UNAVAILABLE',
                'the grant state could not be confirmed (link not connected); nothing was executed'
              )
            }
            expireProposal(this.db, proposalId, now)
            return this.refuseDecision(
              proposalId,
              'GRANT_REVOKED',
              'this grant is no longer valid'
            )
          }
        }
        // P2-B2B-5.3B.1：**先拿到有效 Lease 再推进 approved**。
        // 反过来（先 approve 再校验）会让一次没有授权的点击把提案钉在
        // approved 上，UI 显示「进行中」而其实什么都没执行。
        {
          const refusal = this.leaseRefusal(row, proposalId, lease)
          if (refusal) return refusal
        }
        if (!approveProposal(this.db, proposalId, now)) {
          // 并发确认：另一个调用先推进了状态。以库里的状态为准。
          const fresh = getProposal(this.db, proposalId)
          if (!fresh) return this.refuseDecision(proposalId, 'NOT_FOUND', 'unknown proposal')
          if (fresh.status === 'succeeded') {
            return {
              kind: 'replayed',
              proposalId,
              entityType: fresh.entityType,
              entityId: fresh.entityId
            }
          }
          if (fresh.status === 'executing') {
            return this.refuseDecision(
              proposalId,
              'ALREADY_EXECUTING',
              'this proposal is already being executed'
            )
          }
          if (fresh.status === 'rejected') {
            return this.refuseDecision(proposalId, 'REJECTED', 'the user rejected this proposal')
          }
          if (fresh.status === 'expired') {
            return this.refuseDecision(proposalId, 'EXPIRED', 'this proposal has expired')
          }
          return this.refuseDecision(proposalId, 'NOT_PENDING', `status is ${fresh.status}`)
        }
        break
      case 'approved':
        // 上一轮抢占后回滚了（业务抛错、进程中断）。允许重新确认，仍然由
        // 条件更新抢占，不会双执行。
        //
        // 但 TTL 是**请求**的有效期，不是「用户第一次点过就永久有效」：
        // 回滚残留的 approved 同样会过期。否则一条重启前批准的提案可以在
        // 任意长的将来被执行，与 UI（按 expires_at 禁用）和
        // get_write_status（按 expires_at 报 expired）互相矛盾。
        if (row.expiresAt !== null && row.expiresAt <= now) {
          expireProposal(this.db, proposalId, now)
          return this.refuseDecision(proposalId, 'EXPIRED', 'this proposal has expired')
        }
        {
          const refusal = this.leaseRefusal(row, proposalId, lease)
          if (refusal) return refusal
        }
        break
      default:
        return this.refuseDecision(proposalId, 'NOT_PENDING', 'unexpected status')
    }

    const payload = this.payloads.get(proposalId)
    if (!payload) {
      expireProposal(this.db, proposalId, now)
      return this.refuseDecision(
        proposalId,
        'PAYLOAD_UNAVAILABLE',
        'the request content is no longer available (app restarted); ask the client to resend'
      )
    }
    // 确认与执行之间同样要重新校验：Grant 可能刚被撤销。
    {
      const guard = this.grantGuard(row.grantId)
      if (!guard.ok) {
        // 落稳定错误码：get_write_status 可判定为「执行前拒绝，未写入」。
        // CHECK 约束不含 AUTHORIZATION_UNAVAILABLE——库里落 EXECUTION_FAILED
        //（与 LEASE_EXPIRED 同一模式：库内稳定码、对外精确码）。
        if (guard.reason === 'context_not_ready') {
          failProposal(this.db, proposalId, { errorCode: 'EXECUTION_FAILED', now })
          return this.refuseDecision(
            proposalId,
            'AUTHORIZATION_UNAVAILABLE',
            'the grant state could not be confirmed (link not connected); nothing was executed'
          )
        }
        failProposal(this.db, proposalId, { errorCode: 'GRANT_REVOKED', now })
        return this.refuseDecision(proposalId, 'GRANT_REVOKED', 'this grant is no longer valid')
      }
    }
    // 策略的第二道检查（P2-B2B-3.2）：从「用户点确认」到「进入事务」之间还有
    // 一次状态推进，撤销/关闭事件可能刚好落在这个窗口里。这一道紧挨着
    // `execute()`，中间没有 await，把竞态窗口压到最小。
    {
      const refusal = this.policyRefusal()
      if (refusal) {
        if (refusal.code === 'REMOTE_WRITE_DISABLED') {
          this.invalidateOne(proposalId, 'remote_write_disabled')
        }
        return this.refuseDecision(proposalId, refusal.code, refusal.message)
      }
    }

    return this.execute(row, payload)
  }

  reject(proposalId: string): RemoteWriteDecision {
    const now = this.now()
    const row = getProposal(this.db, proposalId)
    if (!row) return this.refuseDecision(proposalId, 'NOT_FOUND', 'unknown proposal')
    if (row.status === 'rejected') return { kind: 'rejected', proposalId }
    if (row.status === 'succeeded') {
      return this.refuseDecision(
        proposalId,
        'NOT_PENDING',
        'this proposal already succeeded; rejecting it would not undo the write'
      )
    }
    if (!rejectProposal(this.db, proposalId, now)) {
      return this.refuseDecision(proposalId, 'NOT_PENDING', `status is ${row.status}`)
    }
    this.payloads.delete(proposalId)
    return { kind: 'rejected', proposalId }
  }

  // MARK: - 执行

  private execute(row: WriteOperation, payload: ProposalPayload): RemoteWriteDecision {
    const buffered = new RecordingEvents()
    let outcome
    try {
      outcome = runClaimedWriteOperation(
        this.db,
        {
          proposalId: row.proposalId,
          grantId: row.grantId,
          toolName: row.toolName,
          paramsDigest: row.paramsDigest
        },
        (scoped) => {
          // 写锁已取得、业务 SQL 之前复核 Lease；这一段与 COMMIT 之间无 await。
          if (this.activeLeaseDeadlineMono === null || performance.now() >= this.activeLeaseDeadlineMono) {
            throw new LeaseExpiredError('execution lease expired before business write')
          }
          return this.runHandler(scoped, row, payload, buffered)
        },
        (scoped) => {
          // markSucceeded 已执行、事务即将 COMMIT：授权窗口的最后一次校验。
          // 留出 COMMIT 余量，过期就整笔回滚，绝不让越权写入落盘。
          if (
            this.activeLeaseDeadlineMono === null ||
            performance.now() + LEASE_COMMIT_MARGIN_MS >= this.activeLeaseDeadlineMono
          ) {
            throw new LeaseExpiredError('execution lease expired before commit')
          }
          // P2-B2B-5.6：把「这次 Lease 的完成确认」写进**同一个事务**。
          //
          // 位置是刻意的：在 markSucceeded 之后、COMMIT 之前，且在任何
          // HTTP 之前。事务提交 ⇒ 业务数据 + succeeded + ACK 待办同时存在；
          // 事务回滚（含这里的 INSERT 失败）⇒ 三者一起消失。
          //
          // 不在这里发 HTTP、不在这里 await：SQLite 事务里不允许异步，
          // 发送由 COMMIT 之后的 Worker 负责。
          if (this.activeLeaseId !== null) {
            enqueueAckOutbox(scoped, {
              leaseId: this.activeLeaseId,
              proposalId: row.proposalId,
              result: 'completed',
              operationStatus: 'executed',
              now: this.now()
            })
          }
        }
      )
    } catch (error) {
      // 业务校验失败是**终态**：让它停在 approved 只会让用户反复点、反复失败。
      // catch 覆盖整个 BEGIN IMMEDIATE 事务：异常 = 业务写入与 executing 一起
      // 回滚，库里没有提交证据，落码后可判为 validation_failed /
      // execution_failed_no_commit（failureClassFor）。
      const code: RemoteWriteRefusalCode =
        isApplicationError(error) && error.code === 'STALE_RECORD'
          ? 'STALE_RECORD'
          : isApplicationError(error) && error.code === 'NOT_FOUND'
            ? 'MISSING_REFERENCE'
            : isApplicationError(error) && error.code === 'VALIDATION_ERROR'
              ? 'VALIDATION_ERROR'
              : 'EXECUTION_FAILED'
      // Lease 过期没有单独的持久码：`last_error_code` 的 CHECK 是 migration 22
      // 冻结的枚举，加值要重建这张安全关键表（本阶段刻意不做）。库里落
      // EXECUTION_FAILED（事实：事务已回滚、未提交），对外仍报精确原因。
      failProposal(this.db, row.proposalId, { errorCode: code, now: this.now() })
      const refusal: RemoteWriteRefusalCode =
        error instanceof LeaseExpiredError ? 'LEASE_EXPIRED' : code
      return this.refuseDecision(row.proposalId, refusal, (error as Error).message)
    } finally {
      // 无论提交还是回滚，本次 Lease 都已完成它的使命：清掉绑定，
      // 避免下一次执行误用一条已经用过（或已作废）的 lease_id。
      this.activeLeaseId = null
    }

    if (outcome.kind === 'executed') {
      this.payloads.delete(row.proposalId)
      for (const domain of buffered.domains) this.events.emit(domain)
      return {
        kind: outcome.result.alreadyApplied ? 'already_applied' : 'executed',
        proposalId: row.proposalId,
        entityType: outcome.operation.entityType,
        entityId: outcome.operation.entityId
      }
    }
    if (outcome.kind === 'replayed') {
      this.payloads.delete(row.proposalId)
      return {
        kind: 'replayed',
        proposalId: row.proposalId,
        entityType: outcome.operation.entityType,
        entityId: outcome.operation.entityId
      }
    }

    const reason = outcome.reason
    if (reason === 'already_executing') {
      return this.refuseDecision(
        row.proposalId,
        'ALREADY_EXECUTING',
        'this proposal is already being executed'
      )
    }
    if (reason === 'grant_mismatch' || reason === 'tool_mismatch' || reason === 'params_mismatch') {
      return this.refuseDecision(
        row.proposalId,
        'PROPOSAL_CONFLICT',
        `proposal does not match the stored request (${reason})`
      )
    }
    return this.refuseDecision(row.proposalId, 'NOT_PENDING', `proposal is ${reason}`)
  }

  /**
   * 真正调用业务 Handler。**复用 `TOOL_HANDLERS`**——URL 规范化、标签归属、
   * 载体规则、乐观锁全部走既有实现，这里不复制任何一条业务规则。
   */
  private runHandler(
    scoped: Db,
    row: WriteOperation,
    payload: ProposalPayload,
    buffered: RecordingEvents
  ): {
    entityType: string | null
    entityId: string | null
    data: unknown
    alreadyApplied?: boolean
    resultKind?: 'created' | 'existing_reused'
  } {
    const records = new RecordService(scoped, this.deviceId, buffered, this.scheduleMetadata)
    const services: ToolServices = { ...this.services, records }
    const context: ToolExecutionContext = {
      channel: 'remote',
      actor: { kind: 'remote_grant', clientId: row.clientId, grantCtx: row.grantId }
    }
    const toolName = payload.toolName as ToolName

    try {
      const result = TOOL_HANDLERS[toolName](services, payload.params, context)
      return {
        entityType: result.entityType ?? null,
        entityId: result.entityId ?? null,
        data: result.data,
        // 结果类型只能来自 handler 的真实返回值；没给就不落库。
        ...(result.resultKind ? { resultKind: result.resultKind } : {})
      }
    } catch (error) {
      // 只有 update_record 存在「数据已经达标、但不是我写的」这一态。
      if (
        toolName === 'update_record' &&
        isApplicationError(error) &&
        error.code === 'STALE_RECORD' &&
        isUpdatePatchApplied(scoped, payload.params)
      ) {
        const recordId = payload.params.record_id as string
        return {
          entityType: 'record',
          entityId: recordId,
          data: { already_applied: true, record_id: recordId },
          alreadyApplied: true
        }
      }
      throw error
    }
  }

  // MARK: - 视图

  private viewOf(operation: WriteOperation, params: Record<string, unknown>): RemoteWriteProposal {
    const toolName = operation.toolName as RemoteWriteToolName
    const { headline, fields, warnings } = this.describe(toolName, params)
    const since = this.now() - DUPLICATE_WINDOW_MS
    const duplicates = findRecentSuccessfulDuplicates(this.db, {
      grantId: operation.grantId,
      toolName: operation.toolName,
      paramsDigest: operation.paramsDigest,
      since
    })
    if (duplicates.length > 0) {
      warnings.push('最近 2 分钟内已经有一条完全相同的写入成功；确认前请核对是否重复操作。')
    }
    return {
      proposalId: operation.proposalId,
      toolName,
      status: operation.status,
      clientLabel: `客户端 ${shortId(operation.clientId)}`,
      grantLabel: `授权 ${shortId(operation.grantId)}`,
      createdAt: operation.createdAt,
      expiresAt: operation.expiresAt,
      headline,
      fields,
      warnings
    }
  }

  private describe(
    toolName: RemoteWriteToolName,
    params: Record<string, unknown>
  ): { headline: string; fields: RemoteWriteField[]; warnings: string[] } {
    const warnings: string[] = []
    const tagNames = new Map(this.services.records.listTags().map((tag) => [tag.id, tag.name]))

    if (toolName === 'create_tag') {
      const name = String(params.name ?? '').trim()
      // 同名复用是产品既有语义（不重复建）。用户点确认前就该知道这一次
      // 不会产生新标签，否则会以为「创建」失败或重复创建了。
      if (this.services.records.listTags().some((tag) => tag.name === name)) {
        warnings.push(`已存在同名标签「${name}」，确认后会复用它，不会重复创建。`)
      }
      return {
        headline: '新建标签',
        fields: [{ label: '标签名', value: name, mono: true }],
        warnings
      }
    }

    if (toolName === 'create_record') {
      const carrier = params.carrier === 'link' ? '链接' : '文字'
      const fields: RemoteWriteField[] = [{ label: '类型', value: carrier }]
      fields.push({ label: '标题', value: textOrPlaceholder(params.title, '（未命名）'), mono: true })
      if (params.carrier === 'link') {
        fields.push({ label: '链接', value: String(params.url ?? ''), mono: true })
      }
      const tagIds = (params.tag_ids as string[] | undefined) ?? []
      if (tagIds.length > 0) {
        fields.push({ label: '标签', value: describeTags(tagIds, tagNames, warnings), mono: true })
      }
      const note = typeof params.note === 'string' ? params.note : ''
      if (note.trim().length > 0) {
        fields.push({ label: '正文', value: preview(note), mono: true })
      }
      return { headline: '新建记录', fields, warnings }
    }

    // update_record
    const recordId = String(params.record_id ?? '')
    const current = getRecord(this.db, recordId)
    const patch = (params.patch ?? {}) as {
      title?: string
      note?: string
      url?: string
      tag_ids?: string[]
    }
    const fields: RemoteWriteField[] = [
      {
        label: '记录',
        value: current ? `${current.title || '（未命名）'} · ${shortId(recordId)}` : shortId(recordId),
        mono: true
      }
    ]
    if (patch.title !== undefined) {
      fields.push({
        label: '标题',
        value: changeText(current?.title, patch.title),
        mono: true
      })
    }
    if (patch.note !== undefined) {
      fields.push({
        label: '正文',
        value: changeText(current?.note, patch.note),
        mono: true
      })
    }
    if (patch.url !== undefined) {
      fields.push({
        label: '链接',
        value: changeText(current?.urlString, patch.url),
        mono: true
      })
    }
    if (patch.tag_ids !== undefined) {
      fields.push({
        label: '标签',
        value: describeTags(patch.tag_ids, tagNames, warnings),
        mono: true
      })
    }
    return { headline: '修改记录', fields, warnings }
  }

  private refuseDecision(
    proposalId: string,
    code: RemoteWriteRefusalCode,
    message: string
  ): RemoteWriteDecision {
    return { kind: 'refused', proposalId, code, message }
  }
}

// MARK: - 纯函数（导出以便单测）

/** 标签集合比较用：去重 + 排序，**不看数组顺序**。 */
export function normalizeTagIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort()
}

export function sameTagSet(a: readonly string[], b: readonly string[]): boolean {
  const left = normalizeTagIds(a)
  const right = normalizeTagIds(b)
  return left.length === right.length && left.every((id, index) => id === right[index])
}

/**
 * `update_record` 的「数据是否已经等于 patch 目标」判定。
 *
 * **全部字段都满足**才算达标；任一不满足、或 patch 为空，都返回 false
 * （后者是因为「什么都没改」不能证明任何事）。
 *
 * 注意：这只回答「现在是不是这个样子」，**不回答**「是不是这次请求写的」。
 * 所以调用方只能把它报成 `already_applied`，不能报成 `replayed`。
 */
export function isUpdatePatchApplied(db: Db, params: Record<string, unknown>): boolean {
  const recordId = params.record_id
  if (typeof recordId !== 'string') return false
  const current = getRecord(db, recordId)
  if (!current) return false

  const patch = (params.patch ?? {}) as {
    title?: string
    note?: string
    url?: string
    tag_ids?: string[]
  }
  let checked = 0

  if (patch.title !== undefined) {
    if (current.title !== patch.title) return false
    checked += 1
  }
  if (patch.note !== undefined) {
    if (current.note !== patch.note) return false
    checked += 1
  }
  if (patch.url !== undefined) {
    if (current.urlString !== patch.url.trim()) return false
    checked += 1
  }
  if (patch.tag_ids !== undefined) {
    if (!sameTagSet(current.tagIds, patch.tag_ids)) return false
    checked += 1
  }

  return checked > 0
}

function refuse(code: RemoteWriteRefusalCode, message: string, proposalId?: string): ProposeResult {
  return proposalId === undefined ? { ok: false, code, message } : { ok: false, code, message, proposalId }
}

function shortId(value: string): string {
  return value.length <= 8 ? value : `${value.slice(0, 8)}…`
}

function preview(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length <= PREVIEW_LIMIT ? flat : `${flat.slice(0, PREVIEW_LIMIT)}…`
}

function textOrPlaceholder(value: unknown, placeholder: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value : placeholder
}

function changeText(before: string | null | undefined, after: string): string {
  const from = before && before.length > 0 ? preview(before) : '（空）'
  const to = after.length > 0 ? preview(after) : '（清空）'
  return `${from} → ${to}`
}

function describeTags(
  ids: readonly string[],
  names: Map<string, string>,
  warnings: string[]
): string {
  const labels = ids.map((id) => {
    const name = names.get(id)
    if (name) return name
    warnings.push(`标签 ${shortId(id)} 在当前资料库中不存在，执行会被拒绝。`)
    return `未知标签 ${shortId(id)}`
  })
  return labels.length > 0 ? [...new Set(labels)].join('、') : '（无）'
}
