import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RecordDraft } from '@shared/contracts'
import { arrangeGroups, GROUP_BAND_GAP, GROUP_COLUMNS, GROUP_GAP, type ArrangeNode } from '@shared/domain/canvas-arrange'
import { intersects, nextNodeOrigin, PLACEMENT } from '@shared/domain/placement'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import { canonicalPair, linkNodes, listEdges, unlinkNodes } from '../../src/main/database/repositories/canvas-edge'
import * as recordsRepo from '../../src/main/database/repositories/records'

/**
 * 画布连线与分组重排（MCP 整理优化）：
 * - link/unlink 是 Desktop-only 的边读写：同对节点至多一条边（字典序 + 唯一索引），
 *   两端必须在同一画布；unlink 幂等。
 * - arrangeGroups 是纯函数：组内 3 列聚簇、组间垂直带、未入组节点原位避让。
 * 库用真实 SQLite 文件（同 repository.test.ts），迁移必须跑到 v19 才有 canvas_edges。
 */

let dir: string
let handle: DatabaseHandle

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-desktop-edge-test-'))
  handle = openDatabase(join(dir, 'test.db'))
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

function seedNodes(count: number, canvasName = '画布'): { canvasId: string; nodeIds: string[] } {
  const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, canvasName)
  const nodeIds: string[] = []
  for (let index = 0; index < count; index += 1) {
    const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft(`记录 ${index}`))
    nodeIds.push(canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, record.id).id)
  }
  return { canvasId: canvas.id, nodeIds }
}

describe('canonicalPair', () => {
  it('(b, a) 与 (a, b) 规范化成同一对', () => {
    expect(canonicalPair('b', 'a')).toEqual(canonicalPair('a', 'b'))
    expect(canonicalPair('a', 'b')).toEqual({ from: 'a', to: 'b' })
  })
})

describe('linkNodes / unlinkNodes', () => {
  it('建边后 listEdges 能读到，重复建同对边幂等返回 created=false', () => {
    const { canvasId, nodeIds } = seedNodes(2)
    const first = linkNodes(handle.db, handle.deviceId, canvasId, nodeIds[0], nodeIds[1], 'references')
    expect(first.created).toBe(true)
    expect(first.edge.relationshipType).toBe('references')

    const again = linkNodes(handle.db, handle.deviceId, canvasId, nodeIds[1], nodeIds[0], 'related')
    expect(again.created).toBe(false)
    expect(again.edge.id).toBe(first.edge.id)

    const edges = listEdges(handle.db, canvasId)
    expect(edges).toHaveLength(1)
  })

  it('空关系类型回落到 related', () => {
    const { canvasId, nodeIds } = seedNodes(2)
    const { edge } = linkNodes(handle.db, handle.deviceId, canvasId, nodeIds[0], nodeIds[1], '   ')
    expect(edge.relationshipType).toBe('related')
  })

  it('自连拒绝', () => {
    const { canvasId, nodeIds } = seedNodes(1)
    expect(() => linkNodes(handle.db, handle.deviceId, canvasId, nodeIds[0], nodeIds[0], 'related')).toThrow()
  })

  it('跨画布的两端拒绝（各画布的节点不能连）', () => {
    const a = seedNodes(1, '画布 A')
    const b = seedNodes(1, '画布 B')
    expect(() => linkNodes(handle.db, handle.deviceId, a.canvasId, a.nodeIds[0], b.nodeIds[0], 'related')).toThrow(
      /same canvas|belong/
    )
  })

  it('节点不存在时拒绝', () => {
    const { canvasId, nodeIds } = seedNodes(1)
    expect(() => linkNodes(handle.db, handle.deviceId, canvasId, nodeIds[0], crypto.randomUUID(), 'related')).toThrow(
      /not found/
    )
  })

  it('unlink 幂等：删掉后 removed=true，再删 false', () => {
    const { canvasId, nodeIds } = seedNodes(2)
    linkNodes(handle.db, handle.deviceId, canvasId, nodeIds[0], nodeIds[1], 'related')
    expect(unlinkNodes(handle.db, handle.deviceId, canvasId, nodeIds[0], nodeIds[1])).toEqual({ removed: true })
    expect(unlinkNodes(handle.db, handle.deviceId, canvasId, nodeIds[1], nodeIds[0])).toEqual({ removed: false })
    expect(listEdges(handle.db, canvasId)).toHaveLength(0)
  })

  it('删节点时边随外键级联消失', () => {
    const { canvasId, nodeIds } = seedNodes(2)
    linkNodes(handle.db, handle.deviceId, canvasId, nodeIds[0], nodeIds[1], 'related')
    canvasRepo.removeNode(handle.db, handle.deviceId, nodeIds[1])
    expect(listEdges(handle.db, canvasId)).toHaveLength(0)
  })
})

describe('addNode 网格落位', () => {
  it('连续添加 5 张：前 4 张同一行，第 5 张换行（maxColumns=4）', () => {
    const { canvasId, nodeIds } = seedNodes(5)
    const nodes = canvasRepo.listNodes(handle.db, canvasId)
    expect(nodes).toHaveLength(5)
    const byId = new Map(nodes.map((node) => [node.id, node]))
    const rows = nodeIds.map((id) => byId.get(id)!)
    expect(rows.slice(0, 4).every((node) => node.positionY === rows[0].positionY)).toBe(true)
    expect(rows[4].positionY).toBeGreaterThan(rows[0].positionY)
    expect(rows[4].positionX).toBe(rows[0].positionX)
  })
})

