import { z } from 'zod'

/**
 * Canvas Activity（Phase 1）：MCP 写操作在**数据库提交成功后**发布的操作事实。
 *
 * - 只传「做了什么」的最小元数据（ID / 坐标 / 关系类型 / 展示标题），
 *   绝不携带 MCP Token、客户端凭据、原始 Prompt、AI 对话正文或文件路径。
 * - 仅存在于 Main 的内存缓存与 Renderer 的会话状态里，不落库、不上传 Cloud。
 * - 来源（source）由经过认证的 MCP 执行上下文决定，是常量 'mcp'——
 *   绝不允许从工具参数里读取或伪造；手动拖拽不走 CanvasService，天然不会混入。
 */

export const CANVAS_ACTIVITY_SOURCES = ['mcp'] as const
export type CanvasActivitySource = (typeof CANVAS_ACTIVITY_SOURCES)[number]

/** Main → Renderer 的推送通道（preload 白名单暴露，入站载荷经 zod 校验）。 */
export const CANVAS_ACTIVITY_PUSH_CHANNEL = 'canvas:activity'

/** MCP Handler 在**认证之后**传入的触发凭据（常量，不接受工具参数）。 */
export type CanvasActivityTrigger = { readonly source: CanvasActivitySource }

const finite = z.number().finite()
const uuid = z.string().uuid()

/** 自动布局中单个节点的真实位移：before/after 都来自数据库读写前后的真实坐标。 */
export const canvasActivityMoveSchema = z.object({
  nodeId: uuid,
  fromX: finite,
  fromY: finite,
  toX: finite,
  toY: finite
})
export type CanvasActivityMove = z.infer<typeof canvasActivityMoveSchema>

/**
 * 操作联合类型：每种操作只带自己需要的字段。
 * nodes_arranged 至少 1 个真实位移（没有位移就不该有这条事件）。
 */
export const canvasActivityOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('node_added'),
    nodeId: uuid,
    recordId: uuid,
    /** 展示标题（记录 title，截断到 200）；不携带正文 / URL / 路径。 */
    title: z.string().max(200),
    x: finite,
    y: finite
  }),
  z.object({
    kind: z.literal('edge_created'),
    edgeId: uuid,
    fromNodeId: uuid,
    toNodeId: uuid,
    relationshipType: z.string().min(1).max(64)
  }),
  z.object({
    kind: z.literal('edge_removed'),
    edgeId: uuid,
    fromNodeId: uuid,
    toNodeId: uuid
  }),
  z.object({
    kind: z.literal('nodes_arranged'),
    moves: z.array(canvasActivityMoveSchema).min(1).max(500)
  }),
  z.object({
    kind: z.literal('note_created'),
    noteId: uuid,
    title: z.string().max(200),
    x: finite,
    y: finite
  }),
  z.object({
    kind: z.literal('node_annotated'),
    nodeId: uuid
  })
])
export type CanvasActivityOperation = z.infer<typeof canvasActivityOperationSchema>

export const canvasActivityEventSchema = z.object({
  eventId: uuid,
  canvasId: uuid,
  source: z.enum(CANVAS_ACTIVITY_SOURCES),
  operation: canvasActivityOperationSchema,
  timestamp: z.number().int(),
  affectedNodeIds: z.array(uuid).max(1_000)
})
export type CanvasActivityEvent = z.infer<typeof canvasActivityEventSchema>

/** 事件里受影响的节点 ID（面板定位 / 动画订阅都用它）。 */
export function affectedNodeIdsOf(operation: CanvasActivityOperation): string[] {
  switch (operation.kind) {
    case 'node_added':
      return [operation.nodeId]
    case 'edge_created':
    case 'edge_removed':
      return [operation.fromNodeId, operation.toNodeId]
    case 'nodes_arranged':
      return operation.moves.map((move) => move.nodeId)
    case 'note_created':
      return []
    case 'node_annotated':
      return [operation.nodeId]
  }
}
