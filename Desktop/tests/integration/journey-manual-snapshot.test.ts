import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RecordDraft } from '@shared/contracts'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import * as journeyRepo from '../../src/main/database/repositories/canvas-journey'
import * as recordsRepo from '../../src/main/database/repositories/records'
import type {
  JourneyManualSnapshotEventTarget,
  JourneyManualSnapshotInput,
  JourneyPlacement,
  JourneyPlacementExpected
} from '../../src/main/database/repositories/canvas-journey'
import { calculateCanvasArrangeOccupiedFingerprint } from '../../src/main/database/repositories/canvas-occupied-fingerprint'
import {
  agentJourneyEvents,
  agentJourneys,
  canvasNotes,
  canvasNodes
} from '../../src/main/database/schema'

/**
 * Phase 3 Batch 6.3.1：Journey Manual Snapshot Repository 与 Fingerprint 分层。
 *
 * 全部使用真实 SQLite 文件与真实 Repository；并发/失败场景使用真实 SQLite
 * Trigger 注入。Fingerprint 等价性测试同时覆盖旧入口
 * `canvasArrangeOccupiedFingerprint(db, canvasId, movedIds)` 与纯计算入口
 * `calculateCanvasArrangeOccupiedFingerprint(input)` 的逐字符一致。
 */

let dir: string
let handle: DatabaseHandle
let canvasId: string
let journeyId: string
let eventIds: string[]
let nodeId: string
let noteId: string
const NOW = 1_900_000_000_000

function recordDraft(title: string): RecordDraft {
  return {
    carrier: 'text',
    title,
    note: '',
    urlString: '',
    canonicalURL: null,
    platformContentID: null,
    provider: 'generic',
    sourceName: '',
    authorName: '',
    summary: '',
    mediaPath: null,
    previewPath: null,
    tagIds: []
  }
}

