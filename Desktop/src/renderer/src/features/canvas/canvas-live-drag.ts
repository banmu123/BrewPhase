import { useSyncExternalStore } from 'react'

/**
 * 拖动中的节点实时世界坐标（内存临时态，绝不落库、不走 IPC）。
 *
 * - `set` 由 CanvasNodeShape 的 onDragMove 高频调用：只写 pending，
 *   并用 requestAnimationFrame 合并成每帧一次快照替换 + 订阅通知，
 *   避免 pointer 事件级别的 React 重渲染。
 * - 订阅方只有 CanvasEdgesLayer（useSyncExternalStore）：拖动时只有
 *   关联线这一层重渲染，Record 卡 / Journey 节点不受影响。
 * - `clear` / `clearAll` 取消 pending RAF：dragend 时先清理再提交
 *   React state，最后一个 rAF 不会用旧坐标覆盖最终位置；组件卸载
 *   由 CanvasPage 的 cleanup 兜底。
 */

export type LiveDragPosition = { x: number; y: number }

type Listener = () => void
type NodeListener = (position: LiveDragPosition | null) => void

/**
 * 帧调度用显式声明而非 DOM lib 全局：本模块经单测导入也会被 node 侧
 * tsconfig 编译（那边没有 DOM 全局类型）。运行时在 Electron renderer
 * 里就是真实 rAF；单测里被 vi.stubGlobal 替换为可控桩。
 */
declare const requestAnimationFrame: (callback: () => void) => number
declare const cancelAnimationFrame: (handle: number) => void

class LiveDragStore {
  /** 最近一次通知出去的快照（不可变：flush 时整体替换）。 */
  private snapshot: ReadonlyMap<string, LiveDragPosition> = new Map()
  /** 本帧待合并的写入。 */
  private pending = new Map<string, LiveDragPosition>()
  private listeners = new Set<Listener>()
  /** 按节点订阅（AI 自动布局过渡用：只有移动中的节点重渲染）。 */
  private nodeListeners = new Map<string, Set<NodeListener>>()
  private frame: number | null = null

  /** 拖动中实时写入（世界坐标 = Konva Group 的 x/y）。 */
  set(nodeId: string, x: number, y: number): void {
    this.pending.set(nodeId, { x, y })
    this.scheduleFlush()
  }

  /** 拖动结束 / 取消：清掉该节点的临时坐标并取消 pending 帧。 */
  clear(nodeId: string): void {
    this.pending.delete(nodeId)
    // 只有当没有其他节点的写入还在 pending 时才取消帧——
    // 否则（多节点过渡 / 并发拖拽）会误伤别人的最后一次 rAF 更新。
    if (this.frame !== null && this.pending.size === 0) {
      cancelAnimationFrame(this.frame)
      this.frame = null
    }
    if (this.snapshot.has(nodeId)) {
      const next = new Map(this.snapshot)
      next.delete(nodeId)
      this.snapshot = next
      this.notify()
      this.notifyNode(nodeId, null)
    }
  }

  /** 组件卸载兜底：清空全部临时坐标。 */
  clearAll(): void {
    this.cancelFlush()
    this.pending.clear()
    const cleared = [...this.snapshot.keys()]
    if (this.snapshot.size > 0) {
      this.snapshot = new Map()
      this.notify()
      for (const nodeId of cleared) this.notifyNode(nodeId, null)
    }
  }

  /** useSyncExternalStore 的快照：引用稳定，flush 时才换新 Map。 */
  getSnapshot = (): ReadonlyMap<string, LiveDragPosition> => {
    return this.snapshot
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 单节点的临时坐标快照：引用只在写入/清除该节点时更换。 */
  getNodeSnapshot = (nodeId: string): LiveDragPosition | null => {
    return this.snapshot.get(nodeId) ?? null
  }

  /** 按节点订阅：只在该节点的坐标变化时通知（布局过渡的局部更新通道）。 */
  subscribeNode = (nodeId: string, listener: NodeListener): (() => void) => {
    let set = this.nodeListeners.get(nodeId)
    if (!set) {
      set = new Set()
      this.nodeListeners.set(nodeId, set)
    }
    set.add(listener)
    return () => {
      const current = this.nodeListeners.get(nodeId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.nodeListeners.delete(nodeId)
    }
  }

  private scheduleFlush(): void {
    if (this.frame !== null) return
    this.frame = requestAnimationFrame(() => {
      this.frame = null
      if (this.pending.size === 0) return
      const changed: string[] = [...this.pending.keys()]
      const next = new Map(this.snapshot)
      for (const [nodeId, position] of this.pending) next.set(nodeId, position)
      this.pending.clear()
      this.snapshot = next
      this.notify()
      for (const nodeId of changed) {
        this.notifyNode(nodeId, this.snapshot.get(nodeId) ?? null)
      }
    })
  }

  private cancelFlush(): void {
    if (this.frame === null) return
    cancelAnimationFrame(this.frame)
    this.frame = null
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }

  private notifyNode(nodeId: string, position: LiveDragPosition | null): void {
    const set = this.nodeListeners.get(nodeId)
    if (!set) return
    for (const listener of set) listener(position)
  }
}

/** 单例：拖动坐标的临时真相只在画布页这一处。 */
export const liveDrag = new LiveDragStore()
