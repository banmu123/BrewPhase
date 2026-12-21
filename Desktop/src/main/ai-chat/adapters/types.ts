import type { PageProbe } from '../automation/types'
import { matchesAllowedHost } from './host-match'

/**
 * 通用 AI 平台适配器契约。
 *
 * Adapter 负责**平台差异**的全部知识：域名识别、登录探测、输入框定位、
 * 问题写入、发送、回答提取、生成状态判断。圆桌核心（ParticipantService）
 * 与调度引擎只认 `platformId` + `tabId`，不含任何平台的 DOM 选择器。
 *
 * 与旧 `PlatformAdapter`（automation/adapters.ts，遗留 Multi-AI 路径）的区别：
 * 旧接口只产出脚本字符串、由调用方 executeJavaScript；新接口接收
 * `AIWebCardContext`（真实 WebCard 的 WebContents）自己执行——自动化只发生
 * 在主进程、只发生在 Adapter 声明的域名范围内，Renderer 拿不到任何
 * WebContents 或任意脚本执行通道。
 */

/** 一次自动化调用的工作现场：真实 WebCard 的页面与身份。 */
export type AIWebCardContext = {
  /** 参与者身份（真实 WebCard 的 tabId）。 */
  tabId: string
  /** 页面的真实 WebContents（主进程内部使用，绝不跨 IPC 传递）。 */
  webContents: Electron.WebContents
  /** 当前 URL（从 WebContents 实时读取，不用渲染层快照）。 */
  url: string
  /** 当前标题（实时读取）。 */
  title: string
}

/** 探测结果：登录态 + 输入框可用性。字段与旧 PageProbe 一致，避免脚本漂移。 */
export type AIProbeResult = PageProbe

/** 提交结果：是否成功 + 原因 + 发送前的回答基线。 */
export type AISubmitResult = {
  ok: boolean
  reason: string
  baseline: number
}

/** 单次轮询读数：是否在生成 + 最近一条回答。 */
export type AIPollResult = {
  generating: boolean
  answer: string
  answerSeq: number
}

/**
 * 平台适配器。`matches` 与 `allowedHosts` 必须一致——Registry 用它识别 URL，
 * 执行期用它确认页面没有跳走；两者一起构成「只在自己的网站上自动化」的护栏。
 */
export interface AIPlatformAdapter {
  /** 平台 id（稳定、小写；持久化里 platformId 用它）。 */
  readonly id: string
  /** 展示名（UI 直接显示；不用于匹配）。 */
  readonly displayName: string
  /** 允许自动化的主机名（精确或以其为后缀的子域）。 */
  readonly allowedHosts: readonly string[]
  /** 打开登录页用的入口地址（可见浏览器里打开，不在后台建页）。 */
  readonly homeURL: string
  /** URL 是否属于本平台（严格主机名匹配；测试接缝见 host-match.ts）。 */
  matches(url: string): boolean
  /** 探测：登录态 + 输入框可用性（在真实页面上执行）。 */
  probe(context: AIWebCardContext): Promise<AIProbeResult>
  /** 写入问题并提交；返回发送前的回答基线。 */
  submit(context: AIWebCardContext, prompt: string): Promise<AISubmitResult>
  /** 单次轮询读数（生成状态 + 最近回答）。 */
  poll(context: AIWebCardContext): Promise<AIPollResult>
}

/**
 * 平台**描述符**：识别元数据与自动化能力分离。
 * 已识别但没有 adapter 的平台（如未来接入前的 Gemini）会明确显示
 * 「已识别 · 尚未适配」，绝不伪装成可自动提问。
 */
export type AIPlatformDescriptor = {
  id: string
  displayName: string
  /** 识别规则：严格主机名匹配（与 allowedHosts 同一套规则）。 */
  matches(url: string): boolean
  /** 自动化能力；缺省 = 已识别但尚未适配。 */
  adapter?: AIPlatformAdapter
}

/* ------------------------------------------------------------------ */
/* 页面内共享的辅助脚本（每次注入，保持自包含）                          */
/* ------------------------------------------------------------------ */

/**
 * 把文本写进 contenteditable 并让框架感知。
 * execCommand 已废弃但对两类受控编辑器（React 受控 div / ProseMirror）
 * 仍是最可靠的输入通道；失败时退回 InputEvent + textContent。
 */
