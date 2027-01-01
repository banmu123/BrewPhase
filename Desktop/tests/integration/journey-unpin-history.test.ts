import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CanvasNodeDropInput, RecordDraft } from '@shared/contracts'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { agentJourneyEvents, agentJourneys } from '../../src/main/database/schema'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import * as journeyRepo from '../../src/main/database/repositories/canvas-journey'
import * as recordsRepo from '../../src/main/database/repositories/records'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import {
  ApplicationError,
  isApplicationError
} from '../../src/main/application/errors'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import {
  CanvasLayoutRegistry,
  type CanvasJourneyUnpinUndoRecord,
  type CanvasNodeUndoRecord,
  type JourneyHistoryEntry
} from '../../src/main/application/canvas/canvas-layout'

/**
 * Phase 3 Batch 6.3.2：Journey Manual Unpin → 统一 Canvas Undo/Redo 历史集成测试。
 *
 * 全部使用真实 SQLite 文件、真实 CanvasService、真实 CanvasLayoutRegistry；
 * 并发场景通过注入时钟钩子（`clock.beforeNow`）在「Service 构造 Repository 输入之后、
 * 事务执行之前」修改数据库；事务中途失败通过真实 SQLite 触发器注入。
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

function insertJourneyRow(id: string, title = '测试 Journey'): void {
  const now = Date.now()
  handle.db
    .insert(agentJourneys)
    .values({
      id,
      title,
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

function insertPlacementRow(input: {
  canvas: string
  journey: string
  eventId: string | null
  positionX: number
  positionY: number
  width: number
  height: number
  manual?: boolean
  updatedAt: number
}): void {
  handle.sqlite
    .prepare(
      `insert into canvas_journey_placements
        (id, canvas_id, journey_id, event_id, position_x, position_y, width, height, z_index, collapsed, is_position_manual, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
    )
    .run(
      randomUUID(),
      input.canvas,
      input.journey,
      input.eventId,
      input.positionX,
      input.positionY,
      input.width,
      input.height,
      input.manual ? 1 : 0,
      input.updatedAt
    )
}

/** 在指定 Canvas 创建 Journey（含事件）并放置到画布；返回事件 ID 列表。 */
function seedJourneyOnCanvas(targetCanvasId: string, targetJourneyId: string, count: number): string[] {
  insertJourneyRow(targetJourneyId)
  const ids = Array.from({ length: count }, () => randomUUID())
  ids.forEach((id, index) => insertEventRow(id, targetJourneyId, index + 1))
  service.placeJourneyOnCanvas({ canvasId: targetCanvasId, journeyId: targetJourneyId })
  return ids
}

function compareEventId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sortedEventIdsOf(targetJourneyId: string, targetCanvasId = canvasId): string[] {
  return journeyRepo
    .listEventPlacements(handle.db, targetCanvasId, targetJourneyId)
    .map((row) => row.eventId!)
    .sort(compareEventId)
}

function groupRow(targetJourneyId = journeyId, targetCanvasId = canvasId): journeyRepo.JourneyPlacement {
  const row = journeyRepo.getGroupPlacement(handle.db, targetCanvasId, targetJourneyId)
  if (!row) throw new Error('missing journey group placement')
  return row
}

function eventRow(eventId: string, targetJourneyId = journeyId, targetCanvasId = canvasId): journeyRepo.JourneyPlacement {
  const row = journeyRepo
    .listEventPlacements(handle.db, targetCanvasId, targetJourneyId)
    .find((item) => item.eventId === eventId)
  if (!row) throw new Error(`missing event placement ${eventId}`)
  return row
}

function placementRows(targetCanvasId = canvasId): journeyRepo.JourneyPlacement[] {
  return journeyRepo.listPlacements(handle.db, targetCanvasId)
}

function setManualSql(
  targetCanvasId: string,
  targetJourneyId: string,
  eventId: string | null,
  manual: boolean
): void {
  handle.sqlite
    .prepare(
      `update canvas_journey_placements set is_position_manual = ?
       where canvas_id = ? and journey_id = ? and event_id is ?`
    )
    .run(manual ? 1 : 0, targetCanvasId, targetJourneyId, eventId)
}

function setManual(eventId: string | null, manual: boolean): void {
  setManualSql(canvasId, journeyId, eventId, manual)
}

function setAllManual(manual: boolean): void {
  handle.sqlite
    .prepare(
      `update canvas_journey_placements set is_position_manual = ?
       where canvas_id = ? and journey_id = ?`
    )
    .run(manual ? 1 : 0, canvasId, journeyId)
}

function status() {
  return service.getCanvasLayoutStatus(canvasId)
}

function registry(): CanvasLayoutRegistry {
  return (service as unknown as { layoutRegistry: CanvasLayoutRegistry }).layoutRegistry
}

function currentRecord() {
  return registry().getUndo(canvasId)
}

function journeyRecord(): CanvasJourneyUnpinUndoRecord {
  const record = currentRecord()
  if (!record || record.source !== 'journey-unpin') throw new Error('expected journey undo record')
  return record
}

function undo(token: string, targetCanvasId = canvasId) {
  return service.undoCanvasLayout({ canvasId: targetCanvasId, undoToken: token })
}

function redo(token: string, targetCanvasId = canvasId) {
  return service.redoCanvasOperation({ canvasId: targetCanvasId, redoToken: token })
}

function resetEmits(): void {
  emitted.length = 0
}

function canvasEmits(): number {
  return emitted.filter((domain) => domain === 'canvas').length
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

function catchError(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected operation to throw, but it succeeded')
}

function expectStaleUndo(run: () => unknown, marker = 'STALE_UNDO'): void {
  const error = catchError(run)
  expect(isApplicationError(error)).toBe(true)
  expect((error as ApplicationError).code).toBe('STALE_RECORD')
  expect((error as Error).message).toContain(marker)
}

function addPlacedNode(x: number, y: number, manual = false): string {
  const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft(`记录-${randomUUID()}`))
  const node = canvasRepo.addNode(handle.db, handle.deviceId, canvasId, record.id)
  canvasRepo.moveNode(handle.db, handle.deviceId, node.id, x, y, manual)
  return node.id
}

function nodeById(id: string) {
  const node = canvasRepo.listNodes(handle.db, canvasId).find((item) => item.id === id)
  if (!node) throw new Error(`missing node ${id}`)
  return node
}

function dropInputFor(nodeId: string, targetX: number, targetY: number): CanvasNodeDropInput {
  const node = nodeById(nodeId)
  return {
    canvasId,
    nodeId,
    operationId: randomUUID(),
    targetX,
    targetY,
    expectedPositionX: node.positionX,
    expectedPositionY: node.positionY,
    expectedIsPositionManual: node.isPositionManual,
    expectedWidth: node.width,
    expectedHeight: node.height
  }
}

function applyLayout(): {
  undoToken: string
  nodes: string[]
  before: Array<{ id: string; positionX: number; positionY: number }>
} {
  const nodes = [
    addPlacedNode(1900, 900, false),
    addPlacedNode(2400, 1300, false),
    addPlacedNode(2900, 1700, false)
  ]
  const before = nodes.map((id) => {
    const node = nodeById(id)
    return { id, positionX: node.positionX, positionY: node.positionY }
  })
  const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
  expect(summary.changedCount).toBeGreaterThan(0)
  const applied = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
  expect(applied.applied).toBeGreaterThan(0)
  expect(applied.undoToken).toBeTruthy()
  return { undoToken: applied.undoToken!, nodes, before }
}

function unpinEvent(eventId: string, targetCanvasId = canvasId, targetJourneyId = journeyId) {
  return service.unpinJourneyEventOnCanvas({
    canvasId: targetCanvasId,
    journeyId: targetJourneyId,
    eventId
  })
}

function unpinGroup(targetCanvasId = canvasId, targetJourneyId = journeyId) {
  return service.unpinJourneyOnCanvas({
    canvasId: targetCanvasId,
    journeyId: targetJourneyId
  })
}

/** 时钟推进一个固定步长（测试内确定性时间，不依赖真实 sleep）。 */
function tick(step = 1_000): number {
  clock.value += step
  return clock.value
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-journey-unpin-history-'))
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
  canvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '主画布').id
  journeyId = randomUUID()
  eventIds = seedJourneyOnCanvas(canvasId, journeyId, 3)
  resetEmits()
})

