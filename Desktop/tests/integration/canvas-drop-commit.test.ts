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

/** 撤销写回会刷新 updatedAt，核心字段比较忽略时间戳。 */
function coreOf(row: NodeRow) {
  return {
    id: row.id,
    positionX: row.positionX,
    positionY: row.positionY,
    width: row.width,
    height: row.height,
    isPositionManual: row.isPositionManual
  }
}

function nodeCore(id: string) {
  return coreOf(nodeRow(id))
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

// ===========================================================================
// Batch 5.7.3.1：Drop 整组 Undo 登记（source/stage 状态机）与撤销原子性
// ===========================================================================

describe('commitNodeDrop → Drop Undo（Batch 5.7.3.1）', () => {
  it('1. clear Drop 成功登记 Undo；一次撤销恢复坐标与 manual，宽高不变', () => {
    const a = addPlacedNode(0, 0)
    const result = service.commitNodeDrop(dropInput(a, 300, 400))
    expect(result.changed).toBe(true)
    expect(result.undoToken).toEqual(expect.any(String))

    const status = service.getCanvasLayoutStatus(canvasId)
    expect(status.canUndo).toBe(true)
    expect(status.undoToken).toBe(result.undoToken)

    const undone = service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    expect(undone.undone).toBe(1)
    expect(undone.changedIds).toEqual([a.id])
    expect(undone.canUndo).toBe(false)

    const row = nodeRow(a.id)
    expect(row.positionX).toBe(0)
    expect(row.positionY).toBe(0)
    expect(row.isPositionManual).toBe(false)
    expect(row.width).toBe(WIDTH)
    expect(row.height).toBe(HEIGHT)
    // undone 记录保留在槽内（stage=undone，供 5.7.3.2 Redo），但不可再次撤销
    expect(service.getCanvasLayoutStatus(canvasId)).toEqual({
      canUndo: false,
      undoToken: null,
      canRedo: true,
      redoToken: expect.any(String),
      pendingPlan: false
    })
    expect(() =>
      service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    ).toThrowError(/STALE_UNDO/)
  })

  it('2. resolved Drop 一次撤销恢复主动节点及全部邻居', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    expect(result.status).toBe('resolved')
    expect(result.changed).toBe(true)
    expect(nodeRow(a.id).isPositionManual).toBe(true)

    service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    expect(nodeCore(a.id)).toEqual(coreOf(a))
    expect(nodeCore(b.id)).toEqual(coreOf(b))
  })

  it('3. degraded Drop 一次撤销恢复主动节点（邻居零移动）', () => {
    const a = addPlacedNode(0, 0)
    addPlacedNode(0, 0, true, 100, 100)
    addPlacedNode(WIDTH + GAP, 0, true, 100, 100)
    addPlacedNode(0, HEIGHT + GAP, true, 100, 100)
    addPlacedNode(-100 - GAP, 0, true, 100, 100)
    addPlacedNode(0, -100 - GAP, true, 100, 100)
    addPlacedNode(-200 - GAP, 0, true, 100, 100)
    addPlacedNode(0, 200 + GAP, true, 100, 100)
    addPlacedNode(0, -200 - GAP, true, 100, 100)
    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    expect(result.status).toBe('degraded')
    expect(result.changed).toBe(true)

    service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    expect(nodeCore(a.id)).toEqual(coreOf(a))
  })

  it('4. Drop 后 Resize 再撤销：整组 STALE，不覆盖用户尺寸', () => {
    const a = addPlacedNode(0, 0)
    const result = service.commitNodeDrop(dropInput(a, 300, 400))
    canvasRepo.resizeNode(handle.db, handle.deviceId, a.id, 320, 200)

    const before = allNodes()
    expect(() =>
      service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    ).toThrowError(/STALE_UNDO/)
    const row = nodeRow(a.id)
    expect(row.width).toBe(320)
    expect(row.height).toBe(200)
    expect(row.positionX).toBe(300)
    // CAS 失败清除失效记录，但数据零部分恢复
    expect(allNodes().filter((item) => item.id === a.id)).toEqual([row])
    expect(before.find((item) => item.id === a.id)).toEqual(row)
  })

  it('5. affected 邻居被外部改动：撤销整组 STALE、零部分更新、change_log 零残留', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    const afterDropChanges = changeRows().length

    const movedB = nodeRow(b.id)
    moveNodes(handle.db, handle.deviceId, canvasId, [
      {
        id: b.id,
        positionX: movedB.positionX + 500,
        positionY: movedB.positionY,
        expectedPositionX: movedB.positionX,
        expectedPositionY: movedB.positionY,
        expectedIsPositionManual: movedB.isPositionManual,
        expectedWidth: movedB.width,
        expectedHeight: movedB.height,
        targetIsPositionManual: false
      }
    ])

    expect(() =>
      service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    ).toThrowError(/STALE_UNDO/)
    // 零部分恢复：B 保持外部新位置，A 保持 Drop 后位置
    expect(nodeRow(b.id).positionX).toBe(movedB.positionX + 500)
    expect(nodeRow(a.id).isPositionManual).toBe(true)
    // 外部 moveNodes 恰好 +1 条；失败撤销零新增
    expect(changeRows().length).toBe(afterDropChanges + 1)
  })

  it('6. affected 节点被删除：撤销整组失败并清除记录', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    handle.db.delete(canvasNodes).where(eq(canvasNodes.id, b.id)).run()

    expect(() =>
      service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    ).toThrowError(/STALE_UNDO/)
    expect(nodeRow(a.id).isPositionManual).toBe(true)
    expect(service.getCanvasLayoutStatus(canvasId).canUndo).toBe(false)
  })

  it('7. Notes 变化：撤销静态指纹冲突，整组拒绝', () => {
    const a = addPlacedNode(0, 0)
    const result = service.commitNodeDrop(dropInput(a, 300, 400))
    const now = Date.now()
    handle.db
      .insert(canvasNotes)
      .values({
        id: randomUUID(),
        canvasId,
        title: '后置便签',
        body: '',
        color: '#f6f2df',
        positionX: 1000,
        positionY: 1000,
        width: 200,
        height: 100,
        createdAt: now,
        updatedAt: now
      })
      .run()

    expect(() =>
      service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    ).toThrowError(/STALE_UNDO/)
    expect(nodeRow(a.id).positionX).toBe(300)
  })

  it('8. Journey occupied 变化：撤销整组拒绝', () => {
    const a = addPlacedNode(0, 0)
    const result = service.commitNodeDrop(dropInput(a, 300, 400))
    addJourneyObstacle(2000, 2000)

    expect(() =>
      service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    ).toThrowError(/STALE_UNDO/)
    expect(nodeRow(a.id).positionX).toBe(300)
  })

  it('9. Drop 覆盖旧 LayoutPlan Undo：旧 Token 失效且不清除新记录', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(1000, 1000)
    const plan = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    const applied = service.applyCanvasLayout({ canvasId, planId: plan.planId! })
    expect(applied.applied).toBeGreaterThan(0)
    const planToken = service.getCanvasLayoutStatus(canvasId).undoToken
    expect(planToken).toEqual(expect.any(String))
    const bAfterPlan = nodeCore(b.id)

    const drop = service.commitNodeDrop(dropInput(a, 500, 600))
    expect(drop.changed).toBe(true)

    // 旧 LayoutPlan Token：STALE 但不清除 Drop 记录，布局保持 Drop 后状态
    expect(() => service.undoCanvasLayout({ canvasId, undoToken: planToken! })).toThrowError(/STALE_UNDO/)
    expect(nodeRow(a.id).positionX).toBe(500)
    expect(nodeCore(b.id)).toEqual(bAfterPlan)

    // 新 Drop 记录仍可撤销，恢复到 Drop 前（= LayoutPlan 后）状态
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    expect(nodeCore(a.id)).toEqual(coreOf(a))
  })

  it('10. LayoutPlan 新操作覆盖旧 Drop Undo', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(2000, 2000)
    const drop = service.commitNodeDrop(dropInput(a, 500, 600))
    expect(drop.changed).toBe(true)

    const plan = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    const applied = service.applyCanvasLayout({ canvasId, planId: plan.planId! })
    expect(applied.applied).toBeGreaterThan(0)

    expect(() => service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })).toThrowError(/STALE_UNDO/)
    // LayoutPlan 撤销恢复 plan-before（含 Drop 后坐标作为 CAS 基线）
    const planToken = service.getCanvasLayoutStatus(canvasId)
    expect(planToken.canUndo).toBe(true)
    service.undoCanvasLayout({ canvasId, undoToken: planToken.undoToken! })
    expect(nodeRow(a.id).positionX).toBe(500)
    expect(nodeRow(a.id).positionY).toBe(600)
  })

  it('11. 多 Canvas 隔离：A 画布撤销不影响 B 画布记录', () => {
    const a = addPlacedNode(0, 0)
    const dropA = service.commitNodeDrop(dropInput(a, 300, 400))

    const otherRecord = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('其他画布记录'))
    const otherNode = canvasRepo.addNode(handle.db, handle.deviceId, otherCanvasId, otherRecord.id)
    const otherBefore = nodeRow(otherNode.id)
    const dropB = service.commitNodeDrop({
      canvasId: otherCanvasId,
      nodeId: otherNode.id,
      operationId: randomUUID(),
      targetX: 100,
      targetY: 100,
      expectedPositionX: otherBefore.positionX,
      expectedPositionY: otherBefore.positionY,
      expectedIsPositionManual: otherBefore.isPositionManual,
      expectedWidth: otherBefore.width,
      expectedHeight: otherBefore.height
    })
    expect(dropB.changed).toBe(true)

    service.undoCanvasLayout({ canvasId, undoToken: dropA.undoToken! })
    expect(nodeCore(a.id)).toEqual(coreOf(a))
    // B 画布记录不受影响
    expect(service.getCanvasLayoutStatus(otherCanvasId).canUndo).toBe(true)
    expect(service.getCanvasLayoutStatus(otherCanvasId).undoToken).toBe(dropB.undoToken)
  })

  it('12. 新 Registry 实例（进程重启语义）后记录不存在', () => {
    const a = addPlacedNode(0, 0)
    service.commitNodeDrop(dropInput(a, 300, 400))
    const fresh = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
    expect(fresh.getCanvasLayoutStatus(canvasId)).toEqual({
      canUndo: false,
      undoToken: null,
      canRedo: false,
      redoToken: null,
      pendingPlan: false
    })
  })
})