export const PAGE_HELPERS = `
function __bpPick(cands) {
  for (const sel of cands) {
    try {
      const list = document.querySelectorAll(sel)
      for (const el of list) {
        const r = el.getBoundingClientRect()
        if (r.width > 40 && r.height > 12) return el
      }
    } catch (e) {}
  }
  return null
}
function __bpText(el) {
  return (el && el.innerText ? el.innerText : '').trim()
}
/**
 * 回答序号（跨虚拟列表稳定）：新版 ChatGPT 用虚拟列表渲染对话，视口外的旧
 * 回答节点会被卸载，「节点计数」会在发送后抖动（如 2→1→2），永远无法超过
 * 发送前统计的基线——提取就永远判不出「新回答」。这里改用**回答标识集合**：
 * 在 window 上维护已见过的 turn-key（uuid，虚拟化不影响已挂载节点的属性），
 * 每见一个新 key 序号 +1，单调不减。节点没有可用 key 时（旧版页面 / 夹具
 * 未提供）退回节点计数。
 * submitScript 与 pollScript 必须用同一份 key 提取规则，基线语义才成立。
 */
function __bpTurnSeq(nodes, keyAttrs) {
  var keys = []
  for (var i = 0; i < nodes.length; i++) {
    var k = ''
    for (var j = 0; j < keyAttrs.length; j++) {
      var v = nodes[i].getAttribute && nodes[i].getAttribute(keyAttrs[j])
      if (v) { k = v; break }
    }
    if (k) keys.push(k)
  }
  if (!window.__bpTurnSeqState) window.__bpTurnSeqState = { seen: {}, max: 0 }
  var st = window.__bpTurnSeqState
  for (var m = 0; m < keys.length; m++) {
    if (!(keys[m] in st.seen)) { st.max += 1; st.seen[keys[m]] = st.max }
  }
  return st.max > 0 ? st.max : nodes.length
}
/**
 * 从回答节点里读取「正文」：优先取语义化的富文本容器（ChatGPT 新版的
 * data-markdown-text-style、Claude 的 [data-cds="Prose"]、通用 .prose 等），
 * 避免把 "Claude 已回复："、操作按钮、时间戳等 UI 噪声一起转发给下一个模型。
 * 取不到时退回节点 innerText。
 */
function __bpAnswerText(el) {
  if (!el) return ''
  var body = el.querySelector('[data-cds="Prose"], [data-markdown-text-style="assistant-message"], .standard-markdown, .prose, [data-reply-words="true"]')
  var text = body && body.innerText ? body.innerText : ''
  if (text.trim()) return text.trim()
  return __bpText(el)
}
function __bpInputText(el) {
  if (!el) return ''
  if (typeof el.value === 'string') return el.value
  return (el.innerText || '').trim()
}
function __bpNormalize(text) {
  return String(text || '').replace(/\\s+/g, '')
}
function __bpTypeInto(el, text) {
  // 短路：输入框里已经是对目标文本（上一次主进程 insertText 写好的）时，
  // 直接算写入成功——不重写、不清空，交由调用方直接走发送。
  if (__bpNormalize(__bpInputText(el)) === __bpNormalize(text)) return true
  try { el.focus() } catch (e) {}
  // 先清空：上一次失败的残留文本会叠加在输入框里（用户实测出现过多个
  // 换行加上残留文本的叠加形态），叠加会让写入校验永远失败。
  // 注意：本函数位于模板字符串里，注释中绝不能出现反斜杠转义序列
  // （模板求值会把它们变成真实换行/字符，截断行注释导致整段脚本语法失效）。
  try {
    var sel0 = window.getSelection()
    var r0 = document.createRange()
    r0.selectNodeContents(el)
    sel0.removeAllRanges()
    sel0.addRange(r0)
    document.execCommand('delete', false)
  } catch (e) {}
  // 路径 1：execCommand insertText（contenteditable 的常规通道）。
  // execCommand 返回 true 不代表文本真的写对了：长文本 / 含尖括号的转发消息
  // 在部分编辑器上会被多写入字符。校验归一化后一致才算成功。
  // 若「DOM 写进了但框架状态没更新」（发送按钮不出现），主进程会用
  // webContents.insertText 以可信输入重写一次后重跑本脚本（见 types.ts）。
  try {
    el.focus()
    var sel2 = window.getSelection()
    var range2 = document.createRange()
    range2.selectNodeContents(el)
    range2.collapse(false)
    sel2.removeAllRanges()
    sel2.addRange(range2)
    if (document.execCommand('insertText', false, text)) {
      if (__bpNormalize(__bpInputText(el)) === __bpNormalize(text)) return true
    }
  } catch (e) {}
  // 路径 2：textContent + input（兜底——框架感知最弱，仅保底）。
  try {
    el.textContent = text
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
    return __bpNormalize(__bpInputText(el)) === __bpNormalize(text)
  } catch (e) { return false }
}
function __bpClickFirst(cands) {
  for (const sel of cands) {
    try {
      const list = document.querySelectorAll(sel)
      for (const el of list) {
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) { el.click(); return true }
      }
    } catch (e) {}
  }
  return false
}
/** 元素是否真的可交互：可见 + 未 disabled + 未 aria-disabled + 未被样式屏蔽。 */
function __bpSendReady(el) {
  if (!el) return false
  if (el.disabled) return false
  if ((el.getAttribute('aria-disabled') || '').toLowerCase() === 'true') return false
  if (el.getAttribute('aria-hidden') === 'true') return false
  var r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return false
  try {
    var s = window.getComputedStyle(el)
    if (s.visibility === 'hidden' || s.display === 'none' || s.pointerEvents === 'none') return false
  } catch (e) {}
  return true
}
/** 只点击真正可用的发送按钮——点到 disabled 按钮等于没发，不能算成功。 */
function __bpClickEnabled(cands) {
  for (const sel of cands) {
    try {
      const list = document.querySelectorAll(sel)
      for (const el of list) {
        if (__bpSendReady(el)) { el.click(); return true }
      }
    } catch (e) {}
  }
  return false
}
/** 发送失败诊断：把页面上可见按钮的线索带进错误信息，便于定位真实选择器。 */
function __bpButtonHints() {
  return [...document.querySelectorAll('button, [role="button"]')]
    .map(function (b) {
      return {
        a: b.getAttribute('aria-label'),
        t: b.getAttribute('data-testid'),
        d: !!(b.disabled || (b.getAttribute('aria-disabled') || '').toLowerCase() === 'true')
      }
    })
    .filter(function (x) { return x.a || x.t })
    .slice(0, 12)
}
`

