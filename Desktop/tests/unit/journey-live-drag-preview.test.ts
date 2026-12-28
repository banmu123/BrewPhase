import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  computeCanvasJourneyGeometry,
  withJourneyEventPreviews,
  type CanvasJourneyGeometrySource,
  type JourneyGroupGeometryInput,
  type LiveDragPosition
} from '../../src/shared/domain/journey-placement-geometry'
import { JOURNEY_GROUP_HEADER, JOURNEY_GROUP_HEAD_GAP, JOURNEY_GROUP_PAD } from '../../src/shared/domain/journey-layout'
import {
  canvasLiveDragKey,
  liveDrag,
  type ChangedLiveDragKeys
} from '../../src/renderer/src/features/canvas/canvas-live-drag'

/**
 * Batch 5.3：Journey 实时拖动预览的统一几何输入与 LiveDrag Store 行为。
 * 预览坐标全部为世界坐标；Group 预览只写 journey: key，
 * Event 预览只写 journey-event: key，二者与 node: key 严格隔离。
 */
const ORIGIN = { x: 500, y: 400 }
const EVENT_W = 264
const EVENT_H = 160

function dto(): CanvasJourneyGeometrySource {
  return {
    placement: { position_x: ORIGIN.x, position_y: ORIGIN.y, collapsed: false },
    events: [{ id: 'e1', sequence: 1 }, { id: 'e2', sequence: 2 }],
    edges: [{ from_event_id: 'e1', to_event_id: 'e2' }],
    links: [{ id: 'l1', event_id: 'e1', record_id: 'r1' }],
    nodes: [
      { event_id: null, position_x: ORIGIN.x, position_y: ORIGIN.y, width: 640, height: 248 },
      { event_id: 'e1', position_x: ORIGIN.x, position_y: ORIGIN.y, width: EVENT_W, height: EVENT_H },
      { event_id: 'e2', position_x: ORIGIN.x + 340, position_y: ORIGIN.y, width: EVENT_W, height: EVENT_H }
    ]
  }
}

describe('withJourneyEventPreviews / computeCanvasJourneyGeometry 预览一致性', () => {
  it('空预览返回原输入引用，基础几何不增加 lane reserve', () => {
    const input: JourneyGroupGeometryInput = {
      originX: ORIGIN.x,
      originY: ORIGIN.y,
      events: [{ eventId: 'e1', sequence: 1, positionX: ORIGIN.x, positionY: ORIGIN.y, width: EVENT_W, height: EVENT_H }],
      edges: [],
      links: [],
      collapsed: false
    }
    expect(withJourneyEventPreviews(input, new Map())).toBe(input)
    const base = computeCanvasJourneyGeometry(dto())
    // dto 含 1 条跨记录 link → 60px lane reserve（Batch 5.2.1 口径）
    expect(base.laneReserve).toBe(60)
    expect(base.tray.x).toBe(ORIGIN.x - JOURNEY_GROUP_PAD)
    expect(base.tray.y).toBe(ORIGIN.y - JOURNEY_GROUP_HEADER - JOURNEY_GROUP_HEAD_GAP)
    expect(base.boxWidth).toBe(640)
    expect(base.boxHeight).toBe(
      JOURNEY_GROUP_HEADER + JOURNEY_GROUP_HEAD_GAP + EVENT_H + 60 + JOURNEY_GROUP_PAD
    )
  })

  it('单个 Event 预览只替换其绝对坐标，Group 原点/其余事件/边/links 不变', () => {
    const previews = new Map<string, LiveDragPosition>([['e1', { x: ORIGIN.x - 40, y: ORIGIN.y + 70 }]])
    const base = computeCanvasJourneyGeometry(dto())
    const preview = computeCanvasJourneyGeometry(dto(), previews)

    expect(preview.originX).toBe(base.originX)
    expect(preview.originY).toBe(base.originY)
    expect(preview.tray.x).toBe(base.tray.x)
    expect(preview.tray.y).toBe(base.tray.y)
    expect(preview.laneReserve).toBe(base.laneReserve)
    expect(preview.events.find((item) => item.eventId === 'e1')!.absolute).toEqual({
      x: ORIGIN.x - 40, y: ORIGIN.y + 70, width: EVENT_W, height: EVENT_H
    })
    expect(preview.events.find((item) => item.eventId === 'e1')!.local).toEqual({
      x: -40, y: 70, width: EVENT_W, height: EVENT_H
    })
    expect(preview.events.find((item) => item.eventId === 'e2')).toEqual(
      base.events.find((item) => item.eventId === 'e2')
    )
    // 越界 Event 产生 outsideRects，托盘随内容高度扩张，公式仍来自统一 Geometry Domain
    expect(preview.outsideRects.length).toBeGreaterThan(0)
    expect(preview.contentHeight).toBe(230)
    expect(preview.laneBase).toBe(base.laneBase + 70)
    expect(preview.boxHeight).toBe(base.boxHeight + 70)
    expect(preview.occupiedRects).toEqual([preview.tray, ...preview.outsideRects])
  })

  it('未知 Event ID 的预览被忽略，不产生额外几何变化', () => {
    const base = computeCanvasJourneyGeometry(dto())
    const preview = computeCanvasJourneyGeometry(dto(), new Map([['unknown', { x: 1, y: 2 }]]))
    expect(preview).toEqual(base)
  })
})

