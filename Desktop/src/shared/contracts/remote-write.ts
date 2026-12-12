/**
 * Remote MCP **写入提案**对渲染层的契约。
 *
 * ## 边界（P2-A）
 *
 * 这里只暴露「看提案 / 确认 / 拒绝」三件事，**没有 propose**：
 * 提案只能由 Cloud 侧转发的远程写入请求产生。渲染层自己造一条提案等于
 * 绕过授权链，所以主进程不提供这个入口（与 `remote` 段刻意没有 `call` 同理）。
 *
 * 确认与拒绝都只传 `proposalId`，不带任何业务字段——待写入的内容存在
 * 主进程内存里，界面无法篡改，也无法用「confirm: true」之类的参数跳过确认。
 */

import { z } from 'zod'

export const REMOTE_WRITE_TOOLS = ['create_record', 'update_record', 'create_tag'] as const
export type RemoteWriteToolName = (typeof REMOTE_WRITE_TOOLS)[number]

export function isRemoteWriteTool(name: unknown): name is RemoteWriteToolName {
  return typeof name === 'string' && (REMOTE_WRITE_TOOLS as readonly string[]).includes(name)
}

/**
 * 远程**状态查询**工具（P2-B2B-4.1）。
 *
 * 与写工具分开列：它不创建提案、不受写 Gate 影响（Cloud 关闭新写之后，
 * 用户仍需查询在途提案的结果），因此在 `request-handler` 里有独立分支，
 * 不进 `REMOTE_WRITE_TOOLS`。授权由 Cloud 侧 `proposals:read` 判定，
 * Desktop 侧只负责**归属**：查询条件强制 `grant_id + client_id`。
 */
export const REMOTE_STATUS_TOOLS = ['get_write_status'] as const
export type RemoteStatusToolName = (typeof REMOTE_STATUS_TOOLS)[number]

export function isRemoteStatusTool(name: unknown): name is RemoteStatusToolName {
  return typeof name === 'string' && (REMOTE_STATUS_TOOLS as readonly string[]).includes(name)
}

/** `get_write_status` 的入参：只有 proposal_id，没有任何身份字段。 */
export const remoteWriteStatusInputSchema = z
  .object({ proposal_id: z.string().uuid() })
  // strict：对**本进程**解析到的参数，未知键显式报错（纵深防御）。
  // 注意边界：MCP 链路上 Cloud 已按工具 schema 剥离过一次，多余的
  // grant_id / user_id 到不了这里，因此本行不构成对外承诺——
  // 见 P2-B2B-4.2 契约 §13.4。
  .strict()
export type RemoteWriteStatusInput = z.infer<typeof remoteWriteStatusInputSchema>

/** 与 `mcp_write_operations.status` 的 CHECK 约束一一对应。 */
export const REMOTE_WRITE_STATUSES = [
  'pending_approval',
  'approved',
  'executing',
  'succeeded',
  'failed',
  'rejected',
  'expired',
  'outcome_unknown'
] as const
export type RemoteWriteStatus = (typeof REMOTE_WRITE_STATUSES)[number]

export type RemoteWriteField = {
  label: string
  /** 已由主进程格式化（预览截断、URL 原样、字段变更用 → 连接）。 */
  value: string
  /** 等宽显示：URL、标签名、正文预览。 */
  mono?: boolean
}

/**
 * 确认卡上的完整信息。
 *
 * 所有 `fields` 都来自**主进程解析后的参数**（Zod 校验过的 `params`），
 * 不是客户端传来的展示文本。
 */
/**
 * 「刚结束」的提案通知（P2-B2B-4.3）。
 *
 * 卡片失败/失效后不能凭空消失，也不能继续显示可确认——渲染层靠这份**只读**
 * 摘要把卡片切成终态并展示原因，重载后也从主进程重新取，不靠本地记忆。
 * 不含参数、不含 Grant 原文。
 *
 * 覆盖 `failed` / `outcome_unknown` / 带 `invalidationReason` 的 `expired`
 * （授权撤销、策略关闭）；自然过期不在其中（没有「为什么」可讲）。
 */
