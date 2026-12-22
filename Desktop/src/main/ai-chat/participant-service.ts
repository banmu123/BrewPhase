import { randomUUID } from 'node:crypto'
import type { Db } from '../database/client'
import { deleteConversation, insertConversation, insertMessage } from '../database/repositories/ai-conversations'
import type {
  AIRoundtableParticipantStatus,
  AIRoundtableTaskResult,
  AIRoundtableTaskSnapshot
} from '../../shared/contracts/roundtable-ai'
import { ROUNDTABLE_AI_MAX_PARTICIPANTS } from '../../shared/contracts/roundtable-ai'
import { type AIAdapterRegistry } from './adapters/registry'
import { createDefaultRegistry } from './adapters/platform-catalog'
import type { AIPlatformAdapter, AIWebCardContext, SubmissionSignal } from './adapters/types'
import { pollUntilAnswerStable, probeWithRetry, type EngineTuning } from './automation/poll-engine'
import { isTerminalTaskState, type AIChatTaskState, type PageProbe } from './automation/types'

/**
 * 单轮执行的取消控制（跨模型 relay 用它串行取消，不依赖 roundtable 单任务记录）。
 * 与 runParticipant 内部的 run.cancelled 同一语义：驱动轮询循环退出。
 *
 * P0-2：可选的 onCancel 订阅——adapter submit 的页面侧等待循环靠它拿到
 * 「用户已停止」的即时通知（写入本轮 WebContents 的取消标记）。没有订阅
 * 能力的调用方仍可用纯 isCancelled（取消在步骤边界生效）。
 */
export type TurnControl = {
  isCancelled(): boolean
  /** 注册取消监听；返回注销函数。可选：旧调用方兼容。 */
  onCancel?(listener: () => void): () => void
}

/**
 * 取消事件的唯一来源（P0-2）：cancel() 幂等且只触发一次监听回调；
 * 每个任务/每轮使用独立实例，旧任务的监听器注销后绝不影响新任务。
 */
export class TurnCancelSource {
  private cancelled = false
  private listeners = new Set<() => void>()

  isCancelled(): boolean {
    return this.cancelled
  }

  /** 幂等停止：首次调用触发全部监听，重复调用无副作用。 */
  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // 监听器异常不阻断取消传播。
      }
    }
  }

  /** 派生 TurnControl：isCancelled + onCancel 订阅。 */
  control(): TurnControl {
    return {
      isCancelled: () => this.cancelled,
      onCancel: (listener) => {
        if (this.cancelled) {
          // 订阅时已取消：立即通知一次，避免错过取消事件。
          listener()
          return () => undefined
        }
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      }
    }
  }
}

/** 单轮执行结果：与 AIRoundtableTaskResult 同语义，但供调度服务直接消费。 */
export type TurnOutcome = {
  tabId: string
  platformId: string
  displayName: string
  state: AIChatTaskState
  content: string
  note: string
}

/**
 * 圆桌的参与者执行服务：**真实 WebCard 驱动**的多平台并行问答。
 *
 * 与遗留 Multi-AI（ai-chat-service + AgentPageManager）的根本区别：
 * - **身份是 tabId，不是 provider**。同一平台可以有多张卡，每张卡是独立
 *   参与者；状态与回答永不按平台合并。
 * - **页面就是用户拖进来的那张**。通过 BrowserManager.resolveTabForAI 解析
 *   真实 WebContents——绝不创建隐藏副本、绝不 reload、绝不改窗口归属。
 *   Renderer 只传 tabId；平台识别靠 Registry 对实时 URL 的严格主机匹配，
 *   Renderer 无从伪造身份。
 * - WebContents 只在主进程内部使用，绝不跨 IPC；脚本只由 Registry 校验过
 *   的 Adapter 在自己的域名范围内执行。
 *
 * 生命周期与并发安全：
 * - 每个阶段都重新解析 tabId——页面销毁立即终止该参与者（'failed: tab closed'）；
 * - 执行中每轮轮询都检查 URL 归属——跳转到其它网站立即失败，不在新页面
 *   上继续旧 Adapter；
 * - 同一 tabId 不可能并发两个任务（全局单任务 + 单轮内 tabId 唯一）；
 * - 成员被移出圆桌时 `cancelParticipant` 立即终止对应任务。
 */

const TITLE_MAX = 60

/** 主进程内部的页面解析入口（BrowserManager.resolveTabForAI 的最小形状）。 */
export type ParticipantPageResolver = {
  resolve(tabId: string): {
    tabId: string
    webContents: Electron.WebContents
    url: string
    title: string
  } | null
}

