/**
 * Record 节点 Drop 后局部避让求解器（Phase 3 Batch 5.7.1）。
 *
 * 纯函数：世界坐标输入与输出，无 IO、无数据库、无 IPC、无时间、无随机、不修改输入对象。
 * 输入是已完成 Batch 5.6 软吸附的 Drop 目标与当前节点/静态障碍布局；
 * 输出是确定的、有界的邻近自动布局节点位移计划。
 *
 * 坐标与间距语义：
 * - 复用 `placement.ts` 的 `Rect` 与 `intersects(a, b, gap)`：间距 < gap 判冲突，
 *   间距 == gap 或 > gap 判不冲突；默认 gap 复用 `PLACEMENT.gap`（16）。
 * - Drop 节点是绝对锚点，任何情况下都不移动；`isPositionManual === true` 的节点、
 *   静态障碍（Notes / Journey occupied）与局部边界外的节点均为不可移动障碍。
 * - 只有 `isPositionManual === false` 且原始矩形完整位于局部边界内的普通节点可被自动移动。
 * - 局部边界是以 Drop 矩形四边各外扩 `LOCAL_SEARCH_MARGIN` 的矩形，**包含边界**。
 * - 单节点最大位移按欧氏距离计算，**包含边界**；深度 1 表示直接与被拖节点冲突，
 *   深度 2 表示被已规划移动的节点推动，**不超过** `MAX_PROPAGATION_DEPTH`。
 *
 * 搜索策略：确定性有界 DFS + 完整计划评分。
 * - 每步只处理一个冲突节点（冲突数降序 → 传播深度升序 → ID 字典序）；
 * - 候选位置仅沿 Right → Down → Left → Up 四方向贴阻挡矩形边缘生成，禁止对角；
 * - 候选中仅排除与不可移动障碍（含已规划目标）的冲突，允许与尚未规划的可移动节点
 *   冲突并作为下一步的连锁依赖；已规划节点不得重复移动，从而杜绝循环；
 * - 当「Drop 与已规划节点」对所有节点/静态障碍都不再违反最小间距时，得到完整合法方案；
 * - 搜索状态数与评估计划数均有硬上限；无完整合法方案时返回 degraded 且 moves 为空。
 */

import { intersects, PLACEMENT, type Rect } from './placement'

export const MAX_MOVED_NODES = 6
export const MAX_PROPAGATION_DEPTH = 2
export const MAX_SINGLE_NODE_SHIFT = 320
export const LOCAL_SEARCH_MARGIN = 640

/**
 * 局部搜索边界：以 Drop 矩形四边各外扩 `LOCAL_SEARCH_MARGIN` 的矩形，**包含边界**。
 * 该纯函数同时供下游 5.7.2 校验使用，保证边界语义只有一处定义。
 */
export function canvasDropAvoidanceLocalBounds(drop: CanvasDropAvoidanceDrop): Rect {
  return inflate(
    { x: drop.x, y: drop.y, width: drop.width, height: drop.height },
    LOCAL_SEARCH_MARGIN
  )
}

/** 矩形是否完整位于局部搜索边界内（包含边界）。 */
export function isInsideCanvasDropAvoidanceBounds(
  rect: Rect,
  drop: CanvasDropAvoidanceDrop
): boolean {
  return containsRect(canvasDropAvoidanceLocalBounds(drop), rect)
}

/** 最小间距复用已验证的布局常量，不复制魔法数字。 */
export const CANVAS_DROP_AVOIDANCE_GAP = PLACEMENT.gap
/** 候选方向顺序（禁止对角移动）。 */
export const CANVAS_DROP_AVOIDANCE_DIRECTIONS = ['right', 'down', 'left', 'up'] as const
export type CanvasDropAvoidanceDirection = (typeof CANVAS_DROP_AVOIDANCE_DIRECTIONS)[number]

const DIRECTION_RANK: Record<CanvasDropAvoidanceDirection, number> = {
  right: 0,
  down: 1,
  left: 2,
  up: 3
}

