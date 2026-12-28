import type { LiveDragKey } from './canvas-live-drag'

/**
 * Batch 5.4：Journey 拖动取消与实体级并发提交保护。
 *
 * 三个独立能力，全部按命名空间 LiveDragKey 隔离，不使用全局锁：
 * - dragSeq：新拖动使同一实体的旧异步回调失效；
 * - suppressCommit：Konva `stopDrag()` 触发的 `dragend` 不得执行正式提交；
 * - 提交队列：仅串行化同一 Placement 实体的 IPC 提交，
 *   不同 Group / Event 完全并行，且一次失败不会阻塞后续提交。
 */
export class JourneyDragGuard {
  private readonly seq = new Map<LiveDragKey, number>()
  private readonly queues = new Map<LiveDragKey, Promise<void>>()
  private readonly suppress = new Set<LiveDragKey>()

  /** 拖动开始：递增该实体序列，返回本次拖动序号。 */
  beginDrag(key: LiveDragKey): number {
    const next = (this.seq.get(key) ?? 0) + 1
    this.seq.set(key, next)
    return next
  }

  currentSeq(key: LiveDragKey): number {
    return this.seq.get(key) ?? 0
  }

  isLatest(key: LiveDragKey, seq: number): boolean {
    return this.currentSeq(key) === seq
  }

  /** 取消前标记：抑制 stopDrag() 引发的 dragend 提交。 */
  suppressCommit(key: LiveDragKey): void {
    this.suppress.add(key)
  }

  consumeSuppressedCommit(key: LiveDragKey): boolean {
    if (!this.suppress.has(key)) return false
    this.suppress.delete(key)
    return true
  }

  clearSuppression(key: LiveDragKey): void {
    this.suppress.delete(key)
  }

  /**
   * 同一实体提交串行化。队尾恒为 resolved Promise，避免某次 reject 永久中断队列；
   * 不同实体各自独立队列，互不等待。
   */
  enqueueCommit<T>(key: LiveDragKey, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const result = previous.then(task)
    const tail = result.then(() => undefined, () => undefined)
    this.queues.set(key, tail)
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key)
    })
    return result
  }

  /** 卸载 / 切画布时清理所有序列与抑制态；进行中的队列任务自然完成但旧回调因 seq 失效。 */
  clearAll(): void {
    this.seq.clear()
    this.queues.clear()
    this.suppress.clear()
  }
}
