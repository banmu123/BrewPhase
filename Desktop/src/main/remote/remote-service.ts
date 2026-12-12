import { app } from 'electron'
import { hostname } from 'node:os'
import { unlinkSync } from 'node:fs'
import type { Db } from '../database/client'
import type { ToolServices } from '../application/mcp-tools/tool-services'
import {
  UNKNOWN_WRITE_POLICY,
  REMOTE_WRITE_CONTRACT_VERSION,
  type RemoteWritePolicyState,
  type RemoteWriteContractState
} from '../../shared/contracts/remote-write'
import type { RemoteWriteDecision } from '../../shared/contracts/remote-write'
import { createLeaseClient } from './lease-client'
import { createAckOutboxWorker } from './ack-outbox-worker'
import { fetchRemoteWriteControl } from './control-client'
import {
  REMOTE_HELLO_CAPABILITIES,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_ROTATION_CHECK_INTERVAL_MS,
  REMOTE_ROTATION_LEAD_MS,
  REMOTE_WS_SUBPROTOCOL,
  remoteGrantUpdateSchema,
  remoteReqSchema,
  remoteCancelSchema,
  remotePingSchema,
  remoteDrainSchema,
  remoteWritePolicySchema,
  type RemoteWritePolicy,
  type RemoteWritePolicyAck,
  type RemoteDiagnosis,
  type RemoteErrorCode,
  type RemoteGrantUpdate,
  type RemoteLinkState,
  type RemoteCancelResult,
  type RemoteConfirmFailure,
  type RemoteConfirmResult,
  type RemotePairingPhase,
  type RemoteRegistrationFailure,
  type RemoteRegistrationTicket,
  type RemoteStatus,
  type RemoteUnserviceableReason
} from '../../shared/contracts/remote'
import {
  createDeviceStore,
  deviceStorePaths,
  electronSecretBox,
  encodeRawPublicKey,
  generateDeviceKeyPair,
  inspectRemoteState,
  makeNonce,
  sameCloudOrigin,
  signHello,
  signRotation,
  writeRemoteState,
  normalizePauseReasons,
  remoteWriteContractSatisfied,
  type RemotePauseReason,
  type DeviceSave,
  type DeviceStore,
  type HelloSigningInput,
  type RemoteSecretBox
} from './device-identity'
import {
  applyGrantUpdate,
  applyHelloOk,
  emptyGrantContext,
  resetGrantContext,
  type GrantContextState,
  type InstalledGrant
} from './grant-context'
import {
  buildGrantAck,
  buildHelloFrame,
  buildPongFrame,
  buildResFrame,
  buildStatusFrame,
  createLinkTransport,
  parseHelloOk,
  type LinkTransport,
  type WebSocketFactory
} from './link-client'
import {
  buildStatus,
  canTransition,
  createAuditStatus,
  createLinkState,
  judgeServiceable,
  noteAuditFailure,
  noteAuditSuccess,
  transition,
  type AuditStatus,
  type LinkState
} from './link-state'
import { backoffDelayMs, shouldResetBackoff } from './reconnect'
import { cacheKey, createResultCache, type ResultCache } from './result-cache'
import { createRequestHandler, writeRemoteAudit } from './request-handler'
import { evaluateRemoteWriteGuard, type RemoteWriteGuardResult } from './remote-write-guard'
import type { RemoteWriteService } from '../application/remote-write/remote-write-service'
import { effectiveScopes, effectiveTools, isRemoteTool } from './remote-policy'
import type { DeviceClaimResult, DeviceRegistrar, DeviceRegistrarFactory } from './registration'

/**
 * Remote Service 门面：把身份、连接、上下文、缓存、准入、审计串起来。
 *
 * ## 为什么住在主进程里（而不是独立 Agent 进程）
 *
 * 本地工具的实现是主进程内的 `TOOL_HANDLERS`（1.1A 抽出的共享层）。
 * 独立进程只有两条路：自己开第二个 SQLite 连接（双写者、WAL 争用、迁移竞态），
 * 或走 Local Bridge（必须签 `bp_mcp_*` → 违反 Local/Remote 凭据域分离，
 * 还会继承 27 工具白名单）。两条都不可接受，所以 Remote 与数据库同属主进程。
 *
 * ## 默认关闭
 *
 * `enabled=false` 时**零出站连接**：不解析凭据、不建 socket、不起定时器。
 * 开关只在用户明确开启后才落盘。
 *
 * ## 连接前只有一道门
 *
 * 旧实现把「用户是否匹配」写在 `start()` 的分支里，于是 `enable()` / `resume()` /
 * 重连定时器都能绕过它——A 用户的设备身份会被 B 用户继续使用。现在所有入口
 * （start / enable / resume / reconnect / reconcile / connect）都只走 `canConnect()`，
 * 而 `connect()` 自己也再查一次。**没有第二条通往 socket 的路。**
 */

/**
 * 握手总时限（连接建立 → 收到 `hello_ok`）。
 *
 * 协议 §4.2 只规定「连上后 5s 内必须发 hello」；这里给整段握手 10s：
 * 留出 TLS + 服务端验签 + nonce 落库的时间，同时保证「连上了但永远不回
 * hello_ok」的半开连接不会一直占着 connecting 状态。
 */
const HANDSHAKE_DEADLINE_MS = 10_000

/** 注册后轮询 `/credentials` 的间隔（协议 §3.4 建议 1s）。 */
const REGISTRATION_POLL_MS = 1_000

/**
 * 一次进行中的设备注册（R5-R3.4.1 从 `createRemoteService` 里提出来）。
 *
 * 提出来的理由是**引用相等仍然是身份判据**，但类型要能被 `ClaimOutcome` 的
 * 单飞句柄引用——把「谁在飞」写在类型里，比在注释里写更难被后人改错。
 */
export type PendingRegistration = {
  deviceId: string
  claimSecret: string
  privateKey: import('node:crypto').KeyObject
  userId: string
  expiresAt: number
  /**
   * 展示信息。确认码只存在主进程内存里：界面通过 status 拿到它去显示，
   * 但它不落盘、不进日志——它是「第二重同意」的凭据而不是数据。
   */
  confirmCode: string
  deviceName: string
  platform: string
  accountLabel: string | null
  cancelled: boolean
  timer: NodeJS.Timeout | null
}

/**
 * 一次凭据领取的结果（R5-R3.4.1）。
 *
 * ## 为什么不能是 `void`
 *
 * `confirmRegistration` 必须据此判断「配对到底成没成」。`void` 会把
 * **三种完全不同的局面**压成同一个「跑完了」：
 *
 * | 结局 | 后果（修复前） |
 * |---|---|
 * | 202 还没到可领取的时候 | 显示「配对完成」，但本地没有凭据 |
 * | 网络断了 | 同上，且 pending 被当成已处理 |
 * | Token 已签发但没保存成功 | 同上，Cloud 上还留着一台 active 僵尸设备 |
 *
 * 所以每种结局都必须能被调用方分别看见、分别处置。
 */
export type ClaimOutcome =
  /** 已领取**且已写进安全存储**（或本机早已持有同一台设备的凭据）。 */
  | { state: 'claimed' }
  /** Cloud 说还不能领（202）：注册仍然有效，下一轮继续；不落盘、不开 WSS。 */
  | { state: 'pending' }
  /** 网络等临时问题：可安全重试，注册与内存凭据都保留。 */
  | { state: 'retryable_failure'; reason: RemoteRegistrationFailure }
  /**
   * 不可恢复（含「Token 已签发但本地没拿到」）。
   *
   * `revoked` = 是否成功把这台设备从 Cloud 撤掉。它是**如实报告**的依据：
   * 撤销失败时调用方必须说「需要人工处理」，不能假装设备已经清理。
   */
  | { state: 'terminal_failure'; reason: RemoteRegistrationFailure; revoked: boolean }
  /** 领取成功但 safeStorage 没写成（可用性 / 写入失败）。同样需要撤销。 */
  | { state: 'save_failed'; reason: 'unavailable' | 'write-failed'; revoked: boolean }
  /** 注册已被取消 / 顶替 / 换账户：这次结果作废，**不得改动任何状态**。 */
  | { state: 'superseded' }

export type RemoteServiceDeps = {
  db: Db
  services: ToolServices
  /**
   * Remote 写入提案服务（P2-B2B-2）。写请求在此分流到 propose()，
   * **不进** `executeTool`。不传即正式 Remote 写面未开放（fail-closed）。
   */
  remoteWrite?: RemoteWriteService | null
  /**
   * Grant Guard 装配槽（P2-B2B-2）。本服务持有 grant 上下文快照、
   * `revokedContexts` 与 `boundUserId`——它们是唯一的真实撤销状态源；
   * 构造时把判定闭包写进这个槽，供 RemoteWriteService 在 propose/confirm
   * 时调用。槽未装配或值为 null = 授权状态不可确认（fail-closed）。
   */
  grantGuardRef?: { current: ((grantId: string) => RemoteWriteGuardResult) | null }
  /**
   * 远程写入策略装配槽（P2-B2B-3.2）。本服务持有连接态的 `writePolicy`，
   * 构造时把读取闭包写进这个槽，供 RemoteWriteService 在确认写入时判定。
   * 槽未装配或返回 `known:false` = 无法确认 = 拒绝执行（fail-closed）。
   */
  writePolicyRef?: { current: (() => RemoteWritePolicyState) | null }
  /** 当前登录的 Cloud 用户 id（没有则 null）。 */
  currentUserId(): string | null
  /**
   * 当前账户的可读标识（邮箱 / provider 名），用于「确认前让你看清绑到谁」。
   *
   * 返回 null 不影响配对——界面会退化成显示 userId 前几位。**不能**用它做
   * 身份判定：身份的唯一来源是 `currentUserId()`（来自已验证的登录态）。
   */
  currentUserLabel?(): string | null
  /** 覆盖设备目录（测试用）；默认 `<userData>/remote` 的父目录。 */
  baseDir?: string
  /** 覆盖 Cloud 源。 */
  cloudOrigin?: string
  /** 注入 WebSocket 工厂（测试用）。 */
  webSocketFactory?: WebSocketFactory
  /** 注入 safeStorage（测试用）。 */
  secretBox?: RemoteSecretBox
  /** 客户端版本号（握手用）。 */
  clientVersion?: string
  /** 注册时展示的设备名；默认取主机名。 */
  deviceName?: string
  /**
   * 设备注册客户端的**工厂**（接收本服务实际使用的 Cloud origin）。
   *
   * 为什么是工厂而不是实例：注册必须打到「这台设备将来要连的那个 Cloud」，
   * 而那个 origin 由本服务从 `deps.cloudOrigin ?? state.json` 解析出来。
   * 让调用方各传一份 origin 迟早会漂移——设备注册到 A 然后去连 B，
   * 正是 `cloudOrigin` 绑定要防的事。所以由这里把 origin 交出去。
   *
   * **生产环境默认没有**：没有工厂时 `register()` 明确抛错，而不是伪造成功。
   */
  registrar?: DeviceRegistrarFactory
  /** 状态变化广播（IPC）。 */
  onChanged?(status: RemoteStatus): void
  /** 调试日志（不含参数/结果/凭据）。 */
  log?(line: string): void
}

export type RemoteService = {
  /** 启动安全检查 + 按开关决定是否连接。**不依赖 Renderer**。 */
  start(): Promise<void>
  /** 幂等停止：清定时器、关 socket、清缓存与上下文。 */
  stop(): Promise<void>
  status(): RemoteStatus
  diagnose(): RemoteDiagnosis
  /** 用户开启远程访问（需先完成范围确认）。 */
  enable(): Promise<RemoteStatus>
  /** 用户关闭：立即拒绝新请求、清缓存、断连。 */
  disable(): Promise<RemoteStatus>
  /**
   * 设备注册。返回**只含** 待确认信息（`confirmCode`）；
   * `claim_secret` 与私钥绝不出主进程。
   */
  register(): Promise<RemoteRegistrationTicket>
  /**
   * 用户确认待确认设备（`remote:confirm-registration`）。
   *
   * 成功返回前已经完成凭据领取与落盘（`status.pendingRegistration` 会变 null）；
   * 失败时除终态原因外都保留现场，可重试。
   */
  confirmRegistration(): Promise<RemoteConfirmResult>
  /** P2-B2B-5.3B：第二次确认的在线 Lease 获取 + 确认 + 完成 ACK。 */
  confirmWriteWithLease(proposalId: string): Promise<RemoteWriteDecision>
  /**
   * P2-B2B-5.6.1：立即尝试投递待发 ACK。
   *
   * 幂等、只碰 Outbox：不发业务请求、不申请 Lease。门禁不通过时
   * Worker 自己停手（不会带着旧凭据出站）。
   */
  drainAckOutbox(): Promise<void>
  /** P2-B2B-5.3C.1：只读控制面状态（失败返回结构化原因，绝不推断为已关闭）。 */
  remoteWriteControl(): Promise<import('../../shared/contracts/remote-write').RemoteWriteControlResult>
  /**
   * P2-B2B-5.5A：撤销语义知情确认的当前状态（只读）。
   *
   * 单独开一条 IPC 而不是塞进 `RemoteStatus`：确认只影响「能否开启远程访问」，
   * 与连接状态机无关；塞进去会让每一个构造 status 的地方都被迫提供一个它
   * 并不掌握的字段。
   */
  writeContractState(): import('../../shared/contracts/remote-write').RemoteWriteContractState
  /**
   * 用户主动确认当前版本的撤销契约。
   *
   * 确认记录**绑定账户**并落盘（`remote/state.json`），不是渲染层内存里的
   * 一个 Boolean：主进程在 `enable()` 与每次建连意图判定时都以落盘记录
   * 为准，渲染层无法用一次 IPC 伪造「已确认」。
   */
  acceptWriteContract(): import('../../shared/contracts/remote-write').RemoteWriteContractState
  /**
   * 用户撤回确认。
   *
   * 语义是「我不再接受这套撤销限制」：清掉确认记录，**并且**把远程访问
   * 暂停——否则设备会带着一份已失效的同意继续在线。没有确认就没有出站。
   */
  revokeWriteContract(): import('../../shared/contracts/remote-write').RemoteWriteContractState
  /** 用户取消本次配对：本地清理 + 尽力撤销云端 pending 设备。 */
  cancelRegistrationNow(): Promise<RemoteCancelResult>
  /** 忘记设备：先 +代际号再删凭据，尽力通知 Cloud。 */
  forget(): Promise<RemoteStatus>
  /** 解绑（`boundUserId` 不匹配时的出口）。 */
  unbind(): Promise<RemoteStatus>
  /** 账户即将登出：**必须在账户凭据清除之前调用**。 */
  prepareForSignOut(): Promise<void>
  /** 系统睡眠/唤醒。 */
  suspend(): void
  resume(): Promise<void>
  /**
   * 账户变化后重新判定。
   *
   * **必须挂到账户广播上**：否则用户在线期间切换账户后，连接会带着旧绑定
   * 继续存在——本地仍在为「上一个用户」服务。这是 ST-4 的运行时版本，
   * 与启动时的那次检查同等重要。
   */
  reconcile(): Promise<void>
}

type ConnectGate =
  | { ok: true }
  | {
      ok: false
      code:
        | 'shutting_down'
        | 'disabled'
        | 'blocked'
        | 'no_credentials'
        | 'no_user'
        | 'user_mismatch'
        | 'origin_mismatch'
    }

