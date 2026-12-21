import { randomUUID } from 'node:crypto'
import type { Db } from '../database/client'
import { insertConversation, insertMessage } from '../database/repositories/ai-conversations'
import type { ParticipantService, TurnControl } from '../ai-chat/participant-service'
import {
  isTerminalTaskState,
  type AIChatTaskState
} from '../ai-chat/automation/types'
import {
  ROUNDTABLE_RELAY_CHANGED_CHANNEL,
  type RelaySnapshot,
  type RelayStartInput,
  type RelayTurnRecord,
  type RelayTurnState
} from '../../shared/contracts/roundtable-relay'
import { assertAnswerForwardable, assertForwardable, buildClaudePrompt, buildGptFollowupPrompt, buildGptOpeningPrompt } from './relay-prompts'

/**
 * GPT ↔ Claude 交叉互答调度（第一阶段固定 GPT → Claude → GPT 三轮）。
 *
 * 职责边界：
 * - 只做**编排**：选人、串行三轮、构造转发 prompt、落库、广播进度；
 * - 网页交互（probe / submit / poll / 安全校验）全部委托 ParticipantService.executeTurn，
 *   Adapter 只认自己的平台；本服务不含任何 DOM 选择器、不创建隐藏页面。
 *
 * 并发与生命周期：
 * - 全局单场互斥（isBusy），重复点击开始直接报错；
 * - 每轮一个独立 control，cancel() 一次性翻转，驱动当前轮轮询退出且后续轮不再执行；
 * - 任一轮非 completed（登录失效 / 超时 / 页面关闭 / 导航离场 / 写入失败）立即终止，
 *   绝不用旧回答顶替，也绝不继续下一轮。
 */

type DiscussionParams = {
  db: Db
  participant: ParticipantService
  /** 广播进度快照（不广播回答正文）。 */
  broadcast: (channel: string, snapshot: RelaySnapshot | null) => void
}

type TurnSpec = {
  index: 1 | 2 | 3
  platformId: 'chatgpt' | 'claude'
  tabId: string
  displayName: string
  buildPrompt: (ctx: RelayContext) => string
}

type RelayContext = {
  question: string
  gptFirstAnswer: string
  claudeAnswer: string
}

const EMPTY_SNAPSHOT: RelaySnapshot = {
  taskId: '',
  prompt: '',
  status: 'idle',
  currentTurn: 0,
  turns: [],
  startedAt: 0,
  finishedAt: 0
}

export class RoundtableDiscussionService {
  private current: RelaySnapshot | null = null
  private control: { isCancelled: () => boolean } | null = null
  private cancelled = false
  /** 启动闸门：describeParticipants 是异步的，current 落定前必须同步占位，
   *  否则两次紧邻的 start 都能越过 isBusy 检查（重复点击开始的竞态）。 */
  private starting = false

  constructor(private readonly params: DiscussionParams) {}

  isBusy(): boolean {
    return this.starting || (this.current !== null && this.current.status === 'running')
  }

  lastSnapshot(): RelaySnapshot | null {
    return this.current
  }

  cancel(): void {
    if (!this.isBusy()) return
    this.cancelled = true
    if (this.current) {
      this.current.status = 'cancelled'
      this.current.finishedAt = Date.now()
      this.emit()
    }
  }

  /** 成员被移出圆桌 / 页面关闭：终止整场（后续轮不再发消息）。 */
  cancelParticipant(tabId: string): void {
    if (!this.isBusy()) return
    const active = this.current?.turns.find((turn) => turn.tabId === tabId && turn.state !== 'completed')
    if (!active) return
    this.cancel()
  }

