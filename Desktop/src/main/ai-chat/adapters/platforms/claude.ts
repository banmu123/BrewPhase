import type { AIPlatformAdapter } from '../types'
import { aiTestOrigin } from '../host-match'
import { createScriptAdapter, literal, PAGE_HELPERS } from '../types'

/**
 * Claude 适配器。
 * 与 ChatGPT 同一套提交时序纪律：基线（回答 + 用户消息追踪）先于发送、写入后
 * 逐行校验（换行丢失必败）。P0-1：发送动作一旦发生，失败只能报
 * submit_outcome_unknown / cancelled_after_submit，绝不自动重发。
 * 问题1：发送按钮不可用时**不派发合成 Enter**，返回 phase 'send'；主进程可信
 * 键盘兜底写入并校验后，按钮仍不可用才发一次可信 Enter，并只做确认。
 * 问题2：提交确认与 poll 共用 __bpUserTrack* 用户消息追踪（节点身份优先，无
 * 稳定属性则发送前打标记），文本匹配只检查新节点。
 * 选择器随平台改版只改这里。
 */

export const CLAUDE_ALLOWED_HOSTS = ['claude.ai'] as const

const USER_SEL_JS = `'[data-testid="user-message"]'`
const USER_KEY_ATTRS_JS = `['data-message-id', 'data-turn-key']`
const ANSWER_SEL_JS = `'[data-testid="assistant-message"], .font-claude-message'`
const INPUT_CANDS_JS = `[
    'div[contenteditable="true"].ProseMirror',
    'div[contenteditable="true"][aria-label]',
    'fieldset div[contenteditable="true"]',
    'div[contenteditable="true"]'
  ]`

