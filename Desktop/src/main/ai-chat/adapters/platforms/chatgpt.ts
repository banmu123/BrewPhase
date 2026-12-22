import type { AIPlatformAdapter } from '../types'
import { aiTestOrigin } from '../host-match'
import { createScriptAdapter, literal, PAGE_HELPERS } from '../types'

/**
 * ChatGPT 适配器。
 *
 * 提交时序纪律：**回答基线与用户消息追踪基线都在点击发送之前统计**（AI 响应
 * 快时基线取晚会把本轮回答计入旧基线，完成判定就永远不成立）；写入后校验文本
 * 真的进了编辑器（逐行比较，换行丢失必败）。
 * P0-1：发送动作一旦发生（点击），任何失败只能报 submit_outcome_unknown /
 * cancelled_after_submit——绝不自动重发。
 * 问题1：发送按钮不可用时**不派发合成 Enter**，返回 phase 'send'（发送动作从未
 * 发生）；主进程可信键盘兜底写入并校验后，按钮仍不可用才由主进程发一次可信
 * Enter，并只做确认（confirmSubmitScript）。
 * 问题2：提交确认与 poll 共用 __bpUserTrack* 用户消息追踪（节点身份优先：稳定
 * 属性 key；无稳定属性则发送前打标记）——不依赖节点数量，虚拟列表卸载旧节点
 * 不影响识别；文本匹配只检查新识别出的节点。
 * 问题3：写入校验用 __bpWriteMatches（逐行比较，合并连续空行）。
 * 选择器随平台改版只改这里。
 */

export const CHATGPT_ALLOWED_HOSTS = ['chatgpt.com', 'chat.openai.com'] as const

/**
 * 用户消息节点候选（2026-12-22 真实页面实测）：
 * - 新版：data-conversation-role=user 落在 sr-only 无障碍标签上（innerText 只有
 *   「你说：」，不含消息文本），真实文本在兄弟节点 data-user-message-bubble=true
 *   里，两者同在 data-transcript-key 容器内——bubble 首选，transcript-key 容器
 *   次选（带稳定 key，最抗虚拟列表）。
 * - 旧版：data-conversation-role=user 直接在含文本节点上——保留兜底。
 * __bpPickFirstUserList 按候选顺序取**首个命中选择器**的节点集：新版页面 bubble
 * 与 sr-only 标签并存，绝不能合并扫描（同一消息会双计 seq）。
 * 常量以 TS 数组导出（测试与脚本模板共用同一事实来源）。
 */
export const USER_KEY_ATTRS = [
  'data-message-id',
  'data-turn-key',
  'data-chatgpt-selection-message-id',
  'data-transcript-key'
] as const
export const USER_SEL_CANDS = [
  '[data-user-message-bubble="true"]',
  '[data-transcript-key^="user-message"]',
  '[data-conversation-role="user"]'
] as const
const USER_KEY_ATTRS_JS = JSON.stringify(USER_KEY_ATTRS)
const USER_SEL_CANDS_JS = JSON.stringify(USER_SEL_CANDS)
const ANSWER_SEL_JS = `'[data-turn-response="answer"], [data-message-author-role="assistant"]'`
const ANSWER_KEY_ATTRS_JS = `['data-turn-key', 'data-chatgpt-selection-message-id', 'data-message-id']`
const INPUT_CANDS_JS = `[
    '#prompt-textarea',
    'div[contenteditable="true"]#prompt-textarea',
    'div[contenteditable="true"].ProseMirror',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]'
  ]`

