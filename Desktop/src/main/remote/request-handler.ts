import { createHash } from 'node:crypto'
import type { Db } from '../database/client'
import { executeTool } from '../application/mcp-tools/tool-executor'
import type { ToolServices } from '../application/mcp-tools/tool-services'
import { writeAuditResult } from '../mcp-bridge/audit-log'
import type { RemoteErrorCode, RemoteReq, RemoteScope } from '../../shared/contracts/remote'
import {
  isRemoteStatusTool,
  isRemoteWriteTool,
  remoteWriteStatusInputSchema,
  type RemoteWriteRefusalCode
} from '../../shared/contracts/remote-write'
import type { RemoteWriteService } from '../application/remote-write/remote-write-service'
import type { ToolExecutionContext } from '../../shared/contracts/mcp'
import { effectiveScopes, effectiveTools, isRetryableRemoteError, scopeForTool, toRemoteErrorCode } from './remote-policy'
import type { GrantContextState, InstalledGrant } from './grant-context'
import { lookupGrant } from './grant-context'
import type { ResultCache } from './result-cache'
import { cacheKey } from './result-cache'

/**
 * 一次 `req` 的全部处理：准入 → 缓存 → executeTool → 审计 → `res`。
 *
 * ## 顺序不可调换（协议 §6.2 / §8.5）
 *
 * ```
 *  1. 本地远程开关 / draining
 *  2. 帧大小 / JSON 合法（由 link-client 已把关）
 *  3. deadline（epoch 一次换算成 monotonic）
 *  4. grant_ctx 已知 / active / epoch 当前
 *  5. bound_user_id == boundUserId
 *  6. tool ∈ REMOTE_TOOLS
 *  7. required_scope ∈ effectiveScopes(grant)
 *  8. tool ∈ allowed_tools ∩ toolsForScopes
 *  9. request_hash 与当前帧内容一致      ← **首次请求也要验**
 * 10. 缓存查询（键 = grant_ctx + delivery_id）
 * 11. executeTool
 * 12. 审计（**单出口**）
 * 13. res
 * ```
 *
 * **缓存必须在 6–9 之后**：先查缓存会让「已关开关 / scope 收紧 / 设备撤销 /
 * grant 撤销 / 请求内容被换掉」全部失效，AI 仍能拿到旧数据。这是最隐蔽的越权路径。
 *
 * ## 审计口径（安全运维 §6.5.4.1）
 *
 * 一次 `req` 至多写**一行**。哪些阶段记、哪些不记，见 `reject()` 的调用点。
 * 分支里**不得**再调审计——重复记账会让「一次越权尝试」看起来像两次。
 *
 * ### Remote Audit 记录的是本地事实（P2-3 口径固化）
 *
 * 一行 Remote Audit 证明的是「**Desktop 本地工具实际执行并产生了这个结果**」
 * （或在准入/执行中失败），**不等于 Cloud 一定收到了 `res`，也不等于调用方
 * 一定收到了结果**。典型时序：
 *
 * 1. Desktop 完成同步工具执行，本地写入一行成功审计；
 * 2. Cloud 因 Grant 撤销或超时已先结算了该请求
 *    （`GRANT_REVOKED` / `REQUEST_CANCELLED` / `REQUEST_TIMEOUT`）；
 * 3. Desktop 随后处理迟到的 `cancel` 或连接状态变化，执行结果照常写缓存；
 * 4. 调用方看到的最终结果可能与这行成功审计不同——迟到的 `res` 会被 Cloud
 *    按已结算忽略。
 *
 * 因此，**一条成功的本地执行审计，证明本地工具执行成功，不单独证明远端响应
 * 已成功交付。** 由这条口径保持不变的还有：实际读取已完成则成功审计保留；
 * 迟到 `cancel` 不删除审计；revoke 前后的请求准入顺序不变；审计单出口、
 * 不产生重复审计；`cache.drop()` 的条件不为修正口径而改变。
 */

const FALLBACK_DEADLINE_MS = 15_000

