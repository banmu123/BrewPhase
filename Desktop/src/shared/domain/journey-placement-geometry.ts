import { intersects, type Rect } from './placement'
import {
  JOURNEY_GROUP_COLLAPSED_EXTRA,
  JOURNEY_GROUP_HEADER,
  JOURNEY_GROUP_HEAD_GAP,
  JOURNEY_GROUP_INSET,
  JOURNEY_GROUP_LANE_BASE_OFFSET,
  JOURNEY_GROUP_LANE_RESERVE_BASE,
  JOURNEY_GROUP_LANE_RESERVE_TAIL,
  JOURNEY_GROUP_LANE_SLOT_HEIGHT,
  JOURNEY_GROUP_MIN_BOX_WIDTH,
  JOURNEY_GROUP_PAD,
  JOURNEY_MAX_COLUMNS
} from './journey-layout'

/**
 * Journey 视觉几何的**唯一计算入口**（Batch 5.2）。
 *
 * 统一三处此前各自推导的空间口径：
 * 1. `JourneyGroupShape.tsx` 的托盘 / 通道真实渲染尺寸；
 * 2. `CanvasPage.contentRects()` 的视口适配包围盒；
 * 3. `readCanvasArrangeSnapshot` / `canvasArrangeOccupiedFingerprint` 的静态占用。
 *
 * 坐标约定（与 `journey-placement.ts` 一致，不新增换算公式）：
 * - Group 摆位行 `position_x/y` = **内容原点**（首个事件的左上角），画布世界坐标；
 * - Event 摆位行 `position_x/y` = **画布绝对坐标**；
 * - 托盘从内容原点向左上延伸 `JOURNEY_GROUP_INSET`（左 18 / 上 70）；
 * - 局部坐标只用于 Shape 内 `<Group x={originX} y={originY}>` 的绘制，
 *   局部 ↔ 绝对换算仍只经 `eventCanvasToLocal` / `eventLocalToCanvasAbsolute`。
 *
 * 全部纯函数、确定性：相同输入永远得到相同矩形与顺序。
 */

export const JOURNEY_TRAY_LOCAL_X = -JOURNEY_GROUP_PAD
export const JOURNEY_TRAY_LOCAL_Y = -(JOURNEY_GROUP_HEADER + JOURNEY_GROUP_HEAD_GAP)

export type JourneyGeometryEvent = {
  eventId: string
  /** 决定事件在邻接判定中的下标顺序（不写库、不改变业务顺序）。 */
  sequence: number
  /** 画布绝对坐标（与 canvas_journey_placements 事件行一致）。 */
  positionX: number
  positionY: number
  width: number
  height: number
}

export type JourneyGeometryEdge = {
  fromEventId: string
  toEventId: string
}

export type JourneyGeometryLink = {
  id: string
  eventId: string
  recordId: string
}

export type JourneyGroupGeometryInput = {
  originX: number
  originY: number
  events: readonly JourneyGeometryEvent[]
  edges: readonly JourneyGeometryEdge[]
  links: readonly JourneyGeometryLink[]
  collapsed: boolean
}

export type JourneyEventGeometryRect = {
  eventId: string
  /** 组内局部矩形（Shape 绘制用）。 */
  local: Rect
  /** 画布绝对矩形（占用 / 视口 / 指纹用）。 */
  absolute: Rect
}

export type JourneyGeometry = {
  originX: number
  originY: number
  collapsed: boolean
  /** 托盘在 `<Group x={originX} y={originY}>` 内的局部矩形。 */
  trayLocal: Rect
  /** 托盘的画布世界矩形。 */
  tray: Rect
  /** 内容区域（局部坐标）的最大右/下边界。 */
  contentWidth: number
  contentHeight: number
  /** 底部通道起点（局部坐标，供 Shape 画业务边与跨记录关系）。 */
  laneBase: number
  laneReserve: number
  nonAdjacentEdgeCount: number
  boxWidth: number
  boxHeight: number
  /** 全部事件的局部 + 绝对矩形（折叠时保留隐藏事件数据供展开使用）。 */
  events: readonly JourneyEventGeometryRect[]
  /** 可见事件超出托盘的部分：从事件矩形扣除托盘后的互不重叠片段（最多每事件 4 片）。 */
  outsideRects: readonly Rect[]
  /** 实际视觉外边界（托盘 ∪ 可见事件，折叠态仅托盘）。 */
  visualBounds: Rect
  /** 静态占用矩形：托盘 ∪ 超出托盘部分（折叠态仅托盘）。 */
  occupiedRects: readonly Rect[]
}

/**
 * 「可以走最短直连」的判定：下标差 1 **且**落在同一行带。
 * 从 Shape 抽到此处，渲染与占用计算共用同一份邻接口径。
 */