afterEach(() => {
  clock.beforeNow = null
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

// ================================================================
// A. 基础历史登记
// ================================================================

describe('Batch 6.3.2 A：Unpin 成功登记 Journey History', () => {
  it('A1 单 Event Unpin changed=true 登记：canUndo + undoToken，记录字段来自 Repository 权威结果', () => {
    setManual(eventIds[1], true)
    const beforeRow = eventRow(eventIds[1])
    const beforeGroup = groupRow()
    const beforeFingerprint = canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [])
    expect(status().canUndo).toBe(false)

    const t1 = tick()
    const result = unpinEvent(eventIds[1])
    expect(result.changed).toBe(true)
    expect(canvasEmits()).toBe(1)

    const undoState = status()
    expect(undoState.canUndo).toBe(true)
    expect(undoState.undoToken).toBeTruthy()
    expect(undoState.canRedo).toBe(false)
    expect(undoState.redoToken).toBeNull()

    const record = journeyRecord()
    expect(record.undoToken).toBe(undoState.undoToken)
    expect(record.stage).toBe('did')
    expect(record.redoToken).toBeNull()
    expect(record.scope).toBe('journey-event')
    expect(record.journeyId).toBe(journeyId)
    expect(record.entries).toEqual([])
    expect(record.journeyEntries).toHaveLength(1)
    const [entry] = record.journeyEntries
    expect(entry.kind).toBe('journey-event')
    expect(entry.placementId).toBe(beforeRow.id)
    expect(entry.eventId).toBe(eventIds[1])
    expect(entry.journeyId).toBe(journeyId)
    expect(entry.beforeManual).toBe(true)
    expect(entry.afterManual).toBe(false)
    expect(entry.expected).toEqual({
      positionX: beforeRow.positionX,
      positionY: beforeRow.positionY,
      updatedAt: t1,
      isPositionManual: false
    })
    // 指纹来自 Repository 事务内写后结果，等于当前权威指纹且不同于写前
    expect(record.occupiedFingerprint).toBe(
      canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [])
    )
    expect(record.occupiedFingerprint).not.toBe(beforeFingerprint)
    // 未触碰 Group 与坐标
    expect(groupRow()).toEqual(beforeGroup)
    expect(eventRow(eventIds[1]).positionX).toBe(beforeRow.positionX)
    expect(eventRow(eventIds[1]).positionY).toBe(beforeRow.positionY)
  })

  it('A2 整组 Unpin changed=true 登记：Group 行 + 全部 Event 行', () => {
    setAllManual(true)
    const t1 = tick()
    const result = unpinGroup()
    expect(result.changed).toBe(true)
    expect(result.group.changed).toBe(true)
    expect(result.events.every((entry) => entry.changed)).toBe(true)
    expect(canvasEmits()).toBe(1)

    const record = journeyRecord()
    expect(record.scope).toBe('journey-group')
    expect(record.journeyId).toBe(journeyId)
    expect(record.journeyEntries).toHaveLength(1 + eventIds.length)
    const [groupEntry, ...eventEntries] = record.journeyEntries
    expect(groupEntry.kind).toBe('journey-group')
    expect(groupEntry.eventId).toBeNull()
    expect(groupEntry.placementId).toBe(groupRow().id)
    expect(groupEntry.beforeManual).toBe(true)
    expect(groupEntry.afterManual).toBe(false)
    expect(groupEntry.expected.updatedAt).toBe(t1)
    expect(eventEntries.map((entry) => entry.eventId)).toEqual(sortedEventIdsOf(journeyId))
    for (const entry of eventEntries) {
      expect(entry.kind).toBe('journey-event')
      expect(entry.beforeManual).toBe(true)
      expect(entry.afterManual).toBe(false)
      expect(entry.expected.updatedAt).toBe(t1)
      expect(entry.expected.isPositionManual).toBe(false)
      const row = eventRow(entry.eventId!)
      expect(entry.placementId).toBe(row.id)
      expect(entry.expected.positionX).toBe(row.positionX)
      expect(entry.expected.positionY).toBe(row.positionY)
    }
    expect(status().canUndo).toBe(true)
  })

  it('A3 整组历史包含未变化 Event（部分固定状态）', () => {
    setManual(null, true)
    setManual(eventIds[0], true)
    setManual(eventIds[2], true)
    const unchangedBefore = eventRow(eventIds[1])
    expect(unchangedBefore.isPositionManual).toBe(false)

    tick()
    const result = unpinGroup()
    expect(result.changed).toBe(true)
    const record = journeyRecord()
    expect(record.journeyEntries).toHaveLength(4)
    const unchangedEntry = record.journeyEntries.find((entry) => entry.eventId === eventIds[1])!
    expect(unchangedEntry.kind).toBe('journey-event')
    expect(unchangedEntry.beforeManual).toBe(false)
    expect(unchangedEntry.afterManual).toBe(false)
    expect(unchangedEntry.expected).toEqual({
      positionX: unchangedBefore.positionX,
      positionY: unchangedBefore.positionY,
      updatedAt: unchangedBefore.updatedAt,
      isPositionManual: false
    })
    // 未变化行的 updatedAt 不被推进
    expect(eventRow(eventIds[1]).updatedAt).toBe(unchangedBefore.updatedAt)
  })

  it('A4 changed=false 不覆盖已有 Node 历史（单 Event 已未固定）', () => {
    const layout = applyLayout()
    const tokenAfterLayout = status().undoToken!
    expect(tokenAfterLayout).toBe(layout.undoToken)
    const rowsBefore = placementRows()
    resetEmits()

    const result = unpinEvent(eventIds[0])
    expect(result.changed).toBe(false)
    expect(canvasEmits()).toBe(0)
    expect(placementRows()).toEqual(rowsBefore)
    expect(status().undoToken).toBe(tokenAfterLayout)
    expect(currentRecord()?.source).not.toBe('journey-unpin')
    // 旧 Node 历史仍可撤销
    const undone = undo(tokenAfterLayout)
    expect(undone.undone).toBeGreaterThan(0)
    for (const expected of layout.before) {
      expect(nodeById(expected.id).positionX).toBe(expected.positionX)
      expect(nodeById(expected.id).positionY).toBe(expected.positionY)
    }
  })

  it('A5 changed=false 不覆盖已有 History（整组全部未固定）', () => {
    const layout = applyLayout()
    const tokenAfterLayout = status().undoToken!
    const rowsBefore = placementRows()
    resetEmits()

    const result = unpinGroup()
    expect(result.changed).toBe(false)
    expect(canvasEmits()).toBe(0)
    expect(placementRows()).toEqual(rowsBefore)
    expect(status().undoToken).toBe(tokenAfterLayout)
    expect(currentRecord()?.source).not.toBe('journey-unpin')
  })

  it('A6 新 Journey Unpin 覆盖旧 Drop/LayoutPlan 历史，旧 token 失效', () => {
    const layout = applyLayout()
    const oldToken = layout.undoToken
    const nodeAfterLayout = nodeById(layout.nodes[0])
    setManual(eventIds[0], true)
    tick()
    resetEmits()

    const result = unpinEvent(eventIds[0])
    expect(result.changed).toBe(true)
    const newToken = status().undoToken!
    expect(newToken).not.toBe(oldToken)
    expect(currentRecord()?.source).toBe('journey-unpin')
    // 旧 Node token 无法操作新记录，且不清除新记录
    expectStaleUndo(() => undo(oldToken))
    expect(status().undoToken).toBe(newToken)
    // 新历史撤销恢复 Journey Manual，不恢复节点坐标
    tick()
    const undone = undo(newToken)
    expect(undone.undone).toBe(1)
    expect(undone.changedIds).toEqual([eventRow(eventIds[0]).id])
    expect(eventRow(eventIds[0]).isPositionManual).toBe(true)
    expect(nodeById(layout.nodes[0]).positionX).toBe(nodeAfterLayout.positionX)
    expect(nodeById(layout.nodes[0]).positionY).toBe(nodeAfterLayout.positionY)
  })

  it('A7 新 LayoutPlan 覆盖 Journey 历史，旧 Journey token 失效', () => {
    setManual(eventIds[0], true)
    tick()
    expect(unpinEvent(eventIds[0]).changed).toBe(true)
    const journeyToken = status().undoToken!
    expect(currentRecord()?.source).toBe('journey-unpin')

    // 先准备散乱节点再重新预览应用（应用成功覆盖历史）
    const nodes = [
      addPlacedNode(1900, 900, false),
      addPlacedNode(2400, 1300, false)
    ]
    const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    expect(summary.changedCount).toBeGreaterThan(0)
    const applied = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    expect(applied.undoToken).toBeTruthy()
    const nodeToken = applied.undoToken!
    expect(nodeToken).not.toBe(journeyToken)
    expect(currentRecord()?.source).not.toBe('journey-unpin')

    // 旧 Journey token 被拒且不清除新 Node 记录
    expectStaleUndo(() => undo(journeyToken))
    expect(status().undoToken).toBe(nodeToken)
    resetEmits()
    const undone = undo(nodeToken)
    expect(undone.undone).toBeGreaterThan(0)
    // Journey 的 manual 状态保持 Unpin 后（false），未被节点 Undo 回滚
    expect(eventRow(eventIds[0]).isPositionManual).toBe(false)
    expect(nodes.length).toBe(2)
  })
})

// ================================================================
// B. Undo / Redo
// ================================================================

