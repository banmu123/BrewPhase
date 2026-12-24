import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RecordDraft } from '@shared/contracts'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { canvasNodes, canvases, changeLog } from '../../src/main/database/schema'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import * as recordsRepo from '../../src/main/database/repositories/records'

/**
 * MCP `moveNodes` 画布归属 / CAS / 兼容性（Phase 3 Batch 0-C）。
 * 所有非法/并发失败都必须整批拒绝并零写入（含 change_log / canvas.updated_at）。
 */
let dir: string
let handle: DatabaseHandle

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

function nodeRow(id: string) {
  return handle.db.select().from(canvasNodes).where(eq(canvasNodes.id, id)).get()!
}

function canvasRow(id: string) {
  return handle.db.select().from(canvases).where(eq(canvases.id, id)).get()!
}

function changeLogCount(): number {
  return handle.db.select().from(changeLog).all().length
}

let canvasA: string
let canvasB: string
let recordA1: string
let recordA2: string
let recordB1: string
let nodeA1: ReturnType<typeof canvasRepo.addNode>
let nodeA2: ReturnType<typeof canvasRepo.addNode>
let nodeB1: ReturnType<typeof canvasRepo.addNode>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-move-nodes-'))
  handle = openDatabase(join(dir, 'test.db'))
  canvasA = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布 A').id
  canvasB = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布 B').id
  recordA1 = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('A1')).id
  recordA2 = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('A2')).id
  recordB1 = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('B1')).id
  nodeA1 = canvasRepo.addNode(handle.db, handle.deviceId, canvasA, recordA1)
  nodeA2 = canvasRepo.addNode(handle.db, handle.deviceId, canvasA, recordA2)
  nodeB1 = canvasRepo.addNode(handle.db, handle.deviceId, canvasB, recordB1)
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('moveNodes：画布归属与 CAS', () => {
  it('正常画布内移动：坐标更新、change_log 增加、touchCanvas 生效', () => {
    const before = changeLogCount()
    const canvasBefore = canvasRow(canvasA).updatedAt
    canvasRepo.moveNodes(handle.db, handle.deviceId, canvasA, [
      {
        id: nodeA1.id,
        positionX: nodeA1.positionX + 120,
        positionY: nodeA1.positionY + 80,
        expectedPositionX: nodeA1.positionX,
        expectedPositionY: nodeA1.positionY
      }
    ])
    const after = nodeRow(nodeA1.id)
    expect(after.positionX).toBe(nodeA1.positionX + 120)
    expect(after.positionY).toBe(nodeA1.positionY + 80)
    expect(changeLogCount()).toBe(before + 1)
    expect(canvasRow(canvasA).updatedAt).toBeGreaterThanOrEqual(canvasBefore)
  })

  it('不存在的节点：拒绝并零写入', () => {
    const beforeA1 = nodeRow(nodeA1.id)
    const logs = changeLogCount()
    expect(() =>
      canvasRepo.moveNodes(handle.db, handle.deviceId, canvasA, [
        {
          id: '00000000-0000-4000-8000-000000000000',
          positionX: 10,
          positionY: 20,
          expectedPositionX: 0,
          expectedPositionY: 0
        }
      ])
    ).toThrow('canvas node not found in canvas')
    expect(nodeRow(nodeA1.id)).toEqual(beforeA1)
    expect(changeLogCount()).toBe(logs)
  })

  it('错误 canvasId：拒绝并零写入', () => {
    const before = nodeRow(nodeA1.id)
    const logs = changeLogCount()
    const canvasBBefore = canvasRow(canvasB).updatedAt
    expect(() =>
      canvasRepo.moveNodes(handle.db, handle.deviceId, canvasB, [
        {
          id: nodeA1.id,
          positionX: 999,
          positionY: 888,
          expectedPositionX: nodeA1.positionX,
          expectedPositionY: nodeA1.positionY
        }
      ])
    ).toThrow('canvas node not found in canvas')
    expect(nodeRow(nodeA1.id)).toEqual(before)
    expect(changeLogCount()).toBe(logs)
    expect(canvasRow(canvasB).updatedAt).toBe(canvasBBefore)
  })

  it('跨 canvas 节点：混入合法节点也整批拒绝且零写入', () => {
    const beforeA1 = nodeRow(nodeA1.id)
    const beforeB1 = nodeRow(nodeB1.id)
    const logs = changeLogCount()
    expect(() =>
      canvasRepo.moveNodes(handle.db, handle.deviceId, canvasA, [
        {
          id: nodeA1.id,
          positionX: nodeA1.positionX + 10,
          positionY: nodeA1.positionY + 10,
          expectedPositionX: nodeA1.positionX,
          expectedPositionY: nodeA1.positionY
        },
        {
          id: nodeB1.id,
          positionX: nodeB1.positionX + 10,
          positionY: nodeB1.positionY + 10,
          expectedPositionX: nodeB1.positionX,
          expectedPositionY: nodeB1.positionY
        }
      ])
    ).toThrow('canvas node not found in canvas')
    expect(nodeRow(nodeA1.id)).toEqual(beforeA1)
    expect(nodeRow(nodeB1.id)).toEqual(beforeB1)
    expect(changeLogCount()).toBe(logs)
  })

  it('并发状态变化（before 不匹配）：整批拒绝、所有行与 change_log 回滚', () => {
    const beforeA1 = nodeRow(nodeA1.id)
    const beforeA2 = nodeRow(nodeA2.id)
    const logs = changeLogCount()
    expect(() =>
      canvasRepo.moveNodes(handle.db, handle.deviceId, canvasA, [
        {
          id: nodeA1.id,
          positionX: nodeA1.positionX + 50,
          positionY: nodeA1.positionY + 50,
          expectedPositionX: nodeA1.positionX,
          expectedPositionY: nodeA1.positionY
        },
        {
          id: nodeA2.id,
          positionX: nodeA2.positionX + 50,
          positionY: nodeA2.positionY + 50,
          expectedPositionX: nodeA2.positionX + 1, // 已被其他操作改过
          expectedPositionY: nodeA2.positionY
        }
      ])
    ).toThrow('canvas node position changed')
    expect(nodeRow(nodeA1.id)).toEqual(beforeA1)
    expect(nodeRow(nodeA2.id)).toEqual(beforeA2)
    expect(changeLogCount()).toBe(logs)
  })

  it('重复 id / 非有限坐标：拒绝并零写入', () => {
    const before = nodeRow(nodeA1.id)
    const logs = changeLogCount()
    expect(() =>
      canvasRepo.moveNodes(handle.db, handle.deviceId, canvasA, [
        {
          id: nodeA1.id,
          positionX: 1,
          positionY: 1,
          expectedPositionX: nodeA1.positionX,
          expectedPositionY: nodeA1.positionY
        },
        {
          id: nodeA1.id,
          positionX: 2,
          positionY: 2,
          expectedPositionX: nodeA1.positionX,
          expectedPositionY: nodeA1.positionY
        }
      ])
    ).toThrow('duplicate canvas node')
    expect(() =>
      canvasRepo.moveNodes(handle.db, handle.deviceId, canvasA, [
        {
          id: nodeA1.id,
          positionX: Number.NaN,
          positionY: 0,
          expectedPositionX: nodeA1.positionX,
          expectedPositionY: nodeA1.positionY
        }
      ])
    ).toThrow('invalid position')
    expect(() =>
      canvasRepo.moveNodes(handle.db, handle.deviceId, canvasA, [
        {
          id: nodeA1.id,
          positionX: 1,
          positionY: 1,
          expectedPositionX: Number.POSITIVE_INFINITY,
          expectedPositionY: nodeA1.positionY
        }
      ])
    ).toThrow('invalid expected position')
    expect(nodeRow(nodeA1.id)).toEqual(before)
    expect(changeLogCount()).toBe(logs)
  })
})

