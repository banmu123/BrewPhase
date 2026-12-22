import type { PageProbe } from './types'
import { normalizeForMatch } from './types'

/**
 * 探测与轮询的**共享引擎**。
 *
 * 两条执行路径共用同一套判定，保证行为永不漂移：
 * - 遗留 provider 路径（TaskCoordinator，AgentPageManager 隐藏页）；
 * - 圆桌 tabId 路径（participant-service，真实 WebCard WebContents）。
 *
 * 完成判定不看时间看页面（三条同时成立才算完）：
 * 「停止按钮消失 + 回答文本连续两次一致 + 回答序号晚于提交基线」；
 * 凑不齐就老实报 timeout / failed，不把半截输出伪装成最终回答。
 */

export type ProbeHooks = {
  isCancelled(): boolean
  readProbe(): Promise<PageProbe>
}

/** 轮询路径消费这些字段——Adapter 的 poll 结果与完整 PageProbe 都满足。 */
export type PollProbe = {
  generating: boolean
  answer: string
  answerSeq: number
  /** 当前页面上的提交标记；与提交时不一致 = 页面被刷新或导航（P3 检测）。 */
  pageToken?: string
  /** 当前用户消息节点数；超出提交时的预期 = 疑似用户手动插话（P4 检测）。 */
  userMessageSeq?: number
  /**
   * 最新一条用户消息的可见文本（P0-3 归属判定）：与提交 prompt 归一化匹配
   * = 本轮系统消息自己（延迟渲染 / 重挂载），不匹配 = 真正的用户手动插话。
   */
  lastUserText?: string
}

export type PollHooks = {
  isCancelled(): boolean
  /** 当前页面 URL（每次轮询实时读取，导航离场即失败）。 */
  currentURL(): string
  /** 页面是否仍属于本轮 Adapter 的域名范围。 */
  ownsURL(url: string): boolean
  readProbe(): Promise<PollProbe>
  /**
   * 提交时的页面地址（origin+pathname）。轮询期间变化 = 用户切到了同域名的
   * 另一个会话——继续轮询会把别的会话的回答当成回答、把转发消息发进错误的
   * 会话，必须立即中止本轮。
   */
  submittedURL?: string
  /**
   * 提交时写入 window 的标记。轮询读数与提交时不一致 = 页面被刷新或导航
   * （window 状态丢失），旧 DOM 引用与重新计数的回答序号都不可信，中止本轮。
   */
  submittedPageToken?: string
  /**
   * 提交确认后的用户消息节点数（本轮结束前的预期值）。轮询读数超出它 =
   * 疑似用户在自动交流期间手动发了一条消息——结合 submittedPrompt 的文本
   * 归属判定（P0-3），确认是真正的手动消息才中止本轮。
   */
  expectedUserMessageSeq?: number
  /**
   * 本轮提交给页面的原始 prompt（P0-3 消息归属判定依据）：最新用户消息
   * 的归一化文本包含它 = 系统自己的消息；不包含 = 用户手动插话。
   */
  submittedPrompt?: string
}

export type PollOutcome = { state: 'completed' | 'timeout' | 'failed' | 'cancelled'; content: string; note: string }

const POLL_INTERVAL_MS = 900
const STABLE_ROUNDS_REQUIRED = 2
const EMPTY_ANSWER_GRACE_ROUNDS = 4
const TIMEOUT_MS = 180_000
const PROBE_ATTEMPTS = 10
const PROBE_RETRY_MS = 700

export type EngineTuning = {
  pollIntervalMs?: number
  timeoutMs?: number
  probeAttempts?: number
  probeRetryMs?: number
}

/**
 * SPA 首次打开要等 CDN 与框架挂载，输入框不是页面打开就存在的。
 * 探测未就绪时小步重试（login_page 除外——那是确定性结论，不用等）。
 */
export async function probeWithRetry(hooks: ProbeHooks, tuning: EngineTuning = {}): Promise<PageProbe> {
  const attempts = tuning.probeAttempts ?? PROBE_ATTEMPTS
  const retryMs = tuning.probeRetryMs ?? PROBE_RETRY_MS
  let last: PageProbe = { loggedIn: false, reason: 'probe failed', inputReady: false, generating: false, answer: '', answerSeq: 0 }
  for (let i = 0; i < attempts; i += 1) {
    if (hooks.isCancelled()) break
    try {
      const probe = await hooks.readProbe()
      if (probe.inputReady || probe.reason === 'login_page') return probe
      last = probe
    } catch (error) {
      last = { ...last, reason: String(error instanceof Error ? error.message : error) }
    }
    await sleep(retryMs)
  }
  return last
}

