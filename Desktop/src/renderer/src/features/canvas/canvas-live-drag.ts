import { useSyncExternalStore } from 'react'

/**
 * 拖动中的实体实时世界坐标（内存临时态，绝不落库、不走 IPC）。
 *
 * - 所有读写均使用由 `canvasLiveDragKey` 工厂生成的强类型命名空间 Key，
 *   普通 Record Node / Journey Group / Journey Event 三类实体共享同一
 *   rAF 合并与快照机制，但订阅空间严格隔离。
 * - `set` 由拖拽 / 布局过渡高频调用：只写 pending，并用 requestAnimationFrame
 *   合并成每帧一次快照替换 + 订阅通知，避免 pointer 事件级别的 React 重渲染。
 * - `clear` / `clearAll` 取消 pending RAF：dragend 时先清理再提交
 *   React state，最后一个 rAF 不会用旧坐标覆盖最终位置；组件卸载
 *   由 CanvasPage 的 cleanup 兜底。
 */

export type LiveDragPosition = { x: number; y: number }

/** 三类实体的命名空间 Key（模板字面量类型：裸 string 不可直接传入 Store）。 */
export type LiveDragNodeKey = `node:${string}`
export type LiveDragJourneyKey = `journey:${string}`
export type LiveDragJourneyEventKey = `journey-event:${string}`
export type LiveDragKey = LiveDragNodeKey | LiveDragJourneyKey | LiveDragJourneyEventKey
export type LiveDragEntityKind = 'node' | 'journey' | 'journey-event'

/** 本帧实际发生变化的实体 Key 集合（flush/clear/clearAll 时整体替换，引用稳定）。 */
export type ChangedLiveDragKeys = ReadonlySet<LiveDragKey>

/**
 * 唯一的 Key 工厂：调用方禁止自行拼接字符串。
 * 三个前缀互不为前缀（`journey:` 与 `journey-event:` 在第 7 位分叉），
 * 因此相同原始 ID 在三类命名空间中永不冲突。
 */
export const canvasLiveDragKey = {
  node: (id: string): LiveDragNodeKey => `node:${id}`,
  journey: (id: string): LiveDragJourneyKey => `journey:${id}`,
  journeyEvent: (id: string): LiveDragJourneyEventKey => `journey-event:${id}`
} as const

const LIVE_DRAG_PREFIXES: Record<LiveDragEntityKind, string> = {
  node: 'node:',
  journey: 'journey:',
  'journey-event': 'journey-event:'
}

/** 运行时解析 / 校验（防止无类型 JS 调用绕过工厂传入裸 ID）。 */
export function parseLiveDragKey(key: string): { kind: LiveDragEntityKind; id: string } | null {
  for (const [kind, prefix] of Object.entries(LIVE_DRAG_PREFIXES) as Array<[LiveDragEntityKind, string]>) {
    if (key.startsWith(prefix)) return { kind, id: key.slice(prefix.length) }
  }
  return null
}

function assertLiveDragKey(key: LiveDragKey): void {
  if (!parseLiveDragKey(key)) {
    throw new TypeError(`[liveDrag] key must be created by canvasLiveDragKey: ${String(key)}`)
  }
}

type Listener = () => void
type KeyListener = (position: LiveDragPosition | null) => void
type ChangedListener = (changed: ChangedLiveDragKeys) => void

/**
 * 帧调度用显式声明而非 DOM lib 全局：本模块经单测导入也会被 node 侧
 * tsconfig 编译（那边没有 DOM 全局类型）。运行时在 Electron renderer
 * 里就是真实 rAF；单测里被 vi.stubGlobal 替换为可控桩。
 */
declare const requestAnimationFrame: (callback: () => void) => number
declare const cancelAnimationFrame: (handle: number) => void

class LiveDragStore {
  /** 最近一次通知出去的快照（不可变：flush 时整体替换）。 */
  private snapshot: ReadonlyMap<LiveDragKey, LiveDragPosition> = new Map()
  /** 本帧待合并的写入。 */
  private pending = new Map<LiveDragKey, LiveDragPosition>()
  private listeners = new Set<Listener>()
  /** 按命名空间 Key 订阅（布局过渡 / 节点 / 连线 / 播放器共用）。 */
  private keyListeners = new Map<LiveDragKey, Set<KeyListener>>()
  /** 最近一次变化 Key 集合快照（不可变：flush/clear/clearAll 时整体替换）。 */
  private changedSnapshot: ChangedLiveDragKeys = new Set()
  private changedListeners = new Set<ChangedListener>()
  private frame: number | null = null

