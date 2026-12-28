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
  moveJourneyGroupWithEvents
} from '../../src/main/database/repositories/canvas-journey'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import type { CanvasJourneyMoveResult } from '../../src/shared/contracts'
import { canvasLiveDragKey, type LiveDragKey } from '../../src/renderer/src/features/canvas/canvas-live-drag'
import { JourneyDragGuard } from '../../src/renderer/src/features/canvas/canvas-journey-drag-guard'
import {
  applyEventConfirmedBaseline,
  applyGroupConfirmedBaselines,
  commitJourneyMove,
  syncJourneyBaselinesFromCanvas,
  type JourneyConfirmedBaselines,
  type JourneyPlacementCasBaseline
} from '../../src/renderer/src/features/canvas/canvas-journey-commit'

/**
 * Batch 5.5.1：在生产 `commitJourneyMove` 真实执行路径上验证：
 * - P1：前一次 IPC 在途、后一次拖动已完成时，成功返回的确认基线必须交接；
 * - P2：Group 成功后关联 Event 的权威基线来自同一事务返回；
 * - P2：确认基线缺失时先权威重读，仍缺失则拒绝提交，绝不发无 expected 写入。
 */
let dir: string
let handle: DatabaseHandle
let service: CanvasService
let canvasId: string
let journeyId: string
let eventIds: string[]
const NOW = 1_800_000_000_000
const BASE = { x: 400, y: 300 }