function insertJourneyRow(id: string): void {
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

function insertEventRow(id: string, ownerJourneyId: string, sequence: number): void {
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
      title: `辅助事件 ${sequence}`,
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

function placementRows(targetJourneyId = journeyId): JourneyPlacement[] {
  return journeyRepo.listPlacements(handle.db, canvasId).filter((row) => row.journeyId === targetJourneyId)
}

function currentGroup(targetJourneyId = journeyId): JourneyPlacement {
  const row = journeyRepo.getGroupPlacement(handle.db, canvasId, targetJourneyId)
  if (!row) throw new Error('missing journey group placement')
  return row
}

function currentEvent(eventId: string): JourneyPlacement {
  const row = journeyRepo
    .listEventPlacements(handle.db, canvasId, journeyId)
    .find((item) => item.eventId === eventId)
  if (!row) throw new Error(`missing journey event placement ${eventId}`)
  return row
}

function sortedEventPlacements(targetJourneyId = journeyId): JourneyPlacement[] {
  return journeyRepo
    .listEventPlacements(handle.db, canvasId, targetJourneyId)
    .sort((left, right) => {
      const a = left.eventId!
      const b = right.eventId!
      return a < b ? -1 : a > b ? 1 : 0
    })
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function casOf(row: JourneyPlacement): JourneyPlacementExpected {
  return {
    expectedPositionX: row.positionX,
    expectedPositionY: row.positionY,
    expectedUpdatedAt: row.updatedAt,
    expectedIsPositionManual: row.isPositionManual
  }
}

function setManual(eventId: string | null, manual: boolean, targetJourneyId = journeyId): void {
  handle.sqlite
    .prepare(
      `update canvas_journey_placements set is_position_manual = ?
       where canvas_id = ? and journey_id = ? and event_id is ?`
    )
    .run(manual ? 1 : 0, canvasId, targetJourneyId, eventId)
}

function setAllManual(manual: boolean, targetJourneyId = journeyId): void {
  handle.sqlite
    .prepare(
      `update canvas_journey_placements set is_position_manual = ?
       where canvas_id = ? and journey_id = ?`
    )
    .run(manual ? 1 : 0, canvasId, targetJourneyId)
}

function setRowUpdatedAt(eventId: string | null, updatedAt: number, targetJourneyId = journeyId): void {
  handle.sqlite
    .prepare(
      `update canvas_journey_placements set updated_at = ?
       where canvas_id = ? and journey_id = ? and event_id is ?`
    )
    .run(updatedAt, canvasId, targetJourneyId, eventId)
}

function rawRows(targetJourneyId = journeyId): Array<Record<string, unknown>> {
  return handle.sqlite
    .prepare(
      `select * from canvas_journey_placements
       where canvas_id = ? and journey_id = ?
       order by coalesce(event_id, ''), id`
    )
    .all(canvasId, targetJourneyId) as Array<Record<string, unknown>>
}

function changeLogCount(): number {
  return (handle.sqlite.prepare('select count(*) as n from change_log').get() as { n: number }).n
}

function canvasUpdatedAt(targetCanvasId = canvasId): number {
  return (
    handle.sqlite.prepare('select updated_at from canvases where id = ?').get(targetCanvasId) as {
      updated_at: number
    }
  ).updated_at
}

function currentFingerprint(targetCanvasId = canvasId): string {
  return canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, targetCanvasId, [])
}

function eventSnapshotInput(
  eventId: string,
  targetIsPositionManual: boolean,
  overrides?: { now?: number; expectedOccupiedFingerprint?: string; canvasId?: string }
): JourneyManualSnapshotInput {
  const row = currentEvent(eventId)
  return {
    canvasId: overrides?.canvasId ?? canvasId,
    journeyId,
    now: overrides?.now ?? NOW,
    expectedOccupiedFingerprint: overrides?.expectedOccupiedFingerprint ?? currentFingerprint(),
    scope: {
      kind: 'event',
      eventId,
      placementId: row.id,
      expected: casOf(row),
      targetIsPositionManual
    }
  }
}

function groupSnapshotInput(opts: {
  groupTarget: boolean
  eventTargets: Record<string, boolean>
  now?: number
  expectedOccupiedFingerprint?: string
  expectedEventsOrder?: 'asc' | 'desc'
  targetJourneyId?: string
}): JourneyManualSnapshotInput {
  const targetJourneyId = opts.targetJourneyId ?? journeyId
  const group = currentGroup(targetJourneyId)
  const events: JourneyManualSnapshotEventTarget[] = sortedEventPlacements(targetJourneyId).map(
    (row) => ({
      eventId: row.eventId!,
      placementId: row.id,
      expected: casOf(row),
      targetIsPositionManual: opts.eventTargets[row.eventId!] ?? false
    })
  )
  if (opts.expectedEventsOrder === 'desc') events.reverse()
  return {
    canvasId,
    journeyId: targetJourneyId,
    now: opts.now ?? NOW,
    expectedOccupiedFingerprint: opts.expectedOccupiedFingerprint ?? currentFingerprint(),
    scope: {
      kind: 'group',
      expectedGroup: {
        placementId: group.id,
        expected: casOf(group),
        targetIsPositionManual: opts.groupTarget
      },
      expectedEvents: events
    }
  }
}

function allTargets(value: boolean): Record<string, boolean> {
  return Object.fromEntries(eventIds.map((id) => [id, value]))
}

type MutableEventScope = {
  eventId: string
  placementId: string
  expected: JourneyPlacementExpected
  targetIsPositionManual: boolean
}

type MutableGroupScope = {
  expectedGroup: {
    placementId: string
    expected: JourneyPlacementExpected
    targetIsPositionManual: boolean
  }
  expectedEvents: JourneyManualSnapshotEventTarget[]
}

function eventScopeOf(input: JourneyManualSnapshotInput): MutableEventScope {
  if (input.scope.kind !== 'event') throw new Error('expected event scope')
  return input.scope as unknown as MutableEventScope
}

function groupScopeOf(input: JourneyManualSnapshotInput): MutableGroupScope {
  if (input.scope.kind !== 'group') throw new Error('expected group scope')
  return input.scope as unknown as MutableGroupScope
}

function catchError(run: () => unknown): unknown {
  try {
    run()
  } catch (cause) {
    return cause
  }
  throw new Error('expected operation to throw, but it succeeded')
}

function expectStale(run: () => unknown, pattern: RegExp): void {
  const error = catchError(run)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toMatch(pattern)
  expect((error as Error).message.startsWith('STALE_RECORD:')).toBe(true)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-journey-snapshot-'))
  handle = openDatabase(join(dir, 'test.db'))
  canvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, 'Snapshot 画布').id

  // 混合静态障碍：一个 Record 节点 + 一张便签，确保指纹覆盖真实节点 / 便签 / Journey 三段
  const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('关联记录'))
  const node = canvasRepo.addNode(handle.db, handle.deviceId, canvasId, record.id)
  nodeId = node.id
  canvasRepo.moveNode(handle.db, handle.deviceId, nodeId, 40, 60, true)
  const note = canvasRepo.createNote(handle.db, handle.deviceId, {
    canvasId,
    positionX: 520,
    positionY: 360,
    title: '便签',
    body: '指纹夹具'
  })
  noteId = note.id

  journeyId = randomUUID()
  insertJourneyRow(journeyId)
  eventIds = [randomUUID(), randomUUID(), randomUUID()]
  eventIds.forEach((id, index) => insertEventRow(id, journeyId, index + 1))
  journeyRepo.placeJourney(handle.db, {
    canvasId,
    journeyId,
    group: { positionX: 140, positionY: 180, width: 360, height: 220 },
    nodes: eventIds.map((eventId, index) => ({
      eventId,
      positionX: 140 + index * 116,
      positionY: 220,
      width: 104,
      height: 84
    })),
    now: 900
  })
  setRowUpdatedAt(null, 1_000)
  eventIds.forEach((eventId, index) => setRowUpdatedAt(eventId, 1_001 + index))
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

// ================================================================
// Fingerprint 分层与等价性
// ================================================================

describe('Batch 6.3.1：Fingerprint 纯计算层与旧入口等价性', () => {
  it('相同数据库快照：旧入口与纯计算入口逐字符一致（节点 / 便签 / Journey 三段）', () => {
    const nodeRows = handle.db.select().from(canvasNodes).orderBy(canvasNodes.id).all()
    const noteRows = handle.db.select().from(canvasNotes).orderBy(canvasNotes.id).all()
    const bundle = journeyRepo.readJourneyGeometryBundle(handle.db, canvasId)

    const oldEntry = currentFingerprint()
    const pure = calculateCanvasArrangeOccupiedFingerprint({
      nodes: nodeRows,
      notes: noteRows,
      journeys: bundle.records
    })

    // 独立期望字符串：节点 / 便签 / Journey 三段按既有序列化格式拼接
    const expected = [
      ...nodeRows
        .slice()
        .sort((a, b) => compareId(a.id, b.id))
        .map(
          (row) =>
            `n:${row.id}:${row.positionX},${row.positionY},${row.width},${row.height},${row.isPositionManual ? 1 : 0}`
        ),
      ...noteRows
        .slice()
        .sort((a, b) => compareId(a.id, b.id))
        .map(
          (row) =>
            `t:${row.id}:${row.positionX},${row.positionY},${row.width},${row.height}`
        ),
      ...bundle.records.map((record) => record.fingerprint)
    ].join('|')

    expect(oldEntry).toBe(expected)
    expect(pure).toBe(expected)
    expect(oldEntry).toContain(`n:${nodeId}:40,60,`)
    expect(oldEntry).toContain(',1')
    expect(oldEntry).toContain(`t:${noteId}:520,360,`)
    expect(oldEntry).not.toBe('')
  })

  it('纯计算层对输入顺序不敏感：打乱节点 / 便签 / Journey 顺序结果不变', () => {
    const nodeRows = handle.db.select().from(canvasNodes).orderBy(canvasNodes.id).all()
    const noteRows = handle.db.select().from(canvasNotes).orderBy(canvasNotes.id).all()
    const bundle = journeyRepo.readJourneyGeometryBundle(handle.db, canvasId)
    const baseline = currentFingerprint()

    const shuffled = calculateCanvasArrangeOccupiedFingerprint({
      nodes: nodeRows.slice().reverse(),
      notes: noteRows.slice().reverse(),
      journeys: bundle.records.slice().reverse()
    })
    expect(shuffled).toBe(baseline)
  })

  it('excludedNodeIds 与旧入口 movedIds 语义完全一致', () => {
    const nodeRows = handle.db.select().from(canvasNodes).orderBy(canvasNodes.id).all()
    const noteRows = handle.db.select().from(canvasNotes).orderBy(canvasNotes.id).all()
    const bundle = journeyRepo.readJourneyGeometryBundle(handle.db, canvasId)

    const oldExcluded = canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [nodeId])
    const pureExcluded = calculateCanvasArrangeOccupiedFingerprint({
      nodes: nodeRows,
      notes: noteRows,
      journeys: bundle.records,
      excludedNodeIds: [nodeId]
    })

    expect(oldExcluded).toBe(pureExcluded)
    expect(oldExcluded).not.toBe(currentFingerprint())
    expect(oldExcluded).not.toContain(`n:${nodeId}:`)
    // 与旧入口一致：不移动节点时等于全量指纹
    expect(currentFingerprint()).not.toBe(oldExcluded)
  })

  it('空画布：旧入口与纯计算入口都返回空字符串', () => {
    const emptyCanvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '空画布').id
    const oldEntry = currentFingerprint(emptyCanvasId)
    const pure = calculateCanvasArrangeOccupiedFingerprint({
      nodes: [],
      notes: [],
      journeys: []
    })
    expect(oldEntry).toBe('')
    expect(pure).toBe('')
    expect(oldEntry).toBe(pure)
  })
})

