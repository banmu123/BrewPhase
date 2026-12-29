import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { McpScope, RecordDraft } from '@shared/contracts'
import { intersects } from '@shared/domain/placement'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { canvasNodes, canvasNotes, changeLog } from '../../src/main/database/schema'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import { WorkContextService } from '../../src/main/application/work-context/work-context-service'
import { PersonalDirectionService } from '../../src/main/application/personal-direction/personal-direction-service'
import { AgentJourneyService } from '../../src/main/application/agent-journey/agent-journey-service'
import { RecordService } from '../../src/main/application/records/record-service'
import { CoffeeService } from '../../src/main/application/coffee/coffee-service'
import { McpClientService } from '../../src/main/application/authorization/permission-service'
import { routeBridgeRequest, type RouterContext } from '../../src/main/mcp-bridge/request-router'
import { BRIDGE_PROTOCOL_VERSION, type BridgeResponse } from '../../src/main/mcp-bridge/bridge-contract'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import * as recordsRepo from '../../src/main/database/repositories/records'
import { isApplicationError } from '../../src/main/application/errors'

/**
 * Phase 3 Batch 4：LayoutPlan → 预览 → 确认 → 原子提交 → 会话撤销 全链路。
 * 全部使用真实临时 SQLite；MCP 一致性部分走真实 routeBridgeRequest。
 */
let dir: string
let handle: DatabaseHandle
let service: CanvasService
let ctx: RouterContext
let token: string
let canvasId: string
/** 可注入时钟：TTL 测试确定性地推进时间，不依赖真实 sleep。 */
let clock: { now: number }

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

type NodeRow = typeof canvasNodes.$inferSelect

function nodeRow(id: string): NodeRow {
  return handle.db.select().from(canvasNodes).where(eq(canvasNodes.id, id)).get()!
}

function rectOf(row: NodeRow) {
  return { x: row.positionX, y: row.positionY, width: row.width, height: row.height }
}

function addRecordNode(title: string): { recordId: string; nodeId: string } {
  const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft(title))
  const node = canvasRepo.addNode(handle.db, handle.deviceId, canvasId, record.id)
  return { recordId: record.id, nodeId: node.id }
}

function pin(id: string, x?: number, y?: number): void {
  const before = nodeRow(id)
  canvasRepo.moveNode(handle.db, handle.deviceId, id, x ?? before.positionX, y ?? before.positionY, true)
}

/** 把节点搬到远离默认网格的散乱位置，确保后续布局一定产生真实位移。 */
function scatter(...ids: string[]): void {
  ids.forEach((id, index) => {
    canvasRepo.moveNode(handle.db, handle.deviceId, id, 1200 + index * 420, 800, false)
  })
}

function dbSnapshot(): string {
  return JSON.stringify({
    nodes: handle.db.select().from(canvasNodes).orderBy(canvasNodes.id).all(),
    notes: handle.db.select().from(canvasNotes).orderBy(canvasNotes.id).all(),
    changes: handle.db.select().from(changeLog).all().length
  })
}

