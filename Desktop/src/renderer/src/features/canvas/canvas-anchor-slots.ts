import type { CanvasEdge } from '@shared/contracts'
import {
  deriveAnchorSlotCapacity,
  deriveUndirectedEndpointSides,
  type AnchorSide,
  type AnchorSlot,
  type FormalNodeBox
} from '@shared/domain/canvas-edge-geometry'
import type { EdgeIndex } from './canvas-edge-index'

/**
 * CanvasEdge 槽位分配器（§24.3，Phase 2 仅处理无向 `canvas_edges`）。
 *
 * - `SlotMap` 以 `CanvasEdge.id` 为叶子键；两端独立分配（§24.3）。
 * - 不接收 Journey `backEdgeOf`；有向 backEdge 属后续集成阶段（§24.4）。
 * - 单侧容量 `maxDistinguishable` 由 `deriveAnchorPitch` 的容量规则决定；
 *   超出部分按固定侧序 `right → bottom → left → top` 溢出换侧；
 *   四侧饱和（或任一端未分配）的边不进入 `SlotMap`，计入
 *   `overflow.byReason.sideSaturated`。
 * - 分配结果为纯函数派生：输入不变时结果确定（排序键 = 对端 nodeId →
 *   relationshipType → edgeId），与输入数组顺序无关。
 */

export type SlotMap = ReadonlyMap<string, ReadonlyMap<AnchorSide, ReadonlyMap<string, AnchorSlot>>>

export type EdgeOverflowInfo = {
  total: number
  byReason: { sideSaturated: number }
}

const SIDE_CYCLE: readonly AnchorSide[] = ['right', 'bottom', 'left', 'top']

type SlotItem = { edgeId: string; counterpartId: string; relationshipType: string }

function compareItems(a: SlotItem, b: SlotItem): number {
  if (a.counterpartId !== b.counterpartId) return a.counterpartId < b.counterpartId ? -1 : 1
  if (a.relationshipType !== b.relationshipType) return a.relationshipType < b.relationshipType ? -1 : 1
  if (a.edgeId !== b.edgeId) return a.edgeId < b.edgeId ? -1 : 1
  return 0
}

/**
 * FormalNodeBox 合法性（P2-1）：坐标有限、宽高有限且为正、id 非空，
 * 且 Map key 必须与 box.id 一致。非法节点盒一律视为零容量，不分配任何槽位。
 */
function isValidFormalNodeBox(mapKey: string, box: FormalNodeBox | undefined): box is FormalNodeBox {
  if (!box) return false
  if (typeof mapKey !== 'string' || mapKey.length === 0) return false
  if (typeof box.id !== 'string' || box.id.length === 0 || box.id !== mapKey) return false
  if (!Number.isFinite(box.positionX) || !Number.isFinite(box.positionY)) return false
  if (!Number.isFinite(box.width) || !Number.isFinite(box.height)) return false
  if (box.width <= 0 || box.height <= 0) return false
  return true
}

function maxSlotsForSide(box: FormalNodeBox, side: AnchorSide): number {
  const sideLength = side === 'left' || side === 'right' ? box.height : box.width
  return deriveAnchorSlotCapacity(sideLength)
}

