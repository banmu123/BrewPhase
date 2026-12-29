import { describe, expect, it } from 'vitest'
import { CanvasLayoutRegistry } from '../../src/main/application/canvas/canvas-layout'
import { buildCanvasGraphLayout, type CanvasGraphNode } from '../../src/shared/domain/canvas-graph-layout'
import {
  computeCanvasLayoutDigest,
  validateCanvasLayoutPlan,
  type CanvasLayoutPlan
} from '../../src/shared/domain/canvas-layout-plan'
import { intersects, type Rect } from '../../src/shared/domain/placement'

const CANVAS_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_CANVAS = '22222222-2222-4222-8222-222222222222'

function node(index: number, overrides: Partial<CanvasGraphNode> = {}): CanvasGraphNode {
  return {
    id: `node-${index}`,
    recordId: `record-${index}`,
    positionX: index * 300,
    positionY: 0,
    width: 220,
    height: 170,
    isPositionManual: false,
    ...overrides
  }
}

function makePlan(overrides: Partial<CanvasLayoutPlan> = {}): CanvasLayoutPlan {
  const base = {
    planId: 'plan-1',
    canvasId: CANVAS_ID,
    mode: 'tidy' as const,
    overridePinned: false,
    moves: [
      {
        nodeId: 'node-1',
        before: { positionX: 300, positionY: 0, isPositionManual: false },
        after: { positionX: 0, positionY: 0 },
        expectedWidth: 220,
        expectedHeight: 170
      },
      {
        nodeId: 'node-2',
        before: { positionX: 600, positionY: 0, isPositionManual: false },
        after: { positionX: 236, positionY: 0 },
        expectedWidth: 220,
        expectedHeight: 170
      }
    ],
    skippedPinned: 0,
    unpinnedNodeIds: [],
    unchangedCount: 0,
    occupiedFingerprint: 'fp-a',
    layoutError: null
  }
  return { ...base, digest: computeCanvasLayoutDigest(base), ...overrides }
}

function withDigest(plan: CanvasLayoutPlan): CanvasLayoutPlan {
  const { digest: _ignored, ...rest } = plan
  return { ...rest, digest: computeCanvasLayoutDigest(rest) }
}

function snapshot(overrides: {
  nodeCanvasById?: Map<string, string>
  staticRects?: Rect[]
  occupiedFingerprint?: string
} = {}) {
  return {
    canvasId: CANVAS_ID,
    nodeCanvasById: overrides.nodeCanvasById ?? new Map([
      ['node-1', CANVAS_ID],
      ['node-2', CANVAS_ID]
    ]),
    staticRects: overrides.staticRects ?? [],
    occupiedFingerprint: overrides.occupiedFingerprint ?? 'fp-a'
  }
}