function arrangeMcp(params: Record<string, unknown>): BridgeResponse {
  return routeBridgeRequest(ctx, {
    requestId: `b4-${Math.random().toString(36).slice(2)}`,
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    method: 'tools.call',
    tool: 'arrange_canvas_nodes',
    token,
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
  dir = mkdtempSync(join(tmpdir(), 'bp-b4-layout-'))
  handle = openDatabase(join(dir, 'test.db'))
  const events = new ApplicationEvents()
  clock = { now: 1_700_000_000_000 }
  service = new CanvasService(handle.db, handle.deviceId, events, undefined, () => clock.now)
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
  token = ctx.clients.create({ name: 'B4 Agent', scopes: ALL_SCOPES }).token
  canvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '主画布').id
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('LayoutPlan 预览与确认', () => {
  it('没有节点时返回空计划且不写库', () => {
    const before = dbSnapshot()
    const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    expect(summary.plannedCount).toBe(0)
    expect(summary.changedCount).toBe(0)
    expect(summary.planId).toBeTruthy()
    expect(dbSnapshot()).toBe(before)
    const result = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    expect(result.applied).toBe(0)
    expect(dbSnapshot()).toBe(before)
  })

  it('全部节点 pinned 时不写库、跳过数准确', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    pin(a.nodeId, 0, 0)
    pin(b.nodeId, 240, 0)
    const before = dbSnapshot()
    const summary = service.previewCanvasLayout({ canvasId, mode: 'restore' })
    expect(summary.plannedCount).toBe(0)
    expect(summary.skippedPinned).toBe(2)
    expect(summary.canUndo).toBe(false)
    expect(dbSnapshot()).toBe(before)
    const result = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    expect(result.applied).toBe(0)
    expect(dbSnapshot()).toBe(before)
  })

  it('部分 pinned：默认跳过并以其真实矩形避让，不写库直到确认', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const c = addRecordNode('C')
    pin(a.nodeId, 0, 0)
    const before = dbSnapshot()
    const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    expect(dbSnapshot()).toBe(before)
    expect(summary.skippedPinned).toBe(1)
    expect(summary.unpinnedNodeIds).toEqual([])
    expect(summary.plannedCount).toBe(2)
    const result = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    expect(result.applied).toBe(2)
    expect(nodeRow(a.nodeId).positionX).toBe(0)
    expect(nodeRow(a.nodeId).positionY).toBe(0)
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
    expect(intersects(rectOf(nodeRow(b.nodeId)), rectOf(nodeRow(a.nodeId)))).toBe(false)
    expect(intersects(rectOf(nodeRow(c.nodeId)), rectOf(nodeRow(a.nodeId)))).toBe(false)
    expect(intersects(rectOf(nodeRow(b.nodeId)), rectOf(nodeRow(c.nodeId)))).toBe(false)
    expect(result.unpinnedNodeIds).toEqual([])
  })

  it('无变化计划不写库', () => {
    const a = addRecordNode('A')
    canvasRepo.moveNode(handle.db, handle.deviceId, a.nodeId, 0, 0, false)
    const before = dbSnapshot()
    const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    expect(summary.changedCount).toBe(0)
    const result = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    expect(result.applied).toBe(0)
    expect(dbSnapshot()).toBe(before)
  })

  it('取消预览不产生任何数据库写入', () => {
    addRecordNode('A')
    addRecordNode('B')
    const before = dbSnapshot()
    service.previewCanvasLayout({ canvasId, mode: 'restore' })
    expect(dbSnapshot()).toBe(before)
  })

  it('预览后节点被手动拖动：旧计划拒绝且零写入', () => {
    addRecordNode('A')
    const b = addRecordNode('B')
    const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    pin(b.nodeId, 1234, 5678)
    const afterDrag = dbSnapshot()
    expectStale(() => service.applyCanvasLayout({ canvasId, planId: summary.planId! }), 'STALE_PLAN')
    expect(dbSnapshot()).toBe(afterDrag)
  })

  it('确认同一 planId 两次：第二次被拒绝', () => {
    addRecordNode('A')
    addRecordNode('B')
    const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    const after = dbSnapshot()
    expectStale(() => service.applyCanvasLayout({ canvasId, planId: summary.planId! }), 'PLAN_EXPIRED')
    expect(dbSnapshot()).toBe(after)
  })

  it('静态障碍变化（便签移动）使旧计划过期', () => {
    addRecordNode('A')
    addRecordNode('B')
    const note = canvasRepo.createNote(handle.db, handle.deviceId, {
      canvasId, positionX: 900, positionY: 900, title: 'note', body: ''
    })
    const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    canvasRepo.updateNote(handle.db, handle.deviceId, { ...note, positionX: 910 })
    const after = dbSnapshot()
    expectStale(() => service.applyCanvasLayout({ canvasId, planId: summary.planId! }), 'STALE_PLAN')
    expect(dbSnapshot()).toBe(after)
  })

  it('写入中途发生 CAS 失败 / SQL 错误时整批回滚', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    scatter(a.nodeId, b.nodeId)
    const beforeA = rectOf(nodeRow(a.nodeId))
    const beforeB = rectOf(nodeRow(b.nodeId))
    const summary = service.previewCanvasLayout({ canvasId, mode: 'restore' })
    const changesBefore = handle.db.select().from(changeLog).all().length
    handle.sqlite.exec(
      `create trigger b4_mid_fail after update of position_x on canvas_nodes ` +
      `when new.id = '${a.nodeId}' begin select raise(abort, 'forced failure'); end;`
    )
    try {
      expectStale(() => service.applyCanvasLayout({ canvasId, planId: summary.planId! }), 'STALE_PLAN')
      expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
      expect(rectOf(nodeRow(b.nodeId))).toEqual(beforeB)
      expect(handle.db.select().from(changeLog).all().length).toBe(changesBefore)
    } finally {
      handle.sqlite.exec('drop trigger b4_mid_fail;')
    }
  })
})