export type RemoteWriteFinishedNotice = {
  proposalId: string
  toolName: RemoteWriteToolName
  status: RemoteWriteStatus
  /** 进入终态的时间（毫秒）。 */
  finishedAt: number
  /** 执行失败码（`failed` 时）。 */
  errorCode?: RemoteWriteRefusalCode
  /** 被失效的原因（`expired` 且由失效机制写入时）。 */
  invalidationReason?: RemoteWriteInvalidationReason
}

export type RemoteWriteProposal = {
  proposalId: string
  toolName: RemoteWriteToolName
  status: RemoteWriteStatus
  /** 已验证的授权来源，格式为「客户端 <id 前 8 位>…」；不是客户端自称的名字。 */
  clientLabel: string
  grantLabel: string
  createdAt: number
  expiresAt: number | null
  /** 一句话说明要做什么。 */
  headline: string
  fields: RemoteWriteField[]
  /** 疑似重复等提示；**只提示，不阻止**。 */
  warnings: string[]
}

export type RemoteWriteRefusalCode =
  | 'NOT_FOUND'
  | 'NOT_PENDING'
  | 'EXPIRED'
  | 'REJECTED'
  | 'GRANT_REVOKED'
  | 'PAYLOAD_UNAVAILABLE'
  | 'ALREADY_EXECUTING'
  | 'OUTCOME_UNKNOWN'
  | 'PROPOSAL_CONFLICT'
  | 'VALIDATION_ERROR'
  | 'STALE_RECORD'
  | 'MISSING_REFERENCE'
  | 'EXECUTION_FAILED'
  /** P2-B2B-3.2：Cloud 明确关闭了远程写入（本机已收到策略或本地开关为关）。 */
  | 'REMOTE_WRITE_DISABLED'
  /**
   * P2-B2B-3.2：授权状态**无法确认**（策略从未同步 / 连接已断 / 设备已撤销）。
   *
   * 与 `REMOTE_WRITE_DISABLED` 的区别很关键：那个是「确认已关闭」，这个是
   * 「不知道」。两者都拒绝执行，但给用户的解释不同（一个说开关关了，一个说
   * 连不上、无法确认权限）。
   */
  | 'AUTHORIZATION_UNAVAILABLE'
  /** P2-B2B-5.3B：在线执行 Lease 缺失/无效/过期 */
  | 'LEASE_REQUIRED'
  | 'LEASE_INVALID'
  | 'LEASE_EXPIRED'

/**
 * 提案被**失效**（不是执行失败）的原因（P2-B2B-3.2）。
 *
 * 存在数据库 `mcp_write_operations.invalidation_reason`（Migration 23），
 * 与 `last_error_code` 分开：后者回答「执行时怎么失败的」，这个回答
 * 「是谁在什么时候把这条待执行提案作废的」。两者不共用一列，因为一次失效
 * 根本不是一次执行。
 */
export const REMOTE_WRITE_INVALIDATION_REASONS = [
  /** Cloud 远程写入被关闭（Kill Switch / 功能开关关闭）。 */
  'remote_write_disabled',
  /** 对应 Grant 被撤销（含 hello_ok 快照里消失）。 */
  'grant_revoked',
  /** 设备被撤销（Cloud 关闭码 4003）。 */
  'device_revoked',
  /** 用户退出 / 切换了账号。 */
  'account_changed',
  /** TTL 到期。 */
  'expired'
] as const

export type RemoteWriteInvalidationReason = (typeof REMOTE_WRITE_INVALIDATION_REASONS)[number]

/** 失效事件 → 渲染层（把卡片切到终态，禁用确认）。 */
export const REMOTE_WRITE_INVALIDATED_CHANNEL = 'remote-write:invalidated'

export type RemoteWriteInvalidatedEvent = {
  proposalIds: string[]
  reason: RemoteWriteInvalidationReason
}

/**
 * 确认结果。
 *
 * `executed` / `already_applied` / `replayed` 三者的区别是刻意的：
 * - `executed`：本次事务写进去了；
 * - `already_applied`：数据已满足目标，但**无法证明**是这次请求写的；
 * - `replayed`：同一条提案此前已成功，这次只读回结果。
 *
 * 把 `already_applied` 说成 `replayed` 会掩盖「别人也可能改过」这一事实。
 */
