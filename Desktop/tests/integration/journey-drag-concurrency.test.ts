import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { agentJourneyEvents, agentJourneys, canvases } from '../../src/main/database/schema'
import { getGroupPlacement, listEventPlacements, type JourneyPlacementCas } from '../../src/main/database/repositories/canvas-journey'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { isApplicationError } from '../../src/main/application/errors'
import { canvasLiveDragKey, type LiveDragKey } from '../../src/renderer/src/features/canvas/canvas-live-drag'
import { JourneyDragGuard } from '../../src/renderer/src/features/canvas/canvas-journey-drag-guard'

/**
 * Batch 5.4：真实 SQLite 上的 Journey 连续提交、乱序提交、跨实体并发与 CAS 恢复。
 */
let dir: string
let handle: DatabaseHandle
let service: CanvasService
let canvasId: string
let journeyId: string
let eventIds: string[]
const NOW = 1_800_000_000_000
const BASE = { x: 400, y: 300 }

function baselineFrom(row: {
  position_x: number
  position_y: number
  updated_at: number
} | { positionX: number; positionY: number; updatedAt: number }): JourneyPlacementCas {
  if ('position_x' in row) {
    return {
      expectedPositionX: row.position_x,
      expectedPositionY: row.position_y,
      expectedUpdatedAt: row.updated_at
    }
  }
  return {
    expectedPositionX: row.positionX,
    expectedPositionY: row.positionY,
    expectedUpdatedAt: row.updatedAt
  }
}

