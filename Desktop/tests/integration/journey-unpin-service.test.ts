import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { agentJourneyEvents, agentJourneys, canvases } from '../../src/main/database/schema'
import * as journeyRepo from '../../src/main/database/repositories/canvas-journey'
import type { CanvasJourneyUnpinExpectedGroup } from '../../src/shared/contracts'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { isApplicationError } from '../../src/main/application/errors'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'

/**
 * Phase 3 Batch 6.2：Journey Manual Unpin Service 集成测试。
 *
 * 全部使用真实 SQLite 文件与真实 Repository / Service；并发场景通过注入的
 * 时间源钩子（`clock.beforeNow`）在「Service 读取权威快照之后、Repository 事务
 * 执行之前」修改数据库，模拟真实竞态；事务中途失败通过真实 SQLite 触发器注入。
 */

let dir: string
let handle: DatabaseHandle
let service: CanvasService
let events: ApplicationEvents
let emitted: string[]
let canvasId: string
let journeyId: string
let eventIds: string[]
const clock: { value: number; beforeNow: (() => void) | null } = {
  value: 1_900_000_000_000,
  beforeNow: null
}

function seedJourney(eventCount: number): void {
  const now = Date.now()
  handle.db
    .insert(canvases)
    .values({
      id: canvasId,
      name: 'Unpin Service 画布',
      note: '',
      isSample: false,
      createdAt: now,
      updatedAt: now
    })
    .run()
  handle.db
    .insert(agentJourneys)
    .values({
      id: journeyId,
      title: 'Unpin Service Journey',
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
  for (let index = 0; index < eventCount; index += 1) {
    insertEvent(eventIds[index] ?? randomUUID(), journeyId, index + 1)
  }
}

function insertEvent(id: string, ownerJourneyId: string, sequence: number): void {
  const now = Date.now()
  handle.db
    .insert(agentJourneyEvents)
    .values({
      id,
      journeyId: ownerJourneyId,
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
    })
    .run()
}

function insertJourney(id: string): void {
  const now = Date.now()
  handle.db
    .insert(agentJourneys)
    .values({
      id,
      title: `辅助 Journey ${id.slice(0, 6)}`,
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
}

function compareEventId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function groupRow() {
  const row = journeyRepo.getGroupPlacement(handle.db, canvasId, journeyId)
  if (!row) throw new Error('missing journey group placement')
  return row
}

function eventRowsSorted() {
  return journeyRepo
    .listEventPlacements(handle.db, canvasId, journeyId)
    .sort((a, b) => compareEventId(a.eventId!, b.eventId!))
}

function eventRow(eventId: string) {
  const row = journeyRepo
    .listEventPlacements(handle.db, canvasId, journeyId)
    .find((item) => item.eventId === eventId)
  if (!row) throw new Error(`missing event placement ${eventId}`)
  return row
}

function setManual(eventId: string | null, manual: boolean, targetJourneyId = journeyId): void {
  handle.sqlite
    .prepare(
      `update canvas_journey_placements set is_position_manual = ?
       where canvas_id = ? and journey_id = ? and event_id is ?`
    )
    .run(manual ? 1 : 0, canvasId, targetJourneyId, eventId)
}

function setAllManual(manual: boolean): void {
  handle.sqlite
    .prepare(
      `update canvas_journey_placements set is_position_manual = ?
       where canvas_id = ? and journey_id = ?`
    )
    .run(manual ? 1 : 0, canvasId, journeyId)
}

/** Service 返回的 DTO 权威快照（经过同一套 DTO 映射，可直接与结果比对）。 */
function dtoSnapshot() {
  const placed = service
    .journeysForCanvas(canvasId)
    .find((item) => item.placement.journey_id === journeyId)
  if (!placed) throw new Error('journey not on canvas')
  return {
    group: placed.placement,
    events: [...placed.nodes].sort((a, b) => compareEventId(a.event_id!, b.event_id!))
  }
}

function currentEventDto(eventId: string) {
  const row = dtoSnapshot().events.find((item) => item.event_id === eventId)
  if (!row) throw new Error(`missing event DTO ${eventId}`)
  return row
}

function expectedSnapshot(): CanvasJourneyUnpinExpectedGroup {
  const group = groupRow()
  return {
    group: {
      positionX: group.positionX,
      positionY: group.positionY,
      updatedAt: group.updatedAt
    },
    events: eventRowsSorted().map((row) => ({
      eventId: row.eventId!,
      positionX: row.positionX,
      positionY: row.positionY,
      updatedAt: row.updatedAt
    }))
  }
}

function rawRows() {
  return journeyRepo.listPlacements(handle.db, canvasId)
}

function changeLogCount(): number {
  return (handle.sqlite.prepare('select count(*) as n from change_log').get() as { n: number }).n
}

function canvasUpdatedAt(): number {
  return (
    handle.sqlite.prepare('select updated_at from canvases where id = ?').get(canvasId) as {
      updated_at: number
    }
  ).updated_at
}

function canvasEmits(): number {
  return emitted.filter((domain) => domain === 'canvas').length
}

function catchError(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected operation to throw, but it succeeded')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-journey-unpin-service-'))
  handle = openDatabase(join(dir, 'test.db'))
  events = new ApplicationEvents()
  emitted = []
  events.onChanged((domain) => emitted.push(domain))
  clock.value = 1_900_000_000_000
  clock.beforeNow = null
  service = new CanvasService(handle.db, handle.deviceId, events, undefined, () => {
    const hook = clock.beforeNow
    clock.beforeNow = null
    hook?.()
    return clock.value
  })
  canvasId = randomUUID()
  journeyId = randomUUID()
  eventIds = Array.from({ length: 3 }, () => randomUUID())
  seedJourney(3)
  service.placeJourneyOnCanvas({ canvasId, journeyId })
  emitted.length = 0
})

afterEach(() => {
  clock.beforeNow = null
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

// ================================================================
// A. 单 Event Service
// ================================================================

describe('Batch 6.2：单 Event Unpin Service', () => {
  it('固定 Event 成功解除：返回权威 before/after，DB 与 after 一致，只广播一次', () => {
    setManual(eventIds[1], true)
    const beforeDto = currentEventDto(eventIds[1])
    clock.value = 1_900_000_001_000
    emitted.length = 0

    const result = service.unpinJourneyEventOnCanvas({
      canvasId,
      journeyId,
      eventId: eventIds[1]
    })

    expect(result.kind).toBe('event')
    expect(result.canvasId).toBe(canvasId)
    expect(result.journeyId).toBe(journeyId)
    expect(result.eventId).toBe(eventIds[1])
    expect(result.changed).toBe(true)
    expect(result.snapshot.kind).toBe('event')
    expect(result.snapshot.eventId).toBe(eventIds[1])
    expect(result.snapshot.changed).toBe(true)
    expect(result.snapshot.before).toEqual(beforeDto)
    expect(result.snapshot.before.is_position_manual).toBe(true)
    expect(result.snapshot.after).toEqual({
      ...beforeDto,
      is_position_manual: false,
      updated_at: 1_900_000_001_000
    })
    // DB 权威状态与 after 完全一致
    expect(currentEventDto(eventIds[1])).toEqual(result.snapshot.after)
    // 解除固定后 Group 自动移动资格为真（Group 与其他事件均未固定）
    expect(result.groupAutoMovable).toBe(true)
    expect(result.group.is_position_manual).toBe(false)
    expect(canvasEmits()).toBe(1)
    // 返回值为纯 JSON（Electron 结构化克隆安全）
    expect(JSON.parse(JSON.stringify(result))).toEqual(result)
  })

  it('坐标 / 尺寸 / 折叠保持不变；Group Manual 与其他 Event 不受影响', () => {
    setManual(null, true)
    setManual(eventIds[0], true)
    setManual(eventIds[1], true)
    const beforeGroup = dtoSnapshot().group
    const beforeOthers = {
      first: currentEventDto(eventIds[0]),
      third: currentEventDto(eventIds[2])
    }
    const beforeTarget = currentEventDto(eventIds[1])
    emitted.length = 0

    const result = service.unpinJourneyEventOnCanvas({
      canvasId,
      journeyId,
      eventId: eventIds[1]
    })

    expect(result.changed).toBe(true)
    // 坐标 / 尺寸 / 折叠不变
    expect(result.snapshot.after.position_x).toBe(beforeTarget.position_x)
    expect(result.snapshot.after.position_y).toBe(beforeTarget.position_y)
    expect(result.snapshot.after.width).toBe(beforeTarget.width)
    expect(result.snapshot.after.height).toBe(beforeTarget.height)
    expect(result.snapshot.after.collapsed).toBe(beforeTarget.collapsed)
    // Group 行（manual / 坐标 / updated_at）完全不变
    expect(dtoSnapshot().group).toEqual(beforeGroup)
    expect(result.group).toEqual(beforeGroup)
    // 其他 Event 完全不变
    expect(currentEventDto(eventIds[0])).toEqual(beforeOthers.first)
    expect(currentEventDto(eventIds[2])).toEqual(beforeOthers.third)
    // Group 仍固定且 E0 仍固定 → 派生资格仍为不可自动移动
    expect(result.groupAutoMovable).toBe(false)
    expect(canvasEmits()).toBe(1)
  })

  it('已经未固定时幂等成功 changed:false：零写入、updated_at 不推进、不广播', () => {
    const beforeRow = eventRow(eventIds[0])
    const beforeDto = currentEventDto(eventIds[0])
    emitted.length = 0

    const result = service.unpinJourneyEventOnCanvas({
      canvasId,
      journeyId,
      eventId: eventIds[0]
    })

    expect(result.changed).toBe(false)
    expect(result.snapshot.changed).toBe(false)
    expect(result.snapshot.before).toEqual(beforeDto)
    expect(result.snapshot.after).toEqual(beforeDto)
    expect(eventRow(eventIds[0])).toEqual(beforeRow)
    expect(eventRow(eventIds[0]).updatedAt).toBe(beforeRow.updatedAt)
    expect(canvasEmits()).toBe(0)
  })

  it('不存在的 Journey 返回 NOT_FOUND（零写入、不广播）', () => {
    setManual(eventIds[0], true)
    const before = rawRows()
    emitted.length = 0

    const error = catchError(() =>
      service.unpinJourneyEventOnCanvas({
        canvasId,
        journeyId: randomUUID(),
        eventId: eventIds[0]
      })
    )

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('NOT_FOUND')
    expect((error as Error).message).toMatch(/journey .* is not on canvas/)
    expect(rawRows()).toEqual(before)
    expect(canvasEmits()).toBe(0)
  })

  it('不存在的 Event 返回 NOT_FOUND（零写入、不广播）', () => {
    setManual(eventIds[0], true)
    const before = rawRows()
    emitted.length = 0

    const error = catchError(() =>
      service.unpinJourneyEventOnCanvas({
        canvasId,
        journeyId,
        eventId: randomUUID()
      })
    )

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('NOT_FOUND')
    expect((error as Error).message).toMatch(/has no placement on journey/)
    expect(rawRows()).toEqual(before)
    expect(canvasEmits()).toBe(0)
  })

  it('Event 不属于目标 Journey 返回 NOT_FOUND，其他 Journey 的固定行原样保留', () => {
    const otherJourneyId = randomUUID()
    insertJourney(otherJourneyId)
    const otherEventId = randomUUID()
    insertEvent(otherEventId, otherJourneyId, 1)
    journeyRepo.placeJourney(handle.db, {
      canvasId,
      journeyId: otherJourneyId,
      group: { positionX: 4000, positionY: 4000, width: 240, height: 100 },
      nodes: [{ eventId: otherEventId, positionX: 4000, positionY: 4000, width: 200, height: 100 }],
      now: 2_000
    })
    setManual(otherEventId, true, otherJourneyId)
    setManual(eventIds[0], true)
    const beforeOther = rawRows().filter((row) => row.journeyId === otherJourneyId)
    const beforeOwn = rawRows().filter((row) => row.journeyId === journeyId)
    emitted.length = 0

    const error = catchError(() =>
      service.unpinJourneyEventOnCanvas({
        canvasId,
        journeyId,
        eventId: otherEventId
      })
    )

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('NOT_FOUND')
    expect(rawRows().filter((row) => row.journeyId === otherJourneyId)).toEqual(beforeOther)
    expect(rawRows().filter((row) => row.journeyId === journeyId)).toEqual(beforeOwn)
    expect(canvasEmits()).toBe(0)
  })

  it('Canvas 不存在返回 NOT_FOUND（不触碰数据库）', () => {
    const before = rawRows()
    emitted.length = 0

    const error = catchError(() =>
      service.unpinJourneyEventOnCanvas({
        canvasId: randomUUID(),
        journeyId,
        eventId: eventIds[0]
      })
    )

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('NOT_FOUND')
    expect((error as Error).message).toMatch(/canvas .* not found/)
    expect(rawRows()).toEqual(before)
    expect(canvasEmits()).toBe(0)
  })

  it('expected 基线过期（并发拖动后旧基线）：STALE_RECORD，零写入、不广播', () => {
    setManual(eventIds[0], true)
    const staleBaseline = {
      positionX: eventRow(eventIds[0]).positionX,
      positionY: eventRow(eventIds[0]).positionY,
      updatedAt: eventRow(eventIds[0]).updatedAt
    }
    // 界面基线采集后发生并发拖动（坐标与 updated_at 都变了，仍为 manual=1）
    const movedRow = eventRow(eventIds[0])
    service.moveJourneyEventOnCanvas({
      canvasId,
      eventId: eventIds[0],
      positionX: movedRow.positionX + 120,
      positionY: movedRow.positionY + 60
    })
    const before = rawRows()
    emitted.length = 0

    const error = catchError(() =>
      service.unpinJourneyEventOnCanvas({
        canvasId,
        journeyId,
        eventId: eventIds[0],
        expected: staleBaseline
      })
    )

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('STALE_RECORD')
    expect((error as Error).message.startsWith('STALE_RECORD:')).toBe(true)
    expect(rawRows()).toEqual(before)
    expect(canvasEmits()).toBe(0)
  })

  it('读取后并发解除固定：Repository SQL CAS 拒绝并把 STALE_RECORD 映射回 Service', () => {
    setManual(eventIds[0], true)
    const before = rawRows()
    emitted.length = 0
    // Service 读取到 manual=true，随后（写库前）另一操作把它解除固定
    clock.beforeNow = () => {
      setManual(eventIds[0], false)
    }

    const error = catchError(() =>
      service.unpinJourneyEventOnCanvas({
        canvasId,
        journeyId,
        eventId: eventIds[0]
      })
    )

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('STALE_RECORD')
    expect((error as Error).message).toMatch(/STALE_RECORD/)
    // 并发写入的结果保留，本操作零写入
    const concurrent = rawRows()
    expect(concurrent).not.toEqual(before)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(false)
    expect(eventRow(eventIds[0]).updatedAt).toBe(before.find((row) => row.eventId === eventIds[0])!.updatedAt)
    expect(canvasEmits()).toBe(0)
  })

  it('读取后并发拖动：Repository SQL CAS 拒绝 STALE_RECORD，旧坐标不被写回', () => {
    setManual(eventIds[0], true)
    emitted.length = 0
    let draggedAt = 0
    clock.beforeNow = () => {
      const row = eventRow(eventIds[0])
      draggedAt = row.positionX + 300
      handle.sqlite
        .prepare(
          `update canvas_journey_placements set position_x = ?, updated_at = updated_at + 5
           where canvas_id = ? and journey_id = ? and event_id = ?`
        )
        .run(draggedAt, canvasId, journeyId, eventIds[0])
    }

    const error = catchError(() =>
      service.unpinJourneyEventOnCanvas({
        canvasId,
        journeyId,
        eventId: eventIds[0]
      })
    )

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('STALE_RECORD')
    expect(eventRow(eventIds[0]).positionX).toBe(draggedAt)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(true)
    expect(canvasEmits()).toBe(0)
  })

  it('Repository 数据库异常原样传播（不伪装 NOT_FOUND / STALE），零写入不广播', () => {
    setManual(eventIds[0], true)
    const before = rawRows()
    emitted.length = 0
    handle.sqlite.exec(`
      create trigger bp_test_service_unpin_abort
      after update on canvas_journey_placements
      when new.event_id = '${eventIds[0]}'
      begin
        select raise(abort, 'forced service unpin failure');
      end;
    `)

    const error = catchError(() =>
      service.unpinJourneyEventOnCanvas({
        canvasId,
        journeyId,
        eventId: eventIds[0]
      })
    )

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/forced service unpin failure/)
    expect(isApplicationError(error)).toBe(false)
    expect(rawRows()).toEqual(before)
    expect(canvasEmits()).toBe(0)
  })

  it('异常消息仅「包含」STALE_RECORD 但不是前缀时不映射为 STALE_RECORD', () => {
    setManual(eventIds[0], true)
    emitted.length = 0
    handle.sqlite.exec(`
      create trigger bp_test_service_unpin_fuzzy
      after update on canvas_journey_placements
      when new.event_id = '${eventIds[0]}'
      begin
        select raise(abort, 'unexpected failure mentioning STALE_RECORD: inside');
      end;
    `)

    const error = catchError(() =>
      service.unpinJourneyEventOnCanvas({
        canvasId,
        journeyId,
        eventId: eventIds[0]
      })
    )

    expect(error).toBeInstanceOf(Error)
    expect(isApplicationError(error)).toBe(false)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(true)
    expect(canvasEmits()).toBe(0)
  })

  it('expected 缺省时仍用当前权威快照执行 Repository CAS，成功解除并可匹配 expected', () => {
    setManual(eventIds[2], true)
    const expected = {
      positionX: eventRow(eventIds[2]).positionX,
      positionY: eventRow(eventIds[2]).positionY,
      updatedAt: eventRow(eventIds[2]).updatedAt
    }
    clock.value = 1_900_000_002_000
    emitted.length = 0

    const result = service.unpinJourneyEventOnCanvas({
      canvasId,
      journeyId,
      eventId: eventIds[2],
      expected
    })

    expect(result.changed).toBe(true)
    expect(result.snapshot.after.updated_at).toBe(1_900_000_002_000)
    expect(result.snapshot.after.is_position_manual).toBe(false)
    expect(eventRow(eventIds[2]).isPositionManual).toBe(false)
    expect(canvasEmits()).toBe(1)
  })

  it('广播发生在事务提交之后：监听器回读数据库已看到 manual=0', () => {
    setManual(eventIds[1], true)
    const observed: Array<boolean | null> = []
    events.onChanged((domain) => {
      if (domain !== 'canvas') return
      observed.push(eventRow(eventIds[1]).isPositionManual)
    })
    emitted.length = 0

    service.unpinJourneyEventOnCanvas({ canvasId, journeyId, eventId: eventIds[1] })

    expect(observed).toEqual([false])
    expect(canvasEmits()).toBe(1)
  })
})

// ================================================================
// B. 整组 Service
// ================================================================

describe('Batch 6.2：整组 Journey Unpin Service', () => {
  it('Group 与全部 Event 成功解除：完整稳定排序快照、坐标不变、只广播一次', () => {
    setAllManual(true)
    const beforeDto = dtoSnapshot()
    clock.value = 1_900_000_003_000
    const beforeLog = changeLogCount()
    const beforeCanvasAt = canvasUpdatedAt()
    emitted.length = 0

    const result = service.unpinJourneyOnCanvas({ canvasId, journeyId })

    expect(result.kind).toBe('group')
    expect(result.canvasId).toBe(canvasId)
    expect(result.journeyId).toBe(journeyId)
    expect(result.changed).toBe(true)
    expect(result.group.kind).toBe('group')
    expect(result.group.eventId).toBeNull()
    expect(result.group.changed).toBe(true)
    expect(result.group.before).toEqual(beforeDto.group)
    expect(result.group.after).toEqual({
      ...beforeDto.group,
      is_position_manual: false,
      updated_at: 1_900_000_003_000
    })
    // events 按 event_id 稳定升序，全部为变化行
    const ids = result.events.map((entry) => entry.eventId!)
    expect(ids).toEqual([...ids].sort(compareEventId))
    expect(result.events.map((entry) => entry.before)).toEqual(beforeDto.events)
    for (const entry of result.events) {
      expect(entry.kind).toBe('event')
      expect(entry.changed).toBe(true)
      expect(entry.after).toEqual({
        ...entry.before,
        is_position_manual: false,
        updated_at: 1_900_000_003_000
      })
      expect(entry.after.position_x).toBe(entry.before.position_x)
      expect(entry.after.position_y).toBe(entry.before.position_y)
      expect(entry.after.width).toBe(entry.before.width)
      expect(entry.after.height).toBe(entry.before.height)
    }
    // DB 权威状态逐行与 after 一致
    expect(dtoSnapshot().group).toEqual(result.group.after)
    expect(dtoSnapshot().events).toEqual(result.events.map((entry) => entry.after))
    expect(result.groupAutoMovable).toBe(true)
    expect(canvasEmits()).toBe(1)
    // 不写 change_log、不 touch Canvas
    expect(changeLogCount()).toBe(beforeLog)
    expect(canvasUpdatedAt()).toBe(beforeCanvasAt)
    expect(JSON.parse(JSON.stringify(result))).toEqual(result)
  })

  it('混合 Manual 状态（G=1,E0=1,E1=0,E2=1）：未固定行零写入、before 保留原值、变更集合正确', () => {
    const targetE1 = eventIds[1]
    setManual(null, true)
    setManual(eventIds[0], true)
    setManual(targetE1, false)
    setManual(eventIds[2], true)
    const freeBefore = eventRow(targetE1)
    expect(freeBefore.isPositionManual).toBe(false)
    const beforeManual: Record<string, boolean> = {
      [eventIds[0]]: true,
      [targetE1]: false,
      [eventIds[2]]: true
    }
    clock.value = 1_900_000_004_000
    emitted.length = 0

    const result = service.unpinJourneyOnCanvas({ canvasId, journeyId })

    expect(result.changed).toBe(true)
    expect(result.group.before.is_position_manual).toBe(true)
    expect(result.group.after.is_position_manual).toBe(false)
    expect(result.group.after.updated_at).toBe(1_900_000_004_000)
    for (const entry of result.events) {
      const id = entry.eventId!
      expect(entry.before.is_position_manual).toBe(beforeManual[id])
      expect(entry.after.is_position_manual).toBe(false)
      expect(entry.changed).toBe(beforeManual[id])
      expect(entry.after.updated_at).toBe(
        entry.changed ? 1_900_000_004_000 : entry.before.updated_at
      )
    }
    // 原本未固定行与调用前完全相等（含 updated_at）
    expect(eventRow(targetE1)).toEqual(freeBefore)
    expect(result.events.filter((entry) => entry.changed).map((entry) => entry.eventId)).toEqual(
      [eventIds[0], eventIds[2]].sort(compareEventId)
    )
    expect(canvasEmits()).toBe(1)
  })

  it('空 Journey：仅解除 Group，events 返回空数组；重复调用幂等 changed:false', () => {
    const emptyJourneyId = randomUUID()
    insertJourney(emptyJourneyId)
    journeyRepo.placeJourney(handle.db, {
      canvasId,
      journeyId: emptyJourneyId,
      group: { positionX: 5000, positionY: 5000, width: 300, height: 100 },
      nodes: [],
      now: 3_000
    })
    setManual(null, true, emptyJourneyId)
    expect(journeyRepo.listEventPlacements(handle.db, canvasId, emptyJourneyId)).toEqual([])
    clock.value = 1_900_000_005_000
    emitted.length = 0

    const first = service.unpinJourneyOnCanvas({ canvasId, journeyId: emptyJourneyId })

    expect(first.changed).toBe(true)
    expect(first.group.changed).toBe(true)
    expect(first.group.before.is_position_manual).toBe(true)
    expect(first.group.after.is_position_manual).toBe(false)
    expect(first.group.after.updated_at).toBe(1_900_000_005_000)
    expect(first.events).toEqual([])
    expect(first.groupAutoMovable).toBe(true)
    expect(canvasEmits()).toBe(1)

    const groupAfter = journeyRepo.getGroupPlacement(handle.db, canvasId, emptyJourneyId)!
    emitted.length = 0
    const second = service.unpinJourneyOnCanvas({ canvasId, journeyId: emptyJourneyId })

    expect(second.changed).toBe(false)
    expect(second.group.changed).toBe(false)
    expect(second.group.after).toEqual(second.group.before)
    expect(journeyRepo.getGroupPlacement(handle.db, canvasId, emptyJourneyId)).toEqual(groupAfter)
    expect(canvasEmits()).toBe(0)
  })

  it('Group 全部未固定时幂等成功 changed:false：零写入、零通知、逐行 changed:false', () => {
    const beforeRows = rawRows()
    const beforeDto = dtoSnapshot()
    emitted.length = 0
    const expected = expectedSnapshot()

    const result = service.unpinJourneyOnCanvas({ canvasId, journeyId, expected })

    expect(result.changed).toBe(false)
    expect(result.group.changed).toBe(false)
    expect(result.group.before).toEqual(beforeDto.group)
    expect(result.group.after).toEqual(beforeDto.group)
    expect(result.events.every((entry) => entry.changed === false)).toBe(true)
    expect(result.events.map((entry) => entry.after)).toEqual(beforeDto.events)
    expect(rawRows()).toEqual(beforeRows)
    expect(result.groupAutoMovable).toBe(true)
    expect(canvasEmits()).toBe(0)
  })

  it('不存在的 Group（Journey 未放置）返回 NOT_FOUND，零写入、不广播', () => {
    const before = rawRows()
    emitted.length = 0

    const error = catchError(() => service.unpinJourneyOnCanvas({ canvasId, journeyId: randomUUID() }))

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('NOT_FOUND')
    expect((error as Error).message).toMatch(/is not on canvas/)
    expect(rawRows()).toEqual(before)
    expect(canvasEmits()).toBe(0)
  })

  it('Canvas 不存在返回 NOT_FOUND', () => {
    emitted.length = 0
    const error = catchError(() =>
      service.unpinJourneyOnCanvas({ canvasId: randomUUID(), journeyId })
    )
    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('NOT_FOUND')
    expect((error as Error).message).toMatch(/canvas .* not found/)
    expect(canvasEmits()).toBe(0)
  })

  it('跨 Canvas：Canvas 存在但该 Journey 未放置 → 单 Event 与整组均 NOT_FOUND', () => {
    const otherCanvasId = randomUUID()
    const now = Date.now()
    handle.db
      .insert(canvases)
      .values({
        id: otherCanvasId,
        name: '另一块画布',
        note: '',
        isSample: false,
        createdAt: now,
        updatedAt: now
      })
      .run()
    setAllManual(true)
    const before = rawRows()
    emitted.length = 0

    const singleError = catchError(() =>
      service.unpinJourneyEventOnCanvas({
        canvasId: otherCanvasId,
        journeyId,
        eventId: eventIds[0]
      })
    )
    const groupError = catchError(() =>
      service.unpinJourneyOnCanvas({ canvasId: otherCanvasId, journeyId })
    )

    expect(isApplicationError(singleError)).toBe(true)
    expect((singleError as { code: string }).code).toBe('NOT_FOUND')
    expect(isApplicationError(groupError)).toBe(true)
    expect((groupError as { code: string }).code).toBe('NOT_FOUND')
    // 原 Canvas 上的固定行未被跨 Canvas 请求影响
    expect(rawRows()).toEqual(before)
    expect(canvasEmits()).toBe(0)
  })

  it('读取后新增 Event 竞争：完整成员集合校验拒绝 STALE_RECORD，原有行零部分解除', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    emitted.length = 0
    let addedEventId = ''
    clock.beforeNow = () => {
      addedEventId = randomUUID()
      insertEvent(addedEventId, journeyId, 99)
      journeyRepo.placeJourney(handle.db, {
        canvasId,
        journeyId,
        group: { positionX: 1, positionY: 1, width: 1, height: 1 },
        nodes: [{ eventId: addedEventId, positionX: 7777, positionY: 7777, width: 200, height: 100 }],
        now: 4_000
      })
    }

    const error = catchError(() => service.unpinJourneyOnCanvas({ canvasId, journeyId }))

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('STALE_RECORD')
    expect((error as Error).message).toMatch(/member set changed/)
    // 原有行全部保持调用前状态（未被部分解除）
    const after = rawRows()
    for (const row of beforeRows) {
      expect(after.find((item) => item.id === row.id)).toEqual(row)
    }
    expect(eventRow(addedEventId)).toBeDefined()
    expect(canvasEmits()).toBe(0)
  })

  it('读取后删除 Event 竞争：完整成员集合校验拒绝 STALE_RECORD，剩余行零解除', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    emitted.length = 0
    const removedEventId = eventIds[2]
    clock.beforeNow = () => {
      // 直接删除事件；FK 级联删除其摆位行
      handle.sqlite.prepare('delete from agent_journey_events where id = ?').run(removedEventId)
    }

    const error = catchError(() => service.unpinJourneyOnCanvas({ canvasId, journeyId }))

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('STALE_RECORD')
    expect((error as Error).message).toMatch(/member set changed/)
    const after = rawRows()
    for (const row of beforeRows.filter((item) => item.eventId !== removedEventId)) {
      expect(after.find((item) => item.id === row.id)).toEqual(row)
    }
    expect(canvasEmits()).toBe(0)
  })

  it('读取后 Event 转移至其他 Journey：归属校验拒绝 STALE_RECORD，全部行原样', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    emitted.length = 0
    clock.beforeNow = () => {
      const otherJourneyId = randomUUID()
      insertJourney(otherJourneyId)
      handle.sqlite
        .prepare('update agent_journey_events set journey_id = ? where id = ?')
        .run(otherJourneyId, eventIds[0])
    }

    const error = catchError(() => service.unpinJourneyOnCanvas({ canvasId, journeyId }))

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('STALE_RECORD')
    expect((error as Error).message).toMatch(/ownership changed/)
    expect(rawRows()).toEqual(beforeRows)
    expect(canvasEmits()).toBe(0)
  })

  it('读取后任一行快照变化（Group / Event）：STALE_RECORD，整组零写入零通知', () => {
    setAllManual(true)
    emitted.length = 0

    // Group 行被并发改动
    clock.beforeNow = () => {
      handle.sqlite
        .prepare(
          `update canvas_journey_placements set updated_at = updated_at + 9
           where canvas_id = ? and journey_id = ? and event_id is null`
        )
        .run(canvasId, journeyId)
    }
    const groupError = catchError(() => service.unpinJourneyOnCanvas({ canvasId, journeyId }))
    expect(isApplicationError(groupError)).toBe(true)
    expect((groupError as { code: string }).code).toBe('STALE_RECORD')
    expect(groupRow().isPositionManual).toBe(true)

    // Event 行被并发改动
    const before = rawRows()
    clock.beforeNow = () => {
      handle.sqlite
        .prepare(
          `update canvas_journey_placements set position_x = position_x + 50
           where canvas_id = ? and journey_id = ? and event_id = ?`
        )
        .run(canvasId, journeyId, eventIds[1])
    }
    const eventError = catchError(() => service.unpinJourneyOnCanvas({ canvasId, journeyId }))
    expect(isApplicationError(eventError)).toBe(true)
    expect((eventError as { code: string }).code).toBe('STALE_RECORD')
    // 仅并发改动保留，其余行未被解除
    expect(eventRow(eventIds[0]).isPositionManual).toBe(true)
    expect(eventRow(eventIds[2]).isPositionManual).toBe(true)
    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)
    expect(rawRows().length).toBe(before.length)
    expect(canvasEmits()).toBe(0)
  })

  it('事务中途行 CAS 失败：整组回滚，Service 映射 STALE_RECORD 且不广播', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    const beforeCanvasAt = canvasUpdatedAt()
    const beforeLog = changeLogCount()
    emitted.length = 0
    const lastEventId = [...eventIds].sort(compareEventId).at(-1)!
    handle.sqlite.exec(`
      create trigger bp_test_service_group_tamper
      after update on canvas_journey_placements
      when new.event_id is null
      begin
        update canvas_journey_placements
        set position_x = position_x + 5000
        where canvas_id = '${canvasId}' and event_id = '${lastEventId}';
      end;
    `)

    const error = catchError(() => service.unpinJourneyOnCanvas({ canvasId, journeyId }))

    expect(isApplicationError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('STALE_RECORD')
    expect((error as Error).message.startsWith('STALE_RECORD:')).toBe(true)
    // 全部行连同 Group 已执行的更新与触发器篡改一起回滚
    expect(rawRows()).toEqual(beforeRows)
    expect(groupRow().isPositionManual).toBe(true)
    expect(eventRow(lastEventId).isPositionManual).toBe(true)
    expect(canvasUpdatedAt()).toBe(beforeCanvasAt)
    expect(changeLogCount()).toBe(beforeLog)
    expect(canvasEmits()).toBe(0)
  })

  it('整组 Repository 异常（RAISE ABORT）原样传播，不广播、行原样', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    emitted.length = 0
    const lastEventId = [...eventIds].sort(compareEventId).at(-1)!
    handle.sqlite.exec(`
      create trigger bp_test_service_group_abort
      after update on canvas_journey_placements
      when new.event_id = '${lastEventId}'
      begin
        select raise(abort, 'forced service group failure');
      end;
    `)

    const error = catchError(() => service.unpinJourneyOnCanvas({ canvasId, journeyId }))

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/forced service group failure/)
    expect(isApplicationError(error)).toBe(false)
    expect(rawRows()).toEqual(beforeRows)
    expect(canvasEmits()).toBe(0)
  })

  it('expected 不匹配（成员缺失 / 多余 / 坐标 / updatedAt）→ STALE_RECORD，零写入零通知', () => {
    setAllManual(true)
    emitted.length = 0
    const cases: Array<{ label: string; mutate: (expected: CanvasJourneyUnpinExpectedGroup) => void }> = [
      {
        label: '成员缺失',
        mutate: (expected) => {
          expected.events = expected.events.slice(0, -1)
        }
      },
      {
        label: '成员多余',
        mutate: (expected) => {
          expected.events.push({
            eventId: randomUUID(),
            positionX: 0,
            positionY: 0,
            updatedAt: 1
          })
        }
      },
      {
        label: 'Group 时间戳',
        mutate: (expected) => {
          expected.group = { ...expected.group, updatedAt: expected.group.updatedAt + 1 }
        }
      },
      {
        label: 'Group 坐标',
        mutate: (expected) => {
          expected.group = { ...expected.group, positionX: expected.group.positionX + 1 }
        }
      },
      {
        label: 'Event 坐标',
        mutate: (expected) => {
          expected.events[0] = {
            ...expected.events[0],
            positionY: expected.events[0].positionY + 1
          }
        }
      },
      {
        label: 'Event 时间戳',
        mutate: (expected) => {
          expected.events[1] = {
            ...expected.events[1],
            updatedAt: expected.events[1].updatedAt + 1
          }
        }
      }
    ]

    for (const { label, mutate } of cases) {
      const before = rawRows()
      const expected = expectedSnapshot()
      mutate(expected)
      const error = catchError(() =>
        service.unpinJourneyOnCanvas({ canvasId, journeyId, expected })
      )
      expect(isApplicationError(error), label).toBe(true)
      expect((error as { code: string }).code, label).toBe('STALE_RECORD')
      expect((error as Error).message.startsWith('STALE_RECORD:'), label).toBe(true)
      expect(rawRows(), `${label} 零写入`).toEqual(before)
    }
    expect(canvasEmits()).toBe(0)
  })

  it('expected.events 顺序无关：逆序输入仍匹配成功', () => {
    setAllManual(true)
    const expected = expectedSnapshot()
    expected.events = [...expected.events].reverse()
    emitted.length = 0

    const result = service.unpinJourneyOnCanvas({ canvasId, journeyId, expected })

    expect(result.changed).toBe(true)
    expect(result.events.every((entry) => entry.after.is_position_manual === false)).toBe(true)
    expect(canvasEmits()).toBe(1)
  })

  it('Group 自动移动资格重新计算：仅 Group 固定 / 仅部分 Event 固定两种情形', () => {
    // 情形一：Group=1，Event 全 0 → 只解除 Group，事件行零写入
    setManual(null, true)
    const beforeEvents = eventRowsSorted()
    emitted.length = 0
    const groupOnly = service.unpinJourneyOnCanvas({ canvasId, journeyId })
    expect(groupOnly.changed).toBe(true)
    expect(groupOnly.group.changed).toBe(true)
    expect(groupOnly.events.every((entry) => entry.changed === false)).toBe(true)
    expect(groupOnly.events.every((entry) => entry.after.is_position_manual === false)).toBe(true)
    expect(groupOnly.groupAutoMovable).toBe(true)
    expect(eventRowsSorted()).toEqual(beforeEvents)
    expect(canvasEmits()).toBe(1)

    // 情形二：Group=0，仅 E0=1 → 只解除 E0，Group 行零写入
    setManual(eventIds[0], true)
    const beforeGroup = groupRow()
    emitted.length = 0
    const eventOnly = service.unpinJourneyOnCanvas({ canvasId, journeyId })
    expect(eventOnly.changed).toBe(true)
    expect(eventOnly.group.changed).toBe(false)
    expect(eventOnly.group.after).toEqual(eventOnly.group.before)
    expect(groupRow()).toEqual(beforeGroup)
    expect(eventOnly.events.filter((entry) => entry.changed).map((entry) => entry.eventId)).toEqual([
      eventIds[0]
    ])
    expect(eventOnly.groupAutoMovable).toBe(true)
    expect(canvasEmits()).toBe(1)
  })

  it('整组成功后广播一次；监听器回读数据库已见全部 manual=0', () => {
    setAllManual(true)
    const observed: boolean[] = []
    events.onChanged((domain) => {
      if (domain !== 'canvas') return
      observed.push(
        journeyRepo
          .listPlacements(handle.db, canvasId)
          .filter((row) => row.journeyId === journeyId)
          .every((row) => row.isPositionManual === false)
      )
    })
    emitted.length = 0

    service.unpinJourneyOnCanvas({ canvasId, journeyId })

    expect(observed).toEqual([true])
    expect(canvasEmits()).toBe(1)
  })

  it('单 Event 与整组成功均不写 change_log、不修改 canvases.updated_at', () => {
    setAllManual(true)
    const beforeLog = changeLogCount()
    const beforeCanvasAt = canvasUpdatedAt()
    emitted.length = 0

    service.unpinJourneyEventOnCanvas({ canvasId, journeyId, eventId: eventIds[0] })
    service.unpinJourneyOnCanvas({ canvasId, journeyId })

    expect(changeLogCount()).toBe(beforeLog)
    expect(canvasUpdatedAt()).toBe(beforeCanvasAt)
    expect(canvasEmits()).toBe(2)
  })
})
