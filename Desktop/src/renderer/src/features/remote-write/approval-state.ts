import type { RemoteWriteProposal, RemoteWriteRefusalCode } from '@shared/contracts/remote-write'

/**
 * 确认卡的状态机（纯函数，可单测）。
 *
 * ## 为什么要有第二步
 *
 * 主按钮就在弹窗右下角默认位置，一次误点就会写入真实数据。P2-B1 观测到两次
 * 疑似外部点击导致的自动确认（未能复现，也未能排除），所以按高风险处理：
 * **第一次点击只把卡片推进到「复核」态，第二次点击才调用 IPC**。
 *
 * 这个 reducer 是防误触的唯一判据——组件只负责渲染和发请求，不允许自己判断
 * 「能不能写」。`effect === 'request-write'` 才允许调 `confirm`。
 */

export type ApprovalStep = 1 | 2

export type ApprovalState = {
  step: ApprovalStep
  expired: boolean
  /**
   * 已被**失效**（P2-B2B-3.2：Cloud 关闭写入 / Grant 撤销 / 设备撤销 / 换账号）。
   *
   * 与 `expired` 分开：过期是时间到了，失效是授权没了；两者都禁止写入，
   * 但文案不同。`blocked` 一旦为 true，`primary` 永远返回 `effect: 'none'`。
   */
  blocked: boolean
}

export type ApprovalAction = 'primary' | 'back' | 'reset' | 'expire' | 'block'

/** 只有这个 effect 允许触发写入 IPC。 */
export type ApprovalEffect = 'none' | 'request-write'

export function initialApprovalState(): ApprovalState {
  return { step: 1, expired: false, blocked: false }
}

export function reduceApproval(
  state: ApprovalState,
  action: ApprovalAction
): { state: ApprovalState; effect: ApprovalEffect } {
  switch (action) {
    case 'reset':
      return { state: initialApprovalState(), effect: 'none' }
    case 'expire':
      // 到期立刻退回第一步：即便用户正停在复核态，也不给第二次点击的机会。
      return { state: { step: 1, expired: true, blocked: state.blocked }, effect: 'none' }
    case 'block':
      // 失效事件到达：无论当前在第一步还是复核态，一律回到第一步并锁死。
      return { state: { step: 1, expired: state.expired, blocked: true }, effect: 'none' }
    case 'back':
      return { state: { step: 1, expired: state.expired, blocked: state.blocked }, effect: 'none' }
    case 'primary': {
      if (state.blocked || state.expired) return { state, effect: 'none' }
      if (state.step === 1) return { state: { step: 2, expired: false, blocked: false }, effect: 'none' }
      return { state, effect: 'request-write' }
    }
    default:
      return { state, effect: 'none' }
  }
}

/**
 * 剩余时间文本：`mm:ss`，下限 0。
 *
 * 用 `expiresAt - now` 计算，**不用创建时间估算**；`now` 由调用方传入，
 * 便于测试与每秒刷新。
 */
