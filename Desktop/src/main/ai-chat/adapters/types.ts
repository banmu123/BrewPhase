import type { PageProbe } from '../automation/types'
import { normalizeForMatch } from '../automation/types'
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

/**
 * 提交过程进行到哪个阶段——自动重试安全性的唯一依据（P0-1）。
 *
 * - `write`：内容尚未写入或写入校验失败，**发送动作从未发生**，允许安全兜底重试；
 * - `send`：发送按钮始终不可用，**发送动作从未发生**，允许在安全条件下重试；
 * - `confirm`：已经点击了发送 / Enter，但无法确认网页是否真的接收了消息
 *   （`submit_outcome_unknown`）——**绝不自动重发**，调用方必须停止当前 Relay；
 * - `cancelled`：用户在提交过程中停止（`cancelled_before_submit` /
 *   `cancelled_after_submit`）——绝不自动重发。
 */
export type SubmitPhase = 'write' | 'send' | 'confirm' | 'cancelled'

/** 提交结果：是否成功 + 原因 + 发送前的回答基线。 */
export type AISubmitResult = {
  ok: boolean
  reason: string
  baseline: number
  /**
   * 提交阶段分类（P0-1 状态机）。ok=true 恒为已确认（submit_confirmed），
   * 不需要 phase；失败时 phase 决定「能否安全自动重试」。
   */
  phase?: SubmitPhase
  /** 提交确认后的用户消息节点数——本轮结束前的预期值；超出即用户手动插话。 */
  userMessageSeq?: number
  /** 提交时页面地址（origin+pathname）——轮询期间变化说明用户切走了会话。 */
  submittedUrl?: string
  /** 提交时写入 window 的本轮标记；轮询时丢失/变化说明页面被刷新或导航。 */
  pageToken?: string
}

/**
 * 单次 submit 的取消信号（P0-2）：由 ParticipantService 从 TurnControl 派生。
 *
 * 关键约束：`executeJavaScript` 已启动的页面脚本不会因为主进程不再 await 而
 * 停下——页面内的等待循环必须自己轮询取消标记（`window.__bpSubmitAbort`），
 * 主进程在取消时把标记写进**本轮对应的那个 WebContents**。
 */
export type SubmissionSignal = {
  /** 是否已被取消（发送前每个等待点都要检查）。 */
  isCancelled(): boolean
  /** 注册取消监听（即时中止页面侧等待）；返回注销函数。 */
  onCancel(listener: () => void): () => void
}

/**
 * 失败原因 → 自动重试安全分类（纯函数，单测覆盖）。
 *
 * 只有「发送动作确实从未发生」的失败才允许自动兜底重试：
 * - `input_write_failed`：内容没写进去（重试 = 重新写入，安全）；
 * - `send_button_not_found` / `send_button_not_ready`：按钮不可用，未点击发送；
 * 其余（input_not_found / submit_outcome_unknown / cancelled_* / 未知原因）
 * 一律 terminal——宁可明确失败，也不冒重复发送的风险。
 */
export function classifySubmitFailure(reason: string): 'retry_write' | 'retry_send' | 'terminal' {
  if (/^input_write_failed/.test(reason)) return 'retry_write'
  if (/^send_button_not_(found|ready)/.test(reason)) return 'retry_send'
  return 'terminal'
}

/** 发送动作已经发生后的确定性失败：绝不允许再次提交。 */
export function submitOutcomeUnknown(detail: string): AISubmitResult {
  return {
    ok: false,
    reason: `submit_outcome_unknown: ${detail} (a send action may already have been attempted; not retrying to avoid duplicate messages)`,
    baseline: 0,
    phase: 'confirm'
  }
}

/**
 * P1：全选快捷键按平台选择修饰键。macOS 用 Meta（Command）语义，
 * Windows / Linux 用 Control 语义——Ctrl+A 在 macOS 上不是全选。
 */
export function selectAllModifiersFor(platform: NodeJS.Platform): Array<'meta' | 'control'> {
  return platform === 'darwin' ? ['meta'] : ['control']
}