export const claudeScripts = {
  probeScript() {
    return `${PAGE_HELPERS}
(() => {
  const input = __bpPick(${INPUT_CANDS_JS})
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

  submitScript(prompt: string, opts?: { trustedTyped?: boolean }) {
    return `${PAGE_HELPERS}
(async () => {
  const trustedTyped = ${opts?.trustedTyped ? 'true' : 'false'}
  const input = __bpPick(${INPUT_CANDS_JS})
  if (!input) return { ok: false, reason: 'input_not_found', baseline: 0, phase: 'write' }
  __bpTypeInto(input, ${literal(prompt)})
  // 写入校验（逐行比较，与 ChatGPT 同一纪律）：没写完整就不点发送。
  if (!__bpWriteMatches(__bpInputText(input), ${literal(prompt)})) {
    return { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' }
  }
  // 问题2：发送前建立用户消息追踪基线（节点身份优先，无稳定属性则打标记）。
  const userSel = ${USER_SEL_JS}
  const userKeyAttrs = ${USER_KEY_ATTRS_JS}
  const userBefore = __bpUserTrackBegin(document.querySelectorAll(userSel), userKeyAttrs)
  const baseline = document.querySelectorAll(${ANSWER_SEL_JS}).length
  const expected = __bpNormalize(${literal(prompt)})
  // P0-2：页面侧取消标记（主进程在用户停止时写入本轮 WebContents）。
  const abortCheck = () => window.__bpSubmitAbort === true
  // Claude 的发送按钮是受控渲染：文本写入后按钮可能仍处于 disabled，
  // 或有短暂延迟才变为可用。同步点击 disabled 按钮不会发出消息，但脚本
  // 曾误报 ok:true → 进入 poll 死等直到 timeout（用户实测的中断点）。
  // 这里轮询等待按钮真正可用（最多 8s），中英文候选都覆盖。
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
    if (abortCheck()) return { ok: false, reason: 'cancelled_before_submit', baseline: 0, phase: 'cancelled' }
    // 记录是否见过 disabled，供超时诊断区分「按钮没出现」与「按钮一直禁用」。
    for (const sel of sendCands) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (el.disabled || (el.getAttribute('aria-disabled') || '').toLowerCase() === 'true') disabledSeen = true
        }
      } catch (e) {}
    }
    sent = __bpClickEnabled(sendCands)
    if (sent) break
    // 文本在编辑器里但发送按钮没出现 = 框架没感知这次写入（偶发竞态）。
    // 重新聚焦并重写一次唤醒框架（与 ChatGPT 同一策略）——trustedTyped 时
    // 绝不重写：execCommand 会覆盖可信键盘写入的逐行精确多行内容。
    if (!trustedTyped && retried < 5 && __bpWriteMatches(__bpInputText(input), ${literal(prompt)})) {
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
  if (!sent) {
    if (abortCheck()) return { ok: false, reason: 'cancelled_before_submit', baseline: 0, phase: 'cancelled' }
    // 问题1：不派发合成 Enter。phase='send'：发送动作从未发生——主进程可安全
    // 兜底，并由它发一次可信 Enter。
    const dbg = __bpButtonHints()
    return { ok: false, reason: 'send_button_not_ready ' + (disabledSeen ? '(stayed disabled) ' : '') + JSON.stringify(dbg), baseline: 0, phase: 'send' }
  }
  // ★ 从这里起发送动作已经发生：任何失败只能是
  //   submit_outcome_unknown / cancelled_after_submit，绝不重发。
  // 提交确认（问题2）：只用 __bpUserTrackScan 本轮新识别的节点做文本归属匹配
  // （稳定属性 key / 发送前标记）；虚拟列表卸载旧节点不影响识别。
  let confirmed = null
  const confirmDeadline = Date.now() + 5000
  while (Date.now() < confirmDeadline) {
    if (abortCheck()) {
      return {
        ok: false,
        reason: 'cancelled_after_submit (send already clicked; the message may have been delivered and cannot be recalled)',
        baseline,
        phase: 'cancelled'
      }
    }
    const scan = __bpUserTrackScan(document.querySelectorAll(userSel), userKeyAttrs)
    if (scan.fresh.length > 0 && expected.length > 0) {
      for (var fi = 0; fi < scan.fresh.length; fi++) {
        if (__bpNormalize(scan.fresh[fi]).indexOf(expected) !== -1) { confirmed = scan; break }
      }
      if (confirmed) break
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  if (!confirmed) {
    return {
      ok: false,
      reason: 'submit_outcome_unknown (send was clicked but the new user message node was not identified within the grace window)',
      baseline,
      phase: 'confirm'
    }
  }
  // 页面身份与手动插话预期：与 ChatGPT 同一机制（见 chatgpt.ts submitScript）。
  window.__bpActiveSubmit = 'bp' + Date.now() + '-' + Math.random().toString(36).slice(2)
  return {
    ok: true,
    reason: '',
    baseline,
    userMessageSeq: confirmed.seq,
    submittedUrl: location.origin + location.pathname,
    pageToken: window.__bpActiveSubmit
  }
})()`
  },

  /** 问题1：可信 Enter 兜底前的基线脚本（回答计数 + 用户消息追踪）。 */
  prepareSendScript() {
    return `${PAGE_HELPERS}
(() => {
  const userSel = ${USER_SEL_JS}
  const userKeyAttrs = ${USER_KEY_ATTRS_JS}
  const userTrack = __bpUserTrackBegin(document.querySelectorAll(userSel), userKeyAttrs)
  const baseline = document.querySelectorAll(${ANSWER_SEL_JS}).length
  window.__bpSendBaseline = { baseline: baseline, userTrack: userTrack }
  return { baseline: baseline }
})()`
  },

  /** 问题1：可信 Enter 已发出后的只确认脚本——不点击、不输入、不再发送。 */
  confirmSubmitScript(prompt: string) {
    return `${PAGE_HELPERS}
(async () => {
  const base = window.__bpSendBaseline
  if (!base) return { ok: false, reason: 'submit_outcome_unknown (send baseline missing)', baseline: 0, phase: 'confirm' }
  const baseline = base.baseline
  const userSel = ${USER_SEL_JS}
  const userKeyAttrs = ${USER_KEY_ATTRS_JS}
  const expected = __bpNormalize(${literal(prompt)})
  const abortCheck = () => window.__bpSubmitAbort === true
  let confirmed = null
  const confirmDeadline = Date.now() + 5000
  while (Date.now() < confirmDeadline) {
    if (abortCheck()) {
      return {
        ok: false,
        reason: 'cancelled_after_submit (trusted Enter already sent; the message may have been delivered and cannot be recalled)',
        baseline,
        phase: 'cancelled'
      }
    }
    const scan = __bpUserTrackScan(document.querySelectorAll(userSel), userKeyAttrs)
    if (scan.fresh.length > 0 && expected.length > 0) {
      for (var fi = 0; fi < scan.fresh.length; fi++) {
        if (__bpNormalize(scan.fresh[fi]).indexOf(expected) !== -1) { confirmed = scan; break }
      }
      if (confirmed) break
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  if (!confirmed) {
    return {
      ok: false,
      reason: 'submit_outcome_unknown (trusted Enter was sent but the new user message node was not identified within the grace window)',
      baseline,
      phase: 'confirm'
    }
  }
  window.__bpActiveSubmit = 'bp' + Date.now() + '-' + Math.random().toString(36).slice(2)
  return {
    ok: true,
    reason: '',
    baseline,
    userMessageSeq: confirmed.seq,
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
  const answers = document.querySelectorAll(${ANSWER_SEL_JS})
  const last = answers.length > 0 ? answers[answers.length - 1] : null
  // 问题2：用户消息序号用与提交确认相同的 __bpUserTrackScan（节点身份/标记）。
  const userNodes = [...document.querySelectorAll(${USER_SEL_JS})]
  const userScan = __bpUserTrackScan(userNodes, ${USER_KEY_ATTRS_JS})
  // 只读正文容器，避免把 "Claude 已回复：" / 操作按钮 / 时间戳转发给下一轮模型。
  return {
    loggedIn: true,
    reason: '',
    inputReady: false,
    generating,
    answer: __bpAnswerText(last),
    answerSeq: answers.length,
    userMessageSeq: userScan.seq,
    lastUserText: userScan.lastText,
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
  const input = __bpPick(${INPUT_CANDS_JS})
  if (!input) return null
  // 问题3：给目标输入框打标记——主进程写入校验读取的是**这个**元素。
  try {
    const prev = document.querySelectorAll('[data-bp-focus-target]')
    for (var i = 0; i < prev.length; i++) prev[i].removeAttribute('data-bp-focus-target')
    input.setAttribute('data-bp-focus-target', '1')
  } catch (e) {}
  // 返回输入框中心坐标：主进程用可信鼠标点击它来同步 ProseMirror selection
  //（PM 会回滚未同步 selection 的程序化 DOM 修改，点击是对齐两者的唯一方式）。
  const r = input.getBoundingClientRect()
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
})()`,
  ...claudeScripts
})
