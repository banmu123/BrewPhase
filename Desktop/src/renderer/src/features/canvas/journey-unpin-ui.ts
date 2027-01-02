import type {
  CanvasJourney,
  CanvasJourneyPlacement,
  CanvasJourneyUnpinExpected,
  CanvasJourneyUnpinExpectedEvent,
  CanvasJourneyUnpinExpectedGroup
} from '@shared/contracts'

/**
 * Batch 6.3.3.1：Journey Manual Unpin 的 Renderer 纯逻辑层。
 *
 * 只处理已在 `CanvasJourney` DTO 中的真实数据：
 * - `journey.placement` 是**分组行**（`event_id === null`）；
 * - `journey.nodes` 是**组内全部事件摆位**（`event_id !== null`，含未固定行）；
 * - `journey.events` 是事件内容（没有摆位字段），不能用来判断固定状态。
 *
 * 不调用 IPC / API / React / Store / SQLite / Date.now / DOM：仅纯函数。
 * 不修改任何外部状态，也不提前设计 UI 状态机。
 */

// ================================================================
// 固定状态摘要
// ================================================================

export type JourneyUnpinSummary = {
  /** 分组行自身是否处于手动固定（严格 `is_position_manual === true`）。 */
  readonly groupIsManual: boolean
  /** `journey.nodes` 中严格处于手动固定状态的事件摆位行数。 */
  readonly manualEventCount: number
  /** `journey.nodes` 中的事件摆位总数（含未固定行）。 */
  readonly totalEventCount: number
  /** 整组是否存在可解除的固定（分组固定或至少一个事件摆位固定）。 */
  readonly canUnpinJourney: boolean
}

/** 严格布尔判断：只有 `true` 才算固定，缺失 / truthy 非布尔值一律不算。 */
function isStrictlyManual(value: unknown): boolean {
  return value === true
}

function eventPlacementsOf(journey: CanvasJourney): readonly CanvasJourneyPlacement[] {
  return Array.isArray(journey.nodes) ? journey.nodes : []
}

/**
 * 计算 Journey 的固定状态摘要。
 *
 * 固定状态只读取真实 placement 字段 `is_position_manual`；`journey.events`
 * 是事件内容，不代表摆位状态。
 */
export function summarizeJourneyUnpin(journey: CanvasJourney): JourneyUnpinSummary {
  const groupIsManual = isStrictlyManual(journey.placement?.is_position_manual)
  const nodes = eventPlacementsOf(journey)
  let manualEventCount = 0
  for (const node of nodes) {
    if (isStrictlyManual(node?.is_position_manual)) manualEventCount += 1
  }
  return {
    groupIsManual,
    manualEventCount,
    totalEventCount: nodes.length,
    canUnpinJourney: groupIsManual || manualEventCount > 0
  }
}

// ================================================================
// expected 构造（严格对齐 Batch 6.2 IPC 合约）
// ================================================================

/**
 * `expected` 是 Batch 6.2 IPC 输入里的**可选界面基线**：只有
 * `positionX / positionY / updatedAt` 三个字段（`.strict()`）。
 *
 * 注意：`is_position_manual` 不在 expected 里（合约不允许），目标 manual 永远
 * 由主进程按数据库权威值决定；Renderer 只提交用户看到的坐标与 `updated_at`。
 */
export type JourneyUnpinExpectedFailureReason =
  /** 目标 placement（分组行进或指定 Event 摆位行）在 DTO 中不存在。 */
  | 'missing-placement'
  /** Event placement 缺少 `event_id`（或调用方未提供有效 eventId）。 */
  | 'missing-event-id'
  /** 同一份 DTO 中两个事件摆位指向同一个 eventId（合约拒绝重复）。 */
  | 'duplicate-event-id'
  /** 同一份 DTO 中出现重复的 placement.id（DTO 结构异常）。 */
  | 'duplicate-placement-id'
  /** placement 的 canvas_id / journey_id / event_id 身份与所属 Journey 不一致，或分组行不是分组行。 */
  | 'placement-identity-mismatch'
  /** `position_x` / `position_y` 不是有限数字。 */
  | 'invalid-position'
  /** `updated_at` 不是非负整数（不会自动生成或四舍五入）。 */
  | 'invalid-updated-at'