// ================================================================
// A. 双向 Manual CAS
// ================================================================

describe('Batch 6.3.1：双向 Manual CAS（单 Event）', () => {
  it('Manual 1 → 0：只改目标行的 manual 与 updated_at，返回权威快照与事务内新指纹', () => {
    setManual(eventIds[1], true)
    const beforeTarget = currentEvent(eventIds[1])
    const beforeOthers = [currentGroup(), currentEvent(eventIds[0]), currentEvent(eventIds[2])]
    const fpBefore = currentFingerprint()
    const logBefore = changeLogCount()
    const canvasBefore = canvasUpdatedAt()

    const result = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      eventSnapshotInput(eventIds[1], false, { now: NOW })
    )

    expect(result).not.toBeNull()
    expect(result!.changed).toBe(true)
    expect(result!.rows).toHaveLength(1)
    expect(result!.rows[0].kind).toBe('event')
    expect(result!.rows[0].eventId).toBe(eventIds[1])
    expect(result!.rows[0].placementId).toBe(beforeTarget.id)
    expect(result!.rows[0].changed).toBe(true)
    expect(result!.rows[0].before).toEqual(beforeTarget)
    expect(result!.rows[0].after).toEqual({
      ...beforeTarget,
      isPositionManual: false,
      updatedAt: NOW
    })
    expect(currentEvent(eventIds[1])).toEqual(result!.rows[0].after)
    // 坐标 / 尺寸 / 其他行不变
    expect(result!.rows[0].after.positionX).toBe(beforeTarget.positionX)
    expect(result!.rows[0].after.positionY).toBe(beforeTarget.positionY)
    expect(result!.rows[0].after.width).toBe(beforeTarget.width)
    expect(result!.rows[0].after.height).toBe(beforeTarget.height)
    expect([currentGroup(), currentEvent(eventIds[0]), currentEvent(eventIds[2])]).toEqual(
      beforeOthers
    )
    // 事务内写后指纹 = 提交后实时权威指纹，且因 manual 位变化与写前不同
    expect(result!.occupiedFingerprint).toBe(currentFingerprint())
    expect(result!.occupiedFingerprint).not.toBe(fpBefore)
    expect(changeLogCount()).toBe(logBefore)
    expect(canvasUpdatedAt()).toBe(canvasBefore)
  })

  it('Manual 0 → 1：Undo 方向成功，指纹回到固定态', () => {
    const beforeTarget = currentEvent(eventIds[0])
    expect(beforeTarget.isPositionManual).toBe(false)
    setAllManual(true)
    // 以「全部固定」作为参考态指纹，再先解除该事件形成 0，做 0 → 1
    const pinnedFp = currentFingerprint()
    setManual(eventIds[0], false)
    setRowUpdatedAt(eventIds[0], 1_101)
    const result = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      eventSnapshotInput(eventIds[0], true, { now: NOW + 1 })
    )
    expect(result!.changed).toBe(true)
    expect(result!.rows[0].changed).toBe(true)
    expect(result!.rows[0].before.isPositionManual).toBe(false)
    expect(result!.rows[0].after.isPositionManual).toBe(true)
    expect(result!.rows[0].after.updatedAt).toBe(NOW + 1)
    expect(result!.rows[0].after.positionX).toBe(beforeTarget.positionX)
    expect(result!.occupiedFingerprint).toBe(currentFingerprint())
    expect(result!.occupiedFingerprint).toBe(pinnedFp)
  })

  it('Manual 0 → 0：无变化，零写入、不推进 updated_at、before/after 一致', () => {
    const before = currentEvent(eventIds[0])
    const fpBefore = currentFingerprint()
    const result = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      eventSnapshotInput(eventIds[0], false, { now: NOW })
    )
    expect(result!.changed).toBe(false)
    expect(result!.rows[0].changed).toBe(false)
    expect(result!.rows[0].before).toEqual(before)
    expect(result!.rows[0].after).toEqual(before)
    expect(currentEvent(eventIds[0])).toEqual(before)
    expect(currentEvent(eventIds[0]).updatedAt).toBe(before.updatedAt)
    expect(result!.occupiedFingerprint).toBe(fpBefore)
    expect(result!.occupiedFingerprint).toBe(currentFingerprint())
  })

  it('Manual 1 → 1：无变化，零写入、不推进 updated_at', () => {
    setManual(eventIds[2], true)
    const before = currentEvent(eventIds[2])
    const result = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      eventSnapshotInput(eventIds[2], true, { now: NOW })
    )
    expect(result!.changed).toBe(false)
    expect(result!.rows[0].changed).toBe(false)
    expect(result!.rows[0].before).toEqual(before)
    expect(result!.rows[0].after).toEqual(before)
    expect(currentEvent(eventIds[2])).toEqual(before)
  })

  it('单 Event CAS：manual / 坐标 / updatedAt / 归属 / Canvas / Journey 身份不匹配全部拒绝且零写入', () => {
    setManual(eventIds[0], true)
    const snapshot = currentEvent(eventIds[0])
    const beforeRows = rawRows()

    // expected manual 与实际相反
    {
      const input = eventSnapshotInput(eventIds[0], false)
      const scope = eventScopeOf(input)
      scope.expected = { ...scope.expected, expectedIsPositionManual: false }
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /state changed/)
    }
    // expected 坐标不匹配
    {
      const input = eventSnapshotInput(eventIds[0], false)
      const scope = eventScopeOf(input)
      scope.expected = { ...scope.expected, expectedPositionX: snapshot.positionX + 1 }
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /state changed/)
    }
    // expected updatedAt 不匹配
    {
      const input = eventSnapshotInput(eventIds[0], false)
      const scope = eventScopeOf(input)
      scope.expected = { ...scope.expected, expectedUpdatedAt: snapshot.updatedAt + 1 }
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /state changed/)
    }
    // Canvas 身份不匹配
    {
      const otherCanvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '另一块画布').id
      const input = eventSnapshotInput(eventIds[0], false, { canvasId: otherCanvasId })
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /identity changed/)
    }
    // Journey 身份不匹配
    {
      const input = eventSnapshotInput(eventIds[0], false)
      input.journeyId = randomUUID()
      // 重新用真实状态构造 scope（placementId 命中但 journeyId 不同）
      eventScopeOf(input).expected = casOf(snapshot)
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /identity changed/)
    }
    // placementId 不存在 → null
    {
      const input = eventSnapshotInput(eventIds[0], false)
      eventScopeOf(input).placementId = randomUUID()
      expect(journeyRepo.applyJourneyManualSnapshot(handle.db, input)).toBeNull()
    }
    expect(rawRows()).toEqual(beforeRows)
  })

  it('单 Event：Event 实体已转移到其他 Journey 时归属校验拒绝', () => {
    setManual(eventIds[0], true)
    const beforeRows = rawRows()
    const otherJourneyId = randomUUID()
    insertJourneyRow(otherJourneyId)
    handle.db
      .update(agentJourneyEvents)
      .set({ journeyId: otherJourneyId })
      .where(eq(agentJourneyEvents.id, eventIds[0]))
      .run()
    const input = eventSnapshotInput(eventIds[0], false)
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /ownership changed/)
    expect(rawRows()).toEqual(beforeRows)
  })
})

