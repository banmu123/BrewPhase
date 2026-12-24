import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { McpScope } from '@shared/contracts/mcp'
import type { RecordDraft } from '@shared/contracts'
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

/**
 * Phase 3 Batch 3 / C4：MCP Arrange 的手动固定语义。
 *
 * 全部用例使用真实临时 SQLite 文件；MCP 端到端部分走真实 `routeBridgeRequest`
 * （Zod 校验 → executeTool → handler → CanvasService → Repository → SQLite）。
 */
let dir: string
let handle: DatabaseHandle
let ctx: RouterContext
let token: string
let canvasId: string

const ALL_SCOPES: McpScope[] = [
  'records:read',
  'records:create',
  'records:update',
  'tags:read',
  'tags:create',
  'coffee:read',
  'canvas:read',
  'canvas:write'
]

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
  canvasRepo.moveNode(
    handle.db,
    handle.deviceId,
    id,
    x ?? before.positionX,
    y ?? before.positionY,
    true
  )
}

function arrange(params: Record<string, unknown>): BridgeResponse {
  return routeBridgeRequest(ctx, {
    requestId: `c4-${Math.random().toString(36).slice(2)}`,
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    method: 'tools.call',
    tool: 'arrange_canvas_nodes',
    token,
    params
  })
}

function arrangeData(response: BridgeResponse): {
  moved: number
  nodes: Array<{ node_id: string; position_x: number; position_y: number }>
  skipped_pinned: number
  unpinned_node_ids: string[]
} {
  expect(response.success).toBe(true)
  if (!response.success) throw new Error(response.error?.message ?? 'failed')
  return response.data as ReturnType<typeof arrangeData>
}

function groupOf(...record_ids: string[]) {
  return { label: '主题', record_ids }
}

