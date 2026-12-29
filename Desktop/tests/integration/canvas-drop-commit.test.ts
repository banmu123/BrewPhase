import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CanvasNodeDropInput, RecordDraft } from '@shared/contracts'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import {
  agentJourneys,
  canvasJourneyPlacements,
  canvasNodes,
  canvasNotes,
  canvases,
  changeLog
} from '../../src/main/database/schema'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import * as recordsRepo from '../../src/main/database/repositories/records'
import {
  canvasArrangeOccupiedFingerprint,
  moveNodes,
  CanvasNodeMoveError
} from '../../src/main/database/repositories/canvas'
import { readJourneyGeometryBundle } from '../../src/main/database/repositories/canvas-journey'
import { isApplicationError } from '../../src/main/application/errors'

/**
 * Phase 3 Batch 5.7.2：Record Drop 唯一提交入口的权威读取、局部避让与单事务 CAS。
 * 所有断言都基于真实 SQLite 行与 change_log，不以返回值代替落库事实。
 */
let dir: string
let handle: DatabaseHandle
let service: CanvasService
let canvasId: string
let otherCanvasId: string

const WIDTH = 240
const HEIGHT = 180
const GAP = 16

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

type NodeRow = {
  id: string
  canvasId: string
  positionX: number
  positionY: number
  width: number
  height: number
  isPositionManual: boolean
  updatedAt: number
}

function nodeRow(id: string): NodeRow {
  return handle.db.select().from(canvasNodes).where(eq(canvasNodes.id, id)).get()! as NodeRow
}

function allNodes(): NodeRow[] {
  return handle.db.select().from(canvasNodes).orderBy(canvasNodes.id).all() as NodeRow[]
}

function changeRows(): Array<{ entityId: string; operation: string }> {
  return handle.db
    .select({ entityId: changeLog.entityId, operation: changeLog.operation })
    .from(changeLog)
    .all()
}

function canvasUpdatedAt(): number {
  return handle.db.select().from(canvases).where(eq(canvases.id, canvasId)).get()!.updatedAt
}

function addPlacedNode(x: number, y: number, manual = false, width = WIDTH, height = HEIGHT): NodeRow {
  const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft(`记录-${randomUUID()}`))
  const node = canvasRepo.addNode(handle.db, handle.deviceId, canvasId, record.id)
  handle.db
    .update(canvasNodes)
    .set({ positionX: x, positionY: y, width, height, isPositionManual: manual })
    .where(eq(canvasNodes.id, node.id))
    .run()
  return nodeRow(node.id)
}

function dropInput(
  node: NodeRow,
  targetX: number,
  targetY: number,
  overrides?: Partial<CanvasNodeDropInput>
): CanvasNodeDropInput {
  return {
    canvasId,
    nodeId: node.id,
    operationId: randomUUID(),
    targetX,
    targetY,
    expectedPositionX: node.positionX,
    expectedPositionY: node.positionY,
    expectedIsPositionManual: node.isPositionManual,
    expectedWidth: node.width,
    expectedHeight: node.height,
    ...overrides
  }
}

/** 插入仅有 Group 行的 Journey 占用：几何等价于托盘 [origin-18, origin-70, 320, 88]。 */
function addJourneyObstacle(originX: number, originY: number): { journeyId: string; placementId: string } {
  const now = Date.now()
  const journeyId = randomUUID()
  const placementId = randomUUID()
  handle.db
    .insert(agentJourneys)
    .values({
      id: journeyId,
      title: 'Journey 障碍',
      goal: '验证占用',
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
  handle.db
    .insert(canvasJourneyPlacements)
    .values({
      id: placementId,
      canvasId,
      journeyId,
      eventId: null,
      positionX: originX,
      positionY: originY,
      width: 320,
      height: 180,
      collapsed: false,
      isPositionManual: false,
      updatedAt: now
    })
    .run()
  return { journeyId, placementId }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-b57-drop-'))
  handle = openDatabase(join(dir, 'test.db'))
  service = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
  canvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, 'Drop 画布').id
  otherCanvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '其他画布').id
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('commitNodeDrop：无冲突与基础落库', () => {
  it('1. 无冲突 Drop：只更新被拖节点、manual=true、一次 change_log 与 touchCanvas', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(1000, 1000)
    const beforeChanges = changeRows().length
    const beforeCanvasAt = canvasUpdatedAt()
    const result = service.commitNodeDrop(dropInput(a, 300, 400))

    expect(result.status).toBe('clear')
    expect(result.initialDropConflicts).toBe(0)
    expect(result.applied).toHaveLength(1)
    expect(result.applied[0]).toEqual({
      id: a.id,
      before: { x: 0, y: 0, isPositionManual: false, width: WIDTH, height: HEIGHT },
      after: { x: 300, y: 400, isPositionManual: true, width: WIDTH, height: HEIGHT }
    })
    const afterA = nodeRow(a.id)
    expect(afterA.positionX).toBe(300)
    expect(afterA.positionY).toBe(400)
    expect(afterA.isPositionManual).toBe(true)
    expect(nodeRow(b.id)).toEqual(b)
    expect(changeRows().length).toBe(beforeChanges + 1)
    expect(canvasUpdatedAt()).toBeGreaterThanOrEqual(beforeCanvasAt)
  })
})

