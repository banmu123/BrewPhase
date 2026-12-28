import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asc, eq } from 'drizzle-orm'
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
  journeyRecordLinks,
  records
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
import {
  createLink,
  listLinksForJourney
} from '../../src/main/database/repositories/agent-journey-supplements'
import {
  listPlacements,
  readJourneyGeometryBundle
} from '../../src/main/database/repositories/canvas-journey'
import { readCanvasArrangeSnapshot } from '../../src/main/application/canvas/canvas-layout'
import {
  JOURNEY_GROUP_HEADER,
  JOURNEY_GROUP_HEAD_GAP,
  JOURNEY_NODE_SIZE,
  layoutJourneyEvents
} from '../../src/shared/domain/journey-layout'
import { computeJourneyGeometry } from '../../src/shared/domain/journey-placement-geometry'
import { intersects, PLACEMENT, type Rect } from '../../src/shared/domain/placement'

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

/**
 * Batch 5.2.1：首次放置时已有跨记录关联的几何一致性。
 * 障碍坐标按 nextNodeOrigin 的逐行扫描算法推导（行内先扫 60 列，
 * 候选宽 = boxWidth + gap、候选高 = boxHeight + gap），使「旧实现按无 links
 * 尺寸避让、渲染时再扩张 60px」必然撞上障碍，而修复后必须换候选位避让。
 */