describe('canvas graph layout (Batch 4)', () => {
  it('is deterministic for tidy and restore with identical input', () => {
    const nodes = [node(1), node(2), node(3), node(4)]
    const edges = [
      { fromNodeId: 'node-1', toNodeId: 'node-4' },
      { fromNodeId: 'node-2', toNodeId: 'node-4' }
    ]
    const input = { mode: 'restore' as const, nodes, edges, occupied: [] }
    expect(buildCanvasGraphLayout(input)).toEqual(buildCanvasGraphLayout(input))
    expect(buildCanvasGraphLayout({ ...input, mode: 'tidy' })).toEqual(
      buildCanvasGraphLayout({ ...input, mode: 'tidy' })
    )
  })

  it('never moves pinned nodes and avoids their real rectangles', () => {
    const nodes = [
      node(0, { positionX: 0, positionY: 0 }),
      node(1, { positionX: 0, positionY: 0, isPositionManual: true }),
      node(2, { positionX: 0, positionY: 0 })
    ]
    const layout = buildCanvasGraphLayout({
      mode: 'restore',
      nodes,
      edges: [],
      occupied: [{ x: 1000, y: 1000, width: 220, height: 180 }],
      pinnedIds: ['node-1']
    })
    expect(layout.layoutError).toBeNull()
    expect(layout.skippedPinnedIds).toEqual(['node-1'])
    const pinnedRect = { x: 0, y: 0, width: 220, height: 170 }
    for (const result of layout.results) {
      expect(result.id).not.toBe('node-1')
      expect(intersects({ ...result, width: 220, height: 170 }, pinnedRect)).toBe(false)
    }
  })

  it('produces non-overlapping planned rectangles', () => {
    const nodes = Array.from({ length: 12 }, (_, index) =>
      node(index, { positionX: (index % 3) * 100, positionY: Math.floor(index / 3) * 100 })
    )
    const layout = buildCanvasGraphLayout({ mode: 'tidy', nodes, edges: [], occupied: [] })
    expect(layout.layoutError).toBeNull()
    for (let i = 0; i < layout.results.length; i += 1) {
      for (let j = i + 1; j < layout.results.length; j += 1) {
        expect(
          intersects(
            { ...layout.results[i], width: 220, height: 170 },
            { ...layout.results[j], width: 220, height: 170 }
          )
        ).toBe(false)
      }
    }
  })

  it('rejects invalid coordinates and sizes before planning', () => {
    const invalid = buildCanvasGraphLayout({
      mode: 'tidy',
      nodes: [node(0, { positionX: Number.NaN })],
      edges: [],
      occupied: []
    })
    expect(invalid.layoutError).toContain('invalid node geometry')
    const badSize = buildCanvasGraphLayout({
      mode: 'restore',
      nodes: [node(0, { width: 0 })],
      edges: [],
      occupied: []
    })
    expect(badSize.layoutError).toContain('invalid node geometry')
    const badStatic = buildCanvasGraphLayout({
      mode: 'tidy',
      nodes: [node(0)],
      edges: [],
      occupied: [{ x: 0, y: 0, width: Infinity, height: 100 }]
    })
    expect(badStatic.layoutError).toContain('invalid static obstacle')
  })
})

describe('canvas layout plan validator (Batch 4)', () => {
  it('accepts a valid plan', () => {
    expect(validateCanvasLayoutPlan(makePlan(), snapshot())).toBeNull()
  })

  it('rejects stale occupied fingerprint and canvas mismatch', () => {
    expect(validateCanvasLayoutPlan(makePlan(), snapshot({ occupiedFingerprint: 'fp-b' }))).toContain(
      'obstacles changed'
    )
    expect(validateCanvasLayoutPlan(makePlan(), { ...snapshot(), canvasId: OTHER_CANVAS })).toContain(
      'canvas mismatch'
    )
  })

  it('rejects cross-canvas nodes and duplicate ids', () => {
    const cross = snapshot({ nodeCanvasById: new Map([['node-1', OTHER_CANVAS], ['node-2', CANVAS_ID]]) })
    expect(validateCanvasLayoutPlan(makePlan(), cross)).toContain('does not belong to canvas')
    const duplicate = makePlan()
    duplicate.moves[1].nodeId = 'node-1'
    expect(validateCanvasLayoutPlan(withDigest(duplicate), snapshot())).toContain('duplicate')
  })

  it('rejects non-finite / non-positive geometry and digest tampering', () => {
    const invalid = makePlan()
    invalid.moves[0].after.positionX = Number.POSITIVE_INFINITY
    expect(validateCanvasLayoutPlan(withDigest(invalid), snapshot())).toContain('invalid coordinate')
    const zeroSize = makePlan()
    zeroSize.moves[0].expectedWidth = -1
    expect(validateCanvasLayoutPlan(withDigest(zeroSize), snapshot())).toContain('invalid size')
    expect(validateCanvasLayoutPlan(makePlan({ digest: 'deadbeef' }), snapshot())).toContain('digest mismatch')
  })

  it('rejects moving pinned nodes without explicit override', () => {
    const pinned = makePlan()
    pinned.moves[0].before.isPositionManual = true
    expect(validateCanvasLayoutPlan(withDigest(pinned), snapshot())).toContain('without authorization')
  })

  it('rejects layout error and unpinned node set mismatch', () => {
    expect(validateCanvasLayoutPlan(makePlan({ layoutError: 'no valid layout' }), snapshot())).toContain(
      'layout error'
    )
    expect(
      validateCanvasLayoutPlan(withDigest(makePlan({ unpinnedNodeIds: ['node-1'] })), snapshot())
    ).toContain('unpinned node set mismatch')
  })
})

