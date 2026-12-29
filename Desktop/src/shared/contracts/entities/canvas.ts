import { z } from 'zod'

/**
 * 画布契约。节点只存**世界坐标**与引用：屏幕位置 = 世界 × 视口缩放 + 视口偏移，
 * 换算只此一处。节点不复制记录内容，同一记录可以出现在多块画布上。
 */

export const canvasSchema = z.object({
  id: z.string().uuid(),
  name: z.string().max(120).default(''),
  note: z.string().max(2_000).default(''),
  isSample: z.boolean().default(false),
  createdAt: z.number().int(),
  updatedAt: z.number().int()
})
export type Canvas = z.infer<typeof canvasSchema>

export const canvasNodeSchema = z.object({
  id: z.string().uuid(),
  canvasID: z.string().uuid(),
  recordID: z.string().uuid(),
  positionX: z.number().finite(),
  positionY: z.number().finite(),
  width: z.number().min(48).max(4_000),
  height: z.number().min(48).max(4_000),
  zIndex: z.number().int().min(-10_000).max(10_000),
  annotation: z.string().max(2_000).default(''),
  /** 手动布局标记（Migration 27）：repository 始终返回布尔值；旧对象缺省按 false 兼容。 */
  isPositionManual: z.boolean().optional().default(false),
  createdAt: z.number().int(),
  updatedAt: z.number().int()
})
export type CanvasNode = z.infer<typeof canvasNodeSchema>

export const canvasNodeMoveSchema = z.object({
  id: z.string().uuid(),
  positionX: z.number().finite(),
  positionY: z.number().finite()
})

/**
 * Record 节点 Drop 唯一提交请求（Phase 3 Batch 5.7.2）：
 * Renderer 只提交用户 Drop 意图与 DragStart 基线，邻居避让由 Main 权威求解。
 * 坐标沿用既有 `canvasNodeMoveSchema` 的 finite 契约，不做新增画布坐标范围。
 */
export const canvasNodeDropSchema = z.object({
  canvasId: z.string().uuid(),
  nodeId: z.string().uuid(),
  operationId: z.string().uuid(),
  targetX: z.number().finite(),
  targetY: z.number().finite(),
  expectedPositionX: z.number().finite(),
  expectedPositionY: z.number().finite(),
  expectedIsPositionManual: z.boolean(),
  expectedWidth: z.number().min(48).max(4_000),
  expectedHeight: z.number().min(48).max(4_000)
})
export type CanvasNodeDropInput = z.infer<typeof canvasNodeDropSchema>

export const CANVAS_NODE_DROP_STATUSES = [
  'clear',
  'resolved',
  'degraded',
  'stale_drop',
  'drop_conflict',
  'node_missing'
] as const
export type CanvasNodeDropStatus = (typeof CANVAS_NODE_DROP_STATUSES)[number]

export type CanvasNodeDropSnapshot = {
  x: number
  y: number
  isPositionManual: boolean
  width: number
  height: number
}

export type CanvasNodeDropApplied = {
  id: string
  before: CanvasNodeDropSnapshot
  after: CanvasNodeDropSnapshot
}

export type CanvasNodeDropResult = {
  status: CanvasNodeDropStatus
  applied: CanvasNodeDropApplied[]
  /** Main 求解器返回的 Drop 初始冲突数；degraded 时表示未解决的初始冲突数。 */
  initialDropConflicts: number
  operationId: string
  /**
   * Batch 5.7.3.1：是否发生了真实数据库写入。
   * false = 零有效变化 Drop（零写库、零历史）或未应用的业务结果（stale_drop 等）。
   */
  changed: boolean
  /** Batch 5.7.3.1：成功登记的 Drop Undo Token；unchanged / 失败结果为 null。 */
  undoToken: string | null
}

/** 程序化落位（`addImage` / `addPicked` 搬入视口）：位置写入但 **不** 标为手动。 */
export const canvasNodePlaceSchema = z.object({
  id: z.string().uuid(),
  positionX: z.number().finite(),
  positionY: z.number().finite()
})

export const canvasNodeResizeSchema = z.object({
  id: z.string().uuid(),
  width: z.number().min(48).max(4_000),
  height: z.number().min(48).max(4_000)
})

/**
 * 手绘笔迹。点集是 `[x0, y0, x1, y1, …]` 的**世界坐标**，落库前不做屏幕换算。
 * Phase 1 只建结构与表，编辑工具在 Phase 4（见 docs/CANVAS_SPEC.md）。
 */
