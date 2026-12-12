import type {
  RemoteWriteControlResult,
  RemoteWriteControlState
} from '@shared/contracts/remote-write'

/**
 * P2-B2B-5.3C.1：控制面状态的**纯视图模型**。
 *
 * 三条不变量，全部由这里的纯函数承担（而不是散在组件里）：
 *
 * 1. **查询失败 ≠ 已关闭**：任何 `ok:false` 都映射到 `unknown`。
 * 2. **旧代数不算新状态**：`generation` 更小的响应当作过期，保留上一份。
 * 3. **未知状态值不算 enabled**：不在三态枚举里的字符串一律 `unknown`。
 *
 * 组件只负责把 `reasonKey` 翻译成文案，不参与判定。
 */

export type ControlView = {
  state: RemoteWriteControlState
  generation: number | null
  outstanding: number | null
  syncedAtMs: number | null
  reasonKey:
    | 'unavailable'
    | 'unauthorized'
    | 'malformed'
    | 'timeout'
    | null
}

export const EMPTY_CONTROL_VIEW: ControlView = {
  state: 'unknown',
  generation: null,
  outstanding: null,
  syncedAtMs: null,
  reasonKey: null
}

export function viewFromResult(result: RemoteWriteControlResult | null | undefined): ControlView {
  if (!result) return { ...EMPTY_CONTROL_VIEW, reasonKey: 'unavailable' }
  if (!result.ok) return { ...EMPTY_CONTROL_VIEW, reasonKey: result.reason }
  const control = result.control
  // 运行时再校验一次：类型只是编译期的，IPC/网络都可能送来不完整数据。
  const known: readonly RemoteWriteControlState[] = ['enabled', 'draining', 'disabled']
  if (
    control.generation === null ||
    control.outstanding === null ||
    !known.includes(control.state)
  ) {
    return { ...EMPTY_CONTROL_VIEW, reasonKey: 'malformed' }
  }
  return {
    state: control.state,
    generation: control.generation,
    outstanding: control.outstanding,
    syncedAtMs: control.syncedAtMs,
    reasonKey: null
  }
}

/**
 * 合并新旧两次读取。
 *
 * - 新结果 `unknown`：保留 `syncedAtMs`（“最后一次成功同步”仍然有意义），
 *   但不保留旧状态——否则断网后界面会一直显示上一次的 DISABLED。
 * - 新结果已知、但 `generation` 比当前小：视为**过期响应**，整份丢弃。
 * - 其它：采用新结果。
 */
export function mergeControlView(prev: ControlView, next: ControlView): ControlView {
  if (next.state === 'unknown') {
    return { ...next, syncedAtMs: next.syncedAtMs ?? prev.syncedAtMs }
  }
  if (
    prev.state !== 'unknown' &&
    prev.generation !== null &&
    next.generation !== null &&
    next.generation < prev.generation
  ) {
    return prev
  }
  return next
}
