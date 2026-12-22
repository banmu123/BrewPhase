import type { AIPlatformAdapter } from '../types'
import { aiTestOrigin } from '../host-match'
import { createScriptAdapter, literal, PAGE_HELPERS } from '../types'

/**
 * ChatGPT 适配器。
 *
 * 提交时序纪律：**回答基线在点击发送之前统计**（AI 响应快时基线取晚会把
 * 本轮回答计入旧基线，完成判定就永远不成立）；写入后校验文本真的进了
 * 编辑器（写入失败时点发送只会发出上一轮的问题）。
 * 选择器随平台改版只改这里。
 */

export const CHATGPT_ALLOWED_HOSTS = ['chatgpt.com', 'chat.openai.com'] as const

export const chatgptScripts = {
  probeScript() {
    return `${PAGE_HELPERS}
(() => {
  // 2026-12 实测：新版 ChatGPT 输入框已不再使用 #prompt-textarea，改为
  // ProseMirror contenteditable（无 id）。保留旧候选兼容旧版，新候选在前
  // 失效后兜底；ProseMirror 是实测有效的主选择器。
  const input = __bpPick([
    '#prompt-textarea',
    'div[contenteditable="true"]#prompt-textarea',
    'div[contenteditable="true"].ProseMirror',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]'
  ])
  const url = location.href
  if (input) return { loggedIn: true, reason: '', inputReady: true, generating: false, answer: '', answerSeq: 0 }
  const stopBtn = document.querySelector('button[data-testid="stop-button"], button[aria-label*="停止"], button[aria-label*="Stop"]')
  if (stopBtn) return { loggedIn: true, reason: '', inputReady: false, generating: true, answer: '', answerSeq: 0 }
  const loginHint = document.querySelector('[data-testid="login-button"], a[href*="/auth/login"], a[href*="auth.openai.com"]')
  const onAuth = /auth\\.openai\\.com|\\/auth\\/login|\\/log-in/.test(url)
  if (loginHint || onAuth) return { loggedIn: false, reason: 'login_page', inputReady: false, generating: false, answer: '', answerSeq: 0 }
  return { loggedIn: false, reason: 'input_not_found', inputReady: false, generating: false, answer: '', answerSeq: 0 }
})()`
  },

  submitScript(prompt: string) {
    return `${PAGE_HELPERS}
(async () => {
  const input = __bpPick([
    '#prompt-textarea',
    'div[contenteditable="true"]#prompt-textarea',
    'div[contenteditable="true"].ProseMirror',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]'
  ])
  if (!input) return { ok: false, reason: 'input_not_found', baseline: 0 }
  __bpTypeInto(input, ${literal(prompt)})
  // 写入校验：编辑器没拿到文本就点发送，发出去的是上一轮的问题。
  if (__bpNormalize(__bpInputText(input)) !== __bpNormalize(${literal(prompt)})) {
    return { ok: false, reason: 'input_write_failed', baseline: 0 }
  }
  // 基线在点击发送**之前**统计：发送后新回答可能瞬间出现。
  // 2026-12 实测：新版 ChatGPT 已移除 data-message-author-role，回答容器改为
  // [data-turn-response="answer"]，且用虚拟列表——节点计数会抖动，基线必须用
  // __bpTurnSeq（turn-key 集合）与 poll 保持同一语义。
  const baseline = __bpTurnSeq(
    [...document.querySelectorAll('[data-turn-response="answer"], [data-message-author-role="assistant"]')],
    ['data-turn-key', 'data-chatgpt-selection-message-id', 'data-message-id']
  )
  const sendCands = [
    'button[data-testid="send-button"]',
    '[data-testid="send-button"]',
    '#composer-submit-button',
    'button[data-testid="composer-submit-button"]',
    'button[aria-label*="发送"]',
    'button[aria-label*="Send"]',
    'div[role="button"][aria-label*="发送"]',
    'div[role="button"][aria-label*="Send"]',
    'form button[type="submit"]'
  ]
  // 新版 ChatGPT 是受控渲染：文本写入后发送按钮**异步**才出现（空输入时
  // 是语音按钮），写入完立即点会点空（2026-12 用户实测 send_button_not_found）。
  // 这里轮询等按钮出现（最多 2.5s）再点。
  let sent = false
  let retried = 0
  // 8s 窗口：页面刚加载时 SPA 水合可能未完成（React 监听未挂上），写入后
  // 按钮要等水合结束才出现——2.5s 在这个场景下必然失败（真实实测）。
  const deadline = Date.now() + 8000
  while (!sent && Date.now() < deadline) {
    sent = __bpClickFirst(sendCands)
    if (!sent) {
      // 文本在输入框里但发送按钮没出现 = 框架没感知这次写入（偶发竞态，
      // 用户实测导致消息永远发不出去）。重新聚焦并重写一次唤醒框架。
      if (retried < 5 && __bpNormalize(__bpInputText(input)) === __bpNormalize(${literal(prompt)})) {
        retried += 1
        try {
          input.focus()
          const sx = window.getSelection()
          const rx = document.createRange()
          rx.selectNodeContents(input)
          sx.removeAllRanges()
          sx.addRange(rx)
          document.execCommand('delete', false)
          document.execCommand('insertText', false, ${literal(prompt)})
        } catch (e) {}
      }
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  // 兜底：按钮始终没出现时在编辑器上模拟 Enter（ChatGPT 回车发送）。
  // 2026-12 实测新版几乎不用 data-testid，发送按钮写入后以
  // aria-label="发送" type="submit" 出现——上面候选里的 button[type="submit"]
  // 可命中；Enter 兜底在按钮就绪判断失败时仍然保留。
  if (!sent) {
    try {
      input.focus()
      const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }
      input.dispatchEvent(new KeyboardEvent('keydown', opts))
      input.dispatchEvent(new KeyboardEvent('keypress', opts))
      input.dispatchEvent(new KeyboardEvent('keyup', opts))
      sent = true
    } catch (e) {}
  }
  if (!sent) {
    // 失败诊断：把页面上可见按钮的线索带进错误信息，下次据此定位真实选择器。
    const dbg = [...document.querySelectorAll('button, [role="button"]')]
      .map((b) => ({ a: b.getAttribute('aria-label'), t: b.getAttribute('data-testid') }))
      .filter((x) => x.a || x.t)
      .slice(0, 10)
    return { ok: false, reason: 'send_button_not_found ' + JSON.stringify(dbg), baseline: 0 }
  }
  // 提交确认（与 Claude 同一纪律）：element.click()/Enter 不等于消息真的进入
  // 对话。**计数对比**而非存在性检查——历史对话里永远有用户消息节点，存在性
  // 检查会恒通过（用户实测：消息没发出去也报成功，poll 死等到超时）。
  // 确认信号 = 用户消息数超过发送前基线，或输入框被清空。
  const userBefore = document.querySelectorAll('[data-conversation-role="user"]').length
  let confirmed = false
  const confirmDeadline = Date.now() + 2000
  while (!confirmed && Date.now() < confirmDeadline) {
    const cleared = __bpNormalize(__bpInputText(input)) === ''
    const userNow = document.querySelectorAll('[data-conversation-role="user"]').length
    if (cleared || userNow > userBefore) confirmed = true
    else await new Promise((r) => setTimeout(r, 100))
  }
  if (!confirmed) {
    return { ok: false, reason: 'submit_not_confirmed', baseline: 0 }
  }
  // 页面身份与手动插话预期：本轮 poll 期间的会话地址、window 标记与用户消息
  // 基线。刷新/导航/用户手动发消息都能被 poll 端精确识别并中止本轮。
  window.__bpActiveSubmit = 'bp' + Date.now() + '-' + Math.random().toString(36).slice(2)
  return {
    ok: true,
    reason: '',
    baseline,
    userMessageSeq: document.querySelectorAll('[data-conversation-role="user"]').length,
    submittedUrl: location.origin + location.pathname,
    pageToken: window.__bpActiveSubmit
  }
})()`
  },

  pollScript() {
    return `${PAGE_HELPERS}
(() => {
  const generating =
    !!document.querySelector('button[data-testid="stop-button"]') ||
    !!document.querySelector('button[aria-label*="停止"]') ||
    !!document.querySelector('button[aria-label*="Stop"]')
  // 2026-12 实测新版容器：data-message-author-role 已消失，改用
  // [data-turn-response="answer"]；正文在其内部 data-markdown-text-style
  // 容器里（__bpAnswerText 负责提取），避免把操作按钮/时间戳带进转发。
  // answerSeq 用 __bpTurnSeq（turn-key 集合）——虚拟列表下节点计数会抖动，
  // 与 submit 的基线同一语义才能判出「新回答」。
  const answers = [
    ...document.querySelectorAll('[data-turn-response="answer"], [data-message-author-role="assistant"]')
  ]
  const last = answers.length > 0 ? answers[answers.length - 1] : null
  const answerSeq = __bpTurnSeq(answers, ['data-turn-key', 'data-chatgpt-selection-message-id', 'data-message-id'])
  return {
    loggedIn: true,
    reason: '',
    inputReady: false,
    generating,
    answer: __bpAnswerText(last),
    answerSeq,
    userMessageSeq: document.querySelectorAll('[data-conversation-role="user"]').length,
    pageToken: window.__bpActiveSubmit || ''
  }
})()`
  }
}

export const chatgptAdapter: AIPlatformAdapter = createScriptAdapter({
  id: 'chatgpt',
  displayName: 'ChatGPT',
  allowedHosts: CHATGPT_ALLOWED_HOSTS,
  homeURL: aiTestOrigin('chatgpt') ?? 'https://chatgpt.com/',
  focusScript: () => `${PAGE_HELPERS}
(() => {
  const input = __bpPick([
    '#prompt-textarea',
    'div[contenteditable="true"]#prompt-textarea',
    'div[contenteditable="true"].ProseMirror',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]'
  ])
  if (!input) return null
  // 返回输入框中心坐标：主进程用可信鼠标点击它来同步 ProseMirror selection
  //（PM 会回滚未同步 selection 的程序化 DOM 修改，点击是对齐两者的唯一方式）。
  const r = input.getBoundingClientRect()
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
})()`,
  ...chatgptScripts
})