describe('CanvasLayoutRegistry 计划有效期与取消', () => {
  const T0 = 1_700_000_000_000

  function registry(now = T0): CanvasLayoutRegistry {
    return new CanvasLayoutRegistry(() => now)
  }

  it('TTL 边界一致：119999ms 有效，120000ms 与 120001ms 过期并清理', () => {
    const reg = registry()
    const plan = makePlan()
    reg.savePlan(plan, T0)
    expect(reg.getPlan(CANVAS_ID, plan.planId, T0 + 119_999)).toBeTruthy()
    expect(reg.hasPendingPlan(CANVAS_ID, T0 + 119_999)).toBe(true)
    expect(reg.consumePlan(CANVAS_ID, plan.planId, T0 + 119_999)).toBeTruthy()

    reg.savePlan(plan, T0)
    expect(reg.getPlan(CANVAS_ID, plan.planId, T0 + 120_000)).toBeNull()
    expect(reg.hasPendingPlan(CANVAS_ID, T0 + 120_000)).toBe(false)
    expect(reg.consumePlan(CANVAS_ID, plan.planId, T0 + 120_000)).toBeNull()

    reg.savePlan(plan, T0)
    expect(reg.getPlan(CANVAS_ID, plan.planId, T0 + 120_001)).toBeNull()
    expect(reg.hasPendingPlan(CANVAS_ID, T0 + 120_001)).toBe(false)
    expect(reg.consumePlan(CANVAS_ID, plan.planId, T0 + 120_001)).toBeNull()
  })

  it('取消计划后无法消费；重复取消幂等且不影响 Undo', () => {
    const reg = registry()
    const plan = makePlan()
    reg.savePlan(plan, T0)
    reg.setUndo({
      undoToken: 'undo-1',
      redoToken: null,
      canvasId: CANVAS_ID,
      source: 'layout-plan',
      stage: 'did',
      sourcePlanId: plan.planId,
      sourceOperationId: null,
      occupiedFingerprint: 'fp-a',
      entries: []
    })
    expect(reg.cancelPlan(CANVAS_ID, plan.planId)).toBe(true)
    expect(reg.cancelPlan(CANVAS_ID, plan.planId)).toBe(false)
    expect(reg.hasPendingPlan(CANVAS_ID)).toBe(false)
    expect(reg.consumePlan(CANVAS_ID, plan.planId)).toBeNull()
    expect(reg.getUndo(CANVAS_ID)?.undoToken).toBe('undo-1')
    expect(reg.cancelPlan(OTHER_CANVAS, plan.planId)).toBe(false)
  })

  it('不同 Canvas 的计划与 Undo 互不干扰', () => {
    const reg = registry()
    const planA = makePlan({ planId: 'plan-a', canvasId: CANVAS_ID })
    const planB = makePlan({ planId: 'plan-b', canvasId: OTHER_CANVAS })
    reg.savePlan(planA, T0)
    reg.savePlan(planB, T0)
    reg.setUndo({
      undoToken: 'undo-a',
      redoToken: null,
      canvasId: CANVAS_ID,
      source: 'layout-plan',
      stage: 'did',
      sourcePlanId: planA.planId,
      sourceOperationId: null,
      occupiedFingerprint: 'fp-a',
      entries: []
    })
    reg.setUndo({
      undoToken: 'undo-b',
      redoToken: null,
      canvasId: OTHER_CANVAS,
      source: 'layout-plan',
      stage: 'did',
      sourcePlanId: planB.planId,
      sourceOperationId: null,
      occupiedFingerprint: 'fp-a',
      entries: []
    })
    expect(reg.consumePlan(OTHER_CANVAS, planA.planId)).toBeNull()
    expect(reg.getPlan(CANVAS_ID, planB.planId)).toBeNull()
    expect(reg.getUndo(CANVAS_ID)?.undoToken).toBe('undo-a')
    expect(reg.getUndo(OTHER_CANVAS)?.undoToken).toBe('undo-b')
    expect(reg.consumePlan(CANVAS_ID, planA.planId)?.planId).toBe('plan-a')
    expect(reg.hasPendingPlan(OTHER_CANVAS)).toBe(true)
  })
})