export function isAdjacentJourneyEvent(
  aId: string,
  bId: string,
  indexOf: ReadonlyMap<string, number>
): boolean {
  const a = indexOf.get(aId)
  const b = indexOf.get(bId)
  if (a === undefined || b === undefined) return false
  if (Math.abs(a - b) !== 1) return false
  return Math.floor(a / JOURNEY_MAX_COLUMNS) === Math.floor(b / JOURNEY_MAX_COLUMNS)
}

/** 从事件矩形扣除托盘，返回托盘之外的互不重叠矩形片段。 */
export function subtractJourneyTray(rect: Rect, tray: Rect): Rect[] {
  if (!intersects(rect, tray)) return [rect]
  const left = Math.max(rect.x, tray.x)
  const top = Math.max(rect.y, tray.y)
  const right = Math.min(rect.x + rect.width, tray.x + tray.width)
  const bottom = Math.min(rect.y + rect.height, tray.y + tray.height)
  if (right <= left || bottom <= top) return [rect]
  const rectRight = rect.x + rect.width
  const rectBottom = rect.y + rect.height
  const parts: Rect[] = []
  if (rect.x < left) {
    parts.push({ x: rect.x, y: rect.y, width: left - rect.x, height: rect.height })
  }
  if (rectRight > right) {
    parts.push({ x: right, y: rect.y, width: rectRight - right, height: rect.height })
  }
  if (rect.y < top) {
    parts.push({ x: left, y: rect.y, width: right - left, height: top - rect.y })
  }
  if (rectBottom > bottom) {
    parts.push({ x: left, y: bottom, width: right - left, height: rectBottom - bottom })
  }
  return parts
}