function readBaselines(): Map<LiveDragKey, JourneyPlacementCas> {
  const map = new Map<LiveDragKey, JourneyPlacementCas>()
  const group = getGroupPlacement(handle.db, canvasId, journeyId)!
  map.set(canvasLiveDragKey.journey(journeyId), baselineFrom(group))
  for (const node of listEventPlacements(handle.db, canvasId, journeyId)) {
    if (node.eventId) map.set(canvasLiveDragKey.journeyEvent(node.eventId), baselineFrom(node))
  }
  return map
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-b54-concurrency-'))
  handle = openDatabase(join(dir, 'test.db'))
  service = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
  const now = Date.now()
  canvasId = randomUUID()
  journeyId = randomUUID()
  handle.db.insert(canvases).values({
    id: canvasId, name: '并发测试画布', note: '', isSample: false, createdAt: now, updatedAt: now
  }).run()
  handle.db.insert(agentJourneys).values({
    id: journeyId, title: '并发流程', goal: '', status: 'created',
    sourceClientId: randomUUID(), sourceAgent: 'codex', model: 'test',
    workContextId: null, createdAt: now, startedAt: null, updatedAt: now,
    completedAt: null, captureMode: 'workflow_summary', schemaVersion: 1
  }).run()
  eventIds = [1, 2].map((sequence) => {
    const id = randomUUID()
    handle.db.insert(agentJourneyEvents).values({
      id, journeyId, sequence, eventType: 'plan', role: 'agent', status: 'completed',
      evidenceLevel: 'agent_reported', title: `事件 ${sequence}`, summary: '', content: '', reason: '',
      sourceClientId: randomUUID(), sourceAgent: 'codex', model: 'test',
      attemptId: null, parentEventId: null, idempotencyKey: randomUUID(),
      occurredAt: now, receivedAt: now, updatedAt: now, metadata: null
    }).run()
    return id
  })
  const insert = handle.sqlite.prepare(
    `insert into canvas_journey_placements
      (id, canvas_id, journey_id, event_id, position_x, position_y, width, height, z_index, collapsed, is_position_manual, updated_at)
     values (?,?,?,?,?,?,?,?,0,0,0,?)`
  )
  insert.run(randomUUID(), canvasId, journeyId, null, BASE.x, BASE.y, 640, 248, NOW)
  insert.run(randomUUID(), canvasId, journeyId, eventIds[0], BASE.x, BASE.y, 264, 160, NOW)
  insert.run(randomUUID(), canvasId, journeyId, eventIds[1], BASE.x + 340, BASE.y, 264, 160, NOW)
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Journey 拖动并发提交与权威状态对齐', () => {
  it('同一实体连续提交：按确认基线依次 CAS，SQLite 最终为最后一次坐标', async () => {
    const guard = new JourneyDragGuard()
    const key = canvasLiveDragKey.journey(journeyId)
    const confirmed = readBaselines()
    const seq1 = guard.beginDrag(key)
    await guard.enqueueCommit(key, async () => {
      const r = service.moveJourneyGroupOnCanvas({
        canvasId, journeyId, positionX: 500, positionY: 350, expected: confirmed.get(key)
      })
      confirmed.set(key, baselineFrom(r))
      return r
    })
    const seq2 = guard.beginDrag(key)
    expect(guard.isLatest(key, seq1)).toBe(false)
    await guard.enqueueCommit(key, async () => {
      if (!guard.isLatest(key, seq2)) return
      const r = service.moveJourneyGroupOnCanvas({
        canvasId, journeyId, positionX: 660, positionY: 420, expected: confirmed.get(key)
      })
      confirmed.set(key, baselineFrom(r))
      return r
    })
    const group = getGroupPlacement(handle.db, canvasId, journeyId)!
    expect([group.positionX, group.positionY]).toEqual([660, 420])
    expect(confirmed.get(key)).toEqual(baselineFrom(group))
    expect(listEventPlacements(handle.db, canvasId, journeyId).map((e) => e.positionY).sort()).toEqual([420, 420])
  })

  it('同一实体乱序提交：旧请求晚于新请求时被 CAS 拒绝，SQLite 保留新状态', async () => {
    const key = canvasLiveDragKey.journey(journeyId)
    const oldBaseline = baselineFrom(getGroupPlacement(handle.db, canvasId, journeyId)!)
    // 新请求先落库
    const newer = service.moveJourneyGroupOnCanvas({
      canvasId, journeyId, positionX: 560, positionY: 380, expected: oldBaseline
    })
    // 旧请求携带过期基线迟到
    let caught: unknown = null
    try {
      service.moveJourneyGroupOnCanvas({
        canvasId, journeyId, positionX: 440, positionY: 310, expected: oldBaseline
      })
    } catch (cause) {
      caught = cause
    }
    expect(isApplicationError(caught)).toBe(true)
    expect((caught as Error).message).toContain('STALE_RECORD')
    const group = getGroupPlacement(handle.db, canvasId, journeyId)!
    expect([group.positionX, group.positionY]).toEqual([newer.position_x, newer.position_y])
  })

  it('不同 Event 并发提交：各自 CAS 生效且互不阻塞', async () => {
    const guard = new JourneyDragGuard()
    const confirmed = readBaselines()
    const eventKey0 = canvasLiveDragKey.journeyEvent(eventIds[0])
    const eventKey1 = canvasLiveDragKey.journeyEvent(eventIds[1])
    guard.beginDrag(eventKey0)
    guard.beginDrag(eventKey1)
    const results = await Promise.all([
      guard.enqueueCommit(eventKey0, async () => {
        const r = service.moveJourneyEventOnCanvas({
          canvasId, eventId: eventIds[0], positionX: 460, positionY: 260, expected: confirmed.get(eventKey0)
        })
        confirmed.set(eventKey0, baselineFrom(r))
        return r
      }),
      guard.enqueueCommit(eventKey1, async () => {
        const r = service.moveJourneyEventOnCanvas({
          canvasId, eventId: eventIds[1], positionX: 800, positionY: 260, expected: confirmed.get(eventKey1)
        })
        confirmed.set(eventKey1, baselineFrom(r))
        return r
      })
    ])
    expect(results).toHaveLength(2)
    const group = getGroupPlacement(handle.db, canvasId, journeyId)!
    expect([group.positionX, group.positionY]).toEqual([BASE.x, BASE.y])
    const events = listEventPlacements(handle.db, canvasId, journeyId)
      .sort((a, b) => a.positionX - b.positionX)
    expect(events.map((e) => [e.positionX, e.positionY])).toEqual([[460, 260], [800, 260]])
  })

  it('Group 与 Event 重叠提交：CAS 拒绝过期 Event 基线，权威重读后可安全重试', async () => {
    const guard = new JourneyDragGuard()
    const confirmed = readBaselines()
    const groupKey = canvasLiveDragKey.journey(journeyId)
    const eventKey = canvasLiveDragKey.journeyEvent(eventIds[0])
    guard.beginDrag(groupKey)
    guard.beginDrag(eventKey)
    // Group 拖动会平移并更新事件行的 updated_at
    const groupResult = await guard.enqueueCommit(groupKey, async () =>
      service.moveJourneyGroupOnCanvas({
        canvasId, journeyId, positionX: 520, positionY: 340, expected: confirmed.get(groupKey)
      })
    )
    expect(groupResult.position_x).toBe(520)
    await expect(guard.enqueueCommit(eventKey, async () =>
      service.moveJourneyEventOnCanvas({
        canvasId, eventId: eventIds[0], positionX: 600, positionY: 300,
        expected: confirmed.get(eventKey) // 过期基线
      })
    )).rejects.toThrow(/STALE_RECORD/)
    // Renderer 权威重读对齐后重试
    confirmed.set(eventKey, baselineFrom(
      listEventPlacements(handle.db, canvasId, journeyId).find((e) => e.eventId === eventIds[0])!
    ))
    const retry = await guard.enqueueCommit(eventKey, async () =>
      service.moveJourneyEventOnCanvas({
        canvasId, eventId: eventIds[0], positionX: 600, positionY: 300, expected: confirmed.get(eventKey)
      })
    )
    expect([retry.position_x, retry.position_y]).toEqual([600, 300])
    expect(getGroupPlacement(handle.db, canvasId, journeyId)!.positionX).toBe(520)
  })

  it('外部修改导致 CAS 冲突后重新对齐权威基线，下一次提交成功', async () => {
    const key = canvasLiveDragKey.journey(journeyId)
    const confirmed = readBaselines()
    const stale = confirmed.get(key)!
    // 其他写入方（无 CAS）先改了库
    service.moveJourneyGroupOnCanvas({ canvasId, journeyId, positionX: 700, positionY: 450 })
    let caught: unknown = null
    try {
      service.moveJourneyGroupOnCanvas({
        canvasId, journeyId, positionX: 500, positionY: 350, expected: stale
      })
    } catch (cause) {
      caught = cause
    }
    expect((caught as Error).message).toContain('STALE_RECORD')
    // 权威重读对齐基线后再次提交
    confirmed.set(key, baselineFrom(getGroupPlacement(handle.db, canvasId, journeyId)!))
    const next = service.moveJourneyGroupOnCanvas({
      canvasId, journeyId, positionX: 730, positionY: 470, expected: confirmed.get(key)
    })
    expect([next.position_x, next.position_y]).toEqual([730, 470])
    expect(getGroupPlacement(handle.db, canvasId, journeyId)!.positionY).toBe(470)
  })

  it('IPC 失败后队列不中断，旧 dragSeq 回调不能覆盖新状态', async () => {
    const guard = new JourneyDragGuard()
    const key = canvasLiveDragKey.journey(journeyId)
    const confirmed = readBaselines()
    guard.beginDrag(key)
    const failed = guard.enqueueCommit(key, async () => {
      throw new Error('simulated ipc failure')
    })
    const newSeq = guard.beginDrag(key)
    const next = guard.enqueueCommit(key, async () => {
      if (!guard.isLatest(key, newSeq)) return null
      const r = service.moveJourneyGroupOnCanvas({
        canvasId, journeyId, positionX: 620, positionY: 390, expected: confirmed.get(key)
      })
      confirmed.set(key, baselineFrom(r))
      return r
    })
    await expect(failed).rejects.toThrow(/simulated ipc failure/)
    expect((await next)!.position_x).toBe(620)
    expect(getGroupPlacement(handle.db, canvasId, journeyId)!.positionX).toBe(620)
  })
})