export type JourneyUnpinExpectedResult =
  | { readonly ok: true; readonly eventId: string; readonly expected: CanvasJourneyUnpinExpected }
  | { readonly ok: false; readonly reason: JourneyUnpinExpectedFailureReason }

export type JourneyUnpinGroupExpectedResult =
  | { readonly ok: true; readonly expected: CanvasJourneyUnpinExpectedGroup }
  | { readonly ok: false; readonly reason: JourneyUnpinExpectedFailureReason }

type ExpectedFieldsResult =
  | { readonly ok: true; readonly expected: CanvasJourneyUnpinExpected }
  | { readonly ok: false; readonly reason: JourneyUnpinExpectedFailureReason }

type PlacementIdentity = {
  readonly placementId: string
  readonly canvasId: string
  readonly journeyId: string
  readonly eventId: string | null
}

function readPlacementIdentity(placement: CanvasJourneyPlacement | null | undefined): PlacementIdentity | null {
  if (placement === null || placement === undefined || typeof placement !== 'object') return null
  const { id, canvas_id: canvasId, journey_id: journeyId, event_id: eventId } = placement
  if (typeof id !== 'string' || id.length === 0) return null
  if (typeof canvasId !== 'string' || canvasId.length === 0) return null
  if (typeof journeyId !== 'string' || journeyId.length === 0) return null
  if (eventId !== null && (typeof eventId !== 'string' || eventId.length === 0)) return null
  return { placementId: id, canvasId, journeyId, eventId }
}

/** 只映射合约允许的三个字段；不做任何默认值填充或类型转换。 */
function toExpectedFields(placement: CanvasJourneyPlacement): ExpectedFieldsResult {
  const { position_x: positionX, position_y: positionY, updated_at: updatedAt } = placement
  if (
    typeof positionX !== 'number' ||
    !Number.isFinite(positionX) ||
    typeof positionY !== 'number' ||
    !Number.isFinite(positionY)
  ) {
    return { ok: false, reason: 'invalid-position' }
  }
  if (typeof updatedAt !== 'number' || !Number.isInteger(updatedAt) || updatedAt < 0) {
    return { ok: false, reason: 'invalid-updated-at' }
  }
  return { ok: true, expected: { positionX, positionY, updatedAt } }
}