  async start(input: RelayStartInput): Promise<RelaySnapshot> {
    if (this.isBusy()) throw new Error('another roundtable discussion is still running')
    // 同步占位：describeParticipants 是 await，期间必须挡住第二次 start。
    this.starting = true
    if (input.gptTabId === input.claudeTabId) {
      this.starting = false
      throw new Error('GPT and Claude must be two different web cards')
    }

    // 平台身份必须由主进程按**实时 URL** 严格识别；不看标题、不自动挑卡。
    const statuses = await this.params.participant.describeParticipants([input.gptTabId, input.claudeTabId])
    const byId = new Map(statuses.map((item) => [item.tabId, item]))
    const gpt = byId.get(input.gptTabId)
    const claude = byId.get(input.claudeTabId)
    if (!gpt || gpt.platformId !== 'chatgpt' || !gpt.adapted || gpt.login !== 'logged_in') {
      this.starting = false
      void this.emitIdleError('GPT card is not a signed-in, adapted ChatGPT page in the roundtable')
      throw new Error('GPT card is not a signed-in, adapted ChatGPT page in the roundtable')
    }
    if (!claude || claude.platformId !== 'claude' || !claude.adapted || claude.login !== 'logged_in') {
      this.starting = false
      void this.emitIdleError('Claude card is not a signed-in, adapted Claude page in the roundtable')
      throw new Error('Claude card is not a signed-in, adapted Claude page in the roundtable')
    }
    const gptName = gpt.platformName ?? 'ChatGPT'
    const claudeName = claude.platformName ?? 'Claude'

    this.cancelled = false
    this.control = { isCancelled: () => this.cancelled }
    const taskId = randomUUID()
    const now = Date.now()
    const snapshot: RelaySnapshot = {
      taskId,
      prompt: input.prompt,
      status: 'running',
      currentTurn: 0,
      turns: [],
      startedAt: now,
      finishedAt: 0
    }
    this.current = snapshot
    this.emit()

    // 问题先行落库；三轮回答逐轮追加（失败的那轮也如实记录状态）。
    const conversationId = this.createConversation(input.prompt, ['chatgpt', 'claude'])
    snapshot.conversationId = conversationId
    this.emit()

    const ctx: RelayContext = { question: input.prompt, gptFirstAnswer: '', claudeAnswer: '' }
    const specs: TurnSpec[] = [
      {
        index: 1,
        platformId: 'chatgpt',
        tabId: input.gptTabId,
        displayName: gptName,
        buildPrompt: (c) => buildGptOpeningPrompt(c.question)
      },
      {
        index: 2,
        platformId: 'claude',
        tabId: input.claudeTabId,
        displayName: claudeName,
        buildPrompt: (c) => buildClaudePrompt(c.question, c.gptFirstAnswer)
      },
      {
        index: 3,
        platformId: 'chatgpt',
        tabId: input.gptTabId,
        displayName: gptName,
        buildPrompt: (c) => buildGptFollowupPrompt(c.question, c.gptFirstAnswer, c.claudeAnswer)
      }
    ]

    try {
      for (const spec of specs) {
        if (this.cancelled) {
          snapshot.status = 'cancelled'
          break
        }

        const record: RelayTurnRecord = {
          index: spec.index,
          platformId: spec.platformId,
          displayName: spec.displayName,
          tabId: spec.tabId,
          state: 'checking',
          answerLength: 0,
          note: ''
        }
        snapshot.turns.push(record)
        snapshot.currentTurn = spec.index
        this.emit()

        // 转发前检查长度：超限明确失败，不静默截断。
        // 先按回答正文逐段检查（错误信息能定位到是哪位模型的哪段回答），
        // 再对拼接后的完整 prompt 做兜底检查。
        const prompt = spec.buildPrompt(ctx)
        try {
          if (spec.index === 2) assertAnswerForwardable(ctx.gptFirstAnswer, 'GPT')
          if (spec.index === 3) {
            assertAnswerForwardable(ctx.gptFirstAnswer, 'GPT first')
            assertAnswerForwardable(ctx.claudeAnswer, 'Claude')
          }
          assertForwardable(prompt)
        } catch (error) {
          this.finishTurn(record, 'failed', 0, String(error instanceof Error ? error.message : error))
          snapshot.status = 'failed'
          snapshot.error = String(error instanceof Error ? error.message : error)
          break
        }

        this.finishTurn(record, 'sending', 0, '')
        const outcome = await this.params.participant.executeTurn(spec.tabId, prompt, this.control as TurnControl)

        if (this.cancelled) {
          this.finishTurn(record, 'failed', 0, 'cancelled by user')
          snapshot.status = 'cancelled'
          break
        }

        if (outcome.state !== 'completed') {
          this.finishTurn(record, fromAIState(outcome.state), 0, outcome.note || `GPT/Claude turn did not complete (${outcome.state})`)
          snapshot.status = 'failed'
          snapshot.error = outcome.note || `${spec.displayName} 本轮未完成（${outcome.state}）`
          break
        }

        this.finishTurn(record, 'completed', outcome.content.length, '')
        this.persistAnswer(conversationId, spec.platformId, outcome.content, spec.index)

        // 把本轮回答交给下一轮上下文（字符串引用，不含隐藏推理）。
        if (spec.index === 1) ctx.gptFirstAnswer = outcome.content
        else if (spec.index === 2) ctx.claudeAnswer = outcome.content
      }

      if (snapshot.status === 'running') snapshot.status = 'completed'
    } catch (error) {
      snapshot.status = 'failed'
      snapshot.error = String(error instanceof Error ? error.message : error)
    } finally {
      snapshot.finishedAt = Date.now()
      this.control = null
      this.starting = false
      this.emit()
    }
    return snapshot
  }

  // MARK: - 内部

  private finishTurn(record: RelayTurnRecord, state: RelayTurnState, answerLength: number, note: string): void {
    record.state = state
    record.answerLength = answerLength
    record.note = note
    this.emit()
  }

  private createConversation(prompt: string, platforms: string[]): string {
    const id = randomUUID()
    const now = Date.now()
    insertConversation(this.params.db, {
      id,
      title: prompt.length > 60 ? `${prompt.slice(0, 60)}…` : prompt,
      prompt,
      providers: [...new Set(platforms)].join(','),
      now
    })
    insertMessage(this.params.db, {
      id: randomUUID(),
      conversationId: id,
      provider: 'user',
      role: 'user',
      content: prompt,
      status: 'completed',
      metadata: JSON.stringify({ relay: true }),
      createdAt: now
    })
    return id
  }

  private persistAnswer(conversationId: string, provider: string, content: string, turnIndex: number): void {
    insertMessage(this.params.db, {
      id: randomUUID(),
      conversationId,
      provider,
      role: 'assistant',
      content,
      status: 'completed',
      metadata: JSON.stringify({ relay: true, turnIndex }),
      createdAt: Date.now()
    })
  }

  private emit(): void {
    this.params.broadcast(ROUNDTABLE_RELAY_CHANGED_CHANNEL, this.current)
  }

  private async emitIdleError(reason: string): Promise<void> {
    // 校验失败不产生一场任务：广播一个 idle 快照带错误，让 UI 显示反馈。
    this.current = { ...EMPTY_SNAPSHOT, error: reason, startedAt: Date.now(), finishedAt: Date.now() }
    this.emit()
  }
}

/** 把 Adapter 的终态映射到 relay 进度态（失败类统一为 failed）。 */
function fromAIState(state: AIChatTaskState): RelayTurnState {
  if (state === 'completed') return 'completed'
  return 'failed'
}

/** 供测试 / 取消逻辑复用：判断 AI 状态是否终态。 */
export { isTerminalTaskState }
