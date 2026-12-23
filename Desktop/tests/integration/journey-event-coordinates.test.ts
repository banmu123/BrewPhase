import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import {
  agentJourneyEvents,
  agentJourneys,
  canvases
} from '../../src/main/database/schema'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import {
  listEventPlacements,
  listPlacements
} from '../../src/main/database/repositories/canvas-journey'
import {
  eventCanvasToLocal,
  eventLocalToCanvasAbsolute
} from '../../src/shared/domain/journey-placement'

/**
 * Journey 事件坐标回归（Phase 3 Batch 0-B）：
 * - Group 行是内容原点，Event 行必须是画布绝对坐标；
 * - renderer 拖拽把局部坐标写入前必须经过 eventLocalToCanvasAbsolute；
 * - Group 平移保持事件局部坐标不变；重复拖动不累积偏移。
 */
let handle: DatabaseHandle
let dir: string
let canvas: CanvasService
let canvasId: string
let journeyId: string
let eventIds: string[]

function seedJourney(eventCount = 3): void {
  const now = Date.now()
  handle.db
    .insert(canvases)
    .values({
      id: canvasId,
      name: '坐标测试画布',
      note: '',
      isSample: false,
      createdAt: now,
      updatedAt: now
    })
    .run()

  journeyId = randomUUID()
  handle.db
    .insert(agentJourneys)
    .values({
      id: journeyId,
      title: '坐标测试 Journey',
      goal: '',
      status: 'created',
      sourceClientId: randomUUID(),
      sourceAgent: 'codex',
      model: 'test',
      workContextId: null,
      createdAt: now,
      startedAt: null,
      updatedAt: now,
      completedAt: null,
      captureMode: 'workflow_summary',
      schemaVersion: 1
    })
    .run()

  eventIds = []
  for (let index = 0; index < eventCount; index += 1) {
    const id = randomUUID()
    eventIds.push(id)
    handle.db
      .insert(agentJourneyEvents)
      .values({
        id,
        journeyId,
        sequence: index + 1,
        eventType: 'plan',
        role: 'agent',
        status: 'completed',
        evidenceLevel: 'agent_reported',
        title: `事件 ${index + 1}`,
        summary: '',
        content: '',
        reason: '',
        sourceClientId: randomUUID(),
        sourceAgent: 'codex',
        model: 'test',
        attemptId: null,
        parentEventId: null,
        idempotencyKey: randomUUID(),
        occurredAt: now,
        receivedAt: now,
        updatedAt: now,
        metadata: null
      })
      .run()
  }
}

function groupRow() {
  const row = listPlacements(handle.db, canvasId).find((item) => item.eventId === null)
  if (!row) throw new Error('missing journey group placement')
  return row
}