export type ParticipantServiceParams = {
  db: Db
  resolver: ParticipantPageResolver
  /** tabId 是否是当前圆桌成员（RoundtableService 的成员表是唯一事实）。 */
  isParticipant: (tabId: string) => boolean
  /** 平台注册中心；缺省用平台目录全量注册。 */
  registry?: AIAdapterRegistry
  /** 快照变化广播（主窗口 + 圆桌独立窗口）。 */
  broadcast: (snapshot: AIRoundtableTaskSnapshot | null) => void
  /** 测试可注入时钟与引擎参数；生产用默认值。 */
  tuning?: EngineTuning
  /** 状态探测的重试参数（describe 用，比任务探测轻）。 */
  describeProbe?: { attempts: number; retryMs: number }
}

type ParticipantRun = {
  tabId: string
  platformId: string
  displayName: string
  adapter: AIPlatformAdapter
  state: AIChatTaskState
  content: string
  note: string
  url: string
  title: string
  cancelled: boolean
  /** P0-2：本run的取消事件源——cancel() 触发监听，把取消推进到 adapter submit 内部。 */
  cancelSource: TurnCancelSource
}

type ParticipantTaskRecord = {
  taskId: string
  prompt: string
  createdAt: number
  runs: Map<string, ParticipantRun>
}

export class ParticipantService {
  private readonly registry: AIAdapterRegistry
  private current: ParticipantTaskRecord | null = null
  private notify: (snapshot: AIRoundtableTaskSnapshot | null) => void = () => undefined
  /** 本轮任务的讨论记录 id；任务开始时创建。 */
  private currentConversationId: string | null = null
  /** 本轮已落库的参与者（按 tabId 去重——同平台多卡各写各的）。 */
  private persisted = new Set<string>()

  constructor(private readonly params: ParticipantServiceParams) {
    this.registry = params.registry ?? createDefaultRegistry()
    // 广播是缺省通知通道（主窗口 + 圆桌窗口）；测试可用 setNotifier 覆盖。
    this.notify = params.broadcast
  }

  setNotifier(fn: (snapshot: AIRoundtableTaskSnapshot | null) => void): void {
    this.notify = fn
  }

  isBusy(): boolean {
    return this.current !== null && [...this.current.runs.values()].some((run) => !isTerminalTaskState(run.state))
  }

  /** 当前（或最近一次）任务快照；带 conversationId。 */
  lastTask(): AIRoundtableTaskSnapshot | null {
    const record = this.current
    if (!record) return null
    return this.snapshotOf(record)
  }

  // MARK: - 成员识别（不执行任务；成员卡的状态来源）

  /** 逐个识别圆桌成员：平台、能力、登录态。URL/标题实时读取。 */
  async describeParticipants(tabIds: readonly string[]): Promise<AIRoundtableParticipantStatus[]> {
    const statuses: AIRoundtableParticipantStatus[] = []
    const record = this.current
    for (const tabId of tabIds) {
      const run = record?.runs.get(tabId)
      const taskState = run && !isTerminalTaskState(run.state) ? run.state : 'idle'

      const page = this.params.resolver.resolve(tabId)
      if (!page) {
        statuses.push({
          tabId,
          platformId: null,
          platformName: null,
          adapted: false,
          login: 'unavailable',
          taskState,
          url: '',
          title: '',
          note: 'page unavailable'
        })
        continue
      }

      const resolved = this.registry.resolve(page.url)
      if (!resolved) {
        statuses.push({
          tabId,
          platformId: null,
          platformName: null,
          adapted: false,
          login: 'unknown',
          taskState,
          url: page.url,
          title: page.title,
          note: ''
        })
        continue
      }

      const { descriptor, adapter } = resolved
      if (!adapter) {
        statuses.push({
          tabId,
          platformId: descriptor.id,
          platformName: descriptor.displayName,
          adapted: false,
          login: 'unknown',
          taskState,
          url: page.url,
          title: page.title,
          note: 'not adapted'
        })
        continue
      }

      const probe = await this.probeQuietly(adapter, { tabId, webContents: page.webContents, url: page.url, title: page.title })
      if (!probe.loggedIn || (!probe.inputReady && !probe.generating)) {
        // 可观测性：成员识别失败时把 probe 的真实原因留在日志里（改版排障靠它）。
        console.error('[participant] probe not ready', tabId, JSON.stringify(probe).slice(0, 300))
      }
      statuses.push({
        tabId,
        platformId: descriptor.id,
        platformName: descriptor.displayName,
        adapted: true,
        login: probe.loggedIn ? 'logged_in' : probe.reason === 'login_page' ? 'logged_out' : 'unknown',
        taskState,
        url: page.url,
        title: page.title,
        note: probe.reason
      })
    }
    return statuses
  }