export type RequestHandlerDeps = {
  db: Db
  services: ToolServices
  cache: ResultCache
  /** 读当前开关（每次请求都读，开关可能刚被关掉）。 */
  isEnabled(): boolean
  /**
   * 连接是否处于 `draining`。
   *
   * draining 期间仍可能收到 Cloud 已经排队的 `req`；本地必须拒绝而不是执行——
   * 进程马上要断，执行完的 `res` 多半发不出去，等于白做一次读取并留下一条
   * 「成功」审计。用 `DEVICE_BUSY`（可重试）：Cloud 在重连后重投即可。
   */
  isDraining(): boolean
  /** 本机绑定的 Cloud 用户。 */
  boundUserId(): string | null
  /** 设备 id，用于审计的 `client_id`。 */
  deviceId(): string | null
  /** 读当前 grant 上下文（引用，不是拷贝）。 */
  grants(): GrantContextState
  /** 记一次审计（内部包好 try/catch，失败只动计数器）。 */
  audit(entry: {
    toolName: string
    success: boolean
    errorCode: string | null
    entityType?: string | null
    entityId?: string | null
  }): void
  /** monotonic 时钟（进程内计时、deadline 判断；测试可注入）。 */
  nowMono(): number
  /** Unix epoch 时钟（**只**用于把 `deadline_ms` 换算成 monotonic 预算）。 */
  nowEpoch(): number
  /** 该 grant 是否已被撤销（撤销后即便上下文还在也不服务）。 */
  isGrantRevoked(grantCtx: string): boolean
  /**
   * Remote 写入提案服务（P2-B2B-2）。写工具分流到它，不进 `executeTool`。
   * **可选是刻意的**：正式 Remote 工具面仍只有 8 个只读工具；服务未装配时
   * 写请求一律 `TOOL_NOT_ALLOWED`（fail-closed），绝不退化成直接执行 Handler。
   */
  remoteWrite?: RemoteWriteService | null
}

export type HandlerOutcome = {
  /** 要发回 Cloud 的 `res` 帧内容（`deliver=false` 时仅用于测试与审计）。 */
  res: {
    id: string
    ok: boolean
    data?: unknown
    error?: { code: RemoteErrorCode; message: string; retryable: boolean }
    meta: { duration_ms: number; cached: boolean }
  }
  /**
   * `false` → **不要发送**这条 `res`。
   *
   * 唯一原因是执行完成时已过 deadline（协议 §7.4 第三条）：Cloud 早已返回超时，
   * 再补发一个「迟到的成功」会与它已经告诉 AI 的结果矛盾。宁可丢结果。
   */
  deliver: boolean
  /** 便于测试断言：这次请求走到哪一步。 */
  stage: 'rejected' | 'cached' | 'executed' | 'expired'
  /** 是否写入了审计（测试断言用）。 */
  audited: boolean
}

/**
 * 写提案拒绝码 → 19 个 Remote 协议错误码（P2-B2B-2 冻结映射）。
 *
 * P2-B2B-2.1：**`OUTCOME_UNKNOWN` 不在此表中**——它不是参数错误，也不是
 * 可安全重试的失败。它走 `outcomeUnknownResult()` 的 `ok:true +
 * structuredContent.status` 通道，避免 AI 误判为 `INVALID_ARGUMENTS`
 * 后机械重试、造成重复写入。
 */
function writeRefusalCode(code: RemoteWriteRefusalCode): RemoteErrorCode {
  switch (code) {
    case 'VALIDATION_ERROR':
      return 'INVALID_ARGUMENTS'
    case 'NOT_FOUND':
      return 'NOT_FOUND'
    case 'PROPOSAL_CONFLICT':
      return 'PROTOCOL_VIOLATION'
    // P2-B2B-5.2.1：同 id 复用一条已自然过期的提案。远端错误码表里没有
    // 「终态」这一档，NOT_FOUND 语义最近（你引用的活动提案已经不存在），
    // 具体原因随 message 与原始 refusal code 一起下发。
    case 'EXPIRED':
      return 'NOT_FOUND'
    case 'GRANT_REVOKED':
      return 'GRANT_REVOKED'
    // P2-B2B-5.3B：Lease 失败不是参数错误，是安全边界拒绝；
    // 远端码表无专用档，统一不可重试的 PROTOCOL_VIOLATION，细节随 message 下发。
    case 'LEASE_REQUIRED':
    case 'LEASE_INVALID':
    case 'LEASE_EXPIRED':
      return 'PROTOCOL_VIOLATION'
    // outcome_unknown 由调用方专门处理；其余未知码保守走不可重试的内部错误。
    case 'OUTCOME_UNKNOWN':
    default:
      return 'INTERNAL_ERROR'
  }
}