function changeLogCount(): number {
  return handle.db.select().from(changeLog).all().length
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-c4-pinned-'))
  handle = openDatabase(join(dir, 'test.db'))
  const events = new ApplicationEvents()
  ctx = {
    db: handle.db,
    clients: new McpClientService(handle.db),
    records: new RecordService(handle.db, handle.deviceId, events, () => undefined),
    coffee: new CoffeeService(handle.db),
    canvas: new CanvasService(handle.db, handle.deviceId, events),
    workContexts: new WorkContextService(handle.db, events),
    personalDirection: new PersonalDirectionService(handle.db, events),
    agentJourneys: new AgentJourneyService(handle.db, events)
  }
  token = ctx.clients.create({ name: 'C4 Agent', scopes: ALL_SCOPES }).token
  canvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '主画布').id
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('默认保护与静态矩形避让', () => {
  it('无 pinned 节点：skipped_pinned=0、unpinned_node_ids=[]，行为与既有契约一致', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const data = arrangeData(arrange({ canvas_id: canvasId, groups: [groupOf(a.recordId, b.recordId)] }))
    expect(data.moved).toBe(2)
    expect(data.skipped_pinned).toBe(0)
    expect(data.unpinned_node_ids).toEqual([])
    expect(nodeRow(a.nodeId).isPositionManual).toBe(false)
    expect(nodeRow(b.nodeId).isPositionManual).toBe(false)
  })

  it('一个 pinned 节点：坐标与 manual 不变，计入 skipped_pinned，自动节点避开其真实矩形', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const c = addRecordNode('C')
    const d = addRecordNode('D')
    const beforeA = rectOf(nodeRow(a.nodeId))
    pin(a.nodeId, 0, 0)

    const data = arrangeData(
      arrange({ canvas_id: canvasId, groups: [groupOf(a.recordId, b.recordId, c.recordId, d.recordId)] })
    )
    expect(data.skipped_pinned).toBe(1)
    expect(data.unpinned_node_ids).toEqual([])
    expect(data.nodes.map((item) => item.node_id)).not.toContain(a.nodeId)
    expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
    // B/C/D 均为自动节点且互不重叠，也不侵入 A
    for (const id of [b.nodeId, c.nodeId, d.nodeId]) {
      expect(nodeRow(id).isPositionManual).toBe(false)
      expect(intersects(rectOf(nodeRow(id)), rectOf(nodeRow(a.nodeId)))).toBe(false)
    }
    for (const [i, left] of [b.nodeId, c.nodeId, d.nodeId].entries()) {
      for (const right of [b.nodeId, c.nodeId, d.nodeId].slice(i + 1)) {
        expect(intersects(rectOf(nodeRow(left)), rectOf(nodeRow(right)))).toBe(false)
      }
    }
  })

  it('全部节点 pinned：零写入、skipped_pinned=全部成员、manual 保持 1', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const beforeA = rectOf(nodeRow(a.nodeId))
    const beforeB = rectOf(nodeRow(b.nodeId))
    pin(a.nodeId)
    pin(b.nodeId)
    const changesBefore = changeLogCount()

    const data = arrangeData(
      arrange({ canvas_id: canvasId, groups: [groupOf(a.recordId, b.recordId)] })
    )
    expect(data.moved).toBe(0)
    expect(data.nodes).toEqual([])
    expect(data.skipped_pinned).toBe(2)
    expect(data.unpinned_node_ids).toEqual([])
    expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
    expect(rectOf(nodeRow(b.nodeId))).toEqual(beforeB)
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
    expect(nodeRow(b.nodeId).isPositionManual).toBe(true)
    expect(changeLogCount()).toBe(changesBefore)
  })

  it('多个不同宽高的 pinned 矩形（含中心与相邻）：自动节点避开所有静态矩形', () => {
    const p1 = addRecordNode('P1')
    const p2 = addRecordNode('P2')
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    canvasRepo.resizeNode(handle.db, handle.deviceId, p1.nodeId, 320, 260)
    canvasRepo.resizeNode(handle.db, handle.deviceId, p2.nodeId, 280, 200)
    canvasRepo.moveNode(handle.db, handle.deviceId, p1.nodeId, 0, 0, true)
    canvasRepo.moveNode(handle.db, handle.deviceId, p2.nodeId, 330, 0, true)
    const staticRects = [rectOf(nodeRow(p1.nodeId)), rectOf(nodeRow(p2.nodeId))]

    const data = arrangeData(
      arrange({ canvas_id: canvasId, groups: [groupOf(p1.recordId, p2.recordId, a.recordId, b.recordId)] })
    )
    expect(data.skipped_pinned).toBe(2)
    expect(data.nodes.map((item) => item.node_id).sort()).toEqual([a.nodeId, b.nodeId].sort())
    for (const id of [a.nodeId, b.nodeId]) {
      expect(staticRects.some((rect) => intersects(rectOf(nodeRow(id)), rect))).toBe(false)
    }
    expect(intersects(rectOf(nodeRow(a.nodeId)), rectOf(nodeRow(b.nodeId)))).toBe(false)
  })

  it('pinned 原本相互重叠：不修改它们，自动节点仍避开现存占用区域', () => {
    const p1 = addRecordNode('P1')
    const p2 = addRecordNode('P2')
    const a = addRecordNode('A')
    canvasRepo.moveNode(handle.db, handle.deviceId, p1.nodeId, 100, 100, true)
    canvasRepo.moveNode(handle.db, handle.deviceId, p2.nodeId, 120, 120, true)
    const beforeP1 = rectOf(nodeRow(p1.nodeId))
    const beforeP2 = rectOf(nodeRow(p2.nodeId))

    const data = arrangeData(
      arrange({ canvas_id: canvasId, groups: [groupOf(p1.recordId, p2.recordId, a.recordId)] })
    )
    expect(data.skipped_pinned).toBe(2)
    expect(rectOf(nodeRow(p1.nodeId))).toEqual(beforeP1)
    expect(rectOf(nodeRow(p2.nodeId))).toEqual(beforeP2)
    expect(nodeRow(p1.nodeId).isPositionManual).toBe(true)
    expect(nodeRow(p2.nodeId).isPositionManual).toBe(true)
    expect(intersects(rectOf(nodeRow(a.nodeId)), beforeP1)).toBe(false)
    expect(intersects(rectOf(nodeRow(a.nodeId)), beforeP2)).toBe(false)
  })

  it('pinned 与便签同时作为静态占用：自动节点避开两者', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    canvasRepo.moveNode(handle.db, handle.deviceId, a.nodeId, 0, 0, true)
    const note = canvasRepo.createNote(handle.db, handle.deviceId, {
      canvasId,
      positionX: 260,
      positionY: 0,
      title: '便签',
      body: '正文'
    })
    const noteRow = handle.db.select().from(canvasNotes).where(eq(canvasNotes.id, note.id)).get()!

    const data = arrangeData(arrange({ canvas_id: canvasId, groups: [groupOf(a.recordId, b.recordId)] }))
    expect(data.skipped_pinned).toBe(1)
    expect(intersects(rectOf(nodeRow(b.nodeId)), rectOf(nodeRow(a.nodeId)))).toBe(false)
    expect(intersects(rectOf(nodeRow(b.nodeId)), {
      x: noteRow.positionX, y: noteRow.positionY, width: noteRow.width, height: noteRow.height
    })).toBe(false)
  })
})