function unionBounds(rects: readonly Rect[]): Rect {
  const first = rects[0]
  let minX = first.x
  let minY = first.y
  let maxX = first.x + first.width
  let maxY = first.y + first.height
  for (let i = 1; i < rects.length; i += 1) {
    const rect = rects[i]
    minX = Math.min(minX, rect.x)
    minY = Math.min(minY, rect.y)
    maxX = Math.max(maxX, rect.x + rect.width)
    maxY = Math.max(maxY, rect.y + rect.height)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/**
 * 由真实摆位 + Journey 事件/边/跨记录关系计算完整视觉几何。
 *
 * 公式与 `JourneyGroupShape.tsx` 原渲染逻辑逐项一致（PAD / HEADER /
 * HEAD_GAP / MIN_BOX_WIDTH / 非相邻边 / links 数量 / collapsed），区别仅在
 * 于现在由本函数统一输出，Renderer 与 Service / Layout 不再各算一份。
 */
export function computeJourneyGeometry(input: JourneyGroupGeometryInput): JourneyGeometry {
  const ordered = [...input.events].sort(
    (a, b) => a.sequence - b.sequence || a.eventId.localeCompare(b.eventId)
  )
  const indexOf = new Map<string, number>()
  ordered.forEach((event, index) => indexOf.set(event.eventId, index))

  const eventRects: JourneyEventGeometryRect[] = ordered.map((event) => {
    const localX = event.positionX - input.originX
    const localY = event.positionY - input.originY
    return {
      eventId: event.eventId,
      local: { x: localX, y: localY, width: event.width, height: event.height },
      absolute: { x: event.positionX, y: event.positionY, width: event.width, height: event.height }
    }
  })

  const contentWidth = eventRects.reduce((max, item) => Math.max(max, item.local.x + item.local.width), 0)
  const contentHeight = eventRects.reduce((max, item) => Math.max(max, item.local.y + item.local.height), 0)

  const boxWidth = Math.max(contentWidth + JOURNEY_GROUP_PAD * 2, JOURNEY_GROUP_MIN_BOX_WIDTH)
  const nonAdjacentEdgeCount = input.edges.filter(
    (edge) => !isAdjacentJourneyEvent(edge.fromEventId, edge.toEventId, indexOf)
  ).length
  const laneBase = contentHeight + JOURNEY_GROUP_LANE_BASE_OFFSET
  const laneReserve =
    nonAdjacentEdgeCount + input.links.length > 0
      ? JOURNEY_GROUP_LANE_RESERVE_BASE +
        Math.max(nonAdjacentEdgeCount - 1, 0) * JOURNEY_GROUP_LANE_SLOT_HEIGHT +
        JOURNEY_GROUP_LANE_RESERVE_TAIL
      : 0
  const boxHeight = input.collapsed
    ? JOURNEY_GROUP_HEADER + JOURNEY_GROUP_HEAD_GAP + JOURNEY_GROUP_COLLAPSED_EXTRA
    : JOURNEY_GROUP_HEADER + JOURNEY_GROUP_HEAD_GAP + contentHeight + laneReserve + JOURNEY_GROUP_PAD

  const trayLocal: Rect = { x: JOURNEY_TRAY_LOCAL_X, y: JOURNEY_TRAY_LOCAL_Y, width: boxWidth, height: boxHeight }
  const tray: Rect = {
    x: input.originX + trayLocal.x,
    y: input.originY + trayLocal.y,
    width: boxWidth,
    height: boxHeight
  }

  // 折叠态只计实际可见托盘；事件位置数据仍保留在 events 中供展开时恢复。
  const visibleEvents = input.collapsed ? [] : eventRects
  const outsideRects = visibleEvents.flatMap((item) => subtractJourneyTray(item.absolute, tray))
  const occupiedRects = [tray, ...outsideRects]
  const visualBounds = unionBounds(occupiedRects)

  return {
    originX: input.originX,
    originY: input.originY,
    collapsed: input.collapsed,
    trayLocal,
    tray,
    contentWidth,
    contentHeight,
    laneBase,
    laneReserve,
    nonAdjacentEdgeCount,
    boxWidth,
    boxHeight,
    events: eventRects,
    outsideRects,
    visualBounds,
    occupiedRects
  }
}

/**
 * 渲染层 `CanvasJourney` DTO 的统一入口：把 snake_case DTO 映射到纯几何输入。
 * `JourneyGroupShape` 与 `CanvasPage.contentRects` 都只调用这一处，杜绝两套映射。
 */
export type CanvasJourneyGeometrySource = {
  placement: { position_x: number; position_y: number; collapsed: boolean }
  events: readonly { id: string; sequence: number }[]
  edges: readonly { from_event_id: string; to_event_id: string }[]
  links: readonly { id: string; event_id: string; record_id: string }[]
  nodes: readonly {
    event_id: string | null
    position_x: number
    position_y: number
    width: number
    height: number
  }[]
}

export function computeCanvasJourneyGeometry(
  journey: CanvasJourneyGeometrySource,
  eventPreviews: ReadonlyMap<string, LiveDragPosition> = EMPTY_PREVIEWS
): JourneyGeometry {
  const placementByEvent = new Map(
    journey.nodes
      .filter((item) => item.event_id !== null)
      .map((item) => [item.event_id!, item])
  )
  return computeJourneyGeometry(
    withJourneyEventPreviews({
      originX: journey.placement.position_x,
      originY: journey.placement.position_y,
      events: journey.events.flatMap((event) => {
        const placement = placementByEvent.get(event.id)
        if (!placement) return []
        return [{
          eventId: event.id,
          sequence: event.sequence,
          positionX: placement.position_x,
          positionY: placement.position_y,
          width: placement.width,
          height: placement.height
        }]
      }),
      edges: journey.edges.map((edge) => ({
        fromEventId: edge.from_event_id,
        toEventId: edge.to_event_id
      })),
      links: journey.links.map((link) => ({
        id: link.id,
        eventId: link.event_id,
        recordId: link.record_id
      })),
      collapsed: journey.placement.collapsed
    }, eventPreviews)
  )
}

/** 与 Renderer LiveDrag Store 共用的最小世界坐标结构（避免领域层依赖 Renderer）。 */
export type LiveDragPosition = { x: number; y: number }

const EMPTY_PREVIEWS: ReadonlyMap<string, LiveDragPosition> = new Map()

/**
 * Batch 5.3：把 LiveDrag 中单个 / 多个 Event 的实时世界坐标并入统一几何输入。
 *
 * 仅替换被拖 Event 的画布绝对坐标，Group 内容原点、其余事件、业务边与
 * 跨记录 links 原样保留；后续托盘、通道、局部矩形与占用仍全部由
 * `computeJourneyGeometry` 唯一推导，不新增第二套坐标换算公式。
 */
export function withJourneyEventPreviews(
  input: JourneyGroupGeometryInput,
  previews: ReadonlyMap<string, LiveDragPosition>
): JourneyGroupGeometryInput {
  if (previews.size === 0) return input
  return {
    ...input,
    events: input.events.map((event) => {
      const preview = previews.get(event.eventId)
      return preview
        ? { ...event, positionX: preview.x, positionY: preview.y }
        : event
    })
  }
}

/**
 * 分组盒的基础尺寸（首次放置时使用，不含手动事件偏移）。
 * 必须传入首次放置前已建立的跨记录 links，否则会少算底部 lane reserve，
 * 使避让尺寸小于最终渲染尺寸。与 `computeJourneyGeometry` 同源，
 * 避免 placeJourneyOnCanvas 再维护一套公式。
 */
export function baseJourneyGroupBox(params: {
  events: readonly JourneyGeometryEvent[]
  edges: readonly JourneyGeometryEdge[]
  links: readonly JourneyGeometryLink[]
}): { width: number; height: number; originInset: typeof JOURNEY_GROUP_INSET } {
  const geometry = computeJourneyGeometry({
    originX: 0,
    originY: 0,
    events: params.events,
    edges: params.edges,
    links: params.links,
    collapsed: false
  })
  return {
    width: geometry.boxWidth,
    height: geometry.boxHeight,
    originInset: JOURNEY_GROUP_INSET
  }
}
