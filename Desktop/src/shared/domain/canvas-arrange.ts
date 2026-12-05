import { nextNodeOrigin, type Rect } from './placement'

/**
 * 画布节点的分组重排（`arrange_canvas_nodes` 的唯一计算）。
 *
 * 输入是**分组方案**（哪几个记录是一组），输出是每个节点的新世界坐标：
 * - 组内排成紧凑网格（GROUP_COLUMNS 列），同一组的卡片聚成一簇；
 * - 组与组之间垂直堆叠成带，带间距明显大于组内间距——分组一眼可辨；
 * - 整体落位用 `nextNodeOrigin` 避开未入组的节点与便签（它们保持原位）。
 *
 * 纯函数：同一份输入永远得到同一份坐标（重开画布不跳位）；
 * 坐标由 BrewPhase 计算，AI/调用方只给分组语义、不给坐标。
 */

/** 组内每行几列：节点宽约 240，3 列 ≈ 770px，簇状观感。 */
export const GROUP_COLUMNS = 3
/** 组内单元格间距。 */
export const GROUP_GAP = 16
/** 组与组之间的垂直带间距（明显大于组内，分组才读得出来）。 */
export const GROUP_BAND_GAP = 96

export type ArrangeGroup = {
  label?: string
  recordIds: string[]
}

export type ArrangeNode = {
  id: string
  recordId: string
  width: number
  height: number
  /** 当前坐标：未入组节点用它避让，入组节点的旧位置不参与。 */
  positionX: number
  positionY: number
}

export type ArrangeResult = {
  id: string
  x: number
  y: number
}

type RelativeBox = { x: number; y: number; width: number; height: number }

/** 每一行的宽度（组包围盒宽度取最宽行）。 */
function rowWidths(nodes: ArrangeNode[]): number[] {
  const widths: number[] = []
  for (let index = 0; index < nodes.length; index += GROUP_COLUMNS) {
    const row = nodes.slice(index, index + GROUP_COLUMNS)
    widths.push(row.reduce((sum, node) => sum + node.width + GROUP_GAP, 0) - GROUP_GAP)
  }
  return widths
}

/** 组内网格：行高取该行最高卡片，按 GROUP_COLUMNS 折行。 */
function layoutGroup(nodes: ArrangeNode[]): { placed: ArrangeResult[]; bounds: RelativeBox } {
  const placed: ArrangeResult[] = []
  let y = 0
  for (let index = 0; index < nodes.length; index += GROUP_COLUMNS) {
    const row = nodes.slice(index, index + GROUP_COLUMNS)
    let x = 0
    let rowHeight = 0
    for (const node of row) {
      placed.push({ id: node.id, x, y })
      x += node.width + GROUP_GAP
      rowHeight = Math.max(rowHeight, node.height)
    }
    y += rowHeight + GROUP_GAP
  }
  const width = Math.max(0, ...rowWidths(nodes))
  const height = Math.max(0, y - GROUP_GAP)
  return { placed, bounds: { x: 0, y: 0, width, height } }
}

/**
 * 按分组方案重排。返回**有新坐标的节点**；未入组的节点不在结果里（保持原位）。
 * 同一 recordId 出现多次以第一组为准；记录不在画布上则跳过（不伪造位置）。
 */
export function arrangeGroups(params: {
  nodes: ArrangeNode[]
  groups: ArrangeGroup[]
  /** 便签、Journey 分组盒等额外占用矩形。 */
  occupied?: Rect[]
  /** 整体落位的起始角；缺省 (0, 0)，由 nextNodeOrigin 避让后平移。 */
  anchor?: { x: number; y: number }
}): ArrangeResult[] {
  const { nodes, groups } = params
  const seenRecords = new Set<string>()
  const assignedIds = new Set<string>()

  // 按方案顺序解析每组成员。
  const resolvedGroups: ArrangeNode[][] = []
  for (const group of groups) {
    const members: ArrangeNode[] = []
    for (const recordId of group.recordIds) {
      if (seenRecords.has(recordId)) continue
      seenRecords.add(recordId)
      const node = nodes.find((item) => item.recordId === recordId)
      if (!node || assignedIds.has(node.id)) continue
      assignedIds.add(node.id)
      members.push(node)
    }
    if (members.length > 0) resolvedGroups.push(members)
  }
  if (resolvedGroups.length === 0) return []

  // 组的相对布局：垂直堆叠成带。
  const groupBoxes: RelativeBox[] = []
  const groupPlacements: ArrangeResult[][] = []
  let cursorY = 0
  for (const members of resolvedGroups) {
    const { placed, bounds } = layoutGroup(members)
    groupPlacements.push(placed)
    groupBoxes.push({ ...bounds, y: cursorY })
    cursorY += bounds.height + GROUP_BAND_GAP
  }

  const totalWidth = Math.max(...groupBoxes.map((box) => box.width))
  const totalHeight = cursorY - GROUP_BAND_GAP

  // 整体避让：未入组节点按当前坐标原位保留，便签等外部占用一并传入。
  const anchor = params.anchor ?? { x: 0, y: 0 }
  const stationary: Rect[] = [
    ...(params.occupied ?? []),
    ...nodes
      .filter((node) => !assignedIds.has(node.id))
      .map((node) => ({ x: node.positionX, y: node.positionY, width: node.width, height: node.height }))
  ]
  const origin =
    stationary.length === 0
      ? anchor
      : nextNodeOrigin({
          occupied: stationary,
          width: totalWidth,
          height: totalHeight,
          startX: anchor.x,
          startY: anchor.y
        })

  // 相对坐标 + 组偏移 + 整体原点 → 绝对坐标。
  const results: ArrangeResult[] = []
  groupPlacements.forEach((group, groupIndex) => {
    const box = groupBoxes[groupIndex]
    for (const item of group) {
      results.push({ id: item.id, x: origin.x + box.x + item.x, y: origin.y + box.y + item.y })
    }
  })
  return results
}
