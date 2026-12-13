import type { JourneyDetail } from '@shared/contracts'
import {
  journeyEvidenceViews,
  type EventEvidenceView,
  type JourneyEvidenceLoadState
} from '../records/journey-evidence-view'

/**
 * Canvas Journey Inspector 的 Workspace Evidence 区域视图（R6-P6）。
 *
 * 与 P5.1 同一动机（本仓库无 renderer 测试设施 → 纯函数可单测）：
 * 组件只照 view model 渲染，「区域该显示什么」在这里一次定死。
 *
 * 七态判别联合（**绝不互相顶替**，P5.1 §四硬约束）：
 * - `loading`：读取中——不能显示成「没有证据」；
 * - `failed`：读取失败——可重试，同样不能显示成「没有证据」；
 * - `no-selection`：已读取但未选中事件——提示先选事件；
 * - `evidence`：选中事件且有证据视图（view 内 `emptyKind` 继续区分
 *   完整观察 / HEAD 移动 / 观察不完整——旧 Journey 无快照时是
 *   `incomplete`，绝不冒充「完整观察且没有变化」）；
 * - `no-evidence`：整条 Journey 零快照（旧 Journey 未采集过证据）——
 *   明确说明「没有捕获到证据」，而不是笼统的「无详情」；
 * - `event-not-captured`：该事件既无 Agent 报告也无观察窗口（分类纯函数
 *   按设计跳过这类事件，不给历史事件灌水）——明确「本事件未采集证据」；
 * - `no-detail`：选中事件 id 不在本 Journey（如快速切换后的残留选中）——
 *   不给任何数据，避免串到别的 Journey。
 *
 * 复用 `journeyEvidenceViews()`：文件匹配 / 归因 / 置信度分类的唯一事实
 * 仍是 `@shared/agent-journey/evidence-comparison`，这里不加第二套算法。
 */
export type CanvasEvidenceSectionView =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'no-selection' }
  | { kind: 'evidence'; view: EventEvidenceView }
  | { kind: 'no-evidence' }
  | { kind: 'event-not-captured' }
  | { kind: 'no-detail' }

export function canvasEvidenceSectionView(
  state: JourneyEvidenceLoadState,
  detail: Pick<JourneyDetail, 'events'>,
  eventId: string | null
): CanvasEvidenceSectionView {
  if (state.status === 'loading') return { kind: 'loading' }
  if (state.status === 'failed') return { kind: 'failed' }
  if (!eventId) return { kind: 'no-selection' }
  // 选中 id 不属于本 Journey：切换后的残留选中，什么都不给（防串数据）。
  if (!detail.events.some((event) => event.id === eventId)) return { kind: 'no-detail' }
  const view = journeyEvidenceViews(state, detail)?.get(eventId) ?? null
  if (view) return { kind: 'evidence', view }
  // 整条 Journey 零快照 → 旧 Journey 从未采集证据（明确表达，不冒充「无详情」）。
  if (state.evidence.snapshots.length === 0) return { kind: 'no-evidence' }
  // 有快照但本事件无报告也无窗口 → 分类纯函数按设计跳过（不给历史事件灌水）。
  return { kind: 'event-not-captured' }
}