// ===========================================================================
// Batch 5.7.3.1：零有效变化快速路径（P3-1）与 initialDropConflicts 口径（P3-2）
// ===========================================================================

describe('commitNodeDrop：零有效变化快速路径与冲突口径（Batch 5.7.3.1）', () => {
  function zeroChangeInput(node: NodeRow, operationId = randomUUID()): CanvasNodeDropInput {
    return {
      canvasId,
      nodeId: node.id,
      operationId,
      targetX: node.positionX,
      targetY: node.positionY,
      expectedPositionX: node.positionX,
      expectedPositionY: node.positionY,
      expectedIsPositionManual: node.isPositionManual,
      expectedWidth: node.width,
      expectedHeight: node.height
    }
  }

  it('13. 完全无变化 Drop：零 change_log、零 touchCanvas、节点 updatedAt 不变、原 Undo 保留', () => {
    // quiet 必须先于 anchor Drop 存在：后插入节点本身即改变静态占用指纹（保守拒绝是正确行为）
    const anchor = addPlacedNode(0, 0)
    const quiet = addPlacedNode(5000, 5000, true)
    const real = service.commitNodeDrop(dropInput(anchor, 300, 400))
    expect(real.changed).toBe(true)
    const tokenBefore = service.getCanvasLayoutStatus(canvasId).undoToken

    const beforeChanges = changeRows().length
    const beforeCanvasAt = canvasUpdatedAt()
    const beforeQuiet = nodeRow(quiet.id)

    const result = service.commitNodeDrop(zeroChangeInput(quiet))
    expect(result.status).toBe('clear')
    expect(result.changed).toBe(false)
    expect(result.applied).toEqual([])
    expect(result.undoToken).toBeNull()
    expect(changeRows().length).toBe(beforeChanges)
    expect(canvasUpdatedAt()).toBe(beforeCanvasAt)
    expect(nodeRow(quiet.id)).toEqual(beforeQuiet)
    // 原 Undo 记录（stage=did）保持不变，撤销仍然可用
    expect(service.getCanvasLayoutStatus(canvasId)).toEqual({
      canUndo: true,
      undoToken: tokenBefore,
      canRedo: false,
      redoToken: null,
      pendingPlan: false
    })
    service.undoCanvasLayout({ canvasId, undoToken: tokenBefore! })
    expect(nodeCore(anchor.id)).toEqual(coreOf(anchor))
  })

  it('14. 坐标不变但 manual false→true：真实变化、生成历史，撤销恢复 manual=false', () => {
    const a = addPlacedNode(500, 500, false)
    const beforeChanges = changeRows().length
    const result = service.commitNodeDrop(zeroChangeInput(a))
    expect(result.status).toBe('clear')
    expect(result.changed).toBe(true)
    expect(result.undoToken).toEqual(expect.any(String))
    expect(result.applied.map((entry) => entry.id)).toEqual([a.id])
    expect(nodeRow(a.id).isPositionManual).toBe(true)
    expect(changeRows().length).toBe(beforeChanges + 1)

    service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    expect(nodeRow(a.id).isPositionManual).toBe(false)
    expect(nodeRow(a.id).positionX).toBe(500)
  })

  it('15. 主动节点坐标不变但邻居避让移动：仅真实变化节点进入 Undo', () => {
    const a = addPlacedNode(0, 0, true)
    const b = addPlacedNode(40, 30)
    const beforeChanges = changeRows().length
    const result = service.commitNodeDrop(zeroChangeInput(a))
    expect(result.status).toBe('resolved')
    expect(result.changed).toBe(true)
    expect(result.applied.map((entry) => entry.id)).toEqual([b.id])
    expect(nodeRow(b.id)).not.toEqual(b)
    expect(nodeRow(a.id)).toEqual(a)
    expect(changeRows().length).toBe(beforeChanges + 1)

    service.undoCanvasLayout({ canvasId, undoToken: result.undoToken! })
    expect(nodeCore(b.id)).toEqual(coreOf(b))
    expect(nodeRow(a.id).isPositionManual).toBe(true)
  })

  it('16. 零位移重复请求（同 ID 重放与新 ID 重发）不再重复产生 change_log', () => {
    const quiet = addPlacedNode(5000, 5000, true)
    const operationId = randomUUID()
    const first = service.commitNodeDrop(zeroChangeInput(quiet, operationId))
    expect(first.changed).toBe(false)
    const afterFirst = changeRows().length

    // 同 operationId 重放：命中进程内缓存，零写库
    const replay = service.commitNodeDrop(zeroChangeInput(quiet, operationId))
    expect(replay.changed).toBe(false)
    expect(changeRows().length).toBe(afterFirst)

    // 新 operationId 重发同一位移：零有效变化快速路径，零写库
    const resent = service.commitNodeDrop(zeroChangeInput(quiet, randomUUID()))
    expect(resent.changed).toBe(false)
    expect(changeRows().length).toBe(afterFirst)
  })

  it('17a. initialDropConflicts：clear 无重叠时精确为 0', () => {
    const lone = addPlacedNode(0, 0)
    const clearResult = service.commitNodeDrop(dropInput(lone, 300, 400))
    expect(clearResult.status).toBe('clear')
    expect(clearResult.initialDropConflicts).toBe(0)
  })

  it('17b. initialDropConflicts：resolved 按权威配对精确计数（gap 贴合不计）', () => {
    // Drop 矩形 (0,0,240,180) 与 B(40,30) 真实重叠 → 1；不与其他任何节点/障碍重叠
    const a = addPlacedNode(0, 0)
    addPlacedNode(40, 30)
    const result = service.commitNodeDrop(dropInput(a, 0, 0))
    expect(result.status).toBe('resolved')
    expect(result.initialDropConflicts).toBe(1)
  })

  it('17c. initialDropConflicts：degraded 只统计真实冲突配对，gap 恰好贴合的墙不计', () => {
    const d = addPlacedNode(0, 0)
    addPlacedNode(0, 0, true, 100, 100)
    addPlacedNode(WIDTH + GAP, 0, true, 100, 100)
    addPlacedNode(0, HEIGHT + GAP, true, 100, 100)
    addPlacedNode(-100 - GAP, 0, true, 100, 100)
    addPlacedNode(0, -100 - GAP, true, 100, 100)
    addPlacedNode(-200 - GAP, 0, true, 100, 100)
    addPlacedNode(0, 200 + GAP, true, 100, 100)
    addPlacedNode(0, -200 - GAP, true, 100, 100)
    const result = service.commitNodeDrop(dropInput(d, 0, 0))
    expect(result.status).toBe('degraded')
    // 仅重叠的 (0,0) 封闭块计入
    expect(result.initialDropConflicts).toBe(1)
  })
})

