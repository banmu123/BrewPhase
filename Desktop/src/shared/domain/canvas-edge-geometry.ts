/**
 * Canvas 关联边几何（唯一公式来源）。
 *
 * 渲染（CanvasEdgesLayer）、实时拖动跟随与单元 / E2E 测试共用这一份计算，
 * 禁止在组件里复制贝塞尔公式。输入输出都是**世界坐标**，与视口缩放无关——
 * 缩放只发生在 Stage 变换层。
 */

/** 参与连线几何的节点盒（CanvasNode / CanvasNodeWithRecord 的最小投影）。 */
export type CanvasEdgeNodeBox = {
  positionX: number
  positionY: number
  width: number
  height: number
}

export type CanvasEdgePoint = { x: number; y: number }

export type CanvasEdgeGeometry = {
  /** 曲线起点：from 节点中心。 */
  from: CanvasEdgePoint
  /** 曲线终点：to 节点中心。 */
  to: CanvasEdgePoint
  /** 二次贝塞尔控制点：中点沿法线抬升。 */
  control: CanvasEdgePoint
  /** 曲线 t=0.5 处：关系标签 / 删除控件的锚点。 */
  label: CanvasEdgePoint
  /** 两端中心距离（世界坐标）。 */
  length: number
}

/** 控制点弧度：随距离增长但封顶——短连线几乎直、长连线明显弓起。 */
const MAX_BOW = 48
const BOW_RATIO = 0.18

/**
 * 由两端节点盒计算一条边的几何描述。
 *
 * 两端中心重合（异常数据）时返回 null，调用方跳过该边、不悬空画线。
 * 弧线朝向由两端相对位置决定：左右交换后法线方向随之翻转，几何始终连续。
 */
export function getCanvasEdgeGeometry(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox
): CanvasEdgeGeometry | null {
  const from = {
    x: fromNode.positionX + fromNode.width / 2,
    y: fromNode.positionY + fromNode.height / 2
  }
  const to = {
    x: toNode.positionX + toNode.width / 2,
    y: toNode.positionY + toNode.height / 2
  }
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  if (length < 1) return null
  const bow = Math.min(MAX_BOW, length * BOW_RATIO)
  const control = {
    x: (from.x + to.x) / 2 + (-dy / length) * bow,
    y: (from.y + to.y) / 2 + (dx / length) * bow
  }
  // 二次贝塞尔 t=0.5 处 = 0.25·起点 + 0.5·控制点 + 0.25·终点
  const label = {
    x: 0.25 * from.x + 0.5 * control.x + 0.25 * to.x,
    y: 0.25 * from.y + 0.5 * control.y + 0.25 * to.y
  }
  return { from, to, control, label, length }
}

/** 二次贝塞尔上 t 处的点（测试 / 命中采样用）。 */
export function pointOnQuadratic(
  start: CanvasEdgePoint,
  control: CanvasEdgePoint,
  end: CanvasEdgePoint,
  t: number
): CanvasEdgePoint {
  const u = 1 - t
  return {
    x: u * u * start.x + 2 * u * t * control.x + t * t * end.x,
    y: u * u * start.y + 2 * u * t * control.y + t * t * end.y
  }
}