export function formatRemaining(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return '--:--'
  const ms = expiresAt - now
  if (!Number.isFinite(ms) || ms <= 0) return '00:00'
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function isExpired(expiresAt: number | null, now: number): boolean {
  return expiresAt !== null && expiresAt <= now
}

/**
 * 第二步要写清楚「将执行什么」。取标题/标签名/记录名里最有信息量的一行，
 * 都没有就退回工具级说明——不允许只显示含糊的「继续」。
 */
export function summarizeWriteTarget(proposal: RemoteWriteProposal): string {
  const preferred = proposal.fields.find((field) => field.label === '标题' || field.label === '标签名' || field.label === '记录')
  const value = preferred?.value ?? proposal.fields[0]?.value ?? ''
  return value.length > 80 ? `${value.slice(0, 80)}…` : value
}

/** 允许展示给用户的拒绝码（其余一律落到 unknown）。 */
export const REFUSAL_KEYS = [
  'staleRecord',
  'notFound',
  'expired',
  'grantRevoked',
  'rejected',
  'notPending',
  'payloadUnavailable',
  'alreadyExecuting',
  'outcomeUnknown',
  'proposalConflict',
  'validationError',
  'missingReference',
  'executionFailed',
  'remoteWriteDisabled',
  'authorizationUnavailable',
  'leaseRequired',
  'leaseInvalid',
  'leaseExpired',
  'unknown'
] as const

export type RefusalKey = (typeof REFUSAL_KEYS)[number]

const REFUSAL_BY_CODE: Record<RemoteWriteRefusalCode, RefusalKey> = {
  STALE_RECORD: 'staleRecord',
  NOT_FOUND: 'notFound',
  EXPIRED: 'expired',
  GRANT_REVOKED: 'grantRevoked',
  REJECTED: 'rejected',
  NOT_PENDING: 'notPending',
  PAYLOAD_UNAVAILABLE: 'payloadUnavailable',
  ALREADY_EXECUTING: 'alreadyExecuting',
  OUTCOME_UNKNOWN: 'outcomeUnknown',
  PROPOSAL_CONFLICT: 'proposalConflict',
  VALIDATION_ERROR: 'validationError',
  MISSING_REFERENCE: 'missingReference',
  EXECUTION_FAILED: 'executionFailed',
  REMOTE_WRITE_DISABLED: 'remoteWriteDisabled',
  AUTHORIZATION_UNAVAILABLE: 'authorizationUnavailable',
  LEASE_REQUIRED: 'leaseRequired',
  LEASE_INVALID: 'leaseInvalid',
  LEASE_EXPIRED: 'leaseExpired'
}

/**
 * 拒绝码 → 文案键。**不把主进程的 `message` 直接展示**：那里有英文句子、
 * 内部 id、时间戳，甚至可能带路径。未知码统一落到 `unknown`。
 */
export function refusalKey(code: string): RefusalKey {
  return (REFUSAL_BY_CODE as Record<string, RefusalKey>)[code] ?? 'unknown'
}

/**
 * 卡片的表现态（P2-B2B-4.4，纯函数）。
 *
 * 与数据库状态**不是**一回事：库里的 `pending_approval` 在界面上可能已经是
 * `expired`（时间到了但还没物化）或 `invalidated`（授权被撤）。渲染层必须用
 * 这一个函数判断「这张卡能不能点」，而不是各处自己拼条件——上一轮的两个缺陷
 * （失效卡还在倒计时、终态卡被算进待确认）都是因为判断散落在 JSX 里。
 */
export type ProposalCardState =
  /** 唯一允许出现确认按钮与倒计时的状态。 */
  | 'actionable'
  /** 时间到了，确认一定失败。 */
  | 'expired'
  /** 授权/设备/策略把它作废了。 */
  | 'invalidated'
  /** 执行已失败（终态）。 */
  | 'failed'
  /** 结果未知：可能已经写入，不能当普通失败讲。 */
  | 'outcome_unknown'
  /** 已提交、等待执行结果（库里的 approved / executing）。 */
  | 'in_progress'
  | 'succeeded'
  | 'rejected'

export type CardStateInput = {
  /** 库里的持久化状态（`RemoteWriteProposal.status`）。 */
  status?: string | null
  /** 毫秒时间戳；null = 不过期。 */
  expiresAt: number | null
  now: number
  /** 主进程推送的失效原因（`remote-write:invalidated`）。 */
  invalidated?: string | null
  /** 主进程的近期终态摘要（`listRecent`）：failed / outcome_unknown / 带原因的 expired。 */
  noticeStatus?: string | null
  /** 摘要里的失效原因（`expired` 且由策略或授权写入时）。 */
  noticeReason?: string | null
}

/**
 * 判定顺序有讲究：
 *
 * 1. **失败终态优先**：已经执行过的结论不能被「后来才到的失效事件」盖成
 *    「已失效」——那会把「可能已写入」说成「没有写入」。
 * 2. 失效其次：授权没了就不该再谈过期时间。
 * 3. 再看过期：`expiresAt <= now` 与主进程、Confirm Handler 用同一个边界。
 * 4. 剩下的才可能是可操作。
 */
export function proposalCardState(input: CardStateInput): ProposalCardState {
  if (input.noticeStatus === 'outcome_unknown') return 'outcome_unknown'
  if (input.noticeStatus === 'failed') return 'failed'
  // 重载后主进程只能给出「expired + 原因」，它等价于实时的失效事件。
  if (input.noticeReason) return 'invalidated'
  if (input.noticeStatus === 'expired') return 'expired'
  if (input.invalidated) return 'invalidated'

  switch (input.status) {
    case 'succeeded':
      return 'succeeded'
    case 'rejected':
      return 'rejected'
    case 'failed':
      return 'failed'
    case 'outcome_unknown':
      return 'outcome_unknown'
    case 'approved':
    case 'executing':
      return 'in_progress'
    case 'expired':
      return 'expired'
    default:
      break
  }

  if (input.expiresAt !== null && input.expiresAt <= input.now) return 'expired'
  return 'actionable'
}

/** 只有 actionable 才允许出现确认入口/倒计时，也只有它计入待确认。 */
export function isActionable(state: ProposalCardState): boolean {
  return state === 'actionable'
}

/** 「还有 N 条待确认」的唯一口径：数可操作的卡，不数终态。 */
export function countActionable(states: readonly ProposalCardState[]): number {
  return states.filter(isActionable).length
}