describe('二次确认与解除固定授权', () => {
  it('overridePinned=true 时解除固定并返回准确的 unpinned_node_ids', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    pin(a.nodeId, 0, 0)
    const summary = service.previewCanvasLayout({ canvasId, mode: 'restore', overridePinned: true })
    expect(summary.skippedPinned).toBe(0)
    expect(summary.unpinnedNodeIds).toEqual([a.nodeId])
    const result = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    expect(result.unpinnedNodeIds).toEqual([a.nodeId])
    expect(nodeRow(a.nodeId).isPositionManual).toBe(false)
    expect(nodeRow(b.nodeId).isPositionManual).toBe(false)
  })

  it('解除固定授权且目标坐标未变时仍清除 manual 并可撤销', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    pin(a.nodeId, 0, 0)
    pin(b.nodeId, 236, 0)
    const beforeA = rectOf(nodeRow(a.nodeId))
    const beforeB = rectOf(nodeRow(b.nodeId))
    const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy', overridePinned: true })
    const result = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    expect(result.unpinnedNodeIds.sort()).toEqual([a.nodeId, b.nodeId].sort())
    expect(nodeRow(a.nodeId).isPositionManual).toBe(false)
    expect(nodeRow(b.nodeId).isPositionManual).toBe(false)
    const undone = service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    expect(undone.undone).toBe(2)
    expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
    expect(rectOf(nodeRow(b.nodeId))).toEqual(beforeB)
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
    expect(nodeRow(b.nodeId).isPositionManual).toBe(true)
  })
})

describe('会话内一步撤销', () => {
  it('恢复原坐标与原 manual 状态，且防止重复点击', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    scatter(a.nodeId, b.nodeId)
    const beforeA = rectOf(nodeRow(a.nodeId))
    const beforeB = rectOf(nodeRow(b.nodeId))
    const summary = service.previewCanvasLayout({ canvasId, mode: 'restore' })
    const result = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    expect(result.canUndo).toBe(true)
    expect(service.getCanvasLayoutStatus(canvasId).canUndo).toBe(true)
    const undoResult = service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    expect(undoResult.undone).toBe(result.applied)
    expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
    expect(rectOf(nodeRow(b.nodeId))).toEqual(beforeB)
    expect(nodeRow(a.nodeId).isPositionManual).toBe(false)
    expect(service.getCanvasLayoutStatus(canvasId).canUndo).toBe(false)
    expectStale(() => service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! }), 'STALE_UNDO')
  })

  it('撤销前目标节点被用户手动修改：整批拒绝且不覆盖后续操作', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    scatter(a.nodeId, b.nodeId)
    const summary = service.previewCanvasLayout({ canvasId, mode: 'restore' })
    const result = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    pin(a.nodeId, 9999, 8888)
    const afterUser = dbSnapshot()
    expectStale(() => service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! }), 'STALE_UNDO')
    expect(dbSnapshot()).toBe(afterUser)
    expect(service.getCanvasLayoutStatus(canvasId).canUndo).toBe(false)
  })

  it('撤销前静态障碍发生变化：整批拒绝且零写入', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    scatter(a.nodeId, b.nodeId)
    const note = canvasRepo.createNote(handle.db, handle.deviceId, {
      canvasId, positionX: 900, positionY: 900, title: 'note', body: ''
    })
    const summary = service.previewCanvasLayout({ canvasId, mode: 'restore' })
    const result = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    canvasRepo.updateNote(handle.db, handle.deviceId, { ...note, positionY: 950 })
    const after = dbSnapshot()
    expectStale(() => service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! }), 'STALE_UNDO')
    expect(dbSnapshot()).toBe(after)
  })

  it('撤销中途发生失败时整批回滚', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    scatter(a.nodeId, b.nodeId)
    const summary = service.previewCanvasLayout({ canvasId, mode: 'restore' })
    const result = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    const afterApply = dbSnapshot()
    handle.sqlite.exec(
      `create trigger b4_undo_fail after update of position_x on canvas_nodes ` +
      `when new.id = '${a.nodeId}' begin select raise(abort, 'forced failure'); end;`
    )
    try {
      expectStale(() => service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! }), 'STALE_UNDO')
      expect(dbSnapshot()).toBe(afterApply)
    } finally {
      handle.sqlite.exec('drop trigger b4_undo_fail;')
    }
  })

  it('撤销成功后可以重新生成并执行新的 LayoutPlan', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    scatter(a.nodeId, b.nodeId)
    const first = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    const applied = service.applyCanvasLayout({ canvasId, planId: first.planId! })
    service.undoCanvasLayout({ canvasId, undoToken: applied.undoToken! })
    const second = service.previewCanvasLayout({ canvasId, mode: 'restore' })
    expect(second.planId).toBeTruthy()
    expect(second.planId).not.toBe(first.planId)
    const reapplied = service.applyCanvasLayout({ canvasId, planId: second.planId! })
    expect(reapplied.applied).toBeGreaterThan(0)
    expect(reapplied.canUndo).toBe(true)
  })
})

