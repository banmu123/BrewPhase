import { memo } from 'react'
import { Group, Line } from 'react-konva'
import type { SnapGuide } from '@shared/domain/canvas-snap'

/**
 * Phase 3 Batch 5.6：对齐参考线绘制层（只读展示）。
 *
 * - 独立 memo 组件：只消费 `guides` 与当前视口信息，不持有拖动状态、不写 Store、
 *   不调用 IPC；参考线由 CanvasPage 在 liveDrag 预览之后传入。
 * - `listening={false}`：不产生任何点击/拖动/缩放手柄命中，不改变 Stage 事件行为。
 * - 渲染在节点 Layer 内、节点卡片之前：参考线位于连线层之上、卡片之下，
 *   不覆盖节点内容，也不会为每次出现/消失新建或销毁 Konva Layer 画布。
 * - 参考线使用世界坐标绘制（Stage 负责 scale/offset），缩放和平移后仍与目标对齐；
 *   线宽与虚线长度按 1/scale 换算，屏幕上保持轻量一致观感。
 */

type CanvasSnapGuidesLayerProps = {
  guides: readonly SnapGuide[]
  viewport: { scale: number; offsetX: number; offsetY: number }
  width: number
  height: number
  color: string
}

function CanvasSnapGuidesLayerImpl({
  guides,
  viewport,
  width,
  height,
  color
}: CanvasSnapGuidesLayerProps) {
  if (guides.length === 0 || width <= 0 || height <= 0) return null
  const scale = Number.isFinite(viewport.scale) && viewport.scale > 0 ? viewport.scale : 1
  const worldLeft = (0 - viewport.offsetX) / scale
  const worldRight = (width - viewport.offsetX) / scale
  const worldTop = (0 - viewport.offsetY) / scale
  const worldBottom = (height - viewport.offsetY) / scale
  const strokeWidth = 1 / scale
  const dash = [4 / scale, 4 / scale]

  return (
    <Group listening={false}>
      {guides.map((guide) => {
        const key = `${guide.axis}:${guide.position}:${guide.movingAnchor}:${guide.candidateAnchor}:${guide.candidateId}`
        const points =
          guide.axis === 'x'
            ? [guide.position, worldTop, guide.position, worldBottom]
            : [worldLeft, guide.position, worldRight, guide.position]
        return (
          <Line
            key={key}
            points={points}
            stroke={color}
            strokeWidth={strokeWidth}
            dash={dash}
            opacity={0.55}
            listening={false}
            perfectDrawEnabled={false}
          />
        )
      })}
    </Group>
  )
}

export const CanvasSnapGuidesLayer = memo(CanvasSnapGuidesLayerImpl)