describe('CanvasLayoutRegistry 统一操作记录（Batch 5.7.3.1：source / stage）', () => {
  function makeRecord(overrides?: Partial<Parameters<CanvasLayoutRegistry['setUndo']>[0]>) {
    return {
      undoToken: 'token-1',
      redoToken: null,
      canvasId: CANVAS_ID,
      source: 'drop-avoidance' as const,
      stage: 'did' as const,
      sourcePlanId: null,
      sourceOperationId: 'op-1',
      occupiedFingerprint: 'fp-1',
      entries: [
        {
          id: 'node-1',
          before: { positionX: 0, positionY: 0, isPositionManual: false },
          after: { positionX: 100, positionY: 50, isPositionManual: true },
          expectedWidth: 240,
          expectedHeight: 180
        }
      ],
      ...overrides
    }
  }

  it('接受 layout-plan 与 drop-avoidance 两种来源，新记录 stage=did 且 redoToken=null', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord({ source: 'layout-plan', sourcePlanId: 'plan-1', sourceOperationId: null }))
    expect(reg.getUndoable(CANVAS_ID)?.source).toBe('layout-plan')
    expect(reg.getUndoable(CANVAS_ID)?.stage).toBe('did')
    expect(reg.getUndoable(CANVAS_ID)?.redoToken).toBeNull()
    reg.setUndo(makeRecord({ undoToken: 'token-2', sourceOperationId: 'op-2' }))
    expect(reg.getUndoable(CANVAS_ID)?.source).toBe('drop-avoidance')
    expect(reg.getUndoable(CANVAS_ID)?.sourceOperationId).toBe('op-2')
    expect(reg.getUndoable(CANVAS_ID)?.undoToken).toBe('token-2')
  })

  it('不同 source 共用单槽：Drop 新记录覆盖旧 LayoutPlan Undo，反之亦然', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord({ undoToken: 'plan-token', source: 'layout-plan', sourcePlanId: 'p-1' }))
    reg.setUndo(makeRecord({ undoToken: 'drop-token', source: 'drop-avoidance', sourceOperationId: 'op-9' }))
    expect(reg.getUndoable(CANVAS_ID)?.undoToken).toBe('drop-token')
    expect(reg.getUndo(CANVAS_ID)?.sourcePlanId).toBeNull()
    reg.setUndo(
      makeRecord({ undoToken: 'plan-token-2', source: 'layout-plan', sourcePlanId: 'p-2', sourceOperationId: null })
    )
    expect(reg.getUndoable(CANVAS_ID)?.undoToken).toBe('plan-token-2')
    expect(reg.getUndo(CANVAS_ID)?.sourceOperationId).toBeNull()
  })

  it('markUndone：did → undone，签发 redoToken，entries 与 fingerprint 原样保留', () => {
    const reg = new CanvasLayoutRegistry()
    const record = makeRecord()
    reg.setUndo(record)
    const undone = reg.markUndone(CANVAS_ID, 'token-1')
    expect(undone).not.toBeNull()
    expect(undone?.stage).toBe('undone')
    expect(undone?.redoToken).toEqual(expect.any(String))
    expect(undone?.redoToken).not.toBe('')
    expect(undone?.entries).toEqual(record.entries)
    expect(undone?.occupiedFingerprint).toBe('fp-1')
    // undone 记录不再是可撤销记录
    expect(reg.getUndoable(CANVAS_ID)).toBeNull()
    expect(reg.getUndo(CANVAS_ID)?.stage).toBe('undone')
  })

  it('重复 markUndone 被拒绝；token 不匹配返回 null 且不清除记录', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord())
    expect(reg.markUndone(CANVAS_ID, 'wrong-token')).toBeNull()
    expect(reg.getUndo(CANVAS_ID)?.stage).toBe('did')
    expect(reg.markUndone(CANVAS_ID, 'token-1')?.stage).toBe('undone')
    // 已 undone：同一 token 不能再次翻转；记录保留（Redo 槽）
    expect(reg.markUndone(CANVAS_ID, 'token-1')).toBeNull()
    expect(reg.getUndo(CANVAS_ID)?.stage).toBe('undone')
    expect(reg.getUndo(CANVAS_ID)?.redoToken).toEqual(expect.any(String))
  })

  it('其他 Canvas 的 markUndone 不影响本 Canvas 记录；clearCanvas 清理全部', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord())
    expect(reg.markUndone(OTHER_CANVAS, 'token-1')).toBeNull()
    expect(reg.getUndoable(CANVAS_ID)?.stage).toBe('did')
    reg.setUndo(makeRecord({ undoToken: 'token-2', canvasId: OTHER_CANVAS }))
    expect(reg.getUndo(OTHER_CANVAS)?.undoToken).toBe('token-2')
    reg.clearCanvas(CANVAS_ID)
    expect(reg.getUndo(CANVAS_ID)).toBeNull()
    expect(reg.getUndoable(CANVAS_ID)).toBeNull()
    expect(reg.getUndo(OTHER_CANVAS)?.undoToken).toBe('token-2')
  })
})