describe('Batch 6.3.2 B：Journey Undo / Redo', () => {
  it('B1 单 Event Undo：恢复 beforeManual，updatedAt 使用当次注入时间', () => {
    setManual(eventIds[1], true)
    const t1 = tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    const rowAfterUnpin = eventRow(eventIds[1])
    const groupBefore = groupRow()
    const otherBefore = [eventRow(eventIds[0]), eventRow(eventIds[2])]
    const token = status().undoToken!
    const t2 = tick()
    resetEmits()

    const result = undo(token)
    expect(result).toEqual({
      undone: 1,
      changedIds: [rowAfterUnpin.id],
      canUndo: false
    })
    expect(canvasEmits()).toBe(1)
    const restored = eventRow(eventIds[1])
    expect(restored.isPositionManual).toBe(true)
    expect(restored.updatedAt).toBe(t2)
    expect(t2).not.toBe(t1)
    expect(restored.positionX).toBe(rowAfterUnpin.positionX)
    expect(restored.positionY).toBe(rowAfterUnpin.positionY)
    expect(restored.width).toBe(rowAfterUnpin.width)
    expect(restored.height).toBe(rowAfterUnpin.height)
    expect(groupRow()).toEqual(groupBefore)
    expect([eventRow(eventIds[0]), eventRow(eventIds[2])]).toEqual(otherBefore)

    const state = status()
    expect(state.canUndo).toBe(false)
    expect(state.undoToken).toBeNull()
    expect(state.canRedo).toBe(true)
    expect(state.redoToken).toBeTruthy()
  })

  it('B2 单 Event Redo：重新解除固定，updatedAt / token 轮换', () => {
    setManual(eventIds[1], true)
    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    const token = status().undoToken!
    tick()
    undo(token)
    const redoToken = status().redoToken!
    const t3 = tick()
    resetEmits()

    const result = redo(redoToken)
    expect(result.status).toBe('applied')
    expect(result.redone).toBe(1)
    expect(result.changedIds).toEqual([eventRow(eventIds[1]).id])
    expect(result.undoToken).toBeTruthy()
    expect(result.undoToken).not.toBe(token)
    expect(canvasEmits()).toBe(1)
    const row = eventRow(eventIds[1])
    expect(row.isPositionManual).toBe(false)
    expect(row.updatedAt).toBe(t3)
    const state = status()
    expect(state.canUndo).toBe(true)
    expect(state.undoToken).toBe(result.undoToken)
    expect(state.canRedo).toBe(false)
    expect(state.redoToken).toBeNull()
  })

  it('B3/B4 整组 Undo / Redo：全部行恢复', () => {
    setAllManual(true)
    tick()
    const unpinned = unpinGroup()
    expect(unpinned.changed).toBe(true)
    const token = status().undoToken!

    const t2 = tick()
    const undone = undo(token)
    expect(undone.undone).toBe(4)
    expect(undone.changedIds).toHaveLength(4)
    expect(groupRow().isPositionManual).toBe(true)
    expect(groupRow().updatedAt).toBe(t2)
    for (const eventId of eventIds) {
      expect(eventRow(eventId).isPositionManual).toBe(true)
      expect(eventRow(eventId).updatedAt).toBe(t2)
    }

    const redoToken = status().redoToken!
    const t3 = tick()
    const redone = redo(redoToken)
    expect(redone.status).toBe('applied')
    expect(redone.redone).toBe(4)
    expect(groupRow().isPositionManual).toBe(false)
    expect(groupRow().updatedAt).toBe(t3)
    for (const eventId of eventIds) {
      expect(eventRow(eventId).isPositionManual).toBe(false)
      expect(eventRow(eventId).updatedAt).toBe(t3)
    }
  })

  it('B5 混合 Manual 状态恢复 G=1,E0=1,E1=0,E2=1：未变化行零写入', () => {
    setManual(null, true)
    setManual(eventIds[0], true)
    setManual(eventIds[2], true)
    const unchangedBefore = eventRow(eventIds[1])
    tick()
    expect(unpinGroup().changed).toBe(true)
    expect(groupRow().isPositionManual).toBe(false)
    expect(eventRow(eventIds[1]).updatedAt).toBe(unchangedBefore.updatedAt)

    const token = status().undoToken!
    const t2 = tick()
    const undone = undo(token)
    expect(undone.undone).toBe(3)
    expect(undone.changedIds).not.toContain(eventRow(eventIds[1]).id)
    expect(groupRow().isPositionManual).toBe(true)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(true)
    expect(eventRow(eventIds[2]).isPositionManual).toBe(true)
    expect(eventRow(eventIds[1]).isPositionManual).toBe(false)
    expect(eventRow(eventIds[1]).updatedAt).toBe(unchangedBefore.updatedAt)
    expect(eventRow(eventIds[0]).updatedAt).toBe(t2)

    const redoToken = status().redoToken!
    const t3 = tick()
    const redone = redo(redoToken)
    expect(redone.status).toBe('applied')
    expect(redone.redone).toBe(3)
    expect(groupRow().isPositionManual).toBe(false)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(false)
    expect(eventRow(eventIds[2]).isPositionManual).toBe(false)
    expect(eventRow(eventIds[1]).isPositionManual).toBe(false)
    expect(eventRow(eventIds[1]).updatedAt).toBe(unchangedBefore.updatedAt)
    expect(eventRow(eventIds[0]).updatedAt).toBe(t3)
  })

  it('B6 全部 true → false → true → false 状态循环', () => {
    setAllManual(true)
    tick()
    expect(unpinGroup().changed).toBe(true)
    expect(placementRows().every((row) => row.isPositionManual === false)).toBe(true)
    const undoToken = status().undoToken!
    tick()
    undo(undoToken)
    expect(placementRows().every((row) => row.isPositionManual === true)).toBe(true)
    tick()
    const redoResult = redo(status().redoToken!)
    expect(redoResult.status).toBe('applied')
    expect(placementRows().every((row) => row.isPositionManual === false)).toBe(true)
  })

  it('B7 多轮 Undo/Redo（3 轮）与每轮 Token 轮换', () => {
    setManual(eventIds[1], true)
    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    let undoToken = status().undoToken!
    const seenUndoTokens = new Set<string>([undoToken])
    const seenRedoTokens = new Set<string>()
    for (let round = 0; round < 3; round += 1) {
      const undoAt = tick()
      const undone = undo(undoToken)
      expect(undone.undone).toBe(1)
      expect(eventRow(eventIds[1]).isPositionManual).toBe(true)
      expect(eventRow(eventIds[1]).updatedAt).toBe(undoAt)
      const redoToken = status().redoToken!
      expect(redoToken).toBeTruthy()
      expect(seenRedoTokens.has(redoToken)).toBe(false)
      seenRedoTokens.add(redoToken)
      expect(status().undoToken).toBeNull()

      const redoAt = tick()
      const redone = redo(redoToken)
      expect(redone.status).toBe('applied')
      expect(redone.redone).toBe(1)
      expect(eventRow(eventIds[1]).isPositionManual).toBe(false)
      expect(eventRow(eventIds[1]).updatedAt).toBe(redoAt)
      undoToken = redone.undoToken!
      expect(seenUndoTokens.has(undoToken)).toBe(false)
      seenUndoTokens.add(undoToken)
      expect(status().undoToken).toBe(undoToken)
      expect(status().redoToken).toBeNull()
    }
    expect(seenUndoTokens.size).toBe(4)
    expect(seenRedoTokens.size).toBe(3)
  })

  it('B8 旧 Undo Token 无法重复 Undo；不清除待 Redo 记录', () => {
    setManual(eventIds[1], true)
    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    const undoToken = status().undoToken!
    tick()
    undo(undoToken)
    const redoToken = status().redoToken!
    const rowsAfterUndo = placementRows()

    expectStaleUndo(() => undo(undoToken))
    expect(rowsAfterUndo).toEqual(placementRows())
    expect(status().canRedo).toBe(true)
    expect(status().redoToken).toBe(redoToken)
    expect(journeyRecord().stage).toBe('undone')
    // Redo 仍有效
    tick()
    expect(redo(redoToken).status).toBe('applied')
  })

  it('B9 旧 Redo Token 无法重复 Redo；不清除新 Undo 记录', () => {
    setManual(eventIds[1], true)
    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    const undoToken = status().undoToken!
    tick()
    undo(undoToken)
    const redoToken = status().redoToken!
    tick()
    const redone = redo(redoToken)
    expect(redone.status).toBe('applied')
    const newUndoToken = redone.undoToken!
    const rowsAfterRedo = placementRows()

    const stale = redo(redoToken)
    expect(stale).toEqual({
      status: 'stale_redo',
      canvasId,
      undoToken: null,
      redone: 0,
      changedIds: []
    })
    expect(rowsAfterRedo).toEqual(placementRows())
    expect(status().canUndo).toBe(true)
    expect(status().undoToken).toBe(newUndoToken)
    // 旧 pre-undo token 也同样不能操作新状态
    expectStaleUndo(() => undo(undoToken))
    expect(status().undoToken).toBe(newUndoToken)
  })
})

// ================================================================
// C. Snapshot 完整性
// ================================================================