describe('MCP / UI 一致性与跨入口状态', () => {
  it('相同初始状态：UI 与 MCP 共享 pinned 跳过与静态矩形避让语义', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const c = addRecordNode('C')
    pin(a.nodeId, 0, 0)
    const pinnedRect = rectOf(nodeRow(a.nodeId))
    const uiSummary = service.previewCanvasLayout({ canvasId, mode: 'restore' })
    expect(uiSummary.skippedPinned).toBe(1)
    const uiResult = service.applyCanvasLayout({ canvasId, planId: uiSummary.planId! })
    expect(uiResult.unpinnedNodeIds).toEqual([])
    expect(intersects(rectOf(nodeRow(b.nodeId)), pinnedRect)).toBe(false)
    expect(intersects(rectOf(nodeRow(c.nodeId)), pinnedRect)).toBe(false)
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)

    const response = arrangeMcp({
      canvas_id: canvasId,
      groups: [{ label: 'g', record_ids: [a.recordId, b.recordId, c.recordId] }]
    })
    expect(response.success).toBe(true)
    if (response.success) {
      const data = response.data as { skipped_pinned: number; unpinned_node_ids: string[] }
      expect(data.skipped_pinned).toBe(1)
      expect(data.unpinned_node_ids).toEqual([])
    }
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
    expect(intersects(rectOf(nodeRow(b.nodeId)), pinnedRect)).toBe(false)
  })

  it('MCP 解除固定后 UI 正确反映状态；UI 显式解除并撤销恢复 manual 后 MCP 默认跳过该节点', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    pin(a.nodeId, 0, 0)
    scatter(b.nodeId)
    const defaultMcp = arrangeMcp({
      canvas_id: canvasId,
      groups: [{ label: 'g', record_ids: [a.recordId, b.recordId] }]
    })
    expect(defaultMcp.success).toBe(true)
    if (defaultMcp.success) {
      expect((defaultMcp.data as { skipped_pinned: number }).skipped_pinned).toBe(1)
    }
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
    expect(service.previewCanvasLayout({ canvasId, mode: 'restore' }).skippedPinned).toBe(1)

    const uiOverride = service.previewCanvasLayout({
      canvasId, mode: 'restore', overridePinned: true
    })
    expect(uiOverride.unpinnedNodeIds).toEqual([a.nodeId])
    const uiResult = service.applyCanvasLayout({ canvasId, planId: uiOverride.planId! })
    expect(uiResult.unpinnedNodeIds).toEqual([a.nodeId])
    expect(nodeRow(a.nodeId).isPositionManual).toBe(false)
    expect(service.previewCanvasLayout({ canvasId, mode: 'restore' }).skippedPinned).toBe(0)

    service.undoCanvasLayout({ canvasId, undoToken: uiResult.undoToken! })
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)

    const mcpAfterUndo = arrangeMcp({
      canvas_id: canvasId,
      groups: [{ label: 'g', record_ids: [a.recordId, b.recordId] }]
    })
    expect(mcpAfterUndo.success).toBe(true)
    if (mcpAfterUndo.success) {
      expect((mcpAfterUndo.data as { skipped_pinned: number }).skipped_pinned).toBe(1)
    }
  })

  it('重新读取画布数据后手动固定状态不丢失', () => {
    const a = addRecordNode('A')
    pin(a.nodeId, 42, 84)
    const reloaded = canvasRepo.listNodes(handle.db, canvasId)
    expect(reloaded.find((node) => node.id === a.nodeId)?.isPositionManual).toBe(true)
    expect(nodeRow(a.nodeId).positionX).toBe(42)
    expect(nodeRow(a.nodeId).positionY).toBe(84)
  })
})