// ================================================================
// B. 整组混合状态
// ================================================================

describe('Batch 6.3.1：整组混合状态（独立 target）', () => {
  it('G=1,A=1,B=0,C=1 → 全部解除：B 零写入且 updated_at 不变；Undo 精确恢复混合态；Redo 再解除', () => {
    setManual(null, true)
    setManual(eventIds[0], true)
    setManual(eventIds[1], false)
    setManual(eventIds[2], true)
    const groupBefore = currentGroup()
    const aBefore = currentEvent(eventIds[0])
    const bBefore = currentEvent(eventIds[1])
    const cBefore = currentEvent(eventIds[2])
    const fpMixed = currentFingerprint()
    const logBefore = changeLogCount()
    const canvasBefore = canvasUpdatedAt()

    const unpinResult = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({
        groupTarget: false,
        eventTargets: { [eventIds[0]]: false, [eventIds[1]]: false, [eventIds[2]]: false },
        now: NOW
      })
    )

    expect(unpinResult!.changed).toBe(true)
    expect(unpinResult!.rows.map((row) => row.kind)).toEqual([
      'group',
      'event',
      'event',
      'event'
    ])
    const rowsByEvent = new Map(unpinResult!.rows.filter((r) => r.eventId).map((r) => [r.eventId!, r] as const))
    const groupRow = unpinResult!.rows[0]
    expect(groupRow.eventId).toBeNull()
    expect(groupRow.before).toEqual(groupBefore)
    expect(groupRow.after).toEqual({ ...groupBefore, isPositionManual: false, updatedAt: NOW })
    expect(groupRow.changed).toBe(true)
    for (const eventId of [eventIds[0], eventIds[2]]) {
      const row = rowsByEvent.get(eventId)!
      expect(row.changed).toBe(true)
      expect(row.after.isPositionManual).toBe(false)
      expect(row.after.updatedAt).toBe(NOW)
    }
    const bRow = rowsByEvent.get(eventIds[1])!
    expect(bRow.changed).toBe(false)
    expect(bRow.before).toEqual(bBefore)
    expect(bRow.after).toEqual(bBefore)
    expect(bRow.after.updatedAt).toBe(bBefore.updatedAt)
    // Event B 不写库：updated_at 与 manual 原样
    expect(currentEvent(eventIds[1])).toEqual(bBefore)
    // 坐标 / 尺寸保持不变
    expect(currentEvent(eventIds[0]).positionX).toBe(aBefore.positionX)
    expect(currentEvent(eventIds[2]).positionY).toBe(cBefore.positionY)
    const fpUnpinned = currentFingerprint()
    expect(unpinResult!.occupiedFingerprint).toBe(fpUnpinned)
    expect(fpUnpinned).not.toBe(fpMixed)
    expect(changeLogCount()).toBe(logBefore)
    expect(canvasUpdatedAt()).toBe(canvasBefore)

    // Undo 目标：恢复混合态（Group/A/C=true，B=false）
    const undoResult = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({
        groupTarget: true,
        eventTargets: { [eventIds[0]]: true, [eventIds[1]]: false, [eventIds[2]]: true },
        now: NOW + 1
      })
    )
    expect(undoResult!.changed).toBe(true)
    const undoRows = new Map(undoResult!.rows.filter((r) => r.eventId).map((r) => [r.eventId!, r] as const))
    expect(undoResult!.rows[0].changed).toBe(true)
    expect(undoResult!.rows[0].after.isPositionManual).toBe(true)
    expect(undoResult!.rows[0].after.updatedAt).toBe(NOW + 1)
    expect(undoRows.get(eventIds[0])!.changed).toBe(true)
    expect(undoRows.get(eventIds[0])!.after.isPositionManual).toBe(true)
    expect(undoRows.get(eventIds[1])!.changed).toBe(false)
    expect(undoRows.get(eventIds[1])!.after).toEqual(bBefore)
    expect(undoRows.get(eventIds[2])!.changed).toBe(true)
    expect(undoRows.get(eventIds[2])!.after.isPositionManual).toBe(true)
    // Event B 两次操作都未写
    expect(currentEvent(eventIds[1])).toEqual(bBefore)
    expect(currentGroup().isPositionManual).toBe(true)
    expect(currentEvent(eventIds[0]).isPositionManual).toBe(true)
    expect(currentEvent(eventIds[2]).isPositionManual).toBe(true)
    // Undo 后指纹回到混合态对应指纹（updatedAt 不参与指纹）
    expect(undoResult!.occupiedFingerprint).toBe(fpMixed)
    expect(undoResult!.occupiedFingerprint).toBe(currentFingerprint())

    // Redo：再次全部解除，指纹回到解除态
    const redoResult = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({
        groupTarget: false,
        eventTargets: { [eventIds[0]]: false, [eventIds[1]]: false, [eventIds[2]]: false },
        now: NOW + 2
      })
    )
    expect(redoResult!.changed).toBe(true)
    expect(redoResult!.occupiedFingerprint).toBe(fpUnpinned)
    expect(redoResult!.occupiedFingerprint).toBe(currentFingerprint())
    expect(currentEvent(eventIds[1])).toEqual(bBefore)
  })

  it('Group 固定但 Event 全未固定：只更新 Group，Event 行全部零写入', () => {
    setManual(null, true)
    const eventRowsBefore = sortedEventPlacements()
    const result = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false), now: NOW })
    )
    expect(result!.changed).toBe(true)
    expect(result!.rows[0].changed).toBe(true)
    expect(result!.rows.slice(1).every((row) => row.changed === false)).toBe(true)
    expect(sortedEventPlacements()).toEqual(eventRowsBefore)
  })

  it('全部未固定：整组 changed:false，所有行 before/after 一致、零写入、指纹不变', () => {
    const beforeRows = rawRows()
    const fpBefore = currentFingerprint()
    const result = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false), now: NOW })
    )
    expect(result!.changed).toBe(false)
    expect(result!.rows.every((row) => row.changed === false)).toBe(true)
    for (const row of result!.rows) expect(row.after).toEqual(row.before)
    expect(rawRows()).toEqual(beforeRows)
    expect(result!.occupiedFingerprint).toBe(fpBefore)
  })

  it('整组 CAS：Group / Event 行快照不匹配、错误指纹、身份不匹配全部拒绝且零写入', () => {
    setAllManual(true)
    const beforeRows = rawRows()

    // Group 坐标不匹配
    {
      const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
      const scope = groupScopeOf(input)
      scope.expectedGroup.expected = {
        ...scope.expectedGroup.expected,
        expectedPositionX: currentGroup().positionX + 1
      }
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /journey group/)
    }
    // Event updatedAt 不匹配
    {
      const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
      const scope = groupScopeOf(input)
      scope.expectedEvents[0].expected = {
        ...scope.expectedEvents[0].expected,
        expectedUpdatedAt: scope.expectedEvents[0].expected.expectedUpdatedAt + 1
      }
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /journey event/)
    }
    // Group placementId 身份不匹配
    {
      const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
      groupScopeOf(input).expectedGroup.placementId = randomUUID()
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /identity changed/)
    }
    // Event placementId 身份不匹配
    {
      const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
      groupScopeOf(input).expectedEvents[0].placementId = randomUUID()
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /identity changed/)
    }
    // expected 指纹错误
    {
      const input = groupSnapshotInput({
        groupTarget: false,
        eventTargets: allTargets(false),
        expectedOccupiedFingerprint: 'stale-fingerprint'
      })
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /fingerprint changed/)
    }
    expect(rawRows()).toEqual(beforeRows)
    expect(currentGroup().isPositionManual).toBe(true)
  })
})