/** 每个节点保留的候选位置上限（去重、排序后截断）。 */
const MAX_CANDIDATES_PER_NODE = 24
/** DFS 访问状态硬上限，保证最坏搜索规模可控。 */
const MAX_SEARCH_STATES = 2000
/** 参与评分的完整合法方案硬上限。 */
const MAX_PLANS_EVALUATED = 200

/** 已完成 Batch 5.6 软吸附的 Drop 节点（绝对锚点）。 */
export type CanvasDropAvoidanceDrop = {
  id: string
  x: number
  y: number
  width: number
  height: number
}

/** 当前画布上的普通 Record 节点（与数据库列语义一致）。 */
export type CanvasDropAvoidanceNode = {
  id: string
  positionX: number
  positionY: number
  width: number
  height: number
  isPositionManual: boolean
}

export type CanvasDropAvoidanceInput = {
  drop: CanvasDropAvoidanceDrop
  nodes: readonly CanvasDropAvoidanceNode[]
  /** Notes / Journey occupied 等不可移动静态障碍矩形。 */
  staticObstacles?: readonly Rect[]
  /** 最小间距；缺省使用 PLACEMENT.gap。 */
  gap?: number
}

export type CanvasDropAvoidanceMove = {
  id: string
  from: { x: number; y: number }
  to: { x: number; y: number }
}

export type CanvasDropAvoidancePlan = {
  /** 仅包含邻近自动布局节点，不包含 Drop 节点；degraded 时必为空。 */
  moves: CanvasDropAvoidanceMove[]
  /** 无法解决的 Drop 相关初始冲突数；clear / resolved 时为 0。 */
  unresolvedConflicts: number
  status: 'clear' | 'resolved' | 'degraded'
}

type TaggedRect = {
  id: string | null
  rect: Rect
  kind: 'drop' | 'static' | 'fixedNode' | 'movableNode'
}

type PlannedMove = {
  x: number
  y: number
  depth: number
  direction: CanvasDropAvoidanceDirection
}

type Violation = {
  anchorId: string
  blockerId: string | null
  blockerRect: Rect
  blockerKind: TaggedRect['kind']
  blockerDepth: number
}

type SearchState = {
  planned: Map<string, PlannedMove>
}

type ScoredPlan = {
  moves: CanvasDropAvoidanceMove[]
  directions: CanvasDropAvoidanceDirection[]
  totalDistSq: number
  maxDist: number
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isValidRect(rect: Rect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  )
}

function inflate(rect: Rect, pad: number): Rect {
  return {
    x: rect.x - pad,
    y: rect.y - pad,
    width: rect.width + pad * 2,
    height: rect.height + pad * 2
  }
}