export function buildAnchorSlots(params: {
  edges: readonly CanvasEdge[]
  edgeIndex: EdgeIndex
  nodeBoxes: ReadonlyMap<string, FormalNodeBox>
}): { slotMap: SlotMap; overflow: EdgeOverflowInfo } {
  const { edges, edgeIndex, nodeBoxes } = params
  const edgeById = new Map(edges.map((edge) => [edge.id, edge]))

  // 稳定输入顺序：按 edgeId 升序遍历，分配结果不依赖调用方数组顺序。
  const validEdgeIds = [...edgeIndex.validEdgeIds].sort()
  const buckets = new Map<string, Map<AnchorSide, SlotItem[]>>()

  const push = (nodeId: string, side: AnchorSide, item: SlotItem): void => {
    let bySide = buckets.get(nodeId)
    if (!bySide) {
      bySide = new Map<AnchorSide, SlotItem[]>()
      buckets.set(nodeId, bySide)
    }
    let list = bySide.get(side)
    if (!list) {
      list = []
      bySide.set(side, list)
    }
    list.push(item)
  }

  for (const edgeId of validEdgeIds) {
    const edge = edgeById.get(edgeId)
    const endpoints = edgeIndex.byEdge.get(edgeId)
    if (!edge || !endpoints) continue
    const boxA = nodeBoxes.get(endpoints.fromNodeId)
    const boxB = nodeBoxes.get(endpoints.toNodeId)
    // 非法 / 缺失节点盒：不为该边分配槽位（随后计入 overflow），绝不产生 NaN 槽位。
    if (!isValidFormalNodeBox(endpoints.fromNodeId, boxA) ||
        !isValidFormalNodeBox(endpoints.toNodeId, boxB)) {
      continue
    }
    // 默认侧与几何内核共用 canonical 推导，保证分配侧与绘制侧一致。
    const sides = deriveUndirectedEndpointSides(boxA, boxB)
    if (!sides) continue // 无法规范化（如无 ID 且几何重合）：不分配 → 计入 overflow
    push(endpoints.fromNodeId, sides.sideOfA, {
      edgeId,
      counterpartId: endpoints.toNodeId,
      relationshipType: edge.relationshipType
    })
    push(endpoints.toNodeId, sides.sideOfB, {
      edgeId,
      counterpartId: endpoints.fromNodeId,
      relationshipType: edge.relationshipType
    })
  }

  const nodeIds = [...buckets.keys()].sort()

  // 1) 单侧稳定排序 + 容量截断；超额项进入该节点的换侧队列。
  const overflowByNode = new Map<string, SlotItem[]>()
  for (const nodeId of nodeIds) {
    const box = nodeBoxes.get(nodeId)
    const bySide = buckets.get(nodeId)
    if (!box || !bySide) continue
    const overflow: SlotItem[] = []
    for (const side of SIDE_CYCLE) {
      const items = bySide.get(side)
      if (!items || items.length === 0) continue
      items.sort(compareItems)
      const capacity = maxSlotsForSide(box, side)
      if (items.length <= capacity) continue
      overflow.push(...items.slice(capacity))
      bySide.set(side, items.slice(0, capacity))
    }
    if (overflow.length > 0) {
      overflow.sort(compareItems)
      overflowByNode.set(nodeId, overflow)
    }
  }

  // 2) 换侧：按固定侧序寻找仍有容量的侧面；四侧饱和则保持未分配。
  for (const nodeId of nodeIds) {
    const overflow = overflowByNode.get(nodeId)
    const box = nodeBoxes.get(nodeId)
    const bySide = buckets.get(nodeId)
    if (!overflow || !box || !bySide) continue
    for (const item of overflow) {
      for (const side of SIDE_CYCLE) {
        const list = bySide.get(side) ?? []
        if (list.some((existing) => existing.edgeId === item.edgeId)) break
        if (list.length >= maxSlotsForSide(box, side)) continue
        list.push(item)
        bySide.set(side, list)
        break
      }
    }
  }

  // 3) 两端齐备才有效：任一端未分配时清理另一端的槽位（§24.3 场景 4/5）。
  const endpointCount = new Map<string, number>()
  for (const bySide of buckets.values()) {
    for (const items of bySide.values()) {
      for (const item of items) {
        endpointCount.set(item.edgeId, (endpointCount.get(item.edgeId) ?? 0) + 1)
      }
    }
  }
  for (const bySide of buckets.values()) {
    for (const [side, items] of bySide) {
      const kept = items.filter((item) => (endpointCount.get(item.edgeId) ?? 0) === 2)
      if (kept.length === 0) bySide.delete(side)
      else if (kept.length !== items.length) bySide.set(side, kept)
    }
  }

  // 4) 组装 SlotMap：每侧按稳定排序赋 index / count。
  const slotMap = new Map<string, ReadonlyMap<AnchorSide, ReadonlyMap<string, AnchorSlot>>>()
  const seenEdges = new Set<string>()
  for (const nodeId of nodeIds) {
    const bySide = buckets.get(nodeId)
    if (!bySide) continue
    const nodeSlotMap = new Map<AnchorSide, ReadonlyMap<string, AnchorSlot>>()
    for (const side of SIDE_CYCLE) {
      const items = bySide.get(side)
      if (!items || items.length === 0) continue
      const sorted = [...items].sort(compareItems)
      const edgeSlots = new Map<string, AnchorSlot>()
      sorted.forEach((item, index) => {
        edgeSlots.set(item.edgeId, { index, count: sorted.length, side })
        seenEdges.add(item.edgeId)
      })
      nodeSlotMap.set(side, edgeSlots)
    }
    if (nodeSlotMap.size > 0) slotMap.set(nodeId, nodeSlotMap)
  }

  const overflowCount = validEdgeIds.filter((edgeId) => !seenEdges.has(edgeId)).length
  return {
    slotMap,
    overflow: { total: overflowCount, byReason: { sideSaturated: overflowCount } }
  }
}