describe('Batch 6.3.2 C：Snapshot 完整性、轮换与隔离', () => {
  it('C1 expected 全字段与 Repository 权威 after 一致', () => {
    setManual(null, true)
    setManual(eventIds[1], true)
    const t1 = tick()
    expect(unpinGroup().changed).toBe(true)
    const record = journeyRecord()
    expect(record.journeyEntries).toHaveLength(4)
    const groupEntry = record.journeyEntries[0]
    const group = groupRow()
    expect(groupEntry.expected).toEqual({
      positionX: group.positionX,
      positionY: group.positionY,
      updatedAt: group.updatedAt,
      isPositionManual: group.isPositionManual
    })
    for (const entry of record.journeyEntries.slice(1)) {
      const row = eventRow(entry.eventId!)
      expect(entry.expected).toEqual({
        positionX: row.positionX,
        positionY: row.positionY,
        updatedAt: row.updatedAt,
        isPositionManual: row.isPositionManual
      })
      expect(entry.afterManual).toBe(row.isPositionManual)
      expect(entry.placementId).toBe(row.id)
      expect(entry.journeyId).toBe(journeyId)
    }
    expect(groupEntry.expected.updatedAt).toBe(t1)
    expect(record.occupiedFingerprint).toBe(
      canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [])
    )
  })

  it('C2 未变化行的 expected 保持原 updatedAt，且不因 Undo/Redo 推进', () => {
    setManual(null, true)
    setManual(eventIds[0], true)
    const unchanged = eventRow(eventIds[2])
    tick()
    expect(unpinGroup().changed).toBe(true)
    const recordAfterUnpin = journeyRecord()
    const unchangedEntry = recordAfterUnpin.journeyEntries.find(
      (entry) => entry.eventId === eventIds[2]
    )!
    expect(unchangedEntry.expected.updatedAt).toBe(unchanged.updatedAt)

    const t2 = tick()
    undo(status().undoToken!)
    const recordAfterUndo = journeyRecord()
    const unchangedAfterUndo = recordAfterUndo.journeyEntries.find(
      (entry) => entry.eventId === eventIds[2]
    )!
    expect(unchangedAfterUndo.expected.updatedAt).toBe(unchanged.updatedAt)
    expect(eventRow(eventIds[2]).updatedAt).toBe(unchanged.updatedAt)
    // 变化行轮换到 t2
    const changedAfterUndo = recordAfterUndo.journeyEntries.find(
      (entry) => entry.eventId === eventIds[0]
    )!
    expect(changedAfterUndo.expected.updatedAt).toBe(t2)
    expect(changedAfterUndo.expected.isPositionManual).toBe(true)
    // Group 行轮换到 t2
    expect(recordAfterUndo.journeyEntries[0].expected.updatedAt).toBe(t2)
    expect(recordAfterUndo.journeyEntries[0].expected.isPositionManual).toBe(true)

    const t3 = tick()
    expect(redo(status().redoToken!).status).toBe('applied')
    const recordAfterRedo = journeyRecord()
    const changedAfterRedo = recordAfterRedo.journeyEntries.find(
      (entry) => entry.eventId === eventIds[0]
    )!
    expect(changedAfterRedo.expected.updatedAt).toBe(t3)
    expect(changedAfterRedo.expected.isPositionManual).toBe(false)
    expect(
      recordAfterRedo.journeyEntries.find((entry) => entry.eventId === eventIds[2])!.expected
        .updatedAt
    ).toBe(unchanged.updatedAt)
  })

  it('C3 expected 基线随每次成功 Undo/Redo 轮换（不依赖时间单调递增）', () => {
    setManual(eventIds[0], true)
    tick()
    expect(unpinEvent(eventIds[0]).changed).toBe(true)
    const afterUnpin = eventRow(eventIds[0])
    const recordUnpin = journeyRecord()
    expect(recordUnpin.journeyEntries[0].expected.updatedAt).toBe(afterUnpin.updatedAt)

    // 同毫秒（同一 clock.value）连续 Undo → Redo → Undo 仍成功
    const sameNow = clock.value
    undo(status().undoToken!)
    const afterUndo = eventRow(eventIds[0])
    expect(afterUndo.updatedAt).toBe(sameNow)
    expect(journeyRecord().journeyEntries[0].expected).toEqual({
      positionX: afterUndo.positionX,
      positionY: afterUndo.positionY,
      updatedAt: afterUndo.updatedAt,
      isPositionManual: afterUndo.isPositionManual
    })
    expect(redo(status().redoToken!).status).toBe('applied')
    const afterRedo = eventRow(eventIds[0])
    expect(journeyRecord().journeyEntries[0].expected.updatedAt).toBe(afterRedo.updatedAt)
    expect(afterRedo.isPositionManual).toBe(false)
    // 时间变化后继续保持正确（基线未复用最初时间戳，而是每轮取实际返回值）
    clock.value += 5_000
    const undoneAgain = undo(status().undoToken!)
    expect(undoneAgain.undone).toBe(1)
    expect(eventRow(eventIds[0]).updatedAt).toBe(clock.value)
    expect(journeyRecord().journeyEntries[0].expected.updatedAt).toBe(clock.value)
  })

  it('C4 occupiedFingerprint 随状态正确轮换', () => {
    setManual(eventIds[1], true)
    const fingerprintOf = () => canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [])
    const before = fingerprintOf()
    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    const afterUnpin = fingerprintOf()
    expect(afterUnpin).not.toBe(before)
    expect(journeyRecord().occupiedFingerprint).toBe(afterUnpin)

    tick()
    undo(status().undoToken!)
    const afterUndo = fingerprintOf()
    expect(afterUndo).toBe(before)
    expect(journeyRecord().occupiedFingerprint).toBe(afterUndo)

    tick()
    redo(status().redoToken!)
    const afterRedo = fingerprintOf()
    expect(afterRedo).toBe(afterUnpin)
    expect(journeyRecord().occupiedFingerprint).toBe(afterRedo)
  })

  it('C5 Registry 深拷贝隔离：getUndo / getUndoable / getRedoable 快照不暴露内部引用', () => {
    const reg = new CanvasLayoutRegistry()
    const record = makeJourneyRecord()
    reg.setUndo(record)
    const snapshot = reg.getUndoable(canvasId)!
    expect(snapshot.source).toBe('journey-unpin')
    const journeySnapshot = snapshot as CanvasJourneyUnpinUndoRecord
    journeySnapshot.journeyEntries[0]!.expected.updatedAt = 999_999
    journeySnapshot.journeyEntries[0]!.beforeManual = false
    journeySnapshot.journeyEntries[0]!.expected.positionX = -1
    journeySnapshot.journeyEntries.push({ ...journeySnapshot.journeyEntries[0]! })
    journeySnapshot.occupiedFingerprint = 'hacked'
    journeySnapshot.undoToken = 'hacked-token'
    journeySnapshot.scope = 'journey-event'

    const internal = reg.getUndoable(canvasId) as CanvasJourneyUnpinUndoRecord
    expect(internal).not.toBe(snapshot)
    expect(internal.journeyEntries).toHaveLength(2)
    expect(internal.journeyEntries[0]!.expected).toEqual({
      positionX: 0,
      positionY: 0,
      updatedAt: 100,
      isPositionManual: false
    })
    expect(internal.journeyEntries[0]!.beforeManual).toBe(true)
    expect(internal.occupiedFingerprint).toBe('fp-1')
    expect(internal.undoToken).toBe('u-1')
    expect(internal.scope).toBe('journey-group')
    expect(internal.journeyEntries[0]!.expected).not.toBe(journeySnapshot.journeyEntries[0]!.expected)

    // 轮换后 undone 记录同样深拷贝
    const rotation = rotationFor(internal, 200, 'fp-2')
    const updated = reg.markJourneyUndone(canvasId, 'u-1', rotation)!
    rotation.journeyEntries[0]!.expected.updatedAt = -777
    rotation.journeyEntries[0]!.expected.isPositionManual = true
    updated.journeyEntries[0]!.expected.updatedAt = -888
    const redoable = reg.getRedoable(canvasId) as CanvasJourneyUnpinUndoRecord
    expect(redoable.stage).toBe('undone')
    expect(redoable.journeyEntries[0]!.expected.updatedAt).toBe(200)
    expect(redoable.occupiedFingerprint).toBe('fp-2')
    // getUndo 同样独立
    const viaUndo = reg.getUndo(canvasId) as CanvasJourneyUnpinUndoRecord
    viaUndo.journeyEntries[1]!.expected.positionX = 123456
    expect((reg.getUndo(canvasId) as CanvasJourneyUnpinUndoRecord).journeyEntries[1]!.expected.positionX).toBe(10)
  })

  it('C6 markJourneyUndone / markJourneyRedone 前置校验与轮换', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeJourneyRecord())
    const validRotation = rotationFor(makeJourneyRecord(), 300, 'fp-3')

    // 错误 token / 不存在的 canvas / 非 journey 记录：返回 null 且不改动
    expect(reg.markJourneyUndone(canvasId, 'wrong', validRotation)).toBeNull()
    expect(reg.markJourneyUndone('other-canvas', 'u-1', validRotation)).toBeNull()
    expect(reg.markJourneyUndone(canvasId, 'u-1', { ...validRotation, journeyEntries: validRotation.journeyEntries.slice(1) })).toBeNull()
    expect(reg.markJourneyUndone(canvasId, 'u-1', {
      ...validRotation,
      journeyEntries: validRotation.journeyEntries.map((entry, index) =>
        index === 1 ? { ...entry, placementId: 'wrong-placement' } : entry
      )
    })).toBeNull()
    const unchanged = reg.getUndo(canvasId) as CanvasJourneyUnpinUndoRecord
    expect(unchanged.stage).toBe('did')
    expect(unchanged.undoToken).toBe('u-1')
    expect(unchanged.occupiedFingerprint).toBe('fp-1')

    // 节点记录 cannot be transitioned via journey path
    const nodeRecord = makeNodeRecord()
    reg.setUndo(nodeRecord)
    expect(reg.markJourneyUndone(canvasId, nodeRecord.undoToken, validRotation)).toBeNull()
    expect((reg.getUndo(canvasId) as CanvasNodeUndoRecord).entries).toHaveLength(1)

    // 正常 Undo 转换
    reg.setUndo(makeJourneyRecord())
    const undone = reg.markJourneyUndone(canvasId, 'u-1', validRotation)!
    expect(undone.stage).toBe('undone')
    expect(undone.redoToken).toEqual(expect.any(String))
    expect(undone.redoToken).not.toBeNull()
    expect(undone.journeyEntries[0]!.expected.updatedAt).toBe(300)
    expect(undone.occupiedFingerprint).toBe('fp-3')
    expect((reg.getUndo(canvasId) as CanvasJourneyUnpinUndoRecord).undoToken).toBe('u-1')
    expect(reg.getUndoable(canvasId)).toBeNull()
    // 重复 markJourneyUndone（已 undone）被拒
    expect(reg.markJourneyUndone(canvasId, 'u-1', validRotation)).toBeNull()
    expect((reg.getUndo(canvasId) as CanvasJourneyUnpinUndoRecord).redoToken).toBe(undone.redoToken)

    // Redo 转换：错误 redoToken 被拒
    expect(reg.markJourneyRedone(canvasId, 'wrong', validRotation)).toBeNull()
    const redoneAt = rotationFor(makeJourneyRecord(), 400, 'fp-4')
    const redone = reg.markJourneyRedone(canvasId, undone.redoToken!, redoneAt)!
    expect(redone.stage).toBe('did')
    expect(redone.undoToken).not.toBe('u-1')
    expect(redone.redoToken).toBeNull()
    expect(redone.journeyEntries[0]!.expected.updatedAt).toBe(400)
    expect(redone.occupiedFingerprint).toBe('fp-4')
    expect(reg.getRedoable(canvasId)).toBeNull()
    expect((reg.getUndoable(canvasId) as CanvasJourneyUnpinUndoRecord).undoToken).toBe(redone.undoToken)
    // 旧 redoToken 不能再次 Redo 且不清除新记录
    expect(reg.markJourneyRedone(canvasId, undone.redoToken!, redoneAt)).toBeNull()
    expect((reg.getUndoable(canvasId) as CanvasJourneyUnpinUndoRecord).undoToken).toBe(redone.undoToken)
  })

  it('C7 不同 Canvas 历史隔离：跨 Canvas token 被拒且不清除本 Canvas 记录', () => {
    const otherCanvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '第二画布').id
    const otherJourneyId = randomUUID()
    const otherEventIds = seedJourneyOnCanvas(otherCanvasId, otherJourneyId, 2)

    setManual(eventIds[0], true)
    setManualSql(otherCanvasId, otherJourneyId, otherEventIds[0], true)
    tick()
    expect(unpinEvent(eventIds[0]).changed).toBe(true)
    const mainToken = status().undoToken!
    tick()
    expect(unpinEvent(otherEventIds[0], otherCanvasId, otherJourneyId).changed).toBe(true)
    const otherToken = service.getCanvasLayoutStatus(otherCanvasId).undoToken!
    expect(mainToken).toBeTruthy()
    expect(otherToken).toBeTruthy()
    expect(mainToken).not.toBe(otherToken)

    // 用 A 的 token 操作 B：被拒且两边记录保持
    expectStaleUndo(() => undo(mainToken, otherCanvasId))
    expect(service.getCanvasLayoutStatus(otherCanvasId).undoToken).toBe(otherToken)
    expect(status().undoToken).toBe(mainToken)
    expect(currentRecord()?.stage).toBe('did')

    // 各自 Undo 只影响自己的画布
    tick()
    const undoneMain = undo(mainToken)
    expect(undoneMain.undone).toBe(1)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(true)
    expect(eventRow(otherEventIds[0], otherJourneyId, otherCanvasId).isPositionManual).toBe(false)
    const mainRedoToken = status().redoToken!
    expectAndKeepOtherUndo(otherCanvasId, otherToken)

    // 跨 Canvas Redo token：stale_redo 且不清除记录
    const crossRedo = redo(mainRedoToken, otherCanvasId)
    expect(crossRedo.status).toBe('stale_redo')
    expect(service.getCanvasLayoutStatus(otherCanvasId).canUndo).toBe(false)
    expect(service.getCanvasLayoutStatus(otherCanvasId).canRedo).toBe(true)
    expect(status().redoToken).toBe(mainRedoToken)
  })

  it('C8 不同 Journey / 不同 Event 隔离：单 Event Undo 只恢复目标行', () => {
    const secondJourneyId = randomUUID()
    const secondEventIds = seedJourneyOnCanvas(canvasId, secondJourneyId, 1)
    setManual(null, true)
    setManual(eventIds[1], true)
    setManualSql(canvasId, secondJourneyId, secondEventIds[0], true)
    const otherSnapshot = placementRows().filter((row) => row.journeyId === secondJourneyId)
    const beforeOtherEvent = [eventRow(eventIds[0]), eventRow(eventIds[2])]

    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    tick()
    undo(status().undoToken!)
    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)
    expect([eventRow(eventIds[0]), eventRow(eventIds[2])]).toEqual(beforeOtherEvent)
    expect(placementRows().filter((row) => row.journeyId === secondJourneyId)).toEqual(otherSnapshot)

    // 不同 Journey 的 Unpin 覆盖单槽（单槽语义）
    tick()
    const secondTokenBefore = status().undoToken
    const secondUnpin = unpinEvent(secondEventIds[0], canvasId, secondJourneyId)
    expect(secondUnpin.changed).toBe(true)
    const secondToken = status().undoToken!
    expect(secondToken).not.toBe(secondTokenBefore)
    tick()
    undo(secondToken)
    expect(eventRow(secondEventIds[0], secondJourneyId).isPositionManual).toBe(true)
    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)
  })
})