/**
 * Remote 写工具分流（P2-B2B-2）：已验证身份的 `req` → `propose()` → pending。
 *
 * **不进** `executeTool` / `TOOL_HANDLERS` / ResultCache；业务写入只由用户
 * 在 Renderer 两步确认后通过 IPC 触发（同一套写操作 runner）。网络重试永远
 * 只会产生新的 pending（或 deduped 复用），不会直接写业务表。
 */
function handleWriteProposal(
  req: RemoteReq,
  deps: RequestHandlerDeps,
  grant: InstalledGrant,
  startedMono: number,
  expiresAtMono: number
): HandlerOutcome {
  const safeAudit = (entry: Parameters<RequestHandlerDeps['audit']>[0]): void => {
    try {
      deps.audit(entry)
    } catch {
      // 审计失败不改变业务结果（与只读路径同一纪律）。
    }
  }
  const durationMs = (): number => Math.round(deps.nowMono() - startedMono)
  const rejectWrite = (
    code: RemoteErrorCode,
    message: string,
    auditCode: string
  ): HandlerOutcome => {
    safeAudit({ toolName: req.tool, success: false, errorCode: auditCode })
    return {
      res: {
        id: req.id,
        ok: false,
        error: { code, message, retryable: isRetryableRemoteError(code) },
        meta: { duration_ms: durationMs(), cached: false }
      },
      deliver: true,
      stage: 'rejected',
      audited: true
    }
  }

  // 服务未装配 = 正式 Remote 写面未开放（当前生产状态）→ fail-closed。
  const service = deps.remoteWrite
  if (!service) {
    return rejectWrite(
      'TOOL_NOT_ALLOWED',
      'remote write is not enabled on this device',
      'TOOL_NOT_ALLOWED'
    )
  }

  // 身份只来自已验证的 grant 上下文（4/5 步已过），绝不从 arguments 读取。
  const result = service.propose({
    grantId: grant.grantId,
    clientId: grant.clientId,
    toolName: req.tool,
    params: req.arguments
  })
  if (!result.ok) {
    // P2-B2B-2.1：OUTCOME_UNKNOWN 是**业务状态**，不是参数错误。
    // 走 ok:true + structuredContent 通道（与 cloud/src/mcp-http/result.ts
    // 的 okResult 包装一致），告诉 AI「可能已经提交、禁止自动重试、
    // 请先核实业务状态」，同时绝不新建 proposal 或再次执行业务 Handler。
    if (result.code === 'OUTCOME_UNKNOWN') {
      safeAudit({ toolName: req.tool, success: false, errorCode: 'OUTCOME_UNKNOWN' })
      return {
        res: {
          id: req.id,
          ok: true,
          data: {
            status: 'outcome_unknown',
            proposal_id: result.proposalId ?? null,
            tool: req.tool,
            may_have_committed: true,
            retryable: false,
            next_action: 'verify_business_state',
            message: result.message
          },
          meta: { duration_ms: Math.round(deps.nowMono() - startedMono), cached: false }
        },
        deliver: true,
        stage: 'rejected',
        audited: true
      }
    }
    const code = writeRefusalCode(result.code)
    return rejectWrite(
      code,
      code === 'INTERNAL_ERROR'
        ? 'An unexpected error occurred while processing the request.'
        : result.message,
      result.code
    )
  }

  // 协议 deadline（与只读路径 11b 同口径）：过期就丢响应，不发 pending。
  // 提案行已经落库，卡片会出现等用户确认；调用方超时重试不会自动写入。
  if (deps.nowMono() >= expiresAtMono) {
    safeAudit({ toolName: req.tool, success: false, errorCode: 'REQUEST_TIMEOUT' })
    return {
      res: {
        id: req.id,
        ok: false,
        error: { code: 'REQUEST_TIMEOUT', message: 'request deadline passed', retryable: true },
        meta: { duration_ms: durationMs(), cached: false }
      },
      deliver: false,
      stage: 'expired',
      audited: true
    }
  }

  const proposal = result.proposal
  // 如实反映既有状态：deduped 命中 approved 时不能伪装成 pending_approval。
  // `expiresAt === null` 在正常路径不可达，用 epoch 0（明确已过期）作哨兵，
  // 不猜测期限。
  const status = proposal.status
  const expiresAt =
    proposal.expiresAt === null ? new Date(0).toISOString() : new Date(proposal.expiresAt).toISOString()
  safeAudit({
    toolName: req.tool,
    success: true,
    errorCode: null,
    entityType: 'remote_write_proposal',
    entityId: proposal.proposalId
  })
  return {
    res: {
      id: req.id,
      ok: true,
      data: {
        status,
        proposal_id: proposal.proposalId,
        tool: proposal.toolName,
        expires_at: expiresAt,
        executed: false,
        next_action: status === 'approved' ? 'wait_for_execution_or_check_status' : 'confirm_in_desktop',
        deduped: result.deduped
      },
      meta: { duration_ms: durationMs(), cached: false }
    },
    deliver: true,
    stage: 'executed',
    audited: true
  }
}


