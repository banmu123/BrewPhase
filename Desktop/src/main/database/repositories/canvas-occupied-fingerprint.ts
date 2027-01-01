/**
 * Phase 3 Batch 6.3.1：Canvas 静态占用指纹（occupied fingerprint）的纯计算层。
 *
 * 只接收已经读取好的权威快照，不查询数据库、不依赖任何 Repository、不导入
 * canvas.ts / canvas-journey.ts，也不访问时间、随机数或 Renderer / IPC——
 * 同一输入永远得到同一字符串。
 *
 * 序列化口径与抽取前 `canvasArrangeOccupiedFingerprint` 完全一致：
 * - 节点：`n:${id}:${x},${y},${width},${height},${manual ? 1 : 0}`（排除 excludedNodeIds）
 * - 便签：`t:${id}:${x},${y},${width},${height}`
 * - Journey：逐条拼接 `readJourneyGeometryBundle` 产出的确定性 fingerprint
 * 三段按「节点 → 便签 → Journey」顺序以 `|` 连接；空画布得到空字符串。
 */

export type CanvasOccupiedFingerprintNode = {
  id: string
  positionX: number
  positionY: number
  width: number
  height: number
  isPositionManual: boolean
}

export type CanvasOccupiedFingerprintNote = {
  id: string
  positionX: number
  positionY: number
  width: number
  height: number
}

export type CanvasOccupiedFingerprintJourney = {
  journeyId: string
  fingerprint: string
}

export type CanvasOccupiedFingerprintInput = {
  nodes: readonly CanvasOccupiedFingerprintNode[]
  notes: readonly CanvasOccupiedFingerprintNote[]
  journeys: readonly CanvasOccupiedFingerprintJourney[]
  /** 不进入静态指纹的节点 id（本次移动 / 规划范围内的节点），与旧入口 movedIds 同义。 */
  excludedNodeIds?: readonly string[]
}

/** 稳定 id 升序：UTF-16 码元序（项目 id 均为 UUID，与 SQLite ASC 返回顺序一致）。 */
function compareId(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function calculateCanvasArrangeOccupiedFingerprint(
  input: CanvasOccupiedFingerprintInput
): string {
  const excluded = new Set(input.excludedNodeIds ?? [])
  const nodes = [...input.nodes]
    .filter((node) => !excluded.has(node.id))
    .sort((left, right) => compareId(left.id, right.id))
  const notes = [...input.notes].sort((left, right) => compareId(left.id, right.id))
  const journeys = [...input.journeys].sort((left, right) =>
    left.journeyId.localeCompare(right.journeyId)
  )
  const parts = [
    ...nodes.map(
      (node) =>
        `n:${node.id}:${node.positionX},${node.positionY},${node.width},${node.height},${node.isPositionManual ? 1 : 0}`
    ),
    ...notes.map(
      (note) => `t:${note.id}:${note.positionX},${note.positionY},${note.width},${note.height}`
    ),
    ...journeys.map((journey) => journey.fingerprint)
  ]
  return parts.join('|')
}
