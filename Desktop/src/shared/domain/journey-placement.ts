/**
 * Journey 画布摆位坐标换算（Phase 3 §19 唯一口径）。
 *
 * 持久化约定：
 * - 分组行（`event_id IS NULL`）的 `position_x/y` = 内容原点（首个事件的左上角）；
 * - 事件行 `position_x/y` = 画布绝对坐标；
 * - 渲染/拖动时事件 Konva 节点位于分组 `<Group x={originX} y={originY}>` 内，
 *   因此其 `x/y` 是组内局部坐标（= 绝对坐标 − 原点）。
 *
 * 所有“局部 ↔ 绝对”换算只走这里，避免某条路径直接拿局部坐标写库。
 */
export type JourneyCanvasPoint = { x: number; y: number }

/** 组内局部坐标 → 画布绝对坐标（写库前使用）。 */
export function eventLocalToCanvasAbsolute(input: {
  originX: number
  originY: number
  localX: number
  localY: number
}): JourneyCanvasPoint {
  return { x: input.originX + input.localX, y: input.originY + input.localY }
}

/** 画布绝对坐标 → 组内局部坐标（渲染读取时使用）。 */
export function eventCanvasToLocal(input: {
  originX: number
  originY: number
  canvasX: number
  canvasY: number
}): JourneyCanvasPoint {
  return { x: input.canvasX - input.originX, y: input.canvasY - input.originY }
}
