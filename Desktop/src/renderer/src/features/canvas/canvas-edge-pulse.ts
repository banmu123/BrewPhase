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
  private listeners = new Set<Listener>()
  private frame: number | null = null

  /** useSyncExternalStore 快照：版本号，每次增删脉冲 +1。 */
  private version = 0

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
    this.schedule()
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
    this.pulses.clear()
    this.version += 1
    this.notify()
    this.cancel()
  }

  getSnapshot = (): number => this.version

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

  private schedule(): void {
    if (this.frame !== null || this.pulses.size === 0) return
    const tick = (): void => {
      this.frame = null
      const now = Date.now()
      let expired = false
      for (const [edgeId, pulse] of this.pulses) {
        if (now - pulse.startedAt > pulse.duration) {
          this.pulses.delete(edgeId)
          expired = true
        }
      }
      if (expired) {
        this.version += 1
        this.notify()
      }
      if (this.pulses.size > 0) {
        // 脉冲存在期间每帧推进；到齐后 ticker 自行停止
        this.frame = requestAnimationFrame(tick)
      }
    }
    this.frame = requestAnimationFrame(tick)
  }

  private cancel(): void {
    if (this.frame === null) return
    cancelAnimationFrame(this.frame)
    this.frame = null
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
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
