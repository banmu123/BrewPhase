import { describe, expect, it, vi } from 'vitest'
import {
  classifySubmitFailure,
  createScriptAdapter,
  selectAllModifiersFor,
  submitOutcomeUnknown,
  type AISubmitResult
} from '../../src/main/ai-chat/adapters/types'
import { normalizeForMatch } from '../../src/main/ai-chat/automation/types'
import { isOwnSubmittedMessage, pollUntilAnswerStable } from '../../src/main/ai-chat/automation/poll-engine'
import { TurnCancelSource, type TurnControl } from '../../src/main/ai-chat/participant-service'
import type { SubmissionSignal } from '../../src/main/ai-chat/adapters/types'

/** TurnControl（onCancel 可选）→ SubmissionSignal（onCancel 必选）的测试适配。 */
function asSignal(control: TurnControl): SubmissionSignal {
  return {
    isCancelled: control.isCancelled,
    onCancel: control.onCancel ?? (() => () => undefined)
  }
}

/**
 * P0-1 / P0-2 / P1 的提交可靠性测试（mock WebContents，脚本流程逐调用驱动）。
 *
 * 核心断言：一次提交中，只有「发送动作确实从未发生」的失败才允许自动兜底；
 * 结果未知（submit_outcome_unknown）与取消（cancelled_*）绝不触发第二次提交。
 * 页面 DOM 行为由 E2E 夹具在真实 Chromium 里验证；这里守主进程编排逻辑。
 */

const SUBMIT_MARKER = 'BP-TEST-SUBMIT'

type RecordedCall = { kind: string; script: string }

function makeWorld(options: {
  submitResponses: AISubmitResult[]
  /** submitScript 调用时抛出（模拟 executeJavaScript 级异常）。 */
  submitThrows?: Error
  /** 编辑器当前文本（写入验证脚本读取）。 */
  editorText?: string
  /** 验证脚本执行时的钩子（模拟取消竞态等）。 */
  onVerify?: () => void
}) {
  const calls: RecordedCall[] = []
  const inputEvents: Array<Record<string, unknown>> = []
  let responses = [...options.submitResponses]
  const webContents = {
    focus: vi.fn(),
    sendInputEvent: vi.fn((event: Record<string, unknown>) => inputEvents.push(event)),
    executeJavaScript: vi.fn(async (script: string) => {
      if (script.includes(SUBMIT_MARKER)) {
        calls.push({ kind: 'submit', script })
        if (options.submitThrows) throw options.submitThrows
        const next = responses.shift()
        if (!next) throw new Error('unexpected extra submit call')
        // Electron executeJavaScript 会把页面脚本返回的对象反序列化成对象。
        return next
      }
      if (script.includes('__bpSubmitAbort = true')) {
        calls.push({ kind: 'abort-set', script })
        return true
      }
      if (script.includes('__bpSubmitAbort = false')) {
        calls.push({ kind: 'abort-init', script })
        return true
      }
      if (script.includes('delete window.__bpSubmitAbort')) {
        calls.push({ kind: 'abort-cleanup', script })
        return true
      }
      if (script.includes('getBoundingClientRect')) {
        calls.push({ kind: 'focus', script })
        return { x: 10, y: 10 }
      }
      if (script.includes('JSON.stringify({ text })')) {
        calls.push({ kind: 'verify', script })
        options.onVerify?.()
        return JSON.stringify({ text: options.editorText ?? '' })
      }
      throw new Error('unexpected script: ' + script.slice(0, 80))
    })
  } as unknown as Electron.WebContents

  const adapter = createScriptAdapter({
    id: 'test',
    displayName: 'Test',
    allowedHosts: ['test.local'],
    homeURL: 'https://test.local/',
    probeScript: () => '({})',
    submitScript: () => `/* ${SUBMIT_MARKER} */`,
    pollScript: () => '({})',
    focusScript: () => '(() => { void document.querySelector("i").getBoundingClientRect(); return JSON.stringify({ x: 1, y: 1 }) })()'
  })

  const context = { tabId: 't1', webContents, url: 'https://test.local/', title: 'T' }
  return { adapter, context, calls, inputEvents, webContents }
}