/**
 * 轮询到完成：回答序号晚于基线 + 已停止生成 + 文本连续稳定。
 * 每一轮都先检查取消、URL 归属与页面存活（readProbe 抛错 = 页面可能
 * 正在跳转，单轮不判死，由超时兜底）。
 */
export async function pollUntilAnswerStable(
  hooks: PollHooks,
  baseline: number,
  tuning: EngineTuning = {}
): Promise<PollOutcome> {
  const pollIntervalMs = tuning.pollIntervalMs ?? POLL_INTERVAL_MS
  const timeoutMs = tuning.timeoutMs ?? TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  let lastAnswer = ''
  let stableRounds = 0
  let emptyRounds = 0
  // 诊断记账：超时时据此区分三种失败，而不是一律报 timeout。
  // A 没收到消息：从未出现新回答序号，也未见生成中；
  // B 读取失败：出现过新回答 / 生成中，但始终提取不到文本；
  // C 完成检测失败：生成中一直不结束（停止按钮选择器失效或真的没结束）。
  let everNewAnswer = false
  let everGenerating = false
  let everNonEmptyAnswer = false
  let lastGenerating = false
  /**
   * 见过生成中、随后生成结束，但没有任何新回答节点/文本——读取失败的候选信号。
   *
   * 注意：真实 Claude 发送后会从 /new 导航到 /chat/<id>，导航期间回答节点尚未
   * 渲染，停止按钮却可能先出现又消失。若仅凭这个窗口就判失败会把正常的慢加载
   * 误杀。因此这里要求「更长的稳定空窗 + 期间完全没有新节点或文本」才算读取失败，
   * 宽限期显著长于原来的 4 轮（约 3.6s），给页面导航与节点渲染留足时间。
   */
  let postGenerationEmptyRounds = 0
  const POST_GENERATION_EMPTY_GRACE = 12 // 12 × 900ms ≈ 11s 的稳定空窗才判读取失败

  while (Date.now() < deadline) {
    if (hooks.isCancelled()) {
      return { state: 'cancelled', content: '', note: 'cancelled by user' }
    }

    const url = hooks.currentURL()
    if (!hooks.ownsURL(url)) {
      return { state: 'failed', content: '', note: `page navigated away: ${url}` }
    }
    // 同域名内的会话切换检测：地址与提交时不一致，本轮的基线与页面上下文
    // 全部失效，立即中止（绝不把转发消息发进另一个会话）。
    if (hooks.submittedURL !== undefined && sameAddress(url) !== hooks.submittedURL) {
      return { state: 'failed', content: '', note: `page navigated to another conversation: ${url}` }
    }

    let probe: PollProbe
    try {
      probe = await hooks.readProbe()
    } catch {
      // 单轮执行失败不判死：页面可能正在跳转。连续失败由超时兜底。
      await sleep(pollIntervalMs)
      continue
    }

    // 页面刷新/导航检测：window 标记与提交时不一致（刷新会清掉 window 状态），
    // 回答序号与旧 DOM 引用都不可信，立即中止，不把历史回答当成新回答。
    if (hooks.submittedPageToken !== undefined && (probe.pageToken ?? '') !== hooks.submittedPageToken) {
      return { state: 'failed', content: '', note: 'page was reloaded or navigated during the turn' }
    }
    // 用户手动插话检测（P0-3 消息归属判定）：自动交流期间用户消息数超出
    // 提交时的预期只是「疑似」——必须结合文本归属确认：最新用户消息的
    // 归一化文本包含本轮提交的 prompt = 系统自己的消息（页面异步渲染 /
    // 节点重挂载导致计数波动），不包含（或读不到文本）= 真正的用户手动
    // 插话 → 立即中止（安全策略：永不覆盖用户手动输入，读不到归属时安全失败）。
    if (
      hooks.expectedUserMessageSeq !== undefined &&
      (probe.userMessageSeq ?? hooks.expectedUserMessageSeq) > hooks.expectedUserMessageSeq &&
      !isOwnSubmittedMessage(hooks.submittedPrompt, probe.lastUserText)
    ) {
      return {
        state: 'failed',
        content: '',
        note: 'user sent a manual message during the relay; stopped to avoid mixing contexts'
      }
    }

    const isNewAnswer = probe.answerSeq > baseline
    if (isNewAnswer) everNewAnswer = true
    if (probe.generating) everGenerating = true
    if (probe.answer.length > 0) everNonEmptyAnswer = true
    lastGenerating = probe.generating
    if (isNewAnswer && !probe.generating && probe.answer.length > 0) {
      if (probe.answer === lastAnswer) {
        stableRounds += 1
      } else {
        stableRounds = 0
        lastAnswer = probe.answer
      }
      if (stableRounds >= STABLE_ROUNDS_REQUIRED) {
        return { state: 'completed', content: probe.answer, note: '' }
      }
      emptyRounds = 0
    } else if (isNewAnswer && !probe.generating && probe.answer.length === 0) {
      // 已有新回答出现、已停止生成、却提取不到文本：多半是改版。
      emptyRounds += 1
      if (emptyRounds >= EMPTY_ANSWER_GRACE_ROUNDS) {
        return { state: 'failed', content: '', note: 'answer_empty (layout may have changed)' }
      }
    } else {
      stableRounds = 0
      emptyRounds = 0
      if (isNewAnswer && probe.answer.length > 0) lastAnswer = probe.answer
    }

    // 生成中→生成结束，但既没有新回答节点、也读不到文本：读取失败的候选信号。
    // 这里刻意保守：必须持续足够长的稳定空窗（覆盖页面导航 + 节点渲染），
    // 且期间 URL 仍归本平台、没有任何新节点或文本，才判失败。避免把正常的慢
    // 加载 / 页面跳转误杀成「读取失败」。
    if (everGenerating && !probe.generating && !isNewAnswer && probe.answer.length === 0) {
      postGenerationEmptyRounds += 1
      if (postGenerationEmptyRounds >= POST_GENERATION_EMPTY_GRACE) {
        return {
          state: 'failed',
          content: '',
          note: 'no readable answer after generation ended (the page may have changed or the reply failed)'
        }
      }
    } else {
      postGenerationEmptyRounds = 0
    }

    await sleep(pollIntervalMs)
  }

  // 三类失败给出可区分的原因，便于用户/日志判断是没发到、读不到、还是停不下来。
  let diagnosis: string
  if (!everNewAnswer && !everGenerating) {
    diagnosis = 'no new answer observed (message may not have been delivered)'
  } else if ((everNewAnswer || everGenerating) && !everNonEmptyAnswer) {
    diagnosis = 'answer text never became readable (layout may have changed)'
  } else if (lastGenerating) {
    diagnosis = 'generation never ended (stop indicator may have changed)'
  } else {
    diagnosis = 'answer never stabilized'
  }
  return {
    state: 'timeout',
    content: lastAnswer,
    note: `no stable completion within ${Math.round(timeoutMs / 1000)}s: ${diagnosis}`
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * P0-3 消息归属判定（纯函数，单测覆盖）：计数超预期时，最新用户消息是否
 * 是本轮系统提交的那条。
 *
 * 判定规则（宁可安全失败）：
 * - 提交 prompt 与最新用户消息文本都能归一化、且后者包含前者 → 是系统消息；
 * - 两者任一读不到文本 → 归属未知 → 按「疑似手动插话」处理（安全失败，
 *   不覆盖、不删除用户消息）。
 */
export function isOwnSubmittedMessage(submittedPrompt: string | undefined, lastUserText: string | undefined): boolean {
  const own = normalizeForMatch(submittedPrompt ?? '')
  const seen = normalizeForMatch(lastUserText ?? '')
  if (own.length === 0 || seen.length === 0) return false
  return seen.indexOf(own) !== -1
}

/** 提取 origin+pathname 作为「会话地址」：容忍 hash/query 变化，会话切换必变。 */
export function sameAddress(url: string): string {
  try {
    const u = new URL(url)
    return u.origin + u.pathname
  } catch {
    return url
  }
}