function expectAndKeepOtherUndo(otherCanvasId: string, otherToken: string): void {
  tick()
  const undone = undo(otherToken, otherCanvasId)
  expect(undone.undone).toBe(1)
  expect(service.getCanvasLayoutStatus(otherCanvasId).canRedo).toBe(true)
}

// ================================================================
// D. 冲突与并发
// ================================================================

describe('Batch 6.3.2 D：冲突、并发与 Token 边界', () => {
  function setupPinnedEventHistory(): { token: string } {
    setManual(eventIds[1], true)
    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    return { token: status().undoToken! }
  }

  function expectUndoStaleAndCleared(beforeAnchor?: () => void): void {
    const token = status().undoToken!
    const rowsBefore = placementRows()
    beforeAnchor?.()
    const rowsBeforeUndo = placementRows()
    resetEmits()
    expectStaleUndo(() => undo(token))
    expect(canvasEmits()).toBe(0)
    // 撤销失败不改数据库（外部变更保留，本操作零写入）
    expect(placementRows()).toEqual(rowsBeforeUndo)
    expect(rowsBefore).toBeDefined()
    // 失效逻辑记录被三重匹配清除
    expect(status().canUndo).toBe(false)
    expect(currentRecord()).toBeNull()
  }

  it('D1 Node 移动导致指纹变化 → Undo STALE_UNDO 并清槽', () => {
    const nodeId = addPlacedNode(3000, 3000, false)
    setupPinnedEventHistory()
    expectUndoStaleAndCleared(() => {
      canvasRepo.moveNode(handle.db, handle.deviceId, nodeId, 3200, 3100, true)
    })
    expect(eventRow(eventIds[1]).isPositionManual).toBe(false)
  })

  it('D2 Note 移动导致指纹变化 → Undo STALE_UNDO 并清槽', () => {
    const note = canvasRepo.createNote(handle.db, handle.deviceId, {
      canvasId,
      positionX: 5000,
      positionY: 5000
    })
    setupPinnedEventHistory()
    expectUndoStaleAndCleared(() => {
      canvasRepo.updateNote(handle.db, handle.deviceId, { ...note, positionX: 5200 })
    })
    expect(eventRow(eventIds[1]).isPositionManual).toBe(false)
  })

  it('D3 其他 Journey 修改导致指纹变化 → Undo STALE_UNDO 并清槽', () => {
    const otherJourneyId = randomUUID()
    seedJourneyOnCanvas(canvasId, otherJourneyId, 1)
    setupPinnedEventHistory()
    expectUndoStaleAndCleared(() => {
      service.moveJourneyGroupOnCanvas({
        canvasId,
        journeyId: otherJourneyId,
        positionX: 900,
        positionY: 900
      })
    })
    expect(eventRow(eventIds[1]).isPositionManual).toBe(false)
  })

  it('D4 整组历史下 Event 新增 → Undo STALE_UNDO 并清槽', () => {
    setManual(null, true)
    setManual(eventIds[0], true)
    tick()
    expect(unpinGroup().changed).toBe(true)
    expectUndoStaleAndCleared(() => {
      const newEventId = randomUUID()
      insertEventRow(newEventId, journeyId, 4)
      insertPlacementRow({
        canvas: canvasId,
        journey: journeyId,
        eventId: newEventId,
        positionX: 10,
        positionY: 10,
        width: 100,
        height: 60,
        updatedAt: 1234
      })
    })
    expect(groupRow().isPositionManual).toBe(false)
  })

  it('D5 整组历史下 Event 删除 → Undo STALE_UNDO 并清槽', () => {
    setManual(null, true)
    tick()
    expect(unpinGroup().changed).toBe(true)
    expectUndoStaleAndCleared(() => {
      handle.sqlite
        .prepare('delete from canvas_journey_placements where canvas_id = ? and event_id = ?')
        .run(canvasId, eventIds[2])
    })
    expect(groupRow().isPositionManual).toBe(false)
  })

  it('D6 整组历史下 Event 归属变化 → Undo STALE_UNDO 并清槽', () => {
    setManual(null, true)
    tick()
    expect(unpinGroup().changed).toBe(true)
    const otherJourneyId = randomUUID()
    insertJourneyRow(otherJourneyId)
    expectUndoStaleAndCleared(() => {
      handle.sqlite
        .prepare('update agent_journey_events set journey_id = ? where id = ?')
        .run(otherJourneyId, eventIds[0])
    })
    expect(groupRow().isPositionManual).toBe(false)
  })

  it('D7 Journey 拖动改变 expected（坐标 / manual / updatedAt）→ Undo STALE_UNDO 并清槽', () => {
    setupPinnedEventHistory()
    const row = eventRow(eventIds[1])
    expectUndoStaleAndCleared(() => {
      service.moveJourneyEventOnCanvas({
        canvasId,
        eventId: eventIds[1],
        positionX: row.positionX + 60,
        positionY: row.positionY + 40
      })
    })
    // 拖动结果（manual=true）保留
    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)
    expect(eventRow(eventIds[1]).positionX).toBe(row.positionX + 60)
  })

  it('D8 CAS 失败：构造输入后目标行被并发修改 → Undo STALE_UNDO 并清槽', () => {
    const { token } = setupPinnedEventHistory()
    const rowsBefore = placementRows()
    resetEmits()
    clock.beforeNow = () => {
      handle.sqlite
        .prepare('update canvas_journey_placements set updated_at = updated_at + 9 where canvas_id = ? and event_id = ?')
        .run(canvasId, eventIds[1])
    }
    expectStaleUndo(() => undo(token))
    expect(canvasEmits()).toBe(0)
    const rowsAfter = placementRows()
    expect(rowsAfter).not.toEqual(rowsBefore)
    // 除外部并发修改外没有本操作写入：manual 保持 false，无其他行变化
    expect(eventRow(eventIds[1]).isPositionManual).toBe(false)
    for (const eventId of [eventIds[0], eventIds[2]]) {
      expect(eventRow(eventId)).toEqual(rowsBefore.find((row) => row.eventId === eventId))
    }
    expect(groupRow()).toEqual(rowsBefore.find((row) => row.eventId === null))
    expect(status().canUndo).toBe(false)
    expect(currentRecord()).toBeNull()
  })

  it('D9 Redo 期间行被并发修改 → stale_redo 并清槽', () => {
    const { token } = setupPinnedEventHistory()
    tick()
    undo(token)
    const redoToken = status().redoToken!
    const rowsBefore = placementRows()
    resetEmits()
    clock.beforeNow = () => {
      handle.sqlite
        .prepare('update canvas_journey_placements set position_x = position_x + 3 where canvas_id = ? and event_id = ?')
        .run(canvasId, eventIds[1])
    }
    const result = redo(redoToken)
    expect(result).toEqual({
      status: 'stale_redo',
      canvasId,
      undoToken: null,
      redone: 0,
      changedIds: []
    })
    expect(canvasEmits()).toBe(0)
    expect(status().canRedo).toBe(false)
    expect(currentRecord()).toBeNull()
    // 并发坐标变化被保留，manual 保持 Undo 后的 true
    expect(eventRow(eventIds[1]).positionX).toBe(
      rowsBefore.find((row) => row.eventId === eventIds[1])!.positionX + 3
    )
    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)
  })

  it('D10 错误 Canvas Token 不清除有效历史', () => {
    const { token } = setupPinnedEventHistory()
    expectStaleUndo(() => undo(randomUUID()))
    expect(status().undoToken).toBe(token)
    tick()
    expect(undo(token).undone).toBe(1)
    const redoToken = status().redoToken!
    expect(redo(randomUUID()).status).toBe('stale_redo')
    expect(status().redoToken).toBe(redoToken)
    expect(redo(redoToken).status).toBe('applied')
  })

  it('D11 旧 Token 不误清除新 History（Unpin 覆盖旧记录后）', () => {
    const { token: oldToken } = setupPinnedEventHistory()
    // 新 Unpin（另一事件）覆盖单槽
    setManual(eventIds[0], true)
    tick()
    expect(unpinEvent(eventIds[0]).changed).toBe(true)
    const newToken = status().undoToken!
    expect(newToken).not.toBe(oldToken)
    const rowsBefore = placementRows()

    expectStaleUndo(() => undo(oldToken))
    expect(status().undoToken).toBe(newToken)
    expect(currentRecord()?.undoToken).toBe(newToken)
    expect(placementRows()).toEqual(rowsBefore)
    tick()
    const undone = undo(newToken)
    expect(undone.undone).toBe(1)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(true)
    expect(eventRow(eventIds[1]).isPositionManual).toBe(false)
  })

  it('D12 旧 Redo Token 不误清除新 History（新 Unpin 覆盖 undone 记录）', () => {
    const { token } = setupPinnedEventHistory()
    tick()
    undo(token)
    const oldRedoToken = status().redoToken!
    expect(oldRedoToken).toBeTruthy()
    // 新 Unpin 覆盖 undone 槽
    setManual(eventIds[2], true)
    tick()
    expect(unpinEvent(eventIds[2]).changed).toBe(true)
    const newUndoToken = status().undoToken!
    expect(status().canRedo).toBe(false)

    expect(redo(oldRedoToken).status).toBe('stale_redo')
    expect(status().canUndo).toBe(true)
    expect(status().undoToken).toBe(newUndoToken)
    expect(currentRecord()?.stage).toBe('did')
  })

  it('D14 单 Event placement 被删除 → Undo STALE_UNDO 并清槽', () => {
    const { token } = setupPinnedEventHistory()
    handle.sqlite
      .prepare('delete from canvas_journey_placements where canvas_id = ? and event_id = ?')
      .run(canvasId, eventIds[1])
    const rowsBefore = placementRows()
    resetEmits()
    expectStaleUndo(() => undo(token), 'journey placement missing')
    expect(canvasEmits()).toBe(0)
    expect(placementRows()).toEqual(rowsBefore)
    expect(status().canUndo).toBe(false)
    expect(status().canRedo).toBe(false)
    expect(currentRecord()).toBeNull()
  })

  it('D15 整组 placement 被删除 → Redo 返回 stale_redo 并清槽', () => {
    setManual(eventIds[0], true)
    tick()
    expect(unpinEvent(eventIds[0]).changed).toBe(true)
    tick()
    undo(status().undoToken!)
    const redoToken = status().redoToken!
    handle.sqlite
      .prepare('delete from canvas_journey_placements where canvas_id = ? and event_id = ?')
      .run(canvasId, eventIds[0])
    const rowsBefore = placementRows()
    resetEmits()
    expect(redo(redoToken).status).toBe('stale_redo')
    expect(canvasEmits()).toBe(0)
    expect(placementRows()).toEqual(rowsBefore)
    expect(status().canRedo).toBe(false)
    expect(currentRecord()).toBeNull()
  })

  it('D13 无有效历史时 Undo / Redo 返回明确结果', () => {
    expectStaleUndo(() => undo(randomUUID()), 'no active undo record')
    expect(redo(randomUUID())).toEqual({
      status: 'stale_redo',
      canvasId,
      undoToken: null,
      redone: 0,
      changedIds: []
    })
    expect(status()).toEqual({
      canUndo: false,
      undoToken: null,
      canRedo: false,
      redoToken: null,
      pendingPlan: false
    })
  })
})

