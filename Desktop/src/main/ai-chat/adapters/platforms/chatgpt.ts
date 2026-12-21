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
  const baseline = document.querySelectorAll('[data-message-author-role="assistant"]').length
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
  const deadline = Date.now() + 2500
  while (!sent && Date.now() < deadline) {
    sent = __bpClickFirst(sendCands)
    if (!sent) await new Promise((r) => setTimeout(r, 100))
  }
  // 兜底：按钮始终没出现时在编辑器上模拟 Enter（ChatGPT 回车发送）。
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
  return { ok: true, reason: '', baseline }
})()`
  },

  pollScript() {
    return `${PAGE_HELPERS}
(() => {
  const generating =
    !!document.querySelector('button[data-testid="stop-button"]') ||
    !!document.querySelector('button[aria-label*="停止"]') ||
    !!document.querySelector('button[aria-label*="Stop"]')
  const answers = document.querySelectorAll('[data-message-author-role="assistant"]')
  const last = answers.length > 0 ? answers[answers.length - 1] : null
  return { loggedIn: true, reason: '', inputReady: false, generating, answer: __bpText(last), answerSeq: answers.length }
})()`
  }
}

export const chatgptAdapter: AIPlatformAdapter = createScriptAdapter({
  id: 'chatgpt',
  displayName: 'ChatGPT',
  allowedHosts: CHATGPT_ALLOWED_HOSTS,
  homeURL: aiTestOrigin('chatgpt') ?? 'https://chatgpt.com/',
  ...chatgptScripts
})
