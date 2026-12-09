import type { RemoteStatus } from '@shared/contracts/remote'

/**
 * 「远程访问」设置入口的展示规则（纯函数，供单测钉住）。
 *
 * ## 为什么抽成纯函数
 *
 * 本仓库**没有** renderer 测试设施（无 `@testing-library/react`、无 jsdom，
 * vitest `environment: 'node'`）。渲染条件留在组件里就没法用现有测试体系
 * 钉住，而「入口什么时候必须出现」恰恰是 Phase 2.1 的核心行为：
 * **已开启的远程访问必须始终找得到关闭入口**，不能被 feature flag 悄悄
 * 藏掉。
 *
 * ## 三个概念刻意分开（不要混成一个状态）
 *
 * - feature visibility（本文件的入参 `featureVisible`）：界面入口显不显示；
 * - Remote Access enabled（`status.enabled`）：主进程是否允许建立连接；
 * - Cloud Grant（`status.grants`）：AI 客户端在云端的授权。与入口显示无关，
 *   关掉 Remote Access **不会**撤销 Cloud Grant。
 */

export type RemoteAccessPanelMode = 'full' | 'safety' | 'hidden'

/**
 * 决定设置页渲染哪种远程访问面板：
 *
 * - `full`：产品已开放（`REMOTE_ACCESS_VISIBLE=true`）→ 完整面板；
 * - `safety`：产品隐藏入口，但远程访问已开启（或本会话内开启过）→
 *   只显示「状态 + 关闭入口」的安全面板；
 * - `hidden`：产品隐藏入口且从未开启 → 什么都不渲染（隐藏策略不变）。
 *
 * `seenEnabled` 是本会话内的闩锁：用户在安全面板里点了关闭之后，
 * `enabled` 变 false，但面板要继续显示「已关闭」的真实状态，
 * 而不是点完按钮整个区块瞬间消失（那等于没有确认反馈）。
 */
export function remoteAccessPanelMode(input: {
  featureVisible: boolean
  statusLoaded: boolean
  enabled: boolean
  seenEnabled: boolean
}): RemoteAccessPanelMode {
  if (input.featureVisible) return 'full'
  if (!input.statusLoaded) return 'hidden'
  if (input.enabled || input.seenEnabled) return 'safety'
  return 'hidden'
}

/**
 * 开关落盘失败必须醒目提示（**无论 enabled 与否**）。
 *
 * 这是唯一一种「内存说关了、磁盘说开着」的分裂状态：本次运行已关闭，
 * 但重启后可能恢复为开启。埋在事实列表里用户就永远看不见它。
 * 与连接失败（`shouldHighlightLastError`，只在开着时提示）是两回事，
 * 刻意不共用一个判定。
 */
export function shouldAlertSwitchPersist(
  problem: RemoteStatus['switchPersistProblem']
): boolean {
  return problem !== 'none'
}

/**
 * `state.json` 损坏 / 不可读要给诊断提示：用户看到的是「开关自己关了」，
 * 没有这条提示就不知道是配置出了问题（fail-closed 已经保证不连接）。
 *
 * `missing` 是全新安装的常态，**不是**错误，不提示。
 */
export function shouldAlertStateProblem(
  problem: RemoteStatus['stateProblem']
): boolean {
  return problem === 'corrupt' || problem === 'unreadable'
}

/** 面板上会暴露的操作。 */
export type RemotePanelAction =
  /** 开关行的关闭按钮（`status.enabled ? 'close' : 'enable'` 选中）。 */
  | 'close'
  /** 开关行的开启按钮（safety 下从不出现：开启属于完整功能面）。 */
  | 'enable'
  /** 解除绑定（needsReauth 时的补救动作，会改设备/账户状态）。 */
  | 'unbind'
  /** 配对新设备（含确认 / 取消、待确认卡片、配对提示）。 */
  | 'pair'
  /** 诊断信息。 */
  | 'diagnose'
  /** 忘记此设备。 */
  | 'forget'

/**
 * **模式层**的操作边界：给定模式下某操作是否允许出现在面板上。
 *
 * - `full`：全部允许（完整面板行为不变）；
 * - `safety`：只允许 `close`——safety 面板只做三件事：看状态、看告警、
 *   关闭。开启、配对、诊断、忘记设备、解除绑定都会改变设备 / 授权 /
 *   账户状态，一律不暴露；
 * - `hidden`：面板不渲染，自然全拒。
 *
 * 这只管**模式**边界；每个操作自身的启用条件（`busy`、`deviceId`、
 * `needsReauth`、状态是否已加载）仍由组件判定，两者取与。组件里所有
 * `mode === 'full'` 判定都必须收敛到这里，否则边界会散落成第二套规则。
 */
export function panelActionVisible(input: {
  mode: RemoteAccessPanelMode
  action: RemotePanelAction
}): boolean {
  // hidden：面板整体不渲染，任何操作都无从出现——先拒，避免漏判成
  // 「非 full 就只剩 close」把 close 放出去。
  if (input.mode === 'hidden') return false
  if (input.mode === 'full') return true
  return input.action === 'close'
}

/**
 * 「恢复连接」是否可用（R2K5）。
 *
 * 只有一种情形可以点：设备已配对、未 blocked、未 needsReauth，
 * 且 pauseReasons **恰好只有 `user`**。session / security 一律不放行——
 * 它们必须由主进程的重新登录 / 重新信任流程解除。
 *
 * 这是**展示判据**，不是安全判据：真正的门禁仍在主进程 `connectIntent()` /
 * `identityGate()`；这里只是不让用户点一个注定失败的按钮。
 */
export function canResumeConnection(status: RemoteStatus | null | undefined): boolean {
  if (!status) return false
  if (status.deviceId === null) return false
  if (status.needsReauth) return false
  if (status.linkState === 'blocked') return false
  return status.pauseReasons.length === 1 && status.pauseReasons[0] === 'user'
}

const SCOPE_LABEL_KEYS: Record<string, 'records' | 'tags' | 'coffee' | 'canvas'> = {
  'records:read': 'records',
  'tags:read': 'tags',
  'coffee:read': 'coffee',
  'canvas:read': 'canvas'
}

/**
 * Cloud Grant 的 scope → 用户可读标签（R2K5 Stage D）。
 *
 * 只改展示，不改真实 scope 值、不改 Grant 数据。未知 scope 原样返回，
 * 避免把新 scope 误标成"记录"而误导用户。
 */
export function describeGrantScope(
  scope: string,
  labels: Record<'records' | 'tags' | 'coffee' | 'canvas', string>
): { label: string; known: boolean } {
  const key = SCOPE_LABEL_KEYS[scope]
  return key ? { label: labels[key], known: true } : { label: scope, known: false }
}
