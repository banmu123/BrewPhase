import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RecordDraft } from '@shared/contracts'
import type { CanvasActivityEvent } from '../../src/shared/contracts'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import { CanvasActivityHub } from '../../src/main/application/events/canvas-activity-hub'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import * as recordsRepo from '../../src/main/database/repositories/records'

/**
 * CanvasService 的 Activity 事件（Phase 1）：
 * - 只有 *ForMcp 写方法 + trigger 才发布事件，且都在**数据库提交成功之后**；
 * - 幂等重放（重复 add / link、相同备注）不发事件；
 * - arrange 的 moves 是数据库真实 before/after 坐标，未移动的节点不出现；
 * - 手动路径（不经 CanvasService）天然不发事件——这里用 repo 直写对照。
 */

let dir: string
let handle: DatabaseHandle
let service: CanvasService
let published: CanvasActivityEvent[]
let hub: CanvasActivityHub

const TRIGGER = { source: 'mcp' } as const

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-canvas-activity-'))
  handle = openDatabase(join(dir, 'test.db'))
  hub = new CanvasActivityHub()
  published = []
  hub.subscribe((event) => published.push(event))
  service = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents(), hub)
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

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

describe('CanvasService activity events', () => {
  it('新增记录成功后产生 node_added，坐标与数据库一致', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('Local-first Architecture'))
    const result = service.addRecordForMcp({ canvasId: canvas.id, recordId: record.id }, TRIGGER)
    expect(result.created).toBe(true)
    expect(published).toHaveLength(1)
    const event = published[0]
    expect(event.source).toBe('mcp')
    const operation = event.operation
    expect(operation.kind).toBe('node_added')
    if (operation.kind !== 'node_added') return
    expect(operation.recordId).toBe(record.id)
    expect(operation.title).toBe('Local-first Architecture')
    const row = canvasRepo.listNodes(handle.db, canvas.id).find((node) => node.id === operation.nodeId)
    expect(row).toBeDefined()
    expect(operation.x).toBe(row!.positionX)
    expect(operation.y).toBe(row!.positionY)
    expect(event.affectedNodeIds).toEqual([operation.nodeId])
  })

  it('重复添加同一记录（幂等重放）不产生第二次 node_added', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('重复'))
    service.addRecordForMcp({ canvasId: canvas.id, recordId: record.id }, TRIGGER)
    expect(published).toHaveLength(1)
    const again = service.addRecordForMcp({ canvasId: canvas.id, recordId: record.id }, TRIGGER)
    expect(again.created).toBe(false)
    expect(published).toHaveLength(1)
  })

  it('重复添加但改备注 → 只发 node_annotated，不发 node_added', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('带备注'))
    service.addRecordForMcp({ canvasId: canvas.id, recordId: record.id }, TRIGGER)
    published.length = 0
    service.addRecordForMcp({ canvasId: canvas.id, recordId: record.id, annotation: '第一版' }, TRIGGER)
    expect(published).toHaveLength(1)
    expect(published[0].operation.kind).toBe('node_annotated')
    // 相同备注再发一次：no-op，无事件
    service.addRecordForMcp({ canvasId: canvas.id, recordId: record.id, annotation: '第一版' }, TRIGGER)
    expect(published).toHaveLength(1)
  })

  it('新建关系产生 edge_created；重复建立同一条边不重复产生', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const a = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('A'))
    const b = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('B'))
    const nodeA = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, a.id)
    const nodeB = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, b.id)
    const linked = service.linkNodesForMcp(
      { canvasId: canvas.id, fromNodeId: nodeB.id, toNodeId: nodeA.id, relationshipType: 'same-topic' },
      TRIGGER
    )
    expect(linked.created).toBe(true)
    expect(published).toHaveLength(1)
    const event = published[0]
    const operation = event.operation
    expect(operation.kind).toBe('edge_created')
    if (operation.kind !== 'edge_created') return
    // canonicalPair 规范化后端点与数据库一致（字典序，Node ID 随机不保证 a<b）
    const [canonicalFrom, canonicalTo] = [nodeA.id, nodeB.id].sort()
    expect(operation.fromNodeId).toBe(canonicalFrom)
    expect(operation.toNodeId).toBe(canonicalTo)
    expect(operation.relationshipType).toBe('same-topic')
    const repeat = service.linkNodesForMcp(
      { canvasId: canvas.id, fromNodeId: nodeA.id, toNodeId: nodeB.id, relationshipType: 'other' },
      TRIGGER
    )
    expect(repeat.created).toBe(false)
    expect(published).toHaveLength(1)
  })

  it('删除关系产生 edge_removed（真实边数据）；再删一次与删不存在的关系都不发', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const a = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('A'))
    const b = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('B'))
    const nodeA = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, a.id)
    const nodeB = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, b.id)
    service.linkNodesForMcp({ canvasId: canvas.id, fromNodeId: nodeA.id, toNodeId: nodeB.id }, TRIGGER)
    published.length = 0
    const removed = service.unlinkNodesForMcp({ canvasId: canvas.id, fromNodeId: nodeA.id, toNodeId: nodeB.id }, TRIGGER)
    expect(removed.removed).toBe(true)
    expect(published).toHaveLength(1)
    const event = published[0]
    const operation = event.operation
    expect(operation.kind).toBe('edge_removed')
    if (operation.kind !== 'edge_removed') return
    const [canonicalFrom, canonicalTo] = [nodeA.id, nodeB.id].sort()
    expect(operation.fromNodeId).toBe(canonicalFrom)
    expect(operation.toNodeId).toBe(canonicalTo)
    // 已删除：再删 + 删不存在的对 → 都没有事件
    const repeat = service.unlinkNodesForMcp({ canvasId: canvas.id, fromNodeId: nodeA.id, toNodeId: nodeB.id }, TRIGGER)
    expect(repeat.removed).toBe(false)
    const missing = service.unlinkNodesForMcp(
      { canvasId: canvas.id, fromNodeId: nodeA.id, toNodeId: nodeB.id },
      TRIGGER
    )
    expect(missing.removed).toBe(false)
    expect(published).toHaveLength(1)
  })

  it('arrange 事件的 moves 是数据库真实 before/after，未移动节点不出现', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const records = ['甲', '乙', '丙', '丁'].map((title) =>
      recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft(title))
    )
    const nodes = records.map((record) => canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, record.id))
    const before = new Map(canvasRepo.listNodes(handle.db, canvas.id).map((node) => [node.id, node.positionX]))

    const result = service.arrangeNodesForMcp(
      { canvasId: canvas.id, groups: [{ label: '组', recordIds: records.map((record) => record.id) }] },
      TRIGGER
    )
    expect(published).toHaveLength(1)
    const event = published[0]
    expect(event.operation.kind).toBe('nodes_arranged')
    if (event.operation.kind !== 'nodes_arranged') return

    const after = new Map(canvasRepo.listNodes(handle.db, canvas.id).map((node) => [node.id, node.positionX]))
    // 数据库写入已生效，且事件里的 to 与数据库一致
    expect(result.nodes.length).toBeGreaterThan(0)
    for (const move of event.operation.moves) {
      expect(before.get(move.nodeId)).toBe(move.fromX)
      expect(after.get(move.nodeId)).toBe(move.toX)
    }
    // 未移动的节点不在事件里
    const movedIds = new Set(event.operation.moves.map((move) => move.nodeId))
    for (const node of canvasRepo.listNodes(handle.db, canvas.id)) {
      if (before.get(node.id) === node.positionX) expect(movedIds.has(node.id)).toBe(false)
    }
    expect(event.affectedNodeIds).toEqual(event.operation.moves.map((move) => move.nodeId))
  })

  it('再次 arrange 且布局不变（幂等）→ 不发事件', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const records = ['甲', '乙'].map((title) =>
      recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft(title))
    )
    canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, records[0].id)
    canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, records[1].id)
    const groups = [{ label: '组', recordIds: records.map((record) => record.id) }]
    const first = service.arrangeNodesForMcp({ canvasId: canvas.id, groups }, TRIGGER)
    published.length = 0
    // 同一输入 → 同一布局 → 没有任何坐标变化 → 无事件
    const second = service.arrangeNodesForMcp({ canvasId: canvas.id, groups }, TRIGGER)
    expect(second.moved).toBe(first.moved)
    expect(published).toHaveLength(0)
  })

  it('note_created 在便签创建成功后发布', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const note = service.createNoteForMcp(
      { canvasId: canvas.id, title: '研究结论', body: '正文' },
      TRIGGER
    )
    expect(published).toHaveLength(1)
    const event = published[0]
    expect(event.operation.kind).toBe('note_created')
    if (event.operation.kind !== 'note_created') return
    expect(event.operation.noteId).toBe(note.id)
    expect(event.operation.title).toBe('研究结论')
    expect(event.operation.x).toBe(note.position_x)
  })

  it('annotate 成功才发 node_annotated；相同备注（幂等）不发', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('A'))
    const node = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, record.id)
    service.annotateNodeForMcp({ nodeId: node.id, annotation: '第一版' }, TRIGGER)
    expect(published).toHaveLength(1)
    service.annotateNodeForMcp({ nodeId: node.id, annotation: '第一版' }, TRIGGER)
    expect(published).toHaveLength(1)
    service.annotateNodeForMcp({ nodeId: node.id, annotation: '第二版' }, TRIGGER)
    expect(published).toHaveLength(2)
  })

  it('不带 trigger（非 MCP 调用）不发布任何事件', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const a = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('A'))
    const b = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('B'))
    const nodeA = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, a.id)
    const nodeB = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, b.id)
    service.addRecordForMcp({ canvasId: canvas.id, recordId: a.id })
    service.linkNodesForMcp({ canvasId: canvas.id, fromNodeId: nodeA.id, toNodeId: nodeB.id })
    service.arrangeNodesForMcp({
      canvasId: canvas.id,
      groups: [{ label: '组', recordIds: [a.id, b.id] }]
    })
    expect(published).toHaveLength(0)
  })

  it('手动路径（repo 直写，同用户拖拽/手动建边）不经过 CanvasService → 不发事件', () => {
    const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '画布')
    const a = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('A'))
    const b = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('B'))
    const nodeA = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, a.id)
    const nodeB = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, b.id)
    // 模拟 Renderer IPC：直接调 Repository（register.ts 的真实做法）
    canvasRepo.moveNodes(handle.db, handle.deviceId, canvas.id, [
      {
        id: nodeA.id,
        positionX: 100,
        positionY: 100,
        expectedPositionX: nodeA.positionX,
        expectedPositionY: nodeA.positionY
      }
    ])
    void nodeB
    expect(published).toHaveLength(0)
  })
})