describe('MCP arrange 兼容性（返回结构与伪造输入）', () => {
  it('arrangeNodesForMcp 返回结构不变：moved 仍为计划返回节点数，nodes 与数据库一致', () => {
    const service = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
    const first = service.arrangeNodesForMcp({
      canvasId: canvasA,
      groups: [{ label: '组', recordIds: [recordA1, recordA2] }]
    })
    expect(Object.keys(first).sort()).toEqual(['moved', 'nodes', 'skipped_pinned', 'unpinned_node_ids'])
    expect(first.moved).toBe(first.nodes.length)
    expect(first.skipped_pinned).toBe(0)
    expect(first.unpinned_node_ids).toEqual([])
    expect(first.nodes).toHaveLength(2)
    for (const node of first.nodes as Array<{ node_id: string; position_x: number; position_y: number }>) {
      const row = nodeRow(node.node_id)
      expect(row.positionX).toBe(node.position_x)
      expect(row.positionY).toBe(node.position_y)
    }
    // 幂等：相同输入第二次返回同样的 moved（不因无位移而变 0）
    const second = service.arrangeNodesForMcp({
      canvasId: canvasA,
      groups: [{ label: '组', recordIds: [recordA1, recordA2] }]
    })
    expect(second.moved).toBe(first.moved)
  })

  it('伪造跨画布 recordId：不会被 arrange 移动，其他画布节点保持原位', () => {
    const service = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
    const beforeB = nodeRow(nodeB1.id)
    const result = service.arrangeNodesForMcp({
      canvasId: canvasA,
      groups: [{ label: '伪造', recordIds: [recordB1] }, { label: '真实', recordIds: [recordA1] }]
    })
    expect(result.nodes.map((node: { node_id: string }) => node.node_id)).not.toContain(nodeB1.id)
    expect(nodeRow(nodeB1.id)).toEqual(beforeB)
  })
})