// ================================================================
// E. 事务失败（真实 SQLite Trigger）
// ================================================================

describe('Batch 6.3.2 E：事务失败与回滚', () => {
  function sortedIdsOf(ids: string[]): string[] {
    return [...ids].sort(compareEventId)
  }

  it('E1 整组 Undo 中途 RAISE(ABORT)：整组回滚、无部分写入、Registry 不轮换、不广播', () => {
    setAllManual(true)
    tick()
    expect(unpinGroup().changed).toBe(true)
    const token = status().undoToken!
    const recordBefore = journeyRecord()
    const rowsBefore = placementRows()
    const emitsBefore = canvasEmits()
    const lastEventId = sortedIdsOf(eventIds).at(-1)!

    handle.sqlite.exec(
      `CREATE TRIGGER bp_test_history_abort_group BEFORE UPDATE ON canvas_journey_placements
       FOR EACH ROW WHEN NEW.event_id = '${lastEventId}'
       BEGIN SELECT RAISE(ABORT, 'forced history group failure'); END;`
    )
    tick()
    const error = catchError(() => undo(token))
    expect(isApplicationError(error)).toBe(false)
    expect((error as Error).message).toContain('forced history group failure')

    // 数据库回到调用前：已执行的 Group / 前序 Event UPDATE 全部回滚
    expect(placementRows()).toEqual(rowsBefore)
    expect(groupRow().isPositionManual).toBe(false)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(false)
    expect(eventRow(lastEventId).isPositionManual).toBe(false)
    // Registry 不轮换、不清槽、不推进 token
    const recordAfter = journeyRecord()
    expect(recordAfter.stage).toBe('did')
    expect(recordAfter.undoToken).toBe(recordBefore.undoToken)
    expect(recordAfter.redoToken).toBeNull()
    expect(recordAfter.journeyEntries).toEqual(recordBefore.journeyEntries)
    expect(recordAfter.occupiedFingerprint).toBe(recordBefore.occupiedFingerprint)
    expect(status().canUndo).toBe(true)
    expect(status().canRedo).toBe(false)
    // 不 emit
    expect(canvasEmits()).toBe(emitsBefore)
  })

  it('E2 触发器消息以 STALE_RECORD: 开头仍按普通数据库异常处理（不误清历史）', () => {
    setManual(eventIds[1], true)
    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    const token = status().undoToken!
    const rowsBefore = placementRows()
    resetEmits()
    handle.sqlite.exec(
      `CREATE TRIGGER bp_test_history_abort_stale_text BEFORE UPDATE ON canvas_journey_placements
       FOR EACH ROW WHEN NEW.event_id = '${eventIds[1]}'
       BEGIN SELECT RAISE(ABORT, 'STALE_RECORD: trigger abort'); END;`
    )
    const error = catchError(() => undo(token))
    expect(isApplicationError(error)).toBe(false)
    expect(placementRows()).toEqual(rowsBefore)
    expect(canvasEmits()).toBe(0)
    // 历史未被清除、未轮换
    expect(status().canUndo).toBe(true)
    expect(status().undoToken).toBe(token)
    expect(journeyRecord().stage).toBe('did')
    expect(journeyRecord().occupiedFingerprint).toBe(
      canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [])
    )
    expect(status().redoToken).toBeNull()
  })

  it('E3 整组 Redo 中途 RAISE(ABORT)：整组回滚、保持 undone 记录、不广播', () => {
    setAllManual(true)
    tick()
    expect(unpinGroup().changed).toBe(true)
    const token = status().undoToken!
    tick()
    expect(undo(token).undone).toBe(4)
    const redoToken = status().redoToken!
    const recordBefore = journeyRecord()
    const rowsBefore = placementRows()
    resetEmits()
    const lastEventId = sortedIdsOf(eventIds).at(-1)!
    handle.sqlite.exec(
      `CREATE TRIGGER bp_test_history_abort_redo BEFORE UPDATE ON canvas_journey_placements
       FOR EACH ROW WHEN NEW.event_id = '${lastEventId}'
       BEGIN SELECT RAISE(ABORT, 'forced history redo failure'); END;`
    )
    const error = catchError(() => redo(redoToken))
    expect(isApplicationError(error)).toBe(false)
    expect((error as Error).message).toContain('forced history redo failure')
    expect(placementRows()).toEqual(rowsBefore)
    expect(groupRow().isPositionManual).toBe(true)
    const recordAfter = journeyRecord()
    expect(recordAfter.stage).toBe('undone')
    expect(recordAfter.redoToken).toBe(recordBefore.redoToken)
    expect(recordAfter.undoToken).toBe(recordBefore.undoToken)
    expect(recordAfter.journeyEntries).toEqual(recordBefore.journeyEntries)
    expect(recordAfter.occupiedFingerprint).toBe(recordBefore.occupiedFingerprint)
    expect(status().canRedo).toBe(true)
    expect(status().canUndo).toBe(false)
    expect(canvasEmits()).toBe(0)
  })

  it('E4 单 Event Undo 触发器 RAISE(ABORT) 原样传播且历史保留', () => {
    setManual(eventIds[0], true)
    tick()
    expect(unpinEvent(eventIds[0]).changed).toBe(true)
    const token = status().undoToken!
    const rowsBefore = placementRows()
    handle.sqlite.exec(
      `CREATE TRIGGER bp_test_history_abort_single BEFORE UPDATE ON canvas_journey_placements
       FOR EACH ROW WHEN NEW.event_id = '${eventIds[0]}'
       BEGIN SELECT RAISE(ABORT, 'forced single history failure'); END;`
    )
    const error = catchError(() => undo(token))
    expect(isApplicationError(error)).toBe(false)
    expect((error as Error).message).toContain('forced single history failure')
    expect(placementRows()).toEqual(rowsBefore)
    expect(status().canUndo).toBe(true)
    expect(status().undoToken).toBe(token)
  })
})

