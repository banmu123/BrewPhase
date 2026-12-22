import type { AIPlatformAdapter } from '../types'
import { aiTestOrigin } from '../host-match'
import { createScriptAdapter, literal, PAGE_HELPERS } from '../types'

/**
 * Claude 适配器。
 * 与 ChatGPT 同一套提交时序纪律：基线先于发送、写入后校验。
 * 选择器随平台改版只改这里。
 */

export const CLAUDE_ALLOWED_HOSTS = ['claude.ai'] as const

export const claudeScripts = {
  probeScript() {
    return `${PAGE_HELPERS}
(() => {
  const input = __bpPick([
    'div[contenteditable="true"].ProseMirror',
    'div[contenteditable="true"][aria-label]',
    'fieldset div[contenteditable="true"]',
    'div[contenteditable="true"]'
  ])
  const url = location.href
  const generating = !!document.querySelector(
    'button[aria-label*="Stop"], button[aria-label*="停止"], button[data-testid*="stop"], button[data-testid*="stop-button"], [data-is-streaming="true"]'
  )
  if (input) return { loggedIn: true, reason: '', inputReady: true, generating, answer: '', answerSeq: 0 }
  const onAuth = /\\/login|\\/auth|signin/.test(url)
  if (onAuth) return { loggedIn: false, reason: 'login_page', inputReady: false, generating: false, answer: '', answerSeq: 0 }
  return { loggedIn: false, reason: 'input_not_found', inputReady: false, generating: false, answer: '', answerSeq: 0 }
})()`
  },

  submitScript(prompt: string) {
    return `${PAGE_HELPERS}
(async () => {
  const input = __bpPick([
    'div[contenteditable="true"].ProseMirror',
    'div[contenteditable="true"][aria-label]',
    'fieldset div[contenteditable="true"]',
    'div[contenteditable="true"]'
  ])
  if (!input) return { ok: false, reason: 'input_not_found', baseline: 0 }
  __bpTypeInto(input, ${literal(prompt)})
  // 写入校验（与 ChatGPT 同一纪律）：没写进去就不点发送。
  if (__bpNormalize(__bpInputText(input)) !== __bpNormalize(${literal(prompt)})) {
    return { ok: false, reason: 'input_write_failed', baseline: 0 }
  }
  // 基线在点击发送**之前**统计。
  const baseline = document.querySelectorAll(
    '[data-testid="assistant-message"], .font-claude-message'
  ).length
  // Claude 的发送按钮是受控渲染：文本写入后按钮可能仍处于 disabled，
  // 或有短暂延迟才变为可用。同步点击 disabled 按钮不会发出消息，但脚本
  // 曾误报 ok:true → 进入 poll 死等直到 timeout（用户实测的中断点）。
  // 这里轮询等待按钮真正可用（最多 2.5s），中英文候选都覆盖。
  const sendCands = [
    'button[aria-label="Send message"]',
    'button[aria-label="发送消息"]',
    'button[aria-label*="Send"]',
    'button[aria-label*="发送"]',
    'button[data-testid="send-button"]',
    'button[data-testid*="send"]',
    'button[type="submit"]',
    'form button[type="submit"]'
  ]
  let sent = false
  let disabledSeen = false
  let retried = 0
  // 8s 窗口：页面刚加载时 SPA 水合可能未完成（React 监听未挂上），写入后
  // 按钮要等水合结束才出现——2.5s 在这个场景下必然失败（真实实测）。
  const deadline = Date.now() + 8000
  while (!sent && Date.now() < deadline) {
    // 记录是否见过 disabled，供超时诊断区分「按钮没出现」与「按钮一直禁用」。
    for (const sel of sendCands) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (el.disabled || (el.getAttribute('aria-disabled') || '').toLowerCase() === 'true') disabledSeen = true
        }
      } catch (e) {}
    }
    sent = __bpClickEnabled(sendCands)
    if (!sent) {
      // 文本在编辑器里但发送按钮没出现 = 框架没感知这次写入（偶发竞态）。
      // 重新聚焦并重写一次唤醒框架（与 ChatGPT 同一策略）。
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
  // Enter 兜底：仅当写入校验已通过才尝试——ProseMirror 编辑器 Enter 即发送。
  // 输入失败时绝不盲目回车，否则可能发出上一轮残留内容。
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
    const dbg = __bpButtonHints()
    return { ok: false, reason: 'send_button_not_ready ' + (disabledSeen ? '(stayed disabled) ' : '') + JSON.stringify(dbg), baseline: 0 }
  }
  // 提交确认：element.click() 成功不等于消息真的进入对话。**计数对比**而非
  // 存在性检查——历史对话里永远有用户消息节点，存在性检查会恒通过。
  // 确认信号 = 用户消息数超过发送前基线，或编辑器被清空（发送后即清空）。
  const userBefore = document.querySelectorAll('[data-testid="user-message"]').length
  let confirmed = false
  const confirmDeadline = Date.now() + 2000
  while (!confirmed && Date.now() < confirmDeadline) {
    const cleared = __bpNormalize(__bpInputText(input)) === ''
    const userNow = document.querySelectorAll('[data-testid="user-message"]').length
    if (cleared || userNow > userBefore) confirmed = true
    else await new Promise((r) => setTimeout(r, 100))
  }
  if (!confirmed) {
    return { ok: false, reason: 'submit_not_confirmed', baseline: 0 }
  }
  // 页面身份与手动插话预期：与 ChatGPT 同一机制（见 chatgpt.ts submitScript）。
  window.__bpActiveSubmit = 'bp' + Date.now() + '-' + Math.random().toString(36).slice(2)
  return {
    ok: true,
    reason: '',
    baseline,
    userMessageSeq: document.querySelectorAll('[data-testid="user-message"]').length,
    submittedUrl: location.origin + location.pathname,
    pageToken: window.__bpActiveSubmit
  }
})()`
  },

  pollScript() {
    return `${PAGE_HELPERS}
(() => {
  const generating =
    !!document.querySelector('button[aria-label*="Stop"], button[aria-label*="停止"], button[data-testid*="stop"], button[data-testid*="stop-button"]') ||
    !!document.querySelector('[data-is-streaming="true"]')
  // 节点结构变化是「读取失败」而非「没收到消息」：多候选覆盖新版 Claude。
  const answers = document.querySelectorAll('[data-testid="assistant-message"], .font-claude-message')
  const last = answers.length > 0 ? answers[answers.length - 1] : null
  // 只读正文容器，避免把 "Claude 已回复：" / 操作按钮 / 时间戳转发给下一轮模型。
  return {
    loggedIn: true,
    reason: '',
    inputReady: false,
    generating,
    answer: __bpAnswerText(last),
    answerSeq: answers.length,
    userMessageSeq: document.querySelectorAll('[data-testid="user-message"]').length,
    pageToken: window.__bpActiveSubmit || ''
  }
})()`
  }
}

export const claudeAdapter: AIPlatformAdapter = createScriptAdapter({
  id: 'claude',
  displayName: 'Claude',
  allowedHosts: CLAUDE_ALLOWED_HOSTS,
  homeURL: aiTestOrigin('claude') ?? 'https://claude.ai/new',
  focusScript: () => `${PAGE_HELPERS}
(() => {
  const input = __bpPick([
    'div[contenteditable="true"].ProseMirror',
    'div[contenteditable="true"][aria-label]',
    'fieldset div[contenteditable="true"]',
    'div[contenteditable="true"]'
  ])
  if (!input) return null
  // 返回输入框中心坐标：主进程用可信鼠标点击它来同步 ProseMirror selection
  //（PM 会回滚未同步 selection 的程序化 DOM 修改，点击是对齐两者的唯一方式）。
  const r = input.getBoundingClientRect()
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
})()`,
  ...claudeScripts
})