/** 单次轮询读数：是否在生成 + 最近一条回答。 */
export type AIPollResult = {
  generating: boolean
  answer: string
  answerSeq: number
  /** 当前用户消息节点数；超过提交时的预期 = 疑似用户手动插话。 */
  userMessageSeq?: number
  /**
   * 最新一条用户消息的可见文本（P0-3 消息归属判定用）：与提交时的
   * prompt 归一化匹配 → 是本轮系统消息自己（节点延迟渲染/重挂载），
   * 不匹配 → 是真正的用户手动插话。
   */
  lastUserText?: string
  /** 当前页面上的提交标记；与提交时不一致 = 页面被刷新或导航。 */
  pageToken?: string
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
  /** 写入问题并提交；返回发送前的回答基线。signal 提供本轮取消通知（P0-2）。 */
  submit(context: AIWebCardContext, prompt: string, signal?: SubmissionSignal): Promise<AISubmitResult>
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
  /** 聚焦输入框并清空（供真实粘贴兜底前置）；返回 true 表示找到了编辑器。 */
  focusScript: () => string
}): AIPlatformAdapter {
  const { id, displayName, allowedHosts, homeURL, probeScript, submitScript, pollScript, focusScript } = params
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
    async submit(context, prompt, signal) {
      const page = context.webContents
      // P0-2：先注册取消监听、再初始化页面标记——注册与初始化之间的取消不漏。
      // 页面脚本在自己内部的等待循环里轮询 window.__bpSubmitAbort（executeJavaScript
      // 启动的脚本不会因为主进程不再 await 而停下，必须由页面侧自查）。
      let off: (() => void) | undefined
      let abortRequested = signal ? signal.isCancelled() : false
      const pushAbort = () => {
        void page.executeJavaScript('window.__bpSubmitAbort = true; true').catch(() => undefined)
      }
      if (signal) {
        off = signal.onCancel(() => {
          abortRequested = true
          pushAbort()
        })
        if (abortRequested) pushAbort()
      }
      try {
        try {
          await page.executeJavaScript('window.__bpSubmitAbort = false; true')
        } catch (error) {
          // 标记都写不进去 = 页面已销毁 / 导航中：提交结果未知（发送动作无从谈起，
          // 但也不能假设安全），明确失败并停止当前 Relay，不自动重试。
          return submitOutcomeUnknown(String(error instanceof Error ? error.message : error))
        }

        const runSubmitScript = async (): Promise<AISubmitResult> => {
          try {
            return (await page.executeJavaScript(submitScript(prompt))) as AISubmitResult
          } catch (error) {
            // executeJavaScript 级异常（页面销毁 / 导航 / 渲染进程崩溃）：无法知道
            // 发送动作是否已经发生——按结果未知处理，绝不默认「没发出去」而重发。
            return submitOutcomeUnknown(String(error instanceof Error ? error.message : error))
          }
        }

        const first = await runSubmitScript()
        if (first.ok) return first
        // P0-1 状态机：只有「发送动作确实从未发生」的失败才允许自动兜底。
        // terminal（submit_outcome_unknown / cancelled_* / input_not_found / 未知）
        // 原样返回——performTurn 会停止当前 Relay，绝不触发第二次提交。
        if (classifySubmitFailure(first.reason) === 'terminal') return first
        // 兜底前的最后一道取消检查：此刻发送从未发生，取消即安全退出。
        if (abortRequested || signal?.isCancelled()) {
          return { ok: false, reason: 'cancelled_before_submit', baseline: first.baseline, phase: 'cancelled' }
        }
        // 真实剪贴板粘贴兜底：ProseMirror 对不可信合成事件与部分程序化写入
        // 可能「DOM 变了但框架状态没更新」（输入框有文本、发送按钮不出现）。
        // webContents.paste() 是可信用户手势（等价 Ctrl+V），粘贴事件由
        // ProseMirror 自己处理，框架必然感知——发送按钮随之出现。
        try {
          // ProseMirror 会回滚「未同步 selection 的程序化 DOM 修改」——execCommand /
          // paste / char 在选区未就位时全部被 PM 重绘掉（用户实测：输入框有文本、
          // 发送按钮永远不出现）。正确顺序：可信鼠标点击输入框（同步 PM selection）
          // → 全选（macOS Command+A / Windows·Linux Ctrl+A）→ Backspace 清空 →
          // 逐字符可信键盘输入。
          const target = (await page.executeJavaScript(focusScript())) as { x: number; y: number } | null
          if (!target) return first
          page.focus()
          page.sendInputEvent({ type: 'mouseDown', x: target.x, y: target.y, button: 'left', clickCount: 1 })
          page.sendInputEvent({ type: 'mouseUp', x: target.x, y: target.y, button: 'left' })
          await new Promise((r) => setTimeout(r, 150))
          const selectAllModifiers = selectAllModifiersFor(process.platform)
          page.sendInputEvent({ type: 'keyDown', keyCode: 'a', modifiers: selectAllModifiers })
          page.sendInputEvent({ type: 'keyUp', keyCode: 'a', modifiers: selectAllModifiers })
          await new Promise((r) => setTimeout(r, 80))
          page.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
          page.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
          await new Promise((r) => setTimeout(r, 120))
          for (const ch of prompt) {
            // 完整键盘序列（与真实打字一致）：keyDown → char → keyUp。
            // 单独的 char 事件实测不被 ChatGPT composer 的状态联动识别。
            page.sendInputEvent({ type: 'keyDown', keyCode: ch })
            page.sendInputEvent({ type: 'char', keyCode: ch })
            page.sendInputEvent({ type: 'keyUp', keyCode: ch })
          }
          // PM 的 DOM→state 同步是异步批处理：给足 flush 时间再校验。
          await new Promise((r) => setTimeout(r, 800))
          // 写入验证：编辑器必须持有完整目标文本才允许进入第二次提交——
          // 绝不因为输入失败而把上一轮残留内容发出去。
          const verifyRaw = (await page.executeJavaScript(`(() => {
            const el = document.querySelector('[contenteditable="true"]')
            const text = el ? (typeof el.value === 'string' ? el.value : (el.innerText || '')) : ''
            return JSON.stringify({ text })
          })()`)) as string
          const verify = JSON.parse(verifyRaw) as { text?: string }
          const actual = normalizeForMatch(verify.text ?? '')
          if (actual !== normalizeForMatch(prompt)) {
            return {
              ok: false,
              reason: `input_write_failed (keyboard fallback verification failed: editor holds ${actual.length} chars, expected ${normalizeForMatch(prompt).length})`,
              baseline: first.baseline,
              phase: 'write'
            }
          }
        } catch (error) {
          console.error('[adapter] keyboard fallback threw', String(error instanceof Error ? error.message : error))
          return first
        }
        // 第二次提交脚本：写入短路（文本已是目标）→ 校验 → 发送 → 确认。
        // 无论第二次结果如何都不再有第三次自动尝试——一轮最多一次自动兜底。
        return await runSubmitScript()
      } finally {
        // P0-2 清理：注销取消监听并移除页面侧标记（任务完成后不留监听器与残留状态）。
        off?.()
        void page.executeJavaScript('try { delete window.__bpSubmitAbort } catch (e) {}; true').catch(() => undefined)
      }
    },
    async poll(context) {
      const result = (await context.webContents.executeJavaScript(pollScript())) as AIProbeResult & AIPollResult
      // 完整透传：pageToken / userMessageSeq / lastUserText 供 poll-engine 做页面
      // 失效与手动插话归属判定（只挑字段的旧包装会让这些检查永远误判页面刷新）。
      return {
        generating: result.generating,
        answer: result.answer,
        answerSeq: result.answerSeq,
        pageToken: result.pageToken,
        userMessageSeq: result.userMessageSeq,
        lastUserText: result.lastUserText
      }
    }
  }
}
