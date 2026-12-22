import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chatgptAdapter, chatgptScripts } from '../../src/main/ai-chat/adapters/platforms/chatgpt'
import { claudeAdapter, claudeScripts } from '../../src/main/ai-chat/adapters/platforms/claude'
import { pollUntilAnswerStable } from '../../src/main/ai-chat/automation/poll-engine'
import { startAdapterHarness, type AdapterHarness } from './support/adapter-harness'

/**
 * 真实 DOM 集成测试：**真实 adapter 脚本**（chatgpt.ts / claude.ts 的
 * probe/submit/poll 求值结果）与**真实主进程编排**（createScriptAdapter.submit）
 * 跑在真实 Chromium 页面（Electron harness）上；可信键盘事件走真实的
 * webContents.sendInputEvent。不是 mock 返回值。
 *
 * 覆盖（本轮修复的 5 个问题）：
 * 1. 无发送按钮：脚本不合成 Enter，返回 phase 'send'；兜底后按钮仍不可用时只发
 *    一次可信 Enter，确认不了返回 submit_outcome_unknown（实际发送 0 次）。
 * 2. 虚拟列表：旧用户节点卸载 + 新节点追加（数量不变）仍能确认成功；poll 的
 *    手动插话检测同样发现（数量不变但新节点身份出现）。
 * 3. 多行文本：键盘兜底用 Shift+Enter 保留全部换行、逐行校验；校验读的是被
 *    聚焦的同一个元素（页面上第一个 contenteditable 是隐藏诱饵）。
 * 4. 文本匹配只认新节点：历史里有相同文本的旧节点，新节点不是本轮消息时不得确认。
 */

/**
 * 图形环境守卫：本套件需要启动 Electron 窗口（真实 Chromium + 真实 webContents
 * 通道）。无图形会话（如 headless Linux 未设 DISPLAY / WAYLAND_DISPLAY）或
 * Electron 底座启动失败时显式 skip 并打印原因，不报环境错误。
 * 本套件已从默认 `pnpm test` 拆出，单独通过 `pnpm test:real-dom` 运行。
 */
const hasDisplay =
  process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
let harness: AdapterHarness | null = null
let skipReason = ''

beforeAll(async () => {
  if (!hasDisplay) {
    skipReason = 'no graphical display (DISPLAY/WAYLAND_DISPLAY unset): Electron real-DOM tests need a window'
    console.warn('[real-dom] skipped:', skipReason)
    return
  }
  try {
    harness = await startAdapterHarness()
  } catch (error) {
    skipReason = `Electron harness failed to start: ${String(error instanceof Error ? error.message : error)}`
    console.warn('[real-dom] skipped:', skipReason)
  }
}, 120_000)

afterAll(async () => {
  await harness?.close()
})

/** 取 harness；不可用时调用 ctx.skip 并说明原因。 */
function needHarness(ctx: { skip: (note?: string) => void }): AdapterHarness | null {
  if (harness) return harness
  ctx.skip(skipReason || 'Electron harness unavailable')
  return null
}

const INPUT_STYLE = 'display:block;width:480px;height:64px;border:1px solid #999'
const DECOY_STYLE = 'display:none;width:480px;height:64px'

const KEYLOG_HELPER = `
window.__sends = []
window.__keylog = []
document.addEventListener('keydown', function (e) {
  window.__keylog.push({ key: e.key, shift: e.shiftKey, trusted: e.isTrusted })
}, true)
function __appendUser(text, key) {
  var el = document.createElement('div')
  el.setAttribute('data-conversation-role', 'user')
  el.setAttribute('data-user-message-bubble', 'true')
  if (key) el.setAttribute('data-message-id', key)
  el.innerText = text
  document.body.appendChild(el)
  return el
}
function __appendStop() {
  var s = document.createElement('button')
  s.setAttribute('data-testid', 'stop-button')
  document.body.appendChild(s)
  return s
}
function __appendGptAnswer(key, text) {
  var el = document.createElement('div')
  el.setAttribute('data-message-author-role', 'assistant')
  el.setAttribute('data-turn-response', 'answer')
  el.setAttribute('data-turn-key', key)
  el.innerHTML = '<div data-markdown-text-style="assistant-message">' + text + '</div>'
  document.body.appendChild(el)
  return el
}
`.trim()

