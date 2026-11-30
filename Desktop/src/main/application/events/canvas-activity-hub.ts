import type { CanvasActivityEvent } from '../../../shared/contracts'

/**
 * Canvas Activity Hub（Main 内存态，Phase 1）。
 *
 * - MCP 写操作提交成功后，CanvasService 通过这里发布事件；
 * - 订阅者：主进程转发器（→ 各窗口 `canvas:activity` 推送）；
 * - `recent(canvasId)`：Canvas 页面打开时补拉最近事件，避免「页面没开就错过」。
 *
 * 缓存**仅内存**：上限 50 条、TTL 5 分钟，超限/过期即丢；不落库、不上传 Cloud、
 * 不含任何对话正文或凭据。CanvasService 不直接认识窗口——转发由 index.ts 接线。
 */

const MAX_EVENTS = 50
const TTL_MS = 5 * 60 * 1000

type Entry = { event: CanvasActivityEvent; at: number }

export class CanvasActivityHub {
  private readonly entries: Entry[] = []
  private readonly listeners = new Set<(event: CanvasActivityEvent) => void>()

  publish(event: CanvasActivityEvent): void {
    const now = Date.now()
    this.entries.push({ event, at: now })
    while (this.entries.length > MAX_EVENTS) this.entries.shift()
    this.prune(now)
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // 单个订阅者失败不影响发布（与 ApplicationEvents 同纪律）。
      }
    }
  }

  subscribe(listener: (event: CanvasActivityEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 某画布的最近事件（新→旧），只返回未过期的。 */
  recent(canvasId: string, now = Date.now()): CanvasActivityEvent[] {
    this.prune(now)
    return this.entries
      .filter((entry) => entry.event.canvasId === canvasId)
      .map((entry) => entry.event)
      .reverse()
  }

  /** 测试 / 关闭用：清空缓存。 */
  clear(): void {
    this.entries.length = 0
  }

  private prune(now: number): void {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      if (now - this.entries[index].at > TTL_MS) this.entries.splice(index, 1)
    }
  }
}

export type CanvasActivityPublisher = Pick<CanvasActivityHub, 'publish'>