/** JSON.stringify 注入用户文本，杜绝把输入当脚本执行。 */
export function literal(text: string): string {
  return JSON.stringify(text)
}

/**
 * 脚本型 Adapter 的公共底座：probe/submit/poll 都是「生成脚本 → 在真实
 * 页面上执行 → JSON 结果」。纪律与旧实现一致：
 * - 脚本全部包 try/catch，永远返回 JSON；
 * - 选择器写成多候选数组；
 * - **回答基线必须在点击发送之前统计**；写入后校验文本真的进了编辑器。
 */
export function createScriptAdapter(params: {
  id: string
  displayName: string
  allowedHosts: readonly string[]
  homeURL: string
  probeScript: () => string
  submitScript: (prompt: string) => string
  pollScript: () => string
}): AIPlatformAdapter {
  const { id, displayName, allowedHosts, homeURL, probeScript, submitScript, pollScript } = params
  return {
    id,
    displayName,
    allowedHosts,
    homeURL,
    matches(url: string): boolean {
      return matchesAllowedHost(id, allowedHosts, url)
    },
    async probe(context) {
      return (await context.webContents.executeJavaScript(probeScript())) as AIProbeResult
    },
    async submit(context, prompt) {
      const first = (await context.webContents.executeJavaScript(submitScript(prompt))) as AISubmitResult
      // 页面脚本写入失败（execCommand 偶发框架无感知）时，用主进程的
      // webContents.insertText 以**可信用户输入**重写一次再重跑提交脚本——
      // 第二次脚本的写入短路会直接确认文本，然后走发送。
      if (first.ok) return first
      if (!/write/i.test(first.reason)) return first
      try {
        await context.webContents.insertText(prompt)
      } catch {
        return first
      }
      return (await context.webContents.executeJavaScript(submitScript(prompt))) as AISubmitResult
    },
    async poll(context) {
      const result = (await context.webContents.executeJavaScript(pollScript())) as AIProbeResult
      return { generating: result.generating, answer: result.answer, answerSeq: result.answerSeq }
    }
  }
}