function kind(calls: RecordedCall[]): string[] {
  return calls.map((c) => c.kind)
}

const okResult = (overrides: Partial<AISubmitResult> = {}): AISubmitResult => ({
  ok: true,
  reason: '',
  baseline: 1,
  userMessageSeq: 1,
  ...overrides
})

describe('P0-1 classifySubmitFailure（纯函数）', () => {
  it('写入失败 → 可安全重试（retry_write）', () => {
    expect(classifySubmitFailure('input_write_failed')).toBe('retry_write')
    expect(classifySubmitFailure('input_write_failed (keyboard fallback verification failed)')).toBe('retry_write')
  })

  it('按钮不可用（发送未点击）→ 可安全重试（retry_send）', () => {
    expect(classifySubmitFailure('send_button_not_found []')).toBe('retry_send')
    expect(classifySubmitFailure('send_button_not_ready (stayed disabled) []')).toBe('retry_send')
  })

  it('结果未知 / 取消 / 输入框缺失 / 未知原因 → terminal，绝不重试', () => {
    expect(classifySubmitFailure('submit_outcome_unknown: anything')).toBe('terminal')
    expect(classifySubmitFailure('cancelled_before_submit')).toBe('terminal')
    expect(classifySubmitFailure('cancelled_after_submit (send already clicked)')).toBe('terminal')
    expect(classifySubmitFailure('input_not_found')).toBe('terminal')
    expect(classifySubmitFailure('some future reason')).toBe('terminal')
  })

  it('submitOutcomeUnknown 固定产出 confirm 阶段与可定位原因', () => {
    const result = submitOutcomeUnknown('page destroyed')
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('confirm')
    expect(result.reason).toContain('submit_outcome_unknown')
    expect(result.reason).toContain('page destroyed')
  })
})

describe('P1 selectAllModifiersFor（纯函数）', () => {
  it('macOS 用 Meta（Command）语义', () => {
    expect(selectAllModifiersFor('darwin')).toEqual(['meta'])
  })

  it('Windows / Linux 用 Control 语义', () => {
    expect(selectAllModifiersFor('win32')).toEqual(['control'])
    expect(selectAllModifiersFor('linux')).toEqual(['control'])
  })

  it('normalizeForMatch 剥离全部空白', () => {
    expect(normalizeForMatch('a b\tc\nd')).toBe('abcd')
    expect(normalizeForMatch('')).toBe('')
  })

  it('isOwnSubmittedMessage：包含本轮 prompt = 系统消息；读不到文本 = 安全失败', () => {
    expect(isOwnSubmittedMessage('原始问题内容', '讨论的原始问题内容……')).toBe(true)
    expect(isOwnSubmittedMessage('原始问题内容', '用户手动输入的另一段话')).toBe(false)
    expect(isOwnSubmittedMessage('原始问题内容', '')).toBe(false)
    expect(isOwnSubmittedMessage('原始问题内容', undefined)).toBe(false)
    expect(isOwnSubmittedMessage(undefined, '任意文本')).toBe(false)
  })
})

describe('P0-2 createScriptAdapter.submit 的取消标记生命周期', () => {
  it('提交前初始化标记、提交后清理标记', async () => {
    const world = makeWorld({ submitResponses: [okResult()] })
    await world.adapter.submit(world.context, '问题')
    expect(kind(world.calls)).toContain('abort-init')
    expect(kind(world.calls)).toContain('abort-cleanup')
  })

  it('取消信号触发 → 页面侧标记被置位（写入本轮 WebContents）', async () => {
    const world = makeWorld({ submitResponses: [okResult()] })
    const source = new TurnCancelSource()
    const pending = world.adapter.submit(world.context, '问题', asSignal(source.control()))
    source.cancel()
    await pending
    expect(kind(world.calls)).toContain('abort-set')
  })

  it('提交结束后注销监听：旧任务的取消不再影响页面标记', async () => {
    const world = makeWorld({ submitResponses: [okResult()] })
    const source = new TurnCancelSource()
    await world.adapter.submit(world.context, '问题', asSignal(source.control()))
    const abortCount = kind(world.calls).filter((k) => k === 'abort-set').length
    source.cancel()
    expect(kind(world.calls).filter((k) => k === 'abort-set').length).toBe(abortCount)
  })
})