function compareEventId(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * 单 Event Unpin 的 expected 构造。
 *
 * 从 `journey.nodes` 里按 eventId 找到真实事件摆位 DTO，并严格映射
 * `position_x → positionX`、`position_y → positionY`、`updated_at → updatedAt`。
 * 必要字段缺失 / 非法 / 身份不一致时返回失败结果，绝不构造部分 expected。
 */
export function buildJourneyEventUnpinExpected(
  journey: CanvasJourney | null | undefined,
  eventId: string
): JourneyUnpinExpectedResult {
  if (journey === null || journey === undefined || typeof journey !== 'object') {
    return { ok: false, reason: 'missing-placement' }
  }
  if (typeof eventId !== 'string' || eventId.length === 0) {
    return { ok: false, reason: 'missing-event-id' }
  }
  const group = journey.placement
  const groupIdentity = readPlacementIdentity(group)
  if (groupIdentity === null) {
    return { ok: false, reason: 'missing-placement' }
  }
  if (groupIdentity.eventId !== null) {
    // journey.placement 必须是分组行；带 event_id 说明 DTO 层次错位。
    return { ok: false, reason: 'placement-identity-mismatch' }
  }
  const nodes = eventPlacementsOf(journey)
  const placement = nodes.find((node) => node?.event_id === eventId)
  if (!placement) {
    return { ok: false, reason: 'missing-placement' }
  }
  const identity = readPlacementIdentity(placement)
  if (
    identity === null ||
    identity.eventId === null ||
    identity.eventId !== eventId ||
    identity.journeyId !== groupIdentity.journeyId ||
    identity.canvasId !== groupIdentity.canvasId
  ) {
    return { ok: false, reason: 'placement-identity-mismatch' }
  }
  const fields = toExpectedFields(placement)
  if (!fields.ok) return fields
  return { ok: true, eventId: identity.eventId, expected: fields.expected }
}

/**
 * 整组 Unpin 的 expected 构造。
 *
 * 必须包含分组行 + **全部**事件摆位（含当前未固定的 Event placement），
 * 因为未固定行同样是 group scope 成员集合与并发一致性基线的一部分。
 * 输出按 eventId 码元序稳定排序（与主进程的成员集合比较口径一致），
 * 输入顺序变化不会遗漏或改变结果；任何一行非法/缺失都整体失败，不返回部分数组。
 */
export function buildJourneyUnpinExpectedGroup(
  journey: CanvasJourney | null | undefined
): JourneyUnpinGroupExpectedResult {
  if (journey === null || journey === undefined || typeof journey !== 'object') {
    return { ok: false, reason: 'missing-placement' }
  }
  const groupIdentity = readPlacementIdentity(journey.placement)
  if (groupIdentity === null) {
    return { ok: false, reason: 'missing-placement' }
  }
  if (groupIdentity.eventId !== null) {
    return { ok: false, reason: 'placement-identity-mismatch' }
  }
  const groupFields = toExpectedFields(journey.placement)
  if (!groupFields.ok) return groupFields

  const nodes = eventPlacementsOf(journey)
  const seenPlacementIds = new Set<string>()
  const seenEventIds = new Set<string>()
  const events: CanvasJourneyUnpinExpectedEvent[] = []

  for (const node of nodes) {
    if (node === null || node === undefined || typeof node !== 'object') {
      return { ok: false, reason: 'placement-identity-mismatch' }
    }
    if (typeof node.event_id !== 'string' || node.event_id.length === 0) {
      return { ok: false, reason: 'missing-event-id' }
    }
    const identity = readPlacementIdentity(node)
    if (
      identity === null ||
      identity.eventId === null ||
      identity.journeyId !== groupIdentity.journeyId ||
      identity.canvasId !== groupIdentity.canvasId
    ) {
      return { ok: false, reason: 'placement-identity-mismatch' }
    }
    if (seenPlacementIds.has(identity.placementId)) {
      return { ok: false, reason: 'duplicate-placement-id' }
    }
    seenPlacementIds.add(identity.placementId)
    if (seenEventIds.has(identity.eventId)) {
      return { ok: false, reason: 'duplicate-event-id' }
    }
    seenEventIds.add(identity.eventId)
    const fields = toExpectedFields(node)
    if (!fields.ok) return fields
    events.push({ eventId: identity.eventId, ...fields.expected })
  }

  events.sort((left, right) => compareEventId(left.eventId, right.eventId))
  return {
    ok: true,
    expected: {
      group: groupFields.expected,
      events
    }
  }
}

// ================================================================
// 错误分类（与既有 canvas-journey-commit 同口径，不扩大语义）
// ================================================================

export type JourneyUnpinErrorKind = 'stale' | 'error'

/**
 * STALE 判断与既有 `canvas-journey-commit.ts` 完全一致：
 * 只有 `Error` 实例且 `message` 包含 `STALE_RECORD` 才算快照冲突。
 *
 * 背景：主进程 IPC 的 `handle` 助手把异常转为普通 `new Error(message)`，
 * `ApplicationError.code` 不过通道，因此 Renderer 只能按既有消息约定识别；
 * 不检查非 Error 对象、字符串 message、cause 链，也不扩大到其他错误码。
 */
export function isJourneyUnpinStaleError(cause: unknown): boolean {
  return cause instanceof Error && cause.message.includes('STALE_RECORD')
}

export function classifyJourneyUnpinError(cause: unknown): JourneyUnpinErrorKind {
  return isJourneyUnpinStaleError(cause) ? 'stale' : 'error'
}