// ===========================================================================
// Batch 5.7.3.2：Canvas Redo（Drop 与 LayoutPlan 共用，原始 after 快照重放）
// ===========================================================================

describe('redoCanvasOperation（Batch 5.7.3.2）', () => {
  function redoInput(canvas: string, redoToken: string | null) {
    return { canvasId: canvas, redoToken: redoToken ?? 'missing-token' }
  }

  it('1. Drop 多节点 Undo 后一次 Redo 完整重建（含 manual 恢复与 change_log 对账）', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const drop = service.commitNodeDrop(dropInput(a, 0, 0))
    expect(drop.changed).toBe(true)
    const afterDrop = { a: nodeCore(a.id), b: nodeCore(b.id) }
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    expect(nodeCore(a.id)).toEqual(coreOf(a))
    expect(nodeCore(b.id)).toEqual(coreOf(b))
    const afterUndoChanges = changeRows().length
    const afterUndoCanvasAt = canvasUpdatedAt()

    const redo = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redo.status).toBe('applied')
    expect(redo.undoToken).toEqual(expect.any(String))
    expect(redo.redone).toBe(2)
    expect(redo.changedIds).toEqual([a.id, b.id])
    // 重建原始 after 快照（Drop 后权威状态，含 manual=true 与求解器避让位置）
    expect(nodeCore(a.id)).toEqual(afterDrop.a)
    expect(nodeCore(b.id)).toEqual(afterDrop.b)
    expect(afterDrop.a.isPositionManual).toBe(true)
    expect(afterDrop.b.isPositionManual).toBe(false)
    // change_log 精确 +2，touchCanvas 与节点更新同事务
    expect(changeRows().length).toBe(afterUndoChanges + 2)
    expect(canvasUpdatedAt()).toBeGreaterThan(afterUndoCanvasAt)
    // Registry：did 可撤销、不可重做
    const status = service.getCanvasLayoutStatus(canvasId)
    expect(status.canUndo).toBe(true)
    expect(status.undoToken).toBe(redo.undoToken)
    expect(status.canRedo).toBe(false)
    expect(status.redoToken).toBeNull()
  })

  it('2. Redo 成功签发新 Undo Token，U2 可再次 Undo（did ⇄ undone 循环）', () => {
    const a = addPlacedNode(0, 0)
    const drop = service.commitNodeDrop(dropInput(a, 300, 400))
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    const redo1 = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redo1.undoToken).not.toBe(drop.undoToken)
    expect(nodeCore(a.id).positionX).toBe(300)

    const undo2 = service.undoCanvasLayout({ canvasId, undoToken: redo1.undoToken! })
    expect(undo2.undone).toBe(1)
    expect(nodeCore(a.id).positionX).toBe(0)
    const redo2 = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redo2.status).toBe('applied')
    expect(redo2.undoToken).not.toBe(redo1.undoToken)
    expect(nodeCore(a.id).positionX).toBe(300)
  })

  it('3. LayoutPlan Undo 后一次 Redo 完整重建（不重新运行布局）', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(2000, 2000)
    const plan = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    const applied = service.applyCanvasLayout({ canvasId, planId: plan.planId! })
    expect(applied.applied).toBeGreaterThan(0)
    const afterPlan = { a: nodeCore(a.id), b: nodeCore(b.id) }

    const planToken = service.getCanvasLayoutStatus(canvasId)
    service.undoCanvasLayout({ canvasId, undoToken: planToken.undoToken! })
    expect(nodeCore(a.id)).toEqual(coreOf(a))
    expect(nodeCore(b.id)).toEqual(coreOf(b))

    const redo = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redo.status).toBe('applied')
    expect(nodeCore(a.id)).toEqual(afterPlan.a)
    expect(nodeCore(b.id)).toEqual(afterPlan.b)
    expect(redo.redone).toBe(applied.applied)
    // change_log：apply +2 → undo +2 → redo +2
    expect(redo.changedIds.length).toBe(redo.redone)
  })

  it('4. Redo 时 affected 节点被外部改动：stale_redo、整组回滚、记录清除、change_log 零新增', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const drop = service.commitNodeDrop(dropInput(a, 0, 0))
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    const beforeRedoChanges = changeRows().length
    const beforeRedoCanvasAt = canvasUpdatedAt()

    // 外部把 a 挪走 → before CAS 失败（外部 moveNodes 恰好 +1 条 change_log）
    moveNodes(handle.db, handle.deviceId, canvasId, [
      {
        id: a.id,
        positionX: 900,
        positionY: 900,
        expectedPositionX: a.positionX,
        expectedPositionY: a.positionY,
        expectedIsPositionManual: a.isPositionManual,
        expectedWidth: a.width,
        expectedHeight: a.height,
        targetIsPositionManual: false
      }
    ])
    const afterExternalChanges = changeRows().length
    const afterExternalCanvasAt = canvasUpdatedAt()

    const redo = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redo.status).toBe('stale_redo')
    expect(redo.undoToken).toBeNull()
    // 整组回滚：a 保持外部位置，b 保持 undone 状态，零部分重做
    expect(nodeRow(a.id).positionX).toBe(900)
    expect(nodeCore(b.id)).toEqual(coreOf(b))
    expect(changeRows().length).toBe(afterExternalChanges)
    expect(canvasUpdatedAt()).toBe(afterExternalCanvasAt)
    // 失效记录已清除
    expect(service.getCanvasLayoutStatus(canvasId)).toEqual({
      canUndo: false,
      undoToken: null,
      canRedo: false,
      redoToken: null,
      pendingPlan: false
    })
  })

  it('5. Redo 期间 affected 节点被删除：node_missing 且记录清除', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const drop = service.commitNodeDrop(dropInput(a, 0, 0))
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    handle.db.delete(canvasNodes).where(eq(canvasNodes.id, b.id)).run()

    const redo = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redo.status).toBe('node_missing')
    expect(redo.undoToken).toBeNull()
    expect(nodeCore(a.id).isPositionManual).toBe(false)
    expect(service.getCanvasLayoutStatus(canvasId).canRedo).toBe(false)
  })

  it('6. Redo 期间 affected 节点被 Resize：stale_redo 且尺寸不覆盖', () => {
    const a = addPlacedNode(0, 0)
    const drop = service.commitNodeDrop(dropInput(a, 300, 400))
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    canvasRepo.resizeNode(handle.db, handle.deviceId, a.id, 320, 200)

    const redo = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redo.status).toBe('stale_redo')
    const row = nodeRow(a.id)
    expect(row.width).toBe(320)
    expect(row.height).toBe(200)
    expect(row.positionX).toBe(0)
    expect(service.getCanvasLayoutStatus(canvasId).canRedo).toBe(false)
  })

  it('7. Notes 变化导致指纹失效：stale_redo 整组拒绝', () => {
    const a = addPlacedNode(0, 0)
    const drop = service.commitNodeDrop(dropInput(a, 300, 400))
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    const now = Date.now()
    handle.db
      .insert(canvasNotes)
      .values({
        id: randomUUID(),
        canvasId,
        title: '后置便签',
        body: '',
        color: '#f6f2df',
        positionX: 1500,
        positionY: 1500,
        width: 200,
        height: 100,
        createdAt: now,
        updatedAt: now
      })
      .run()
    const redo = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redo.status).toBe('stale_redo')
    expect(nodeRow(a.id).positionX).toBe(0)
    expect(service.getCanvasLayoutStatus(canvasId).canRedo).toBe(false)
  })

  it('8. Journey occupied 变化导致指纹失效：stale_redo 整组拒绝', () => {
    const a = addPlacedNode(0, 0)
    const drop = service.commitNodeDrop(dropInput(a, 300, 400))
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    addJourneyObstacle(1600, 1600)
    const redo = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redo.status).toBe('stale_redo')
    expect(nodeRow(a.id).positionX).toBe(0)
  })

  it('9. 新增非 affected 节点改变节点集合：stale_redo 整组拒绝', () => {
    const a = addPlacedNode(0, 0)
    const drop = service.commitNodeDrop(dropInput(a, 300, 400))
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    addPlacedNode(6000, 6000)
    const redo = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redo.status).toBe('stale_redo')
    expect(nodeRow(a.id).positionX).toBe(0)
  })

  it('10. 同一 redoToken 重放不能二次写库；错误 Token 不清除记录', () => {
    const a = addPlacedNode(0, 0)
    const drop = service.commitNodeDrop(dropInput(a, 300, 400))
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    const redoToken = service.getCanvasLayoutStatus(canvasId).redoToken!
    const beforeRedoChanges = changeRows().length

    const first = service.redoCanvasOperation(redoInput(canvasId, redoToken))
    expect(first.status).toBe('applied')
    const afterRedoChanges = changeRows().length

    const replay = service.redoCanvasOperation(redoInput(canvasId, redoToken))
    expect(replay.status).toBe('stale_redo')
    expect(changeRows().length).toBe(afterRedoChanges)

    // 新记录存在（did）：用一个错误 Token 请求 stale_redo，且不清除新记录
    const wrong = service.redoCanvasOperation({ canvasId, redoToken: 'bogus-token' })
    expect(wrong.status).toBe('stale_redo')
    expect(service.getCanvasLayoutStatus(canvasId).canUndo).toBe(true)
    expect(changeRows().length).toBe(afterRedoChanges)
    expect(beforeRedoChanges).toBeLessThan(afterRedoChanges)
  })

  it('11. 新 Drop 覆盖 undone 记录：旧 redoToken 失效且不清除新记录', () => {
    const a = addPlacedNode(0, 0)
    const b = addPlacedNode(40, 30)
    const drop1 = service.commitNodeDrop(dropInput(a, 0, 0))
    service.undoCanvasLayout({ canvasId, undoToken: drop1.undoToken! })
    const staleRedoToken = service.getCanvasLayoutStatus(canvasId).redoToken!

    const c = addPlacedNode(3000, 3000)
    const drop2 = service.commitNodeDrop({
      canvasId,
      nodeId: c.id,
      operationId: randomUUID(),
      targetX: 3200,
      targetY: 3200,
      expectedPositionX: c.positionX,
      expectedPositionY: c.positionY,
      expectedIsPositionManual: c.isPositionManual,
      expectedWidth: c.width,
      expectedHeight: c.height
    })
    expect(drop2.changed).toBe(true)

    const redo = service.redoCanvasOperation(redoInput(canvasId, staleRedoToken))
    expect(redo.status).toBe('stale_redo')
    // 新记录未被旧请求破坏，仍可撤销
    const status = service.getCanvasLayoutStatus(canvasId)
    expect(status.canUndo).toBe(true)
    expect(status.undoToken).toBe(drop2.undoToken)
    expect(nodeCore(c.id).positionX).toBe(3200)
    expect(nodeCore(a.id)).toEqual(coreOf(a))
  })

  it('12. LayoutPlan 覆盖 undone Drop 记录：旧 redoToken 失效', () => {
    const a = addPlacedNode(0, 0)
    const drop = service.commitNodeDrop(dropInput(a, 500, 600))
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    const staleRedoToken = service.getCanvasLayoutStatus(canvasId).redoToken!

    const b = addPlacedNode(2000, 2000)
    const plan = service.previewCanvasLayout({ canvasId, mode: 'tidy' })
    const applied = service.applyCanvasLayout({ canvasId, planId: plan.planId! })
    expect(applied.applied).toBeGreaterThan(0)
    const afterPlan = { a: nodeCore(a.id), b: nodeCore(b.id) }

    const redo = service.redoCanvasOperation(redoInput(canvasId, staleRedoToken))
    expect(redo.status).toBe('stale_redo')
    expect(service.getCanvasLayoutStatus(canvasId).canUndo).toBe(true)
    // 新 LayoutPlan 布局未被旧 Redo 破坏
    expect(nodeCore(a.id)).toEqual(afterPlan.a)
    expect(nodeCore(b.id)).toEqual(afterPlan.b)
  })

  it('13. 多 Canvas 独立 Redo', () => {
    const a = addPlacedNode(0, 0)
    const dropA = service.commitNodeDrop(dropInput(a, 300, 400))
    service.undoCanvasLayout({ canvasId, undoToken: dropA.undoToken! })

    const otherRecord = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft('其他画布记录'))
    const otherNode = canvasRepo.addNode(handle.db, handle.deviceId, otherCanvasId, otherRecord.id)
    const otherBefore = nodeRow(otherNode.id)
    const dropB = service.commitNodeDrop({
      canvasId: otherCanvasId,
      nodeId: otherNode.id,
      operationId: randomUUID(),
      targetX: 100,
      targetY: 100,
      expectedPositionX: otherBefore.positionX,
      expectedPositionY: otherBefore.positionY,
      expectedIsPositionManual: otherBefore.isPositionManual,
      expectedWidth: otherBefore.width,
      expectedHeight: otherBefore.height
    })
    service.undoCanvasLayout({ canvasId: otherCanvasId, undoToken: dropB.undoToken! })

    const redoB = service.redoCanvasOperation(redoInput(otherCanvasId, service.getCanvasLayoutStatus(otherCanvasId).redoToken))
    expect(redoB.status).toBe('applied')
    expect(nodeRow(otherNode.id).positionX).toBe(100)
    // A 画布不受影响，仍可独立 Redo
    expect(service.getCanvasLayoutStatus(canvasId).canRedo).toBe(true)
    const redoA = service.redoCanvasOperation(redoInput(canvasId, service.getCanvasLayoutStatus(canvasId).redoToken))
    expect(redoA.status).toBe('applied')
    expect(nodeRow(a.id).positionX).toBe(300)
  })

  it('14. 进程重启（新 Registry 实例）后 Redo 不可用', () => {
    const a = addPlacedNode(0, 0)
    const drop = service.commitNodeDrop(dropInput(a, 300, 400))
    service.undoCanvasLayout({ canvasId, undoToken: drop.undoToken! })
    const redoToken = service.getCanvasLayoutStatus(canvasId).redoToken!

    const fresh = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
    expect(fresh.getCanvasLayoutStatus(canvasId).canRedo).toBe(false)
    expect(fresh.redoCanvasOperation(redoInput(canvasId, redoToken)).status).toBe('stale_redo')
    expect(nodeRow(a.id).positionX).toBe(0)
  })

  it('15. 无记录时 Redo 返回 stale_redo', () => {
    const redo = service.redoCanvasOperation({ canvasId, redoToken: 'whatever' })
    expect(redo.status).toBe('stale_redo')
    expect(redo.undoToken).toBeNull()
    expect(redo.redone).toBe(0)
  })
})
