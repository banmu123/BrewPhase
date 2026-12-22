import { randomUUID } from 'node:crypto'
import type { Db } from '../database/client'
import { insertConversation, insertMessage } from '../database/repositories/ai-conversations'
import { TurnCancelSource, type ParticipantService, type TurnControl } from '../ai-chat/participant-service'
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
 * GPT ↔ Claude 交叉互答调度（默认 MVP：GPT → Claude → GPT 三轮；轮数可参数化）。
 *
 * 职责边界：
 * - 只做**编排**：选人、串行多轮、构造转发 prompt、落库、广播进度；
 * - 网页交互（probe / submit / poll / 安全校验）全部委托 ParticipantService.executeTurn，
 *   Adapter 只认自己的平台；本服务不含任何 DOM 选择器、不创建隐藏页面。
 *
 * 并发与生命周期（session 模型，任务间完全隔离）：
 * - 全局单场互斥：同一场圆桌同一时间只有一个 active session；重复点击开始、
 *   或上一场仍在停止中时再次开始，都明确报错，绝不并发第二场；
 * - 每场一个独立 session（taskId / cancelled / snapshot / control）。cancel 只翻转
 *   当前 session 的标志；旧 session 的任何异步回调只读写自己的 session——
 *   新任务不可能读到旧任务的取消标志或 control（任务 ID 隔离）；
 * - session 在 finally 里才释放：cancel 后到旧任务真正退出之间 isBusy 仍为真，
 *   此刻点击开始会被明确拒绝（「上一场正在停止」），不会与停止竞态；
 * - emit 只广播 active session 的快照——旧 session 的迟到更新被静默丢弃；
 * - 任一轮非 completed（登录失效 / 超时 / 页面关闭 / 导航离场 / 写入失败 /
 *   页面刷新 / 用户手动插话）立即终止，绝不用旧回答顶替，也绝不继续下一轮。
 */

type DiscussionParams = {
  db: Db
  participant: ParticipantService
  /** 广播进度快照（不广播回答正文）。 */
  broadcast: (channel: string, snapshot: RelaySnapshot | null) => void
  /** 本场总轮数（GPT/Claude 交替）。默认 3（MVP：GPT → Claude → GPT）；测试可放大。 */
  totalTurns?: number
}

type TurnSpec = {
  index: number
  platformId: 'chatgpt' | 'claude'
  tabId: string
  displayName: string
  buildPrompt: (ctx: RelayContext) => string
}

type RelayContext = {
  question: string
  lastGptAnswer: string
  lastClaudeAnswer: string
}

/** 一场互答的独立上下文：与其它场次完全隔离（任务 ID 隔离的落点）。 */
type RelaySession = {
  taskId: string
  cancelled: boolean
  snapshot: RelaySnapshot
  control: TurnControl
  /**
   * P0-2：取消事件源——cancel() 时触发监听，把取消即时推进到当前轮
   * adapter submit 的页面侧等待循环（写入该轮 WebContents 的取消标记）。
   * 每场独立实例；旧 session 退出时监听器随 signal 清理，不污染新任务。
   */
  cancelSource: TurnCancelSource
}

const EMPTY_SNAPSHOT: RelaySnapshot = {
  taskId: '',
  prompt: '',
  status: 'idle',
  currentTurn: 0,
  totalTurns: 0,
  turns: [],
  startedAt: 0,
  finishedAt: 0
}

export class RoundtableDiscussionService {
  /** 当前活跃 session；cancel 后要等旧任务真正退出（finally）才置空。 */
  private active: RelaySession | null = null
  /** 启动闸门：describeParticipants 是异步的，active 落定前必须同步占位。 */
  private starting = false
  /** 最近一场的最终快照（hydrate 用；active 结束后仍保留）。 */
  private last: RelaySnapshot | null = null

  constructor(private readonly params: DiscussionParams) {}

  isBusy(): boolean {
    return this.starting || this.active !== null
  }

  lastSnapshot(): RelaySnapshot | null {
    return this.last ?? this.active?.snapshot ?? null
  }