  /** 拖动中实时写入（世界坐标 = Konva Group 的 x/y）。相同坐标写入直接忽略。 */
  set(key: LiveDragKey, x: number, y: number): void {
    assertLiveDragKey(key)
    // P2-2：与 pending / 已发布快照坐标完全相同 → 不写入、不调度 rAF、不通知。
    const pending = this.pending.get(key)
    if (pending && pending.x === x && pending.y === y) return
    if (!pending) {
      const published = this.snapshot.get(key)
      if (published && published.x === x && published.y === y) return
    }
    this.pending.set(key, { x, y })
    this.scheduleFlush()
  }

  /** 拖动结束 / 取消：清掉该实体的临时坐标并按需取消 pending 帧。 */
  clear(key: LiveDragKey): void {
    assertLiveDragKey(key)
    this.pending.delete(key)
    // 只有当没有其他实体的写入还在 pending 时才取消帧——
    // 否则（多实体过渡 / 并发拖拽）会误伤别人的最后一次 rAF 更新。
    if (this.frame !== null && this.pending.size === 0) {
      cancelAnimationFrame(this.frame)
      this.frame = null
    }
    if (this.snapshot.has(key)) {
      const next = new Map(this.snapshot)
      next.delete(key)
      this.snapshot = next
      this.changedSnapshot = new Set([key])
      this.notify()
      this.notifyChanged()
      this.notifyKey(key, null)
    }
  }

  /** 组件卸载兜底：清空全部命名空间的临时坐标。 */
  clearAll(): void {
    this.cancelFlush()
    this.pending.clear()
    const cleared = [...this.snapshot.keys()]
    if (this.snapshot.size > 0) {
      this.snapshot = new Map()
      this.changedSnapshot = new Set(cleared)
      this.notify()
      this.notifyChanged()
      for (const key of cleared) this.notifyKey(key, null)
    } else if (this.changedSnapshot.size > 0) {
      // 仅有 pending、从未发布过坐标：取消帧后变化集合回到空集
      this.changedSnapshot = new Set()
    }
  }

  /** useSyncExternalStore 的快照：引用稳定，flush 时才换新 Map。 */
  getSnapshot = (): ReadonlyMap<LiveDragKey, LiveDragPosition> => {
    return this.snapshot
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 单实体的临时坐标快照：引用只在写入/清除该 Key 时更换。 */
  getKeySnapshot = (key: LiveDragKey): LiveDragPosition | null => {
    assertLiveDragKey(key)
    return this.snapshot.get(key) ?? null
  }

  /** 按命名空间 Key 订阅：只在该实体的坐标变化时通知（局部更新通道）。 */
  subscribeKey = (key: LiveDragKey, listener: KeyListener): (() => void) => {
    assertLiveDragKey(key)
    let set = this.keyListeners.get(key)
    if (!set) {
      set = new Set()
      this.keyListeners.set(key, set)
    }
    set.add(listener)
    return () => {
      const current = this.keyListeners.get(key)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.keyListeners.delete(key)
    }
  }

  /** 本帧变化 Key 集合快照：引用只在 flush/clear/clearAll 时替换。 */
  getChangedSnapshot = (): ChangedLiveDragKeys => {
    return this.changedSnapshot
  }

  /** 变化集合订阅：每帧至多一次，`changed` 为去重后的变动 Key 集合。 */
  subscribeChanged = (listener: ChangedListener): (() => void) => {
    this.changedListeners.add(listener)
    return () => {
      this.changedListeners.delete(listener)
    }
  }

  private scheduleFlush(): void {
    if (this.frame !== null) return
    this.frame = requestAnimationFrame(() => {
      this.frame = null
      if (this.pending.size === 0) return
      const changed: LiveDragKey[] = []
      const next = new Map(this.snapshot)
      for (const [key, position] of this.pending) {
        const published = this.snapshot.get(key)
        // 写回与已发布坐标相同（例如拖动后回到原位）：不产生变化通知。
        if (published && published.x === position.x && published.y === position.y) continue
        next.set(key, position)
        changed.push(key)
      }
      this.pending.clear()
      if (changed.length === 0) return
      this.snapshot = next
      this.changedSnapshot = new Set(changed)
      this.notify()
      this.notifyChanged()
      for (const key of changed) {
        this.notifyKey(key, this.snapshot.get(key) ?? null)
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

  private notifyChanged(): void {
    for (const listener of this.changedListeners) listener(this.changedSnapshot)
  }

  private notifyKey(key: LiveDragKey, position: LiveDragPosition | null): void {
    const set = this.keyListeners.get(key)
    if (!set) return
    for (const listener of set) listener(position)
  }
}

/** 单例：拖动坐标的临时真相只在画布页这一处。 */
export const liveDrag = new LiveDragStore()