function seed(): void {
  const now = Date.now()
  canvasId = randomUUID()
  journeyId = randomUUID()
  handle.db.insert(canvases).values({
    id: canvasId, name: '基线交接测试画布', note: '', isSample: false, createdAt: now, updatedAt: now
  }).run()
  handle.db.insert(agentJourneys).values({
    id: journeyId, title: '基线交接流程', goal: '', status: 'created',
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
}

function freshBaselines(): JourneyConfirmedBaselines {
  const map = new Map<LiveDragKey, JourneyPlacementCasBaseline>()
  syncJourneyBaselinesFromCanvas(map, service.journeysForCanvas(canvasId))
  return map
}

function eventRow(eventId: string) {
  return listEventPlacements(handle.db, canvasId, journeyId).find((item) => item.eventId === eventId)!
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-b551-baseline-'))
  handle = openDatabase(join(dir, 'test.db'))
  service = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
  seed()
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Repository/Service：Group 事务返回关联 Event 权威 placement', () => {
  it('moveJourneyGroupWithEvents 返回分组 + 全部事件行，坐标与 updated_at 均为事务后数据库值', () => {
    const cas = freshBaselines().get(canvasLiveDragKey.journey(journeyId))!
    const now = NOW + 500
    const moved = moveJourneyGroupWithEvents(handle.db, {
      canvasId, journeyId, positionX: 510, positionY: 360, now, manual: true, expected: cas
    })!
    expect(moved.group.positionX).toBe(510)
    expect(moved.group.updatedAt).toBe(now)
    expect(moved.events).toHaveLength(2)
    expect(moved.events.map((e) => [e.positionX, e.positionY]).sort((a, b) => a[0] - b[0]))
      .toEqual([[510, 360], [850, 360]])
    for (const event of moved.events) expect(event.updatedAt).toBe(now)
  })

  it('moveJourneyGroupOnCanvasWithEvents 返回分组与事件 DTO；moveJourneyGroupOnCanvas 仍返回分组 DTO（兼容）', () => {
    const detailed = service.moveJourneyGroupOnCanvasWithEvents({
      canvasId, journeyId, positionX: 520, positionY: 340
    })
    expect(detailed.placement.position_x).toBe(520)
    expect(detailed.events).toHaveLength(2)
    expect(detailed.events.every((e) => e.position_y === 340)).toBe(true)
    expect(detailed.events.every((e) => e.updated_at === detailed.placement.updated_at)).toBe(true)
    const compatible = service.moveJourneyGroupOnCanvas({ canvasId, journeyId, positionX: 530, positionY: 350 })
    expect(compatible.position_x).toBe(530)
    expect(compatible.position_y).toBe(350)
  })
})

describe('P1：同实体连续拖动 + 前一次 IPC 在途的确认基线交接', () => {
  it('前一次成功后无条件交接基线，后一次提交不发生 STALE_RECORD 且最终落在第二次目标', async () => {
    const guard = new JourneyDragGuard()
    const baselines = freshBaselines()
    const key = canvasLiveDragKey.journey(journeyId)
    const sentBaselines: JourneyPlacementCasBaseline[] = []
    const applied: CanvasJourneyMoveResult[] = []
    const outcomes: string[] = []
    const errors: string[] = []
    let rollbacks = 0
    let resyncs = 0
    let releaseFirst = (): void => undefined
    let firstReachedSend = (): void => undefined
    const firstSent = new Promise<void>((resolve) => { firstReachedSend = resolve })
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const runCommit = (seq: number, positionX: number, positionY: number, delayed: boolean) =>
      commitJourneyMove<CanvasJourneyMoveResult>({
        guard,
        key,
        seq,
        canvasId,
        isActiveCanvas: () => true,
        baselines,
        resync: async () => {
          resyncs += 1
          syncJourneyBaselinesFromCanvas(baselines, service.journeysForCanvas(canvasId))
        },
        send: async (expected) => {
          sentBaselines.push({ ...expected })
          if (delayed) {
            firstReachedSend()
            await firstGate
          }
          return service.moveJourneyGroupOnCanvasWithEvents({
            canvasId, journeyId, positionX, positionY, expected
          })
        },
        applyConfirmedBaselines: (result) => {
          applied.push(result)
          applyGroupConfirmedBaselines(baselines, journeyId, result)
        },
        rollback: () => { rollbacks += 1 },
        onError: (message) => { errors.push(message) }
      }).then((outcome) => { outcomes.push(outcome); return outcome })

    const seq1 = guard.beginDrag(key)
    const first = runCommit(seq1, 500, 350, true)
    await firstSent
    // 第一次 IPC 仍在途时，用户完成第二次拖动（同实体 seq 递增，第二次进入串行队列）
    const seq2 = guard.beginDrag(key)
    const second = runCommit(seq2, 660, 420, false)
    releaseFirst()

    expect(await first).toBe('stale-seq')
    expect(await second).toBe('committed')
    expect(outcomes).toEqual(['stale-seq', 'committed'])
    // 第二次提交使用第一次成功返回的权威基线（坐标=第一次目标），而不是初始旧基线
    expect(sentBaselines).toHaveLength(2)
    expect(sentBaselines[0]).toEqual({ expectedPositionX: BASE.x, expectedPositionY: BASE.y, expectedUpdatedAt: NOW })
    expect(sentBaselines[1].expectedPositionX).toBe(500)
    expect(sentBaselines[1].expectedPositionY).toBe(350)
    expect(sentBaselines[1].expectedUpdatedAt).toBe(applied[0].placement.updated_at)
    // 没有触发 STALE_RECORD 重读、没有多余回滚、没有错误提示
    expect(resyncs).toBe(0)
    expect(rollbacks).toBe(0)
    expect(errors).toEqual([])
    // SQLite 最终坐标 = 第二次拖动目标
    const group = getGroupPlacement(handle.db, canvasId, journeyId)!
    expect([group.positionX, group.positionY]).toEqual([660, 420])
    // 旧成功没有覆盖 UI 基线交接后的数据库确认状态
    const confirmedGroup = baselines.get(key)!
    expect(confirmedGroup).toEqual({
      expectedPositionX: group.positionX, expectedPositionY: group.positionY, expectedUpdatedAt: group.updatedAt
    })
  })
})

describe('P2：Group 成功后关联 Event 确认基线同步', () => {
  it('Group 返回的权威 events 立即刷新 Event 基线，紧接着的 Event 拖动不再触发 STALE_RECORD', async () => {
    const guard = new JourneyDragGuard()
    const baselines = freshBaselines()
    const groupKey = canvasLiveDragKey.journey(journeyId)
    const eventKey = canvasLiveDragKey.journeyEvent(eventIds[0])
    let resyncs = 0
    let conflicts = 0

    const groupSeq = guard.beginDrag(groupKey)
    const groupOutcome = await commitJourneyMove<CanvasJourneyMoveResult>({
      guard, key: groupKey, seq: groupSeq, canvasId,
      isActiveCanvas: () => true,
      baselines,
      resync: async () => { resyncs += 1 },
      send: async (expected) => service.moveJourneyGroupOnCanvasWithEvents({
        canvasId, journeyId, positionX: 520, positionY: 340, expected
      }),
      applyConfirmedBaselines: (result) => applyGroupConfirmedBaselines(baselines, journeyId, result),
      rollback: () => { throw new Error('unexpected rollback') },
      onConflict: () => { conflicts += 1 }
    })
    expect(groupOutcome).toBe('committed')

    // Event 基线来自同一 Group 事务返回的权威 placement（非乐观计算 / 非本地时间）
    const dbEvent = eventRow(eventIds[0])
    const syncedEventBaseline = baselines.get(eventKey)!
    expect(syncedEventBaseline).toEqual({
      expectedPositionX: dbEvent.positionX, expectedPositionY: dbEvent.positionY, expectedUpdatedAt: dbEvent.updatedAt
    })
    expect(syncedEventBaseline.expectedPositionX).toBe(520)
    expect(syncedEventBaseline.expectedPositionY).toBe(340)

    const eventSeq = guard.beginDrag(eventKey)
    const eventOutcome = await commitJourneyMove({
      guard, key: eventKey, seq: eventSeq, canvasId,
      isActiveCanvas: () => true,
      baselines,
      resync: async () => { resyncs += 1 },
      send: async (expected) => service.moveJourneyEventOnCanvas({
        canvasId, eventId: eventIds[0], positionX: 600, positionY: 300, expected
      }),
      applyConfirmedBaselines: (placement) => applyEventConfirmedBaseline(baselines, eventIds[0], placement),
      rollback: () => { throw new Error('unexpected rollback') },
      onConflict: () => { conflicts += 1 }
    })
    expect(eventOutcome).toBe('committed')
    expect(resyncs).toBe(0)
    expect(conflicts).toBe(0)
    expect(eventRow(eventIds[0]).positionX).toBe(600)
    expect(eventRow(eventIds[0]).positionY).toBe(300)
    expect(getGroupPlacement(handle.db, canvasId, journeyId)!.positionX).toBe(520)
  })
})

describe('P2：确认基线缺失禁止绕过 CAS', () => {
  it('基线缺失时先权威重读，取得有效基线后再带 expected 提交', async () => {
    const guard = new JourneyDragGuard()
    const baselines: JourneyConfirmedBaselines = new Map()
    const key = canvasLiveDragKey.journey(journeyId)
    const sent: JourneyPlacementCasBaseline[] = []
    let resyncs = 0
    const seq = guard.beginDrag(key)
    const outcome = await commitJourneyMove<CanvasJourneyMoveResult>({
      guard, key, seq, canvasId,
      isActiveCanvas: () => true,
      baselines,
      resync: async () => {
        resyncs += 1
        syncJourneyBaselinesFromCanvas(baselines, service.journeysForCanvas(canvasId))
      },
      send: async (expected) => {
        sent.push({ ...expected })
        return service.moveJourneyGroupOnCanvasWithEvents({ canvasId, journeyId, positionX: 440, positionY: 330, expected })
      },
      applyConfirmedBaselines: (result) => applyGroupConfirmedBaselines(baselines, journeyId, result),
      rollback: () => { throw new Error('unexpected rollback') }
    })
    expect(outcome).toBe('committed')
    expect(resyncs).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual({ expectedPositionX: BASE.x, expectedPositionY: BASE.y, expectedUpdatedAt: NOW })
    expect(getGroupPlacement(handle.db, canvasId, journeyId)!.positionX).toBe(440)
  })

  it('重读后仍缺基线：拒绝提交（零 send / 零写入）、回滚并报错', async () => {
    const guard = new JourneyDragGuard()
    const baselines: JourneyConfirmedBaselines = new Map()
    const key = canvasLiveDragKey.journey(journeyId)
    const sent: JourneyPlacementCasBaseline[] = []
    const errors: string[] = []
    let resyncs = 0
    let rollbacks = 0
    const before = JSON.stringify(getGroupPlacement(handle.db, canvasId, journeyId)!)
    const seq = guard.beginDrag(key)
    const outcome = await commitJourneyMove<CanvasJourneyMoveResult>({
      guard, key, seq, canvasId,
      isActiveCanvas: () => true,
      baselines,
      resync: async () => { resyncs += 1 },
      send: async (expected) => {
        sent.push(expected)
        return service.moveJourneyGroupOnCanvasWithEvents({ canvasId, journeyId, positionX: 999, positionY: 999, expected })
      },
      applyConfirmedBaselines: () => undefined,
      rollback: () => { rollbacks += 1 },
      onError: (message) => { errors.push(message) }
    })
    expect(outcome).toBe('missing-baseline')
    expect(resyncs).toBe(1)
    expect(sent).toHaveLength(0)
    expect(rollbacks).toBe(1)
    expect(errors[0]).toContain('missing confirmed baseline')
    expect(JSON.stringify(getGroupPlacement(handle.db, canvasId, journeyId)!)).toBe(before)
  })

  it('画布已切换时缺失基线不重读、不提交', async () => {
    const guard = new JourneyDragGuard()
    const baselines: JourneyConfirmedBaselines = new Map()
    const key = canvasLiveDragKey.journey(journeyId)
    let resyncs = 0
    let sends = 0
    const seq = guard.beginDrag(key)
    const outcome = await commitJourneyMove<CanvasJourneyMoveResult>({
      guard, key, seq, canvasId,
      isActiveCanvas: () => false,
      baselines,
      resync: async () => { resyncs += 1 },
      send: async () => { sends += 1; throw new Error('must not send') },
      applyConfirmedBaselines: () => undefined,
      rollback: () => { throw new Error('unexpected rollback') }
    })
    expect(outcome).toBe('canvas-changed')
    expect(resyncs).toBe(0)
    expect(sends).toBe(0)
  })

  it('旧 dragSeq 的失败不触发回滚与错误提示（UI 保护）', async () => {
    const guard = new JourneyDragGuard()
    const baselines = freshBaselines()
    const key = canvasLiveDragKey.journey(journeyId)
    let rollbacks = 0
    const errors: string[] = []
    const seq1 = guard.beginDrag(key)
    const stale = commitJourneyMove<CanvasJourneyMoveResult>({
      guard, key, seq: seq1, canvasId,
      isActiveCanvas: () => true,
      baselines,
      resync: async () => undefined,
      send: async () => { throw new Error('ipc failed') },
      applyConfirmedBaselines: () => undefined,
      rollback: () => { rollbacks += 1 },
      onError: (message) => { errors.push(message) }
    })
    guard.beginDrag(key) // 新拖动使旧操作过期
    expect(await stale).toBe('stale-seq')
    expect(rollbacks).toBe(0)
    expect(errors).toEqual([])
  })
})