describe('显式 override_pinned 与审计字段', () => {
  it('override_pinned 缺省与 false 等价：均不解除固定', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    pin(a.nodeId)
    const beforeA = rectOf(nodeRow(a.nodeId))

    const omitted = arrangeData(arrange({ canvas_id: canvasId, groups: [groupOf(a.recordId, b.recordId)] }))
    const explicitFalse = arrangeData(
      arrange({ canvas_id: canvasId, groups: [groupOf(a.recordId, b.recordId)], override_pinned: false })
    )
    expect(omitted.skipped_pinned).toBe(1)
    expect(explicitFalse.skipped_pinned).toBe(1)
    expect(omitted.unpinned_node_ids).toEqual([])
    expect(explicitFalse.unpinned_node_ids).toEqual([])
    expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
  })

  it('override_pinned=true：固定节点参与布局并解除固定，unpinned_node_ids 仅含实际变更者', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const c = addRecordNode('C')
    pin(a.nodeId, 0, 0)
    pin(b.nodeId, 500, 500)
    const beforeA = rectOf(nodeRow(a.nodeId))

    const data = arrangeData(
      arrange({ canvas_id: canvasId, groups: [groupOf(a.recordId, b.recordId, c.recordId)], override_pinned: true })
    )
    expect(data.skipped_pinned).toBe(0)
    expect(data.unpinned_node_ids.sort()).toEqual([a.nodeId, b.nodeId].sort())
    expect(data.nodes.map((item) => item.node_id).sort()).toEqual([a.nodeId, b.nodeId, c.nodeId].sort())
    expect(nodeRow(a.nodeId).isPositionManual).toBe(false)
    expect(nodeRow(b.nodeId).isPositionManual).toBe(false)
    expect(nodeRow(c.nodeId).isPositionManual).toBe(false)
    expect(data.nodes.find((item) => item.node_id === a.nodeId)).toEqual({
      node_id: a.nodeId,
      position_x: nodeRow(a.nodeId).positionX,
      position_y: nodeRow(a.nodeId).positionY
    })
    expect(beforeA.x).toBe(0)
  })

  it('override_pinned=true 且仅部分 pinned：原本未固定节点不进入 unpinned_node_ids', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const c = addRecordNode('C')
    pin(a.nodeId)

    const data = arrangeData(
      arrange({ canvas_id: canvasId, groups: [groupOf(a.recordId, b.recordId, c.recordId)], override_pinned: true })
    )
    expect(data.unpinned_node_ids).toEqual([a.nodeId])
  })

  it('override 成功后重复调用：unpinned_node_ids 为空且坐标确定性不抖动', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    pin(a.nodeId)
    const params = { canvas_id: canvasId, groups: [groupOf(a.recordId, b.recordId)], override_pinned: true }
    const first = arrangeData(arrange(params))
    expect(first.unpinned_node_ids).toEqual([a.nodeId])
    const second = arrangeData(arrange(params))
    expect(second.unpinned_node_ids).toEqual([])
    expect(second.nodes).toEqual(first.nodes)
  })

  it('布局校验失败：返回 VALIDATION_ERROR，不解除固定、零写入', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    pin(a.nodeId)
    canvasRepo.resizeNode(handle.db, handle.deviceId, b.nodeId, 0, 100)
    const beforeA = rectOf(nodeRow(a.nodeId))
    const changesBefore = changeLogCount()
    const response = arrange({
      canvas_id: canvasId,
      groups: [groupOf(a.recordId, b.recordId)],
      override_pinned: true
    })
    expect(response.success).toBe(false)
    if (!response.success) {
      expect(response.error!.code).toBe('VALIDATION_ERROR')
      expect(response.error!.message).toContain('layout')
    }
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
    expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
    expect(changeLogCount()).toBe(changesBefore)
  })
})