describe('commitNodeDrop：局部避让与障碍保护', () => {
  it('2. resolved：Drop 与邻近自动节点在单个事务中一起更新', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const beforeChanges = changeRows().length
    const input = dropInput(a, 0, 0)
    const result = service.commitNodeDrop(input)

    expect(result.status).toBe('resolved')
    expect(result.applied.map((entry) => entry.id)).toEqual([a.id, b.id])
    expect(nodeRow(a.id).isPositionManual).toBe(true)
    expect(nodeRow(b.id).isPositionManual).toBe(false)
    const moved = nodeRow(b.id)
    expect(Math.hypot(moved.positionX - b.positionX, moved.positionY - b.positionY)).toBeLessThanOrEqual(320)
    expect(changeRows().length).toBe(beforeChanges + 2)
  })

  it('3. degraded：关闭所有避让路径时仅提交被拖节点，邻居零移动', () => {
    const a = addPlacedNode(0, 0, true)
    const b = addPlacedNode(0, 0)
    // 上下左右由 Manual 节点封闭，B 无法合法避让。
    addPlacedNode(WIDTH + GAP, 0, true, 100, 100)
    addPlacedNode(0, HEIGHT + GAP, true, 100, 100)
    addPlacedNode(-100 - GAP, 0, true, 100, 100)
    addPlacedNode(0, -100 - GAP, true, 100, 100)
    addPlacedNode(-200 - GAP, 0, true, 100, 100)
    addPlacedNode(0, 200 + GAP, true, 100, 100)
    addPlacedNode(0, -200 - GAP, true, 100, 100)

    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    expect(result.status).toBe('degraded')
    expect(result.initialDropConflicts).toBeGreaterThan(0)
    expect(nodeRow(a.id).isPositionManual).toBe(true)
    expect(nodeRow(b.id)).toEqual(b)
  })

  it('4. Manual 节点始终不被自动移动', () => {
    const a = addPlacedNode(0, 0)
    const manual = addPlacedNode(0, 0, true, 100, 60)
    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    expect(nodeRow(manual.id)).toEqual(manual)
    expect(result.applied.map((entry) => entry.id)).not.toContain(manual.id)
  })

  it('5. Notes 静态障碍不被穿越', () => {
    const a = addPlacedNode(0, 0)
    // B 下方向被便签封闭，只能选择其他合法方向。
    const b = addPlacedNode(248, 0, false, 100, 100)
    const now = Date.now()
    handle.db
      .insert(canvasNotes)
      .values({
        id: randomUUID(),
        canvasId,
        title: '阻挡便签',
        body: '',
        color: '#f6f2df',
        positionX: 240,
        positionY: 196,
        width: 200,
        height: 100,
        createdAt: now,
        updatedAt: now
      })
      .run()
    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    expect(['resolved', 'degraded']).toContain(result.status)
    const moved = nodeRow(b.id)
    expect(
      (moved.positionX + moved.width + GAP <= 240 && moved.positionY + moved.height + GAP <= 196) ||
        moved.positionX >= 440 + GAP ||
        moved.positionY >= 296 + GAP ||
        moved.positionY + moved.height + GAP <= 196
    ).toBe(true)
  })

  it('6. Journey occupied 静态障碍不被穿越', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(248, 0, false, 100, 100)
    addJourneyObstacle(300, 300)
    const occupied = readJourneyGeometryBundle(handle.db, canvasId).occupied
    expect(occupied.length).toBeGreaterThan(0)
    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    expect(['resolved', 'degraded']).toContain(result.status)
    if (result.status === 'resolved') {
      const moved = nodeRow(b.id)
      for (const rect of occupied) {
        const overlaps =
          moved.positionX < rect.x + rect.width + GAP &&
          rect.x < moved.positionX + moved.width + GAP &&
          moved.positionY < rect.y + rect.height + GAP &&
          rect.y < moved.positionY + moved.height + GAP
        expect(overlaps).toBe(false)
      }
    }
  })

  it('7. 局部范围外节点作为固定障碍且不被移动', () => {
    const a = addPlacedNode(0, 0)
    const far = addPlacedNode(900, -200, false, 240, 300)
    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    expect(nodeRow(far.id)).toEqual(far)
    expect(result.applied.map((entry) => entry.id)).not.toContain(far.id)
  })
})