/** 包含边界的矩形包含判断。 */
function containsRect(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

function rectOfNode(node: CanvasDropAvoidanceNode): Rect {
  return { x: node.positionX, y: node.positionY, width: node.width, height: node.height }
}

/** 确定性计划全序比较：总分平方和 → 最大单节点位移 → 方向序 → 节点 ID 序 → 目标坐标序。 */
function comparePlans(a: ScoredPlan, b: ScoredPlan): number {
  if (a.totalDistSq !== b.totalDistSq) return a.totalDistSq - b.totalDistSq
  if (a.maxDist !== b.maxDist) return a.maxDist - b.maxDist
  for (let index = 0; index < a.directions.length; index += 1) {
    const rankA = DIRECTION_RANK[a.directions[index]]
    const rankB = DIRECTION_RANK[b.directions[index]]
    if (rankA !== rankB) return rankA - rankB
  }
  const idsA = a.moves.map((move) => move.id).join('\u0000')
  const idsB = b.moves.map((move) => move.id).join('\u0000')
  const byId = compareText(idsA, idsB)
  if (byId !== 0) return byId
  const coordsA = a.moves.flatMap((move) => [move.to.x, move.to.y])
  const coordsB = b.moves.flatMap((move) => [move.to.x, move.to.y])
  for (let index = 0; index < coordsA.length; index += 1) {
    if (coordsA[index] !== coordsB[index]) return coordsA[index] - coordsB[index]
  }
  return 0
}

/**
 * 计算局部避让计划。
 *
 * 返回 `clear` 表示 Drop 没有需要处理的邻近冲突；`resolved` 表示找到完整合法方案；
 * `degraded` 表示不存在满足全部限制的完整方案，此时 `moves` 必为空，用户 Drop 仍应照常提交。
 */
export function computeCanvasDropAvoidance(input: CanvasDropAvoidanceInput): CanvasDropAvoidancePlan {
  const degraded = (unresolvedConflicts = 0): CanvasDropAvoidancePlan => ({
    moves: [],
    unresolvedConflicts,
    status: 'degraded'
  })

  const dropRect: Rect = {
    x: input.drop.x,
    y: input.drop.y,
    width: input.drop.width,
    height: input.drop.height
  }
  if (!isValidRect(dropRect)) return degraded()

  const gap =
    input.gap === undefined || !Number.isFinite(input.gap) || input.gap < 0
      ? CANVAS_DROP_AVOIDANCE_GAP
      : input.gap
  const localBounds = inflate(dropRect, LOCAL_SEARCH_MARGIN)

  const nodesById = new Map<string, CanvasDropAvoidanceNode>()
  let duplicateId = false
  for (const node of input.nodes) {
    // Renderer 的 nodes 通常包含被拖动的 Drop 节点自身；其权威位置由 drop 提供，不重复登记。
    if (node.id === input.drop.id) continue
    if (nodesById.has(node.id)) {
      duplicateId = true
      break
    }
    nodesById.set(node.id, node)
  }
  if (duplicateId || !input.drop.id) return degraded()

  // 全部节点参与碰撞判断；仅 isPositionManual=false 且原始矩形完整位于局部边界内的节点可移动。
  const movableIds = new Set<string>()
  const tagged: TaggedRect[] = [{ id: input.drop.id, rect: dropRect, kind: 'drop' }]
  for (const rect of input.staticObstacles ?? []) {
    if (isValidRect(rect)) tagged.push({ id: null, rect, kind: 'static' })
  }
  for (const node of input.nodes) {
    const rect = rectOfNode(node)
    if (!isValidRect(rect)) continue
    const canMove = !node.isPositionManual && containsRect(localBounds, rect)
    if (canMove) movableIds.add(node.id)
    tagged.push({ id: node.id, rect, kind: canMove ? 'movableNode' : 'fixedNode' })
  }
  tagged.sort(
    (a, b) =>
      compareText(a.id ?? '', b.id ?? '') ||
      a.rect.x - b.rect.x ||
      a.rect.y - b.rect.y ||
      a.rect.width - b.rect.width ||
      a.rect.height - b.rect.height
  )

  const violates = (a: Rect, b: Rect): boolean => intersects(a, b, gap)

  // 初始 Drop 冲突数：仅统计 Drop 与其余有效矩形之间违反最小间距的组合。
  let initialConflicts = 0
  for (const item of tagged) {
    if (item.id === input.drop.id) continue
    if (violates(dropRect, item.rect)) initialConflicts += 1
  }
  if (initialConflicts === 0) {
    return { moves: [], unresolvedConflicts: 0, status: 'clear' }
  }

  const blockerScope = inflate(localBounds, gap)
  const localTagged = tagged.filter((item) => intersects(item.rect, blockerScope))

  /** 节点在当前搜索状态下的有效矩形（已规划节点取目标位置，否则取原始位置）。 */
  const effectiveRect = (id: string | null, state: SearchState): Rect | null => {
    if (id === null) return null
    if (id === input.drop.id) return dropRect
    const planned = state.planned.get(id)
    if (planned) {
      const node = nodesById.get(id)
      if (!node) return null
      return { x: planned.x, y: planned.y, width: node.width, height: node.height }
    }
    const node = nodesById.get(id)
    return node ? rectOfNode(node) : null
  }

  /** 当前状态中所有「Drop 或已规划节点」参与的间距违规。 */
  const findViolations = (state: SearchState): Violation[] => {
    const anchors: Array<{ id: string; rect: Rect; depth: number }> = [
      { id: input.drop.id, rect: dropRect, depth: 0 }
    ]
    for (const [id, planned] of state.planned) {
      const node = nodesById.get(id)
      if (!node) continue
      anchors.push({
        id,
        rect: { x: planned.x, y: planned.y, width: node.width, height: node.height },
        depth: planned.depth
      })
    }
    anchors.sort((a, b) => compareText(a.id, b.id))

    const result: Violation[] = []
    for (const anchor of anchors) {
      for (const item of tagged) {
        if (item.id === anchor.id) continue
        // 已规划节点必须使用其目标矩形参与碰撞，不能继续用原始矩形。
        const rect = effectiveRect(item.id, state) ?? item.rect
        if (!violates(anchor.rect, rect)) continue
        result.push({
          anchorId: anchor.id,
          blockerId: item.id,
          blockerRect: rect,
          blockerKind: item.kind,
          blockerDepth: anchor.depth + 1
        })
      }
    }
    return result
  }

  /** 为指定可移动节点生成确定性候选位置。 */
  const candidatesFor = (node: CanvasDropAvoidanceNode, state: SearchState): Array<{ x: number; y: number; direction: CanvasDropAvoidanceDirection }> => {
    const current: Rect = rectOfNode(node)
    const immovable: Rect[] = [dropRect]
    for (const item of tagged) {
      if (item.id === input.drop.id) continue
      if (item.kind === 'static' || item.kind === 'fixedNode') immovable.push(item.rect)
    }
    // 候选边缘来源包含 Drop、静态障碍、固定/可移动节点原始位置，以及已规划节点的目标位置。
    const edgeBlockers: Array<{ id: string | null; rect: Rect }> = []
    for (const item of localTagged) {
      const rect = effectiveRect(item.id, state) ?? item.rect
      if (intersects(rect, blockerScope)) edgeBlockers.push({ id: item.id, rect })
    }
    for (const [id, planned] of state.planned) {
      const plannedNode = nodesById.get(id)
      if (!plannedNode) continue
      const rect: Rect = {
        x: planned.x,
        y: planned.y,
        width: plannedNode.width,
        height: plannedNode.height
      }
      immovable.push(rect)
      if (intersects(rect, blockerScope)) edgeBlockers.push({ id, rect })
    }

    const seen = new Set<string>()
    const raw: Array<{ x: number; y: number; direction: CanvasDropAvoidanceDirection; distSq: number }> = []
    for (const blocker of edgeBlockers) {
      if (blocker.id === node.id) continue
      const b = blocker.rect
      const options: Array<{ x: number; y: number; direction: CanvasDropAvoidanceDirection }> = [
        { x: b.x + b.width + gap, y: current.y, direction: 'right' },
        { x: current.x, y: b.y + b.height + gap, direction: 'down' },
        { x: b.x - current.width - gap, y: current.y, direction: 'left' },
        { x: current.x, y: b.y - current.height - gap, direction: 'up' }
      ]
      for (const option of options) {
        const key = `${option.x}:${option.y}`
        if (seen.has(key)) continue
        seen.add(key)
        const target: Rect = { x: option.x, y: option.y, width: current.width, height: current.height }
        const dx = option.x - current.x
        const dy = option.y - current.y
        if (
          !Number.isFinite(dx) ||
          !Number.isFinite(dy) ||
          Math.hypot(dx, dy) > MAX_SINGLE_NODE_SHIFT ||
          !containsRect(localBounds, target)
        ) {
          continue
        }
        if (immovable.some((other) => violates(target, other))) continue
        raw.push({ x: option.x, y: option.y, direction: option.direction, distSq: dx * dx + dy * dy })
      }
    }
    raw.sort(
      (a, b) =>
        a.distSq - b.distSq ||
        DIRECTION_RANK[a.direction] - DIRECTION_RANK[b.direction] ||
        a.x - b.x ||
        a.y - b.y
    )
    return raw.slice(0, MAX_CANDIDATES_PER_NODE).map(({ x, y, direction }) => ({ x, y, direction }))
  }

  let statesVisited = 0
  let plansEvaluated = 0
  // 用容器保存最优方案，避免闭包赋值不被 TypeScript 控制流追踪。
  const bestHolder: { plan: ScoredPlan | null } = { plan: null }

  const scorePlan = (state: SearchState): ScoredPlan => {
    const entries = [...state.planned.entries()].sort((a, b) => compareText(a[0], b[0]))
    const moves: CanvasDropAvoidanceMove[] = []
    const directions: CanvasDropAvoidanceDirection[] = []
    let totalDistSq = 0
    let maxDist = 0
    for (const [id, move] of entries) {
      const node = nodesById.get(id)!
      const dx = move.x - node.positionX
      const dy = move.y - node.positionY
      const distSq = dx * dx + dy * dy
      totalDistSq += distSq
      maxDist = Math.max(maxDist, Math.sqrt(distSq))
      moves.push({
        id,
        from: { x: node.positionX, y: node.positionY },
        to: { x: move.x, y: move.y }
      })
      directions.push(move.direction)
    }
    return { moves, directions, totalDistSq, maxDist }
  }

  const dfs = (state: SearchState): void => {
    if (statesVisited >= MAX_SEARCH_STATES || plansEvaluated >= MAX_PLANS_EVALUATED) return
    statesVisited += 1

    const violations = findViolations(state)
    if (violations.length === 0) {
      const candidate = scorePlan(state)
      plansEvaluated += 1
      if (!bestHolder.plan || comparePlans(candidate, bestHolder.plan) < 0) {
        bestHolder.plan = candidate
      }
      return
    }
    if (state.planned.size >= MAX_MOVED_NODES) return

    // 固定障碍或已规划节点参与的违规无法再消解，当前分支必然无解。
    const candidates = new Map<string, { depth: number; conflictCount: number }>()
    for (const violation of violations) {
      if (
        violation.blockerKind === 'drop' ||
        violation.blockerKind === 'static' ||
        violation.blockerKind === 'fixedNode' ||
        violation.blockerId === null
      ) {
        return
      }
      if (!movableIds.has(violation.blockerId) || state.planned.has(violation.blockerId)) return
      if (violation.blockerDepth > MAX_PROPAGATION_DEPTH) return
      const previous = candidates.get(violation.blockerId)
      candidates.set(violation.blockerId, {
        depth: Math.min(previous?.depth ?? violation.blockerDepth, violation.blockerDepth),
        conflictCount: (previous?.conflictCount ?? 0) + 1
      })
    }
    if (candidates.size === 0) return

    // 冲突程度优先 → 传播深度升序 → 节点 ID 字典序。
    const ordered = [...candidates.entries()].sort(
      (a, b) =>
        b[1].conflictCount - a[1].conflictCount ||
        a[1].depth - b[1].depth ||
        compareText(a[0], b[0])
    )
    const [targetId, targetInfo] = ordered[0]
    const targetNode = nodesById.get(targetId)
    if (!targetNode) return

    for (const option of candidatesFor(targetNode, state)) {
      const next = new Map(state.planned)
      next.set(targetId, { ...option, depth: targetInfo.depth })
      dfs({ planned: next })
      if (statesVisited >= MAX_SEARCH_STATES || plansEvaluated >= MAX_PLANS_EVALUATED) break
    }
  }

  dfs({ planned: new Map() })

  const best = bestHolder.plan
  if (!best) return degraded(initialConflicts)
  return { moves: best.moves, unresolvedConflicts: 0, status: 'resolved' }
}