describe('CAS、静态障碍复核与事务原子性', () => {
  function staleUpdates(ids: readonly string[]) {
    return ids.map((id, index) => {
      const row = nodeRow(id)
      return {
        id,
        positionX: 1000 + index * 300,
        positionY: 1000,
        expectedPositionX: row.positionX,
        expectedPositionY: row.positionY,
        expectedIsPositionManual: row.isPositionManual,
        expectedWidth: row.width,
        expectedHeight: row.height
      }
    })
  }

  it('规划后目标坐标变化：CAS 拒绝且整批零写入', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const ids = [a.nodeId, b.nodeId]
    const fingerprint = canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [])
    const updates = staleUpdates(ids)
    const other = openDatabase(join(dir, 'test.db'))
    try {
      canvasRepo.moveNode(other.db, other.deviceId, a.nodeId, nodeRow(a.nodeId).positionX + 777, nodeRow(a.nodeId).positionY + 777, true)
      const changesBefore = changeLogCount()
      expect(() => canvasRepo.moveNodes(handle.db, handle.deviceId, canvasId, updates, fingerprint))
        .toThrow('canvas node position changed')
      expect(changeLogCount()).toBe(changesBefore)
    } finally {
      other.close()
    }
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
    expect(nodeRow(b.nodeId).positionX).toBe(updates[1].expectedPositionX)
  })

  it('规划后目标 manual 变为 1：默认模式 manual CAS 拒绝，不覆盖用户固定', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const ids = [a.nodeId, b.nodeId]
    const fingerprint = canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [])
    const updates = staleUpdates(ids)
    const other = openDatabase(join(dir, 'test.db'))
    try {
      const before = nodeRow(a.nodeId)
      canvasRepo.moveNode(other.db, other.deviceId, a.nodeId, before.positionX, before.positionY, true)
      const changesBefore = changeLogCount()
      expect(() => canvasRepo.moveNodes(handle.db, handle.deviceId, canvasId, updates, fingerprint))
        .toThrow('canvas node manual state changed')
      expect(changeLogCount()).toBe(changesBefore)
    } finally {
      other.close()
    }
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
    expect(nodeRow(b.nodeId).positionX).toBe(updates[1].expectedPositionX)
  })

  it('规划后目标宽高变化：宽高 CAS 拒绝，零写入', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const ids = [a.nodeId, b.nodeId]
    const fingerprint = canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [])
    const updates = staleUpdates(ids)
    canvasRepo.resizeNode(handle.db, handle.deviceId, a.nodeId, 999, 888)
    const changesBefore = changeLogCount()
    expect(() => canvasRepo.moveNodes(handle.db, handle.deviceId, canvasId, updates, fingerprint))
      .toThrow('canvas node width changed')
    expect(nodeRow(a.nodeId).width).toBe(999)
    expect(nodeRow(b.nodeId).positionX).toBe(updates[1].expectedPositionX)
    expect(changeLogCount()).toBe(changesBefore)
  })

  it('MCP 事务中途发生并发写入：返回 STALE_RECORD 且整批回滚（含 change_log）', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const c = addRecordNode('C')
    const beforeA = rectOf(nodeRow(a.nodeId))
    const beforeB = rectOf(nodeRow(b.nodeId))
    const beforeC = rectOf(nodeRow(c.nodeId))
    const changesBefore = changeLogCount()
    // 真实 SQLite 触发器：A 被写入的瞬间把 B 固定，模拟「Arrange 期间用户固定节点」
    handle.sqlite.exec(
      `create trigger c4_pin_b_mid_arrange after update of position_x on canvas_nodes ` +
      `when new.id = '${a.nodeId}' begin ` +
      `update canvas_nodes set is_position_manual = 1 where id = '${b.nodeId}'; end;`
    )
    try {
      const response = arrange({ canvas_id: canvasId, groups: [groupOf(a.recordId, b.recordId, c.recordId)] })
      expect(response.success).toBe(false)
      if (!response.success) {
        expect(response.error!.code).toBe('STALE_RECORD')
        expect(response.error!.message).toContain('canvas arrange rejected')
        expect(response.error!.message).not.toContain('SQLITE_CONSTRAINT')
      }
      expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
      expect(rectOf(nodeRow(b.nodeId))).toEqual(beforeB)
      expect(rectOf(nodeRow(c.nodeId))).toEqual(beforeC)
      expect(nodeRow(a.nodeId).isPositionManual).toBe(false)
      expect(nodeRow(b.nodeId).isPositionManual).toBe(false)
      expect(nodeRow(c.nodeId).isPositionManual).toBe(false)
      expect(changeLogCount()).toBe(changesBefore)
    } finally {
      handle.sqlite.exec('drop trigger c4_pin_b_mid_arrange;')
    }
  })

  it('pinned 障碍节点在规划后移动：静态快照复核拒绝且零写入', () => {
    const p = addRecordNode('P')
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    pin(p.nodeId, 0, 0)
    // 预演一次使基线稳定
    ctx.canvas.arrangeNodesForMcp({
      canvasId,
      groups: [{ label: '主题', recordIds: [p.recordId, a.recordId, b.recordId] }]
    })
    const beforeP = rectOf(nodeRow(p.nodeId))
    const beforeA = rectOf(nodeRow(a.nodeId))
    const beforeB = rectOf(nodeRow(b.nodeId))
    const expectedOccupied = canvasRepo.canvasArrangeOccupiedFingerprint(
      handle.db,
      canvasId,
      [a.nodeId, b.nodeId]
    )
    // 模拟只读快照已取、事务提交前用户拖动 pinned 障碍（用另一个连接模拟并发）
    const other = openDatabase(join(dir, 'test.db'))
    try {
      canvasRepo.moveNode(other.db, other.deviceId, p.nodeId, beforeP.x + 900, beforeP.y + 900, true)
      const changesBefore = changeLogCount()
      expect(() =>
        canvasRepo.moveNodes(
          handle.db,
          handle.deviceId,
          canvasId,
          [
            {
              id: a.nodeId,
              positionX: 10,
              positionY: 10,
              expectedPositionX: beforeA.x,
              expectedPositionY: beforeA.y,
              expectedIsPositionManual: false,
              expectedWidth: beforeA.width,
              expectedHeight: beforeA.height
            },
            {
              id: b.nodeId,
              positionX: 30,
              positionY: 10,
              expectedPositionX: beforeB.x,
              expectedPositionY: beforeB.y,
              expectedIsPositionManual: false,
              expectedWidth: beforeB.width,
              expectedHeight: beforeB.height
            }
          ],
          expectedOccupied
        )
      ).toThrow('canvas arrange static obstacles changed')
      expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
      expect(rectOf(nodeRow(b.nodeId))).toEqual(beforeB)
      expect(nodeRow(a.nodeId).isPositionManual).toBe(false)
      expect(nodeRow(b.nodeId).isPositionManual).toBe(false)
      expect(changeLogCount()).toBe(changesBefore)
    } finally {
      other.close()
    }
  })

  it('override 模式 CAS 失败：不留下「已解除固定但未移动」的部分状态', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    pin(a.nodeId)
    const beforeA = rectOf(nodeRow(a.nodeId))
    const beforeB = rectOf(nodeRow(b.nodeId))
    const changesBefore = changeLogCount()
    // A 被写入（解除固定）的瞬间并发改动 B 的坐标，使后续 CAS 失败
    handle.sqlite.exec(
      `create trigger c4_move_b_mid_override after update of position_x on canvas_nodes ` +
      `when new.id = '${a.nodeId}' begin ` +
      `update canvas_nodes set position_x = position_x + 500 where id = '${b.nodeId}'; end;`
    )
    try {
      const response = arrange({
        canvas_id: canvasId,
        groups: [groupOf(a.recordId, b.recordId)],
        override_pinned: true
      })
      expect(response.success).toBe(false)
      if (!response.success) expect(response.error!.code).toBe('STALE_RECORD')
      expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
      expect(rectOf(nodeRow(a.nodeId))).toEqual(beforeA)
      expect(rectOf(nodeRow(b.nodeId))).toEqual(beforeB)
      expect(nodeRow(b.nodeId).isPositionManual).toBe(false)
      expect(changeLogCount()).toBe(changesBefore)
    } finally {
      handle.sqlite.exec('drop trigger c4_move_b_mid_override;')
    }
  })

  it('跨 Canvas recordId 混入：只排本画布节点，不触碰其他画布', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const otherCanvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '其他画布').id
    const otherRecord = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('外部'))
    const otherNode = canvasRepo.addNode(handle.db, handle.deviceId, otherCanvas, otherRecord.id)
    const beforeOther = rectOf(nodeRow(otherNode.id))

    const data = arrangeData(
      arrange({ canvas_id: canvasId, groups: [groupOf(otherRecord.id), groupOf(a.recordId, b.recordId)] })
    )
    expect(data.nodes.map((item) => item.node_id).sort()).toEqual([a.nodeId, b.nodeId].sort())
    expect(rectOf(nodeRow(otherNode.id))).toEqual(beforeOther)
    expect(nodeRow(otherNode.id).isPositionManual).toBe(false)
  })

  it('快照复核能识别新增固定节点与删除静态节点', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    const c = addRecordNode('C')
    const beforePin = canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [a.nodeId, b.nodeId])
    pin(c.nodeId)
    const afterPin = canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [a.nodeId, b.nodeId])
    expect(afterPin).not.toBe(beforePin)
    expect(afterPin).toContain(`n:${c.nodeId}:`)
    // 被本次 arrange 移动的节点被排除出静态指纹；删除静态节点也会改变指纹
    expect(canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [a.nodeId, b.nodeId, c.nodeId])).toBe('')
  })
})

