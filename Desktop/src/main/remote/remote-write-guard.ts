import type { GrantContextState } from './grant-context'

/**
 * Remote 写入的**真实 Grant Guard**（P2-B2B-2 生产接线）。
 *
 * ## 为什么必须是纯函数
 *
 * 授权判定必须是可穷举验证的纯函数：每一分支对应一条拒绝理由，测试逐条
 * 锁死。remote-service 里的闭包（grants / revokedContexts / boundUserId）
 * 只负责把**当前快照**喂进来，判定逻辑本身不依赖任何可变全局。
 *
 * ## 判定语义（fail-closed）
 *
 * `grantId` 必须能在**当前已安装的 grant 上下文表**里找到映射的 `grant_ctx`，
 * 且该上下文属于当前绑定的 Cloud 用户，且不在撤销集合里。任何一步不成立、
 * 或输入本身不可信（空 grantId、上下文表未就绪），一律 `false`。
 *
 * ### Grant → Client / Device / User 的绑定从哪来
 *
 * - **Client**：grant 行的 `client_id` 在 Cloud 是建表固定的不可变列
 *   （`cloud/src/db/schema.ts:288`，全库无 UPDATE 路径）；Desktop 侧
 *   `InstalledGrant.clientId` 与 proposal 行的 `clientId` 同源（都来自
 *   Cloud 下发的同一份快照），因此「Grant 与 Client 不匹配」在结构上
 *   不可能由本 guard 产生——它由 §propose 落库时同源写入保证。
 * - **Device**：`grants` 表只在**本设备**的连接上安装（`hello_ok` 快照 /
 *   `grant_update` 都走本机 socket），映射到的上下文本就只属于本设备。
 * - **User**：`InstalledGrant.boundUserId` 必须等于当前绑定用户——这是
 *   本函数逐条检查的项（换账号后 `resetGrantContext` 会清空，此检查是
 *   断线残留窗口的兜底）。
 */
export type RemoteWriteGuardInput = {
  /** 要校验的 grant id（来自 proposal 行或已验证的请求上下文，绝不来自客户端参数）。 */
  grantId: string
  /** 当前已安装的 grant 上下文表（remote-service 的引用，非拷贝）。 */
  grants: GrantContextState
  /** 当前绑定的 Cloud 用户 id（未绑定 = null = 全部拒绝）。 */
  boundUserId: string | null
  /** 已撤销的 grant_ctx 集合（remote-service 的引用）。 */
  revokedContexts: ReadonlySet<string>
}

export type RemoteWriteGuardReason =
  /** grantId 本身不可信（空串等）。 */
  | 'invalid_input'
  /** 上下文表未就绪（断线 / 未握手）——**无法确认**授权状态，不是断言已撤销。 */
  | 'context_not_ready'
  /** 没有当前绑定用户。 */
  | 'no_bound_user'
  /** grantId 映射不到任何已安装上下文。 */
  | 'grant_not_installed'
  /** 上下文属于其他 Cloud 用户。 */
  | 'user_mismatch'
  /** grant_ctx 命中撤销集合（真实的撤销证据）。 */
  | 'revoked'

export type RemoteWriteGuardResult =
  | { ok: true }
  | { ok: false; reason: RemoteWriteGuardReason }

/**
 * P2-B2B-5.3C.2：guard 从布尔改为**结构化原因**。
 *
 * 历史问题：布尔 `false` 把「断线导致无法确认」与「确证已撤销」折叠成同一个
 * 拒绝码 GRANT_REVOKED——F1 离线 E2E 里 grant 并未被撤销，却报了
 * 「已撤销」。两者对执行都是拒绝（fail-closed 不变），但对外解释必须区分：
 * `context_not_ready` → `AUTHORIZATION_UNAVAILABLE`（授权状态无法确认），
 * 其余（真实撤销证据）→ `GRANT_REVOKED`。语义不变，**准确性**修正。
 */
export function evaluateRemoteWriteGuard(input: RemoteWriteGuardInput): RemoteWriteGuardResult {
  // 1. grantId 本身必须可信（非空字符串）。
  if (typeof input.grantId !== 'string' || input.grantId.length === 0) {
    return { ok: false, reason: 'invalid_input' }
  }
  // 2. 上下文表必须就绪（未连接 / 断线重置后一律拒绝）。
  if (!input.grants.ready) return { ok: false, reason: 'context_not_ready' }
  // 3. 必须有当前绑定用户。
  if (input.boundUserId === null || input.boundUserId.length === 0) {
    return { ok: false, reason: 'no_bound_user' }
  }

  // 4. grantId → grant_ctx 反查。Cloud 保证同一 grant 同一时刻只有一个
  //    ctx（重装前必先撤销，`forwarder.ts` 的 installGrant 分支）；这里
  //    防御性地要求：**每一条**同 grantId 的上下文都必须同时满足
  //    「属于当前用户 + 未撤销」——任何一条异常即整体拒绝。
  let matched = 0
  for (const grant of input.grants.grants.values()) {
    if (grant.grantId !== input.grantId) continue
    matched++
    if (grant.boundUserId !== input.boundUserId) return { ok: false, reason: 'user_mismatch' }
    if (input.revokedContexts.has(grant.grantCtx)) return { ok: false, reason: 'revoked' }
  }
  // 5. 映射不到 = 授权已不在这台设备上（撤销 / 换账号 / 未重连）→ 拒绝。
  if (matched === 0) return { ok: false, reason: 'grant_not_installed' }
  return { ok: true }
}