  // MARK: - 并行提问（tabId 驱动）

  /**
   * 一轮圆桌任务：同一份问题并行发给所有「可自动交互」的成员。
   * 普通资料 / 未适配 / 页面不可用的成员不参与（也绝不报成失败）；
   * 一个可参与的成员都没有时明确报错，不伪造回答。
   */
  async ask(input: { prompt: string; participantTabIds: string[] }): Promise<{ conversationId: string; snapshot: AIRoundtableTaskSnapshot }> {
    if (this.isBusy()) {
      throw new Error('another roundtable task is still running')
    }
    if (input.participantTabIds.length > ROUNDTABLE_AI_MAX_PARTICIPANTS) {
      throw new Error(`too many participants (max ${ROUNDTABLE_AI_MAX_PARTICIPANTS})`)
    }

    // 成员校验：Renderer 只能引用当前圆桌的真实成员。
    const strangers = input.participantTabIds.filter((tabId) => !this.params.isParticipant(tabId))
    if (strangers.length > 0) {
      throw new Error(`not roundtable participants: ${strangers.join(', ')}`)
    }

    // 能力筛选：主进程按实时 URL 识别——普通资料 / 未适配 / 已销毁的页面不参与。
    const capable: ParticipantRun[] = []
    const skipped: string[] = []
    for (const tabId of [...new Set(input.participantTabIds)]) {
      const matched = this.matchParticipant(tabId)
      if (matched) capable.push(matched.run)
      else skipped.push(tabId)
    }
    if (capable.length === 0) {
      throw new Error('no capable ai participants (need a signed-in supported ai page in the roundtable)')
    }

    // 问题先行落库（与遗留路径同一纪律）：中途崩溃，这轮问题也在库里。
    const conversationId = this.createConversation(input.prompt, capable.map((item) => item.platformId))
    this.currentConversationId = conversationId

    const record: ParticipantTaskRecord = {
      taskId: randomUUID(),
      prompt: input.prompt,
      createdAt: Date.now(),
      runs: new Map()
    }
    for (const run of capable) {
      run.state = 'checking'
      record.runs.set(run.tabId, run)
    }
    this.current = record
    this.persisted = new Set()
    this.notify(this.snapshotOf(record))

    // 参与者之间没有先后：全部同时推进，谁失败谁自己负责。
    await Promise.allSettled(capable.map((run) => this.runParticipant(record, run)))
    this.persistTaskResults(record)
    this.notify(this.snapshotOf(record))
    return { conversationId, snapshot: this.snapshotOf(record) }
  }

  cancel(): void {
    const record = this.current
    if (!record) return
    for (const run of record.runs.values()) {
      if (!isTerminalTaskState(run.state)) {
        // cancelled 标志驱动轮询循环退出；cancelSource 触发监听，把取消
        // 即时推进到 adapter submit 的页面侧等待循环（P0-2）。
        run.cancelled = true
        run.cancelSource.cancel()
        this.apply(record, run, 'cancelled', '', 'cancelled by user')
      }
    }
    this.notify(this.snapshotOf(record))
  }

  /** 单个成员被移出圆桌 / 关闭时：立即终止它的任务，不动别人。 */
  cancelParticipant(tabId: string): void {
    const record = this.current
    if (!record) return
    const run = record.runs.get(tabId)
    if (!run || isTerminalTaskState(run.state)) return
    run.cancelled = true
    run.cancelSource.cancel()
    this.apply(record, run, 'cancelled', '', 'removed from roundtable')
    this.notify(this.snapshotOf(record))
  }

  // MARK: - 单参与者执行

  private async runParticipant(record: ParticipantTaskRecord, run: ParticipantRun): Promise<void> {
    // P0-2：并行路径同样走带 onCancel 的 control——用户停止能即时推进到
    // adapter submit 的页面侧等待循环，而不是只在步骤边界生效。
    const outcome = await this.performTurn(run, record.prompt, run.cancelSource.control())
    this.apply(record, run, outcome.state, outcome.content, outcome.note)
  }