export const CANVAS_TOOLS = ['pen', 'eraser'] as const
export const canvasToolSchema = z.enum(CANVAS_TOOLS)
export type CanvasTool = z.infer<typeof canvasToolSchema>

export const canvasStrokeSchema = z.object({
  id: z.string().uuid(),
  canvasID: z.string().uuid(),
  toolType: canvasToolSchema,
  points: z.array(z.number().finite()),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  width: z.number().min(0.5).max(200),
  opacity: z.number().min(0).max(1),
  zIndex: z.number().int().min(-10_000).max(10_000),
  createdAt: z.number().int(),
  updatedAt: z.number().int()
})
export type CanvasStroke = z.infer<typeof canvasStrokeSchema>

export type CanvasNodeWithRecord = CanvasNode & {
  recordTitle: string
  recordCarrier: string
  /** 渲染图片节点用；只是文件名，实际路径由主进程的媒体协议解析。 */
  recordMediaPath: string | null
  recordPreviewPath: string | null
  /** 节点内容与 iOS CanvasNodeCard 对齐所需的记录字段（只读，join 而来）。 */
  recordNote: string
  recordSourceName: string
  recordSummary: string
  recordProvider: string
  recordPlatformContentID: string | null
  /** 远程封面（官方缩略图，https）：没有本地预览文件时卡片用它，仍过安全校验。 */
  recordThumbnailURL: string | null
  /** 「打开原始来源」用它；空串表示没有来源链接。 */
  recordURLString: string
  /** 源记录的更新时间：缩略图缓存失效与列表刷新依赖它。 */
  recordUpdatedAt: number
}

/**
 * 画布便签：不进 Records 的自由想法，直接活在画布上。
 * 与 CanvasNode.annotation（挂在引用节点上的备注）是两回事。
 */
export const canvasNoteSchema = z.object({
  id: z.string().uuid(),
  canvasID: z.string().uuid(),
  title: z.string().max(200).default(''),
  body: z.string().max(4_000).default(''),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#f6f2df'),
  positionX: z.number().finite(),
  positionY: z.number().finite(),
  width: z.number().min(120).max(2_000),
  height: z.number().min(100).max(2_000),
  createdAt: z.number().int(),
  updatedAt: z.number().int()
})
export type CanvasNote = z.infer<typeof canvasNoteSchema>

/**
 * 画布节点之间的关联边：连的是**摆放好的记录卡**（与 agent_journey_edges
 * 的 Journey 事件边是两套）。两端在落库前已规范化成字典序，
 * 同一画布同一对节点至多一条。Desktop-only 本地创作（同便签模式）。
 */
export const canvasEdgeSchema = z.object({
  id: z.string().uuid(),
  canvasID: z.string().uuid(),
  fromNodeID: z.string().uuid(),
  toNodeID: z.string().uuid(),
  /** 短关系标签：related / same-source / references … */
  relationshipType: z.string().min(1).max(64),
  createdAt: z.number().int(),
  updatedAt: z.number().int()
})
export type CanvasEdge = z.infer<typeof canvasEdgeSchema>

/** 视口是**界面状态**，不落库。 */
export type CanvasViewport = { scale: number; offsetX: number; offsetY: number }

export const CANVAS_LIMITS = {
  minScale: 0.2,
  maxScale: 3,
  defaultNodeWidth: 240,
  defaultNodeHeight: 180
} as const

/** 世界 → 屏幕。所有视图必须走这一条换算，禁止各自复制公式。 */
export function worldToScreen(world: { x: number; y: number }, viewport: CanvasViewport) {
  return {
    x: world.x * viewport.scale + viewport.offsetX,
    y: world.y * viewport.scale + viewport.offsetY
  }
}

/** 屏幕 → 世界。 */
export function screenToWorld(screen: { x: number; y: number }, viewport: CanvasViewport) {
  return {
    x: (screen.x - viewport.offsetX) / viewport.scale,
    y: (screen.y - viewport.offsetY) / viewport.scale
  }
}

/**
 * 以屏幕上的 `anchor` 为不动点缩放到 `nextScale`：手指（或鼠标）下面的内容不跑。
 * 缩放只改视口，节点世界坐标永远不动。
 */
export function zoomAt(viewport: CanvasViewport, nextScale: number, anchor: { x: number; y: number }): CanvasViewport {
  const scale = Math.min(CANVAS_LIMITS.maxScale, Math.max(CANVAS_LIMITS.minScale, nextScale))
  const ratio = scale / viewport.scale
  return {
    scale,
    offsetX: anchor.x - (anchor.x - viewport.offsetX) * ratio,
    offsetY: anchor.y - (anchor.y - viewport.offsetY) * ratio
  }
}
