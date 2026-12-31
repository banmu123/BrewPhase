import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { agentJourneyEvents, agentJourneys, canvases } from '../../src/main/database/schema'
import {
  getGroupPlacement,
  listEventPlacements,
  moveJourneyEvent,
  moveJourneyGroup,
  type JourneyPlacementCas
} from '../../src/main/database/repositories/canvas-journey'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { isApplicationError } from '../../src/main/application/errors'
import { canvasLiveDragKey } from '../../src/renderer/src/features/canvas/canvas-live-drag'
import { JourneyDragGuard } from '../../src/renderer/src/features/canvas/canvas-journey-drag-guard'

/**
 * Batch 5.4：Journey 拖动取消抑制、实体级序列 / 提交队列与 SQLite CAS 保护。
 */
let dir: string
let handle: DatabaseHandle
let canvasId: string
let journeyId: string
let eventIds: string[]
let cas: JourneyPlacementCas
let eventCas: JourneyPlacementCas
const BASE = { x: 400, y: 300 }
const NOW = 1_800_000_000_000

function seed(): void {
  const now = Date.now()
  canvasId = randomUUID()
  journeyId = randomUUID()
  handle.db.insert(canvases).values({
    id: canvasId, name: 'CAS 测试画布', note: '', isSample: false, createdAt: now, updatedAt: now
  }).run()
  handle.db.insert(agentJourneys).values({
    id: journeyId,
    title: 'CAS 流程',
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
  }).run()
  eventIds = [1, 2].map((sequence) => {
    const id = randomUUID()
    handle.db.insert(agentJourneyEvents).values({
      id,
      journeyId,
      sequence,
      eventType: 'plan',
      role: 'agent',
      status: 'completed',
      evidenceLevel: 'agent_reported',
      title: `事件 ${sequence}`,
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
    }).run()
    return id
  })
  handle.sqlite.prepare(
    `insert into canvas_journey_placements
      (id, canvas_id, journey_id, event_id, position_x, position_y, width, height, z_index, collapsed, is_position_manual, updated_at)
     values (?,?,?,?,?,?,?,?,0,0,0,?)`
  ).run(randomUUID(), canvasId, journeyId, null, BASE.x, BASE.y, 640, 248, NOW)
  handle.sqlite.prepare(
    `insert into canvas_journey_placements
      (id, canvas_id, journey_id, event_id, position_x, position_y, width, height, z_index, collapsed, is_position_manual, updated_at)
     values (?,?,?,?,?,?,?,?,0,0,0,?)`
  ).run(randomUUID(), canvasId, journeyId, eventIds[0], BASE.x, BASE.y, 264, 160, NOW)
  handle.sqlite.prepare(
    `insert into canvas_journey_placements
      (id, canvas_id, journey_id, event_id, position_x, position_y, width, height, z_index, collapsed, is_position_manual, updated_at)
     values (?,?,?,?,?,?,?,?,0,0,0,?)`
  ).run(randomUUID(), canvasId, journeyId, eventIds[1], BASE.x + 340, BASE.y, 264, 160, NOW)
  cas = { expectedPositionX: BASE.x, expectedPositionY: BASE.y, expectedUpdatedAt: NOW }
  eventCas = { expectedPositionX: BASE.x, expectedPositionY: BASE.y, expectedUpdatedAt: NOW }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-b54-cas-'))
  handle = openDatabase(join(dir, 'test.db'))
  seed()
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Repository CAS（SQL WHERE 原子比对，零迁移）', () => {
  it('CAS 成功：返回权威分组行，事件行按 delta 同步平移', () => {
    const updated = moveJourneyGroup(handle.db, {
      canvasId, journeyId, positionX: 510, positionY: 360, now: NOW + 10, manual: true, expected: cas
    })
    expect(updated).not.toBeNull()
    expect(updated!.positionX).toBe(510)
    expect(updated!.positionY).toBe(360)
    expect(updated!.updatedAt).toBe(NOW + 10)
    const events = listEventPlacements(handle.db, canvasId, journeyId)
      .sort((a, b) => a.positionX - b.positionX)
    expect(events.map((e) => [e.positionX, e.positionY])).toEqual([[510, 360], [850, 360]])
  })

  it('CAS 坐标冲突：不写库并抛 STALE_RECORD', () => {
    expect(() => moveJourneyGroup(handle.db, {
      canvasId, journeyId, positionX: 600, positionY: 400, now: NOW + 10, manual: true,
      expected: { expectedPositionX: BASE.x + 1, expectedPositionY: BASE.y, expectedUpdatedAt: NOW }
    })).toThrow(/STALE_RECORD/)
    expect(getGroupPlacement(handle.db, canvasId, journeyId)!.positionX).toBe(BASE.x)
  })

  it('CAS 时间戳冲突：坐标相同但其他状态（collapse）变化时拒绝', () => {
    handle.sqlite.prepare('update canvas_journey_placements set collapsed = 1, updated_at = ? where canvas_id = ? and event_id is null')
      .run(NOW + 1, canvasId)
    expect(() => moveJourneyGroup(handle.db, {
      canvasId, journeyId, positionX: 600, positionY: 400, now: NOW + 10, manual: true, expected: cas
    })).toThrow(/STALE_RECORD/)
    expect(getGroupPlacement(handle.db, canvasId, journeyId)!.positionX).toBe(BASE.x)
  })

  it('Event CAS 成功 / 坐标冲突 / 时间戳冲突，分组行不受影响', () => {
    const updated = moveJourneyEvent(handle.db, {
      canvasId, eventId: eventIds[0], positionX: 460, positionY: 260, now: NOW + 10, manual: true, expected: eventCas
    })
    expect(updated!.positionX).toBe(460)
    expect(updated!.updatedAt).toBe(NOW + 10)
    expect(getGroupPlacement(handle.db, canvasId, journeyId)!.positionX).toBe(BASE.x)
    expect(() => moveJourneyEvent(handle.db, {
      canvasId, eventId: eventIds[0], positionX: 999, positionY: 999, now: NOW + 20, manual: true, expected: eventCas
    })).toThrow(/STALE_RECORD/)
    expect(() => moveJourneyEvent(handle.db, {
      canvasId, eventId: eventIds[1], positionX: 999, positionY: 999, now: NOW + 20, manual: true,
      expected: { expectedPositionX: BASE.x + 340, expectedPositionY: BASE.y, expectedUpdatedAt: NOW + 1 }
    })).toThrow(/STALE_RECORD/)
  })

  it('旧调用方不传 expected：保持原有无条件写入兼容行为', () => {
    const updated = moveJourneyGroup(handle.db, {
      canvasId, journeyId, positionX: 700, positionY: 500, now: NOW + 10, manual: true
    })
    expect(updated!.positionX).toBe(700)
    const event = moveJourneyEvent(handle.db, {
      canvasId, eventId: eventIds[0], positionX: 700, positionY: 500, now: NOW + 20, manual: true
    })
    expect(event!.positionX).toBe(700)
  })

  it('目标记录不存在：返回 null（Service 映射 NOT_FOUND）', () => {
    expect(moveJourneyGroup(handle.db, {
      canvasId, journeyId: randomUUID(), positionX: 1, positionY: 2, now: NOW + 1, manual: true, expected: cas
    })).toBeNull()
    expect(moveJourneyEvent(handle.db, {
      canvasId, eventId: randomUUID(), positionX: 1, positionY: 2, now: NOW + 1, manual: true, expected: eventCas
    })).toBeNull()
  })
})