// ================================================================
// C. 完整成员集合
// ================================================================

describe('Batch 6.3.1：完整成员集合校验', () => {
  it('新增 Event 后整组拒绝 STALE_RECORD，零部分解除', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
    const addedEventId = randomUUID()
    insertEventRow(addedEventId, journeyId, 99)
    journeyRepo.placeJourney(handle.db, {
      canvasId,
      journeyId,
      group: { positionX: 140, positionY: 180, width: 360, height: 220 },
      nodes: [{ eventId: addedEventId, positionX: 900, positionY: 900, width: 100, height: 80 }],
      now: 5_000
    })
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /member set changed/)
    const after = rawRows()
    for (const row of beforeRows) expect(after.find((item) => item.id === row.id)).toEqual(row)
    expect(currentEvent(addedEventId).isPositionManual).toBe(false)
  })

  it('删除 Event 后整组拒绝 STALE_RECORD，剩余行零解除', () => {
    setAllManual(true)
    const removedEventId = eventIds[2]
    const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
    const beforeRemaining = rawRows().filter((row) => row.event_id !== removedEventId)
    handle.db.delete(agentJourneyEvents).where(eq(agentJourneyEvents.id, removedEventId)).run()
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /member set changed/)
    expect(rawRows()).toEqual(beforeRemaining)
    expect(currentGroup().isPositionManual).toBe(true)
    expect(currentEvent(eventIds[0]).isPositionManual).toBe(true)
  })

  it('Event 转移至其他 Journey 后整组拒绝 STALE_RECORD（归属校验）', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
    const otherJourneyId = randomUUID()
    insertJourneyRow(otherJourneyId)
    handle.db
      .update(agentJourneyEvents)
      .set({ journeyId: otherJourneyId })
      .where(eq(agentJourneyEvents.id, eventIds[0]))
      .run()
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /ownership changed/)
    expect(rawRows()).toEqual(beforeRows)
  })

  it('expected 重复 Event ID 直接拒绝且零写入', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
    const scope = groupScopeOf(input)
    scope.expectedEvents.push({ ...scope.expectedEvents[0] })
    expect(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input)).toThrow(/duplicate eventId/)
    expect(rawRows()).toEqual(beforeRows)
  })

  it('expected 成员缺失 / 多余均拒绝 STALE_RECORD 且零写入', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    // 缺失一个 expected（实际集合更大）
    {
      const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
      const scope = groupScopeOf(input)
      scope.expectedEvents = scope.expectedEvents.slice(0, -1)
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /member set changed/)
    }
    // 多余一个 expected（实际集合更小）
    {
      const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
      const scope = groupScopeOf(input)
      const first = scope.expectedEvents[0]
      scope.expectedEvents.push({
        eventId: randomUUID(),
        placementId: randomUUID(),
        expected: { ...first.expected },
        targetIsPositionManual: true
      })
      expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /member set changed/)
    }
    expect(rawRows()).toEqual(beforeRows)
  })

  it('expected 逆序输入仍按集合匹配，返回行按 eventId 稳定升序', () => {
    setAllManual(true)
    const result = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({
        groupTarget: false,
        eventTargets: allTargets(false),
        expectedEventsOrder: 'desc'
      })
    )
    expect(result!.changed).toBe(true)
    const resultIds = result!.rows.filter((row) => row.eventId).map((row) => row.eventId!)
    expect(resultIds).toEqual([...eventIds].sort(compareId))
  })

  it('空 Journey：仅 Group 行可变化，events 为空；Group 目标相同则 changed:false', () => {
    const emptyJourneyId = randomUUID()
    insertJourneyRow(emptyJourneyId)
    journeyRepo.placeJourney(handle.db, {
      canvasId,
      journeyId: emptyJourneyId,
      group: { positionX: 800, positionY: 800, width: 260, height: 120 },
      nodes: [],
      now: 6_000
    })
    setRowUpdatedAt(null, 6_001, emptyJourneyId)
    setManual(null, true, emptyJourneyId)
    const fpBefore = currentFingerprint()
    const result = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({
        groupTarget: false,
        eventTargets: {},
        targetJourneyId: emptyJourneyId,
        now: NOW
      })
    )
    expect(result!.changed).toBe(true)
    expect(result!.rows).toHaveLength(1)
    expect(result!.rows[0].kind).toBe('group')
    expect(result!.rows[0].eventId).toBeNull()
    expect(result!.rows[0].changed).toBe(true)
    expect(result!.rows[0].after.isPositionManual).toBe(false)
    expect(result!.occupiedFingerprint).toBe(currentFingerprint())
    expect(result!.occupiedFingerprint).not.toBe(fpBefore)

    // 再次以 false 目标调用：Group 已未固定 → changed:false
    const again = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({
        groupTarget: false,
        eventTargets: {},
        targetJourneyId: emptyJourneyId,
        now: NOW + 1
      })
    )
    expect(again!.changed).toBe(false)
    expect(again!.rows[0].changed).toBe(false)
    expect(currentGroup(emptyJourneyId).updatedAt).toBe(NOW)
  })

  it('单 Event Journey：Group scope 正常处理 1 个 Event', () => {
    const singleJourneyId = randomUUID()
    insertJourneyRow(singleJourneyId)
    const singleEventId = randomUUID()
    insertEventRow(singleEventId, singleJourneyId, 1)
    journeyRepo.placeJourney(handle.db, {
      canvasId,
      journeyId: singleJourneyId,
      group: { positionX: 700, positionY: 700, width: 240, height: 140 },
      nodes: [{ eventId: singleEventId, positionX: 720, positionY: 740, width: 100, height: 80 }],
      now: 7_000
    })
    setAllManual(true, singleJourneyId)
    const result = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({
        groupTarget: false,
        eventTargets: { [singleEventId]: false },
        targetJourneyId: singleJourneyId,
        now: NOW
      })
    )
    expect(result!.changed).toBe(true)
    expect(result!.rows).toHaveLength(2)
    expect(result!.rows[1].eventId).toBe(singleEventId)
    expect(result!.rows[1].changed).toBe(true)
    expect(journeyRepo.isJourneyGroupAutoMovable(currentGroup(singleJourneyId), [])).toBe(true)
  })
})

