import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { McpScope, RecordDraft } from '@shared/contracts'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import {
  agentJourneyEdges,
  agentJourneyEvents,
  agentJourneys,
  canvasJourneyPlacements,
  canvasNodes,
  canvasNotes,
  changeLog,
  journeyRecordLinks
} from '../../src/main/database/schema'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import { AgentJourneyService } from '../../src/main/application/agent-journey/agent-journey-service'
import { WorkContextService } from '../../src/main/application/work-context/work-context-service'
import { PersonalDirectionService } from '../../src/main/application/personal-direction/personal-direction-service'
import { RecordService } from '../../src/main/application/records/record-service'
import { CoffeeService } from '../../src/main/application/coffee/coffee-service'
import { McpClientService } from '../../src/main/application/authorization/permission-service'
import { routeBridgeRequest, type RouterContext } from '../../src/main/mcp-bridge/request-router'
import { BRIDGE_PROTOCOL_VERSION, type BridgeResponse } from '../../src/main/mcp-bridge/bridge-contract'
import { isApplicationError } from '../../src/main/application/errors'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import * as recordsRepo from '../../src/main/database/repositories/records'
import { insertEdge } from '../../src/main/database/repositories/agent-journeys'
import { createLink } from '../../src/main/database/repositories/agent-journey-supplements'
import {
  listPlacements,
  readJourneyGeometryBundle
} from '../../src/main/database/repositories/canvas-journey'
import { readCanvasArrangeSnapshot } from '../../src/main/application/canvas/canvas-layout'
import { JOURNEY_GROUP_HEADER, JOURNEY_GROUP_HEAD_GAP, JOURNEY_NODE_SIZE } from '../../src/shared/domain/journey-layout'

/**
 * Batch 5.2：真实 SQLite 上的 Journey 视觉几何、静态占用、指纹与 LayoutPlan 失效闭环。
 * 所有写入范围均通过数据库全表快照验证，而非仅看 UI 返回消息。
 */
let dir: string
let handle: DatabaseHandle
let service: CanvasService
let ctx: RouterContext
let mcpToken: string
let canvasId: string
let secondCanvasId: string
let journeyId: string
let eventIds: string[]
let recordId: string

const ALL_SCOPES: McpScope[] = [
  'records:read', 'records:create', 'records:update', 'tags:read', 'tags:create',
  'coffee:read', 'canvas:read', 'canvas:write'
]

function recordDraft(title: string): RecordDraft {
  return {
    carrier: 'text', title, note: '', urlString: '', canonicalURL: null,
    platformContentID: null, provider: 'generic', sourceName: '', authorName: '',
    summary: '', mediaPath: null, previewPath: null, tagIds: []
  }
}

function dbSnapshot(): string {
  return JSON.stringify({
    nodes: handle.db.select().from(canvasNodes).orderBy(canvasNodes.id).all(),
    notes: handle.db.select().from(canvasNotes).orderBy(canvasNotes.id).all(),
    placements: handle.db.select().from(canvasJourneyPlacements).orderBy(canvasJourneyPlacements.id).all(),
    edges: handle.db.select().from(agentJourneyEdges).orderBy(agentJourneyEdges.id).all(),
    links: handle.db.select().from(journeyRecordLinks).orderBy(journeyRecordLinks.id).all(),
    changes: handle.db.select().from(changeLog).all().length
  })
}

function fingerprint(targetCanvasId = canvasId): string {
  return canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, targetCanvasId, [])
}

function arrangeMcp(params: Record<string, unknown>): BridgeResponse {
  return routeBridgeRequest(ctx, {
    requestId: `b52-${randomUUID()}`,
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    method: 'tools.call',
    tool: 'arrange_canvas_nodes',
    token: mcpToken,
    params
  })
}

