import { pointOnQuadratic, type CanvasEdgePoint } from '@shared/domain/canvas-edge-geometry'

/**
 * 关系建立流动反馈（Phase 1）：仅对**真实发生**的 edge_created / edge_removed
 * 短暂生效（700~1100ms），空闲连线永远静止——不做全图持续动画。
 *
 * - 脉冲位置由渲染层用 getCanvasEdgeGeometry + pointOnQuadratic 在**当前
 *   曲线**上计算：缩放、平移、节点移动中都不会脱离线条。
 * - 方向：canvas_edges 是规范化无向对（canonicalPair 排序），语义上没有
 *   方向——脉冲从曲线中点向两端扩散（双向），不引入箭头。
 * - 调度：全局单个 RAF ticker，动画到期即停；组件卸载 clearAll。
 * - prefers-reduced-motion：不跑 RAF 运动，降级为「静态强调」——事件仍
 *   会在既有边上短暂高亮（由 reducedMotion 返回的静态时长控制）。
 *
 * ## 两条互不干扰的订阅通道（逐帧刷新的关键）
 *
 * | 通道 | 订阅者 | 通知时机 | 用途 |
 * |---|---|---|---|
 * | 页面级 `subscribe` / `getSnapshot` | CanvasPage | 仅脉冲**开始 / 结束** | `data-activity-pulse`、活动计数 |
 * | 边级 `subscribeEdgeFrame(edgeId)` / `getEdgeFrameSnapshot(edgeId)` | 单个 `CanvasEdgeItem` | 仅该 edgeId 的开始 / 运动帧 / 清理 | 单边光点逐帧推进（P1-1） |
 * | 全局帧级 `subscribeFrame` / `getFrameSnapshot` | 兼容旧通道 / 测试 | 任意运动脉冲的每一帧 | 不再由渲染组件订阅 |
 *
 * 早期实现只有一个通道，ticker 只在「有脉冲过期」时 notify——中间帧不通知
 * 渲染层，`pulsePhase(pulse, Date.now())` 算出来了却没有重渲染，光点静止不动。
 * 现在帧级通道独立，页面级永远不因动画逐帧 setState。
 */

/** 单次脉冲：从收到事件那一刻起算。 */
export type EdgePulse = {
  startedAt: number
  duration: number
  /** 脉冲朝哪端更强（双向扩散，不区分语义方向）。 */
  span: number
}

const PULSE_DURATION = 900
const REDUCED_MOTION_DURATION = 900

type Listener = () => void

/** 帧调度显式声明：单测经 node tsconfig 编译，无 DOM 全局（同 liveDrag）。 */
declare const requestAnimationFrame: (callback: () => void) => number
declare const cancelAnimationFrame: (handle: number) => void
declare const window:
  | { matchMedia?: (query: string) => { matches: boolean } }
  | undefined

class EdgePulseStore {
  private pulses = new Map<string, EdgePulse>()
  /** 页面级订阅者：只在脉冲开始 / 结束时通知（绝不逐帧）。 */
  private listeners = new Set<Listener>()
  /** 全局帧级订阅者（旧通道 / 兼容测试）：脉冲期间每帧通知。 */
  private frameListeners = new Set<Listener>()
  /** 边级帧订阅者：仅该 edgeId 有脉冲时逐帧通知（单边渲染隔离，P1-1）。 */
  private edgeFrameListeners = new Map<string, Set<Listener>>()
  /** 每条边独立的帧版本快照（仅该边有帧事件时递增）。 */
  private edgeFrameVersions = new Map<string, number>()
  private frame: number | null = null

  /** useSyncExternalStore 快照：版本号，每次增删脉冲 +1（页面级）。 */
  private version = 0
  /** 全局帧版本号：ticker 每推进一帧 +1（兼容快照）。 */
  private frameVersion = 0