export type RemoteWriteDecision =
  | {
      kind: 'executed'
      proposalId: string
      entityType: string | null
      entityId: string | null
    }
  | { kind: 'already_applied'; proposalId: string; entityType: string | null; entityId: string | null }
  | { kind: 'replayed'; proposalId: string; entityType: string | null; entityId: string | null }
  | { kind: 'rejected'; proposalId: string }
  | { kind: 'refused'; proposalId: string; code: RemoteWriteRefusalCode; message: string }

/** 新提案到达时推给渲染层（主窗口）。 */
export const REMOTE_WRITE_PROPOSAL_CHANNEL = 'remote-write:proposal'

/**
 * 本机当前掌握的「远程写入策略」（P2-B2B-3.2）。
 *
 * **策略的有效期等于当前连接**：连接一断就回到 `known:false`，绝不在断线后
 * 继续沿用上一次「允许」的快照。确认写入时会读这里，`known:false` 一律拒绝
 * （`AUTHORIZATION_UNAVAILABLE`），而不是默认放行。
 */
export type RemoteWritePolicyState = {
  known: boolean
  enabled: boolean
  /** Cloud 进程启动时刻（毫秒）；仅用于诊断与陈旧帧判定。 */
  epoch: number
  /**
   * 状态来源。`dev_seed` 只可能出现在未打包 + 隔离临时目录的验收场景
   * （四道门之后），用来让 Seed 的确认卡可被人工点击；生产链路只可能是
   * `cloud` 或 `none`。
   */
  source: 'cloud' | 'dev_seed' | 'none'
}

export const UNKNOWN_WRITE_POLICY: RemoteWritePolicyState = {
  known: false,
  enabled: false,
  epoch: -1,
  source: 'none'
}

/**
 * P2-B2B-5.3C.1：Remote Write 控制面状态（Kill Switch 的只读投影）。
 *
 * `unknown` **不是** DISABLED：它只表示“此刻无法确认 Cloud 的状态”。
 * 任何把查询失败映射成 disabled 的写法都会谎报“已完全停止”，因此这里是
 * 四态而不是三态。
 */
export type RemoteWriteControlState = 'enabled' | 'draining' | 'disabled' | 'unknown'

export type RemoteWriteControlSnapshot = {
  state: RemoteWriteControlState
  generation: number | null
  outstanding: number | null
  activatedAtMs: number | null
  drainedAtMs: number | null
  /** 本机取到这份状态的时刻（epoch ms）；null = 从未成功同步过。 */
  syncedAtMs: number | null
}

export type RemoteWriteControlResult =
  | { ok: true; control: RemoteWriteControlSnapshot }
  | { ok: false; reason: 'unavailable' | 'unauthorized' | 'malformed' | 'timeout' }

/**
 * P2-B2B-5.5A：**撤销语义知情确认**的版本号。
 *
 * 只有当前版本的确认才允许启用远程写入。版本号在下面两种情况才 +1：
 *
 * 1. 用户可见的撤销限制发生变化（例如 DISABLED 的含义被改窄/改宽）；
 * 2. 新增了用户必须知道、且会改变其判断的风险。
 *
 * 改错别字、调整语序**不**升版本——否则每次发版都逼用户重新确认，
 * 确认就退化成肌肉记忆，等于没有确认。
 */
export const REMOTE_WRITE_CONTRACT_VERSION = 1

/**
 * 版本化确认的当前状态（主进程是唯一事实来源）。
 *
 * `accepted` 只在三个条件同时成立时为 true：版本号精确等于
 * `REMOTE_WRITE_CONTRACT_VERSION`、确认记录里的 `userId` 与当前账户一致、
 * 当前确有登录账户。任何一条不满足都按未确认处理（fail-closed）。
 */
export type RemoteWriteContractState = {
  requiredVersion: number
  acceptedVersion: number | null
  accepted: boolean
  acceptedAtMs: number | null
  /** 当前账户；`null` = 未登录——此时不会有任何确认成立。 */
  userId: string | null
}

/** 只读查询确认状态。 */
export const REMOTE_WRITE_CONTRACT_CHANNEL = 'remote-write:contract'
/** 用户主动确认当前版本（写盘后返回新状态）。 */
export const REMOTE_WRITE_ACCEPT_CONTRACT_CHANNEL = 'remote-write:accept-contract'