export function createRemoteService(deps: RemoteServiceDeps): RemoteService {
  const log = deps.log ?? (() => undefined)
  const paths = deviceStorePaths(deps.baseDir ?? app.getPath('userData'))
  const box = deps.secretBox ?? electronSecretBox(require('electron').safeStorage)
  const store: DeviceStore = createDeviceStore(paths, box)
  const cache: ResultCache = createResultCache()

  const link: LinkState = createLinkState()
  const audit: AuditStatus = createAuditStatus()
  let grants: GrantContextState = emptyGrantContext()
  /** 已撤销但可能仍被引用的 grant_ctx（撤销后即便上下文还在也不服务）。 */
  const revokedContexts = new Set<string>()
  /**
   * 远程写入策略（P2-B2B-3.2）。
   *
   * **有效期 = 当前连接**：`resetConnectionState()` 会把它打回 `known:false`，
   * 断线后绝不沿用上一次「允许」的快照。Cloud 在每条连接建立后必发一帧
   * `write_policy`；没收到 = 无法确认 = 拒绝确认写入（fail-closed）。
   */
  let writePolicy: RemoteWritePolicyState = UNKNOWN_WRITE_POLICY

  const inspectedState = inspectRemoteState(paths)
  let localState = inspectedState.state
  /**
   * `state.json` 的启动诊断（fail-closed 的可观测面，随 `RemoteStatus` 出去）。
   *
   * 只在启动时读一次；一旦后续某次落盘成功，磁盘上的 state.json 就是我们
   * 刚写的这份，启动时的损坏/不可读诊断不再成立，重置为 `none`。
   */
  let stateProblem: RemoteStatus['stateProblem'] = inspectedState.problem ?? 'none'
  /**
   * 开关最近一次落盘的结果。`disable_failed` 时界面必须提示「重启后可能
   * 恢复为开启」——这是唯一一种「内存说关了、磁盘说开着」的分裂状态。
   */
  let switchPersistProblem: RemoteStatus['switchPersistProblem'] = 'none'
  /**
   * 状态文件读不出来（损坏 / 无权读）时的诊断。
   *
   * 语义上已经 fail-closed（`enabled` 被当成 false），这里只负责让「为什么没连」
   * 可观测：否则用户只会看到开关自己关了，而没有任何线索。**不含凭据**。
   */
  if (inspectedState.problem === 'corrupt' || inspectedState.problem === 'unreadable') {
    log(`[remote] state.json is ${inspectedState.problem}; remote access defaults to off`)
  }
  if (inspectedState.migrated) {
    log('[remote] state.json migrated v1 → v2 (enabled → autoConnect, pause=false)')
  }
  /** 当前**配置**的 Cloud 源（进程启动时确定，不随载荷变化）。 */
  const configuredOrigin = deps.cloudOrigin ?? localState.cloudOrigin

  /**
   * 注册客户端：用**同一个** origin 构造，避免「注册到 A、连接 B」。
   * 工厂只调用一次——它只是把 origin 绑进闭包，没有状态。
   */
  const registrar: DeviceRegistrar | null = deps.registrar ? deps.registrar(configuredOrigin) : null

  let deviceId: string | null = null
  let boundUserId: string | null = null
  let deviceToken: string | null = null
  let privateKey: import('node:crypto').KeyObject | null = null
  /** 凭据里记录的源。**必须**与 `configuredOrigin` 一致才允许发出去。 */
  let deviceOrigin: string | null = null
  let needsReauth = false
  let started = false
  let shuttingDown = false
  let dbReady = false
  let servicesReady = false

  let transport: LinkTransport | null = null
  let reconnectTimer: NodeJS.Timeout | null = null
  let heartbeatTimer: NodeJS.Timeout | null = null
  let healthTimer: NodeJS.Timeout | null = null
  let pendingPingSeq = 0

  /**
   * **Remote Access 的唯一权威判据**（主进程侧）。
   *
   * 每一个「要不要出站 / 要不要处理入站」的判断都必须经过这里，包括：
   * 连接门禁（`canConnect`）、退避重连（`scheduleReconnect`）、凭据轮换
   * （`rotationDue`）、入站帧（`handleFrame`）、请求准入（`request-handler`
   * 的 `isEnabled`）。
   *
   * 它只读**主进程内存里的开关**（`state.json` 启动时装载 + 用户显式开关），
   * 不读 Renderer 的任何状态，也不看 `REMOTE_ACCESS_VISIBLE`——后者只是
   * 界面可见性配置，永远不构成授权。
   */
  /**
   * 连接意愿：`autoConnect && !pause`。
   *
   * 这两个字段都**不是**身份或信任凭证：真正的准入还要过 `identityGate()`。
   * 把它单独抽出来，是因为 `RemoteStatus.enabled`（IPC 公共字段）与
   * `verdict()`（Cloud 上报）都必须看到同一个派生值。
   */
  /**
   * 撤销契约是否已由**当前账户**在**当前版本**上确认过。
   *
   * 这是 P2-B2B-5.5A 引入的唯一判据。读的是落盘记录（`localState`），不是
   * 渲染层传来的任何东西——渲染层没有能力把它变成 true。
   */
  const contractAccepted = (): boolean =>
    remoteWriteContractSatisfied(localState, deps.currentUserId())

  const contractState = (): RemoteWriteContractState => {
    const ack = localState.writeContract ?? null
    const userId = deps.currentUserId()
    return {
      requiredVersion: REMOTE_WRITE_CONTRACT_VERSION,
      acceptedVersion: ack?.version ?? null,
      accepted: contractAccepted(),
      acceptedAtMs: ack?.acceptedAtMs ?? null,
      userId
    }
  }

  /**
   * 建连意图 = 用户允许自动连接 且 没有暂停原因。
   *
   * **确认门禁刻意不放在这里**。有两个原因：
   *
   * 1. 连接同时承载只读工具面。因为一份「写入撤销限制」没读，就把用户的
   *    只读远程访问一起断掉，是过度拦截——那段文本约束的是写入，不是读取。
   * 2. `enable()` 是「启用远程写入」的唯一显式动作，也是用户唯一能表达
   *    「我读过了、我同意」的时机；把门放在那里，用户面对的是一个明确的
   *    拒绝 + 一个确认入口，而不是「开关开着却连不上」。
   *
   * 已经开启、升级上来的老用户：不会被强制断连，但设置页会持续显示确认
   * 提示（`remoteWrite.contract().accepted === false`），并在下一次显式
   * enable 时强制补签。这一取舍在 5.5A 报告 §4 里如实标为 PARTIAL。
   */
  const connectIntent = (): boolean =>
    localState.autoConnect && localState.pauseReasons.length === 0

  /** 是否带有某个暂停原因。 */
  const hasPause = (reason: RemotePauseReason): boolean => localState.pauseReasons.includes(reason)

  /** 加一个暂停原因：幂等、顺序固定（user → session → security）。 */
  const addPause = (reason: RemotePauseReason): void => {
    localState = {
      ...localState,
      pauseReasons: normalizePauseReasons([...localState.pauseReasons, reason])
    }
  }

  /**
   * 移除**指定的那一个**原因。
   *
   * 刻意不接受「清空全部」：`security` 只能由重新信任解除，`user` 只能由用户
   * 点「恢复连接」解除——一个可以清整表的函数迟早会被误用成绕过。
   */
  const clearPause = (reason: RemotePauseReason): void => {
    localState = {
      ...localState,
      pauseReasons: normalizePauseReasons(localState.pauseReasons.filter((item) => item !== reason))
    }
  }

  const accessEnabled = (): boolean => connectIntent() && !shuttingDown

  /**
   * 开关切换的代际号。
   *
   * `disable()` 中间要 `await` 在途配对收尾，收尾时再去把状态按回 `idle`。
   * 如果这段等待里用户又点了「开启」，那次收尾就会把一个**新建立的连接**
   * 按回 `idle`（socket 还开着、状态却说没连）。代际号让每次显式切换
   * （开启 / 关闭 / blocked / 忘记设备 / 登出）都能判断「我还是不是最新的」。
   */
  let accessEpoch = 0

  /**
   * 把开关写进 `state.json`。
   *
   * 失败**不抛**：调用方必须能在落盘失败时继续把本机收紧（fail-closed），
   * 再把真实结果告诉界面。返回 false 即表示「重启后这个选择不成立」。
   *
   * `kind` 只影响失败时的诊断标记（`enable_failed` / `disable_failed`），
   * 不影响 fail-closed 行为——那由调用方翻转 `localState.pause` / `autoConnect` 决定。
   */
  const persistAccessSwitch = (kind: 'enable' | 'disable'): boolean => {
    try {
      writeRemoteState(paths, localState)
      // 写成功 ⇒ 磁盘上就是这份状态：启动诊断与旧的落盘失败标记都不再成立。
      stateProblem = 'none'
      switchPersistProblem = 'none'
      return true
    } catch {
      log('[remote] failed to persist the remote access switch')
      switchPersistProblem = kind === 'enable' ? 'enable_failed' : 'disable_failed'
      return false
    }
  }

  /**
   * 写「停止类」状态（pause / 清空意愿）。
   *
   * 与直接 `persistAccessSwitch('disable')` 的区别只有一条：**失败后再试着删掉
   * 状态文件**。停止语义是 fail-closed——磁盘上留着一份「允许连接」而内存已经
   * 关了，重启就会自己连回去。删掉之后下次启动读到 missing，默认不连接。
   *
   * 返回值：`true` = 已可靠落盘（或已删除）。`false` = 两者都失败，只能靠
   * 内存里已经收紧的状态撑完本次运行，并交出 `disable_failed` 诊断。
   */
  const persistStop = (): boolean => {
    if (persistAccessSwitch('disable')) return true
    try {
      unlinkSync(paths.statePath)
      // 删除成功 = 停止是**持久**的（下次启动读到 missing → 默认不连接），
      // 只是用户原本的连接意愿丢了。不算「保存失败」，所以诊断归零。
      stateProblem = 'missing'
      switchPersistProblem = 'none'
      log('[remote] state.json removed after a failed stop write; remote access stays off')
      return true
    } catch {
      // 文件系统完全写不动：只能靠内存里的收紧撑完本次运行。
      log('[remote] could not persist or remove state.json; remote access is off for this run only')
    }
    return false
  }

  /**
   * 连接尝试的代际号。
   *
   * 每次 `connect()` 自增；所有异步续作（握手超时、onOpen 发帧）都拿着自己那份
   * 快照比对。旧尝试因此**永远不可能**给新 socket 发 hello，也不可能把新 socket
   * 关掉——这是「disable 之后立刻 enable」这类操作能安全收敛的原因。
   */
  let connectGeneration = 0
  /** 已签好、等待 onOpen 发出去的 hello。 */
  let pendingHello: { attempt: number; frame: string; serviceable: boolean } | null = null
  let handshakeTimer: NodeJS.Timeout | null = null

  /**
   * 注册中的临时状态（`claim_secret` **只在内存里**）。
   *
   * 结构体本身还是 `pendingRegistration` 的「身份」：异步续作用引用相等来
   * 判断「这次轮询是否还属于当前那次注册」，比再引一个代数更不容易写错。
   */
  let pendingRegistration: PendingRegistration | null = null

  /**
   * 配对进度（R5-R3.4.1）。界面据此把确认按钮显示成
   * 「正在确认… / 已确认，正在领取凭据 / 凭据保存中 / 领取失败可重试」。
   *
   * **只有 `idle` 与 `awaiting_confirm` 会在没有 pending 时出现**：终态失败时
   * `pendingRegistration` 已被清空，界面靠 `pairingNotice` 说清发生了什么，
   * 进度标记本身不再假装还有流程在跑。
   */
  let pairingPhase: RemotePairingPhase = 'idle'

  /**
   * 配对异步操作的**代际号**（R5-R3.4.2）。
   *
   * `pendingRegistration` 的引用相等只能保护「已经建起 pending 之后」的异步
   * 续作；而 `register()` 的 HTTP 往返发生在 **pending 还不存在**的时候——
   * 那段窗口里 forget / sign out / stop / disable 全都只能看到
   * `pendingRegistration === null`，于是直接放行，迟到的响应会把一台
   * 已经作废的设备重新挂回状态上。
   *
   * 所以每一条「使旧操作失效」的路径（统一收口在 `cancelRegistration`）
   * 都会 `pairingEpoch += 1`；`register()` 在发请求前拍一张快照，响应回来
   * 先比对代际，不一致就**按发起时的用户身份**撤销 Cloud 上那台设备。
   */
  let pairingEpoch = 0

  /**
   * 在途的设备注册（**单飞**）。
   *
   * `register()` 的两道守卫（有 pending / 已有 deviceId）都在**同步段**里，
   * 而真正的 Cloud 请求在 `await` 之后——两个并发调用会同时通过守卫、各自
   * 在 Cloud 建一台设备，随后后到的响应把 `pendingRegistration` 覆盖掉，
   * 于是 Cloud 上多出一台没人认领的 pending 设备。
   *
   * 与 `confirmFlight` 同构：重复调用**复用同一个操作**（只打一次 Cloud），
   * 而不是各发各的。
   */
  let registerFlight: Promise<RemoteRegistrationTicket> | null = null

  /**
   * 在途的凭据领取（**单飞**）。
   *
   * 两条路径会发起领取：轮询定时器与用户点确认。Cloud 的领取是一次性的
   * （`token_issued_at IS NULL` 是原子守卫），并发两个请求只有一个能拿到明文
   * Token，另一个拿 409 —— 而失败路径会去撤销设备、成功路径又可能因为
   * pending 已被清掉而丢弃结果。最终表现就是「Cloud 上设备已激活、本地却没有
   * 凭据」，且 UI 显示配对完成。
   *
   * `claimFlightOwner` 是发起时的 `pendingRegistration` 引用：新注册 / 取消之后
   * 引用变了，后续调用不会复用旧飞行；旧飞行完成时也进不了状态修改。
   */
  let claimFlight: Promise<ClaimOutcome> | null = null
  let claimFlightOwner: PendingRegistration | null = null

  /**
   * 确认流程在途。它同时是**轮询的闸门**：确认期间不允许任何一条轮询领取
   * 跑起来（否则确认后的那次一次性领取会被轮询抢先）。
   */
  let confirmInFlight = false
  /** 确认的单飞句柄：两次并发 confirm 复用同一个结果，绝不打两次领取。 */
  let confirmFlight: Promise<RemoteConfirmResult> | null = null

  /** `device_token` 的到期时刻（epoch 毫秒，Cloud 签发时给的）。`null` = 老凭据未知。 */
  let tokenExpiresAt: number | null = null

  /**
   * 正在进行的轮换任务（**单飞**）。
   *
   * 为什么必须单飞：两次并发轮换会用同一个旧 token 打两次，Cloud 只让一个
   * 成功，另一个拿 401 —— 而 401 会被解释成「凭据已失效」，于是把一次本来
   * 成功的轮换判成失败并进入 blocked。这个后果比「少轮换一次」严重得多。
   */
  let rotation: { userId: string; promise: Promise<void> } | null = null
  /**
   * 轮换处在哪一步。
   *
   * 这个区分是必需的：`rotation !== null` 只说明「有轮换任务在跑」，而 4010
   * 在**两个不同的阶段**含义相反：
   *
   * | 阶段 | 4010 的含义 | 处置 |
   * |---|---|---|
   * | `requesting`（HTTP 在途） | 我们自己那次轮换的旧连接被 Cloud 关掉 | 预期内，什么都不做 |
   * | `reconnecting`（已用新凭据连） | 又有人轮换了这台设备 | 必须 blocked，否则这条死连接既不重连也不报错 |
   *
   * 只看 `rotation !== null` 会把第二种当成第一种吞掉：socket 已死、状态停在
   * connecting、没有任何定时器——连接永久假死，而日志里只有一行
   * 「closed 4010 during rotation」。
   */
  let rotationPhase: 'requesting' | 'reconnecting' | null = null
  /** 轮换到期检查的兜底定时器。 */
  let rotationTimer: NodeJS.Timeout | null = null

  // MARK: - 凭据轮换（协议 §3.5 / 生命周期 §11.6）

  /**
   * 现在是否该主动轮换。
   *
   * 判据只有一条：`tokenExpiresAt - 提前量`。刻意**不**用「本地记一个签发
   * 时间再猜 TTL」——那会在 Cloud 改 TTL 或本地时钟漂移时静默失效。
   *
   * 三个「不该轮换」的例外都是硬要求：
   * - `enabled=false`：用户关了远程访问，此时**零出站**（本模块的既有不变量）；
   * - `needsReauth`：身份已经不对了，轮换只会把错误固化；
   * - `tokenExpiresAt === null`：老凭据不知道到期时间。**不猜**——猜早会做
   *   无谓的轮换，猜晚会让 token 静默过期。老凭据的出路是等 4010 或重新配对。
   */
  const rotationDue = (now = Date.now()): boolean => {
    if (!accessEnabled()) return false
    if (needsReauth) return false
    if (!deviceId || !deviceToken || !privateKey) return false
    if (tokenExpiresAt === null) return false
    return now >= tokenExpiresAt - REMOTE_ROTATION_LEAD_MS
  }

  const clearRotationTimer = (): void => {
    if (rotationTimer) clearInterval(rotationTimer)
    rotationTimer = null
  }

  /**
   * 在线期间的兜底检查。
   *
   * 为什么需要它：`enable()` 与握手成功这两个时点覆盖不了「笔记本一直开着
   * 三天」和「合盖二十天后唤醒但没断线」两种情形。7 天的提前量下，
   * 每小时一次已经远超需要，成本可以忽略。
   */
  const armRotationTimer = (): void => {
    if (rotationTimer) return
    rotationTimer = setInterval(() => {
      if (rotationDue()) void rotateCredentials('scheduled')
    }, REMOTE_ROTATION_CHECK_INTERVAL_MS)
    rotationTimer.unref?.()
  }

  /**
   * 单飞执行一次轮换。已在轮换中时返回同一个 promise。
   *
   * 并发两次轮换的后果不是「多此一举」：第二个请求用**同一个旧 token**，
   * Cloud 只让一个成功，另一个必得 401 —— 而 401 会被解释成「凭据已失效」，
   * 于是一次本来成功的轮换被判成失败并进入 blocked。所以这里必须合并。
   */
  const rotateCredentials = (trigger: string): Promise<void> => {
    if (rotation) return rotation.promise
    const userId = deps.currentUserId() ?? ''
    const entry: { userId: string; promise: Promise<void> } = {
      userId,
      promise: Promise.resolve()
    }
    entry.promise = performRotation(trigger, userId).finally(() => {
      // 只有自己还是当前任务时才清空：否则会把后来者的任务抹掉。
      if (rotation === entry) {
        rotation = null
        rotationPhase = null
      }
    })
    rotation = entry
    return entry.promise
  }

  /**
   * 轮换的实际步骤。顺序不可交换：
   *
   * ```
   * 生成新密钥 → 用**旧**私钥签 → POST /rotate → 落盘 → 替换内存 → 重连
   * ```
   *
   * 落盘必须早于「替换内存」与「重连」：Cloud 已经作废旧 token，如果新 token
   * 没落地就重连，那个 token 就永久丢了（Cloud 不补发）。
   */
  const performRotation = async (trigger: string, userId: string): Promise<void> => {
    if (!registrar || !deviceId || !deviceToken || !privateKey) return

    // 捕获快照：后面的 await 期间这些字段都可能被 forget / 重新配对改掉。
    const rotatingDeviceId = deviceId
    const oldToken = deviceToken
    const oldKey = privateKey

    let nextKeys: { privateKey: import('node:crypto').KeyObject; publicKey: import('node:crypto').KeyObject }
    try {
      nextKeys = generateDeviceKeyPair()
    } catch {
      enterBlocked('cannot generate a new device key')
      return
    }

    const newPublicKey = encodeRawPublicKey(nextKeys.publicKey)
    const ts = Date.now()
    let signature: string
    try {
      signature = signRotation(oldKey, { deviceId: rotatingDeviceId, newPublicKey, ts })
    } catch {
      // 签名失败说明旧私钥不可用——那也没法证明身份，只能重新配对。
      enterBlocked('cannot sign the rotation request')
      return
    }

    log(`[remote] rotating device credentials (${trigger})`)
    rotationPhase = 'requesting'
    const result = await registrar.rotate({
      deviceId: rotatingDeviceId,
      oldDeviceToken: oldToken,
      newPublicKey,
      ts,
      signature
    })

    if (shuttingDown) return
    // 轮换期间用户登出 / 切账户：**丢弃**结果，不落盘。
    // 旧 token 已被作废，设备会走到「需要重新配对」——这正是 fail-closed 的
    // 预期结果：宁可要求重配对，也不把 A 的凭据写进 B 的会话。
    if (deps.currentUserId() !== userId) {
      log('[remote] rotation discarded: account changed')
      return
    }
    // 设备身份被换掉了（forget / 重新配对）：这次轮换的结果已无意义。
    if (deviceId !== rotatingDeviceId) {
      log('[remote] rotation discarded: device identity replaced')
      return
    }

    if (!result.ok) {
      // 网络失败 = **结果未知**。Cloud 可能已经提交了轮换，而新 token 只在
      // 那条响应里。此时拿旧 token 重试是错的（第二次必然 401，且会把
      // 「未知」变成「确定失败」）；只能 blocked + 重新配对。
      if (result.reason === 'network') {
        enterBlocked('credential rotation outcome unknown')
        return
      }
      if (result.reason === 'unauthorized' || result.reason === 'not_found') {
        enterBlocked('credential rotation rejected')
        return
      }
      if (result.reason === 'device_state') {
        // 用户暂停了设备或撤销了它：不是错误，是状态。
        enterBlocked('device is suspended or revoked')
        return
      }
      // rate_limited / invalid_public_key / invalid_response 都是**可恢复**的：
      // 旧凭据仍然有效（Cloud 没写成），下一次检查会再试。
      log(`[remote] rotation not applied: ${result.reason}`)
      publish()
      return
    }

    // 落盘：新私钥 + 新 token + 同一 boundUserId，并记下新的到期时间。
    const saved = await store.save({
      deviceId: rotatingDeviceId,
      boundUserId: userId,
      cloudOrigin: configuredOrigin,
      deviceToken: result.deviceToken,
      privateKey: nextKeys.privateKey,
      registeredAt: Date.now(),
      tokenExpiresAt: result.expiresAt
    })

    if (shuttingDown) return
    if (!saved.ok) {
      // Cloud 那边已经换了，本地没落住 → 新 token 永久丢失。
      // 不能「继续用旧的」（它已失效），也不能重试（旧 token 已作废）。
      log('[remote] failed to persist the rotated credential')
      enterBlocked('rotated credential could not be stored')
      return
    }
    // 落盘之后账户又变了：凭据是真实的（boundUserId 记的是 A），但当前用户
    // 是 B。不把内存切过去，让身份门禁按 user_mismatch 处理。
    if (deps.currentUserId() !== userId) {
      log('[remote] rotated credential stored but the account changed')
      return
    }

    // ---- 切换内存凭据 ----
    deviceToken = result.deviceToken
    privateKey = nextKeys.privateKey
    tokenExpiresAt = result.expiresAt
    // 新凭据是有效的：清掉「需要重新认证」与 4010 的意外计数。
    needsReauth = false
    log('[remote] device credentials rotated')

    // 旧连接已被 Cloud 用 4010 关掉（或即将关掉）。主动收敛一次，
    // 保证「重连」不会与旧 socket 的 close 回调打架。
    abortAttempt()
    transport?.close(1000, 'credentials rotated')
    resetConnectionState()
    if (canTransition(link.state, 'backoff')) transition(link, 'backoff')
    publish()

    // 用新凭据**重新握手**（不按退避：这是预期内的关闭，不是网络故障）。
    //
    // 进入 reconnecting 之后，再来的 4010 不再是「我们那次轮换的旧连接」，
    // 而是「新凭据也已被别人换掉」——handleClose 会据此 blocked 而不是吞掉。
    rotationPhase = 'reconnecting'
    await connect()
  }

  /**
   * P2-B2B-2：把真实撤销状态源装进 Guard 槽。闭包按**引用**读取
   * `grants`/`revokedContexts`/`boundUserId`，因此 grant_update、断线重置、
   * 换账号后立刻生效——不是启动时的一次性快照。
   */
  if (deps.grantGuardRef) {
    deps.grantGuardRef.current = (grantId: string): RemoteWriteGuardResult =>
      evaluateRemoteWriteGuard({ grantId, grants, boundUserId, revokedContexts })
  }
  if (deps.writePolicyRef) {
    // 返回**副本**：调用方拿到后不应看到后续变化（判定要基于调用当刻的快照），
    // 同时避免把内部可变量泄漏出去被改写。
    deps.writePolicyRef.current = (): RemoteWritePolicyState => ({ ...writePolicy })
  }

  const handleRequest = createRequestHandler({
    db: deps.db,
    services: deps.services,
    cache,
    isEnabled: () => accessEnabled(),
    isDraining: () => link.state === 'draining',
    boundUserId: () => boundUserId,
    deviceId: () => deviceId,
    grants: () => grants,
    nowMono: () => performance.now(),
    nowEpoch: () => Date.now(),
    isGrantRevoked: (ctx) => revokedContexts.has(ctx),
    remoteWrite: deps.remoteWrite,
    audit: (entry) => {
      if (!deviceId) {
        noteAuditFailure(audit, Date.now())
        log('[remote] audit skipped: no device id')
        return
      }
      const ok = writeRemoteAudit(deps.db, deviceId, entry)
      if (ok) {
        noteAuditSuccess(audit)
        return
      }
      noteAuditFailure(audit, Date.now())
      // 只报「失败了几次」。绝不打印异常对象：better-sqlite3 的报错里带
      // SQL 片段与数据库绝对路径（安全运维 §6.5.4.1 的日志纪律）。
      log(`[remote] audit write failed (consecutive ${audit.consecutiveFailures})`)
    }
  })

  const verdict = (): { serviceable: boolean; reason: RemoteUnserviceableReason | null } =>
    judgeServiceable({
      enabled: connectIntent(),
      boundUserId,
      currentUserId: deps.currentUserId(),
      dbReady,
      servicesReady,
      shuttingDown,
      blocked: link.state === 'blocked'
    })

  /**
   * 广播当前状态，并把它返回给调用方。
   *
   * 返回快照而不是 `void`：确认/取消这类 IPC 既要把新状态推给所有窗口，
   * 又要在响应里带一份——两处必须是**同一次**计算结果，否则界面会看到
   * 一个「广播里已配对、响应里还 pending」的错位。
   */
  const publish = (): RemoteStatus => {
    const snapshot = service()
    deps.onChanged?.(snapshot)
    return snapshot
  }

  const service = (): RemoteStatus =>
    buildStatus({
      link,
      // `RemoteStatus.enabled` 是公共 IPC 契约：保持与旧版一致的语义
      // （「用户是否允许连接」），由新字段派生，渲染端无需改动。
      enabled: connectIntent(),
      // 只读快照：渲染端用它解释「为什么现在不可连」，禁止自行推断条件。
      pauseReasons: [...localState.pauseReasons],
      deviceId,
      boundUserId,
      needsReauth,
      cloudOrigin: deviceId ? configuredOrigin : null,
      verdict: verdict(),
      grants: [...grants.grants.values()].map((grant) => ({
        grantCtx: grant.grantCtx,
        clientId: grant.clientId,
        clientName: grant.clientName,
        scopes: grant.scopes,
        epoch: grant.epoch
      })),
      grantEpoch: grants.epoch,
      pendingRegistration: pendingRegistration
        ? {
            deviceId: pendingRegistration.deviceId,
            deviceName: pendingRegistration.deviceName,
            platform: pendingRegistration.platform,
            confirmCode: pendingRegistration.confirmCode,
            expiresAt: pendingRegistration.expiresAt,
            accountLabel: pendingRegistration.accountLabel
          }
        : null,
      pairingPhase,
      stateProblem,
      switchPersistProblem,
      audit: {
        consecutiveFailures: audit.consecutiveFailures,
        totalFailures: audit.totalFailures,
        lastFailureAt: audit.lastFailureAt
      }
    })

  // MARK: - 连接前安全门

  /**
   * **所有**出站连接的唯一入口判据。
   *
   * 顺序不是随意的：先判「根本不该连」（正在退出 / 用户关了开关 / 已被 blocked），
   * 再判「身份是否齐备」，最后判「身份是否属于当前这个人」。
   * 这样任何一种失败都不会走到建 socket 那一步。
   */
  /**
   * 身份相关的判据（**不含**「开关是否打开」）。
   *
   * `enable()` 需要它：用户点「开启」的那一刻开关还是关的，但身份校验必须
   * 先过。若先写 `enabled=true` 再在 `connect()` 里发现用户不匹配，两个并发的
   * `enable()` 就可能把状态写成「开着 + blocked」——这是测试真实抓到的竞态。
   */
  const identityGate = (): ConnectGate => {
    if (shuttingDown) return { ok: false, code: 'shutting_down' }
    if (needsReauth) return { ok: false, code: 'blocked' }
    if (!deviceId || !deviceToken || !privateKey || boundUserId === null) {
      return { ok: false, code: 'no_credentials' }
    }
    const current = deps.currentUserId()
    if (current === null) return { ok: false, code: 'no_user' }
    if (boundUserId !== current) return { ok: false, code: 'user_mismatch' }
    if (!deviceOrigin || !sameCloudOrigin(configuredOrigin, deviceOrigin)) {
      return { ok: false, code: 'origin_mismatch' }
    }
    return { ok: true }
  }

  const canConnect = (): ConnectGate => {
    if (shuttingDown) return { ok: false, code: 'shutting_down' }
    if (!accessEnabled()) return { ok: false, code: 'disabled' }
    return identityGate()
  }

  // MARK: - 连接

  const clearTimers = (): void => {
    if (reconnectTimer) clearTimeout(reconnectTimer)
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    if (healthTimer) clearInterval(healthTimer)
    reconnectTimer = null
    heartbeatTimer = null
    healthTimer = null
  }

  /**
   * 让「正在进行的那次连接尝试」彻底失效。
   *
   * 必须与 `clearTimers()` 一起用：前者管连接后的定时器，后者管连接中的尝试。
   * 只做一半的结果是「旧尝试的握手超时把新连接关掉」。
   */
  const abortAttempt = (): void => {
    connectGeneration += 1
    pendingHello = null
    if (handshakeTimer) {
      clearTimeout(handshakeTimer)
      handshakeTimer = null
    }
  }

  /** 断线清理清单（协议 §10.3，8 项）。逐项做，漏一项就是内存泄漏或误回放。 */
  const resetConnectionState = (): void => {
    // 1–2：定时器（在 clearTimers 里）
    clearTimers()
    // 3：关闭开关时也要求清缓存，这里一并做（断线语义相同）
    cache.clear()
    // 4：清空全部 Grant 上下文（含 grant_epoch）
    resetGrantContext(grants)
    revokedContexts.clear()
    // 5：远程写入策略回到「未知」。**不能**沿用断线前的 `enabled:true`：
    //    那样断线期间用户还能确认写入，而 Cloud 早已无法撤销它。
    writePolicy = UNKNOWN_WRITE_POLICY
    // 6：连接时间与 pong
    link.connectedAtMono = null
    link.lastPongAtMono = null
    // 6：pendingPing 计数
    pendingPingSeq = 0
    // 7：上报值重置，重连后会重新上报
    link.reportedServiceable = null
    // 8：保留 reconnectAttempt（由调用方决定是否归零）
  }

  /**
   * 进入 `blocked`：把本地**收紧到不可能出站**的状态。
   *
   * 用户不匹配、设备被撤销、源不匹配都走这里。四件事缺一不可：
   * 落盘关开关、清缓存与上下文、杀掉在途尝试、关掉可能还开着的连接。
   * 这样即使 300ms 后有人调用 `enable()`，`canConnect()` 也会立刻拒绝。
   */
  const enterBlocked = (reason: string): void => {
    needsReauth = true
    // 进 blocked 也是一次「显式关掉」：在途的 disable() 收尾不得再把这个
    // 终态降级成 idle。
    accessEpoch += 1
    // 进行中的注册必须一起取消：它的 `userId` 可能已经不是当前用户了，
    // 而 `claimOnce` 是异步的——不在这里断掉，它会在 await 之后继续用
    // 旧用户身份轮询（并把结果落盘到新用户的设备目录）。
    cancelRegistration('blocked')
    // blocked 是安全终态：这里按成「暂停」，但**保留** autoConnect——
    // 解除需要用户重新授权，任何后台路径（reconcile / scheduleReconnect /
    // resume / rotationDue）都不得自行把它翻回来。
    addPause('security')
    // 落盘失败不阻止本地收紧：内存里的 security 原因已经在。
    persistStop()
    cache.clear()
    resetGrantContext(grants)
    revokedContexts.clear()
    abortAttempt()
    clearTimers()
    // 5.6.1：安全阻断后不得继续用旧 deviceToken 发 ACK。
    stopAck('blocked')
    transport?.close(4009, 'account mismatch')
    if (link.state === 'blocked') {
      link.blockedReason = reason
    } else {
      transition(link, 'blocked', reason)
    }
    log(`[remote] blocked: ${reason}`)
    publish()
  }

  const reportStatus = (): void => {
    if (!transport?.isOpen()) return
    const current = verdict()
    if (link.reportedServiceable === current.serviceable) return
    link.reportedServiceable = current.serviceable
    transport.send(buildStatusFrame({ serviceable: current.serviceable, reason: current.reason, ts: Date.now() }))
  }

  const scheduleReconnect = (): void => {
    if (!accessEnabled() || needsReauth) return
    clearTimers()
    transition(link, 'backoff')
    link.reconnectAttempt += 1
    const delay = backoffDelayMs(link.reconnectAttempt, Math.random)
    log(`[remote] reconnect in ${delay}ms (attempt ${link.reconnectAttempt})`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      // 定时器到点时状态可能已经变了（用户切换 / 关开关 / 已被撤销）：
      // 所以这里不是「直接连」，而是再走一次 connect() 的门禁。
      void connect()
    }, delay)
    publish()
  }

  const handleClose = (code: number, reason: string): void => {
    link.lastCloseCode = code
    link.lastCloseReason = reason
    // 连接已死：让本次尝试的所有定时器失效，避免它们影响下一次连接。
    abortAttempt()
    resetConnectionState()

    const kind = transport?.classifyClose(code) ?? 'retry'
    if (kind === 'no-reconnect') {
      // 4001/4002/4003/4004/4005/4006/4009：重连也不会成功，进终态。
      transition(link, 'blocked', describeClose(code, reason))
      if (code === 4003) {
        needsReauth = true
        // P2-B2B-5.6.2：设备已被 Cloud 撤销 → 这台机器的 deviceToken 不再是
        // 有效身份，ACK 必须立刻停（`shouldSend` 也会因 needsReauth 拦住，
        // 但显式停让「谁停的」可诊断，且能中止已在途的那条）。
        stopAck('device_revoked')
        // P2-B2B-3.2：设备被撤销 → 这台机器上所有待确认的 Remote 提案都不可能
        // 再获得有效授权，立即作废（原因写库，UI 显示「设备已撤销」）。
        const released = deps.remoteWrite?.invalidateAll('device_revoked') ?? []
        if (released.length > 0) {
          log(`[remote] device revoked: invalidated ${released.length} pending proposal(s)`)
        }
      }
      log(`[remote] closed ${code} (${reason}); not reconnecting`)
      publish()
      return
    }
    if (kind === 'reauth') {
      // 4010 = 凭据已轮换。**两种来源必须分开处理**（1.2B.2.1）：
      //
      // | 来源 | 处置 |
      // |---|---|
      // | 我们自己正在轮换 | 预期内的旧连接关闭：轮换任务会在落盘后用新凭据重连，这里**什么都不做** |
      // | 别处轮换了这台设备 | 我们的 token 已失效，重试必然 401：直接 blocked，**不重试** |
      //
      // 旧实现在这里做「换凭证重连一次」，但那是在没有轮换能力时的权宜：
      // 实际上本地没有新凭证可换，重连一次还是同一个 token，只会多一轮 401。
      if (rotationPhase === 'requesting') {
        log('[remote] closed 4010 during rotation; waiting for the new credential')
        // socket 已经死了，状态不能继续停在 `online`——那会让诊断页显示
        // 「在线」而 socketOpen=false。推进到 backoff 表示「正在等一次重连」，
        // 但不排重连定时器：轮换任务自己会在落盘后连。
        if (canTransition(link.state, 'backoff')) transition(link, 'backoff')
        publish()
        return
      }
      needsReauth = true
      // 旧 token 已失效：继续发 ACK 只会得到 401，且会把「确定失效」变成
      // 一串无意义的失败记录。停发，等重新配对。
      stopAck('reauth_required')
      transition(link, 'blocked', 'device credentials were rotated elsewhere')
      log('[remote] closed 4010 outside a rotation; blocking')
      publish()
      return
    }
    log(`[remote] closed ${code} (${reason}); will reconnect`)
    scheduleReconnect()
  }

  /**
   * 从**无法解析**的原文里尽力捞出 `delivery_id`。
   *
   * 只在「这段字节看起来真的是一个 req」时才返回，避免把业务参数里恰好叫
   * `id` 的字段当成投递 id 去回话：
   *
   * 1. 必须同时出现 `"type"` 与 `"req"`；
   * 2. `id` 必须是**第一个**出现在 `arguments` / `tool` 之前的那一个
   *    （我们自己的帧把 id 放在参数之前；Cloud 侧同构）。
   *
   * 猜错的代价是可控的：协议 §2.2 规定未知 `res.id` 一律忽略，
   * 所以一个错 id 不会污染任何真实请求的状态。
   */
  const salvageDeliveryId = (raw: string): string | null => {
    if (!/"type"\s*:\s*"req"/.test(raw)) return null
    const cut = raw.search(/"arguments"\s*:|"tool"\s*:/)
    const head = cut === -1 ? raw : raw.slice(0, cut)
    const match = /"id"\s*:\s*"([^"\\]{1,128})"/.exec(head)
    return match ? match[1] : null
  }

  /**
   * 形状非法的 `req` 的审计。
   *
   * **只在工具名确实属于远程面时记**：`tool_name` 这一列有语义，塞一个
   * `<malformed>` 之类的占位符会让「按工具统计」永远对不上账。工具名不可信时
   * 只写日志——至少不会用一条伪造记录污染审计表。
   *
   * 为什么值得记：往一个合法工具调用里塞未知键，是「篡改 WSS 载荷」最现实的
   * 形态（Cloud 的序列化 bug 或中间人）。这类事件如果只留一行 stderr，
   * 事后完全无法回溯。
   */
  const auditMalformed = (toolName: unknown): void => {
    if (typeof toolName !== 'string' || !isRemoteTool(toolName) || !deviceId) return
    const ok = writeRemoteAudit(deps.db, deviceId, {
      toolName,
      success: false,
      errorCode: 'PROTOCOL_VIOLATION'
    })
    if (ok) noteAuditSuccess(audit)
    else noteAuditFailure(audit, Date.now())
  }

  /** 对畸形 req 的统一回话（协议 §2.2 要求「必须回 res.ok=false」）。 */
  const sendProtocolViolation = (id: string): void => {
    transport?.send(
      buildResFrame({
        id,
        ok: false,
        error: {
          code: 'PROTOCOL_VIOLATION',
          message: 'request frame does not match the protocol',
          retryable: false
        },
        meta: { duration_ms: 0, cached: false }
      })
    )
  }

  const handleFrame = (raw: string): void => {
    // **关闭 = 零入站**。socket 正在关闭、或某个运行时把已排队的消息投递到了
    // 这里时，绝不允许 `hello_ok` 把状态翻成 `online`、`grant_update` 装回授权。
    // 这一条是结构保证：即便将来有人把「关开关」与「关 socket」拆成两步，
    // 也不会有帧穿过这条线。
    if (!accessEnabled()) {
      log('[remote] dropped an inbound frame while remote access is off')
      return
    }
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      // 协议 §2.2：无法解析为 JSON，但能从原文提取出 id → 必须回 PROTOCOL_VIOLATION。
      //
      // 为什么要费这个劲：不回话的话 Cloud 只能等到 deadline 超时，而它对
      // 「帧坏了」和「设备卡住了」得到的是同一个结果——排障信息彻底丢失。
      const salvaged = salvageDeliveryId(raw)
      if (salvaged) {
        log('[remote] replied PROTOCOL_VIOLATION to an unparsable req')
        sendProtocolViolation(salvaged)
        return
      }
      log('[remote] closing on an unparsable frame (no id to reply to)')
      dropConnection(4009, 'protocol violation')
      return
    }
    const type = json && typeof json === 'object' ? (json as { type?: unknown }).type : undefined

    switch (type) {
      case 'hello_ok':
        handleHelloOk(raw)
        return
      case 'ping':
        handlePing(json)
        return
      case 'req':
        handleReq(raw, json)
        return
      case 'grant_update':
        handleGrantUpdate(json)
        return
      case 'write_policy':
        handleWritePolicy(json)
        return
      case 'cancel':
        handleCancel(json)
        return
      case 'drain':
        handleDrain(json)
        return
      case 'bye':
        log('[remote] server said bye')
        return
      default:
        log(`[remote] ignored an unknown frame type: ${String(type)}`)
    }
  }

  const handleHelloOk = (raw: string): void => {
    const parsed = parseHelloOk(raw)
    if (!parsed.ok) {
      log(`[remote] hello_ok rejected: ${parsed.message}`)
      // 两种失败要用不同的 close code——它们是两种完全不同的故障：
      //
      // - 4002 = 「版本不兼容」：双方都合法，部署侧要升级/回滚；
      // - 4009 = 「帧格式非法」：对端在说我们的协议之外的话，通常意味着
      //   序列化 bug 或中间人改包。
      //
      // 第一版一律报 4002，于是「Cloud 发了个畸形 hello_ok」会被记成版本问题，
      // 排障方向从一开始就是错的。
      if (parsed.message.startsWith('unsupported protocol version')) {
        dropConnection(4002, 'version unsupported')
      } else {
        dropConnection(4009, 'hello_ok shape invalid')
      }
      return
    }
    const helloOk = parsed.value
    // 握手完成：这次尝试的握手超时不再有意义。
    if (handshakeTimer) {
      clearTimeout(handshakeTimer)
      handshakeTimer = null
    }
    pendingHello = null

    // 原子安装：整体替换，不在快照里的旧 ctx 立即失效。
    const applied = applyHelloOk(grants, helloOk)
    for (const ctx of applied.revokedContexts) cache.dropGrantContext(ctx)
    revokedContexts.clear()
    // P2-B2B-3.2：快照里消失的授权 = Cloud 侧已撤销。
    //
    // 注意**不能**只比较 `applied.revokedContexts`：断线时 grant 表已被清空，
    // 重连后「旧快照」是空表，差集永远为空。真正稳定的依据是库里的 grant_id
    // 与当前快照的差集（`invalidateGrantsExcept`），跨重连也成立。
    deps.remoteWrite?.invalidateGrantsExcept(
      new Set(Array.from(grants.grants.values(), (grant) => grant.grantId)),
      'grant_revoked'
    )

    // Cloud 的帧上限只能**收紧**本机上限，不能放宽（内存保护是本机的）。
    transport?.setMaxFrameBytes(helloOk.max_frame_bytes)

    link.connectedAtMono = performance.now()
    link.lastError = null
    link.reportedServiceable = null
    transition(link, 'online')
    // P2-B2B-5.6：连接恢复 = ACK 投递条件恢复。先解除暂停，再扫一次。
    //
    // P2-B2B-5.6.3：这里是**唯一**允许按握手解除 hold 的地方。
    //
    // P2-B2B-5.6.4：只批量清 `release === 'handshake'` 的那几条，explicit
    // 一律原样保留。粒度是「每条各自判断」，不是「集合里有 explicit 就全留」：
    // 同时存在 `contract_revoked`(explicit) 与 `blocked`(handshake) 时，握手
    // 应当清掉 `blocked`——否则用户稍后解除 `contract_revoked` 时，还得再
    // 等一次握手才能恢复，而那一次握手是多余的。
    //
    // `canConnect()` 必须为真：挡住「旧连接迟到的 hello_ok」在身份已经变化
    // 之后把发送重新打开。
    if (canConnect().ok) {
      const released: string[] = []
      for (const [reason, hold] of ackHolds) {
        if (hold.release === 'handshake') released.push(reason)
      }
      for (const reason of released) ackHolds.delete(reason)
      if (released.length > 0) {
        log(`[ack-outbox] handshake released ${released.join(',')}; holds=${describeHolds()}`)
      }
      if (ackRunning()) {
        resumeAck()
        startAckSweep()
        void ackOutbox.drainOnce()
      } else {
        log(`[ack-outbox] handshake kept the worker paused; holds=${describeHolds()}`)
      }
    } else {
      log(`[ack-outbox] handshake ignored (gate not satisfied); holds=${describeHolds()}`)
    }
    startHeartbeat(helloOk.heartbeat_ms, helloOk.idle_timeout_ms)
    reportStatus()
    log(`[remote] online: ${helloOk.grants.length} grant(s), epoch ${helloOk.grant_epoch}`)
    publish()

    // 连接建立后立刻查一次轮换窗口。三条路径都靠它收敛：
    // ① 启动时已逾期（enable 之前就过期，握手却仍然成功——token 可能还剩几天）；
    // ② 一直在线跨过窗口（定时器也能兜，但这里更早）；
    // ③ 轮换成功后的重连（新 token 不会立即再触发，因此不会自激）。
    armRotationTimer()
    if (rotationDue()) void rotateCredentials('online')
  }

  const handlePing = (frame: unknown): void => {
    const parsed = remotePingSchema.safeParse(frame)
    if (!parsed.success) {
      log('[remote] malformed ping')
      return
    }
    link.lastPongAtMono = performance.now()
    link.lastPongAt = Date.now()
    // 稳定期重置：连接存活 ≥60s 且收到过 pong → 退避归零。
    if (
      link.connectedAtMono !== null &&
      shouldResetBackoff({ connectedAtMono: link.connectedAtMono, lastPongAtMono: link.lastPongAtMono, nowMono: performance.now() })
    ) {
      link.reconnectAttempt = 0
    }
    transport?.send(buildPongFrame(parsed.data.seq, cache.snapshot().inflight, Date.now()))
  }

  const handleReq = (_raw: string, frame: unknown): void => {
    const parsed = remoteReqSchema.safeParse(frame)
    if (!parsed.success) {
      // 闭合键集校验失败（未知键 / 类型错 / 缺字段）。
      //
      // 协议 §2.2 对 req 的要求是「**必须回 `res.ok=false`**」——静默丢弃会让
      // Cloud 一直等到 deadline，而它无法区分「设备没收到」与「设备拒收」。
      // 这里能拿到 id 就回 PROTOCOL_VIOLATION；拿不到就按「无法回话」处理。
      const detail = parsed.error.issues[0]?.message ?? 'unknown'
      const id = frame && typeof frame === 'object' ? (frame as { id?: unknown }).id : undefined
      if (typeof id === 'string' && id.length > 0 && id.length <= 128) {
        log(`[remote] rejected a malformed req: ${detail}`)
        // 不写缓存、不执行、不改授权状态：畸形帧没有「结果」可缓存。
        auditMalformed((frame as { tool?: unknown }).tool)
        sendProtocolViolation(id)
        return
      }
      log(`[remote] closing on a malformed req without a usable id: ${detail}`)
      dropConnection(4009, 'protocol violation')
      return
    }
    // ---- 顶层异常兜底（P2-1）----
    //
    // `handleRequest` 的业务错误都以结果返回，但整条同步链上仍可能出现未捕获
    // 异常（依赖注入、缓存、未来 handler 改动）。它一旦冒泡就会穿到
    // `link-client.ts` 的 `onmessage`（那里没有 catch），后果是：Cloud 收不到
    // 任何 res、只能干等到 deadline，异常文本还可能进日志。这里统一收敛成
    // 一条固定文案的 `INTERNAL_ERROR`：连接不断、授权状态不动、后续请求不受影响。
    const startedMono = performance.now()
    let outcome: ReturnType<typeof handleRequest>
    try {
      outcome = handleRequest(parsed.data)
    } catch {
      // **不打印异常对象**：SQL 片段、绝对路径、堆栈一律不进日志，也不进 res
      // （安全运维 §6.5.4.1 的日志纪律；与 `remoteMessageFor` 的口径一致）。
      log(`[remote] request handler threw; replying INTERNAL_ERROR (id=${parsed.data.id})`)
      // 缓存收敛：**只清本次未完成的 inflight 占位**，绝不无条件 `cache.drop`。
      //
      // - 占位滞留的代价：同一 `delivery_id` 此后一直被当成「正在执行」而拒绝，
      //   直到断线才恢复——所以异常在 `beginInflight` 之后时要清掉它；
      // - 但若该键已有 done 结果（异常发生在查缓存之前的准入链上），删掉它会让
      //   同 id 的重投从「回放」变成「重新执行」（重复执行 + 重复审计）。
      // 同步边界下两种状态互斥，按状态判断即为精确收敛。
      const key = cacheKey(parsed.data.grant_ctx, parsed.data.id)
      const entry = cache.get(key)
      if (entry?.state === 'inflight') cache.drop(key)
      // 不会重复发送：成功路径的 res 在本函数 return 前才发，与这条 catch 互斥。
      transport?.send(
        buildResFrame({
          id: parsed.data.id,
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            message: 'An unexpected error occurred while processing the request.',
            retryable: false
          },
          meta: { duration_ms: Math.round(performance.now() - startedMono), cached: false }
        })
      )
      return
    }
    // `deliver=false` 只有一个来源：执行完成时已过 deadline（协议 §7.4）。
    // 此时**不发** res——Cloud 已经超时返回，补发一个迟到的成功只会自相矛盾。
    if (!outcome.deliver) {
      log('[remote] dropped a late res (deadline passed during execution)')
      return
    }
    transport?.send(
      buildResFrame(
        outcome.res.ok
          ? { id: outcome.res.id, ok: true, data: outcome.res.data, meta: outcome.res.meta }
          : {
              id: outcome.res.id,
              ok: false,
              error: outcome.res.error ?? { code: 'INTERNAL_ERROR' as RemoteErrorCode, message: 'unknown', retryable: false },
              meta: outcome.res.meta
            }
      )
    )
  }

  const handleGrantUpdate = (frame: unknown): void => {
    const parsed = remoteGrantUpdateSchema.safeParse(frame)
    if (!parsed.success) {
      // 状态**一点不改**（applyGrantUpdate 根本没被调用），但要不要 ack？
      //
      // 必须 ack：协议 §6.5.2 规定 ack 超时 → Cloud fail-closed **暂停向该设备
      // 路由全部 grant**。也就是说「丢弃畸形帧」的代价不是丢一帧，而是这台设备
      // 整体停服 3 秒起。既然 epoch 还能读出来，就明确回 applied:false。
      const epoch = frame && typeof frame === 'object' ? (frame as { grant_epoch?: unknown }).grant_epoch : undefined
      if (typeof epoch === 'number' && Number.isInteger(epoch) && epoch >= 0) {
        log('[remote] malformed grant_update; acked false, state unchanged')
        transport?.send(buildGrantAck(epoch, false, 'protocol_violation', Date.now()))
        return
      }
      log('[remote] malformed grant_update without a usable epoch; state unchanged')
      return
    }
    const update: RemoteGrantUpdate = parsed.data
    // P2-B2B-3.2：撤销前先记下这个 ctx 对应的 grant_id —— `applyGrantUpdate`
    // 会把它从表里删掉，删完就再也查不到「该失效哪条提案」。
    const revokingGrantId =
      update.op === 'revoke' && update.grant_ctx
        ? grants.grants.get(update.grant_ctx)?.grantId
        : undefined
    const applied = applyGrantUpdate(grants, update)
    if (!applied.ok) {
      log(`[remote] grant_update rejected: ${applied.message}`)
      // 状态一点没改，ack 为 false 并给原因。
      transport?.send(buildGrantAck(update.grant_epoch, false, applied.code.toLowerCase(), Date.now()))
      publish()
      return
    }
    if (applied.changed) {
      for (const ctx of applied.revokedContexts) {
        cache.dropGrantContext(ctx)
        revokedContexts.add(ctx)
      }
      if (update.op === 'revoke' && update.grant_ctx) revokedContexts.add(update.grant_ctx)
      if (revokingGrantId) {
        // 撤销 = 这条授权名下的待确认提案立刻作废（含已 approved 未执行的）。
        // 不做这一步，guard 只会在用户点确认时才拒绝，卡片仍停在界面上误导人。
        const released = deps.remoteWrite?.invalidateGrant(revokingGrantId, 'grant_revoked') ?? []
        if (released.length > 0) {
          log(`[remote] grant revoked: invalidated ${released.length} pending proposal(s)`)
        }
      }
    }
    transport?.send(buildGrantAck(update.grant_epoch, true, '', Date.now()))
    publish()
  }

  /**
   * `write_policy`（Cloud → Desktop，P2-B2B-3.2）。
   *
   * ## 三条处理规则
   *
   * 1. **畸形帧**：状态一点不改。能读出 `policy_epoch` 就回 `applied:false`
   *    （让 Cloud 侧记一次失败），读不出就不回——等同于「没收到」，Cloud 会在
   *    重连时再发一遍。
   * 2. **陈旧帧**（epoch 小于本机已应用的）：忽略，但 ack `applied:true` 且
   *    reason=`stale_ignored`。本机状态来自更新的 Cloud 进程，回退才是错的；
   *    而 ack false 会让 Cloud 把整台设备标记为「授权同步失败」。
   * 3. **正常帧**：原子替换策略；`enabled:false` 时立刻失效**所有**未执行的
   *    Remote 提案。只关开关不作废提案的话，用户仍然能在 Desktop 上点确认
   *    把它写进库里——那样「紧急停止」只是一句宣传。
   */
  const handleWritePolicy = (frame: unknown): void => {
    const parsed = remoteWritePolicySchema.safeParse(frame)
    if (!parsed.success) {
      const epoch =
        frame && typeof frame === 'object'
          ? (frame as { policy_epoch?: unknown }).policy_epoch
          : undefined
      if (typeof epoch === 'number' && Number.isInteger(epoch) && epoch >= 0) {
        log('[remote] malformed write_policy; acked false, state unchanged')
        sendWritePolicyAck(epoch, false, 'protocol_violation')
        return
      }
      log('[remote] malformed write_policy without a usable epoch; state unchanged')
      return
    }
    const policy: RemoteWritePolicy = parsed.data
    if (writePolicy.known && policy.policy_epoch < writePolicy.epoch) {
      log('[remote] ignored a stale write_policy')
      sendWritePolicyAck(policy.policy_epoch, true, 'stale_ignored')
      return
    }
    writePolicy = {
      known: true,
      enabled: policy.enabled,
      epoch: policy.policy_epoch,
      source: 'cloud'
    }
    if (!policy.enabled) {
      const released = deps.remoteWrite?.invalidateAll('remote_write_disabled') ?? []
      if (released.length > 0) {
        log(`[remote] write_policy disabled: invalidated ${released.length} pending proposal(s)`)
      }
    }
    sendWritePolicyAck(policy.policy_epoch, true, '')
    publish()
  }

  const sendWritePolicyAck = (epoch: number, applied: boolean, reason: string): void => {
    const ack: RemoteWritePolicyAck = {
      v: REMOTE_PROTOCOL_VERSION,
      type: 'write_policy_ack',
      ts: Date.now(),
      policy_epoch: epoch,
      applied,
      reason
    }
    transport?.send(JSON.stringify(ack))
  }

  const handleCancel = (frame: unknown): void => {
    const parsed = remoteCancelSchema.safeParse(frame)
    if (!parsed.success) {
      // 畸形 cancel：协议 §7.3 是 best-effort 单向帧——不回话、不断连、
      // 不改任何状态，只留一条可观测日志（连接必须保持原样）。
      log('[remote] malformed cancel ignored')
      return
    }
    /**
     * v1 取消语义：**状态零变化的知情通知**（协议 §7.3，best-effort）。
     *
     * 同步 handler 结构上无法被 cancel 中断：27 个工具全同步，
     * `beginInflight → put/drop` 在同一个同步块内完成（request-handler.ts），
     * cancel 帧到达时那次执行必然已经结束、占位已被结果替换。因此这里
     * **刻意不碰任何状态**，这是设计事实而非遗漏：
     *
     * - 不清 ResultCache：清了会删掉已完成的幂等回放结果，让同
     *   `delivery_id` 被重复执行、重复审计（P1-4 明令禁止）；
     * - 不动 Grant 上下文、不动 `revokedContexts`；
     * - 不改审计记录：迟到 cancel 绝不删除已写审计。
     *
     * 云端时序自洽：Cloud 先结算（`REQUEST_CANCELLED` 回给调用方）→ 尽力发
     * cancel → 本地执行照常完成、结果照常写缓存 → 迟到的 `res` 被 Cloud 按
     * 已结算忽略。没有双重结算，也不需要本地配合清理。
     * 真正的中断语义留给 v2 异步工具（request-handler.ts 的 waiter 预告）。
     *
     * `remote_cancel_ignored_sync_handler` 是固定事件名：日志检索与测试
     * 断言的稳定锚点，不随文案调整而变化。
     */
    log(
      `[remote] cancel ignored (sync handler cannot be interrupted) event=remote_cancel_ignored_sync_handler id=${parsed.data.id}`
    )
  }

  const handleDrain = (frame: unknown): void => {
    const parsed = remoteDrainSchema.safeParse(frame)
    if (!parsed.success) return
    transition(link, 'draining')
    publish()
    transport?.send(buildByeFrameSafe('drain_ack'))
    publish()
  }

  const buildByeFrameSafe = (_reason: string): string => JSON.stringify({ v: REMOTE_PROTOCOL_VERSION, type: 'bye', ts: Date.now() })

  /**
   * 心跳看门狗。
   *
   * **从 `hello_ok` 起算**，而不是「收到第一条 ping 才开始」。旧实现在
   * `lastPongAtMono === null` 时直接 return，于是「握手成功但 Cloud 再也没有
   * 发过任何 ping」这条最容易出现的半开连接（NAT 超时、LB 掉表）
   * 永远不会被判死——连接在路由表里看着是 online，实际早就发不出去了。
   */
  const startHeartbeat = (heartbeatMs: number, idleTimeoutMs: number): void => {
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    if (healthTimer) clearInterval(healthTimer)
    link.lastPongAtMono = performance.now()
    healthTimer = setInterval(() => {
      // ResultCache 的 TTL 清扫搭这趟看门狗（P1-5）：不另起定时器。
      //
      // - 心跳每 1–5s 一拍，`REMOTE_CACHE_TTL_MS` 是 60s，节拍足够密；
      // - `sweep` 是同步 Map 遍历，与请求处理在同一线程上串行执行，
      //   不存在与 normal request 处理的缓存竞争；
      // - done 按 `completedAtMono`、inflight 按 `startedAtMono` 判龄
      //   （判定在 `result-cache.ts` 内，这里只负责调用）；
      // - 生命周期不变：仍由 `clearTimers()`（断线 / 停止 / 关开关 /
      //   用户切换）统一清理，不产生额外的定时器泄漏面。
      cache.sweep(performance.now())
      const last = link.lastPongAtMono
      if (last === null) return
      const staleMs = performance.now() - last
      if (staleMs > idleTimeoutMs) {
        log(`[remote] no ping for ${Math.round(staleMs)}ms; closing`)
        link.lastError = 'heartbeat timeout'
        dropConnection(4008, 'heartbeat timeout')
      }
    }, Math.max(1_000, Math.min(heartbeatMs, 5_000)))
  }

  /**
   * 本地判定要断开时走这里。
   *
   * **不能只调 `transport.close()`**：传输层的主动关闭会把底层 socket 的
   * `onclose` 丢掉（那是刻意的——我们自己的意志不该被当成「对端异常」）。
   * 但代价是 `handleClose()` 不会执行：状态机停在 `online`、`lastCloseCode`
   * 不更新、也不会有重连。心跳超时因此会留下一条「看着在线、实际已死」的连接
   * ——正是这一层要防的那种状态。所以主动断开必须自己做完整套收敛。
   */
  const dropConnection = (code: number, reason: string): void => {
    link.lastCloseCode = code
    link.lastCloseReason = reason
    transport?.close(code, reason)
    abortAttempt()
    resetConnectionState()
    const kind = transport?.classifyClose(code) ?? 'retry'
    if (kind === 'no-reconnect') {
      transition(link, 'blocked', describeClose(code, reason))
      publish()
      return
    }
    log(`[remote] locally closed ${code} (${reason}); will reconnect`)
    scheduleReconnect()
  }

  /** 握手超时：只对「仍然是当前那次尝试」生效。 */
  const armHandshakeDeadline = (attempt: number): void => {
    if (handshakeTimer) clearTimeout(handshakeTimer)
    handshakeTimer = setTimeout(() => {
      handshakeTimer = null
      if (attempt !== connectGeneration) return
      log('[remote] handshake did not complete in time')
      dropConnection(4001, 'handshake timeout')
    }, HANDSHAKE_DEADLINE_MS)
  }

  const connect = async (): Promise<void> => {
    // 没有 transport 说明 `start()` 还没跑（例如 IPC 在装配完成前就收到 enable）。
    // 这种情况下什么都不做，而不是把状态推进到 connecting 再挂住。
    if (!transport) {
      log('[remote] connect requested before start(); ignoring')
      return
    }
    // 门禁在**唯一的出口**上再查一次。调用方已经查过也没关系：
    // 这次复查是「任何新调用路径都不可能绕过检查」的结构保证。
    const gate = canConnect()
    if (!gate.ok) {
      applyGateFailure(gate.code)
      return
    }

    transition(link, 'connecting')
    publish()

    // 门禁保证了下面这几个不为 null；用局部常量把这一点固化下来，
    // 避免在异步间隙里再读可变状态。
    const activeDeviceId = deviceId as string
    const activeToken = deviceToken as string
    const activeKey = privateKey as NonNullable<typeof privateKey>

    const ts = Date.now()
    const nonce = makeNonce()
    const appVersion = deps.clientVersion ?? safeAppVersion()
    const platform = process.platform
    const serviceable = verdict().serviceable

    const helloInput: HelloSigningInput = {
      v: REMOTE_PROTOCOL_VERSION,
      type: 'hello',
      ts,
      device_id: activeDeviceId,
      nonce,
      min_version: REMOTE_PROTOCOL_VERSION,
      max_version: REMOTE_PROTOCOL_VERSION,
      app_version: appVersion,
      platform,
      capabilities: [...REMOTE_HELLO_CAPABILITIES],
      serviceable
    }

    let sig: string
    try {
      sig = signHello(activeKey, helloInput)
    } catch {
      // 签名用不了说明私钥已经不可用：不要拿它去连，直接要求重新配对。
      needsReauth = true
      transition(link, 'blocked', 'device signing key is unusable')
      log('[remote] hello signing failed; blocking')
      publish()
      return
    }

    const frame = buildHelloFrame({
      ts,
      deviceId: activeDeviceId,
      nonce,
      minVersion: REMOTE_PROTOCOL_VERSION,
      maxVersion: REMOTE_PROTOCOL_VERSION,
      appVersion,
      platform,
      capabilities: REMOTE_HELLO_CAPABILITIES,
      serviceable,
      sig
    })

    const attempt = ++connectGeneration
    pendingHello = { attempt, frame, serviceable }

    try {
      // **认证就在这里**：device_token 走 header，绝不进 URL、绝不进 hello。
      transport?.connect(toWebSocketUrl(configuredOrigin), {
        headers: { Authorization: `Bearer ${activeToken}` },
        protocols: [REMOTE_WS_SUBPROTOCOL]
      })
    } catch {
      pendingHello = null
      link.lastError = 'failed to open socket'
      log('[remote] could not create a websocket')
      transition(link, 'backoff')
      scheduleReconnect()
    }
  }

  /** 门禁失败时的收敛动作。**任何一种都不建 socket。** */
  const applyGateFailure = (code: Extract<ConnectGate, { ok: false }>['code']): void => {
    switch (code) {
      case 'shutting_down':
        stopAck('shutdown')
        return
      case 'disabled':
        // 门禁判为「开关关闭」时，本地必须**收敛到零出站**，而不只是改一个
        // 状态字段：清掉可能还挂着的重连/心跳定时器、作废在途尝试、关闭已经
        // 建立的 socket。只改状态会留下「界面已关闭、Cloud 仍看到一条连接」
        // 的假死连接，且没有任何定时器会去收拾它。
        clearTimers()
        stopAck('gate_disabled')
        abortAttempt()
        transport?.close(1000, 'disabled')
        if (link.state !== 'idle') transition(link, 'idle')
        publish()
        return
      case 'blocked':
        // 需要重新授权：本地同样必须零出站，包括 ACK。
        stopAck('blocked')
        if (link.state !== 'blocked') transition(link, 'blocked', 'reauthentication required')
        publish()
        return
      case 'user_mismatch':
        // 用户切换是安全事件：落盘关开关、清上下文、断开、零出站。
        enterBlocked('signed-in user differs from the bound user')
        return
      case 'origin_mismatch':
        // 旧 deviceToken 绝不能发往另一个 origin。
        stopAck('origin_mismatch')
        needsReauth = true
        transition(link, 'blocked', 'cloud origin mismatch')
        log('[remote] cloud origin mismatch; refusing to send credentials')
        publish()
        return
      case 'no_user':
        stopAck('no_user')
        transition(link, 'idle')
        publish()
        return
      case 'no_credentials':
        stopAck('no_credentials')
        if (deviceId === null) {
          // 还没配对：这是「没准备好」，不是「需要重新授权」。
          link.lastError = 'device is not paired'
          transition(link, 'idle')
          publish()
          return
        }
        needsReauth = true
        transition(link, 'blocked', 'device credentials are unusable')
        log('[remote] device credentials are missing or unreadable')
        publish()
        return
    }
  }

  // MARK: - 注册

  /**
   * 使**所有**在途配对异步操作失效（R5-R3.4.2 的统一收口）。
   *
   * `stop` / `disable` / `forget` / `prepareForSignOut` / 用户取消 全部走这里，
   * 所以代际只会在这一处 +1——分散到五个调用点迟早会漏掉一个。
   *
   * **代际必须在 `if (!pending) return` 之前加**：`register()` 的 HTTP 往返
   * 期间还没有 pending，那时的「没有进行中的配对」恰恰意味着「必须让这次
   * 迟到的响应作废」，而不是「什么都没发生」。
   */
  const cancelRegistration = (reason: string): void => {
    pairingEpoch += 1
    const pending = pendingRegistration
    if (!pending) {
      log(`[remote] pairing operations invalidated (${reason}; nothing pending)`)
      return
    }
    pending.cancelled = true
    if (pending.timer) clearTimeout(pending.timer)
    pending.timer = null
    // 显式抹掉内存里的 claim_secret（它是可换 token 的一次性秘密）。
    pending.claimSecret = ''
    pendingRegistration = null
    // 已经没有流程在跑了：进度标记必须跟着归零，否则界面会永远停在
    // 「正在领取凭据」上，而实际上什么都不会再发生。
    pairingPhase = 'idle'
    log(`[remote] registration cancelled (${reason})`)
  }

  /**
   * 等待在途的注册与领取落定（**不负责失效**——失效必须先做，见下面的
   * `invalidateAndDrainPairing`）。
   *
   * `register()` 内部会 `await claimFlight`，所以两条一起等即可收敛；
   * 不需要循环：失效之后没有新的配对操作能被发起。
   */
  const drainPairingFlights = async (): Promise<void> => {
    const flights: Promise<unknown>[] = []
    if (registerFlight) flights.push(registerFlight)
    if (claimFlight) flights.push(claimFlight)
    if (flights.length === 0) return
    await Promise.all(flights.map((flight) => flight.catch(() => undefined)))
  }

  /**
   * 统一的「取消 + 等待」协调（R5-R3.4.2 §三）。
   *
   * 顺序是硬的，不能调换：
   * 1. **先失效**——`cancelRegistration` 把代际 +1 并清掉 pending，从这一刻
   *    起新的领取/注册发不出去，旧的响应回来也进不了状态修改；
   * 2. **再等待**——让注册与领取两条在途操作落定，它们的收尾会自己把
   *    「迟到的凭据」撤掉（本地代际 +1 删除 + Cloud revoke）；
   * 3. 调用方再做自己的清理（`store.forget` / 断连 / 上报）。
   *
   * 反过来（先等再失效）会出现一个窗口：在途的 claim 先跑完了成功分支，
   * 把凭据落了盘，然后才被判定为作废——磁盘上多出一份谁也不认的凭据。
   *
   * `disable()` 是唯一先同步失效、再断连、最后才等的路径：它必须立刻关掉
   * socket（用户点了关闭，就不该还有出站），但同样要等清理做完再返回。
   */
  const invalidateAndDrainPairing = async (reason: string): Promise<void> => {
    cancelRegistration(reason)
    await drainPairingFlights()
  }

  const setPairingPhase = (phase: RemotePairingPhase): void => {
    if (pairingPhase === phase) return
    pairingPhase = phase
  }

  /** 这次注册的凭据是否**已经躺在本机**（后台轮询先一步领成功并落盘）。 */
  const isPairedWith = (pending: PendingRegistration): boolean =>
    deviceId === pending.deviceId && deviceToken !== null && boundUserId === pending.userId

  /**
   * 用**指定用户**的身份把一台设备从 Cloud 撤掉。
   *
   * 两条铁律（R5-R3.4.2 §二.7 / §三）：
   *
   * 1. **绝不跨账户**。`registrar.revoke` 走的是用户 Bearer，而 Bearer 来自
   *    `accessToken()`——它给的是**当前**登录者。账户已经切走之后再调它，
   *    等于拿新账户的身份去动旧账户的设备：Cloud 只会回 404，而 `revoke()`
   *    把 404 当成功（那是身份正确时的幂等语义），于是**谎报「已撤销」**。
   *    所以先比对 `currentUserId()`，不一致就**不发请求**、返回 false，
   *    由调用方如实告诉用户「需要手动清理」。
   *
   * 2. **失败就是失败**。返回值只有 `true`（真的撤销了或本来就不在）与
   *    `false`（没撤成 / 不该撤），绝不把「没试过」算成成功。
   */
  const revokeDevice = async (input: { deviceId: string; userId: string }): Promise<boolean> => {
    if (!registrar) return false
    if (deps.currentUserId() !== input.userId) {
      log('[remote] refusing to revoke a device that belongs to a different account')
      return false
    }
    const result = await registrar.revoke({ deviceId: input.deviceId })
    if (!result.ok) log(`[remote] failed to revoke device ${input.deviceId} (${result.reason})`)
    return result.ok
  }

  const revokeAfterFailedClaim = (pending: PendingRegistration): Promise<boolean> =>
    revokeDevice({ deviceId: pending.deviceId, userId: pending.userId })

  /**
   * 清理没做成时必须**留痕**（R5-R3.4.2 §五.3）。
   *
   * 不能静默吞掉：Cloud 上那台设备仍然存在，用户下次打开设置会看到一台
   * 「配对过但连不上」的设备，却没有任何线索。写进 `lastError` 让面板的
   * 「最近错误」区块显示出来，文案里给出唯一可行的下一步——去设备列表手动删。
   */
  const noteCleanupPending = (what: string): void => {
    link.lastError = `device cleanup pending: ${what}; remove it from the cloud device list`
    log(`[remote] ${link.lastError}`)
  }

  /**
   * 落盘**之后**才发现注册已被取消 / 顶替：把这次写入撤掉。
   *
   * 不做的话会出现最坏的一种不一致：界面显示「已取消」，磁盘上却躺着一份
   * 可用的 `device.json`，下次启动会直接把它当成已配对设备。
   *
   * 两条边界：
   * 1. 没写进去就没什么可撤；
   * 2. **现在生效的凭据是别的设备时绝不能删**（新注册已经落盘）——
   *    这就是「不能删除另一个有效设备的凭据」。
   *
   * 撤销走 `store.forget()`：它先把代际号 +1 再删，顺带让任何仍在途的写入
   * 失效。**不绕过 DeviceStore 的代际保护**，也不另造一套存储机制。
   */
  const discardSavedCredential = async (pending: PendingRegistration, saved: DeviceSave): Promise<void> => {
    if (!saved.ok) return
    if (deviceId !== null && deviceId !== pending.deviceId) return
    const forgotten = await store.forget()
    deviceId = null
    boundUserId = null
    deviceToken = null
    privateKey = null
    deviceOrigin = null
    tokenExpiresAt = null
    if (!forgotten.ok) {
      // 收敛失败必须如实说：磁盘上可能还留着一份凭据。
      link.lastError = `forget failed: ${forgotten.reason}`
      log('[remote] failed to discard the credential written by a cancelled registration')
      return
    }
    log('[remote] discarded the credential written by a cancelled registration')
  }

  /**
   * 「配对已被作废」之后才回来的领取结果：**评估，而不是丢弃**。
   *
   * 这是 R5-R3.4.2 §三 的特别注意项。`claim()` 发出后用户可能立刻
   * `forget()` / `disable()` / `sign out()`，于是 `pendingRegistration` 已经
   * 变成 null——但如果就此 `return superseded`，我们就把 Cloud 的应答扔了：
   *
   * | Cloud 的应答 | 扔掉的后果 |
   * |---|---|
   * | 未签发（202 / 网络 / 403 / 404 / 410） | 没有孤儿，扔掉**是对的** |
   * | **已签发（200）** | 那台设备已经是 `active`，Token 却没人持有 → 永久孤儿，还占设备名额 |
   * | 409 `credentials_already_issued` | 同上（Token 被别的请求拿走了） |
   *
   * 所以只要 Cloud 侧可能已经签发，就必须按**发起这次注册时的用户身份**
   * 撤销；撤不掉就如实留痕（`noteCleanupPending`），绝不谎报「已清理」。
   *
   * 本地侧不需要处理：这条收敛发生在 `store.save` **之前**，磁盘上还没有
   * 这次的凭据（落盘之后才被取消的那种由 `discardSavedCredential` 负责）。
   */
  const convergeCancelledClaim = async (
    pending: PendingRegistration,
    result: DeviceClaimResult
  ): Promise<ClaimOutcome> => {
    // 只有这份 pending 还是当前那份时才收尾——被新注册顶替时，`cancelRegistration`
    // 会把**新注册的** pending 一并清掉（§三「不允许旧操作清除新注册状态」）。
    if (pendingRegistration === pending) cancelRegistration('claim arrived after cancellation')

    if (!result.ok) {
      // 没签发就没有孤儿；409 除外（见上表）。
      if (result.reason === 'credentials_already_issued') {
        const revoked = await revokeDevice({ deviceId: pending.deviceId, userId: pending.userId })
        if (!revoked) noteCleanupPending('credentials were issued elsewhere and the device could not be revoked')
        log(`[remote] cancelled claim saw an already-issued credential; revoked=${revoked ? 'yes' : 'no'}`)
      }
      return { state: 'superseded' }
    }

    const revoked = await revokeDevice({ deviceId: pending.deviceId, userId: pending.userId })
    if (!revoked) noteCleanupPending('credentials were issued but the device could not be revoked')
    log(`[remote] cancelled claim converged; revoked=${revoked ? 'yes' : 'no'}`)
    return { state: 'superseded' }
  }

  /**
   * 领取走到不可恢复的一步（R5-R3.4.1 §6C）。
   *
   * 关键区分：**Token 已经签发但这一方没拿到**（`credentials_already_issued`）
   * 与「压根没签发」处置相同——撤销 + 清掉本地临时凭据 + 提示重新配对，
   * 但**绝不重试**：重试永远拿不到同一枚明文 Token。
   */
  const failTerminalClaim = async (
    pending: PendingRegistration,
    reason: RemoteRegistrationFailure
  ): Promise<ClaimOutcome> => {
    const revoked = await revokeAfterFailedClaim(pending)
    // 撤销要打一次网络往返：那期间注册可能已被取消 / 顶替。那时这次失败
    // 已经不属于当前状态——不改 needsReauth、不打 blocked、不动 phase，
    // 也绝不 `cancelRegistration()`（它会清掉**新**注册的 pending）。
    if (pendingRegistration !== pending || pending.cancelled) {
      log('[remote] claim failure arrived after the registration was replaced; state left untouched')
      return { state: 'superseded' }
    }
    // 无论撤销成没成，本地临时凭据（claim_secret + 内存私钥）都必须清掉：
    // 它们换不出任何东西了，留着只会让人以为还能再试一次。
    cancelRegistration(`claim ${reason}`)
    needsReauth = true
    link.lastError = `device registration failed: ${reason}`
    if (link.state !== 'blocked') transition(link, 'blocked', `registration ${reason}`)
    log(`[remote] claim failed (${reason}); revoked=${revoked ? 'yes' : 'no'}`)
    publish()
    return { state: 'terminal_failure', reason, revoked }
  }

  /**
   * 领取成功但 safeStorage 没写成（R5-R3.4.1 §7）。
   *
   * 凭据**已经签发**了，本地却存不下 → 立刻撤销，否则用户会看到一个
   * 「UI 显示成功、本地却用不了」的设备。同样**不重试**：一次性 claim
   * 已经被消费，重试只会拿到 409。
   */
  const failSave = async (
    pending: PendingRegistration,
    reason: 'unavailable' | 'write-failed'
  ): Promise<ClaimOutcome> => {
    const revoked = await revokeAfterFailedClaim(pending)
    // 同 failTerminalClaim：撤销的网络往返期间状态可能已经换了主人。
    if (pendingRegistration !== pending || pending.cancelled) {
      log('[remote] save failure arrived after the registration was replaced; state left untouched')
      return { state: 'superseded' }
    }
    cancelRegistration(`save ${reason}`)
    needsReauth = true
    link.lastError = `device credential save failed: ${reason}`
    if (link.state !== 'blocked') transition(link, 'blocked', 'device credential save failed')
    log(`[remote] failed to persist the new device credential (${reason}); revoked=${revoked ? 'yes' : 'no'}`)
    publish()
    return { state: 'save_failed', reason, revoked }
  }

  const scheduleClaimPoll = (): void => {
    const pending = pendingRegistration
    if (!pending || pending.cancelled) return
    // 确认流程在跑：它自己会在结束时恢复轮询。这里再排一个定时器，
    // 只会造出第二条与确认并行的领取路径——而领取是一次性的。
    if (confirmInFlight) return
    if (Date.now() >= pending.expiresAt) {
      cancelRegistration('expired')
      needsReauth = true
      link.lastError = 'device registration expired'
      if (link.state !== 'blocked') transition(link, 'blocked', 'device registration expired')
      publish()
      return
    }
    pending.timer = setTimeout(() => {
      if (pendingRegistration !== pending) return
      // 轮询是**后台**路径：没有调用方接住它，抛出去就是一次
      // unhandledRejection（在 Electron 主进程里足以让整个应用弹错误框）。
      // 记日志并继续排下一轮——`scheduleClaimPoll` 自己会按 expiresAt 收口，
      // 所以这条兜底最多转到注册过期为止。
      void claimOnce('poll').catch((error: unknown) => {
        log(`[remote] background claim failed: ${error instanceof Error ? error.message : String(error)}`)
        if (pendingRegistration === pending) scheduleClaimPoll()
      })
    }, REGISTRATION_POLL_MS)
  }

  const releaseClaim = (owner: PendingRegistration): void => {
    if (claimFlightOwner !== owner) return
    claimFlight = null
    claimFlightOwner = null
  }

  /**
   * 领取一次凭据（**单飞**）。
   *
   * `initiator` 决定谁让路：轮询在确认期间直接返回 `superseded`，绝不与
   * 确认抢同一枚一次性 Token；确认则总是等在途那次落定之后再发自己的。
   *
   * 同一个 `pendingRegistration` 的第二次调用**复用在途 Promise**——
   * 这就是「定时轮询与手动确认共享同一个 in-flight」的实现。
   */
  const claimOnce = (initiator: 'poll' | 'confirm'): Promise<ClaimOutcome> => {
    const pending = pendingRegistration
    if (!pending || pending.cancelled) return Promise.resolve<ClaimOutcome>({ state: 'superseded' })
    if (initiator === 'poll' && confirmInFlight) return Promise.resolve<ClaimOutcome>({ state: 'superseded' })
    if (claimFlight && claimFlightOwner === pending) return claimFlight

    const flight = runClaim(pending).then(
      (outcome) => {
        releaseClaim(pending)
        return outcome
      },
      (error: unknown) => {
        releaseClaim(pending)
        throw error
      }
    )
    claimFlight = flight
    claimFlightOwner = pending
    return flight
  }

  const runClaim = async (pending: PendingRegistration): Promise<ClaimOutcome> => {
    // 用闭包里的那个实例（由工厂按 configuredOrigin 构造）。
    if (!registrar) return { state: 'superseded' }
    if (pending.cancelled || pendingRegistration !== pending) return { state: 'superseded' }

    // 注册期间用户换了账户：这次注册的绑定对象已经不存在了。
    if (deps.currentUserId() !== pending.userId) {
      cancelRegistration('account changed')
      return { state: 'superseded' }
    }

    // 本机已经持有这台设备的凭据（后台轮询先一步领成功）：**绝不**再发
    // 第二次一次性领取——那只会拿到 409，然后把刚配好的设备撤销掉。
    if (isPairedWith(pending)) return { state: 'claimed' }

    const result = await registrar.claim({ deviceId: pending.deviceId, claimSecret: pending.claimSecret })

    // await 期间可能被 forget / disable / sign out / 新注册 / 账户切换作废。
    // **不能把结果直接丢掉**：Cloud 可能已经签发了 Token，扔掉它就等于留下
    // 一台 active 孤儿。交给 convergeCancelledClaim 按发起时的身份收敛。
    if (
      pendingRegistration !== pending ||
      pending.cancelled ||
      deps.currentUserId() !== pending.userId
    ) {
      return await convergeCancelledClaim(pending, result)
    }

    if (!result.ok) {
      if (result.retryable) {
        scheduleClaimPoll()
        // 202（还没到可领取的时候）与网络抖动都要继续轮询，但**结局不同**：
        // 前者是「流程正常、还没轮到」，后者是「这次没问到」。混成一个
        // `void` 会让确认按钮无法区分「稍后再试」与「网络断了」。
        return result.reason === 'pending'
          ? { state: 'pending' }
          : { state: 'retryable_failure', reason: result.reason }
      }
      return await failTerminalClaim(pending, result.reason)
    }

    // 最后一次身份确认：`store.save` 是异步的（要等 safeStorage 加密），
    // 期间切换账户的话，这份凭据属于「上一个人」，绝不能落盘。
    if (deps.currentUserId() !== pending.userId) {
      cancelRegistration('account changed before save')
      return { state: 'superseded' }
    }

    // 界面必须能看到「凭据保存中」：这正是 safeStorage 加密的窗口。
    setPairingPhase('saving')
    publish()

    // 落盘（safeStorage 密文）。save 内部会比对代际号，forget 之后这里会失败。
    const saved = await store.save({
      deviceId: pending.deviceId,
      boundUserId: pending.userId,
      cloudOrigin: configuredOrigin,
      deviceToken: result.deviceToken,
      privateKey: pending.privateKey,
      registeredAt: Date.now(),
      // Cloud 给的到期时间：主动轮换的唯一判据（协议 §3.4 的 expires_at）。
      tokenExpiresAt: result.expiresAt
    })

    // 落盘期间被取消 / 顶替 / 换账户：把这次写入撤掉（见 discardSavedCredential）。
    // **账户复核必须再做一次**：`store.save` 里的 encrypt 是异步的，
    // 上面那次身份检查之后到写盘之间足够用户切一次账户——那份凭据属于
    // 「上一个人」，绝不能留在他的目录里。
    const replaced = pendingRegistration !== pending || pending.cancelled
    const accountChanged = deps.currentUserId() !== pending.userId
    if (replaced || accountChanged) {
      // 顺序：**先失效 → 再删本地 → 最后收敛 Cloud**。
      // 反过来会让「删本地」之后的窗口里再跑出一次成功分支。
      if (!replaced) cancelRegistration('account changed after save')
      await discardSavedCredential(pending, saved)
      // Token 已经签发，本地却把它扔了：不撤就是一台 active 孤儿。
      const revoked = await revokeDevice({ deviceId: pending.deviceId, userId: pending.userId })
      if (!revoked) noteCleanupPending('the credential was discarded but the device could not be revoked')
      if (accountChanged) log('[remote] discarded a credential written for the previous account')
      return { state: 'superseded' }
    }

    if (!saved.ok) {
      // 代际号对不上 = 有人（forget / 下一轮配对）已经接管了存储，这次写入
      // 本来就被拒绝 → 归为 superseded，不要当成「保存失败」去撤销设备。
      if (saved.reason === 'stale-generation') {
        cancelRegistration('storage generation moved on')
        return { state: 'superseded' }
      }
      return await failSave(pending, saved.reason)
    }

    pendingRegistration = null
    // 这次注册已经收尾：把它自己排的轮询定时器撤掉，别留一个只会空转的回调。
    if (pending.timer) clearTimeout(pending.timer)
    pending.timer = null
    deviceId = pending.deviceId
    boundUserId = pending.userId
    deviceToken = result.deviceToken
    privateKey = pending.privateKey
    deviceOrigin = configuredOrigin
    tokenExpiresAt = result.expiresAt
    needsReauth = false
    // 上一次失败留下的错误必须在这里清掉，否则配对成功之后
    // 「最近错误」还挂着「凭据没领到」。
    link.lastError = null
    // **信任即授权**：走到这里意味着 Cloud 侧已 active、且凭据已安全落盘，
    // 用户刚刚明确确认过「信任这台设备」。从这一刻起不再要求他另外点一次
    // 「开启远程访问」——那是 Account-first 之前的旧模型。
    //
    // 只在这一处写意图：不在这里设置就等于让用户点两次同一个决定。
    // 信任成功 = 设备身份被重新确立：只解除「会话中断」与「安全阻断」，
    // **绝不动 `user`**——用户主动暂停必须由他自己恢复。
    const previousIntentBeforeTrust = localState
    localState = { ...localState, autoConnect: true }
    clearPause('session')
    clearPause('security')
    if (!persistAccessSwitch('enable')) {
      // 落盘失败 ⇒ 不得在没有可靠持久化的前提下开始出站（fail-closed）。
      localState = previousIntentBeforeTrust
      localState = { ...localState, autoConnect: false }
      link.lastError = 'device trusted, but the connect preference could not be saved'
    }
    setPairingPhase('idle')
    if (link.state === 'blocked') transition(link, 'idle')
    log('[remote] device credential acquired and stored')
    publish()
    // 信任完成即尝试建连；connect() 自己会再过一遍 canConnect()。
    if (accessEnabled()) void connect()
    return { state: 'claimed' }
  }

  /** 构造一个失败结果。**不改 phase**：进度由真正改动状态的那一方负责。 */
  const confirmFailure = (reason: RemoteConfirmFailure): RemoteConfirmResult => ({
    ok: false,
    reason,
    status: publish()
  })

  /** `claim` 的失败原因 → 界面上的一句话（两者是不同的枚举，不能直接透传）。 */
  const claimFailureToConfirmFailure = (reason: RemoteRegistrationFailure): RemoteConfirmFailure => {
    switch (reason) {
      case 'pending':
        return 'claim_pending'
      case 'network':
        return 'claim_network'
      case 'credentials_already_issued':
        return 'credentials_already_issued'
      case 'expired':
        return 'expired'
      case 'unauthorized':
        return 'unauthorized'
      // `claim_rejected` 覆盖 403/404 与「状态不允许领取」：对用户来说都是
      // 「这台设备现在领不了，重新配对」，与 confirm 阶段的 `device_state`
      // 是同一句话。
      case 'claim_rejected':
        return 'device_state'
      // 下面几个只可能出现在 register 的结果里，claim 不会返回。
      // 兜底给 `invalid_response`：宁可说「对端返回了无法识别的响应」，
      // 也不能凭空编一个原因让用户照着做。
      default:
        return 'invalid_response'
    }
  }

  /**
   * 把领取结局翻译成界面能分别解释的确认结果。
   *
   * **`ok: true` 只在 `claimed` 出现**——也就是 `device_token` 已经写进安全
   * 存储之后。Cloud 的 confirm 通过本身**永远不构成**「配对完成」。
   */
  const mapClaimOutcome = (
    outcome: ClaimOutcome
  ): { ok: boolean; reason: RemoteConfirmFailure | null } => {
    switch (outcome.state) {
      case 'claimed':
        return { ok: true, reason: null }
      case 'pending':
        return { ok: false, reason: 'claim_pending' }
      case 'retryable_failure':
        return {
          ok: false,
          reason:
            outcome.reason === 'network'
              ? 'claim_network'
              : claimFailureToConfirmFailure(outcome.reason)
        }
      case 'save_failed':
        // 撤销也失败 → 必须让界面说「需要人工处理」，不能显示成「已清理」。
        return {
          ok: false,
          reason: outcome.revoked ? 'credential_save_failed' : 'credential_cleanup_failed'
        }
      case 'terminal_failure':
        if (outcome.reason === 'credentials_already_issued') {
          return {
            ok: false,
            reason: outcome.revoked ? 'credentials_already_issued' : 'credential_cleanup_failed'
          }
        }
        return { ok: false, reason: claimFailureToConfirmFailure(outcome.reason) }
      case 'superseded':
        return { ok: false, reason: 'superseded' }
    }
  }

  const finishConfirm = (pending: PendingRegistration, outcome: ClaimOutcome): RemoteConfirmResult => {
    const mapped = mapClaimOutcome(outcome)

    if (outcome.state === 'superseded') {
      // 取消 / 顶替 / 换账户发生在领取期间：这不是「这次确认失败」，而是
      // 「这次确认已经不属于当前状态」——进度由对方负责，这里别覆盖。
      return { ok: false, reason: mapped.reason, status: publish() }
    }

    if (mapped.ok) {
      setPairingPhase('idle')
      return { ok: true, reason: null, status: publish() }
    }

    // 领取失败之后、构造结果之前，注册可能已经**换成另一台**（用户重新配对）。
    // 那时进度与错误都归对方管。
    // 注意只判「换成了另一台」，不判 null：终态失败分支正是靠把自己这份
    // pending 清成 null 来收尾的，把 null 也当成被顶替会把真实原因吞掉。
    if (pendingRegistration !== null && pendingRegistration !== pending) {
      return { ok: false, reason: 'superseded', status: publish() }
    }

    if (mapped.reason === 'claim_pending' || mapped.reason === 'claim_network') {
      // 注册仍然有效：保留 pending 与内存凭据，**不落盘、不开 WSS**，
      // 下一次轮询或再次点确认都能接着领（§6A / §6B）。
      setPairingPhase('claim_incomplete')
      link.lastError =
        mapped.reason === 'claim_network'
          ? 'device credential claim failed: network'
          : 'device credentials are not claimable yet'
      log(`[remote] device confirmed but credentials not claimed (${mapped.reason})`)
      return { ok: false, reason: mapped.reason, status: publish() }
    }

    // 终态：runClaim 已经清掉本地临时凭据并（尽力）撤销了云端设备。
    setPairingPhase('failed')
    return { ok: false, reason: mapped.reason, status: publish() }
  }

  /**
   * 用户点「确认信任这台设备」的完整流程（单飞在 `confirmRegistration` 上）。
   *
   * 顺序是硬的：**先确认，再领取凭据**。不能反过来赌确认已经生效——
   * 那会把一个 202 当成「网络慢」反复重试，而用户其实还没点确认。
   *
   * 同样硬的是：**只有凭据真的落盘才返回 `ok: true`**。
   * 在 `await claimOnce()` 之后无条件返回 true 会把「确认成功」当成
   * 「配对完成」，而领取可能 202 / 断网 / 409 / 存储写失败。
   */
  const runConfirm = async (): Promise<RemoteConfirmResult> => {
    const pending = pendingRegistration
    if (!pending) return confirmFailure('expired')
    if (!registrar) return confirmFailure('invalid_response')

    // 账户在确认前被换掉：这次配对绑的是上一个人。
    if (deps.currentUserId() !== pending.userId) {
      cancelRegistration('account changed before confirm')
      return confirmFailure('account_changed')
    }
    if (Date.now() >= pending.expiresAt) {
      cancelRegistration('expired')
      return confirmFailure('expired')
    }

    // ---- 1. 关上轮询闸门，等在途的那次领取落定 ----
    // 不等它就直接 confirm 再领，会出现两条路径同时抢同一枚一次性 Token：
    // 一个拿到明文、另一个拿 409 并去撤销设备（R5-R3.4.1 问题 2）。
    confirmInFlight = true
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    try {
      if (claimFlight) await claimFlight.catch(() => undefined)

      // 等待期间可能被 forget / 新注册 / 账户切换取代。
      // **先判账户**：凭据属于谁是身份问题，比「这次注册还在不在」更优先。
      if (deps.currentUserId() !== pending.userId) {
        cancelRegistration('account changed during confirm')
        return confirmFailure('account_changed')
      }
      // 后台轮询已经把凭据领到手：Cloud 侧也已 active，直接算配对完成，
      // **不再发第二次领取**（那会拿到 409 并把刚配好的设备撤销掉）。
      // 这一条必须排在 `pendingRegistration !== pending` **之前**——领取成功
      // 正是靠把 pending 置 null 来收尾的，先判引用会把成功读成「被顶替」。
      if (isPairedWith(pending)) {
        pendingRegistration = null
        setPairingPhase('idle')
        log('[remote] credentials were already claimed by the background poll')
        return { ok: true, reason: null, status: publish() }
      }
      if (pendingRegistration !== pending || pending.cancelled) return confirmFailure('superseded')

      // ---- 2. 请求 Cloud confirm ----
      setPairingPhase('confirming')
      publish()
      const result = await registrar.confirm({
        deviceId: pending.deviceId,
        confirmCode: pending.confirmCode
      })

      if (pendingRegistration !== pending || pending.cancelled) return confirmFailure('superseded')
      if (deps.currentUserId() !== pending.userId) {
        cancelRegistration('account changed during confirm')
        return confirmFailure('account_changed')
      }

      if (!result.ok) {
        // 只有终态错误才丢弃这次注册；其余（码错、限流、网络）保留现场重试。
        if (result.reason === 'expired' || result.reason === 'not_found' || result.reason === 'device_state') {
          cancelRegistration(`confirm ${result.reason}`)
          needsReauth = result.reason === 'device_state'
          link.lastError = `device confirmation failed: ${result.reason}`
          publish()
        } else if (pendingRegistration) {
          // 现场还在：进度退回「等你确认」，按钮不能一直停在「正在确认…」。
          setPairingPhase('awaiting_confirm')
          publish()
        }
        return { ok: false, reason: result.reason, status: publish() }
      }

      // ---- 3. Cloud 已确认 → 这时才允许领取 ----
      log('[remote] device confirmed; claiming credentials')
      setPairingPhase('claiming')
      publish()
      const outcome = await claimOnce('confirm')
      return finishConfirm(pending, outcome)
    } finally {
      confirmInFlight = false
      // 现场还在就恢复轮询：上面任何一条失败分支都不该让轮询永久停摆。
      if (pendingRegistration) scheduleClaimPoll()
    }
  }

  /**
   * 真正去 Cloud 注册一台设备（`register()` 的单飞体，R5-R3.4.2 §二）。
   *
   * 两段复核，缺一不可：
   *
   * - **发请求前**：同步段那几道守卫是在 `await claimFlight` 之前查的，
   *   等完之后状态可能已经变了（等待期间被 forget / 登出），必须再查一遍；
   * - **响应回来后**：Cloud 已经建了设备，而本地可能已经 shutdown、代际已经
   *   被 +1、或者登录账户已经换了。这时**绝不能**把 `pendingRegistration`
   *   建起来（§二.5「迟到的注册响应不能重新建立已取消的 pending」），
   *   而要按**发起时的用户身份**去撤销那台设备（§二.6 / §二.7）。
   */
  const runRegister = async (userId: string): Promise<RemoteRegistrationTicket> => {
    const reg = registrar
    if (!reg) throw new Error('device registration is not wired to Cloud yet')

    const recheck = (): void => {
      if (shuttingDown) throw new Error('remote service is stopping')
      if (pendingRegistration) {
        throw new Error('a device pairing is already in progress; confirm or cancel it first')
      }
      if (deviceId !== null) throw new Error('this device is already paired; forget it before pairing again')
      if (deps.currentUserId() !== userId) throw new Error('sign in before registering a device')
    }

    recheck()
    // 让上一轮残留的领取先落定，避免旧注册的收尾去改动新注册的状态。
    if (claimFlight) await claimFlight.catch(() => undefined)
    recheck()

    // 新密钥只存在内存里，领取成功后才会连 device_token 一起加密落盘。
    const { privateKey: newKey, publicKey } = generateDeviceKeyPair()
    const deviceName = deps.deviceName ?? hostname()

    // **代际快照必须在发请求这一刻拍**：之后任何一次取消（统一收口在
    // `cancelRegistration`）都会让下面的比对失败。
    const epoch = pairingEpoch
    const result = await reg.register({
      name: deviceName,
      platform: process.platform,
      publicKey: encodeRawPublicKey(publicKey),
      appVersion: deps.clientVersion ?? safeAppVersion()
    })
    if (!result.ok) throw new Error(`device registration failed: ${result.reason}`)

    // ---- 响应回来后的复核（§二.4）----
    const identityChanged = deps.currentUserId() !== userId
    const invalidated =
      shuttingDown || pairingEpoch !== epoch || pendingRegistration !== null || deviceId !== null

    if (identityChanged || invalidated) {
      // Cloud 上已经有一台设备了。撤销只在**身份没变**时才做：拿新账户的
      // Bearer 去撤旧账户的设备既不可能成功，也不该被算成「已清理」（§二.7）。
      const revoked = identityChanged ? false : await revokeDevice({ deviceId: result.deviceId, userId })
      if (!revoked) {
        noteCleanupPending(
          identityChanged
            ? 'the registration was interrupted by an account change'
            : 'the registration was interrupted before it finished'
        )
      }
      log(
        `[remote] late registration response discarded (revoked=${revoked ? 'yes' : 'no'}, ` +
          `identityChanged=${identityChanged ? 'yes' : 'no'})`
      )
      throw new Error(
        identityChanged
          ? 'device registration was interrupted and the account changed; remove the pending device from the cloud device list'
          : revoked
            ? 'device registration was interrupted; the cloud device was revoked'
            : 'device registration was interrupted; the cloud device could not be revoked'
      )
    }

    pendingRegistration = {
      deviceId: result.deviceId,
      claimSecret: result.claimSecret,
      privateKey: newKey,
      userId,
      expiresAt: result.expiresAt,
      confirmCode: result.confirmCode,
      deviceName,
      platform: process.platform,
      accountLabel: deps.currentUserLabel ? deps.currentUserLabel() : null,
      cancelled: false,
      timer: null
    }
    setPairingPhase('awaiting_confirm')
    log('[remote] registration pending; waiting for the user to confirm')
    publish()
    // 轮询仍然保留：用户也可能在别处（以后的网页/手机端）确认，而 Desktop
    // 只负责把「确认已经生效」这件事收敛成凭据。本地点确认会更快一步。
    scheduleClaimPoll()
    return {
      deviceId: result.deviceId,
      deviceName,
      platform: process.platform,
      confirmCode: result.confirmCode,
      expiresAt: result.expiresAt,
      accountLabel: deps.currentUserLabel ? deps.currentUserLabel() : null
    }
  }

  // MARK: - 生命周期

  // MARK: - ACK Outbox（P2-B2B-5.6）

  /**
   * P2-B2B-5.6.3：ACK 出站的**生命周期授权**（唯一权威）。
   *
   * 5.6.2 用一个 `ackSuspended` 布尔值挡住了睡眠，但其余暂停只存在 Worker
   * 内部的 `paused` 标志里，而那个标志是可被 `resumeAck()` 清掉的——`resumeAck()`
   * 又曾经被公开的 `drainAckOutbox()` 调用。结果是：一次普通 IPC drain，
   * 只要此刻 `canConnect()` 恰好为真，就能把「登出进行中」的暂停重新打开。
   *
   * 现在把「是否允许出站」从 Worker 内部搬到这里，作为唯一权威。
   *
   * P2-B2B-5.6.4：从「单个 hold」改成**原因集合**。
   *
   * 5.6.3 只存一个 `ackHold`，后到的暂停会覆盖前一个的 **reason**，而
   * `release` 还留着 explicit。后果是所有权丢失：`contract_revoked` 被
   * `reconcile_gate` 覆盖之后，`releaseAckHold('contract_revoked')` 再也匹配
   * 不上——用户重新确认契约也解不开，Worker 可能永久停摆。
   *
   * 现在每个原因各自占一条，互不覆盖；`ackRunning()` 要求集合为空。
   * 写权限只有三处：`stopAck()` 添加、`releaseAckHold()` 精确删除、
   * `handleHelloOk()` 批量删除 handshake 类。`drainAckOutbox()` 只读不写。
   */
  type AckHold = {
    reason: string
    /**
     * `handshake`：下一次**有效**的 `hello_ok` 可以解除。
     * `explicit`：握手也不解除，只能由对应的生命周期动作显式清。
     */
    release: 'handshake' | 'explicit'
  }

  /**
   * 只有这四种暂停不接受「握手成功」作为解除理由。
   *
   * 判据不是「严重程度」，而是**握手成功能否证明该恢复**：
   *
   * - `sign_out_pending`：登出还没收敛，期间任何握手都属于即将被拆掉的那一代；
   * - `signed_out`：用户已不在登录态，握手成功不代表他愿意让 ACK 出站；
   * - `contract_revoked`：用户撤回了写入同意，连接正常 ≠ 同意恢复写入；
   * - `shutdown`：进程正在退出。
   *
   * 其余原因（`no_user` / `no_credentials` / `blocked` / `origin_mismatch` /
   * `device_revoked` / `reauth_required` / `gate_disabled`）本身就写在
   * `canConnect()` 里：它们存在时握手根本不可能成功，所以 `handshake` 策略
   * 等于「先修好门禁，再连上」。这是自洽，不是放水。
   */
  const EXPLICIT_ACK_HOLDS = new Set<string>([
    'sign_out_pending',
    'signed_out',
    'contract_revoked',
    'shutdown'
  ])

  /**
   * 当前生效的暂停原因，以 `reason` 为键。
   *
   * 用 Map 而不是 Set：`release` 是每个原因自己的属性，不是因为「集合里
   * 有 explicit 所以全都 explicit」。同一 reason 重复 stop 是幂等的（覆盖
   * 自己那一格），不影响其他格。
   */
  const ackHolds = new Map<string, AckHold>()

  /** 当前是否允许 ACK 出站。`drainAckOutbox()` 与 `shouldSend()` 共用这一个判据。 */
  const ackRunning = (): boolean => ackHolds.size === 0

  /** 只读快照：诊断与测试断言用。返回新数组 + 新对象，外部改不到内部。 */
  const ackHoldSnapshot = (): AckHold[] =>
    [...ackHolds.values()].map((hold) => ({ reason: hold.reason, release: hold.release }))

  /** 日志用的紧凑描述：`contract_revoked(explicit),reconcile_gate(handshake)` 或 `none`。 */
  const describeHolds = (): string =>
    ackHolds.size === 0
      ? 'none'
      : [...ackHolds.values()].map((hold) => `${hold.reason}(${hold.release})`).join(',')

  /**
   * Lease 完成确认的发送器。
   *
   * 只走 HTTPS，与 WSS 是否在线无关；凭据每次从内存里的 `deviceToken` 取，
   * **绝不落库**。没有凭据时返回 retry，待办保留，等身份恢复。
   */
  const ackOutbox = createAckOutboxWorker({
    db: deps.db,
    now: () => Date.now(),
    log,
    // 每一条发送前都重新过门禁：账户切换 / origin 变更 / 开关关闭 / 凭据失效
    // 都可能发生在两条之间。返回 false 时 Worker 立即停手且不改任何行。
    // P2-B2B-5.6.3：两道判据缺一不可。
    //
    // `canConnect()` 回答「现在允不允许连接」；`ackRunning()` 回答「生命周期
    // 允不允许出站」。后者握在 `ackHold` 里，只有 `stopAck()` 设值、只有
    // 握手成功或对应生命周期动作清值——任何 IPC 调用都碰不到它。
    shouldSend: () => ackRunning() && canConnect().ok,
    send: async (item, signal) => {
      // 第二道检查：`shouldSend` 通过之后到这里仍可能被并发收紧。
      const gate = canConnect()
      if (!gate.ok) {
        return {
          kind: 'retry',
          reason: `gate_${gate.code}`,
          httpStatus: null,
          retryAfterMs: 30_000
        }
      }
      if (!ackRunning()) {
        // shouldSend 通过之后被并发收紧（例如刚好停发）。按「未完成的尝试」
        // 处理：不改行，等授权恢复后重发。
        return {
          kind: 'retry',
          reason: `ack_hold_${[...ackHolds.keys()].join('+')}`,
          httpStatus: null,
          retryAfterMs: 30_000
        }
      }
      const origin = deps.cloudOrigin ?? ''
      if (!origin || !deviceToken) {
        return { kind: 'retry', reason: 'no_credentials', httpStatus: null }
      }
      const client = createLeaseClient(origin.replace(/\/$/, ''), () => deviceToken)
      return await client.completeById(
        item.leaseId,
        item.proposalId,
        item.result,
        item.operationStatus,
        signal
      )
    }
  })

  /**
   * 在线期间的后台清扫。30s 一次；每行自己的 `next_attempt_at` 决定是否真的
   * 发送，所以这个定时器只是「闹钟」，不是重试频率。
   */
  const ACK_SWEEP_INTERVAL_MS = 30_000
  let ackSweepTimer: ReturnType<typeof setInterval> | null = null
  const startAckSweep = (): void => {
    if (ackSweepTimer) return
    ackSweepTimer = setInterval(() => {
      void ackOutbox.drainOnce()
    }, ACK_SWEEP_INTERVAL_MS)
    // 后台定时器不应阻止进程退出。
    ackSweepTimer.unref?.()
  }
  const stopAckSweep = (): void => {
    if (!ackSweepTimer) return
    clearInterval(ackSweepTimer)
    ackSweepTimer = null
  }


  /**
   * 收紧 ACK 出站：登记暂停原因 + 停闹钟 + 暂停 Worker + 中止在途请求。
   *
   * 所有「本地必须收敛到零出站」的路径都走这一个函数——账户不匹配、
   * origin 不匹配、凭据不可用、安全阻断、用户关闭、登出、忘记设备、
   * 撤回确认、系统睡眠、退出。**不改 Outbox 行**：这些待办等授权恢复后继续。
   *
   * 它与 5.6.2 的关键差异：**暂停原因本身被记下来了**，而不只是把 Worker
   * 的 `paused` 翻成 true。原因决定「谁能解除」，这件事必须由生命周期说了算，
   * 不能由「此刻 `canConnect()` 恰好为真」说了算。
   */
  const stopAck = (reason: string): void => {
    const next: AckHold['release'] = EXPLICIT_ACK_HOLDS.has(reason) ? 'explicit' : 'handshake'
    // **release 只升不降**。
    //
    // 反例说明为什么必须这样：`prepareForSignOut()` 登记了 `sign_out_pending`
    // （explicit），登出进行中 `reconcile()` 恰好发现 `currentUserId === null`
    // 又登记了 `signed_out`——这两个都是 explicit，没问题。但如果它登记的是
    // `no_user`（handshake），一次覆盖就会把「登出进行中」降级成「握手即可
    // 解除」，于是轮换自己那次重连的 `hello_ok` 就能把暂停打开。
    //
    // 因此：已经 explicit 的暂停，后续任何原因都不能把它变成 handshake。
    // 反向（handshake → explicit）允许，那是收紧。
    //
    // P2-B2B-5.6.4：只读写**自己那一格**。别的 reason 一字不动——它们各自
    // 等着自己的解除动作。
    const existing = ackHolds.get(reason)
    const release: AckHold['release'] = existing?.release === 'explicit' ? 'explicit' : next
    ackHolds.set(reason, { reason, release })
    stopAckSweep()
    ackOutbox.pause()
    log(`[ack-outbox] stopped (${reason}, release=${release}); holds=${describeHolds()}`)
  }

  /**
   * 显式解除一个**指定原因**的暂停。
   *
   * 只在当前 hold 的 reason 完全匹配时才清——「登录回来」的代码不会顺手
   * 把 `contract_revoked` 或 `forgotten` 一起清了。不匹配返回 false 且无副作用。
   *
   * 注意它**不** `resumeAck()`：授权与执行是两道闸。清掉 hold 之后 Worker
   * 仍然是暂停的，要等下一次有效 `hello_ok` 才真正恢复发送。
   */
  const releaseAckHold = (reason: string): boolean => {
    // `Map.delete` 返回「键原本存在」。这正是「精确匹配」的实现：不做前缀、
    // 不做包含、不做大小写归一——`releaseAckHold('signed_out')` 碰不到
    // `sign_out_pending`，也碰不到 `contract_revoked`。
    if (!ackHolds.delete(reason)) return false
    log(`[ack-outbox] hold released (${reason}); holds=${describeHolds()}`)
    return true
  }

  /**
   * 原子换手：先建立新 hold，再解除旧 hold。
   *
   * 顺序不能反。先删后加会存在一个「两者都不在」的瞬时状态——那一刻若恰好
   * 有 drain 或 sweep 在跑，`ackRunning()` 就为 true，积压的 ACK 会出去。
   * 先加后删则始终至少有一个 hold 在，任何时刻观察到的都是「暂停中」。
   *
   * `from` 不存在时退化为纯 `stopAck(to)`：宁可多加一个约束，也不能因为
   * 「没找到旧原因」就让状态变成无约束。
   */
  const transitionAckHold = (from: string, to: string): void => {
    if (!ackHolds.has(from)) {
      stopAck(to)
      return
    }
    stopAck(to)
    releaseAckHold(from)
  }

  /**
   * 恢复 Worker 的执行。**调用权限只有两处**：
   *
   * | 调用点 | 何时 | 前置条件 |
   * |---|---|---|
   * | `start()` | 新进程启动 | `ackHolds` 恒为空（进程内状态不继承），且启动门禁通过 |
   * | `handleHelloOk()` | 连接建立成功 | 清掉 handshake holds 之后集合**恰好为空**，且 `canConnect().ok` |
   *
   * 不在此表内的任何地方（含 `drainAckOutbox()`）都无权调用。
   */
  const resumeAck = (): void => {
    ackOutbox.resume()
    log('[ack-outbox] resumed')
  }

  const serviceApi: RemoteService = {
    async start() {
      if (started) return
      started = true
      dbReady = true
      servicesReady = true

      transport = createLinkTransport(
        {
          onOpen: () => {
            log('[remote] socket open')
            const pending = pendingHello
            // 代际不符 = 这是上一次尝试的回调，绝不能给新 socket 发帧。
            if (!pending || pending.attempt !== connectGeneration) return
            transition(link, 'handshaking')
            const sent = transport?.send(pending.frame) ?? false
            if (!sent) {
              log('[remote] failed to send hello')
              transport?.close(4001, 'hello send failed')
              return
            }
            link.reportedServiceable = pending.serviceable
            armHandshakeDeadline(pending.attempt)
          },
          onFrame: handleFrame,
          onClose: handleClose,
          onError: (message) => {
            // 保留**最近一次**连接错误：这是设置页 `lastError` 的唯一来源，
            // 也是 R1 排障时区分「没连」与「连了被拒」的客户端侧证据。
            link.lastError = message
            log(`[remote] socket error: ${message}`)
            // 必须 publish：`onClose` 之后虽然会再 publish 一次，但「构造
            // 成功、握手前出错」这类路径不一定走到它——不发的话渲染进程
            // 会一直显示上一次的旧状态。
            publish()
          },
          onOversizedFrame: (bytes) => {
            // 协议 §2.2：单帧超过上限 → close 4009。不解析、不回显内容。
            log(`[remote] dropping an oversized frame (${bytes} bytes)`)
            dropConnection(4009, 'frame too large')
          }
        },
        deps.webSocketFactory
      )

      // 读凭据（开关 off 时也要读：状态页要显示绑定情况，但不建连）。
      const loaded = await store.load()
      if (loaded.status === 'ok') {
        deviceId = loaded.identity.deviceId
        boundUserId = loaded.identity.boundUserId
        deviceToken = loaded.identity.deviceToken
        privateKey = loaded.identity.privateKey
        deviceOrigin = loaded.identity.cloudOrigin
        tokenExpiresAt = loaded.identity.tokenExpiresAt
        // Origin 绑定校验：不匹配就 blocked + 要求重新配对。
        if (!sameCloudOrigin(configuredOrigin, loaded.identity.cloudOrigin)) {
          needsReauth = true
          transition(link, 'blocked', 'cloud origin mismatch')
          log('[remote] saved device belongs to another cloud origin')
        }
      } else if (loaded.status === 'failed') {
        needsReauth = true
        link.lastError = `device credentials ${loaded.reason}`
        log(`[remote] device credentials unusable: ${loaded.reason}`)
      } else if (loaded.status === 'unavailable') {
        link.lastError = 'secure storage unavailable'
        log('[remote] secure storage unavailable; remote stays off')
      }

      // 启动安全检查：不依赖 Renderer，不依赖用户打开设置页。
      // 全部收敛到 canConnect()，避免「开关 off 时提前 return 跳过用户校验」
      // 这类分支顺序造成的绕过。
      const gate = canConnect()
      if (!gate.ok) {
        applyGateFailure(gate.code)
        return
      }
      // P2-B2B-5.6：启动扫描。身份可用且用户允许远程访问时才尝试——
      // 网络不通就失败保留，等 WSS 在线时再补。
      //
      // P2-B2B-5.6.4-Final：`ackHolds` 在新进程里恒为空，但**不能只靠这个
      // 事实**。`start()` 之前已经有 IPC 可调的生命周期方法（`suspend()` 是
      // 唯一不改 `canConnect()` 的一个），它们会把 hold 写进同一个实例。
      // 少了这一道，那种顺序会让启动扫描把 `suspended` 直接踩掉。
      if (ackRunning()) {
        resumeAck()
        void ackOutbox.drainOnce()
      } else {
        log(`[ack-outbox] start skipped sending; holds=${describeHolds()}`)
      }
      await connect()
    },

    async stop() {
      if (shuttingDown) return
      shuttingDown = true
      abortAttempt()
      // **先失效再等待**（R5-R3.4.2 §三）：shutdown 之后迟到的注册/领取响应
      // 不得重建任何状态，而它们的收尾会自己把 Cloud 上那台设备撤掉。
      // `before-quit` 有 3s 总超时兜底，所以这里等多久都不会卡住退出。
      await invalidateAndDrainPairing('shutdown')
      clearTimers()
      clearRotationTimer()
      stopAck('shutdown')
      resetConnectionState()
      transport?.close(1000, 'shutdown')
      transport = null
      transition(link, 'idle')
      publish()
    },

    /**
     * 手动触发一次投递。**没有任何恢复权限。**
     *
     * 5.6.3 之前这里写的是 `if (canConnect().ok) resumeAck()`——一次 IPC 调用
     * 就能把「登出进行中」「已撤回确认」「设备已遗忘」这些生命周期暂停重新
     * 打开，只要此刻身份门禁恰好还是通的。现在它只驱动**已经获准运行**的
     * Worker：授权由 `ackHolds` 单独持有，而这里只读不写。
     */
    async drainAckOutbox() {
      if (!ackRunning()) {
        log(`[ack-outbox] drain skipped: held by ${describeHolds()}`)
        return
      }
      await ackOutbox.drainOnce()
    },

    async remoteWriteControl() {
      return await fetchRemoteWriteControl(deps.cloudOrigin ?? '', deviceToken)
    },

    writeContractState() {
      return contractState()
    },

    acceptWriteContract() {
      const userId = deps.currentUserId()
      // 没有登录账户，或设备绑在另一个账户上：都不建立确认。
      // 前者是「还没有可以绑定的主体」，后者是安全事件——确认不能跨账户继承。
      if (userId === null) return contractState()
      if (boundUserId !== null && boundUserId !== userId) return contractState()
      const previous = localState
      localState = {
        ...localState,
        writeContract: {
          version: REMOTE_WRITE_CONTRACT_VERSION,
          acceptedAtMs: Date.now(),
          userId
        }
      }
      // 直接写 state.json，不复用 `persistAccessSwitch('enable')`：
      // 那条路径在失败时会把 `switchPersistProblem` 标成 `enable_failed`，
      // 而这个动作并不是「开启开关」——界面会错误地报告「开关保存失败」。
      try {
        writeRemoteState(paths, localState)
        stateProblem = 'none'
        switchPersistProblem = 'none'
      } catch {
        // 落盘失败 ⇒ 这次确认在重启后不成立。内存也回滚，避免出现
        // 「本次运行可以开启、重启后又要求确认」的分裂。
        localState = previous
        log('[remote] failed to persist the remote write contract acknowledgement')
        publish()
        return contractState()
      }
      // 重新接受同一版本的契约：解除「撤回」造成的暂停。
      //
      // 只清 `contract_revoked` 这一个原因，且**不** resume Worker——真正恢复
      // 发送仍要等 enable 之后的下一次 `hello_ok`。两道闸各自独立。
      releaseAckHold('contract_revoked')
      publish()
      return contractState()
    },

    revokeWriteContract() {
      // P2-B2B-5.6.2（P0-4）：撤回确认的第一件事就是停 ACK。
      //
      // 「我不再接受这套撤销限制」意味着从这一刻起不该再有写入侧的荣誉：
      // 在途的那条 ACK 就算已经抵达 Cloud 也撤不回来，但**本地**不能继续
      // 用这份已经失效的同意往下发。待办行原样保留（含 attempts 与
      // next_attempt_at），重新启用时必须重新走 5.5A 的确认流程。
      stopAck('contract_revoked')
      // 先收紧内存再落盘：即使写盘失败，本次运行也已经不再满足确认条件。
      localState = { ...localState, writeContract: null }
      addPause('user')
      persistStop()
      publish()
      return contractState()
    },

    async confirmWriteWithLease(proposalId: string): Promise<RemoteWriteDecision> {
      const writer = deps.remoteWrite
      if (!writer) {
        return { kind: 'refused', proposalId, code: 'LEASE_REQUIRED', message: 'remote write is unavailable' }
      }
      // Grant epoch 权威值来自当前已安装的授权快照（不是客户端自报）。
      writer.setGrantEpochSource((grantId) => {
        for (const grant of grants.grants.values()) {
          if (grant.grantId === grantId) return grant.epoch
        }
        return -1
      })
      writer.setLeaseDeviceId(deviceId)
      const context = writer.getLeaseContext(proposalId)
      if (!context) return writer.confirm(proposalId)
      const origin = deps.cloudOrigin ?? ''
      if (!origin || !deviceToken) return writer.confirm(proposalId) // 无 Lease → fail-closed
      const client = createLeaseClient(origin, () => deviceToken)
      const acquired = await client.acquire(context)
      if (!acquired.ok) return writer.confirm(proposalId) // LEASE_REQUIRED，绝不降级执行
      const decision = writer.confirm(proposalId, acquired.lease)
      const completed =
        decision.kind === 'executed' || decision.kind === 'replayed' || decision.kind === 'already_applied'
      if (completed) {
        // P2-B2B-5.6：完成确认不再「发出去就不管」。
        //
        // 业务事务里已经写入了 outbox 行；这里只是**立即尝试**一次投递，
        // 失败也有持久待办兜底。刻意不 await：业务已经 COMMIT，IPC 的
        // 返回不该被网络往返拖住（旧实现是 void 火忘，丢失后无人知晓）。
        void ackOutbox.drainOnce()
      } else {
        // aborted 没有业务提交，不需要持久化：租约到期会自行收敛。
        void client.complete(acquired.lease, 'aborted', decision.kind)
      }
      return decision
    },

    status: service,

    diagnose(): RemoteDiagnosis {
      const snapshot = cache.snapshot()
      return {
        ...service(),
        socketOpen: transport?.isOpen() ?? false,
        inflight: snapshot.inflight,
        cacheEntries: snapshot.entries,
        cacheBytes: snapshot.bytes,
        lastCloseCode: link.lastCloseCode,
        lastCloseReason: link.lastCloseReason,
        // P2-B2B-5.6.4：为什么 ACK 不发，必须在诊断面可见。
        // 只读副本：调用方拿到的是新数组 + 新对象，改不到内部集合。
        ackHolds: ackHoldSnapshot()
      }
    },

    async enable() {
      // **先过身份门禁，再落盘**。
      //
      // 反过来的话（先写 enabled=true 再让 connect() 发现用户不匹配）会留下一个
      // 窗口：并发的第二次 enable() 把 enabled 又写成 true，而 enterBlocked 已经
      // 跑完，最终状态是「开着 + blocked」。测试抓到了这个序列。
      const gate = identityGate()
      if (!gate.ok) {
        applyGateFailure(gate.code)
        return service()
      }
      // P2-B2B-5.5A：没确认当前版本的撤销限制就不允许启用。
      //
      // 放在**落盘之前**：这里如果先写 autoConnect=true 再拒绝，界面会显示
      // 开关已开、实际不建连，重启后还保持这个状态——那是比「明确拒绝」
      // 更糟的半开态。拒绝路径不改任何持久化字段。
      if (!contractAccepted()) {
        link.lastError =
          'accept the remote write revocation disclosure before enabling remote access'
        publish()
        return service()
      }
      // 显式开启：推进切换代际（在途 disable 的收尾据此让路）。
      accessEpoch += 1
      const previousState = localState
      // 「恢复连接」= 撤回用户主动暂停 + 恢复自动连接意愿。
      // **不清 security**：那需要重新信任，不是点一下按钮。
      localState = { ...localState, autoConnect: true }
      clearPause('user')
      if (!persistAccessSwitch('enable')) {
        // 落盘失败 ⇒ 这次「开启」在重启后不成立。fail-closed：把内存**整体**
        // 回滚到落盘前的状态。不能只写回 `pause=true`——那会把用户原本的
        // autoConnect 一起抹掉，出现「主进程认为开着（下一次连）/ 界面以为关着」
        // 的分裂状态。
        localState = previousState
        link.lastError = 'could not save the remote access switch; remote access stays off'
        publish()
        return service()
      }
      publish()
      // 用户刚明确要求开启远程访问：此时出站是预期行为，可以补做逾期轮换。
      // 放在 connect() **之前**——否则会先用一个即将过期（或已过期）的 token
      // 去握手，白跑一次 4001 并让状态闪一下 blocked。
      if (rotationDue()) {
        await rotateCredentials('enable')
      } else {
        await connect()
      }
      return service()
    },

    async disable() {
      // 先推进代际：从这一刻起，任何在途的旧收尾都不再能改动状态。
      const epoch = ++accessEpoch
      // P2-B2B-5.6：关闭远程访问 = 停止出站，包括 ACK 投递。
      // 待办**不删除**，下次开启或重启后会继续；这里停闹钟并中止在途请求。
      stopAck('gate_disabled')
      // 「关闭」= 用户主动暂停：保留 autoConnect（意愿未撤回），
      // 只加 `user` 原因，不碰 session / security。恢复仍走 enable()。
      addPause('user')
      // 顺序：先落盘（本机立即拒绝新请求），再清缓存（关闭前的数据不能回放），
      // 然后**告诉 Cloud 原因**，最后断连。
      //
      // 为什么不能「直接断」：裸 close 只让 Cloud 知道「掉了」，它会按临时故障
      // 处理（可能保留派发状态、等重连）。显式 `status{false, remote_disabled}`
      // + `bye` 才能让它立刻停止向本机路由。这也是协议 §4.4.1 存在的理由。
      //
      // 落盘失败**不阻止**本次关闭：内存里的开关已经是 false，本机从这一刻起
      // 零出站（fail-closed）。但必须如实告诉界面「重启后可能又开着」。
      if (!persistStop()) {
        link.lastError = 'the switch could not be saved; remote access is off until the app restarts'
      }
      cache.clear()
      resetGrantContext(grants)
      revokedContexts.clear()
      abortAttempt()
      // **同步失效**：用户点了关闭，从这一刻起新的配对操作发不出去。
      cancelRegistration('disabled')
      clearTimers()

      if (transport?.isOpen()) {
        const current = verdict()
        transport.send(
          buildStatusFrame({ serviceable: false, reason: current.reason ?? 'remote_disabled', ts: Date.now() })
        )
        transport.send(
          JSON.stringify({ v: REMOTE_PROTOCOL_VERSION, type: 'bye', ts: Date.now(), reason: 'disabled' })
        )
      }
      transport?.close(1000, 'disabled')
      // 断连之后再等在途的注册/领取收敛：否则 `disable()` 已经返回、界面上
      // 显示「已关闭」，磁盘上却还在写一份凭据。
      await drainPairingFlights()
      // 等待期间用户可能已经重新开启了远程访问：那次 enable 已经建立了新连接，
      // 这里**不能**再把它按回 idle（socket 会一直开着、状态却说没连）。
      if (accessEpoch !== epoch) {
        publish()
        return service()
      }
      link.reportedServiceable = null
      transition(link, 'idle')
      publish()
      return service()
    },

    /**
     * 设备注册（R5-R3.4.2：补上主进程层的单飞）。
     *
     * 三段：
     * 1. **同步守卫**——有 pending / 已有 device / 没登录，直接拒绝。这些是
     *    「状态上就不该开始」的情况，给调用方明确的错误，而不是复用；
     * 2. **单飞**——守卫通过之后如果已经有一次注册在飞（`await` 窗口里），
     *    **复用同一个操作**：两个并发调用拿到同一张 ticket，Cloud 只被请求
     *    一次。以前这里没有锁，两次调用会同时通过守卫、各自建一台设备，
     *    后到的响应把 `pendingRegistration` 覆盖掉（§二.1）；
     * 3. **异步体** `runRegister`——发请求前后各复核一次，迟到的响应按发起时
     *    的身份撤销 Cloud 设备后抛错（§二.4–§二.8）。
     *
     * Renderer 的 `busy` 只是**第一道**提示，不是并发控制：IPC 可以被绕过，
     * 主进程必须自己保证「同一 userData 同一时刻只有一次注册」（§二.10）。
     */
    async register() {
      if (shuttingDown) throw new Error('remote service is stopping')
      if (!registrar) {
        // 诚实失败：Phase 1.1B.1 还没有把注册接到真实 Cloud（缺用户 Bearer 的
        // 合法来源）。伪造一个「已注册」比报错更糟——用户会以为配对完成了。
        throw new Error('device registration is not wired to Cloud yet')
      }
      // ---- 不允许静默顶替（R5-R3.4.1 §9）----
      // 以前这里 `cancelRegistration('superseded')` 会把上一次配对直接扔掉：
      // 确认码还在用户手上、Cloud 上还有一台 pending 设备，而界面已经换成了
      // 新的一台。用户必须先完成当前配对，或明确走「取消 / 忘记设备」。
      if (pendingRegistration) {
        throw new Error('a device pairing is already in progress; confirm or cancel it first')
      }
      // 每个 userData 目录只保存**一份**设备身份：已有 device.json 时再注册
      // 会把可用凭据顶掉（用户会莫名其妙掉线）。必须先「忘记此设备」。
      if (deviceId !== null) {
        throw new Error('this device is already paired; forget it before pairing again')
      }
      const userId = deps.currentUserId()
      if (!userId) throw new Error('sign in before registering a device')

      // ---- 单飞：并发的第二次调用复用同一个操作（只打一次 Cloud）----
      if (registerFlight) return registerFlight

      const flight = runRegister(userId).then(
        (ticket) => {
          registerFlight = null
          return ticket
        },
        (error: unknown) => {
          registerFlight = null
          throw error
        }
      )
      registerFlight = flight
      return flight
    },

    /**
     * 用户点「确认信任这台设备」。
     *
     * **单飞**：两次并发调用复用同一个结果。第二个调用若各走各的，会在第一次
     * 已经领完之后**再领一次**——一次性领取拿到 409，失败路径随即把刚配好的
     * 设备撤销掉。
     *
     * `ok: true` 的唯一条件是 `device_token` 已经写进安全存储（见 `runConfirm`）。
     */
    async confirmRegistration() {
      if (confirmFlight) return confirmFlight
      const flight = runConfirm().then(
        (value) => {
          confirmFlight = null
          return value
        },
        (error: unknown) => {
          confirmFlight = null
          throw error
        }
      )
      confirmFlight = flight
      return flight
    },

    /**
     * 用户点「取消本次配对」。
     *
     * 本地一定清干净（停轮询、抹 claim_secret、清 pending）。云端撤销是尽力
     * 而为：撤不成也要如实告诉界面 `revoked: false`——那台设备会停在 pending
     * 直到 `expiresAt` 被服务端清扫，而不是「从未存在过」。
     *
     * **必须等在途的领取落定再返回**：领取可能正在 safeStorage 里加密写入，
     * 不等它就报「已取消」，界面会先说取消、几百毫秒后磁盘上又冒出一份凭据。
     * 等到之后由 `discardSavedCredential` 把那次写入撤掉（代际号 +1 再删）。
     */
    async cancelRegistrationNow() {
      const pending = pendingRegistration
      if (!pending) return { revoked: true, status: publish() }

      // 记住**发起配对时的身份**：撤销必须以它为准（§二.7 不许跨账户）。
      const target = { deviceId: pending.deviceId, userId: pending.userId }
      // 1. 先失效 + 等在途的注册/领取收敛（它会撤掉已经写进去的凭据）。
      await invalidateAndDrainPairing('user cancelled')
      // 2. 再撤销云端那台 pending 设备。身份已经变了时 `revokeDevice` 不发
      //    请求、返回 false——绝不能拿新账户的 Bearer 去撤旧账户的设备，
      //    那会被 404 误判成「已撤销」。
      const revoked = await revokeDevice(target)
      if (!revoked) noteCleanupPending('the pending device could not be revoked')
      return { revoked, status: publish() }
    },

    async forget() {
      // P2-B2B-5.6.2（P0-3）：停 ACK 必须在**改动设备凭据之前**。
      //
      // `forget()` 之后 `deviceToken` 会变成 null，但已经进到 fetch 里的那条
      // 请求仍然带着旧 token 在飞；如果等到 `store.forget()` 之后才停，中间
      // 这段窗口足以让批次里剩下的行带着「这台已经不存在的设备」的凭据出站。
      // 放在函数第一行，窗口为零。
      stopAck('forgotten')
      // 顺序：先停路由（关开关）→ 清缓存/上下文 → **等在途配对收敛** →
      // 代际号 +1 并删凭据。
      accessEpoch += 1
      // 忘记设备必须**清掉连接意愿**：否则下一次配对的另一台设备会直接继承
      // 「上一台设备被允许自动连接」的状态。
      localState = { ...localState, autoConnect: false, pauseReasons: [] }
      persistStop()
      cache.clear()
      resetGrantContext(grants)
      revokedContexts.clear()
      abortAttempt()
      // 同步失效：从这一刻起新的注册/领取发不出去。
      cancelRegistration('forget')
      clearTimers()
      transport?.close(1000, 'forget')
      // 再等在途的注册/领取落定：它们的收尾会把「迟到的凭据」删掉并撤销
      // Cloud 设备。**必须排在 `store.forget()` 之前**——否则代际号先 +1，
      // 在途的 save 会拿到 stale-generation 直接放弃，我们就看不见它原本
      // 要写的那份凭据是否需要撤销。
      await drainPairingFlights()
      const result = await store.forget()
      deviceId = null
      boundUserId = null
      deviceToken = null
      privateKey = null
      deviceOrigin = null
      needsReauth = false
      if (link.state !== 'idle') transition(link, 'idle')
      if (!result.ok) link.lastError = `forget failed: ${result.reason}`
      publish()
      return service()
    },

    async unbind() {
      // 解绑 = 忘记设备 + 清 needsReauth。设备身份不能跨用户复用。
      return serviceApi.forget()
    },

    async prepareForSignOut() {
      // P2-B2B-5.6.2（P0-1）：**入口第一件事**是停 ACK，早于下面那次 await。
      //
      // P2-B2B-5.6.3（P0-2）：这里登记的是 `sign_out_pending` 而不是泛泛的
      // 「停一下」——它是一个**有名字、有释放策略**的状态：
      //
      // - `release = 'explicit'`，所以下面 `await rotation.promise` 期间如果
      //   轮换自己重连成功并收到 `hello_ok`，那个握手**不能**解除暂停；
      // - 它只描述「登出进行中」，与「已经登出（`signed_out`）」是两个状态，
      //   后者要等本函数跑完才登记。
      //
      // 停止与轮换互不依赖：停止只动 ACK 的发送循环，不碰凭据与一次性 token。
      stopAck('sign_out_pending')
      // 轮换可能正卡在 HTTP 上。**等它落定**再让账户侧清凭据：
      // 中途放手会让新 token（Cloud 已下发、只出现一次）永久丢失，
      // 而这台设备下次启动就会带着已作废的旧 token 撞 401。
      if (rotation) {
        await rotation.promise.catch(() => undefined)
      }
      // **必须在账户凭据清除之前调用**：那时 device_token 仍然有效。
      accessEpoch += 1
      // 登出前先加 `session`：这是**会话中断**，不是安全事件，也不是用户选择。
      // 同账号重新登录后由 reconcile() 自动移除；user / security 原样保留。
      addPause('session')
      persistStop()
      // 1. 本地立即拒绝新请求（connectIntent() 已为 false）
      // 2. 停止重连与在途尝试
      abortAttempt()
      cancelRegistration('sign out')
      // **必须在账户凭据被清掉之前等完**（R5-R3.4.2 §三）：`prepareForSignOut`
      // 之后 `accessToken()` 就不可用了，那时任何撤销都会失败，Cloud 上那台
      // 设备会变成永久孤儿——而它是这台电脑自己造出来的。
      await drainPairingFlights()
      clearTimers()
      // 3. 尽力告知 Cloud 并断开
      if (transport?.isOpen()) {
        transport.send(JSON.stringify({ v: REMOTE_PROTOCOL_VERSION, type: 'bye', ts: Date.now(), reason: 'sign_out' }))
      }
      // 4. 清缓存与上下文（设备凭据按约定保留，用户可再登录后继续用）
      cache.clear()
      resetGrantContext(grants)
      revokedContexts.clear()
      // P2-B2B-3.2：退出登录 = 换账号的前半段。旧账号的待确认提案绝不能留给
      // 新账号去确认（guard 会拒绝，但卡片必须同时消失，原因写库可查）。
      const released = deps.remoteWrite?.invalidateAll('account_changed') ?? []
      if (released.length > 0) {
        log(`[remote] signed out: invalidated ${released.length} pending proposal(s)`)
      }
      writePolicy = UNKNOWN_WRITE_POLICY
      transport?.close(1000, 'sign_out')
      transition(link, 'idle')
      // 过渡态收敛：`sign_out_pending` → `signed_out`。
      //
      // P2-B2B-5.6.4：用原子换手，而不是「先 stop 再 release」。后者中间存在
      // 一个两者都缺席的同步瞬间；虽然单线程下不可观测，但顺序成本为零，
      // 没有理由留这个缝隙。`releaseAckHold` 也只删精确匹配的那一条。
      transitionAckHold('sign_out_pending', 'signed_out')
      publish()
    },

    async reconcile() {
      if (shuttingDown) return

      const currentUserId = deps.currentUserId()

      // 1) 未登录 = **会话中断**，不是安全事件。
      //
      //    旧实现把 `null` 和「另一个用户 ID」混成同一条 user_mismatch，于是每次
      //    正常登出都会进 blocked + needsReauth，同账号再登录也回不来。这里必须
      //    分开：登出只加 `session`，不设 needsReauth，也不动 user / security。
      if (currentUserId === null) {
        // P2-B2B-5.6.2（P0-2）：未登录 = ACK 出站条件不成立。
        //
        // 这里刻意**不看 link 是否 online**：`link.state === 'idle'` 时下面
        // 那段断连分支会被跳过，但 ACK Worker 是独立生命周期，与 WSS 状态
        // 无关——它照样会按 `next_attempt_at` 发 HTTPS 请求。所以停 ACK 是
        // 无条件的第一动作，不挂在任何 `if` 里面。
        //
        // 同账号重新登录后：`reconcile()` 只解除 `session` 并补一次 connect，
        // 新的 ACK 出站要等 `hello_ok`（`resumeAck` 只在 `handleHelloOk` 里
        // 被调用）。**不会**因为「同一个 userId 回来了」就直接续发旧待办。
        stopAck('signed_out')
        addPause('session')
        persistStop()
        if (link.state !== 'idle' && link.state !== 'blocked') {
          abortAttempt()
          clearTimers()
          transport?.close(1000, 'signed out')
          transition(link, 'idle')
        }
        publish()
        return
      }

      // 2) 换账号：这才是安全事件。
      if (boundUserId !== null && currentUserId !== boundUserId) {
        enterBlocked('signed-in user differs from the bound user')
        return
      }

      // 3) 同账号回到登录态：只解除 `session`，user / security 原样保留。
      if (boundUserId !== null && currentUserId === boundUserId && hasPause('session')) {
        clearPause('session')
        // 同账号回到登录态 = 解除 `signed_out` 的唯一入口。
        //
        // 注意这里**只**放行 `signed_out`：`forgotten`、`contract_revoked`、
        // `sign_out_pending` 都匹配不上，所以「登录回来」不会顺手把别的原因
        // 一起清掉。清掉之后 Worker 仍是暂停的，要等下面那次 `connect()` 成功
        // 握手才会真正恢复发送。
        releaseAckHold('signed_out')
        if (!persistAccessSwitch('enable')) {
          link.lastError = 'session resumed, but the connect state could not be saved'
        }
        publish()
      }

      // 能力变化（例如开关刚被别处关掉）：上报即可，不必断。
      if (link.state === 'online') reportStatus()

      const gate = canConnect()
      if (!gate.ok) {
        // P2-B2B-5.6.2：门禁失败 = 不该有 ACK 出站。`stopAck` 幂等，放在
        // 这里让「任何一次 reconcile 判定失败」都不会留下一个还在发信的
        // Worker——包括 `disabled` 但 link 已是 idle 这种旧代码会跳过的情形。
        log(`[ack-outbox] reconcile gate failure: ${gate.code}`)
        // 从「已连上」变成「开关被关掉」时要收敛到 idle，否则会留着一个
        // 谁也不会去关的 socket。但 **blocked 不能碰**：它是需要用户处理的
        // 终态，把它降级成 idle 会让界面看起来「没事了」，而 needsReauth 还是 true。
        const live = link.state === 'online' || link.state === 'draining' || link.state === 'connecting' || link.state === 'handshaking'
        // P2-B2B-5.6.4：同一次门禁失败**只记一条**。
        //
        // 5.6.3 在这里无条件 `stopAck('reconcile_gate')`，然后 disabled 且
        // live 时又走 `applyGateFailure` 记一条 `gate_disabled`——同一件事被
        // 记成两个 hold。多原因并存之后这会污染诊断（看起来像两个独立问题），
        // 也会让 A 组用例无法区分「真的叠了两个原因」与「重复记账」。
        // disabled 一律记 `gate_disabled`——不管 link 是 online 还是 idle。
        // `disable()` 记的就是这个名字，两次 reconcile 之间不会因为「这次
        // link 恰好是 idle」而多出一个同义不同名的 hold。
        if (gate.code === 'disabled') {
          if (live) applyGateFailure(gate.code)
          else stopAck('gate_disabled')
        } else {
          stopAck('reconcile_gate')
        }
        publish()
        return
      }

      // 从「不可服务」恢复到「可服务」且尚未连接时，补一次连接。
      if (link.state === 'idle' || link.state === 'backoff') {
        await connect()
        return
      }
      publish()
    },

    suspend() {
      // P2-B2B-5.6.2（P0-5）：睡眠 = ACK 停发。
      //
      // `stopAck()` 一次做完三件事：登记 `suspended` 原因、停闹钟、abort 在途
      // 请求。它返回之后 `shouldSend()` 必为 false——没有任何时间窗。
      stopAck('suspended')
      // 睡眠：不信任旧 socket。清理上下文，唤醒后重新握手。
      abortAttempt()
      clearTimers()
      resetConnectionState()
      transport?.close(1000, 'suspend')
      if (link.state === 'online' || link.state === 'draining') transition(link, 'backoff')
      publish()
    },

    async resume() {
      // P2-B2B-5.6.2（P0-5）：**这里不调用 `resumeAck()`**。
      //
      // 唤醒后唯一允许恢复 ACK 的时刻是 `handleHelloOk()`：睡眠期间凭据可能
      // 被 Cloud 轮换或撤销、origin 可能被改、账户可能已经切换，任何一条都会
      // 让「用旧 deviceToken 立刻补发」变成跨身份出站。所以 resume 只负责
      // 重新走门禁 + 建连，ACK 的恢复挂在握手成功上。
      //
      // 唤醒后 attempt 归零：睡眠不是故障，不该继承之前的退避档位。
      abortAttempt()
      link.reconnectAttempt = 0
      // 睡眠期间可能整段跨过了轮换窗口（笔记本合盖两周是常态）。
      // 先轮换再连：轮换成功会用新凭据自己重连，失败则走 blocked。
      if (rotationDue()) {
        await rotateCredentials('resume')
        return
      }
      await connect()
    }
  }

  return serviceApi
}

function safeAppVersion(): string {
  try {
    const version = app?.getVersion?.()
    return typeof version === 'string' && version ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function toWebSocketUrl(origin: string): string {
  try {
    const url = new URL(origin)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = '/device-link'
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return origin
  }
}

function describeClose(code: number, reason: string): string {
  const label = CLOSE_LABELS[code]
  const base = label ? `${label} (${code})` : `closed ${code}`
  return reason ? `${base}: ${reason}` : base
}

const CLOSE_LABELS: Record<number, string> = {
  4001: 'device unauthorized',
  4002: 'protocol version unsupported',
  4003: 'device revoked',
  4004: 'handshake rejected',
  4005: 'device suspended',
  4006: 'superseded by another connection',
  4009: 'session ended',
  4010: 'reauth required'
}

export type { InstalledGrant, RemoteLinkState }