describe('首次放置几何一致性（Batch 5.2.1）', () => {
  function createJourney(title: string, eventCount = 4): { journeyId: string; eventIds: string[] } {
    const now = Date.now()
    const jid = randomUUID()
    handle.db.insert(agentJourneys).values({
      id: jid,
      title,
      goal: '验证首次放置几何',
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
    const eids = Array.from({ length: eventCount }, (_, index) => {
      const id = randomUUID()
      const sequence = index + 1
      handle.db.insert(agentJourneyEvents).values({
        id,
        journeyId: jid,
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
    return { journeyId: jid, eventIds: eids }
  }

  function domainRows(targetJourneyId: string) {
    return {
      events: handle.db.select().from(agentJourneyEvents)
        .where(eq(agentJourneyEvents.journeyId, targetJourneyId))
        .orderBy(asc(agentJourneyEvents.sequence)).all(),
      edges: handle.db.select().from(agentJourneyEdges)
        .where(eq(agentJourneyEdges.journeyId, targetJourneyId))
        .orderBy(asc(agentJourneyEdges.id)).all(),
      links: listLinksForJourney(handle.db, targetJourneyId)
    }
  }

  /** 用统一几何 Domain 独立推导首次放置后的完整视觉尺寸（includeLinks=false 模拟旧口径）。 */
  function geometryForFirstPlacement(targetJourneyId: string, includeLinks: boolean) {
    const { events, edges, links } = domainRows(targetJourneyId)
    const relative = layoutJourneyEvents(events, edges)
    return computeJourneyGeometry({
      originX: 0,
      originY: 0,
      events: relative.map((node) => ({
        eventId: node.eventId,
        sequence: events.find((event) => event.id === node.eventId)?.sequence ?? 0,
        positionX: node.x,
        positionY: node.y,
        width: node.width,
        height: node.height
      })),
      edges: edges.map((edge) => ({ fromEventId: edge.fromEventId, toEventId: edge.toEventId })),
      links: includeLinks
        ? links.map((link) => ({ id: link.id, eventId: link.eventId, recordId: link.recordId }))
        : [],
      collapsed: false
    })
  }

  function obstaclesFor(targetJourneyId: string): Rect[] {
    return [
      ...canvasRepo.listNodes(handle.db, canvasId).map((node) => ({
        x: node.positionX, y: node.positionY, width: node.width, height: node.height
      })),
      ...canvasRepo.listNotes(handle.db, canvasId).map((note) => ({
        x: note.positionX, y: note.positionY, width: note.width, height: note.height
      })),
      ...readJourneyGeometryBundle(handle.db, canvasId).records
        .filter((record) => record.journeyId !== targetJourneyId)
        .flatMap((record) => record.geometry.occupiedRects)
    ]
  }

  function expectNoOverlap(rects: readonly Rect[], obstacles: readonly Rect[]): void {
    for (const rect of rects) {
      for (const obstacle of obstacles) {
        expect(intersects(rect, obstacle, 0), `overlap ${JSON.stringify(rect)} vs ${JSON.stringify(obstacle)}`).toBe(false)
      }
    }
  }

  /** D：放置后重新计算与首次避让尺寸必须同一口径，且 occupied 与真实障碍无重叠。 */
  function expectConsistentPlacement(targetJourneyId: string) {
    const bundle = readJourneyGeometryBundle(handle.db, canvasId)
    const snapshot = readCanvasArrangeSnapshot(handle.db, canvasId)
    const expected = geometryForFirstPlacement(targetJourneyId, true)
    const group = listPlacements(handle.db, canvasId)
      .find((item) => item.journeyId === targetJourneyId && item.eventId === null)!
    const record = bundle.records.find((item) => item.journeyId === targetJourneyId)!

    // 首次用于 nextNodeOrigin 避让的最终尺寸 = 分组行尺寸 = 放置后重新计算的托盘尺寸
    expect(group.width).toBe(expected.boxWidth)
    expect(group.height).toBe(expected.boxHeight)
    expect(record.geometry.boxWidth).toBe(expected.boxWidth)
    expect(record.geometry.boxHeight).toBe(expected.boxHeight)
    expect(record.geometry.laneReserve).toBe(expected.laneReserve)
    expect(record.geometry.tray).toEqual({
      x: group.positionX + expected.trayLocal.x,
      y: group.positionY + expected.trayLocal.y,
      width: expected.boxWidth,
      height: expected.boxHeight
    })
    const noteRects = canvasRepo.listNotes(handle.db, canvasId).map((note) => ({
      x: note.positionX, y: note.positionY, width: note.width, height: note.height
    }))
    expect(snapshot.occupied).toEqual([...noteRects, ...bundle.occupied])
    expectNoOverlap(record.geometry.occupiedRects, obstaclesFor(targetJourneyId))
    return { bundle, snapshot, expected, group, record }
  }

  it('A：无 links 的首次放置不增加 lane reserve，原有布局行为不回归', () => {
    const expected = geometryForFirstPlacement(journeyId, true)
    expect(expected.laneReserve).toBe(0)
    expect(expected.boxWidth).toBe(1320)
    expect(expected.boxHeight).toBe(248)

    const placed = service.placeJourneyOnCanvas({ canvasId, journeyId })
    expect(placed.created).toBe(true)
    const { bundle, snapshot, record, group } = expectConsistentPlacement(journeyId)
    expect(record.geometry.tray).toEqual({ x: 1336, y: 0, width: 1320, height: 248 })
    expect(group.positionX).toBe(1336 + 18)
    expect(group.positionY).toBe(JOURNEY_GROUP_HEADER + JOURNEY_GROUP_HEAD_GAP)
    expect(snapshot.occupied).toEqual(bundle.occupied)
    expect(bundle.occupied).toEqual([record.geometry.tray])
  })

  it('B：放置前已有一个 link，最终 60px lane reserve 纳入避让，不与已有 Node 重叠', () => {
    // 1. Journey 尚未放入画布时先建立 Event ↔ Record link
    const link = ctx.agentJourneys.addRecordLink({
      journeyId, eventId: eventIds[0], recordId, relationshipType: 'references'
    })
    expect(listLinksForJourney(handle.db, journeyId)).toHaveLength(1)
    expect(link.relationshipType).toBe('references')

    const small = geometryForFirstPlacement(journeyId, false)
    const full = geometryForFirstPlacement(journeyId, true)
    expect(full.laneReserve).toBe(60)
    expect(full.boxHeight).toBe(small.boxHeight + 60)
    expect(full.boxWidth).toBe(small.boxWidth)

    // 2. 构造确定性障碍：默认节点占据 (0,0,220,170)，新节点放在旧候选 (1336,0) 的 lane reserve 带内。
    //    旧实现按 small.boxHeight 避让 → 选 (1336,0)，实际托盘扩张 60px 后压住该节点；
    //    新实现按 full.boxHeight 避让 → 跳过该候选，行内继续扫到 (2672,0)。
    const obstacleRecord = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('通道障碍记录'))
    const obstacleNode = canvasRepo.addNode(handle.db, handle.deviceId, canvasId, obstacleRecord.id)
    canvasRepo.moveNode(
      handle.db, handle.deviceId, obstacleNode.id,
      full.boxWidth + PLACEMENT.gap + 64, small.boxHeight + PLACEMENT.gap, false
    )
    const movedNode = canvasRepo.listNodes(handle.db, canvasId).find((node) => node.id === obstacleNode.id)!
    const obstacleRect = {
      x: movedNode.positionX, y: movedNode.positionY, width: movedNode.width, height: movedNode.height
    }
    const oldCandidate = { x: full.boxWidth + PLACEMENT.gap, y: 0, width: full.boxWidth, height: full.boxHeight }
    expect(intersects({ ...oldCandidate, height: small.boxHeight }, obstacleRect)).toBe(false)
    expect(intersects(oldCandidate, obstacleRect)).toBe(true)

    const placed = service.placeJourneyOnCanvas({ canvasId, journeyId })
    expect(placed.created).toBe(true)
    const { bundle, snapshot, record, group } = expectConsistentPlacement(journeyId)
    // 几何证据：最终托盘 = (2672, 0, 1320, 308)，与旧候选 (1336, 0) 的 60px 扩张完全错开
    expect(record.geometry.tray).toEqual({
      x: 2 * (full.boxWidth + PLACEMENT.gap), y: 0, width: full.boxWidth, height: full.boxHeight
    })
    expect(record.geometry.tray.x).toBe(2672)
    expect(group.height).toBe(full.boxHeight)
    expect(record.geometry.laneReserve).toBe(60)
    expect(snapshot.occupied).toEqual(bundle.occupied)
    expectNoOverlap(bundle.occupied, obstaclesFor(journeyId))
  })

  it('B2：便签障碍同样按包含已有 link 的最终尺寸避让', () => {
    ctx.agentJourneys.addRecordLink({
      journeyId, eventId: eventIds[0], recordId, relationshipType: 'supports'
    })
    const small = geometryForFirstPlacement(journeyId, false)
    const full = geometryForFirstPlacement(journeyId, true)
    const note = canvasRepo.createNote(handle.db, handle.deviceId, {
      canvasId,
      positionX: full.boxWidth + PLACEMENT.gap + 64,
      positionY: small.boxHeight + PLACEMENT.gap,
      title: '通道便签'
    })
    const noteRect = { x: note.positionX, y: note.positionY, width: note.width, height: note.height }
    expect(intersects({ x: full.boxWidth + PLACEMENT.gap, y: 0, width: full.boxWidth, height: full.boxHeight }, noteRect)).toBe(true)

    service.placeJourneyOnCanvas({ canvasId, journeyId })
    const { bundle, snapshot, record } = expectConsistentPlacement(journeyId)
    expect(record.geometry.tray).toEqual({
      x: 2 * (full.boxWidth + PLACEMENT.gap), y: 0, width: full.boxWidth, height: full.boxHeight
    })
    expect(snapshot.occupied).toEqual([noteRect, ...bundle.occupied])
  })

  it('C：多个已有 links 的 Journey 与统一几何一致，不按 link 数叠加通道', () => {
    const linkedRecords = [1, 2, 3].map((index) =>
      recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft(`关联记录 ${index}`))
    )
    ctx.agentJourneys.addRecordLink({
      journeyId, eventId: eventIds[0], recordId, relationshipType: 'references'
    })
    const threeLinks = createJourney('三关联 Journey', 4)
    const threeTypes = ['references', 'supports', 'validates'] as const
    threeTypes.forEach((type, index) => {
      ctx.agentJourneys.addRecordLink({
        journeyId: threeLinks.journeyId,
        eventId: threeLinks.eventIds[index],
        recordId: linkedRecords[index].id,
        relationshipType: type
      })
    })
    const twoLinks = createJourney('双关联 Journey', 4)
    const twoTypes = ['produces', 'related_to'] as const
    twoTypes.forEach((type, index) => {
      ctx.agentJourneys.addRecordLink({
        journeyId: twoLinks.journeyId,
        eventId: twoLinks.eventIds[index],
        recordId: linkedRecords[index].id,
        relationshipType: type
      })
    })
    const targets = [journeyId, threeLinks.journeyId, twoLinks.journeyId].map((id) => ({
      id,
      linkCount: listLinksForJourney(handle.db, id).length,
      expected: geometryForFirstPlacement(id, true)
    }))
    expect(targets.map((item) => item.linkCount)).toEqual([1, 3, 2])

    for (const target of targets) {
      service.placeJourneyOnCanvas({ canvasId, journeyId: target.id })
      const { record, group } = expectConsistentPlacement(target.id)
      expect(record.geometry.laneReserve).toBe(60)
      expect(group.height).toBe(target.expected.boxHeight)
      expect(record.geometry.boxHeight).toBe(target.expected.boxHeight)
      expect(record.geometry.boxWidth).toBe(target.expected.boxWidth)
    }
    const bundle = readJourneyGeometryBundle(handle.db, canvasId)
    expect(new Set(bundle.records.map((item) => item.geometry.boxHeight)).size).toBe(1)
    expect(readCanvasArrangeSnapshot(handle.db, canvasId).occupied).toEqual(bundle.occupied)
    for (const record of bundle.records) expectNoOverlap(record.geometry.occupiedRects, obstaclesFor(record.journeyId))
  })

  it('D：已有 Journey 的 occupied 纳入后续首次放置避让，occupied 与快照一致', () => {
    ctx.agentJourneys.addRecordLink({
      journeyId, eventId: eventIds[0], recordId, relationshipType: 'references'
    })
    service.placeJourneyOnCanvas({ canvasId, journeyId })
    const first = expectConsistentPlacement(journeyId)

    const second = createJourney('后续 Journey', 4)
    const secondRecord = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('后续关联记录'))
    ctx.agentJourneys.addRecordLink({
      journeyId: second.journeyId,
      eventId: second.eventIds[0],
      recordId: secondRecord.id,
      relationshipType: 'validates'
    })
    service.placeJourneyOnCanvas({ canvasId, journeyId: second.journeyId })
    const after = expectConsistentPlacement(second.journeyId)
    expect(after.record.geometry.laneReserve).toBe(60)
    expect(after.record.geometry.tray.x).toBeGreaterThanOrEqual(
      first.record.geometry.tray.x + first.record.geometry.tray.width + PLACEMENT.gap
    )
    expectNoOverlap(after.record.geometry.occupiedRects, [
      ...obstaclesFor(second.journeyId),
      ...first.record.geometry.occupiedRects
    ])
    const bundle = readJourneyGeometryBundle(handle.db, canvasId)
    expect(readCanvasArrangeSnapshot(handle.db, canvasId).occupied).toEqual(bundle.occupied)
    expect(fingerprint()).toBe(fingerprint())
  })

  it('E：建立 link 与首次放置均不改动 Event、sequence、业务边、原始 Record 与 link 类型', () => {
    const snapshotDomain = () => ({
      events: handle.db.select().from(agentJourneyEvents)
        .where(eq(agentJourneyEvents.journeyId, journeyId))
        .orderBy(asc(agentJourneyEvents.sequence)).all(),
      edges: handle.db.select().from(agentJourneyEdges)
        .where(eq(agentJourneyEdges.journeyId, journeyId))
        .orderBy(asc(agentJourneyEdges.id)).all(),
      record: handle.db.select().from(records).where(eq(records.id, recordId)).get(),
      links: handle.db.select().from(journeyRecordLinks)
        .where(eq(journeyRecordLinks.journeyId, journeyId))
        .orderBy(asc(journeyRecordLinks.id)).all()
    })
    const before = snapshotDomain()
    const changesBefore = handle.db.select().from(changeLog).all().length

    const created = ctx.agentJourneys.addRecordLink({
      journeyId, eventId: eventIds[2], recordId, relationshipType: 'validates'
    })
    const afterLink = snapshotDomain()
    expect(afterLink.events).toEqual(before.events)
    expect(afterLink.edges).toEqual(before.edges)
    expect(afterLink.record).toEqual(before.record)
    expect(afterLink.links).toHaveLength(before.links.length + 1)
    expect(created.relationshipType).toBe('validates')

    service.placeJourneyOnCanvas({ canvasId, journeyId })
    const afterPlace = snapshotDomain()
    expect(afterPlace.events).toEqual(before.events)
    expect(afterPlace.edges).toEqual(before.edges)
    expect(afterPlace.record).toEqual(before.record)
    expect(afterPlace.links).toEqual(afterLink.links)
    expect(afterPlace.links.find((item) => item.id === created.id)!.relationshipType).toBe('validates')
    expect(handle.db.select().from(changeLog).all().length).toBe(changesBefore)
  })
})