describe('Journey 实时拖动预览的 LiveDrag 状态流', () => {
  let rafQueue: Array<() => void>
  let rafCalls: number
  let cancelCalls: number
  let changed: ChangedLiveDragKeys[]
  let unsubscribes: Array<() => void>

  beforeEach(() => {
    rafQueue = []
    rafCalls = 0
    cancelCalls = 0
    changed = []
    unsubscribes = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: () => void) => {
      rafCalls += 1
      rafQueue.push(cb)
      return rafQueue.length
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
      cancelCalls += 1
      rafQueue.splice(id - 1, 1)
    }))
    liveDrag.clearAll()
  })

  afterEach(() => {
    for (const unsubscribe of unsubscribes) unsubscribe()
    liveDrag.clearAll()
    vi.unstubAllGlobals()
  })

  function flushFrame(): void {
    const pending = [...rafQueue]
    rafQueue = []
    for (const cb of pending) cb()
  }

  it('Group 预览：同帧多次写合并为最后值，仅通知 journey: key，clear 后无残留', () => {
    const key = canvasLiveDragKey.journey('j1')
    const eventKey = canvasLiveDragKey.journeyEvent('e1')
    const groupListener = vi.fn()
    const eventListener = vi.fn()
    const unsubGroup = liveDrag.subscribeKey(key, groupListener)
    const unsubEvent = liveDrag.subscribeKey(eventKey, eventListener)
    unsubscribes.push(unsubGroup, unsubEvent, liveDrag.subscribeChanged((set) => changed.push(set)))

    liveDrag.set(key, 100, 100)
    liveDrag.set(key, 200, 220)
    liveDrag.set(key, 610, 320)
    expect(rafCalls).toBe(1)
    flushFrame()
    expect(groupListener).toHaveBeenCalledTimes(1)
    expect(groupListener).toHaveBeenCalledWith({ x: 610, y: 320 })
    expect(eventListener).not.toHaveBeenCalled()
    expect(liveDrag.getKeySnapshot(eventKey)).toBeNull()
    expect(changed).toEqual([new Set([key])])

    liveDrag.clear(key)
    expect(groupListener).toHaveBeenLastCalledWith(null)
    expect(liveDrag.getKeySnapshot(key)).toBeNull()
    expect(liveDrag.getSnapshot().size).toBe(0)
  })

  it('Event 预览：只写 journey-event: key，Group 与 node 命名空间不受影响', () => {
    const groupKey = canvasLiveDragKey.journey('shared')
    const eventKey = canvasLiveDragKey.journeyEvent('shared')
    const nodeKey = canvasLiveDragKey.node('shared')
    const groupListener = vi.fn()
    const eventListener = vi.fn()
    unsubscribes.push(
      liveDrag.subscribeKey(groupKey, groupListener),
      liveDrag.subscribeKey(eventKey, eventListener),
      liveDrag.subscribeChanged((set) => changed.push(set))
    )

    liveDrag.set(eventKey, 700, 500)
    flushFrame()
    expect(eventListener).toHaveBeenCalledTimes(1)
    expect(eventListener).toHaveBeenCalledWith({ x: 700, y: 500 })
    expect(groupListener).not.toHaveBeenCalled()
    expect(liveDrag.getKeySnapshot(groupKey)).toBeNull()
    expect(liveDrag.getKeySnapshot(nodeKey)).toBeNull()
    expect(changed).toEqual([new Set([eventKey])])

    liveDrag.clear(eventKey)
    expect(eventListener).toHaveBeenLastCalledWith(null)
    expect(changed[1]).toEqual(new Set([eventKey]))
    expect(liveDrag.getKeySnapshot(groupKey)).toBeNull()
  })

  it('多个 Journey 并存时各自 key 独立，clearAll 取消 pending RAF 并通知全部订阅者', () => {
    const a = canvasLiveDragKey.journey('jA')
    const b = canvasLiveDragKey.journey('jB')
    const aListener = vi.fn()
    const bListener = vi.fn()
    unsubscribes.push(
      liveDrag.subscribeKey(a, aListener),
      liveDrag.subscribeKey(b, bListener)
    )
    liveDrag.set(a, 10, 20)
    liveDrag.set(b, 30, 40)
    flushFrame()
    liveDrag.set(a, 99, 99) // pending 帧

    liveDrag.clearAll()
    expect(cancelCalls).toBe(1)
    expect(rafQueue).toHaveLength(0)
    expect(aListener).toHaveBeenLastCalledWith(null)
    expect(bListener).toHaveBeenLastCalledWith(null)
    expect(liveDrag.getSnapshot().size).toBe(0)
    expect(liveDrag.getChangedSnapshot()).toEqual(new Set([a, b]))
  })
})