describe('P0-1 createScriptAdapter.submit 的重试状态机', () => {
  it('写入失败 → 允许安全输入兜底（可信键盘重写 + 校验 + 第二次提交）', async () => {
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' },
        okResult()
      ],
      editorText: '问题'
    })
    const result = await world.adapter.submit(world.context, '问题')
    expect(result.ok).toBe(true)
    // 兜底链路真实发生：聚焦点击 + 键盘事件 + 写入验证 + 第二次提交。
    expect(kind(world.calls)).toEqual(expect.arrayContaining(['focus', 'verify', 'submit']))
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(2)
    expect(world.inputEvents.length).toBeGreaterThan(0)
    // 全选修饰键按当前平台选择（测试机 darwin → meta；CI win32/linux → control）。
    const selectAll = world.inputEvents.find((e) => e.keyCode === 'a' && e.type === 'keyDown')
    expect(selectAll).toMatchObject({ modifiers: selectAllModifiersFor(process.platform) })
  })

  it('兜底后校验不完整 → input_write_failed 明确失败，不进入第二次提交', async () => {
    const world = makeWorld({
      submitResponses: [{ ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' }],
      editorText: '残留的上一轮内容'
    })
    const result = await world.adapter.submit(world.context, '问题')
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('input_write_failed')
    expect(result.phase).toBe('write')
    // 只执行过第一次提交脚本——绝不带残留内容再点发送。
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(1)
  })

  it('结果未知（send 已点击但确认失败）→ 原样返回，零兜底零重发', async () => {
    const unknown = submitOutcomeUnknown('grace window elapsed')
    const world = makeWorld({ submitResponses: [unknown] })
    const result = await world.adapter.submit(world.context, '问题')
    expect(result).toEqual(unknown)
    // 没有 sendInputEvent（无键盘兜底）、没有第二次提交脚本。
    expect(world.inputEvents).toHaveLength(0)
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(1)
    expect(result.phase).toBe('confirm')
  })

  it('cancelled_before_submit → 原样返回，不触发兜底', async () => {
    const cancelled: AISubmitResult = { ok: false, reason: 'cancelled_before_submit', baseline: 0, phase: 'cancelled' }
    const world = makeWorld({ submitResponses: [cancelled] })
    const result = await world.adapter.submit(world.context, '问题', asSignal(new TurnCancelSource().control()))
    expect(result).toEqual(cancelled)
    expect(world.inputEvents).toHaveLength(0)
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(1)
  })

  it('send_button_not_found（发送未点击）→ 允许兜底重试一次', async () => {
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'send_button_not_found []', baseline: 0, phase: 'send' },
        okResult()
      ],
      editorText: '问题'
    })
    const result = await world.adapter.submit(world.context, '问题')
    expect(result.ok).toBe(true)
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(2)
  })

  it('兜底后第二次提交仍失败（即使可重试分类）→ 不再第三次尝试', async () => {
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' },
        { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' }
      ],
      editorText: '问题'
    })
    const result = await world.adapter.submit(world.context, '问题')
    expect(result.ok).toBe(false)
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(2)
  })

  it('executeJavaScript 级异常 → submit_outcome_unknown，绝不默认「没发出去」', async () => {
    const world = makeWorld({ submitResponses: [], submitThrows: new Error('page destroyed') })
    const result = await world.adapter.submit(world.context, '问题')
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('confirm')
    expect(result.reason).toContain('submit_outcome_unknown')
    expect(result.reason).toContain('page destroyed')
    expect(world.inputEvents).toHaveLength(0)
  })

  it('兜底中途取消 → 第二次提交返回 cancelled_before_submit（页面侧标记已置位）', async () => {
    const source = new TurnCancelSource()
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'send_button_not_found []', baseline: 0, phase: 'send' },
        { ok: false, reason: 'cancelled_before_submit', baseline: 0, phase: 'cancelled' }
      ],
      editorText: '问题',
      onVerify: () => source.cancel() // 模拟兜底（写入验证）期间用户点击停止
    })
    const result = await world.adapter.submit(world.context, '问题', asSignal(source.control()))
    // 取消标记被真实写进页面（页面脚本下一轮询点会自行退出）。
    expect(kind(world.calls)).toContain('abort-set')
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('cancelled')
  })

  it('进入 submit 前已取消 → 不做任何兜底，直接返回 cancelled_before_submit', async () => {
    const source = new TurnCancelSource()
    const world = makeWorld({
      submitResponses: [{ ok: false, reason: 'send_button_not_found []', baseline: 0, phase: 'send' }]
    })
    source.cancel()
    const result = await world.adapter.submit(world.context, '问题', asSignal(source.control()))
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('cancelled')
    expect(result.reason).toBe('cancelled_before_submit')
    expect(world.inputEvents).toHaveLength(0)
    // 第二个响应没被消费——没有第二次提交。
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(1)
  })
})