describe('MCP 契约兼容与错误类型', () => {
  it('override_pinned 非 Boolean → VALIDATION_ERROR，零写入', () => {
    const a = addRecordNode('A')
    pin(a.nodeId)
    const before = rectOf(nodeRow(a.nodeId))
    const response = arrange({
      canvas_id: canvasId,
      groups: [groupOf(a.recordId)],
      override_pinned: 'true'
    })
    expect(response.success).toBe(false)
    if (!response.success) {
      expect(response.error!.code).toBe('VALIDATION_ERROR')
      expect(response.error!.message).toContain('override_pinned')
    }
    expect(rectOf(nodeRow(a.nodeId))).toEqual(before)
    expect(nodeRow(a.nodeId).isPositionManual).toBe(true)
  })

  it('未知参数被安全忽略，默认仍为 false 保护 pinned', () => {
    const a = addRecordNode('A')
    const b = addRecordNode('B')
    pin(a.nodeId)
    const before = rectOf(nodeRow(a.nodeId))
    const data = arrangeData(
      arrange({
        canvas_id: canvasId,
        groups: [groupOf(a.recordId, b.recordId)],
        some_future_flag: true
      })
    )
    expect(data.skipped_pinned).toBe(1)
    expect(data.unpinned_node_ids).toEqual([])
    expect(rectOf(nodeRow(a.nodeId))).toEqual(before)
  })

  it('不存在的 recordId 与跨画布失败场景不会产生裸 SQL 错误', () => {
    const a = addRecordNode('A')
    const fake = '99999999-9999-4999-8999-999999999999'
    const response = arrange({ canvas_id: canvasId, groups: [groupOf(fake, a.recordId)] })
    expect(response.success).toBe(true)
    if (response.success) {
      const data = response.data as ReturnType<typeof arrangeData>
      expect(data.nodes.map((item) => item.node_id)).toEqual([a.nodeId])
    }
    const nonexistentCanvas = arrange({
      canvas_id: fake,
      groups: [groupOf(a.recordId)],
      override_pinned: true
    })
    expect(nonexistentCanvas.success).toBe(false)
    if (!nonexistentCanvas.success) {
      expect(nonexistentCanvas.error!.code).toBe('NOT_FOUND')
      expect(nonexistentCanvas.error!.message).not.toContain('SQLITE')
    }
  })
})