  /**
   * 单轮网页执行的**唯一实现**：probe → submit → poll，所有安全边界都在这里。
   * 并行问答（runParticipant）与跨模型 relay（executeTurn）共用它，绝不复制
   * 出第二套网页自动化逻辑。每一步都重新解析 tabId / URL，取消由 control 驱动。
   */
  private async performTurn(run: ParticipantRun, prompt: string, control: TurnControl): Promise<TurnOutcome> {
    const outcome = (state: AIChatTaskState, content = '', note = ''): TurnOutcome => ({
      tabId: run.tabId,
      platformId: run.platformId,
      displayName: run.displayName,
      state,
      content,
      note
    })
    try {
      // checking：登录没登录、输入框能不能用。每一步都重新解析——
      // 页面随时可能被用户关掉或导航走。
      const probe = await probeWithRetry(
        {
          isCancelled: control.isCancelled,
          readProbe: async () => await run.adapter.probe(this.requireContext(run))
        },
        this.params.tuning
      )
      if (control.isCancelled()) return outcome('cancelled')
      if (!probe.loggedIn) {
        return probe.reason === 'login_page'
          ? outcome('login_required', '', 'login required')
          : outcome('unsupported_page', '', probe.reason || 'input not found')
      }
      if (!probe.inputReady && !probe.generating) {
        return outcome('unsupported_page', '', 'composer not ready')
      }

      // sending：写入并提交，拿回答基线（基线在 Adapter 内部、点击前统计）。
      // P0-2：把控制器的取消通知传给 adapter——等待发送按钮期间用户停止，
      // 页面脚本即时退出，绝不带病点击发送；点击前还有最后一道取消检查。
      if (control.isCancelled()) return outcome('cancelled')
      const live = this.requireContext(run)
      const signal: SubmissionSignal = {
        isCancelled: () => control.isCancelled(),
        onCancel: (listener) => control.onCancel?.(listener) ?? (() => undefined)
      }
      const submit = await run.adapter.submit(live, prompt, signal)
      if (!submit.ok) {
        // P0-1/P0-2：提交阶段的取消（cancelled_before_submit / cancelled_after_submit）
        // 是用户的停止动作，不是执行失败——映射为 cancelled 并保留精确原因。
        if (submit.phase === 'cancelled' || /^cancelled_/.test(submit.reason)) {
          return outcome('cancelled', '', submit.reason)
        }
        return outcome('failed', '', submit.reason || 'submit failed')
      }
      if (control.isCancelled()) return outcome('cancelled')

      // generating：轮询到「停止按钮消失 + 文本稳定 + 序号晚于基线」。
      // 会话地址 / 页面标记 / 用户消息基线随提交结果下发——刷新、导航、用户
      // 手动插话都会在 poll 端被精确识别并中止本轮。submittedPrompt 供
      // poll 端做消息归属判定（P0-3）：系统自己的消息不算手动插话。
      const polled = await pollUntilAnswerStable(
        {
          isCancelled: control.isCancelled,
          currentURL: () => this.requireContext(run).url,
          ownsURL: (url) => run.adapter.matches(url),
          readProbe: async () => await run.adapter.poll(this.requireContext(run)),
          submittedURL: submit.submittedUrl,
          submittedPageToken: submit.pageToken,
          expectedUserMessageSeq: submit.userMessageSeq,
          submittedPrompt: prompt
        },
        submit.baseline,
        this.params.tuning
      )
      return outcome(polled.state, polled.content, polled.note)
    } catch (error) {
      // 页面销毁 / 导航中 / 进程崩溃：只算这一位参与者的事。
      return outcome('failed', '', String(error instanceof Error ? error.message : error))
    }
  }

  /**
   * 跨模型 relay 的单轮调用：把 tabId 指向的真实网页当成一次独立问答执行。
   * 与 ask() 的区别：只驱动指定一张卡、prompt 由调度服务给出（用于转发上一位
   * 模型的回答），不走并行任务记录、不写 conversation —— 由调度服务负责编排
   * 与落库。安全边界（成员校验 / 实时 URL 平台校验 / 每步重新解析 / 取消）与
   * 并行问答完全共用 performTurn。
   */
  async executeTurn(tabId: string, prompt: string, control: TurnControl = { isCancelled: () => false }): Promise<TurnOutcome> {
    if (!this.params.isParticipant(tabId)) {
      throw new Error(`not a roundtable participant: ${tabId}`)
    }
    const matched = this.matchParticipant(tabId)
    if (!matched) {
      throw new Error(`not an adaptable AI page: ${tabId}`)
    }
    return this.performTurn(matched.run, prompt, control)
  }