export const chatgptScripts = {
  probeScript() {
    return `${PAGE_HELPERS}
(() => {
  // 2026-12 实测：新版 ChatGPT 输入框已不再使用 #prompt-textarea，改为
  // ProseMirror contenteditable（无 id）。保留旧候选兼容旧版，新候选在前
  // 失效后兜底；ProseMirror 是实测有效的主选择器。
  const input = __bpPick(${INPUT_CANDS_JS})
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

  submitScript(prompt: string, opts?: { trustedTyped?: boolean }) {
    return `${PAGE_HELPERS}
(async () => {
  const trustedTyped = ${opts?.trustedTyped ? 'true' : 'false'}
  const input = __bpPick(${INPUT_CANDS_JS})
  if (!input) return { ok: false, reason: 'input_not_found', baseline: 0, phase: 'write' }
  __bpTypeInto(input, ${literal(prompt)})
  // 写入校验（逐行比较）：编辑器没拿到完整文本就不点发送——换行丢失也在此发现。
  if (!__bpWriteMatches(__bpInputText(input), ${literal(prompt)})) {
    return { ok: false, reason: 'input_write_failed', baseline: 0, phase: 'write' }
  }
  // 问题2：发送前建立用户消息追踪基线（节点身份优先，无稳定属性则打标记）。
  // 候选选取与 poll 端同一套（__bpPickFirstUserList），基线语义才成立。
  const userKeyAttrs = ${USER_KEY_ATTRS_JS}
  const userBefore = __bpUserTrackBegin(__bpPickFirstUserList(${USER_SEL_CANDS_JS}), userKeyAttrs)
  // 2026-12 实测：新版 ChatGPT 已移除 data-message-author-role，回答容器改为
  // [data-turn-response="answer"]，且用虚拟列表——节点计数会抖动，基线必须用
  // __bpTurnSeq（turn-key 集合）与 poll 保持同一语义。
  const baseline = __bpTurnSeq([...document.querySelectorAll(${ANSWER_SEL_JS})], ${ANSWER_KEY_ATTRS_JS})
  const expected = __bpNormalize(${literal(prompt)})
  // P0-2：页面侧取消标记（主进程在用户停止时写入本轮 WebContents）。
  const abortCheck = () => window.__bpSubmitAbort === true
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
  // 这里轮询等按钮出现（最多 8s）再点。
  let sent = false
  let retried = 0
  // 8s 窗口：页面刚加载时 SPA 水合可能未完成（React 监听未挂上），写入后
  // 按钮要等水合结束才出现——2.5s 在这个场景下必然失败（真实实测）。
  const deadline = Date.now() + 8000
  while (!sent && Date.now() < deadline) {
    if (abortCheck()) return { ok: false, reason: 'cancelled_before_submit', baseline: 0, phase: 'cancelled' }
    sent = __bpClickFirst(sendCands)
    if (sent) break
    // 文本在输入框里但发送按钮没出现 = 框架没感知这次写入（偶发竞态，
    // 用户实测导致消息永远发不出去）。重新聚焦并重写一次唤醒框架——
    // 但 trustedTyped（主进程可信键盘已写入并校验）时绝不重写：execCommand
    // 会把逐行精确的多行内容覆盖成 div 结构（多出空行）。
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
    // 问题1：按钮不可用时绝不派发合成 Enter（那会把「发送动作未发生」伪装成
    // 「已发送但结果未知」，键盘兜底因此永远走不到）。phase='send'：发送动作
    // 从未发生——主进程可安全兜底，并由它发一次可信 Enter。
    const dbg = [...document.querySelectorAll('button, [role="button"]')]
      .map((b) => ({ a: b.getAttribute('aria-label'), t: b.getAttribute('data-testid') }))
      .filter((x) => x.a || x.t)
      .slice(0, 10)
    return { ok: false, reason: 'send_button_not_found ' + JSON.stringify(dbg), baseline: 0, phase: 'send' }
  }
  // ★ 从这里起发送动作已经发生：
  //   任何失败只能是 submit_outcome_unknown / cancelled_after_submit，绝不重发。
  // 提交确认（问题2）：__bpUserTrackScan 只返回本轮**新识别**的节点（稳定属性
  // key 不在基线里 / 无稳定属性且没有发送前标记）；只用新节点做文本归属匹配——
  // 历史旧节点（哪怕文本相同）不参与。虚拟列表卸载旧节点不影响识别。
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
    const scan = __bpUserTrackScan(__bpPickFirstUserList(${USER_SEL_CANDS_JS}), userKeyAttrs)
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
  // 页面身份与手动插话预期：本轮 poll 期间的会话地址、window 标记与用户消息
  // 序号（track-based seq，提交确认与 poll 同一套规则）。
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

  /**
   * 问题1：可信 Enter 兜底前的基线脚本（主进程在按下可信 Enter 前执行）。
   * 与 submitScript 使用同一套基线规则（回答 __bpTurnSeq + 用户消息追踪）。
   */
  prepareSendScript() {
    return `${PAGE_HELPERS}
(() => {
  const userKeyAttrs = ${USER_KEY_ATTRS_JS}
  const userTrack = __bpUserTrackBegin(__bpPickFirstUserList(${USER_SEL_CANDS_JS}), userKeyAttrs)
  const baseline = __bpTurnSeq([...document.querySelectorAll(${ANSWER_SEL_JS})], ${ANSWER_KEY_ATTRS_JS})
  window.__bpSendBaseline = { baseline: baseline, userTrack: userTrack }
  return { baseline: baseline }
})()`
  },

  /**
   * 问题1：可信 Enter 已发出后的**只确认**脚本——不点击、不输入、不再发送。
   * 确认不了返回 submit_outcome_unknown；用户停止返回 cancelled_after_submit。
   */
  confirmSubmitScript(prompt: string) {
    return `${PAGE_HELPERS}
(async () => {
  const base = window.__bpSendBaseline
  if (!base) return { ok: false, reason: 'submit_outcome_unknown (send baseline missing)', baseline: 0, phase: 'confirm' }
  const baseline = base.baseline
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
    const scan = __bpUserTrackScan(__bpPickFirstUserList(${USER_SEL_CANDS_JS}), userKeyAttrs)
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
    !!document.querySelector('button[data-testid="stop-button"]') ||
    !!document.querySelector('button[aria-label*="停止"]') ||
    !!document.querySelector('button[aria-label*="Stop"]')
  // 2026-12 实测新版容器：data-message-author-role 已消失，改用
  // [data-turn-response="answer"]；正文在其内部 data-markdown-text-style
  // 容器里（__bpAnswerText 负责提取），避免把操作按钮/时间戳带进转发。
  // answerSeq 用 __bpTurnSeq（turn-key 集合）——虚拟列表下节点计数会抖动，
  // 与 submit 的基线同一语义才能判出「新回答」。
  const answers = [...document.querySelectorAll(${ANSWER_SEL_JS})]
  const last = answers.length > 0 ? answers[answers.length - 1] : null
  const answerSeq = __bpTurnSeq(answers, ${ANSWER_KEY_ATTRS_JS})
  // 问题2：用户消息序号用与提交确认相同的 __bpUserTrackScan（节点身份/标记，
  // 不是节点数量）——虚拟列表卸载旧节点后 seq 仍然单调；手动插话一定让 seq+1。
  // 节点集用 __bpPickFirstUserList（与 submit/confirm 同一候选规则）。
  const userScan = __bpUserTrackScan(__bpPickFirstUserList(${USER_SEL_CANDS_JS}), ${USER_KEY_ATTRS_JS})
  return {
    loggedIn: true,
    reason: '',
    inputReady: false,
    generating,
    answer: __bpAnswerText(last),
    answerSeq,
    userMessageSeq: userScan.seq,
    lastUserText: userScan.lastText,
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
  const input = __bpPick(${INPUT_CANDS_JS})
  if (!input) return null
  // 问题3：给目标输入框打标记——主进程写入校验读取的是**这个**元素，
  // 而不是页面上第一个 contenteditable（可能有隐藏诱饵/多个编辑器）。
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
  ...chatgptScripts
})
