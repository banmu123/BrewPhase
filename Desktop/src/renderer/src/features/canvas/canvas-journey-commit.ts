import type { CanvasJourney, CanvasJourneyMoveResult, CanvasJourneyPlacement } from '@shared/contracts'
import { canvasLiveDragKey, type LiveDragKey } from './canvas-live-drag'
import type { JourneyDragGuard } from './canvas-journey-drag-guard'

/**
 * Batch 5.5.1：Journey 拖动提交的确认基线交接。
 *
 * 原则：**持久化确认与 UI 新旧判断分离**
 * - IPC 成功即代表数据库已落库：只要仍是当前画布，返回值必须无条件写入确认基线
 *   （即使该操作 dragSeq 已过期），后续同实体队列任务才能使用最新确认基线；
 * - `isLatest(key, seq)` 仅保护 UI 状态（保存徽标、错误提示、乐观回滚）；
 * - 确认基线缺失时禁止无 expected 写入：先做有画布身份保护的重读，仍缺失则安全拒绝。
 */
export type JourneyPlacementCasBaseline = {
  expectedPositionX: number
  expectedPositionY: number
  expectedUpdatedAt: number
}

export type JourneyConfirmedBaselines = Map<LiveDragKey, JourneyPlacementCasBaseline>

export type JourneyCommitOutcome =
  | 'committed'
  | 'stale-seq'
  | 'canvas-changed'
  | 'conflict'
  | 'missing-baseline'
  | 'failed'

export function casBaselineOf(placement: CanvasJourneyPlacement): JourneyPlacementCasBaseline {
  return {
    expectedPositionX: placement.position_x,
    expectedPositionY: placement.position_y,
    expectedUpdatedAt: placement.updated_at
  }
}

/** loadContent 的权威 DTO → 整块画布的确认基线。 */
export function syncJourneyBaselinesFromCanvas(
  baselines: JourneyConfirmedBaselines,
  journeys: readonly CanvasJourney[]
): void {
  for (const item of journeys) {
    baselines.set(canvasLiveDragKey.journey(item.placement.journey_id), casBaselineOf(item.placement))
    for (const node of item.nodes) {
      if (!node.event_id) continue
      baselines.set(canvasLiveDragKey.journeyEvent(node.event_id), casBaselineOf(node))
    }
  }
}

/**
 * Group 成功：同一事务返回的 group + 全部 events 权威 placement 全量交接。
 * Event 的 updated_at / 坐标全部取自数据库返回，绝不由本地时间或乐观位置伪造。
 */
export function applyGroupConfirmedBaselines(
  baselines: JourneyConfirmedBaselines,
  journeyId: string,
  result: CanvasJourneyMoveResult
): void {
  baselines.set(canvasLiveDragKey.journey(journeyId), casBaselineOf(result.placement))
  for (const event of result.events) {
    if (event.event_id) baselines.set(canvasLiveDragKey.journeyEvent(event.event_id), casBaselineOf(event))
  }
}

export function applyEventConfirmedBaseline(
  baselines: JourneyConfirmedBaselines,
  eventId: string,
  placement: CanvasJourneyPlacement
): void {
  baselines.set(canvasLiveDragKey.journeyEvent(eventId), casBaselineOf(placement))
}

function isStaleRecordError(cause: unknown): boolean {
  return cause instanceof Error && cause.message.includes('STALE_RECORD')
}

export async function commitJourneyMove<T>(params: {
  guard: JourneyDragGuard
  key: LiveDragKey
  seq: number
  canvasId: string
  isActiveCanvas: () => boolean
  baselines: JourneyConfirmedBaselines
  /** 有画布身份保护（调用方闭包内已绑定 canvasId）的权威重读，重新填充 baselines。 */
  resync: () => Promise<void>
  send: (expected: JourneyPlacementCasBaseline) => Promise<T>
  applyConfirmedBaselines: (confirmed: T) => void
  rollback: () => void
  onSaving?: () => void
  onSaved?: () => void
  onConflict?: () => void
  onError?: (message: string) => void
}): Promise<JourneyCommitOutcome> {
  return params.guard.enqueueCommit(params.key, async (): Promise<JourneyCommitOutcome> => {
    if (!params.guard.isLatest(params.key, params.seq)) return 'stale-seq'
    if (!params.isActiveCanvas()) return 'canvas-changed'

    // P2：正式拖动提交必须有确认基线；缺失先权威重读，仍缺失则拒绝，绝不退化为无 CAS 写入
    let expected = params.baselines.get(params.key)
    if (!expected) {
      try {
        await params.resync()
      } catch {
        // 重读失败按「仍无基线」处理（resync 自身负责错误展示）
      }
      if (!params.guard.isLatest(params.key, params.seq)) return 'stale-seq'
      if (!params.isActiveCanvas()) return 'canvas-changed'
      expected = params.baselines.get(params.key)
      if (!expected) {
        params.rollback()
        params.onError?.('missing confirmed baseline: drag commit rejected')
        return 'missing-baseline'
      }
    }

    params.onSaving?.()
    try {
      const confirmed = await params.send(expected)
      // P1：成功的数据库确认必须无条件交接（仅受画布身份保护），不受 dragSeq 新旧影响
      if (params.isActiveCanvas()) params.applyConfirmedBaselines(confirmed)
      // UI 状态仍只允许最新且当前画布的操作更新
      if (!params.guard.isLatest(params.key, params.seq)) return 'stale-seq'
      if (!params.isActiveCanvas()) return 'canvas-changed'
      params.onSaved?.()
      return 'committed'
    } catch (cause) {
      // 旧操作失败不得污染新 UI / 回滚新乐观状态
      if (!params.guard.isLatest(params.key, params.seq)) return 'stale-seq'
      if (!params.isActiveCanvas()) return 'canvas-changed'
      if (isStaleRecordError(cause)) {
        params.onConflict?.()
        try {
          await params.resync()
        } catch {
          // loadContent 自身已设置错误状态；权威对齐失败保持现状，不伪造基线
        }
        return 'conflict'
      }
      params.rollback()
      params.onError?.(cause instanceof Error ? cause.message : String(cause))
      return 'failed'
    }
  })
}