describe('Batch 4.1：Undo Token 生命周期恢复与画布隔离', () => {
  it('HUD 卸载重挂载后 layoutStatus 恢复相同有效 Undo Token 并可撤销', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    scatter(a.nodeId, b.nodeId)
    const beforeA = rectOf(nodeRow(a.nodeId))
    const beforeB = rectOf(nodeRow(b.nodeId))
    const summary = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    const applied = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
    expect(applied.undoToken).toBeTruthy()

    // 模拟 CanvasLayoutHud 卸载：本地 token 清空，重新挂载只查询 layoutStatus。
    const status = service.getCanvasLayoutStatus(canvasId)
    // Batch 5.7.3.2：契约增量 canRedo / redoToken；did 阶段 redoToken 必须为 null
    expect(Object.keys(status).sort()).toEqual(['canRedo', 'canUndo', 'pendingPlan', 'redoToken', 'undoToken'])
    expect(status.canRedo).toBe(false)
    expect(status.redoToken).toBeNull()
    expect(status.canUndo).toBe(true)
    expect(status.undoToken).toBe(applied.undoToken)
    expect(JSON.stringify(status)).not.toContain('expectedWidth')

    const undone = service.undoCanvasLayout({ canvasId, undoToken: status.undoToken! })
    expect(undone.undone).toBe(applied.applied)
    expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
    expect(rectOf(nodeRow(b.nodeId))).toEqual(beforeB)
    expect(service.getCanvasLayoutStatus(canvasId).canUndo).toBe(false)
  })

  it('Canvas A / B 切换后 Undo 记录互不干扰且禁止跨画布 token', () => {
    const canvasB = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布 B').id
    const addNodeOn = (targetCanvas: string, title: string): string => {
      const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft(title))
      return canvasRepo.addNode(handle.db, handle.deviceId, targetCanvas, record.id).id
    }
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const c = addNodeOn(canvasB, 'C')
    const d = addNodeOn(canvasB, 'D')
    scatter(a.nodeId, b.nodeId, c, d)
    const initialA = rectOf(nodeRow(a.nodeId))
    const initialC = rectOf(nodeRow(c))
    const initialD = rectOf(nodeRow(d))

    const summaryA = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    const appliedA = service.applyCanvasLayout({ canvasId, planId: summaryA.planId! })
    const statusA = service.getCanvasLayoutStatus(canvasId)
    const summaryB = service.previewCanvasLayout({ canvasId: canvasB, mode: 'tidy' })
    const appliedB = service.applyCanvasLayout({ canvasId: canvasB, planId: summaryB.planId! })
    expect(appliedB.applied).toBeGreaterThan(0)
    const afterB = rectOf(nodeRow(d))

    expect(service.getCanvasLayoutStatus(canvasId).undoToken).toBe(appliedA.undoToken)
    expect(service.getCanvasLayoutStatus(canvasB).undoToken).toBe(appliedB.undoToken)
    expectStale(() => service.undoCanvasLayout({ canvasId, undoToken: appliedB.undoToken! }), 'STALE_UNDO')
    expectStale(() => service.undoCanvasLayout({ canvasId: canvasB, undoToken: appliedA.undoToken! }), 'STALE_UNDO')

    const undoneA = service.undoCanvasLayout({ canvasId, undoToken: statusA.undoToken! })
    expect(undoneA.undone).toBe(appliedA.applied)
    expect(rectOf(nodeRow(a.nodeId))).toEqual(initialA)
    expect(rectOf(nodeRow(c))).toEqual(initialC)
    expect(rectOf(nodeRow(d))).toEqual(afterB)
    expect(service.getCanvasLayoutStatus(canvasB).canUndo).toBe(true)
    service.undoCanvasLayout({ canvasId: canvasB, undoToken: appliedB.undoToken! })
    expect(rectOf(nodeRow(c))).toEqual(initialC)
    expect(rectOf(nodeRow(d))).toEqual(initialD)
  })

  it('无变化计划保留此前有效 Undo Token 且不写库', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    scatter(a.nodeId, b.nodeId)
    const beforeA = rectOf(nodeRow(a.nodeId))
    const first = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    const applied = service.applyCanvasLayout({ canvasId, planId: first.planId! })
    const snapshotAfterArrange = dbSnapshot()

    const second = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    expect(second.changedCount).toBe(0)
    const noChange = service.applyCanvasLayout({ canvasId, planId: second.planId! })
    expect(noChange.applied).toBe(0)
    expect(noChange.canUndo).toBe(true)
    expect(noChange.undoToken).toBe(applied.undoToken)
    expect(service.getCanvasLayoutStatus(canvasId).undoToken).toBe(applied.undoToken)
    expect(dbSnapshot()).toBe(snapshotAfterArrange)

    service.undoCanvasLayout({ canvasId, undoToken: noChange.undoToken! })
    expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
  })
})