function expectStale(fn: () => unknown, marker: string): void {
  let threw = false
  try {
    fn()
  } catch (cause) {
    threw = true
    expect(isApplicationError(cause)).toBe(true)
    expect((cause as Error).message).toContain(marker)
  }
  if (!threw) throw new Error(`expected STALE_RECORD (${marker}) but operation succeeded`)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-b52-journey-'))
  handle = openDatabase(join(dir, 'test.db'))
  const events = new ApplicationEvents()
  service = new CanvasService(handle.db, handle.deviceId, events)
  ctx = {
    db: handle.db,
    clients: new McpClientService(handle.db),
    records: new RecordService(handle.db, handle.deviceId, events, () => undefined),
    coffee: new CoffeeService(handle.db),
    canvas: service,
    workContexts: new WorkContextService(handle.db, events),
    personalDirection: new PersonalDirectionService(handle.db, events),
    agentJourneys: new AgentJourneyService(handle.db, events)
  }
  mcpToken = ctx.clients.create({ name: 'B5.2 Agent', scopes: ALL_SCOPES }).token
  canvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '主画布').id
  secondCanvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '隔离画布').id

  const now = Date.now()
  journeyId = randomUUID()
  handle.db.insert(agentJourneys).values({
    id: journeyId,
    title: 'B5.2 几何 Journey',
    goal: '验证几何与占用',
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
  eventIds = [1, 2, 3, 4].map((sequence) => {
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
  const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('关联记录'))
  recordId = record.id
  canvasRepo.addNode(handle.db, handle.deviceId, canvasId, record.id)
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Journey 几何快照与 occupied 指纹', () => {
  it('创建 Journey 并放置后，快照占用来自统一几何且指纹确定、画布隔离', () => {
    const before = fingerprint()
    const placed = service.placeJourneyOnCanvas({ canvasId, journeyId })
    expect(placed.created).toBe(true)
    const snapshot = readCanvasArrangeSnapshot(handle.db, canvasId)
    const group = listPlacements(handle.db, canvasId).find((item) => item.eventId === null)!
    const bundle = readJourneyGeometryBundle(handle.db, canvasId)
    expect(bundle.records).toHaveLength(1)
    expect(snapshot.occupied).toEqual(bundle.occupied)
    expect(snapshot.occupied[0]).toEqual(bundle.records[0].geometry.tray)
    expect(snapshot.occupied[0].x).toBe(group.positionX - 18)
    expect(snapshot.occupied[0].y).toBe(group.positionY - (JOURNEY_GROUP_HEADER + JOURNEY_GROUP_HEAD_GAP))
    expect(fingerprint()).not.toBe(before)
    expect(fingerprint()).toBe(fingerprint())
    expect(fingerprint(secondCanvasId)).toBe('')
  })

  it('移动 Group 后几何快照正确更新，手动整组拖动不写 change_log', () => {
    service.placeJourneyOnCanvas({ canvasId, journeyId })
    const initial = readJourneyGeometryBundle(handle.db, canvasId).records[0].geometry
    const changesBefore = handle.db.select().from(changeLog).all().length
    service.moveJourneyGroupOnCanvas({ canvasId, journeyId, positionX: 900, positionY: 700 })
    const moved = readJourneyGeometryBundle(handle.db, canvasId).records[0].geometry
    expect(moved.tray.x - initial.tray.x).toBe(900 - initial.originX)
    expect(moved.tray.y - initial.tray.y).toBe(700 - initial.originY)
    expect(readCanvasArrangeSnapshot(handle.db, canvasId).occupied).toEqual(moved.occupiedRects)
    expect(handle.db.select().from(changeLog).all().length).toBe(changesBefore)
  })

  it('移动单个 Event 后几何快照正确更新；Event 移出托盘左侧仍属于 occupied', () => {
    service.placeJourneyOnCanvas({ canvasId, journeyId })
    const eventRow = listPlacements(handle.db, canvasId).find((item) => item.eventId === eventIds[0])!
    const groupRow = listPlacements(handle.db, canvasId).find((item) => item.eventId === null)!
    service.moveJourneyEventOnCanvas({
      canvasId,
      eventId: eventIds[0],
      positionX: groupRow.positionX - 140,
      positionY: eventRow.positionY
    })
    const geometry = readJourneyGeometryBundle(handle.db, canvasId).records[0].geometry
    expect(geometry.outsideRects.length).toBeGreaterThan(0)
    expect(geometry.occupiedRects.length).toBeGreaterThan(1)
    const snapshot = readCanvasArrangeSnapshot(handle.db, canvasId)
    expect(snapshot.occupied).toEqual(geometry.occupiedRects)
    expect(snapshot.occupied.some((rect) => rect.x < geometry.tray.x)).toBe(true)
    // 分组行未移动，但事件变化已反映在几何快照
    expect(listPlacements(handle.db, canvasId).find((item) => item.eventId === null)!.positionX).toBe(
      groupRow.positionX
    )
  })

  it('collapsed 后可见区域缩小，展开后恢复完整占用；两者改变指纹', () => {
    service.placeJourneyOnCanvas({ canvasId, journeyId })
    const expanded = readJourneyGeometryBundle(handle.db, canvasId).records[0].geometry
    const expandedFp = fingerprint()
    service.setJourneyCollapsedOnCanvas({ canvasId, journeyId, collapsed: true })
    const collapsed = readJourneyGeometryBundle(handle.db, canvasId).records[0].geometry
    expect(collapsed.boxHeight).toBe(JOURNEY_GROUP_HEADER + JOURNEY_GROUP_HEAD_GAP + 34)
    expect(collapsed.boxHeight).toBeLessThan(expanded.boxHeight)
    expect(readCanvasArrangeSnapshot(handle.db, canvasId).occupied).toEqual([collapsed.tray])
    expect(fingerprint()).not.toBe(expandedFp)
    service.setJourneyCollapsedOnCanvas({ canvasId, journeyId, collapsed: false })
    expect(readJourneyGeometryBundle(handle.db, canvasId).records[0].geometry.occupiedRects).toEqual(
      expanded.occupiedRects
    )
    expect(fingerprint()).toBe(expandedFp)
  })

  it('Event 位置变化与业务边 / 跨记录关系变化均可改变 occupied fingerprint', () => {
    service.placeJourneyOnCanvas({ canvasId, journeyId })
    const baseFp = fingerprint()
    const eventRow = listPlacements(handle.db, canvasId).find((item) => item.eventId === eventIds[0])!
    service.moveJourneyEventOnCanvas({
      canvasId,
      eventId: eventIds[0],
      positionX: eventRow.positionX + 20,
      positionY: eventRow.positionY
    })
    expect(fingerprint()).not.toBe(baseFp)
    const afterEventFp = fingerprint()

    insertEdge(handle.db, {
      journeyId,
      fromEventId: eventIds[3],
      toEventId: eventIds[0],
      relationshipType: 'branch_from',
      now: Date.now()
    })
    expect(fingerprint()).not.toBe(afterEventFp)
    const afterEdgeFp = fingerprint()

    createLink(handle.db, {
      journeyId,
      eventId: eventIds[0],
      recordId,
      relationshipType: 'references',
      now: Date.now()
    })
    expect(fingerprint()).not.toBe(afterEdgeFp)
  })
})

describe('LayoutPlan 失效与零部分写入', () => {
  it('预览后移动 Event（含移出托盘），旧 Plan 执行被拒绝且数据库零部分写入', () => {
    service.placeJourneyOnCanvas({ canvasId, journeyId })
    // 增加可移动节点，确保计划有真实位移
    const extra = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('待整理'))
    canvasRepo.moveNode(handle.db, handle.deviceId, canvasRepo.addNode(handle.db, handle.deviceId, canvasId, extra.id).id, 1800, 1200, false)
    const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    expect(summary.planId).toBeTruthy()
    const afterPreview = dbSnapshot()

    const eventRow = listPlacements(handle.db, canvasId).find((item) => item.eventId === eventIds[0])!
    const groupRow = listPlacements(handle.db, canvasId).find((item) => item.eventId === null)!
    service.moveJourneyEventOnCanvas({
      canvasId,
      eventId: eventIds[0],
      positionX: groupRow.positionX - 120,
      positionY: eventRow.positionY
    })
    const afterEventMove = dbSnapshot()
    expectStale(() => service.applyCanvasLayout({ canvasId, planId: summary.planId! }), 'STALE_PLAN')
    expect(dbSnapshot()).toBe(afterEventMove)
    expect(afterPreview).not.toBe(afterEventMove)
  })

  it('预览后新增影响视觉几何的业务边 / 跨记录关系，旧 Plan 执行被拒绝且零部分写入', () => {
    service.placeJourneyOnCanvas({ canvasId, journeyId })
    const extra = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('待整理'))
    canvasRepo.moveNode(handle.db, handle.deviceId, canvasRepo.addNode(handle.db, handle.deviceId, canvasId, extra.id).id, 1800, 1200, false)
    for (const change of ['edge', 'link'] as const) {
      const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
      const before = dbSnapshot()
      if (change === 'edge') {
        insertEdge(handle.db, {
          journeyId,
          fromEventId: eventIds[3],
          toEventId: eventIds[0],
          relationshipType: 'branch_from',
          now: Date.now()
        })
      } else {
        createLink(handle.db, {
          journeyId,
          eventId: eventIds[0],
          recordId,
          relationshipType: 'references',
          now: Date.now()
        })
      }
      const after = dbSnapshot()
      expectStale(() => service.applyCanvasLayout({ canvasId, planId: summary.planId! }), 'STALE_PLAN')
      expect(dbSnapshot()).toBe(after)
      expect(after).not.toBe(before)
    }
  })

  it('预览后折叠 / 展开 Group，旧 Plan 执行被拒绝；旧 Plan 被拒绝不影响已有 Undo', () => {
    service.placeJourneyOnCanvas({ canvasId, journeyId })
    const extra = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('可移动'))
    const movable = canvasRepo.addNode(handle.db, handle.deviceId, canvasId, extra.id)
    canvasRepo.moveNode(handle.db, handle.deviceId, movable.id, 1800, 1200, false)
    const first = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    const applied = service.applyCanvasLayout({ canvasId, planId: first.planId! })
    expect(applied.changed).toBeGreaterThan(0)
    const undoToken = applied.undoToken!
    expect(undoToken).toBeTruthy()

    const second = service.previewCanvasLayout({ canvasId, mode: 'restore' })
    const beforeCollapse = dbSnapshot()
    service.setJourneyCollapsedOnCanvas({ canvasId, journeyId, collapsed: true })
    const afterCollapse = dbSnapshot()
    expectStale(() => service.applyCanvasLayout({ canvasId, planId: second.planId! }), 'STALE_PLAN')
    expect(dbSnapshot()).toBe(afterCollapse)
    expect(afterCollapse).not.toBe(beforeCollapse)

    // 旧 Plan 被拒绝不得清理或覆盖已有 Undo 记录；撤销仍受静态障碍 CAS 守卫保护。
    const status = service.getCanvasLayoutStatus(canvasId)
    expect(status.undoToken).toBe(undoToken)
    expect(status.canUndo).toBe(true)
    expectStale(() => service.undoCanvasLayout({ canvasId, undoToken }), 'STALE_UNDO')
  })

  it('MCP arrange 与 Desktop LayoutPlan 共用占用语义：真实视觉占用生效且旧指纹整批拒绝', () => {
    service.placeJourneyOnCanvas({ canvasId, journeyId })
    const staleFingerprint = fingerprint()
    const before = dbSnapshot()
    const eventRow = listPlacements(handle.db, canvasId).find((item) => item.eventId === eventIds[0])!
    const groupRow = listPlacements(handle.db, canvasId).find((item) => item.eventId === null)!
    service.moveJourneyEventOnCanvas({
      canvasId,
      eventId: eventIds[0],
      positionX: groupRow.positionX - 120,
      positionY: eventRow.positionY
    })
    const after = dbSnapshot()
    expect(after).not.toBe(before)
    // MCP 事务内部用 canvasArrangeOccupiedFingerprint + moveNodes 复核静态障碍
    const nodeToMove = handle.db.select().from(canvasNodes).where(eq(canvasNodes.canvasId, canvasId)).get()!
    expect(() =>
      canvasRepo.moveNodes(
        handle.db,
        handle.deviceId,
        canvasId,
        [{
          id: nodeToMove.id,
          positionX: 10,
          positionY: 10,
          expectedPositionX: nodeToMove.positionX,
          expectedPositionY: nodeToMove.positionY
        }],
        staleFingerprint
      )
    ).toThrow(/static obstacles changed/)
    expect(dbSnapshot()).toBe(after)

    // MCP arrange 走 Unified Geometry Domain：新落位不得与 Journey 托盘或越界 Event 重叠
    const response = arrangeMcp({
      canvas_id: canvasId,
      groups: [{ label: 'A', record_ids: [recordId] }],
      override_pinned: false
    })
    expect(response.success).toBe(true)
    const moved = handle.db.select().from(canvasNodes).where(eq(canvasNodes.recordId, recordId)).get()!
    const occupied = readCanvasArrangeSnapshot(handle.db, canvasId).occupied
    for (const rect of occupied) {
      const overlaps =
        moved.positionX < rect.x + rect.width &&
        rect.x < moved.positionX + moved.width &&
        moved.positionY < rect.y + rect.height &&
        rect.y < moved.positionY + moved.height
      expect(overlaps).toBe(false)
    }
    expect(occupied.length).toBeGreaterThan(1) // 托盘 + Event 越界部分
  })
})