/**
 * 远程**状态查询**（P2-B2B-4.1）：只读，不碰提案状态机、不执行任何写。
 *
 * 归属由服务层强制：`getStatus(proposalId, {grantId, clientId})` 用**已认证
 * 上下文**的两个 id 做条件，不属于当前 Grant 的提案一律返回 NOT_FOUND——
 * 与「提案不存在」不可区分，避免 proposal id 的存在性探针。
 *
 * 身份只来自 grant（第 4/5 步已验），**绝不**从 arguments 读取。
 */
function handleStatusQuery(
  req: RemoteReq,
  deps: RequestHandlerDeps,
  grant: InstalledGrant,
  startedMono: number
): HandlerOutcome {
  const durationMs = (): number => Math.round(deps.nowMono() - startedMono)
  const audit = (success: boolean, errorCode: string | null): void => {
    try {
      deps.audit({ toolName: req.tool, success, errorCode })
    } catch {
      // 审计失败不改变查询结果。
    }
  }

  const service = deps.remoteWrite
  if (!service) {
    audit(false, 'TOOL_NOT_ALLOWED')
    return {
      res: {
        id: req.id,
        ok: false,
        error: {
          code: 'TOOL_NOT_ALLOWED',
          message: 'remote write status is not available on this device',
          retryable: false
        },
        meta: { duration_ms: durationMs(), cached: false }
      },
      deliver: true,
      stage: 'rejected',
      audited: true
    }
  }

  const parsed = remoteWriteStatusInputSchema.safeParse(req.arguments ?? {})
  if (!parsed.success) {
    audit(false, 'VALIDATION_ERROR')
    const first = parsed.error.issues[0]
    return {
      res: {
        id: req.id,
        ok: false,
        error: {
          code: 'INVALID_ARGUMENTS',
          message: first ? `${first.path.join('.') || 'params'}: ${first.message}` : 'invalid params',
          retryable: false
        },
        meta: { duration_ms: durationMs(), cached: false }
      },
      deliver: true,
      stage: 'rejected',
      audited: true
    }
  }

  const result = service.getStatus(parsed.data.proposal_id, {
    grantId: grant.grantId,
    clientId: grant.clientId
  })
  if (!result.ok) {
    // 不存在与不属于本 Grant 同形：都是 NOT_FOUND。
    audit(false, result.code)
    return {
      res: {
        id: req.id,
        ok: false,
        error: { code: 'NOT_FOUND', message: 'proposal not found', retryable: false },
        meta: { duration_ms: durationMs(), cached: false }
      },
      deliver: true,
      stage: 'rejected',
      audited: true
    }
  }

  audit(true, null)
  return {
    res: {
      id: req.id,
      ok: true,
      data: result as unknown as Record<string, unknown>,
      meta: { duration_ms: durationMs(), cached: false }
    },
    deliver: true,
    stage: 'executed',
    audited: true
  }
}