// ================================================================
// D. Fingerprint 变更检测
// ================================================================

describe('Batch 6.3.1：Fingerprint 校验', () => {
  it('Record 节点移动导致 stale，写入零发生', () => {
    setAllManual(true)
    const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
    const beforeRows = rawRows()
    canvasRepo.moveNode(handle.db, handle.deviceId, nodeId, 480, 90, true)
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /fingerprint changed/)
    expect(rawRows()).toEqual(beforeRows)
  })

  it('Note 移动导致 stale，写入零发生', () => {
    setAllManual(true)
    const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
    const beforeRows = rawRows()
    const note = canvasRepo.listNotes(handle.db, canvasId).find((item) => item.id === noteId)!
    canvasRepo.updateNote(handle.db, handle.deviceId, { ...note, positionX: note.positionX + 30 })
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /fingerprint changed/)
    expect(rawRows()).toEqual(beforeRows)
  })

  it('Journey Group 折叠状态变化（不改 updated_at）由指纹捕获 stale', () => {
    setAllManual(true)
    const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
    const beforeRows = rawRows()
    handle.sqlite
      .prepare(
        `update canvas_journey_placements set collapsed = 1
         where canvas_id = ? and journey_id = ? and event_id is null`
      )
      .run(canvasId, journeyId)
    // 外部篡改本身改变了 collapsed；操作必须失败且不产生任何额外写入
    const mutatedRows = rawRows()
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /fingerprint changed/)
    expect(rawRows()).toEqual(mutatedRows)
    expect(currentGroup().isPositionManual).toBe(true)
    expect(mutatedRows.every((row) => row.updated_at !== NOW)).toBe(true)
    // 目标行之外未写入：beforeRows 与 mutatedRows 只差 group.collapsed
    expect(rawRows().filter((row) => row.event_id !== null)).toEqual(
      beforeRows.filter((row) => row.event_id !== null)
    )
  })

  it('单 Event Scope：同一 Journey 另一 Event 的几何 / Manual 变化由指纹捕获 stale', () => {
    setManual(eventIds[0], true)
    const input = eventSnapshotInput(eventIds[0], false)
    const beforeRows = rawRows()
    // 直接改另一 Event 的 manual（不改 updated_at / 坐标）→ 只影响指纹
    handle.sqlite
      .prepare('update canvas_journey_placements set is_position_manual = 1 where id = ?')
      .run(currentEvent(eventIds[1]).id)
    // 外部篡改本身已把另一 Event manual 置 1；操作必须失败且不写入任何行
    const mutatedRows = rawRows()
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /fingerprint changed/)
    expect(rawRows()).toEqual(mutatedRows)
    expect(currentEvent(eventIds[0]).isPositionManual).toBe(true)
    expect(currentEvent(eventIds[0]).updatedAt).toBe(1_001)
    expect(mutatedRows.every((row) => row.updated_at !== NOW)).toBe(true)
    // 目标之外的原有行未被此次操作改写（仅 eventIds[1] 的外部篡改存在）
    expect(rawRows().filter((row) => row.event_id !== eventIds[1])).toEqual(
      beforeRows.filter((row) => row.event_id !== eventIds[1])
    )
  })

  it('单 Event Scope：同一 Journey 另一 Event 的几何位置变化由指纹捕获 stale', () => {
    setManual(eventIds[0], true)
    const input = eventSnapshotInput(eventIds[0], false)
    const beforeRows = rawRows()
    const otherRow = currentEvent(eventIds[1])
    // 直接改另一 Event 的 position_x（不改 updated_at / manual）→ 只影响指纹
    handle.sqlite
      .prepare('update canvas_journey_placements set position_x = ? where id = ?')
      .run(otherRow.positionX + 77, otherRow.id)
    const mutatedRows = rawRows()
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /fingerprint changed/)
    expect(rawRows()).toEqual(mutatedRows)
    expect(currentEvent(eventIds[0]).isPositionManual).toBe(true)
    expect(currentEvent(eventIds[0]).updatedAt).toBe(1_001)
    // 仅另一 Event 的几何被外部改写，目标行与其余行未被操作写入
    expect(rawRows().filter((row) => row.event_id !== eventIds[1])).toEqual(
      beforeRows.filter((row) => row.event_id !== eventIds[1])
    )
  })

  it('无关 Journey 的几何变化导致 stale（静态障碍覆盖全部 Journey）', () => {
    setAllManual(true)
    const otherJourneyId = randomUUID()
    insertJourneyRow(otherJourneyId)
    const otherEventId = randomUUID()
    insertEventRow(otherEventId, otherJourneyId, 1)
    journeyRepo.placeJourney(handle.db, {
      canvasId,
      journeyId: otherJourneyId,
      group: { positionX: 1200, positionY: 400, width: 240, height: 140 },
      nodes: [{ eventId: otherEventId, positionX: 1220, positionY: 440, width: 100, height: 80 }],
      now: 8_000
    })
    const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
    const beforeRows = rawRows()
    journeyRepo.moveJourneyEvent(handle.db, {
      canvasId,
      eventId: otherEventId,
      positionX: 1320,
      positionY: 520,
      now: 8_001,
      manual: true
    })
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /fingerprint changed/)
    expect(rawRows()).toEqual(beforeRows)
  })

  it('写后指纹与提交后实时权威指纹逐次一致（Unpin / Undo / Redo 多轮）', () => {
    setAllManual(true)
    const expectedFpPinned = currentFingerprint()

    const unpin = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false), now: NOW })
    )!
    expect(unpin.occupiedFingerprint).toBe(currentFingerprint())
    const expectedFpUnpinned = unpin.occupiedFingerprint
    expect(expectedFpUnpinned).not.toBe(expectedFpPinned)

    const undo = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({ groupTarget: true, eventTargets: allTargets(true), now: NOW + 1 })
    )!
    expect(undo.occupiedFingerprint).toBe(currentFingerprint())
    expect(undo.occupiedFingerprint).toBe(expectedFpPinned)

    const redo = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false), now: NOW + 2 })
    )!
    expect(redo.occupiedFingerprint).toBe(currentFingerprint())
    expect(redo.occupiedFingerprint).toBe(expectedFpUnpinned)
  })

  it('同毫秒连续写入（updatedAt 完全相同）多轮 Undo/Redo 仍正确，指纹只随 manual 位切换', () => {
    setAllManual(true)
    const fpPinned = currentFingerprint()
    const sameNow = 1_900_000_123_456

    const unpin = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false), now: sameNow })
    )!
    expect(unpin.changed).toBe(true)
    expect(unpin.occupiedFingerprint).toBe(currentFingerprint())
    expect(currentGroup().updatedAt).toBe(sameNow)
    expect(currentEvent(eventIds[0]).updatedAt).toBe(sameNow)
    const fpUnpinned = unpin.occupiedFingerprint

    // Undo 与 Unpin 同毫秒：updatedAt 数值不变，但 manual 0 → 1 + 完整 CAS 仍成功
    const undo = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({ groupTarget: true, eventTargets: allTargets(true), now: sameNow })
    )!
    expect(undo.changed).toBe(true)
    expect(currentGroup().updatedAt).toBe(sameNow)
    expect(currentEvent(eventIds[2]).updatedAt).toBe(sameNow)
    expect(undo.occupiedFingerprint).toBe(currentFingerprint())
    expect(undo.occupiedFingerprint).toBe(fpPinned)

    // Redo 同毫秒再次成功
    const redo = journeyRepo.applyJourneyManualSnapshot(
      handle.db,
      groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false), now: sameNow })
    )!
    expect(redo.changed).toBe(true)
    expect(currentEvent(eventIds[1]).updatedAt).toBe(sameNow)
    expect(redo.occupiedFingerprint).toBe(fpUnpinned)
    expect(redo.occupiedFingerprint).toBe(currentFingerprint())
  })
})