describe('CanvasService STALE_RECORD 映射与权威返回值', () => {
  it('CAS 冲突映射为 ApplicationError(STALE_RECORD)，成功返回权威摆位', () => {
    const service = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
    const first = service.moveJourneyGroupOnCanvas({
      canvasId, journeyId, positionX: 500, positionY: 350, expected: cas
    })
    expect(first.position_x).toBe(500)
    expect(first.position_y).toBe(350)
    let caught: unknown = null
    try {
      service.moveJourneyGroupOnCanvas({
        canvasId, journeyId, positionX: 900, positionY: 900, expected: cas
      })
    } catch (cause) {
      caught = cause
    }
    expect(isApplicationError(caught)).toBe(true)
    expect((caught as Error).message).toContain('STALE_RECORD')
    expect(getGroupPlacement(handle.db, canvasId, journeyId)!.positionX).toBe(500)
  })
})

describe('JourneyDragGuard：实体级序列、提交队列与取消抑制', () => {
  it('dragSeq 按实体隔离，新拖动使旧回调失效', () => {
    const guard = new JourneyDragGuard()
    const group = canvasLiveDragKey.journey('j1')
    const event = canvasLiveDragKey.journeyEvent('e1')
    const groupSeq = guard.beginDrag(group)
    const eventSeq = guard.beginDrag(event)
    expect(groupSeq).toBe(1)
    expect(eventSeq).toBe(1) // 不同实体互不干扰
    expect(guard.isLatest(group, groupSeq)).toBe(true)
    guard.beginDrag(group)
    expect(guard.isLatest(group, groupSeq)).toBe(false)
    expect(guard.isLatest(event, eventSeq)).toBe(true)
    guard.clearAll()
    expect(guard.isLatest(event, eventSeq)).toBe(false)
  })

  it('suppressCommit 抑制一次 stopDrag 引发的 dragend，且不误伤其他实体', () => {
    const guard = new JourneyDragGuard()
    const group = canvasLiveDragKey.journey('j1')
    const event = canvasLiveDragKey.journeyEvent('e1')
    guard.suppressCommit(group)
    expect(guard.consumeSuppressedCommit(group)).toBe(true)
    expect(guard.consumeSuppressedCommit(group)).toBe(false)
    guard.suppressCommit(group)
    guard.clearSuppression(group)
    expect(guard.consumeSuppressedCommit(group)).toBe(false)
    expect(guard.consumeSuppressedCommit(event)).toBe(false)
  })

  it('同一实体提交按入队顺序执行，不同实体并行', async () => {
    const guard = new JourneyDragGuard()
    const a = canvasLiveDragKey.journey('j1')
    const b = canvasLiveDragKey.journeyEvent('e1')
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const pA1 = guard.enqueueCommit(a, async () => {
      order.push('a1-start')
      await firstGate
      order.push('a1-end')
      return 'a1'
    })
    const pA2 = guard.enqueueCommit(a, async () => { order.push('a2'); return 'a2' })
    const pB1 = guard.enqueueCommit(b, async () => { order.push('b1'); return 'b1' })
    await Promise.resolve()
    expect(order).toContain('b1')
    expect(order).not.toContain('a2')
    releaseFirst()
    expect(await pA1).toBe('a1')
    expect(await pA2).toBe('a2')
    expect(await pB1).toBe('b1')
    expect(order.indexOf('a1-end')).toBeLessThan(order.indexOf('a2'))
  })

  it('提交队列失败后不中断，后续提交仍可执行', async () => {
    const guard = new JourneyDragGuard()
    const key = canvasLiveDragKey.journey('j1')
    const first = guard.enqueueCommit(key, async () => { throw new Error('STALE_RECORD: conflict') })
    const second = guard.enqueueCommit(key, async () => 'ok')
    await expect(first).rejects.toThrow(/STALE_RECORD/)
    await expect(second).resolves.toBe('ok')
  })
})