// ================================================================
// F. 持久化与同步边界
// ================================================================

describe('Batch 6.3.2 F：持久化、同步边界与重启', () => {
  it('F1 成功 Undo/Redo：change_log 不增加、canvases.updated_at 不变、不产生 Journey 同步记录', () => {
    setManual(eventIds[1], true)
    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    const changesBefore = changeLogCount()
    const canvasUpdatedBefore = canvasUpdatedAt()
    const syncMetaCountBefore = (
      handle.sqlite.prepare('select count(*) as n from sync_meta').get() as { n: number }
    ).n

    tick()
    undo(status().undoToken!)
    tick()
    redo(status().redoToken!)
    tick()
    undo(status().undoToken!)

    expect(changeLogCount()).toBe(changesBefore)
    expect(canvasUpdatedAt()).toBe(canvasUpdatedBefore)
    expect(
      (handle.sqlite.prepare('select count(*) as n from sync_meta').get() as { n: number }).n
    ).toBe(syncMetaCountBefore)
    // 没有任何 placement 实体进入 change_log
    const journeyChangeRows = (
      handle.sqlite
        .prepare("select count(*) as n from change_log where entity_type like '%journey%' or entity_type like '%placement%'")
        .get() as { n: number }
    ).n
    expect(journeyChangeRows).toBe(0)
    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)
  })

  it('F2 失败 Undo：数据库不改变、Registry 状态不被错误推进', () => {
    setManual(eventIds[1], true)
    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    const token = status().undoToken!
    const recordBefore = journeyRecord()
    handle.sqlite.exec(
      `CREATE TRIGGER bp_test_history_fail_only BEFORE UPDATE ON canvas_journey_placements
       FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'forced fail'); END;`
    )
    const rowsBefore = placementRows()
    const error = catchError(() => undo(token))
    expect(isApplicationError(error)).toBe(false)
    expect(placementRows()).toEqual(rowsBefore)
    expect(status().canUndo).toBe(true)
    expect(status().canRedo).toBe(false)
    expect(status().undoToken).toBe(token)
    expect(journeyRecord().stage).toBe('did')
    expect(journeyRecord().journeyEntries).toEqual(recordBefore.journeyEntries)
    expect(journeyRecord().occupiedFingerprint).toBe(recordBefore.occupiedFingerprint)
  })

  it('F3 新建 CanvasService 实例（重启）：数据库状态保留，内存 History 为空', () => {
    setManual(eventIds[1], true)
    tick()
    expect(unpinEvent(eventIds[1]).changed).toBe(true)
    tick()
    undo(status().undoToken!)
    const persistedRows = placementRows()
    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)

    const restarted = new CanvasService(
      handle.db,
      handle.deviceId,
      new ApplicationEvents(),
      undefined,
      () => clock.value
    )
    const restartedStatus = restarted.getCanvasLayoutStatus(canvasId)
    expect(restartedStatus).toEqual({
      canUndo: false,
      undoToken: null,
      canRedo: false,
      redoToken: null,
      pendingPlan: false
    })
    // 数据库状态保留
    expect(placementRows()).toEqual(persistedRows)
    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)
    // 重启后的 Undo 拒绝，不触碰数据库
    const error = catchError(() =>
      restarted.undoCanvasLayout({ canvasId, undoToken: randomUUID() })
    )
    expect(isApplicationError(error)).toBe(true)
    expect(placementRows()).toEqual(persistedRows)
    // 新实例可重新 Unpin 并登记新的会话历史
    tick()
    const repinned = restarted.unpinJourneyEventOnCanvas({
      canvasId,
      journeyId,
      eventId: eventIds[1]
    })
    expect(repinned.changed).toBe(true)
    expect(restarted.getCanvasLayoutStatus(canvasId).canUndo).toBe(true)
  })
})