// ================================================================
// E. 事务回滚
// ================================================================

describe('Batch 6.3.1：事务失败与回滚（真实 SQLite Trigger）', () => {
  it('Group 更新后末位 Event 被并发篡改 → CAS 失败，整组连同触发器修改一起回滚', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    const lastEventId = [...eventIds].sort(compareId).at(-1)!
    handle.sqlite.exec(`
      create trigger bp_test_snapshot_tamper
      after update on canvas_journey_placements
      when new.event_id is null
      begin
        update canvas_journey_placements
        set position_x = position_x + 5000
        where canvas_id = '${canvasId}' and event_id = '${lastEventId}';
      end;
    `)
    const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
    expectStale(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input), /STALE_RECORD/)
    expect(rawRows()).toEqual(beforeRows)
    expect(currentGroup().isPositionManual).toBe(true)
    expect(currentEvent(lastEventId).isPositionManual).toBe(true)
  })

  it('末位 Event 触发器 RAISE(ABORT) → 全部行 / updatedAt / change_log / canvases.updated_at 不变', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    const lastEventId = [...eventIds].sort(compareId).at(-1)!
    const logBefore = changeLogCount()
    const canvasBefore = canvasUpdatedAt()
    handle.sqlite.exec(`
      create trigger bp_test_snapshot_abort
      after update on canvas_journey_placements
      when new.event_id = '${lastEventId}'
      begin
        select raise(abort, 'forced snapshot failure');
      end;
    `)
    const input = groupSnapshotInput({ groupTarget: false, eventTargets: allTargets(false) })
    expect(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input)).toThrow(
      /forced snapshot failure/
    )
    expect(rawRows()).toEqual(beforeRows)
    expect(currentGroup().isPositionManual).toBe(true)
    expect(currentEvent(eventIds[0]).isPositionManual).toBe(true)
    expect(currentEvent(lastEventId).isPositionManual).toBe(true)
    expect(currentGroup().updatedAt).toBe(1_000)
    expect(changeLogCount()).toBe(logBefore)
    expect(canvasUpdatedAt()).toBe(canvasBefore)
  })

  it('单 Event 写入触发器 RAISE(ABORT) → 原样传播且零写入', () => {
    setManual(eventIds[0], true)
    const beforeRows = rawRows()
    handle.sqlite.exec(`
      create trigger bp_test_snapshot_single_abort
      after update on canvas_journey_placements
      when new.event_id = '${eventIds[0]}'
      begin
        select raise(abort, 'forced single snapshot failure');
      end;
    `)
    const input = eventSnapshotInput(eventIds[0], false)
    expect(() => journeyRepo.applyJourneyManualSnapshot(handle.db, input)).toThrow(
      /forced single snapshot failure/
    )
    expect(rawRows()).toEqual(beforeRows)
  })
})