export function createRequestHandler(deps: RequestHandlerDeps) {
  return function handle(req: RemoteReq): HandlerOutcome {
    const startedMono = deps.nowMono()
    /**
     * 审计调用必须被包住。
     *
     * 生产实现（`writeRemoteAudit`）自己吞异常，但**不能只靠那一层**：
     * 「审计失败不改变业务结果」是这一层的承诺，任何 audit 实现都不能把
     * 一次已经完成的读取报成失败。这里抛错就等同于业务失败——所以拦住。
     */
    const safeAudit = (entry: Parameters<RequestHandlerDeps['audit']>[0]): void => {
      try {
        deps.audit(entry)
      } catch {
        // 审计计数器由注入方维护；这里只保证不冒泡。
      }
    }

    const reject = (
      code: RemoteErrorCode,
      message: string,
      audit: { toolName: string; errorCode: string } | null
    ): HandlerOutcome => {
      if (audit) {
        safeAudit({ toolName: audit.toolName, success: false, errorCode: audit.errorCode })
      }
      return {
        res: {
          id: req.id,
          ok: false,
          error: { code, message, retryable: isRetryableRemoteError(code) },
          meta: { duration_ms: Math.round(deps.nowMono() - startedMono), cached: false }
        },
        deliver: true,
        stage: 'rejected',
        audited: audit !== null
      }
    }

    // ---- 1. 本地开关（不记账：请求根本没被受理） ----
    if (!deps.isEnabled()) {
      return reject('REMOTE_DISABLED', 'remote access is disabled on this device', null)
    }
    // ---- 1b. draining ----
    if (deps.isDraining()) {
      return reject('DEVICE_BUSY', 'device is draining; retry after reconnect', null)
    }

    // ---- 3. deadline：epoch 只用来算一次剩余预算 ----
    //
    // `deadline_ms` 是跨进程协议字段（epoch）。换算一次之后**只**用 monotonic：
    // 用户手动改系统时间，既不能延长也不能缩短这条已经确定的期限（ST-9）。
    const remaining = req.deadline_ms - deps.nowEpoch()
    if (remaining <= 0) {
      return reject('REQUEST_TIMEOUT', 'request deadline has passed', null)
    }
    /**
     * 到期点必须锚在**换算这一刻**的 monotonic，不能复用入口处的 `startedMono`。
     *
     * `startedMono` 是在函数第一行取的，而 `remaining` 是过了两条准入检查之后
     * 才取的——两者之间隔着若干次开关/draining 判断（以及未来可能加的任何前置
     * 工作）。用 `startedMono + remaining` 等于**悄悄扣掉那段时间**：
     *
     * - 期限被缩短，且缩短量与前置检查耗时成正比（不可预测）；
     * - 一旦前置检查真的变慢（例如将来加了一次 DB 读），预算就会莫名其妙缩水，
     *   而协议承诺的是「`deadline_ms` 之前的预算就是剩下的那段」。
     *
     * `startedMono` 仍然有用——它算 `duration_ms`，那是「这个请求处理了多久」，
     * 与「还剩多久可用」是两个不同的量，不能互相顶替。
     */
    const expiresAtMono = deps.nowMono() + remaining

    // ---- 4. grant 上下文 ----
    const state = deps.grants()
    if (!state.ready) {
      return reject('GRANT_CONTEXT_INVALID', 'grant context is not installed', {
        toolName: req.tool,
        errorCode: 'GRANT_CONTEXT_INVALID'
      })
    }
    const grant = lookupGrant(state, req.grant_ctx)
    if (!grant) {
      return reject('GRANT_CONTEXT_INVALID', 'grant_ctx is unknown or expired', {
        toolName: req.tool,
        errorCode: 'GRANT_CONTEXT_INVALID'
      })
    }
    if (deps.isGrantRevoked(req.grant_ctx)) {
      return reject('GRANT_REVOKED', 'this grant has been revoked', {
        toolName: req.tool,
        errorCode: 'GRANT_REVOKED'
      })
    }

    // ---- 5. 设备绑定 ----
    const bound = deps.boundUserId()
    if (!bound || grant.boundUserId !== bound) {
      return reject('USER_MISMATCH', 'grant does not belong to the bound user', {
        toolName: req.tool,
        errorCode: 'USER_MISMATCH'
      })
    }

    // ---- 5b. Remote 写工具分流（P2-B2B-2）----
    //
    // 写工具**不在** `REMOTE_TOOLS`（仍是 8 只读）里，必须在第 6 步的工具面
    // 判定之前分流。身份事实（4 grant_ctx + 5 bound_user）已全部验证完毕；
    // 分流只把请求交给提案服务，绝不进 `executeTool` / `TOOL_HANDLERS`。
    // 服务未装配时 fail-closed：TOOL_NOT_ALLOWED，而不是直接执行。
    if (isRemoteStatusTool(req.tool)) {
      return handleStatusQuery(req, deps, grant, startedMono)
    }

    if (isRemoteWriteTool(req.tool)) {
      return handleWriteProposal(req, deps, grant, startedMono, expiresAtMono)
    }

    // ---- 6/7/8. 工具面与 scope（**在缓存之前**） ----
    //
    // 三层的顺序决定错误码的精确度。如果先判 `effectiveTools`（它本身已按
    // scope 过滤过），那么「用户授了这个 Client 但没授这个 scope」会被报成
    // TOOL_NOT_ALLOWED——AI 无法据此提示用户去补授权。所以拆成：
    //
    //   1. 不在 REMOTE_TOOLS        → TOOL_NOT_ALLOWED（本机根本不开这个工具）
    //   2. scope 不在生效集          → SCOPE_DENIED（授权范围不够，可补）
    //   3. 不在 allowed_tools        → TOOL_NOT_ALLOWED（Cloud 侧策略更窄）
    const scopes: RemoteScope[] = effectiveScopes(grant.scopes)
    const required = scopeForTool(req.tool)
    if (!required) {
      return reject('TOOL_NOT_ALLOWED', `tool ${req.tool} is not in the remote tool surface`, {
        toolName: req.tool,
        errorCode: 'TOOL_NOT_ALLOWED'
      })
    }
    if (!scopes.includes(required)) {
      return reject('SCOPE_DENIED', `client is not granted ${required}`, {
        toolName: req.tool,
        errorCode: 'SCOPE_DENIED'
      })
    }
    const tools = effectiveTools(scopes, state.allowedTools)
    if (!tools.includes(req.tool as never)) {
      return reject('TOOL_NOT_ALLOWED', `tool ${req.tool} is not allowed for this client`, {
        toolName: req.tool,
        errorCode: 'TOOL_NOT_ALLOWED'
      })
    }

    // ---- 9. request_hash：**每次都要验，首次也是** ----
    //
    // 旧实现只在「缓存已有结果」时才比较，于是第一次投递带什么 hash 都照执行。
    // 那样 `request_hash` 就退化成「缓存键的一部分」，而不是协议 §8.2 所说的
    // 「内容指纹」——Cloud 侧一旦有 bug（复用 id 换内容），本地会照单执行。
    const expectedHash = computeRequestHash({ v: req.v, tool: req.tool, arguments: req.arguments })
    if (expectedHash !== req.request_hash) {
      return reject('PROTOCOL_VIOLATION', 'request_hash does not match the request content', {
        toolName: req.tool,
        errorCode: 'PROTOCOL_VIOLATION'
      })
    }

    // ---- 10. 缓存 ----
    const key = cacheKey(req.grant_ctx, req.id)
    const cached = deps.cache.get(key)

    if (cached && cached.state === 'inflight') {
      /**
       * 同 id 仍在执行。
       *
       * 协议 §8.3 第 1 条原本写「挂起并共用首次结果」，v1 **改成直接拒绝**，
       * 理由是那条路径在 v1 里结构性不可达：27 个 handler 全同步，
       * `handle()` 从 `beginInflight` 到 `put` 之间没有 `await`，单线程下
       * 第二次投递只可能在该函数**返回之后**到达——那时占位已被结果替换。
       *
       * 为一个不可达的路径实现 waiter，意味着写一段**永远测不到真实时序**的
       * 异步协调代码（取消、关开关、断线都要保证不泄漏结果）。那比一条明确的
       * 错误更危险。所以 v1 选择「拒绝」，并把占位保留下来作为
       * 「绝不重复执行」的结构性保证；异步工具落地时（v2）再实现 waiter。
       */
      return reject('PROTOCOL_VIOLATION', 'this delivery_id is already in flight', {
        toolName: req.tool,
        errorCode: 'PROTOCOL_VIOLATION'
      })
    }

    if (cached && cached.state === 'done') {
      if (cached.requestHash !== req.request_hash) {
        // 内容被换掉了：拒绝，且**不覆盖原缓存**。
        return reject('PROTOCOL_VIOLATION', 'request_hash does not match the cached delivery', {
          toolName: req.tool,
          errorCode: 'PROTOCOL_VIOLATION'
        })
      }
      // 命中回放。仍要记审计：这是一次真实的数据读取。
      safeAudit({ toolName: req.tool, success: cached.ok, errorCode: cached.ok ? null : cached.error.code })
      return {
        res: cached.ok
          ? {
              id: req.id,
              ok: true,
              data: cached.data,
              meta: { duration_ms: cached.durationMs, cached: true }
            }
          : {
              id: req.id,
              ok: false,
              error: {
                code: cached.error.code as RemoteErrorCode,
                message: cached.error.message,
                retryable: cached.error.retryable
              },
              meta: { duration_ms: cached.durationMs, cached: true }
            },
        deliver: true,
        stage: 'cached',
        audited: true
      }
    }

    // ---- 11. 占位 + 执行 ----
    if (!deps.cache.beginInflight(key, req.request_hash)) {
      return reject('PROTOCOL_VIOLATION', 'this delivery_id is already in flight', {
        toolName: req.tool,
        errorCode: 'PROTOCOL_VIOLATION'
      })
    }

    // 身份只来自**已经回查通过**的 grant（顺序契约：查询 → 撤销状态 → 用户
    // 绑定 → scope → 工具白名单，全部通过之后才走到这里）。
    // **绝不**从 `req.arguments` 构造 clientId——那是请求体，谁都能写。
    const context: ToolExecutionContext = {
      channel: 'remote',
      actor: { kind: 'remote_grant', clientId: grant.clientId, grantCtx: grant.grantCtx }
    }

    const outcome = executeTool(req.tool, req.arguments, {
      services: deps.services,
      scopes,
      context
      // 不传 replay：Remote 的去重在准入链（键是 delivery_id），不是持久幂等表。
    })
    const durationMs = Math.round(deps.nowMono() - startedMono)

    // ---- 11b. 执行完成时是否已过 deadline ----
    // 过了就丢弃结果、不写缓存、不发 res，只记一条超时审计（协议 §7.4）。
    if (deps.nowMono() >= expiresAtMono) {
      // 结果丢弃，**占位也要一起丢掉**：留着会让同一个 delivery_id 此后一直被
      // 当成「正在执行」而拒绝，直到断线才恢复（一个永不到来的 res 留下的坑）。
      deps.cache.drop(key)
      safeAudit({ toolName: req.tool, success: false, errorCode: 'REQUEST_TIMEOUT' })
      return {
        res: {
          id: req.id,
          ok: false,
          error: { code: 'REQUEST_TIMEOUT', message: 'request deadline passed during execution', retryable: true },
          meta: { duration_ms: durationMs, cached: false }
        },
        deliver: false,
        stage: 'expired',
        audited: true
      }
    }

    if (!outcome.ok) {
      const code = toRemoteErrorCode(outcome.code, outcome.stage)
      const message = remoteMessageFor(outcome.stage, code, outcome.message)
      deps.cache.put(key, {
        requestHash: req.request_hash,
        ok: false,
        error: { code, message, retryable: isRetryableRemoteError(code) },
        completedAtMono: deps.nowMono(),
        durationMs
      })
      // ---- 12. 审计（单出口） ----
      safeAudit({ toolName: req.tool, success: false, errorCode: code })
      return {
        res: { id: req.id, ok: false, error: { code, message, retryable: isRetryableRemoteError(code) }, meta: { duration_ms: durationMs, cached: false } },
        deliver: true,
        stage: 'executed',
        audited: true
      }
    }

    deps.cache.put(key, {
      requestHash: req.request_hash,
      ok: true,
      data: outcome.data,
      completedAtMono: deps.nowMono(),
      durationMs
    })
    safeAudit({
      toolName: req.tool,
      success: true,
      errorCode: null,
      entityType: outcome.entityType ?? null,
      entityId: outcome.entityId ?? null
    })
    return {
      res: {
        id: req.id,
        ok: true,
        data: outcome.data,
        meta: { duration_ms: durationMs, cached: false }
      },
      deliver: true,
      stage: 'executed',
      audited: true
    }
  }
}

