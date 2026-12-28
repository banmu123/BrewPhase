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
      canvasId: CANVAS_ID,
      sourcePlanId: plan.planId,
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
      canvasId: CANVAS_ID,
      sourcePlanId: planA.planId,
      occupiedFingerprint: 'fp-a',
      entries: []
    })
    reg.setUndo({
      undoToken: 'undo-b',
      canvasId: OTHER_CANVAS,
      sourcePlanId: planB.planId,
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