  start(edgeId: string, now = Date.now()): void {
    if (prefersReducedMotion()) {
      this.pulses.set(edgeId, {
        startedAt: now,
        duration: REDUCED_MOTION_DURATION,
        span: 0 // span=0：静态强调（不运动），只提亮
      })
    } else {
      this.pulses.set(edgeId, { startedAt: now, duration: PULSE_DURATION, span: 1 })
    }
    this.version += 1
    this.notify()
    // 边级通道：只通知本边（状态变化；运动脉冲同时充当首帧）。
    // reduced-motion 仅此一次状态通知，后续 tick 不产生逐帧通知，到期再抹一次。
    this.notifyEdgeFrame(edgeId)
    // 第一帧不等 rAF：脉冲刚开始时光点就该出现在中点。
    // reduced-motion（span=0）没有运动光点，不发全局帧通知——只有到期时抹一次。
    if (this.hasMovingPulse()) this.notifyFrame()
    this.schedule()
  }

  /** 是否存在需要逐帧推进的脉冲（reduced-motion 的静态强调不算）。 */
  private hasMovingPulse(): boolean {
    for (const pulse of this.pulses.values()) {
      if (pulse.span > 0) return true
    }
    return false
  }

  /** 是否存在有效脉冲（渲染层据此画光点 / 强调标签）。纯读：不清理、不通知
   *  ——过期由 RAF ticker 统一回收，避免渲染期触发 setState。 */
  get(edgeId: string, now = Date.now()): EdgePulse | null {
    const pulse = this.pulses.get(edgeId)
    if (!pulse) return null
    return now - pulse.startedAt > pulse.duration ? null : pulse
  }

  clearAll(): void {
    if (this.pulses.size === 0) return
    const cleared = [...this.pulses.keys()]
    this.pulses.clear()
    this.version += 1
    this.notify()
    // 让连线层重渲染一次，把残留光点抹掉
    this.notifyFrame()
    for (const edgeId of cleared) this.notifyEdgeFrame(edgeId)
    this.cancel()
  }

  getSnapshot = (): number => this.version

  /** 帧版本号快照（连线层用：每帧变化一次，驱动光点重绘）。 */
  getFrameSnapshot = (): number => this.frameVersion