describe('Batch 4.1：Undo 历史宽高 CAS', () => {
  it.each(['width', 'height'] as const)(
    '整理后修改节点 %s：Undo 整批拒绝且零部分写入',
    (field) => {
      const a = addRecordNode('A')
      const b = addRecordNode('B')
      scatter(a.nodeId, b.nodeId)
      const summary = service.previewCanvasLayout({ canvasId, mode: 'restore' })
      const applied = service.applyCanvasLayout({ canvasId, planId: summary.planId! })
      expect(applied.applied).toBeGreaterThan(0)
      const originalSize = nodeRow(a.nodeId)[field]
      handle.db
        .update(canvasNodes)
        .set({ [field]: originalSize + 10 })
        .where(eq(canvasNodes.id, a.nodeId))
        .run()
      const afterUser = dbSnapshot()

      expectStale(() => service.undoCanvasLayout({ canvasId, undoToken: applied.undoToken! }), 'STALE_UNDO')
      expect(dbSnapshot()).toBe(afterUser)
      expect(nodeRow(a.nodeId)[field]).toBe(originalSize + 10)
      expect(service.getCanvasLayoutStatus(canvasId).canUndo).toBe(false)
    }
  )
})

describe('Batch 4.1：120 秒 TTL 与计划取消', () => {
  it('TTL 内可执行；达到 120000ms / 120001ms 过期且不影响已有 Undo', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    scatter(a.nodeId, b.nodeId)
    const within = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    clock.now += 119_999
    expect(service.getCanvasLayoutStatus(canvasId).pendingPlan).toBe(true)
    const applied = service.applyCanvasLayout({ canvasId, planId: within.planId! })
    expect(applied.applied).toBeGreaterThan(0)
    const undoToken = service.getCanvasLayoutStatus(canvasId).undoToken
    expect(undoToken).toBe(applied.undoToken)

    for (const elapsed of [120_000, 120_001]) {
      scatter(a.nodeId, b.nodeId)
      const expired = service.previewCanvasLayout({ canvasId, mode: 'restore' })
      clock.now += elapsed
      expect(service.getCanvasLayoutStatus(canvasId).pendingPlan).toBe(false)
      const before = dbSnapshot()
      expectStale(() => service.applyCanvasLayout({ canvasId, planId: expired.planId! }), 'PLAN_EXPIRED')
      expect(dbSnapshot()).toBe(before)
      expect(service.getCanvasLayoutStatus(canvasId).undoToken).toBe(undoToken)
    }
  })

  it('取消待确认计划后旧 planId 无法提交，重复取消幂等且不影响 Undo', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    scatter(a.nodeId, b.nodeId)
    const first = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    const applied = service.applyCanvasLayout({ canvasId, planId: first.planId! })
    scatter(a.nodeId, b.nodeId)
    const second = service.previewCanvasLayout({ canvasId, mode: 'restore' })
    const before = dbSnapshot()

    expect(service.cancelCanvasLayoutPlan({ canvasId, planId: second.planId! })).toEqual({
      cancelled: true,
      canUndo: true,
      undoToken: applied.undoToken
    })
    expect(service.cancelCanvasLayoutPlan({ canvasId, planId: second.planId! })).toEqual({
      cancelled: false,
      canUndo: true,
      undoToken: applied.undoToken
    })
    expect(service.getCanvasLayoutStatus(canvasId).pendingPlan).toBe(false)
    expectStale(() => service.applyCanvasLayout({ canvasId, planId: second.planId! }), 'PLAN_EXPIRED')
    expect(dbSnapshot()).toBe(before)
    expect(service.getCanvasLayoutStatus(canvasId).undoToken).toBe(applied.undoToken)
  })
})