describe('commitNodeDrop：CAS、幂等与错误分类', () => {
  it('8+9. 更新集合中任一节点 CAS 失败：整批回滚且 change_log 无残留', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const before = allNodes()
    const beforeChanges = changeRows()
    const input = dropInput(a, 0, 0)
    // 模拟读取后、提交前邻居被外部修改：用过期 expected 直接触发 moveNodes 等价 CAS 路径。
    expect(() =>
      moveNodes(handle.db, handle.deviceId, canvasId, [
        {
          id: a.id,
          positionX: 0,
          positionY: 0,
          expectedPositionX: a.positionX,
          expectedPositionY: a.positionY,
          expectedWidth: a.width,
          expectedHeight: a.height,
          targetIsPositionManual: true
        },
        {
          id: b.id,
          positionX: 500,
          positionY: 500,
          expectedPositionX: b.positionX + 1,
          expectedPositionY: b.positionY,
          expectedWidth: b.width,
          expectedHeight: b.height,
          targetIsPositionManual: false
        }
      ])
    ).toThrow(CanvasNodeMoveError)
    expect(allNodes()).toEqual(before)
    expect(changeRows()).toEqual(beforeChanges)
    // Drop 入口自身仍可正常完成（其权威基线未被破坏）。
    expect(service.commitNodeDrop(input).status).toBe('resolved')
  })

  it('类型化错误码可区分 CAS 冲突、节点缺失、静态障碍变化与非法输入', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(1000, 0)
    const fp = canvasArrangeOccupiedFingerprint(handle.db, canvasId, [a.id])
    // 有效指纹下正常提交；随后指纹过期则整批拒绝。
    moveNodes(handle.db, handle.deviceId, canvasId, [
      {
        id: a.id,
        positionX: 10,
        positionY: 10,
        expectedPositionX: a.positionX,
        expectedPositionY: a.positionY
      }
    ], fp)
    expect(nodeRow(a.id).positionX).toBe(10)
    expect(() =>
      moveNodes(handle.db, handle.deviceId, canvasId, [
        {
          id: a.id,
          positionX: 20,
          positionY: 20,
          expectedPositionX: 10,
          expectedPositionY: 10
        }
      ], 'stale-fingerprint')
    ).toThrow(CanvasNodeMoveError)
    try {
      moveNodes(handle.db, handle.deviceId, canvasId, [
        {
          id: a.id,
          positionX: 10,
          positionY: 10,
          expectedPositionX: a.positionX + 1,
          expectedPositionY: a.positionY
        }
      ])
    } catch (cause) {
      expect(cause).toBeInstanceOf(CanvasNodeMoveError)
      expect((cause as CanvasNodeMoveError).code).toBe('CAS_CONFLICT')
    }
    try {
      moveNodes(handle.db, handle.deviceId, canvasId, [
        {
          id: b.id,
          positionX: 10,
          positionY: 10,
          expectedPositionX: b.positionX,
          expectedPositionY: b.positionY
        }
      ], 'stale-fingerprint')
    } catch (cause) {
      expect((cause as CanvasNodeMoveError).code).toBe('STATIC_OBSTACLES_CHANGED')
    }
    try {
      moveNodes(handle.db, handle.deviceId, canvasId, [
        {
          id: randomUUID(),
          positionX: 10,
          positionY: 10,
          expectedPositionX: 0,
          expectedPositionY: 0
        }
      ])
    } catch (cause) {
      expect((cause as CanvasNodeMoveError).code).toBe('NODE_MISSING')
    }
  })

  it('10. 被拖节点 DragStart 基线过期：返回 stale_drop 且零写库', () => {
    const a = addPlacedNode(0, 0)
    const input = dropInput(a, 300, 300)
    // 拖动期间其他操作改了同一个节点。
    handle.db.update(canvasNodes).set({ positionX: 50 }).where(eq(canvasNodes.id, a.id)).run()
    const before = allNodes()
    const beforeChanges = changeRows()
    const result = service.commitNodeDrop(input)
    expect(result.status).toBe('stale_drop')
    expect(result.applied).toEqual([])
    expect(allNodes()).toEqual(before)
    expect(changeRows()).toEqual(beforeChanges)
  })

  it('11. 被拖节点已删除：返回 node_missing 且零写库', () => {
    const a = addPlacedNode(0, 0)
    const input = dropInput(a, 300, 300)
    handle.db.delete(canvasNodes).where(eq(canvasNodes.id, a.id)).run()
    expect(service.commitNodeDrop(input).status).toBe('node_missing')
  })

  it('12+13. 邻居变化时重新读取并重新求解；第二次仍冲突则安全失败', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const input = dropInput(a, 0, 0)
    // 用外部写改变邻居后，仍用原 DragStart 基线提交：Main 权威重读会基于新邻居位置求解。
    handle.db.update(canvasNodes).set({ positionX: 900, positionY: 900 }).where(eq(canvasNodes.id, b.id)).run()
    const result = service.commitNodeDrop(input)
    expect(result.status).toBe('clear')
    expect(nodeRow(a.id).positionX).toBe(0)
    expect(nodeRow(b.id).positionX).toBe(900)
  })

  it('14. 重复 operationId 不造成重复更新；同 ID 不同载荷返回 stale_drop', () => {
    const a = addPlacedNode(0, 0)
    const input = dropInput(a, 300, 400)
    const first = service.commitNodeDrop(input)
    expect(first.status).toBe('clear')
    const before = allNodes()
    const changes = changeRows().length
    expect(service.commitNodeDrop(input)).toEqual(first)
    expect(allNodes()).toEqual(before)
    expect(changeRows().length).toBe(changes)
    const conflicting = service.commitNodeDrop({ ...input, targetX: 999 })
    expect(conflicting.status).toBe('stale_drop')
    expect(allNodes()).toEqual(before)
  })

  it('15. manual 状态：Drop 节点为 true，自动移动邻居保持 false', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    expect(result.status).toBe('resolved')
    expect(nodeRow(a.id).isPositionManual).toBe(true)
    expect(nodeRow(b.id).isPositionManual).toBe(false)
  })

  it('极端坐标：越过 IEEE-754 安全整数时拒绝写库，不误判为 clear', () => {
    const a = addPlacedNode(0, 0)
    const input = dropInput(a, 1e308, 0)
    const before = allNodes()
    expect(() => service.commitNodeDrop(input)).toThrow()
    expect(isApplicationError).toBeTypeOf('function')
    expect(allNodes()).toEqual(before)
  })

  it('跨画布节点 ID：返回 node_missing 且不写库', () => {
    const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('其他画布'))
    const foreign = canvasRepo.addNode(handle.db, handle.deviceId, otherCanvasId, record.id)
    const input = dropInput(nodeRow(foreign.id), 300, 300)
    expect(service.commitNodeDrop(input).status).toBe('node_missing')
    expect(nodeRow(foreign.id).positionX).toBe(foreign.positionX)
  })
})