describe('CanvasLayoutRegistry Redo（Batch 5.7.3.2）', () => {
  function makeRecord(overrides?: Partial<Parameters<CanvasLayoutRegistry['setUndo']>[0]>) {
    return {
      undoToken: 'token-1',
      redoToken: null,
      canvasId: CANVAS_ID,
      source: 'drop-avoidance' as const,
      stage: 'did' as const,
      sourcePlanId: null,
      sourceOperationId: 'op-1',
      occupiedFingerprint: 'fp-1',
      entries: [
        {
          id: 'node-1',
          before: { positionX: 0, positionY: 0, isPositionManual: false },
          after: { positionX: 100, positionY: 50, isPositionManual: true },
          expectedWidth: 240,
          expectedHeight: 180
        }
      ],
      ...overrides
    }
  }

  it('getRedoable 只返回 stage=undone 的记录；did 与无记录返回 null', () => {
    const reg = new CanvasLayoutRegistry()
    expect(reg.getRedoable(CANVAS_ID)).toBeNull()
    reg.setUndo(makeRecord())
    expect(reg.getRedoable(CANVAS_ID)).toBeNull()
    reg.markUndone(CANVAS_ID, 'token-1')
    const redoable = reg.getRedoable(CANVAS_ID)
    expect(redoable?.stage).toBe('undone')
    expect(redoable?.redoToken).toEqual(expect.any(String))
    expect(redoable?.entries).toEqual(makeRecord().entries)
    expect(redoable?.occupiedFingerprint).toBe('fp-1')
    expect(redoable?.source).toBe('drop-avoidance')
  })

  it('markRedone：undone → did，签发新 undoToken，redoToken 清空，快照保留', () => {
    const reg = new CanvasLayoutRegistry()
    const record = makeRecord()
    reg.setUndo(record)
    reg.markUndone(CANVAS_ID, 'token-1')
    const redoToken = reg.getRedoable(CANVAS_ID)!.redoToken!
    const redone = reg.markRedone(CANVAS_ID, redoToken)
    expect(redone).not.toBeNull()
    expect(redone?.stage).toBe('did')
    expect(redone?.undoToken).toEqual(expect.any(String))
    expect(redone?.undoToken).not.toBe('token-1')
    expect(redone?.redoToken).toBeNull()
    expect(redone?.entries).toEqual(record.entries)
    expect(redone?.occupiedFingerprint).toBe('fp-1')
    expect(reg.getUndoable(CANVAS_ID)?.undoToken).toBe(redone?.undoToken)
    expect(reg.getRedoable(CANVAS_ID)).toBeNull()
  })

  it('错误 redoToken：返回 null 且不修改记录', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord())
    reg.markUndone(CANVAS_ID, 'token-1')
    expect(reg.markRedone(CANVAS_ID, 'wrong-token')).toBeNull()
    expect(reg.getRedoable(CANVAS_ID)?.stage).toBe('undone')
    expect(reg.getRedoable(CANVAS_ID)?.undoToken).toBe('token-1')
  })

  it('同一 redoToken 二次 markRedone 被拒绝（did 阶段不可 Redo）', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord())
    reg.markUndone(CANVAS_ID, 'token-1')
    const redoToken = reg.getRedoable(CANVAS_ID)!.redoToken!
    expect(reg.markRedone(CANVAS_ID, redoToken)?.stage).toBe('did')
    expect(reg.markRedone(CANVAS_ID, redoToken)).toBeNull()
    expect(reg.getUndoable(CANVAS_ID)?.redoToken).toBeNull()
  })

  it('其他 Canvas 的 redoToken 不可操作本 Canvas 记录', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord())
    reg.markUndone(CANVAS_ID, 'token-1')
    const otherRedoToken = reg.getRedoable(CANVAS_ID)!.redoToken!
    reg.setUndo(makeRecord({ undoToken: 'token-2', canvasId: OTHER_CANVAS }))
    reg.markUndone(OTHER_CANVAS, 'token-2')
    // 拿 B 的 token 操作 A：被拒绝且 A 记录不变
    expect(reg.markRedone(CANVAS_ID, reg.getRedoable(OTHER_CANVAS)!.redoToken!)).toBeNull()
    expect(reg.getRedoable(CANVAS_ID)?.redoToken).toBe(otherRedoToken)
  })

  it('layout-plan 与 drop 来源共用同一 markRedone 状态机', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord({ source: 'layout-plan', sourcePlanId: 'p-1', sourceOperationId: null }))
    reg.markUndone(CANVAS_ID, 'token-1')
    expect(reg.markRedone(CANVAS_ID, reg.getRedoable(CANVAS_ID)!.redoToken!)?.source).toBe('layout-plan')
    reg.setUndo(makeRecord({ undoToken: 'token-2', sourceOperationId: 'op-2' }))
    reg.markUndone(CANVAS_ID, 'token-2')
    expect(reg.markRedone(CANVAS_ID, reg.getRedoable(CANVAS_ID)!.redoToken!)?.source).toBe('drop-avoidance')
  })

  it('新 setUndo 覆盖 undone 记录：旧 redoToken 失效且不翻转新记录', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord({ undoToken: 'token-1' }))
    reg.markUndone(CANVAS_ID, 'token-1')
    const oldRedoToken = reg.getRedoable(CANVAS_ID)!.redoToken!
    reg.setUndo(makeRecord({ undoToken: 'token-2', sourceOperationId: 'op-3' }))
    expect(reg.getRedoable(CANVAS_ID)).toBeNull()
    expect(reg.markRedone(CANVAS_ID, oldRedoToken)).toBeNull()
    expect(reg.getUndoable(CANVAS_ID)?.undoToken).toBe('token-2')
  })

  it('clearCanvas 清理 undone 记录；失效记录清理只影响匹配 Canvas', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord())
    reg.markUndone(CANVAS_ID, 'token-1')
    reg.setUndo(makeRecord({ undoToken: 'token-2', canvasId: OTHER_CANVAS }))
    reg.markUndone(OTHER_CANVAS, 'token-2')
    reg.clearUndo(CANVAS_ID)
    expect(reg.getUndo(CANVAS_ID)).toBeNull()
    expect(reg.getRedoable(OTHER_CANVAS)?.stage).toBe('undone')
  })
})