// ================================================================
// F. 旧 Unpin 兼容性（新增字段 + 原语义）
// ================================================================

describe('Batch 6.3.1：旧 Unpin Repository 兼容与事务内指纹', () => {
  it('unpinJourneyEvent 返回事务内写后指纹，与提交后实时权威指纹一致，原 before/after 不变', () => {
    setManual(eventIds[1], true)
    const before = currentEvent(eventIds[1])
    const fpBefore = currentFingerprint()
    const result = journeyRepo.unpinJourneyEvent(handle.db, {
      canvasId,
      journeyId,
      eventId: eventIds[1],
      ...casOf(before),
      now: NOW
    })!
    expect(result.changed).toBe(true)
    expect(result.before).toEqual(before)
    expect(result.after).toEqual({ ...before, isPositionManual: false, updatedAt: NOW })
    expect(result.occupiedFingerprint).toBe(currentFingerprint())
    expect(result.occupiedFingerprint).not.toBe(fpBefore)
  })

  it('unpinJourneyEvent 幂等路径（changed:false）也返回当前状态指纹', () => {
    const before = currentEvent(eventIds[0])
    const fpBefore = currentFingerprint()
    const result = journeyRepo.unpinJourneyEvent(handle.db, {
      canvasId,
      journeyId,
      eventId: eventIds[0],
      ...casOf(before),
      now: NOW
    })!
    expect(result.changed).toBe(false)
    expect(result.occupiedFingerprint).toBe(fpBefore)
    expect(result.occupiedFingerprint).toBe(currentFingerprint())
  })

  it('unpinJourney 返回事务内写后指纹；组内所有行与坐标语义不变', () => {
    setManual(null, true)
    setManual(eventIds[0], true)
    setManual(eventIds[1], false)
    setManual(eventIds[2], true)
    const fpBefore = currentFingerprint()
    const groupBefore = currentGroup()
    const bBefore = currentEvent(eventIds[1])
    const result = journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: NOW,
      expectedGroup: casOf(groupBefore),
      expectedEvents: sortedEventPlacements().map((row) => ({
        eventId: row.eventId!,
        ...casOf(row)
      }))
    })!
    expect(result.changed).toBe(true)
    expect(result.group.before).toEqual(groupBefore)
    expect(result.group.after.isPositionManual).toBe(false)
    expect(result.events.every((entry) => entry.after.isPositionManual === false)).toBe(true)
    expect(currentEvent(eventIds[1])).toEqual(bBefore)
    expect(result.occupiedFingerprint).toBe(currentFingerprint())
    expect(result.occupiedFingerprint).not.toBe(fpBefore)
    // 返回行稳定按 eventId 升序
    const ids = result.events.map((entry) => entry.before.eventId!)
    expect(ids).toEqual([...ids].sort(compareId))
  })

  it('旧 unpinJourney 结果字段仍可解构 changed/group/events；Batch 6.2 Service 返回 DTO 不受新字段影响', () => {
    setAllManual(true)
    const result = journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: NOW,
      expectedGroup: casOf(currentGroup()),
      expectedEvents: sortedEventPlacements().map((row) => ({
        eventId: row.eventId!,
        ...casOf(row)
      }))
    })!
    expect(Object.keys(result).sort()).toEqual(['changed', 'events', 'group', 'occupiedFingerprint'])
    expect(result.occupiedFingerprint.length).toBeGreaterThan(0)
  })
})