/**
 * 对外的错误文案。
 *
 * 业务错误（`NOT_FOUND` / `INVALID_ARGUMENTS`）透传原文——AI 需要知道
 * 「哪个字段不对」才能修正。其余一律换成通用文案：`INTERNAL_ERROR`
 * 可能携带 SQL / 路径 / 堆栈，`SCOPE_DENIED` 的细节也不该外泄。
 */
function remoteMessageFor(
  stage: 'tool' | 'scope' | 'params' | 'replay' | 'handler',
  code: RemoteErrorCode,
  original: string
): string {
  if (code === 'INTERNAL_ERROR') return 'An unexpected error occurred while processing the request.'
  if (stage === 'params') return original
  if (stage === 'handler' && code === 'NOT_FOUND') return original
  if (stage === 'handler' && code === 'INVALID_ARGUMENTS') return original
  return original
}

/**
 * 审计落库（`client_id = "remote:" + device_id`）。
 *
 * 走 `writeAuditResult` 而不是 `writeAudit`：后者会吞掉异常，于是调用方
 * 永远得到「成功」，`consecutiveFailures` 也就永远不会涨——设置页那个
 * 「最近 N 次远程访问未能写入审计」的告警会永远是 0。
 *
 * **不记录异常对象**：better-sqlite3 的报错里带 SQL 片段与数据库绝对路径，
 * 而这里拿到的是一条已经不该失败的业务路径。调用方只拿到 `false`，
 * 具体原因不进任何日志。
 */
export function writeRemoteAudit(
  db: Db,
  deviceId: string,
  entry: {
    toolName: string
    success: boolean
    errorCode: string | null
    entityType?: string | null
    entityId?: string | null
  }
): boolean {
  try {
    return writeAuditResult(db, {
      clientId: `remote:${deviceId}`,
      toolName: entry.toolName,
      success: entry.success,
      errorCode: entry.errorCode,
      entityType: entry.entityType ?? null,
      entityId: entry.entityId ?? null,
      // 远程没有持久幂等键。
      idempotencyKey: null
    })
  } catch {
    return false
  }
}

/** `sha256(canonicalJson({ v, tool, arguments }))`，与协议 §8.2 一致。 */
export function computeRequestHash(input: { v: number; tool: string; arguments: unknown }): string {
  const canonical = canonicalJson(input)
  return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
}

/** `deadline_ms` 缺省值的唯一来源（测试与 Mock 共用）。 */
export function defaultDeadline(): number {
  return Date.now() + FALLBACK_DEADLINE_MS
}