describe('CanvasLayoutRegistry 快照不可变性与精确清理（5.7.3.2 补充约束 §3/§4）', () => {
  function makeRecord(overrides?: Partial<Parameters<CanvasLayoutRegistry['setUndo']>[0]>) {
    return {
      undoToken: 'token-1',
      redoToken: null,
      canvasId: CANVAS_ID,
      source: 'drop-avoidance' as const,
      stage: 'did' as const,
      sourcePlanId: null,
      sourceOperationId: 'op-1',
      occupiedFingerprint: 'fp-1',
      entries: [
        {
          id: 'node-1',
          before: { positionX: 0, positionY: 0, isPositionManual: false },
          after: { positionX: 100, positionY: 50, isPositionManual: true },
          expectedWidth: 240,
          expectedHeight: 180
        }
      ],
      ...overrides
    }
  }

  it('读取方法返回深拷贝快照：外部修改不影响 Registry 内部记录', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord())
    const snapshot = reg.getUndoable(CANVAS_ID)!
    // 模拟调用者意外修改返回对象
    snapshot.undoToken = 'hacked'
    snapshot.source = 'layout-plan'
    snapshot.sourceOperationId = 'hacked-op'
    snapshot.occupiedFingerprint = 'hacked-fp'
    snapshot.entries[0]!.after.positionX = 99999
    snapshot.entries[0]!.before.isPositionManual = true

    const internal = reg.getUndoable(CANVAS_ID)!
    expect(internal).not.toBe(snapshot)
    expect(internal.undoToken).toBe('token-1')
    expect(internal.source).toBe('drop-avoidance')
    expect(internal.sourceOperationId).toBe('op-1')
    expect(internal.occupiedFingerprint).toBe('fp-1')
    expect(internal.entries[0]!.after).toEqual({ positionX: 100, positionY: 50, isPositionManual: true })
    expect(internal.entries[0]!.before).toEqual({ positionX: 0, positionY: 0, isPositionManual: false })
    // Token 转换仍按原值工作
    expect(reg.markUndone(CANVAS_ID, 'token-1')?.stage).toBe('undone')
  })

  it('getUndo / getRedoable 同样返回独立快照', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord())
    reg.markUndone(CANVAS_ID, 'token-1')
    const viaUndo = reg.getUndo(CANVAS_ID)!
    const viaRedo = reg.getRedoable(CANVAS_ID)!
    expect(viaUndo).not.toBe(viaRedo)
    viaUndo.entries[0]!.after.positionX = -1
    viaRedo.occupiedFingerprint = 'hacked'
    expect(reg.getUndo(CANVAS_ID)!.entries[0]!.after.positionX).toBe(100)
    expect(reg.getRedoable(CANVAS_ID)!.occupiedFingerprint).toBe('fp-1')
  })

  it('clearStaleRecord：canvasId + stage + token 三重全匹配才删除', () => {
    const reg = new CanvasLayoutRegistry()
    reg.setUndo(makeRecord())
    reg.markUndone(CANVAS_ID, 'token-1')
    const redoToken = reg.getRedoable(CANVAS_ID)!.redoToken!

    // stage 不匹配（当前 undone，请求 did）→ 保留
    expect(reg.clearStaleRecord(CANVAS_ID, { stage: 'did', token: redoToken })).toBe(false)
    expect(reg.getRedoable(CANVAS_ID)?.stage).toBe('undone')
    // token 不匹配 → 保留
    expect(reg.clearStaleRecord(CANVAS_ID, { stage: 'undone', token: 'wrong' })).toBe(false)
    expect(reg.getRedoable(CANVAS_ID)?.stage).toBe('undone')
    // 其他 canvas → 保留
    expect(reg.clearStaleRecord(OTHER_CANVAS, { stage: 'undone', token: redoToken })).toBe(false)
    // 全匹配 → 删除
    expect(reg.clearStaleRecord(CANVAS_ID, { stage: 'undone', token: redoToken })).toBe(true)
    expect(reg.getUndo(CANVAS_ID)).toBeNull()

    // did 记录按 undoToken 清理
    reg.setUndo(makeRecord({ undoToken: 'token-9', sourceOperationId: 'op-9' }))
    expect(reg.clearStaleRecord(CANVAS_ID, { stage: 'did', token: 'token-9' })).toBe(true)
    expect(reg.getUndo(CANVAS_ID)).toBeNull()
  })
})
