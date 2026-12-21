import { z } from 'zod'

/**
 * GPT ↔ Claude 交叉互答（第一阶段：固定 GPT → Claude → GPT 三轮）。
 *
 * 与并行问答（roundtable-ai）的区别：
 * - 参与者由用户在圆桌里明确指定的两张真实 WebCard（GPT / Claude）承担；
 * - 三个回合**串行**：上一轮的完整回答成为下一轮 prompt 的一部分；
 * - 用户不看回答副本——回答直接出现在各自真实网页里，这里只广播进度。
 *
 * 身份仍是 tabId；平台由主进程对实时 URL 严格识别（不看标题、不自动挑卡）。
 */

/** 三轮中每一轮的执行结果（进度条与错误反馈用，不承载回答正文展示）。 */
export type RelayTurnState =
  | 'idle'
  | 'checking'
  | 'sending'
  | 'generating'
  | 'completed'
  | 'failed'

export type RelayTurnRecord = {
  /** 1=GPT 首答，2=Claude 回应，3=GPT 修订。 */
  index: 1 | 2 | 3
  platformId: string
  displayName: string
  tabId: string
  state: RelayTurnState
  /** 该轮回答字符数（不广播正文，避免重复聊天界面）；失败时 0。 */
  answerLength: number
  note: string
}

/** 整场互答的快照（广播到主窗口 + 圆桌独立窗口，两窗口同态）。 */
export type RelaySnapshot = {
  taskId: string
  prompt: string
  status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'
  /** 当前正在执行 / 已完成的轮次（0=未开始）。 */
  currentTurn: number
  turns: RelayTurnRecord[]
  conversationId?: string
  error?: string
  startedAt: number
  finishedAt: number
}

/** 发起互答：用户原始问题 + 两张真实卡片的 tabId（由 UI 从成员列表明确选择）。 */
export const roundtableRelayStartInputSchema = z.object({
  prompt: z.string().trim().min(1).max(4_000),
  gptTabId: z.string().min(1),
  claudeTabId: z.string().min(1)
})

export type RelayStartInput = z.infer<typeof roundtableRelayStartInputSchema>

/** 广播通道（与 roundtable-ai-task:changed 同一模式）。 */
export const ROUNDTABLE_RELAY_CHANGED_CHANNEL = 'roundtable-relay:changed'

/** 转发内容长度上限：超过则明确终止，不静默截断。与提问上限一致。 */
export const RELAY_FORWARD_MAX_CHARS = 4_000