  /** describe 用的轻探测：少量重试，失败也只是「状态未知」，不炸 UI。 */
  private async probeQuietly(adapter: AIPlatformAdapter, context: AIWebCardContext): Promise<PageProbe> {
    const tuning = this.params.describeProbe ?? { attempts: 2, retryMs: 400 }
    return probeWithRetry(
      {
        isCancelled: () => false,
        readProbe: async () => await adapter.probe(context)
      },
      { probeAttempts: tuning.attempts, probeRetryMs: tuning.retryMs }
    )
  }

  /** 每次脚本执行前重新解析：页面没了就立刻终止，绝不在死页面上继续。 */
  private requireContext(run: ParticipantRun): AIWebCardContext {
    const page = this.params.resolver.resolve(run.tabId)
    if (!page) throw new Error('tab closed')
    if (!run.adapter.matches(page.url)) {
      throw new Error(`page navigated away: ${page.url}`)
    }
    return { tabId: run.tabId, webContents: page.webContents, url: page.url, title: page.title }
  }

  /** 按实时 URL 识别成员；返回可执行的参与者（未适配 / 普通资料返回 null）。 */
  private matchParticipant(tabId: string): { run: ParticipantRun; context: AIWebCardContext } | null {
    const page = this.params.resolver.resolve(tabId)
    if (!page) return null
    const resolved = this.registry.resolve(page.url)
    if (!resolved?.adapter) return null
    const adapter = resolved.adapter
    return {
      run: {
        tabId,
        platformId: adapter.id,
        displayName: adapter.displayName,
        adapter,
        state: 'idle',
        content: '',
        note: '',
        url: page.url,
        title: page.title,
        cancelled: false,
        cancelSource: new TurnCancelSource()
      },
      context: { tabId, webContents: page.webContents, url: page.url, title: page.title }
    }
  }

  // MARK: - 状态与持久化

  private snapshotOf(record: ParticipantTaskRecord): AIRoundtableTaskSnapshot {
    return {
      taskId: record.taskId,
      prompt: record.prompt,
      createdAt: record.createdAt,
      conversationId: this.currentConversationId ?? undefined,
      results: [...record.runs.values()].map((run) => ({
        tabId: run.tabId,
        platformId: run.platformId,
        displayName: run.displayName,
        state: run.state,
        content: run.content,
        note: run.note,
        url: run.url,
        title: run.title
      }))
    }
  }

  private apply(record: ParticipantTaskRecord, run: ParticipantRun, state: AIChatTaskState, content = '', note = ''): void {
    run.state = state
    run.content = content
    run.note = note
    const page = this.params.resolver.resolve(run.tabId)
    if (page) {
      run.url = page.url
      run.title = page.title
    }
    void record
    // 增量持久化挂在广播回调里：平台一完成就落库（见 persistTaskResults）。
    this.persistTaskResults(record)
    this.notify(this.snapshotOf(record))
  }

  /** 把快照里所有「终态且未落库」的参与者结果写进消息表（按 tabId 去重）。 */
  private persistTaskResults(record: ParticipantTaskRecord): void {
    const conversationId = this.currentConversationId
    if (!conversationId) return
    for (const run of record.runs.values()) {
      if (!isTerminalTaskState(run.state) || this.persisted.has(run.tabId)) continue
      try {
        insertMessage(this.params.db, {
          id: randomUUID(),
          conversationId,
          provider: run.platformId,
          role: 'assistant',
          content: run.content,
          status: run.state,
          metadata: JSON.stringify({ note: run.note, url: run.url, tabId: run.tabId, displayName: run.displayName }),
          createdAt: Date.now()
        })
        this.persisted.add(run.tabId)
      } catch (error) {
        // 记录缺失可以接受，任务失败不行。
        console.error('[participant] persist failed', run.tabId, error)
      }
    }
  }

  private createConversation(prompt: string, platformIds: string[]): string {
    const now = Date.now()
    const id = randomUUID()
    insertConversation(this.params.db, {
      id,
      title: prompt.length > TITLE_MAX ? `${prompt.slice(0, TITLE_MAX)}…` : prompt,
      prompt,
      providers: [...new Set(platformIds)].join(','),
      now
    })
    insertMessage(this.params.db, {
      id: randomUUID(),
      conversationId: id,
      provider: 'user',
      role: 'user',
      content: prompt,
      status: 'completed',
      metadata: '',
      createdAt: now
    })
    return id
  }

  /** 任务中断（忙时竞态等）：撤掉刚建的空记录，不留孤儿。 */
  discardCurrentConversation(): void {
    const conversationId = this.currentConversationId
    this.currentConversationId = null
    if (!conversationId) return
    try {
      deleteConversation(this.params.db, conversationId)
    } catch {
      // ignore
    }
  }
}
