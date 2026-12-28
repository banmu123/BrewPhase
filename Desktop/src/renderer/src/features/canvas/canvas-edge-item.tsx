import { memo, useCallback, useSyncExternalStore } from 'react'
import { Circle, Group, Line, Rect, Text } from 'react-konva'
import type { CanvasEdge, CanvasNodeWithRecord } from '@shared/contracts'
import { getCanvasEdgeGeometry } from '@shared/domain/canvas-edge-geometry'
import { canvasLiveDragKey, liveDrag } from './canvas-live-drag'
import { edgePulses, pulseDots, pulsePhase } from './canvas-edge-pulse'
import { themeColors } from '../../shared/tokens'

/**
 * 单条关联边的增量渲染组件（Phase 2.2，§24.0 / §24.5 / §24.13）。
 *
 * - **绘制语义与旧 `CanvasEdgesLayer` 完全一致**：仍使用旧二次贝塞尔
 *   `getCanvasEdgeGeometry`，Phase 2 不切换生产绘制 API。
 * - **增量边界**：按 node 命名空间 Key 订阅 `liveDrag.subscribeKey`（替代旧的整层
 *   `liveDrag.subscribe`），拖动时只有相邻边重渲染；脉冲走边级通道
 *   `edgePulses.subscribeEdgeFrame(edge.id)`（P1-1），其他边脉冲与空闲期
 *   都不触发本组件重渲染。
 * - memo 比较器忽略 `onSelect` / `onRemove` 的函数引用（两者经父级
 *   稳定包装后行为只依赖 `edge` 与 `selected`），保证无关节点变化
 *   不触发本边重渲染。
 */

type CanvasEdgeItemProps = {
  edge: CanvasEdge
  fromNode: CanvasNodeWithRecord
  toNode: CanvasNodeWithRecord
  selected: boolean
  /** 选中切换：`selected ? null : edge.id` 由组件内部决定。 */
  onSelect: (edgeId: string | null) => void
  onRemove: (edge: CanvasEdge) => void
  /** E2E / 调试观测点容器（`.canvas-wrap`）。 */
  pulseWrap: Element | null
}

function sameBox(a: CanvasNodeWithRecord, b: CanvasNodeWithRecord): boolean {
  return (
    a.positionX === b.positionX &&
    a.positionY === b.positionY &&
    a.width === b.width &&
    a.height === b.height
  )
}

function arePropsEqual(prev: CanvasEdgeItemProps, next: CanvasEdgeItemProps): boolean {
  if (prev.selected !== next.selected) return false
  const prevEdge = prev.edge
  const nextEdge = next.edge
  if (
    prevEdge.id !== nextEdge.id ||
    prevEdge.relationshipType !== nextEdge.relationshipType ||
    prevEdge.fromNodeID !== nextEdge.fromNodeID ||
    prevEdge.toNodeID !== nextEdge.toNodeID
  ) {
    return false
  }
  return sameBox(prev.fromNode, next.fromNode) && sameBox(prev.toNode, next.toNode)
}