describe('Batch 6.1：JourneyPlacementCas 扩展（expectedIsPositionManual）', () => {
  it('Event CAS：expectedIsPositionManual 不匹配由 SQL WHERE 拒绝；匹配成功；省略保持旧语义', () => {
    // 当前行 manual=false（种子数据），expected 要求 manual=true → SQL WHERE 不命中 → STALE_RECORD，零写入
    expect(() =>
      moveJourneyEvent(handle.db, {
        canvasId,
        eventId: eventIds[0],
        positionX: 460,
        positionY: 260,
        now: NOW + 10,
        manual: true,
        expected: { ...eventCas, expectedIsPositionManual: true }
      })
    ).toThrow(/STALE_RECORD/)
    expect(
      listEventPlacements(handle.db, canvasId, journeyId).find(
        (row) => row.eventId === eventIds[0]
      )!.positionX
    ).toBe(BASE.x)

    // expected 与当前一致（manual=false）→ SQL 命中，拖动路径照常把 manual 写为 true
    const updated = moveJourneyEvent(handle.db, {
      canvasId,
      eventId: eventIds[0],
      positionX: 460,
      positionY: 260,
      now: NOW + 10,
      manual: true,
      expected: { ...eventCas, expectedIsPositionManual: false }
    })
    expect(updated).not.toBeNull()
    expect(updated!.positionX).toBe(460)
    expect(updated!.isPositionManual).toBe(true)

    // 省略 expectedIsPositionManual（旧调用方）：SQL 不追加 manual 条件，manual 已为 true 仍可成功
    const legacy = moveJourneyEvent(handle.db, {
      canvasId,
      eventId: eventIds[0],
      positionX: 470,
      positionY: 270,
      now: NOW + 20,
      manual: true,
      expected: {
        expectedPositionX: 460,
        expectedPositionY: 260,
        expectedUpdatedAt: NOW + 10
      }
    })
    expect(legacy).not.toBeNull()
    expect(legacy!.positionX).toBe(470)
    expect(legacy!.isPositionManual).toBe(true)
  })

  it('Group CAS：expectedIsPositionManual 不匹配时拒绝且事件行不移动；匹配时照常平移', () => {
    expect(() =>
      moveJourneyGroup(handle.db, {
        canvasId,
        journeyId,
        positionX: 510,
        positionY: 360,
        now: NOW + 10,
        manual: true,
        expected: { ...cas, expectedIsPositionManual: true }
      })
    ).toThrow(/STALE_RECORD/)
    expect(getGroupPlacement(handle.db, canvasId, journeyId)!.positionX).toBe(BASE.x)

    const updated = moveJourneyGroup(handle.db, {
      canvasId,
      journeyId,
      positionX: 510,
      positionY: 360,
      now: NOW + 10,
      manual: true,
      expected: { ...cas, expectedIsPositionManual: false }
    })
    expect(updated).not.toBeNull()
    expect(updated!.positionX).toBe(510)
    expect(updated!.isPositionManual).toBe(true)
    const events = listEventPlacements(handle.db, canvasId, journeyId).sort(
      (a, b) => a.positionX - b.positionX
    )
    expect(events.map((row) => [row.positionX, row.positionY])).toEqual([
      [510, 360],
      [850, 360]
    ])
    expect(events.every((row) => row.isPositionManual)).toBe(true)
  })
})