describe('P0-3 pollUntilAnswerStable 的消息归属判定', () => {
  const tuning = { pollIntervalMs: 1, timeoutMs: 200 }

  function runPoll(hooks: Parameters<typeof pollUntilAnswerStable>[0]) {
    return pollUntilAnswerStable(hooks, 0, tuning)
  }

  it('计数超预期但最新文本是本轮 prompt（系统消息延迟渲染）→ 不判手动插话', async () => {
    const outcome = await runPoll({
      isCancelled: () => false,
      currentURL: () => 'https://x.test/',
      ownsURL: () => true,
      readProbe: async () => ({
        generating: false,
        answer: '回答',
        answerSeq: 1,
        userMessageSeq: 2,
        lastUserText: '本轮系统提交的问题全文'
      }),
      submittedPrompt: '本轮系统提交的问题全文',
      expectedUserMessageSeq: 1
    })
    expect(outcome.state).toBe('completed')
    expect(outcome.note).not.toContain('manual message')
  })

  it('计数超预期且文本不属于本轮 prompt（真正的手动插话）→ 立即中止', async () => {
    const outcome = await runPoll({
      isCancelled: () => false,
      currentURL: () => 'https://x.test/',
      ownsURL: () => true,
      readProbe: async () => ({
        generating: false,
        answer: '',
        answerSeq: 0,
        userMessageSeq: 3,
        lastUserText: '用户手动敲入的另一条消息'
      }),
      submittedPrompt: '本轮系统提交的问题全文',
      expectedUserMessageSeq: 1
    })
    expect(outcome.state).toBe('failed')
    expect(outcome.note).toContain('user sent a manual message')
  })

  it('计数超预期但读不到最新文本 → 安全失败（归属未知按疑似插话处理）', async () => {
    const outcome = await runPoll({
      isCancelled: () => false,
      currentURL: () => 'https://x.test/',
      ownsURL: () => true,
      readProbe: async () => ({
        generating: false,
        answer: '',
        answerSeq: 0,
        userMessageSeq: 2,
        lastUserText: ''
      }),
      submittedPrompt: '本轮系统提交的问题全文',
      expectedUserMessageSeq: 1
    })
    expect(outcome.state).toBe('failed')
    expect(outcome.note).toContain('user sent a manual message')
  })

  it('计数超预期但从未提供 submittedPrompt（旧调用方）→ 保持保守中止', async () => {
    const outcome = await runPoll({
      isCancelled: () => false,
      currentURL: () => 'https://x.test/',
      ownsURL: () => true,
      readProbe: async () => ({
        generating: false,
        answer: '',
        answerSeq: 0,
        userMessageSeq: 2
      }),
      expectedUserMessageSeq: 1
    })
    expect(outcome.state).toBe('failed')
    expect(outcome.note).toContain('user sent a manual message')
  })
})
