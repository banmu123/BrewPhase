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
const PREPARE_MARKER = 'BP-TEST-PREPARE'
const CONFIRM_MARKER = 'BP-TEST-CONFIRM'

type RecordedCall = { kind: string; script: string }

function makeWorld(options: {
  submitResponses: AISubmitResult[]
  /** 可信 Enter 兜底路径的确认脚本响应队列。 */
  confirmResponses?: AISubmitResult[]
  /** submitScript 调用时抛出（模拟 executeJavaScript 级异常）。 */
  submitThrows?: Error
  /** 编辑器当前文本（写入验证脚本读取）。 */
  editorText?: string
  /** 验证脚本执行时的钩子（模拟取消竞态等）。 */
  onVerify?: () => void
  /** 基线脚本执行时的钩子（模拟「记录基线后、可信 Enter 前」取消竞态）。 */
  onPrepare?: () => void
  /** 可信 Enter 预检脚本的焦点状态（默认 true = 焦点仍在目标输入框）。 */
  precheckFocused?: boolean
  /** 可信 Enter 预检脚本读到的编辑器文本（默认用 editorText）。 */
  precheckText?: string
  /** 兜底清空校验（CLEAR_EDITOR_SCRIPT）的响应序列：每次调用 shift 一个文本，
   *  用尽后回落为空字符串（清空成功）。非空 = 仍有残留 → 有界重试。 */
  clearCheckTexts?: string[]
}) {
  const calls: RecordedCall[] = []
  const inputEvents: Array<Record<string, unknown>> = []
  /** 关键动作先后顺序（断言「基线先于可信 Enter、Enter 先于确认」）。 */
  const order: string[] = []
  let responses = [...options.submitResponses]
  const confirmResponses = [...(options.confirmResponses ?? [])]
  const isPlainEnter = (event: Record<string, unknown>): boolean => {
    if (event.type !== 'keyDown' || event.keyCode !== 'Enter') return false
    const mods = event.modifiers
    return !Array.isArray(mods) || mods.length === 0
  }
  const webContents = {
    focus: vi.fn(),
    selectAll: vi.fn(),
    sendInputEvent: vi.fn((event: Record<string, unknown>) => {
      inputEvents.push(event)
      order.push(isPlainEnter(event) ? 'enter' : 'input')
    }),
    executeJavaScript: vi.fn(async (script: string) => {
      if (script.includes(SUBMIT_MARKER)) {
        calls.push({ kind: 'submit', script })
        order.push('submit')
        if (options.submitThrows) throw options.submitThrows
        const next = responses.shift()
        if (!next) throw new Error('unexpected extra submit call')
        // Electron executeJavaScript 会把页面脚本返回的对象反序列化成对象。
        return next
      }
      if (script.includes(PREPARE_MARKER)) {
        calls.push({ kind: 'prepare', script })
        order.push('prepare')
        options.onPrepare?.()
        return { baseline: 3, userSeq: 0 }
      }
      if (script.includes(CONFIRM_MARKER)) {
        calls.push({ kind: 'confirm', script })
        order.push('confirm')
        const next = confirmResponses.shift()
        if (!next) throw new Error('unexpected confirm call')
        return next
      }
      if (script.includes('JSON.stringify({ focused:')) {
        calls.push({ kind: 'precheck', script })
        order.push('precheck')
        return JSON.stringify({
          focused: options.precheckFocused ?? true,
          text: options.precheckText ?? options.editorText ?? ''
        })
      }
      if (script.includes('__bpSubmitAbort = true')) {
        calls.push({ kind: 'abort-set', script })
        return true
      }
      if (script.includes("el.focus()")) {
        // 兜底清空循环的脚本聚焦（FOCUS_TARGET_SCRIPT）。
        calls.push({ kind: 'focusTarget', script })
        return true
      }
      if (script.includes('clearCheck')) {
        // 兜底清空校验：按序列返回残留文本，用尽后回落为空（清空成功）。
        calls.push({ kind: 'clearCheck', script })
        order.push('clearCheck')
        const next = (options.clearCheckTexts ?? []).shift()
        return JSON.stringify({ clearCheck: true, text: next ?? '' })
      }
      if (script.includes("document.execCommand('selectAll'")) {
        // 清空循环里的页面级编辑命令（selectAll + delete）。
        calls.push({ kind: 'clear-cmd', script })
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
        order.push('focus')
        return { x: 10, y: 10 }
      }
      if (script.includes('JSON.stringify({ text })')) {
        calls.push({ kind: 'verify', script })
        order.push('verify')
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
    focusScript: () => '(() => { void document.querySelector("i").getBoundingClientRect(); return JSON.stringify({ x: 1, y: 1 }) })()',
    prepareSendScript: () => `/* ${PREPARE_MARKER} */`,
    confirmSubmitScript: () => `/* ${CONFIRM_MARKER} */`
  } as Parameters<typeof createScriptAdapter>[0])

  const context = { tabId: 't1', webContents, url: 'https://test.local/', title: 'T' }
  return { adapter, context, calls, inputEvents, order, webContents }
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

  it('问题5：进入 submit 前已取消 → 不执行任何脚本（连初始化都不做），直接返回 cancelled_before_submit', async () => {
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
    // 已取消的信号不得发送：连 init / submit 脚本都不执行（避免 abort 标记
    // 先被置位又被初始化为 false，消息照样发出）。
    expect(world.calls).toHaveLength(0)
    expect(world.webContents.executeJavaScript).not.toHaveBeenCalled()
  })

  it('问题3：多行文本换行丢失 → 写入校验失败，不进入第二次提交', async () => {
    const prompt = 'line1\nline2'
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' },
        okResult()
      ],
      // 兜底输入把换行丢了：去空白后与 prompt 相同，逐行比较必须发现差异。
      editorText: 'line1line2'
    })
    const result = await world.adapter.submit(world.context, prompt)
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('input_write_failed')
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(1)
  })

  it('问题3：换行用 Shift+Enter（keyDown Enter + char \\r + keyUp Enter），绝不发裸 Enter / char 换行', async () => {
    const prompt = 'a\nb\nc'
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' },
        okResult()
      ],
      editorText: prompt
    })
    const result = await world.adapter.submit(world.context, prompt)
    expect(result.ok).toBe(true)
    const newlineEvents = world.inputEvents.filter(
      (e) =>
        (e.type === 'keyDown' && e.keyCode === 'Enter') ||
        (e.type === 'char' && (e.keyCode === '\r' || e.keyCode === '\n' || e.keyCode === 'Enter')) ||
        (e.type === 'keyUp' && e.keyCode === 'Enter')
    )
    // 2 个换行 × 3 事件（keyDown + char + keyUp），全部带 shift 修饰键。
    expect(newlineEvents).toHaveLength(6)
    for (const ev of newlineEvents) expect(ev.modifiers).toEqual(['shift'])
    expect(newlineEvents.map((e) => e.type)).toEqual([
      'keyDown',
      'char',
      'keyUp',
      'keyDown',
      'char',
      'keyUp'
    ])
    // 绝没有「裸 Enter」（会触发发送）也没有 char '\n'（换行会丢）。
    const bareEnter = world.inputEvents.filter(
      (e) => e.keyCode === 'Enter' && !(Array.isArray(e.modifiers) && e.modifiers.includes('shift'))
    )
    expect(bareEnter).toHaveLength(0)
    const rawNewlineChars = world.inputEvents.filter((e) => e.type === 'char' && e.keyCode === '\n')
    expect(rawNewlineChars).toHaveLength(0)
  })

  it('问题1：兜底校验通过但按钮仍不可用 → 检查取消+记录基线+单次可信 Enter+只做确认', async () => {
    const prompt = '容错测试'
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' },
        { ok: false, reason: 'send_button_not_ready []', baseline: 0, phase: 'send' }
      ],
      confirmResponses: [okResult({ baseline: 3, userMessageSeq: 1 })],
      editorText: prompt
    })
    const result = await world.adapter.submit(world.context, prompt)
    expect(result.ok).toBe(true)
    expect(result.baseline).toBe(3)
    // 关键动作顺序：兜底写入校验 → 二次提交（仍无按钮）→ 记录基线 → 预检 → 可信 Enter → 只做确认。
    const keyOrder = world.order.filter((o) => ['submit', 'focus', 'verify', 'prepare', 'precheck', 'enter', 'confirm'].includes(o))
    expect(keyOrder).toEqual(['submit', 'focus', 'verify', 'submit', 'prepare', 'precheck', 'enter', 'confirm'])
    // 可信 Enter 恰好一次（keyDown + keyUp，无 shift、无 char），绝不第二次发送。
    const plainEnter = world.inputEvents.filter((e) => e.keyCode === 'Enter')
    expect(plainEnter.map((e) => e.type)).toEqual(['keyDown', 'keyUp'])
    expect(plainEnter.every((e) => !Array.isArray(e.modifiers) || e.modifiers.length === 0)).toBe(true)
    // 没有第三次 submit 脚本调用。
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(2)
  })

  it('问题1：可信 Enter 之后确认失败 → 只返回 submit_outcome_unknown，绝不再次发送', async () => {
    const prompt = '容错测试'
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'send_button_not_found []', baseline: 0, phase: 'send' },
        { ok: false, reason: 'send_button_not_found []', baseline: 0, phase: 'send' }
      ],
      confirmResponses: [submitOutcomeUnknown('confirm grace window elapsed')],
      editorText: prompt
    })
    const result = await world.adapter.submit(world.context, prompt)
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('confirm')
    expect(result.reason).toContain('submit_outcome_unknown')
    // 可信 Enter 只发生过一次；确认之后没有任何再次提交。
    expect(world.inputEvents.filter((e) => e.keyCode === 'Enter')).toHaveLength(2) // keyDown + keyUp
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(2)
  })

  it('问题1：可信 Enter 之前检查取消 → 取消则变为 cancelled_before_submit，不按 Enter', async () => {
    const source = new TurnCancelSource()
    const prompt = '容错测试'
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'send_button_not_found []', baseline: 0, phase: 'send' },
        { ok: false, reason: 'send_button_not_found []', baseline: 0, phase: 'send' }
      ],
      editorText: prompt,
      // 二次提交返回后、可信 Enter 之前取消：onVerify 太早（之前就会检查），
      // 这里在 prepare 之后触发取消——需等基线脚本执行时再取消。
      onPrepare: () => source.cancel()
    })
    const result = await world.adapter.submit(world.context, prompt, asSignal(source.control()))
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('cancelled')
    expect(result.reason).toBe('cancelled_before_submit')
    // 取消发生在按下可信 Enter 之前：一次可信 Enter 都没有发出。
    expect(world.inputEvents.filter((e) => e.keyCode === 'Enter')).toHaveLength(0)
    expect(kind(world.calls)).not.toContain('confirm')
  })

  it('问题2：可信 Enter 前焦点不在目标输入框 → 不发送（precheck 失败，实际 Enter 0 次）', async () => {
    const prompt = '焦点预检'
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' },
        { ok: false, reason: 'send_button_not_ready []', baseline: 0, phase: 'send' }
      ],
      confirmResponses: [okResult()],
      editorText: prompt,
      precheckFocused: false
    })
    const result = await world.adapter.submit(world.context, prompt)
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('send')
    expect(result.reason).toContain('trusted_enter_precheck_failed')
    expect(result.reason).toContain('focus')
    // 不发送可信 Enter、不做确认。
    expect(world.inputEvents.filter((e) => e.keyCode === 'Enter')).toHaveLength(0)
    expect(kind(world.calls)).not.toContain('confirm')
    expect(world.order).toContain('precheck')
    expect(world.order).not.toContain('enter')
  })

  it('问题2：可信 Enter 前内容与 prompt 不一致 → 不发送（precheck 失败，实际 Enter 0 次）', async () => {
    const prompt = '内容预检'
    const world = makeWorld({
      submitResponses: [
        { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' },
        { ok: false, reason: 'send_button_not_ready []', baseline: 0, phase: 'send' }
      ],
      confirmResponses: [okResult()],
      editorText: prompt,
      precheckText: '被外部改动的文本'
    })
    const result = await world.adapter.submit(world.context, prompt)
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('send')
    expect(result.reason).toContain('trusted_enter_precheck_failed')
    expect(result.reason).toMatch(/content/)
    expect(world.inputEvents.filter((e) => e.keyCode === 'Enter')).toHaveLength(0)
    expect(kind(world.calls)).not.toContain('confirm')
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

describe('2026-12-22 键盘兜底清空校验（editor holds 4286 vs expected 2054 根因修复）', () => {
  const writeFail: AISubmitResult = { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' }

  it('清空 3 轮仍有残留 → input_write_failed(could not clear)，零逐字符输入、不进入第二次提交', async () => {
    const world = makeWorld({
      submitResponses: [writeFail],
      clearCheckTexts: ['残留甲', '残留乙', '残留丙']
    })
    const result = await world.adapter.submit(world.context, '问题')
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('write')
    expect(result.reason).toContain('could not clear the editor after 3 attempts')
    expect(result.reason).toContain('not typing over stale content')
    // 绝不带残留叠加输入：char 事件只允许每轮清空的**单个空格触发字符**
    // （3 轮 = 3 个），不存在 prompt 内容的逐字符输入；第二次提交从未发生。
    const charEvents = world.inputEvents.filter((e) => e.type === 'char')
    expect(charEvents.map((e) => e.keyCode)).toEqual([' ', ' ', ' '])
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(1)
    // 清空校验恰好执行 3 轮。
    expect(kind(world.calls).filter((k) => k === 'clearCheck')).toHaveLength(3)
  })

  it('清空第 2 轮成功 → 兜底继续：逐字符输入 + 写入校验 + 第二次提交', async () => {
    const world = makeWorld({
      submitResponses: [writeFail, okResult()],
      clearCheckTexts: ['上一轮的残留内容'],
      editorText: '问题'
    })
    const result = await world.adapter.submit(world.context, '问题')
    expect(result.ok).toBe(true)
    // 清空校验 2 次（第 1 次残留、第 2 次干净），随后逐字符输入发生。
    expect(kind(world.calls).filter((k) => k === 'clearCheck')).toHaveLength(2)
    const charEvents = world.inputEvents.filter((e) => e.type === 'char')
    // 2 个空格触发字符 + prompt「问题」逐字符 2 个 = 4。
    expect(charEvents.map((e) => e.keyCode)).toEqual([' ', ' ', '问', '题'])
    expect(kind(world.calls).filter((k) => k === 'submit')).toHaveLength(2)
  })

  it('清空一次即干净（正常路径）→ 单轮清空、无额外重试', async () => {
    const world = makeWorld({
      submitResponses: [{ ok: false, reason: 'send_button_not_found []', baseline: 0, phase: 'send' }, okResult()],
      editorText: '问题'
    })
    const result = await world.adapter.submit(world.context, '问题')
    expect(result.ok).toBe(true)
    expect(kind(world.calls).filter((k) => k === 'clearCheck')).toHaveLength(1)
  })
})