function page(body: string, script: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>[contenteditable="true"]{border:1px solid #999}</style></head>
<body>${body}<script>${KEYLOG_HELPER}
${script}
</script></body></html>`
}

function gptNoButtonPage(): string {
  return page(
    `<div id="prompt-textarea" contenteditable="true" style="${INPUT_STYLE}"></div>`,
    '// 无发送按钮、无 Enter 发送处理器'
  )
}

type SubmitResult = {
  ok: boolean
  reason: string
  baseline: number
  phase?: string
  userMessageSeq?: number
}

describe('问题1：无发送按钮（真实 submitScript + 真实主进程编排）', () => {
  it(
    '真实 submitScript：不合成 Enter，按钮不可用返回 send_button_not_found（phase send）',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const { evaluate } = await h.openPage(gptNoButtonPage())
      const script = chatgptScripts.submitScript('无按钮测试')
      const result = await evaluate<SubmitResult>(
        `(async () => { const r = await (0, eval)(${JSON.stringify(script)}); return JSON.parse(JSON.stringify(r)) })()`
      )
      expect(result.ok).toBe(false)
      expect(result.phase).toBe('send')
      expect(result.reason).toMatch(/^send_button_not_found/)
      // 页面没有收到任何 Enter（旧实现会派发一个合成 Enter 并标记已发送）。
      const enters = await evaluate<Array<{ key: string; trusted: boolean }>>(
        `window.__keylog.filter(function (k) { return k.key === 'Enter' })`
      )
      expect(enters).toHaveLength(0)
    },
    60_000
  )

  it(
    '完整 submit：兜底 + 单次可信 Enter + 确认失败 → submit_outcome_unknown，实际发送 0 次、可信 Enter 恰好 1 次',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const { context, evaluate } = await h.openPage(gptNoButtonPage())
      const result = await chatgptAdapter.submit(context, '无按钮测试')
      expect(result.ok).toBe(false)
      expect(result.phase).toBe('confirm')
      expect(result.reason).toContain('submit_outcome_unknown')
      const sends = await evaluate<unknown[]>('window.__sends.length')
      expect(sends).toBe(0)
      const enters = await evaluate<Array<{ key: string; trusted: boolean; shift: boolean }>>(
        `window.__keylog.filter(function (k) { return k.key === 'Enter' })`
      )
      // 只有一次可信 Enter（sendInputEvent keyDown），没有合成 Enter。
      expect(enters.filter((e) => e.trusted && !e.shift)).toHaveLength(1)
      expect(enters.filter((e) => !e.trusted)).toHaveLength(0)
    },
    90_000
  )
})

describe('问题2：虚拟列表用户消息（真实 DOM）', () => {
  const virtualListPage = (extraScript = ''): string =>
    page(
      `<div id="prompt-textarea" contenteditable="true" style="${INPUT_STYLE}"></div>
<button data-testid="send-button" onclick="__send()">Send</button>
<div data-conversation-role="user" data-user-message-bubble="true" data-message-id="u1">旧问题一</div>
<div data-conversation-role="user" data-user-message-bubble="true" data-message-id="u2">旧问题二</div>
<div data-message-author-role="assistant" data-turn-response="answer" data-turn-key="a1"><div data-markdown-text-style="assistant-message">旧回答</div></div>`,
      `
function __send() {
  var input = document.getElementById('prompt-textarea')
  var text = input.innerText.trim()
  window.__sends.push(text)
  // 虚拟列表：卸载最旧的用户节点（用户节点总数保持 2 不变），再追加本轮新节点。
  var old = document.querySelector('[data-message-id="u1"]')
  if (old) old.remove()
  __appendUser(text, 'u3')
  input.textContent = ''
  var stop = __appendStop()
  setTimeout(function () { stop.remove(); __appendGptAnswer('a2', '新回答') }, 200)
}
${extraScript}`
    )

  it(
    '卸载旧节点 + 追加新节点（节点数不变）→ 仍确认成功；poll 读到新回答与新用户消息',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const { context, evaluate } = await h.openPage(virtualListPage())
      const result = await chatgptAdapter.submit(context, '虚拟列表问题')
      expect(result.ok).toBe(true)
      expect(result.userMessageSeq).toBe(1)
      expect(await evaluate<string[]>('window.__sends')).toEqual(['虚拟列表问题'])

      await new Promise((r) => setTimeout(r, 300)) // 等新回答挂载
      const poll = await chatgptAdapter.poll(context)
      expect(poll.answer).toContain('新回答')
      expect(poll.answerSeq).toBeGreaterThan(result.baseline)
      expect(poll.userMessageSeq).toBe(1)
      expect(poll.lastUserText).toBe('虚拟列表问题')
    },
    60_000
  )

  it(
    '虚拟列表下的手动插话：旧节点卸载 + 新手动节点（数量不变）→ poll 仍发现 seq 增长且归属为手动',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const { context, evaluate } = await h.openPage(
        virtualListPage(`
window.__manualInterject = function () {
  var old = document.querySelector('[data-message-id="u1"]')
  if (old) old.remove()
  __appendUser('用户手动插话ABC', 'u4')
}`)
      )
      const submit = await chatgptAdapter.submit(context, '虚拟列表问题')
      expect(submit.ok).toBe(true)
      await new Promise((r) => setTimeout(r, 300))
      await evaluate('window.__manualInterject()')
      const probe = await chatgptAdapter.poll(context)
      // 关键：用户节点数量仍是 3（虚拟列表卸载 + 追加），seq 必须增长。
      const count = await evaluate<number>(`document.querySelectorAll('[data-conversation-role="user"]').length`)
      expect(count).toBe(3)
      expect(probe.userMessageSeq).toBeGreaterThan(submit.userMessageSeq ?? 0)
      expect(probe.lastUserText).toBe('用户手动插话ABC')

      // 同一套识别规则接入 poll-engine：确认为手动插话并立即中止。
      const outcome = await pollUntilAnswerStable(
        {
          isCancelled: () => false,
          currentURL: () => 'https://chatgpt.com/',
          ownsURL: () => true,
          readProbe: async () => probe,
          expectedUserMessageSeq: submit.userMessageSeq,
          submittedPrompt: '虚拟列表问题'
        },
        submit.baseline,
        { pollIntervalMs: 1, timeoutMs: 300 }
      )
      expect(outcome.state).toBe('failed')
      expect(outcome.note).toContain('user sent a manual message')
    },
    60_000
  )

  it(
    '文本匹配只认新节点：历史里有相同文本的旧节点、新节点不是本轮消息 → 不得确认成功',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const { context } = await h.openPage(
        page(
          `<div id="prompt-textarea" contenteditable="true" style="${INPUT_STYLE}"></div>
<button data-testid="send-button" onclick="__send()">Send</button>
<div data-conversation-role="user" data-user-message-bubble="true" data-message-id="u1">重复问题的文本</div>`,
          `
function __send() {
  var input = document.getElementById('prompt-textarea')
  window.__sends.push(input.innerText.trim())
  // 新节点文本与 prompt 不符（页面异常/归属不明）；历史旧节点文本却与 prompt 相同。
  __appendUser('完全不同的文本', 'u2')
  input.textContent = ''
  var stop = __appendStop()
  setTimeout(function () { stop.remove(); __appendGptAnswer('a2', '回答') }, 200)
}`
        )
      )
      const result = await chatgptAdapter.submit(context, '重复问题的文本')
      // 旧实现会拿历史旧节点做文本匹配而误判成功；现在只检查新节点 → 结果未知。
      expect(result.ok).toBe(false)
      expect(result.phase).toBe('confirm')
      expect(result.reason).toContain('submit_outcome_unknown')
    },
    60_000
  )
})

describe('问题3：多行文本键盘兜底（真实 sendInputEvent + 真实 DOM）', () => {
  it(
    '无按钮页面 + Enter 发送处理器 + 隐藏诱饵输入框：可信键盘输入保留全部换行，可信 Enter 发送恰好一次，提交确认成功',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      // 页面上第一个 contenteditable 是隐藏诱饵（旧校验会读它 → 误报写入失败）；
      // 真实编辑器是第二个 .ProseMirror。
      const html = page(
        `<div id="prompt-textarea" contenteditable="true" style="${DECOY_STYLE}">诱饵内容</div>
<div id="real" class="ProseMirror" contenteditable="true" style="${INPUT_STYLE}"></div>`,
        `
document.addEventListener('keydown', function (e) {
  if (e.key === 'Enter' && !e.shiftKey && e.isTrusted) {
    e.preventDefault()
    __send()
  }
}, true)
function __send() {
  var input = document.getElementById('real')
  var text = input.innerText
  window.__sends.push(text)
  __appendUser(text.trim(), 'u-' + window.__sends.length)
  input.textContent = ''
  var stop = __appendStop()
  setTimeout(function () {
    stop.remove()
    __appendGptAnswer('a-' + window.__sends.length, '回答正文')
  }, 250)
}`
      )
      const prompt = '第一行\n第二行\n\n第四行\n```js\nconst a = 1\n```'
      const { context, evaluate } = await h.openPage(html)
      const result = await chatgptAdapter.submit(context, prompt)
      expect(result.ok).toBe(true)
      expect(result.userMessageSeq).toBeGreaterThanOrEqual(1)
      const sends = await evaluate<string[]>('window.__sends')
      // 实际发送恰好一次，且内容与原文完全一致（换行一个都不少）。
      expect(sends).toHaveLength(1)
      expect(sends[0]).toBe(prompt)
      expect((sends[0].match(/\n/g) ?? []).length).toBe((prompt.match(/\n/g) ?? []).length)
      const enters = await evaluate<Array<{ key: string; shift: boolean; trusted: boolean }>>(
        `window.__keylog.filter(function (k) { return k.key === 'Enter' })`
      )
      // 换行：每个 \n 一次 Shift+Enter（trusted）；发送：恰好一次无 shift 的 trusted Enter。
      expect(enters.filter((e) => e.shift && e.trusted)).toHaveLength((prompt.match(/\n/g) ?? []).length)
      expect(enters.filter((e) => !e.shift && e.trusted)).toHaveLength(1)
      expect(enters.filter((e) => !e.trusted)).toHaveLength(0)
    },
    120_000
  )
})

describe('问题1/3：Claude 脚本无合成 Enter、无按钮返回 phase send', () => {
  it(
    'claude submitScript：按钮不可用返回 send_button_not_ready（phase send），页面无 Enter',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const html = page(
        `<div class="ProseMirror" contenteditable="true" style="${INPUT_STYLE}"></div>`,
        '// Claude 无按钮页面'
      )
      const { evaluate } = await h.openPage(html, 'https://claude.ai/')
      const script = claudeScripts.submitScript('无按钮测试')
      const result = await evaluate<SubmitResult>(
        `(async () => { const r = await (0, eval)(${JSON.stringify(script)}); return JSON.parse(JSON.stringify(r)) })()`
      )
      expect(result.ok).toBe(false)
      expect(result.phase).toBe('send')
      expect(result.reason).toMatch(/^send_button_not_ready/)
      const enters = await evaluate<Array<{ key: string }>>(
        `window.__keylog.filter(function (k) { return k.key === 'Enter' })`
      )
      expect(enters).toHaveLength(0)
    },
    60_000
  )
})

// ── 本轮（基于 67a73824）：确认窗口内用户节点先出现、后填字 ───────────────

describe('确认窗口内用户节点先出现、400ms 后填字（问题1）', () => {
  it(
    'GPT submitScript：空节点先出现、400ms 后填字 → 仍确认成功且只发送一次',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const html = page(
        `<div id="prompt-textarea" contenteditable="true" style="${INPUT_STYLE}"></div>
<button data-testid="send-button" onclick="__send()">Send</button>`,
        `
window.__sends = []
function __send() {
  window.__sends.push(1)
  var input = document.getElementById('prompt-textarea')
  input.textContent = ''
  // 用户节点先出现（空文本），400ms 后才填字（真实页面节点先挂载、后渲染文本）
  var user = document.createElement('div')
  user.setAttribute('data-conversation-role', 'user')
  user.setAttribute('data-message-id', 'u-late')
  user.innerText = ''
  document.body.appendChild(user)
  setTimeout(function () { user.innerText = '节点延迟填字的问题' }, 400)
  var stop = __appendStop()
  setTimeout(function () { stop.remove(); __appendGptAnswer('a-late', '回答正文') }, 700)
}`
      )
      const { context, evaluate } = await h.openPage(html)
      const result = await chatgptAdapter.submit(context, '节点延迟填字的问题')
      expect(result.ok).toBe(true)
      expect(result.userMessageSeq).toBe(1)
      expect(await evaluate<number[]>('window.__sends')).toHaveLength(1)
    },
    60_000
  )

  it(
    'Claude submitScript：空节点先出现、400ms 后填字 → 仍确认成功且只发送一次',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const html = page(
        `<div class="ProseMirror" contenteditable="true" style="${INPUT_STYLE}"></div>
<button aria-label="发送消息" data-testid="send-button" onclick="__send()">发送</button>`,
        `
window.__sends = []
function __send() {
  window.__sends.push(1)
  var input = document.querySelector('.ProseMirror')
  input.textContent = ''
  var user = document.createElement('div')
  user.setAttribute('data-testid', 'user-message')
  user.setAttribute('data-message-id', 'u-late')
  user.innerText = ''
  document.body.appendChild(user)
  setTimeout(function () { user.innerText = '节点延迟填字的问题' }, 400)
  var stop = document.createElement('button')
  stop.setAttribute('aria-label', 'Stop response')
  document.body.appendChild(stop)
  setTimeout(function () {
    stop.remove()
    var answer = document.createElement('div')
    answer.setAttribute('data-testid', 'assistant-message')
    answer.innerText = 'Claude 回答'
    document.body.appendChild(answer)
  }, 700)
}`
      )
      const { context, evaluate } = await h.openPage(html, 'https://claude.ai/')
      const result = await claudeAdapter.submit(context, '节点延迟填字的问题')
      expect(result.ok).toBe(true)
      expect(result.userMessageSeq).toBe(1)
      expect(await evaluate<number[]>('window.__sends')).toHaveLength(1)
    },
    60_000
  )

  it(
    'GPT confirmSubmitScript（可信 Enter 路径）：空节点先出现、400ms 后填字 → 确认成功',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const html = page(
        `<div id="real" class="ProseMirror" contenteditable="true" style="${INPUT_STYLE}"></div>`,
        `
document.addEventListener('keydown', function (e) {
  if (e.key === 'Enter' && !e.shiftKey && e.isTrusted) {
    e.preventDefault()
    __send()
  }
}, true)
function __send() {
  window.__sends.push(1)
  var input = document.getElementById('real')
  input.textContent = ''
  var user = document.createElement('div')
  user.setAttribute('data-conversation-role', 'user')
  user.setAttribute('data-message-id', 'u-late')
  user.innerText = ''
  document.body.appendChild(user)
  setTimeout(function () { user.innerText = '可信回车延迟填字' }, 400)
  var stop = __appendStop()
  setTimeout(function () { stop.remove(); __appendGptAnswer('a-late', '回答正文') }, 700)
}`
      )
      const { context, evaluate } = await h.openPage(html)
      const result = await chatgptAdapter.submit(context, '可信回车延迟填字')
      expect(result.ok).toBe(true)
      expect(result.userMessageSeq).toBe(1)
      expect(await evaluate<number[]>('window.__sends')).toHaveLength(1)
      const enters = await evaluate<Array<{ key: string; shift: boolean; trusted: boolean }>>(
        `window.__keylog.filter(function (k) { return k.key === 'Enter' && k.trusted && !k.shift })`
      )
      expect(enters).toHaveLength(1)
    },
    120_000
  )
})

// ── 本轮：可信 Enter 前的焦点 / 内容预检 ─────────────────────────────────

describe('问题2：发可信 Enter 前检查焦点仍在目标输入框、内容仍等于 prompt', () => {
  function precheckPage(prompt: string, extra: string): string {
    return page(
      `<div id="real" class="ProseMirror" contenteditable="true" style="${INPUT_STYLE}"></div>
<div><button id="steal" type="button">other</button></div>`,
      `
document.addEventListener('keydown', function (e) {
  if (e.key === 'Enter' && !e.shiftKey && e.isTrusted) {
    e.preventDefault()
    __send()
  }
}, true)
function __send() {
  var input = document.getElementById('real')
  window.__sends.push(input.innerText)
  __appendUser(input.innerText.trim(), 'u1')
  input.textContent = ''
}
window.addEventListener('keydown', function () { window.__typedByKeyboard = true }, true)
function __watchPromptChange() {
  var input = document.getElementById('real')
  if (window.__scheduled) return
  // 只在可信键盘输入（兜底链路）把完整 prompt 敲进来之后才上定时器——
  // 首轮 execCommand 写入不算（之后会被兜底清空重填）。
  if (!window.__typedByKeyboard) return
  if (input.innerText.indexOf(${JSON.stringify(prompt)}) === -1) return
  window.__scheduled = true
  setTimeout(function () { ${extra} }, 1500)
}
window.addEventListener('input', __watchPromptChange, true)`
    )
  }

  it(
    '焦点离开目标输入框（兜底输入完成 1.5s 后焦点被移走）→ 不发送可信 Enter，实际发送 0 次',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const prompt = '焦点预检提示'
      const html = precheckPage(prompt, `document.getElementById('steal').focus()`)
      const { context, evaluate } = await h.openPage(html)
      const result = await chatgptAdapter.submit(context, prompt)
      expect(result.ok).toBe(false)
      expect(result.reason).toContain('trusted_enter_precheck_failed')
      expect(result.reason).toContain('focus')
      expect(await evaluate<unknown[]>('window.__sends.length')).toBe(0)
      const enters = await evaluate<Array<{ key: string; shift: boolean; trusted: boolean }>>(
        `window.__keylog.filter(function (k) { return k.key === 'Enter' && k.trusted && !k.shift })`
      )
      expect(enters).toHaveLength(0)
    },
    120_000
  )

  it(
    '内容被改动不再等于 prompt（兜底输入完成 1.5s 后文本被改）→ 不发送可信 Enter，实际发送 0 次',
    async (ctx) => {
      const h = needHarness(ctx)
      if (!h) return
      const prompt = '内容预检提示'
      const html = precheckPage(prompt, `document.getElementById('real').innerText = '被外部改动的文本'`)
      const { context, evaluate } = await h.openPage(html)
      const result = await chatgptAdapter.submit(context, prompt)
      expect(result.ok).toBe(false)
      expect(result.reason).toContain('trusted_enter_precheck_failed')
      expect(result.reason).toMatch(/content/)
      expect(await evaluate<unknown[]>('window.__sends.length')).toBe(0)
      const enters = await evaluate<Array<{ key: string; shift: boolean; trusted: boolean }>>(
        `window.__keylog.filter(function (k) { return k.key === 'Enter' && k.trusted && !k.shift })`
      )
      expect(enters).toHaveLength(0)
    },
    120_000
  )
})