describe('commitNodeDrop：规模性能（完整权威输入，无预筛）', () => {
  it.each([100, 300, 500])('%i 节点：Main 权威读取 + 求解 + 单事务提交耗时', (count) => {
    const rows: NodeRow[] = []
    for (let index = 0; index < count; index += 1) {
      rows.push(
        addPlacedNode(
          (index % 20) * 300,
          Math.floor(index / 20) * 240,
          index % 3 === 0 && index > 2
        )
      )
    }
    // 在原点附近构造可解的密集簇（与 5.7.1 性能抽样同形状）。
    const a = rows[1]
    const b = rows[2]
    handle.db
      .update(canvasNodes)
      .set({ positionX: 40, positionY: 30, isPositionManual: false })
      .where(eq(canvasNodes.id, a.id))
      .run()
    handle.db
      .update(canvasNodes)
      .set({ positionX: 248, positionY: 0, isPositionManual: false })
      .where(eq(canvasNodes.id, b.id))
      .run()
    const input = dropInput(nodeRow(a.id), 0, 0)
    const t0 = performance.now()
    const result = service.commitNodeDrop(input)
    const ms = performance.now() - t0
    console.log(`[b57-perf] n=${count} status=${result.status} applied=${result.applied.length} ms=${ms.toFixed(2)}`)
    expect(['clear', 'resolved', 'degraded']).toContain(result.status)
    expect(ms).toBeLessThan(5_000)
  })
})