function CanvasEdgeItemImpl(props: CanvasEdgeItemProps) {
  const colors = themeColors()
  const { edge } = props

  // 节点级实时坐标订阅：仅本边两端变化时重渲染（§24.5），统一走 node 命名空间。
  const fromKey = canvasLiveDragKey.node(edge.fromNodeID)
  const toKey = canvasLiveDragKey.node(edge.toNodeID)
  const fromLive = useSyncExternalStore(
    useCallback((cb: () => void) => liveDrag.subscribeKey(fromKey, cb), [fromKey]),
    useCallback(() => liveDrag.getKeySnapshot(fromKey), [fromKey])
  )
  const toLive = useSyncExternalStore(
    useCallback((cb: () => void) => liveDrag.subscribeKey(toKey, cb), [toKey]),
    useCallback(() => liveDrag.getKeySnapshot(toKey), [toKey])
  )
  // 边级脉冲订阅（P1-1）：只有本边脉冲开始 / 运动帧 / 到期清理才重渲染本边；
  // 其他边脉冲、空闲状态都不会触发本组件。
  useSyncExternalStore(
    useCallback((cb: () => void) => edgePulses.subscribeEdgeFrame(edge.id, cb), [edge.id]),
    useCallback(() => edgePulses.getEdgeFrameSnapshot(edge.id), [edge.id])
  )

  const fromBox = fromLive
    ? { ...props.fromNode, positionX: fromLive.x, positionY: fromLive.y }
    : props.fromNode
  const toBox = toLive
    ? { ...props.toNode, positionX: toLive.x, positionY: toLive.y }
    : props.toNode

  const geometry = getCanvasEdgeGeometry(fromBox, toBox)
  if (!geometry) return null // 端点重合（异常数据）：不画

  const { from: start, to: end, control, label: anchor } = geometry
  const x1 = start.x
  const y1 = start.y
  const x2 = end.x
  const y2 = end.y
  const cx = control.x
  const cy = control.y
  const lx = anchor.x
  const ly = anchor.y
  const label = edge.relationshipType
  const labelWidth = Math.max(40, label.length * 9 + 16)
  const selected = props.selected
  const cubic1 = { x: x1 + (2 / 3) * (cx - x1), y: y1 + (2 / 3) * (cy - y1) }
  const cubic2 = { x: x2 + (2 / 3) * (cx - x2), y: y2 + (2 / 3) * (cy - y2) }

  const pulse = edgePulses.get(edge.id)
  const emphasized = pulse !== null
  const phase = pulse ? pulsePhase(pulse, Date.now()) : null
  const dots = phase !== null ? pulseDots(geometry, phase) : []
  if (dots.length > 0 && props.pulseWrap) {
    props.pulseWrap.setAttribute(
      'data-pulse-dot',
      `${Math.round(dots[0].x)},${Math.round(dots[0].y)}`
    )
  }

  return (
    <Group key={edge.id}>
      <Line
        points={[x1, y1, cubic1.x, cubic1.y, cubic2.x, cubic2.y, x2, y2]}
        bezier
        stroke={selected ? colors.espresso : colors.roast}
        strokeWidth={selected ? 2.5 : 1.5}
        opacity={selected ? 0.95 : 0.6}
        lineCap="round"
        hitStrokeWidth={14}
        onClick={() => props.onSelect(selected ? null : edge.id)}
        onTap={() => props.onSelect(selected ? null : edge.id)}
      />
      <Group
        onClick={(event) => {
          event.cancelBubble = true
          props.onSelect(edge.id)
        }}
        onTap={(event) => {
          event.cancelBubble = true
          props.onSelect(edge.id)
        }}
      >
        <Rect
          x={lx - labelWidth / 2}
          y={ly - 9}
          width={labelWidth}
          height={18}
          cornerRadius={9}
          fill={colors.canvasNode}
          stroke={selected || emphasized ? colors.espresso : colors.hairline}
          strokeWidth={1}
          opacity={0.96}
        />
        <Text
          x={lx - labelWidth / 2}
          y={ly - 9}
          width={labelWidth}
          height={18}
          text={label}
          fontSize={10}
          fill={selected || emphasized ? colors.espresso : colors.roast}
          align="center"
          verticalAlign="middle"
          listening={false}
        />
      </Group>
      {dots.length > 0 && (
        <Group listening={false}>
          {dots.map((dot, dotIndex) => (
            <Group key={dotIndex}>
              <Circle
                x={dot.x}
                y={dot.y}
                radius={dot.radius}
                fill={colors.espresso}
                opacity={0.22 * dot.opacity}
              />
              <Circle
                x={dot.x}
                y={dot.y}
                radius={dot.radius * 0.55}
                fill={colors.espresso}
                opacity={0.65 * dot.opacity}
              />
            </Group>
          ))}
        </Group>
      )}
      {selected && (
        <Group
          x={lx + labelWidth / 2 + 7}
          y={ly}
          onClick={(event) => {
            event.cancelBubble = true
            props.onRemove(props.edge)
          }}
          onTap={(event) => {
            event.cancelBubble = true
            props.onRemove(props.edge)
          }}
        >
          <Circle radius={8} fill={colors.espresso} />
          <Text
            x={-8}
            y={-8}
            width={16}
            height={16}
            text="✕"
            fontSize={9}
            fill="#ffffff"
            align="center"
            verticalAlign="middle"
            listening={false}
          />
        </Group>
      )}
    </Group>
  )
}

export const CanvasEdgeItem = memo(CanvasEdgeItemImpl, arePropsEqual)