  /** 当前活跃脉冲数（纯读；Canvas 页用它挂 `data-activity-pulse` 供 E2E/样式用）。 */
  activeCount(now = Date.now()): number {
    let count = 0
    for (const pulse of this.pulses.values()) {
      if (now - pulse.startedAt <= pulse.duration) count += 1
    }
    return count
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 全局帧级订阅（旧通道，保留兼容）：任意脉冲运动期间每帧一次。 */
  subscribeFrame = (listener: Listener): (() => void) => {
    this.frameListeners.add(listener)
    return () => this.frameListeners.delete(listener)
  }

  /** 边级帧版本快照：没有该边订阅/事件时恒为 0，引用稳定的数值。 */
  getEdgeFrameSnapshot = (edgeId: string): number => this.edgeFrameVersions.get(edgeId) ?? 0

  /**
   * 边级帧订阅（CanvasEdgeItem 使用）：只有该 edgeId 的脉冲事件
   * （开始 / 运动帧 / 到期清理 / clearAll）才通知，其他边脉冲完全不受影响。
   */
  subscribeEdgeFrame = (edgeId: string, listener: Listener): (() => void) => {
    let set = this.edgeFrameListeners.get(edgeId)
    if (!set) {
      set = new Set()
      this.edgeFrameListeners.set(edgeId, set)
    }
    set.add(listener)
    return () => {
      const current = this.edgeFrameListeners.get(edgeId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.edgeFrameListeners.delete(edgeId)
    }
  }

  /** 测试观测：某条边当前边级订阅者数量（卸载清理验证用）。 */
  getEdgeFrameSubscriberCountForTest(edgeId: string): number {
    return this.edgeFrameListeners.get(edgeId)?.size ?? 0
  }

  private schedule(): void {
    if (this.frame !== null || this.pulses.size === 0) return
    this.frame = requestAnimationFrame(this.tick)
  }

  /**
   * 每帧：回收过期脉冲 → 通知帧订阅者。
   *
   * 光点位置不在这里算：渲染层用 `pulsePhase(pulse, Date.now())` 现算，
   * 保证与「本帧实际时间」一致。这里只负责把「该重绘了」这件事说出去。
   */
  private tick = (): void => {
    this.frame = null
    const now = Date.now()
    const expired: string[] = []
    for (const [edgeId, pulse] of this.pulses) {
      if (now - pulse.startedAt > pulse.duration) expired.push(edgeId)
    }
    for (const edgeId of expired) this.pulses.delete(edgeId)

    if (expired.length > 0) {
      // 页面级：只有结束这一下，不逐帧
      this.version += 1
      this.notify()
    }

    // 帧级：有运动脉冲就推进；刚过期的那一帧也要通知一次，把光点抹掉。
    // reduced-motion（只有静态强调）期间不发帧通知：没有光点要移动。
    if (this.hasMovingPulse() || expired.length > 0) this.notifyFrame()

    // 边级通道：到期边各 notified 一次清理残留光点；仍在运动的边各推进一帧。
    // 静态强调（span=0）不在运动期间逐帧通知。
    for (const edgeId of expired) this.notifyEdgeFrame(edgeId)
    for (const [edgeId, pulse] of this.pulses) {
      if (pulse.span > 0) this.notifyEdgeFrame(edgeId)
    }

    // 全部结束后 ticker 自行停止：没有活动脉冲时完全零 RAF
    if (this.pulses.size > 0) this.schedule()
  }

  private cancel(): void {
    if (this.frame === null) return
    cancelAnimationFrame(this.frame)
    this.frame = null
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }

  private notifyFrame(): void {
    this.frameVersion += 1
    for (const listener of this.frameListeners) listener()
  }

  private notifyEdgeFrame(edgeId: string): void {
    this.edgeFrameVersions.set(edgeId, (this.edgeFrameVersions.get(edgeId) ?? 0) + 1)
    const set = this.edgeFrameListeners.get(edgeId)
    if (!set) return
    for (const listener of set) listener()
  }
}

/** 单例：脉冲只在画布页这一处调度。 */
export const edgePulses = new EdgePulseStore()

/** 用户系统设置「减少动态效果」时返回 true（Renderer 环境）。 */
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false
}

/**
 * 双向脉冲的相位（0→1）：0.4→1.0 由中点向两端扩散并淡出。
 * 返回 null 表示此刻不在可见脉冲窗口内。
 */
export function pulsePhase(pulse: EdgePulse, now: number): number | null {
  const t = (now - pulse.startedAt) / pulse.duration
  if (t < 0 || t > 1) return null
  if (pulse.span === 0) return null // 静态强调：没有运动相位
  return t
}

/**
 * 脉冲光点在曲线上的位置：中点向两端扩散（双向）。
 * phase 0 → 两个点都贴着中点；phase 1 → 抵达两端、透明度归零。
 * 返回的 t 值直接喂 pointOnQuadratic——位置永远落在真实曲线上。
 */
export function pulsePositions(phase: number): Array<{ t: number; opacity: number }> {
  const travel = 0.5 * phase
  const fade = 1 - phase
  return [
    { t: 0.5 - travel, opacity: fade },
    { t: 0.5 + travel, opacity: fade }
  ]
}

/** 光点几何参数（渲染层 sceneFunc 用；复用共享曲线公式，不重复贝塞尔）。 */
export function pulseDots(
  geometry: { from: CanvasEdgePoint; control: CanvasEdgePoint; to: CanvasEdgePoint },
  phase: number
): Array<{ x: number; y: number; radius: number; opacity: number }> {
  return pulsePositions(phase).map(({ t, opacity }) => {
    const point = pointOnQuadratic(geometry.from, geometry.control, geometry.to, t)
    return { x: point.x, y: point.y, radius: 3.5, opacity }
  })
}

/** 静态强调（reduced-motion 降级）的透明度：随时间线性淡出。 */
export function staticEmphasisOpacity(pulse: EdgePulse, now: number): number {
  const t = Math.min(1, Math.max(0, (now - pulse.startedAt) / pulse.duration))
  return 0.6 * (1 - t)
}
