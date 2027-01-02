/**
 * Batch 6.3.3.1：Canvas 跨组件操作协调器（纯 TS 模块，零 React 依赖）。
 *
 * 为同一块画布内的 HUD Undo/Redo、LayoutPlan Confirm 与 Inspector Journey Unpin
 * 提供统一的「单操作 lease」互斥机制。现有 `CanvasLayoutHud` 的 opLockRef 是组件
 * 私有的；后续批次把 HUD 与 Inspector 接到同一个实例上即可共享同一把锁。
 *
 * 职责边界：
 * - 只负责 lease 的获取 / 释放 / 所有权识别 / 订阅通知；
 * - 不负责 React 生命周期、IPC、Undo/Redo 逻辑或任何数据库状态。
 *
 * 存储模型严格按 canvasId 隔离：每块画布同一时刻最多一个有效 lease，
 * 不同画布互不阻塞。Lease 创建后冻结为不可变对象，并且每次成功状态变化都换发
 * 新的对象身份；`snapshot` 直接返回该冻结对象（直到下一次状态变化前引用稳定），
 * 可直接作为 React `useSyncExternalStore` 的快照来源。
 */

export type CanvasOperationKind =
  | 'layout-confirm'
  | 'layout-undo'
  | 'layout-redo'
  | 'journey-unpin-event'
  | 'journey-unpin-journey'

/** 一次已授予的画布操作租约；创建后不可变（运行时 Object.freeze）。 */
export interface CanvasOperationLease {
  readonly id: number
  readonly canvasId: string
  readonly kind: CanvasOperationKind
}

type Listener = () => void

const OPERATION_KINDS: ReadonlySet<string> = new Set<CanvasOperationKind>([
  'layout-confirm',
  'layout-undo',
  'layout-redo',
  'journey-unpin-event',
  'journey-unpin-journey'
])

function isValidCanvasId(canvasId: unknown): canvasId is string {
  return typeof canvasId === 'string' && canvasId.trim().length > 0
}

function isCanvasOperationKind(kind: unknown): kind is CanvasOperationKind {
  return typeof kind === 'string' && OPERATION_KINDS.has(kind)
}

/**
 * 单个 Coordinator 实例内的操作互斥协调器。
 *
 * 不使用模块级单例：实例由画布页面持有并显式传给 HUD / Inspector（便于测试与
 * Canvas 卸载清理），避免隐式全局状态。
 */
export class CanvasOperationCoordinator {
  /** 每个 Canvas 同一时刻最多一个有效 lease。 */
  private readonly leases = new Map<string, CanvasOperationLease>()
  private readonly listeners = new Set<Listener>()
  /** 模块实例内单调递增的 lease 标识；仅用于所有权识别，不是安全 Token。 */
  private nextId = 0
  /**
   * 同步通知进行中的重入守卫：通知尚未结束时，tryAcquire / release 一律拒绝，
   * 保证调用方拿到的 lease 在返回时仍然有效，也杜绝嵌套通知与顺序错乱。
   */
  private isNotifying = false

  /**
   * 尝试为指定画布获取操作 lease。
   *
   * - 该画布已有有效 lease → 返回 null，不改变任何状态、不通知订阅者；
   * - canvasId 无效（非字符串 / 空 / 纯空白）或 kind 非法 → 返回 null（不抛错，
   *   不产生状态）；
   * - 当前正处于同步通知期间（重入）→ 返回 null：不创建 lease、不递增 nextId、
   *   不修改 Map、不触发新的通知（实例级拒绝，其他 Canvas 同样拒绝）；
   * - 成功 → 立即写入 Map，再同步通知订阅者，返回冻结的新 lease。
   */
  tryAcquire(canvasId: string, kind: CanvasOperationKind): CanvasOperationLease | null {
    if (this.isNotifying) return null
    if (!isValidCanvasId(canvasId) || !isCanvasOperationKind(kind)) return null
    if (this.leases.has(canvasId)) return null
    const lease: CanvasOperationLease = Object.freeze({
      id: ++this.nextId,
      canvasId,
      kind
    })
    this.leases.set(canvasId, lease)
    this.notify()
    return lease
  }

  /**
   * 释放 lease。只接受与当前存储中**同一对象身份**的 lease：
   * - 已释放的旧 lease、伪造对象、错误 id / kind / canvasId、其他画布的 lease
   *   一律返回 false 且不影响任何状态；
   * - 当前正处于同步通知期间（重入）→ 返回 false：不删除 lease、不修改 Map、
   *   不触发嵌套通知、不破坏原 lease 身份；
   * - 成功释放后先删除 Map 项，再同步通知订阅者，返回 true。
   */
  release(lease: CanvasOperationLease): boolean {
    if (this.isNotifying) return false
    if (lease === null || typeof lease !== 'object') return false
    const current = this.leases.get(lease.canvasId)
    if (current === undefined || current !== lease) return false
    this.leases.delete(lease.canvasId)
    this.notify()
    return true
  }

  /** 该 lease 是否仍是其画布当前的有效 lease（按对象身份判断，不只看 canvasId）。 */
  owns(lease: CanvasOperationLease): boolean {
    if (lease === null || typeof lease !== 'object') return false
    const current = this.leases.get(lease.canvasId)
    return current !== undefined && current === lease
  }

  /**
   * 读取指定画布当前的有效 lease（无则 null）。
   *
   * 返回的是已冻结的 lease 本身：同一租约存续期间引用稳定（React 外部状态订阅
   * 可直接比较引用），调用方也无法通过修改返回值污染内部状态。
   */
  snapshot(canvasId: string): CanvasOperationLease | null {
    if (!isValidCanvasId(canvasId)) return null
    return this.leases.get(canvasId) ?? null
  }

  /**
   * 订阅状态变化（acquire 成功 / release 成功）。返回幂等的取消订阅函数。
   *
   * 订阅回调是**同步观察者**：通知发生在状态更新之后，回调内可以 snapshot /
   * owns / subscribe / unsubscribe，但不支持通过 tryAcquire / release 重入修改
   * 状态——通知期间 tryAcquire 返回 null、release 返回 false，且不触发额外通知。
   * 需要执行下一项操作的消费者，应在当前通知调用栈结束后再调用 Coordinator。
   *
   * 逐个监听器 try/catch 隔离，并由 finally 复位通知标志：某个订阅者抛出异常
   * 不会回滚已成功的 acquire/release、不会阻止后续订阅者收到通知，也不会让
   * Coordinator 停留在通知中状态。
   */
  subscribe(listener: () => void): () => void {
    if (typeof listener !== 'function') return () => undefined
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    // 防御：通知本身不可重入（进入前 tryAcquire/release 已拒绝），避免嵌套 notify。
    if (this.isNotifying) return
    this.isNotifying = true
    try {
      // 对监听器集合取快照：通知期间的 subscribe/unsubscribe 不影响本轮遍历。
      const snapshot = [...this.listeners]
      for (const listener of snapshot) {
        if (!this.listeners.has(listener)) continue
        try {
          listener()
        } catch {
          // 订阅者异常隔离：状态已提交，不能因监听器失败让调用方误以为操作失败。
        }
      }
    } finally {
      this.isNotifying = false
    }
  }
}
