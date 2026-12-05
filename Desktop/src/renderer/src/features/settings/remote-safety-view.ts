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