function eventRows() {
  return listEventPlacements(handle.db, canvasId, journeyId)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-journey-coords-'))
  handle = openDatabase(join(dir, 'test.db'))
  canvas = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
  canvasId = randomUUID()
  seedJourney(3)
  canvas.placeJourneyOnCanvas({ canvasId, journeyId })
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Journey Event 画布绝对坐标', () => {
  it('放置：事件绝对坐标 = 分组原点 + 组内局部坐标', () => {
    const group = groupRow()
    const events = eventRows()
    expect(events).toHaveLength(3)
    const bySequence = new Map<string, (typeof events)[number]>(
      events.map((row) => [row.eventId!, row])
    )
    // layoutJourneyEvents：同列连续排布（x 间隔 264+76=340），首事件在组原点
    const first = bySequence.get(eventIds[0])!
    expect(first.positionX).toBe(group.positionX)
    expect(first.positionY).toBe(group.positionY)
    const second = bySequence.get(eventIds[1])!
    expect(second.positionX).toBe(group.positionX + 340)
    expect(second.positionY).toBe(group.positionY)
    const third = bySequence.get(eventIds[2])!
    expect(third.positionX).toBe(group.positionX + 680)
    expect(third.positionY).toBe(group.positionY)
  })

  it('Event 拖动：renderer 局部坐标经换算写入绝对坐标；Group 与其他事件不变', () => {
    const group = groupRow()
    const beforeEvents = eventRows()
    const targetBefore = beforeEvents.find((row) => row.eventId === eventIds[1])!
    const otherBefore = beforeEvents.find((row) => row.eventId === eventIds[2])!
    const localBefore = eventCanvasToLocal({
      originX: group.positionX,
      originY: group.positionY,
      canvasX: targetBefore.positionX,
      canvasY: targetBefore.positionY
    })

    // 模拟 Konva 事件节点：拖动后组内局部坐标为 +200/+120
    const localAfter = { x: localBefore.x + 200, y: localBefore.y + 120 }
    const absolute = eventLocalToCanvasAbsolute({
      originX: group.positionX,
      originY: group.positionY,
      localX: localAfter.x,
      localY: localAfter.y
    })
    canvas.moveJourneyEventOnCanvas({
      canvasId,
      eventId: eventIds[1],
      positionX: absolute.x,
      positionY: absolute.y
    })

    const groupAfter = groupRow()
    expect(groupAfter.positionX).toBe(group.positionX)
    expect(groupAfter.positionY).toBe(group.positionY)

    const targetAfter = eventRows().find((row) => row.eventId === eventIds[1])!
    expect(targetAfter.positionX).toBe(absolute.x)
    expect(targetAfter.positionY).toBe(absolute.y)
    // 绝对坐标绝不是「局部坐标」：验证修复前的错误值不会出现
    expect(targetAfter.positionX).not.toBe(localAfter.x)
    expect(targetAfter.positionY).not.toBe(localAfter.y)

    const localAfterRead = eventCanvasToLocal({
      originX: groupAfter.positionX,
      originY: groupAfter.positionY,
      canvasX: targetAfter.positionX,
      canvasY: targetAfter.positionY
    })
    expect(localAfterRead.x).toBeCloseTo(localAfter.x, 9)
    expect(localAfterRead.y).toBeCloseTo(localAfter.y, 9)

    const otherAfter = eventRows().find((row) => row.eventId === eventIds[2])!
    expect(otherAfter.positionX).toBe(otherBefore.positionX)
    expect(otherAfter.positionY).toBe(otherBefore.positionY)
  })

  it('多次拖动不累积坐标偏移：每次从当前局部坐标换算，写库结果精确稳定', () => {
    const group = groupRow()
    const local = { x: 340, y: 0 }
    const absolute = eventLocalToCanvasAbsolute({
      originX: group.positionX,
      originY: group.positionY,
      localX: local.x,
      localY: local.y
    })
    const targets = [
      { x: absolute.x + 10, y: absolute.y + 5 },
      { x: absolute.x + 20, y: absolute.y + 10 },
      { x: absolute.x + 30, y: absolute.y + 15 }
    ]
    for (const target of targets) {
      canvas.moveJourneyEventOnCanvas({
        canvasId,
        eventId: eventIds[1],
        positionX: target.x,
        positionY: target.y
      })
    }
    const row = eventRows().find((item) => item.eventId === eventIds[1])!
    expect(row.positionX).toBe(absolute.x + 30)
    expect(row.positionY).toBe(absolute.y + 15)
    expect(groupRow().positionX).toBe(group.positionX)
    expect(groupRow().positionY).toBe(group.positionY)
  })

  it('Group 移动：事件绝对坐标随 delta 平移，局部坐标保持不变', () => {
    const group = groupRow()
    const before = eventRows()
    const localsBefore = new Map(
      before.map((row) => {
        const local = eventCanvasToLocal({
          originX: group.positionX,
          originY: group.positionY,
          canvasX: row.positionX,
          canvasY: row.positionY
        })
        return [row.eventId!, local]
      })
    )

    canvas.moveJourneyGroupOnCanvas({
      canvasId,
      journeyId,
      positionX: group.positionX + 120,
      positionY: group.positionY + 60
    })

    const groupAfter = groupRow()
    expect(groupAfter.positionX).toBe(group.positionX + 120)
    expect(groupAfter.positionY).toBe(group.positionY + 60)
    const after = eventRows()
    for (const row of after) {
      const local = eventCanvasToLocal({
        originX: groupAfter.positionX,
        originY: groupAfter.positionY,
        canvasX: row.positionX,
        canvasY: row.positionY
      })
      expect(local.x).toBeCloseTo(localsBefore.get(row.eventId!)!.x, 9)
      expect(local.y).toBeCloseTo(localsBefore.get(row.eventId!)!.y, 9)
    }
  })

  it('拒绝非有限坐标，不污染已保存的摆位', () => {
    const before = eventRows().find((row) => row.eventId === eventIds[1])!
    expect(() =>
      canvas.moveJourneyEventOnCanvas({
        canvasId,
        eventId: eventIds[1],
        positionX: Number.NaN,
        positionY: 0
      })
    ).toThrow()
    const after = eventRows().find((row) => row.eventId === eventIds[1])!
    expect(after.positionX).toBe(before.positionX)
    expect(after.positionY).toBe(before.positionY)
  })
})