describe('arrangeGroups', () => {
  const base = (id: string, recordId: string, overrides: Partial<ArrangeNode> = {}): ArrangeNode => ({
    id,
    recordId,
    width: 240,
    height: 200,
    positionX: 0,
    positionY: 0,
    ...overrides
  })

  it('组内 3 列折行：第 4 个成员落到第二行', () => {
    const nodes = ['a', 'b', 'c', 'd'].map((key) => base(`node-${key}`, `rec-${key}`))
    const result = arrangeGroups({ nodes, groups: [{ recordIds: ['rec-a', 'rec-b', 'rec-c', 'rec-d'] }] })
    expect(result).toHaveLength(4)
    const byId = new Map(result.map((item) => [item.id, item]))
    expect(byId.get('node-a')!.y).toBe(byId.get('node-b')!.y)
    expect(byId.get('node-d')!.y).toBeGreaterThan(byId.get('node-a')!.y)
    // 组内间距：同一行相邻成员隔 (宽 + 间距)
    expect(byId.get('node-b')!.x - byId.get('node-a')!.x).toBe(240 + GROUP_GAP)
  })

  it('组与组之间垂直堆叠，带间距为 GROUP_BAND_GAP', () => {
    const nodes = ['a', 'b'].map((key) => base(`node-${key}`, `rec-${key}`))
    const result = arrangeGroups({
      nodes,
      groups: [{ recordIds: ['rec-a'] }, { recordIds: ['rec-b'] }]
    })
    const byId = new Map(result.map((item) => [item.id, item]))
    const firstGroupHeight = 200 // 单成员组一行
    expect(byId.get('node-b')!.y - byId.get('node-a')!.y).toBe(firstGroupHeight + GROUP_BAND_GAP)
  })

  it('未入组的节点保持原位，整体落位避让它', () => {
    const grouped = base('node-g', 'rec-g')
    const stationary = base('node-s', 'rec-s', { positionX: 0, positionY: 0 })
    const result = arrangeGroups({ nodes: [grouped, stationary], groups: [{ recordIds: ['rec-g'] }] })
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('node-g')
    // stationary 原位不动，重排结果不能压住它（含 placement 的呼吸位）
    const placed = { x: result[0].x, y: result[0].y, width: 240, height: 200 }
    const other = { x: 0, y: 0, width: 240, height: 200 }
    expect(intersects(placed, other, PLACEMENT.gap)).toBe(false)
    expect(result[0].x).toBeGreaterThanOrEqual(240 + PLACEMENT.gap)
  })

  it('同一记录出现在多组：以第一组为准，不重复排', () => {
    const nodes = ['a', 'b'].map((key) => base(`node-${key}`, `rec-${key}`))
    const result = arrangeGroups({
      nodes,
      groups: [{ recordIds: ['rec-a'] }, { recordIds: ['rec-a', 'rec-b'] }]
    })
    expect(result).toHaveLength(2)
    const byId = new Map(result.map((item) => [item.id, item]))
    // rec-a 留在第一组：与 rec-b 不同带
    expect(byId.get('node-a')!.y).not.toBe(byId.get('node-b')!.y)
  })

  it('记录不在画布上：跳过，不伪造位置', () => {
    const nodes = [base('node-a', 'rec-a')]
    const result = arrangeGroups({ nodes, groups: [{ recordIds: ['rec-a', 'rec-missing'] }] })
    expect(result.map((item) => item.id)).toEqual(['node-a'])
  })

  it('所有组都解析不到成员：返回空（不动任何节点）', () => {
    const nodes = [base('node-a', 'rec-a')]
    expect(arrangeGroups({ nodes, groups: [{ recordIds: ['rec-nope'] }] })).toEqual([])
  })

  it('同一份输入两次结果一致（纯函数）', () => {
    const nodes = ['a', 'b', 'c'].map((key) => base(`node-${key}`, `rec-${key}`, { positionX: 100, positionY: 50 }))
    const params = { nodes, groups: [{ recordIds: ['rec-a', 'rec-b'] }, { recordIds: ['rec-c'] }] }
    expect(arrangeGroups(params)).toEqual(arrangeGroups(params))
  })
})

describe('nextNodeOrigin maxColumns', () => {
  it('maxColumns=4：第 5 张换行，y 变大', () => {
    const occupied: { x: number; y: number; width: number; height: number }[] = []
    const origins: { x: number; y: number }[] = []
    for (let index = 0; index < 5; index += 1) {
      const origin = nextNodeOrigin({ occupied, width: 240, height: 200, maxColumns: 4 })
      origins.push(origin)
      occupied.push({ ...origin, width: 240, height: 200 })
    }
    expect(origins.slice(0, 4).every((origin) => origin.y === origins[0].y)).toBe(true)
    expect(origins[4].y).toBeGreaterThan(origins[0].y)
    expect(origins[4].x).toBe(origins[0].x)
  })

  it('默认参数不变：仍沿用 60 列（兼容旧行为）', () => {
    const occupied: { x: number; y: number; width: number; height: number }[] = []
    for (let index = 0; index < 5; index += 1) {
      const origin = nextNodeOrigin({ occupied, width: 240, height: 200 })
      occupied.push({ ...origin, width: 240, height: 200 })
    }
    expect(occupied.every((rect) => rect.y === occupied[0].y)).toBe(true)
  })
})

describe('GROUP_COLUMNS 常量', () => {
  it('3 列是设计值（约 770px 一簇）', () => {
    expect(GROUP_COLUMNS).toBe(3)
    expect(GROUP_BAND_GAP).toBeGreaterThan(GROUP_GAP)
  })
})