// ================================================================
// G. 原有 Node 历史回归
// ================================================================

describe('Batch 6.3.2 G：Node 历史回归（Drop / LayoutPlan）', () => {
  it('G1 LayoutPlan Apply → Undo → Redo 正常，token 与坐标状态机不变', () => {
    const layout = applyLayout()
    const positionsAfterApply = layout.nodes.map((id) => {
      const node = nodeById(id)
      return { x: node.positionX, y: node.positionY }
    })
    const undoToken = layout.undoToken
    const undoState = status()
    expect(undoState.canUndo).toBe(true)
    expect(undoState.undoToken).toBe(undoToken)
    expect(undoState.canRedo).toBe(false)
    resetEmits()

    const undone = undo(undoToken)
    expect(undone.undone).toBeGreaterThan(0)
    expect(undone.canUndo).toBe(false)
    expect(canvasEmits()).toBe(1)
    // 撤销后至少一个节点离开 apply 后位置
    expect(
      layout.nodes.some((id, index) => nodeById(id).positionX !== positionsAfterApply[index]!.x)
    ).toBe(true)
    const redoState = status()
    expect(redoState.canUndo).toBe(false)
    expect(redoState.canRedo).toBe(true)
    const redoToken = redoState.redoToken!

    resetEmits()
    const redone = redo(redoToken)
    expect(redone.status).toBe('applied')
    expect(redone.redone).toBeGreaterThan(0)
    expect(redone.undoToken).toBeTruthy()
    expect(redone.undoToken).not.toBe(undoToken)
    expect(canvasEmits()).toBe(1)
    layout.nodes.forEach((id, index) => {
      expect(nodeById(id).positionX).toBe(positionsAfterApply[index]!.x)
      expect(nodeById(id).positionY).toBe(positionsAfterApply[index]!.y)
    })
    expect(status().undoToken).toBe(redone.undoToken)
  })

  it('G2 Record Drop → Undo → Redo 正常', () => {
    const a = addPlacedNode(0, 0, false)
    const b = addPlacedNode(2000, 2000, false)
    const before = nodeById(a)
    const result = service.commitNodeDrop(dropInputFor(a, 500, 400))
    expect(result.changed).toBe(true)
    expect(result.undoToken).toBeTruthy()
    expect(nodeById(a).positionX).not.toBe(before.positionX)
    const afterDrop = nodeById(a)
    expect(afterDrop.isPositionManual).toBe(true)
    const undoToken = result.undoToken!

    resetEmits()
    const undone = undo(undoToken)
    expect(undone.undone).toBeGreaterThan(0)
    expect(canvasEmits()).toBe(1)
    const afterUndo = nodeById(a)
    expect(afterUndo.positionX).toBe(before.positionX)
    expect(afterUndo.positionY).toBe(before.positionY)
    expect(afterUndo.isPositionManual).toBe(false)
    expect(nodeById(b).positionX).toBe(2000)

    const redoToken = status().redoToken!
    expect(redoToken).toBeTruthy()
    tick()
    const redone = redo(redoToken)
    expect(redone.status).toBe('applied')
    expect(nodeById(a).positionX).toBe(afterDrop.positionX)
    expect(nodeById(a).positionY).toBe(afterDrop.positionY)
    expect(nodeById(a).isPositionManual).toBe(true)
    expect(redone.undoToken).toBeTruthy()
    expect(redone.undoToken).not.toBe(undoToken)
  })

  it('G3 Node CAS 冲突：节点被外部移动后 Undo STALE_UNDO 并清槽', () => {
    const a = addPlacedNode(0, 0, false)
    const result = service.commitNodeDrop(dropInputFor(a, 600, 500))
    expect(result.changed).toBe(true)
    const undoToken = result.undoToken!
    // 外部移动节点（模拟并发拖动/同步覆盖）
    const dropped = nodeById(a)
    canvasRepo.moveNode(handle.db, handle.deviceId, a, dropped.positionX + 5, dropped.positionY + 5, true)
    const mutated = nodeById(a)

    expectStaleUndo(() => undo(undoToken))
    expect(status().canUndo).toBe(false)
    expect(currentRecord()).toBeNull()
    // 外部移动保留，未被旧历史覆盖
    expect(nodeById(a).positionX).toBe(mutated.positionX)
    expect(nodeById(a).positionY).toBe(mutated.positionY)
  })

  it('G4 Node Token 状态机：旧 token 无法重复操作且不清除新记录', () => {
    const a = addPlacedNode(0, 0, false)
    const result = service.commitNodeDrop(dropInputFor(a, 700, 450))
    const undoToken = result.undoToken!
    resetEmits()
    undo(undoToken)
    const redoToken = status().redoToken!
    // 重复 Undo 被拒且保留 Redo 槽
    expectStaleUndo(() => undo(undoToken))
    expect(status().canRedo).toBe(true)
    expect(status().redoToken).toBe(redoToken)
    // Redo 成功
    const redone = redo(redoToken)
    expect(redone.status).toBe('applied')
    // 旧 redoToken 被拒且不清除新 Undo
    expect(redo(redoToken).status).toBe('stale_redo')
    expect(status().canUndo).toBe(true)
    expect(status().undoToken).toBe(redone.undoToken)
    // 旧 undoToken 同样被拒且不清除新记录
    expectStaleUndo(() => undo(undoToken))
    expect(status().undoToken).toBe(redone.undoToken)
  })

  it('G5 Node Registry 深拷贝行为不退化', () => {
    const reg = new CanvasLayoutRegistry()
    const record = makeNodeRecord()
    reg.setUndo(record)
    const snapshot = reg.getUndoable(canvasId) as CanvasNodeUndoRecord
    snapshot.entries[0]!.after.positionX = 99999
    snapshot.entries[0]!.before.isPositionManual = true
    snapshot.sourceOperationId = 'hacked'
    snapshot.occupiedFingerprint = 'hacked-fp'
    const internal = reg.getUndoable(canvasId) as CanvasNodeUndoRecord
    expect(internal.entries[0]!.after.positionX).toBe(100)
    expect(internal.entries[0]!.before.isPositionManual).toBe(false)
    expect(internal.sourceOperationId).toBe('op-1')
    expect(internal.occupiedFingerprint).toBe('fp-1')
    // Node 状态转换保持原样
    const undone = reg.markUndone(canvasId, record.undoToken)
    expect(undone?.stage).toBe('undone')
    expect(undone?.redoToken).toEqual(expect.any(String))
    expect((undone as CanvasNodeUndoRecord).entries).toEqual(record.entries)
  })
})

// ================================================================
// 独立 Registry fixture（C5/C6/G5）
// ================================================================

function makeJourneyRecord(): CanvasJourneyUnpinUndoRecord {
  return {
    undoToken: 'u-1',
    redoToken: null,
    canvasId,
    source: 'journey-unpin',
    stage: 'did',
    sourcePlanId: null,
    sourceOperationId: null,
    occupiedFingerprint: 'fp-1',
    entries: [],
    scope: 'journey-group',
    journeyId: 'journey-1',
    journeyEntries: [
      {
        kind: 'journey-group',
        placementId: 'placement-group',
        eventId: null,
        journeyId: 'journey-1',
        expected: { positionX: 0, positionY: 0, updatedAt: 100, isPositionManual: false },
        beforeManual: true,
        afterManual: false
      },
      {
        kind: 'journey-event',
        placementId: 'placement-event-1',
        eventId: 'event-1',
        journeyId: 'journey-1',
        expected: { positionX: 10, positionY: 20, updatedAt: 100, isPositionManual: false },
        beforeManual: true,
        afterManual: false
      }
    ]
  }
}

function rotationFor(
  record: CanvasJourneyUnpinUndoRecord,
  updatedAt: number,
  fingerprint: string
) {
  return {
    occupiedFingerprint: fingerprint,
    journeyEntries: record.journeyEntries.map(
      (entry): JourneyHistoryEntry => ({
        ...entry,
        expected: { ...entry.expected, updatedAt }
      })
    )
  }
}

function makeNodeRecord(): CanvasNodeUndoRecord {
  return {
    undoToken: 'node-u-1',
    redoToken: null,
    canvasId,
    source: 'drop-avoidance',
    stage: 'did',
    sourcePlanId: null,
    sourceOperationId: 'op-1',
    occupiedFingerprint: 'fp-1',
    entries: [
      {
        id: 'node-1',
        before: { positionX: 0, positionY: 0, isPositionManual: false },
        after: { positionX: 100, positionY: 50, isPositionManual: true },
        expectedWidth: 240,
        expectedHeight: 180
      }
    ]
  }
}