  cancel(): void {
    // 幂等：没有活跃 session 时是空操作；重复调用只重复置位，无副作用。
    // P0-2：cancelSource.cancel() 同步触发监听——当前轮 adapter submit 内部的
    // 页面侧等待循环立即收到通知并退出（未点击发送则绝不点击）。
    if (!this.active) return
    this.active.cancelled = true
    this.active.cancelSource.cancel()
    this.active.snapshot.status = 'cancelled'
    this.active.snapshot.finishedAt = Date.now()
    this.emit()
  }

  /** 成员被移出圆桌 / 页面关闭：终止整场（后续轮不再发消息）。 */
  cancelParticipant(tabId: string): void {
    if (!this.active) return
    const activeTurn = this.active.snapshot.turns.find((turn) => turn.tabId === tabId && turn.state !== 'completed')
    if (!activeTurn) return
    this.cancel()
  }

  async start(input: RelayStartInput): Promise<RelaySnapshot> {
    if (this.isBusy()) {
      // 正在停止（active 还没退出）与正在运行同样拒绝——绝不与停止竞态。
      throw new Error(
        this.active && this.active.snapshot.status === 'cancelled'
          ? 'the previous roundtable discussion is still stopping; try again in a moment'
          : 'another roundtable discussion is still running'
      )
    }
    // 同步占位：describeParticipants 是 await，期间必须挡住第二次 start。
    this.starting = true
    try {
      if (input.gptTabId === input.claudeTabId) {
        throw new Error('GPT and Claude must be two different web cards')
      }

      // 平台身份必须由主进程按**实时 URL** 严格识别；不看标题、不自动挑卡。
      const statuses = await this.params.participant.describeParticipants([input.gptTabId, input.claudeTabId])
      const byId = new Map(statuses.map((item) => [item.tabId, item]))
      const gpt = byId.get(input.gptTabId)
      const claude = byId.get(input.claudeTabId)
      if (!gpt || gpt.platformId !== 'chatgpt' || !gpt.adapted || gpt.login !== 'logged_in') {
        void this.emitIdleError('GPT card is not a signed-in, adapted ChatGPT page in the roundtable')
        throw new Error('GPT card is not a signed-in, adapted ChatGPT page in the roundtable')
      }
      if (!claude || claude.platformId !== 'claude' || !claude.adapted || claude.login !== 'logged_in') {
        void this.emitIdleError('Claude card is not a signed-in, adapted Claude page in the roundtable')
        throw new Error('Claude card is not a signed-in, adapted Claude page in the roundtable')
      }
      const gptName = gpt.platformName ?? 'ChatGPT'
      const claudeName = claude.platformName ?? 'Claude'

      const totalTurns = Math.min(Math.max(this.params.totalTurns ?? 3, 1), 20)
      const taskId = randomUUID()
      const now = Date.now()
      const snapshot: RelaySnapshot = {
        taskId,
        prompt: input.prompt,
        status: 'running',
        currentTurn: 0,
        totalTurns,
        turns: [],
        startedAt: now,
        finishedAt: 0
      }
      const cancelSource = new TurnCancelSource()
      const session: RelaySession = {
        taskId,
        cancelled: false,
        snapshot,
        control: cancelSource.control(),
        cancelSource
      }
      this.active = session
      this.last = snapshot
      this.emit()

      // 问题先行落库；各轮回答逐轮追加（失败的那轮也如实记录状态）。
      const conversationId = this.createConversation(input.prompt, ['chatgpt', 'claude'])
      snapshot.conversationId = conversationId
      this.emit()

      const ctx: RelayContext = { question: input.prompt, lastGptAnswer: '', lastClaudeAnswer: '' }
      const specs = this.buildSpecs(totalTurns, input, { gptName, claudeName })

      try {
        for (const spec of specs) {
          if (session.cancelled) {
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
            if (spec.platformId === 'claude') assertAnswerForwardable(ctx.lastGptAnswer, 'GPT')
            if (spec.platformId === 'chatgpt' && spec.index > 1) {
              assertAnswerForwardable(ctx.lastGptAnswer, 'GPT previous')
              assertAnswerForwardable(ctx.lastClaudeAnswer, 'Claude')
            }
            assertForwardable(prompt)
          } catch (error) {
            this.finishTurn(record, 'failed', 0, String(error instanceof Error ? error.message : error))
            snapshot.status = 'failed'
            snapshot.error = String(error instanceof Error ? error.message : error)
            break
          }

          this.finishTurn(record, 'sending', 0, '')
          const outcome = await this.params.participant.executeTurn(spec.tabId, prompt, session.control)

          // P0-2：取消按「用户停止」处理——note 保留精确阶段：
          // cancelled_before_submit = 消息尚未提交（页面侧在点击前退出）；
          // cancelled_after_submit = 消息可能已提交（无法撤回），但不再中继。
          // 两种状态绝不混为一谈，也绝不继续发送下一轮。
          if (session.cancelled || outcome.state === 'cancelled') {
            this.finishTurn(record, 'failed', 0, outcome.note || 'cancelled by user')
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

          // 把本轮回答交给后续轮上下文（字符串引用，不含隐藏推理）。
          if (spec.platformId === 'chatgpt') ctx.lastGptAnswer = outcome.content
          else ctx.lastClaudeAnswer = outcome.content
        }

        if (snapshot.status === 'running') snapshot.status = 'completed'
      } catch (error) {
        snapshot.status = 'failed'
        snapshot.error = String(error instanceof Error ? error.message : error)
      } finally {
        snapshot.finishedAt = Date.now()
        // 先释放 session（此刻起新任务可以开始），再广播最终态。
        // emit 的 active 判断让本场中间态广播自然停掉，最后显式广播一次结果。
        if (this.active === session) this.active = null
        this.params.broadcast(ROUNDTABLE_RELAY_CHANGED_CHANNEL, snapshot)
      }
      return snapshot
    } finally {
      this.starting = false
    }
  }

  // MARK: - 内部

  /** 按总轮数生成交替轮次；轮 1 是原始问题，之后每次转发上一位模型的最新回答。 */
  private buildSpecs(
    totalTurns: number,
    input: RelayStartInput,
    names: { gptName: string; claudeName: string }
  ): TurnSpec[] {
    const specs: TurnSpec[] = []
    for (let index = 1; index <= totalTurns; index += 1) {
      const isGpt = index % 2 === 1
      specs.push({
        index,
        platformId: isGpt ? 'chatgpt' : 'claude',
        tabId: isGpt ? input.gptTabId : input.claudeTabId,
        displayName: isGpt ? names.gptName : names.claudeName,
        buildPrompt: (ctx) => {
          if (index === 1) return buildGptOpeningPrompt(ctx.question)
          if (!isGpt) return buildClaudePrompt(ctx.question, ctx.lastGptAnswer)
          return buildGptFollowupPrompt(ctx.question, ctx.lastGptAnswer, ctx.lastClaudeAnswer)
        }
      })
    }
    return specs
  }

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
    // 任务隔离：只有 active session 的快照才广播。旧 session 在「cancel 后、
    // finally 前」窗口里的迟到更新被静默丢弃，绝不覆盖新任务状态。
    if (this.active) this.params.broadcast(ROUNDTABLE_RELAY_CHANGED_CHANNEL, this.active.snapshot)
  }

  private async emitIdleError(reason: string): Promise<void> {
    // 校验失败不产生一场任务：记录一个 idle 快照带错误，让 UI 显示反馈。
    const idle = { ...EMPTY_SNAPSHOT, error: reason, startedAt: Date.now(), finishedAt: Date.now() }
    this.last = idle
    this.params.broadcast(ROUNDTABLE_RELAY_CHANGED_CHANNEL, idle)
  }
}

/** 把 Adapter 的终态映射到 relay 进度态（失败类统一为 failed）。 */
function fromAIState(state: AIChatTaskState): RelayTurnState {
  if (state === 'completed') return 'completed'
  return 'failed'
}

/** 供测试 / 取消逻辑复用：判断 AI 状态是否终态。 */
export { isTerminalTaskState }
