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

/** 主进程侧逐行归一化（与页面脚本 __bpLineNormalize 同一规则，纯函数）。 */
function lineNormalizeForWrite(text: string): string {
  const lines = String(text ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s+/, '').replace(/\s+$/, ''))
  const out: string[] = []
  for (const line of lines) {
    const empty = line === ''
    if (empty && (out.length === 0 || out[out.length - 1] === '')) continue
    out.push(line)
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out.join('\n')
}

/**
 * 写入校验（问题3，纯函数，单测覆盖）：
 * - 多行文本逐行比较（合并连续空行后）——换行丢失一定能被发现；
 * - 单行文本保持原有空白容错（__bpNormalize 去空白相等即可）。
 */
export function textMatchesForWrite(actual: string, expected: string): boolean {
  if (lineNormalizeForWrite(actual) === lineNormalizeForWrite(expected)) return true
  if (String(expected ?? '').indexOf('\n') === -1) {
    return normalizeForMatch(actual) === normalizeForMatch(expected)
  }
  return false
}

/**
 * 可信键盘输入的完整事件序列（问题3，纯函数，单测 + Electron 实测覆盖）。
 *
 * 换行**不能**用 char '\\n'：Electron sendInputEvent 实测 char '\\n' 不会产生
 * 任何输入（换行全部丢失）；也不能用裸 Enter（会触发发送）。实测有效序列为
 * `keyDown Enter(shift) → char '\\r'(shift) → keyUp Enter(shift)`，它触发
 * beforeinput insertLineBreak，且不触发 Enter 发送处理器。
 */
export type KeyboardInputEventLike = {
  type: 'keyDown' | 'keyUp' | 'char'
  keyCode: string
  modifiers?: Array<'shift' | 'meta' | 'control'>
}

export function buildKeyboardInputEvents(prompt: string): KeyboardInputEventLike[] {
  const events: KeyboardInputEventLike[] = []
  for (const ch of prompt) {
    if (ch === '\n') {
      events.push({ type: 'keyDown', keyCode: 'Enter', modifiers: ['shift'] })
      events.push({ type: 'char', keyCode: '\r', modifiers: ['shift'] })
      events.push({ type: 'keyUp', keyCode: 'Enter', modifiers: ['shift'] })
    } else if (ch === '\r') {
      continue
    } else {
      // 完整键盘序列（与真实打字一致）：keyDown → char → keyUp。
      // 单独的 char 事件实测不被 ChatGPT composer 的状态联动识别。
      events.push({ type: 'keyDown', keyCode: ch })
      events.push({ type: 'char', keyCode: ch })
      events.push({ type: 'keyUp', keyCode: ch })
    }
  }
  return events
}

/**
 * 写入校验脚本（问题3）：读取**被 focusScript 标记的那个编辑器**——不是页面
 * 上第一个 contenteditable（页面上可能有隐藏的诱饵/多个编辑器）。
 * focusScript 必须给目标元素设置 `data-bp-focus-target="1"`。
 */
export const VERIFY_EDITOR_SCRIPT = `(() => {
  const el = document.querySelector('[data-bp-focus-target="1"]')
  const text = el ? (typeof el.value === 'string' ? el.value : (el.innerText || '')) : ''
  return JSON.stringify({ text })
})()`

/**
 * 兜底清空前聚焦标记编辑器。实测（2026-12-22，真实 Claude 页面 CDP 实验）：
 * 程序化鼠标点击（sendInputEvent mouseDown/mouseUp 命中编辑器中心坐标）**不能**
 * 让 contenteditable 聚焦（activeElement 仍为 BODY），而脚本 el.focus() 有效；
 * 聚焦后可信键盘（Ctrl+A / Backspace / char 输入）全部正常路由到编辑器。
 */
export const FOCUS_TARGET_SCRIPT = `(() => {
  const el = document.querySelector('[data-bp-focus-target="1"]')
  if (!el) return false
  try { el.focus() } catch (e) {}
  return document.activeElement === el || !!(el.contains && el.contains(document.activeElement))
})()`

/**
 * 兜底清空校验：读取标记编辑器的当前文本。与 VERIFY_EDITOR_SCRIPT 读同一个
 * 元素，独立常量（带 clearCheck 标记）供测试替身区分「清空校验」与「写入校验」
 * 两类读取——两者的期望相反：清空校验要求空，写入校验要求与 prompt 一致。
 */
export const CLEAR_EDITOR_SCRIPT = `(() => {
  const el = document.querySelector('[data-bp-focus-target="1"]')
  const text = el ? (typeof el.value === 'string' ? el.value : (el.innerText || '')) : ''
  return JSON.stringify({ clearCheck: true, text: text })
})()`

/**
 * 可信 Enter 发送前预检（本轮问题2）：焦点必须仍在被标记的目标输入框里，
 * 并返回该输入框当前文本——主进程再用 textMatchesForWrite 校验内容仍与
 * prompt 一致。任一不满足 → 不发送可信 Enter（返回 trusted_enter_precheck_failed，
 * phase 'send'：发送动作从未发生）。
 */
export const TRUSTED_ENTER_PRECHECK_SCRIPT = `(() => {
  const el = document.querySelector('[data-bp-focus-target="1"]')
  const active = document.activeElement
  const focused = !!el && (active === el || !!(el.contains && el.contains(active)))
  const text = el ? (typeof el.value === 'string' ? el.value : (el.innerText || '')) : ''
  return JSON.stringify({ focused: focused, text: text })
})()`

/** 提交结束清理（P0-2 取消标记 + 问题3 焦点目标标记）。 */
export const SUBMIT_CLEANUP_SCRIPT = `(() => {
  try { delete window.__bpSubmitAbort } catch (e) {}
  try {
    var marked = document.querySelectorAll('[data-bp-focus-target]')
    for (var i = 0; i < marked.length; i++) marked[i].removeAttribute('data-bp-focus-target')
  } catch (e) {}
  return true
})()`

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
  // 每个节点取 key：自身属性优先；自身没有时用 closest() 向上找最近的候选
  // 属性节点——2026-12-22 真实页面实测：ChatGPT 把 data-turn-key 放在包含
  // answer 的外层 turn 容器上，answer 节点自身没有 key；只读自身属性会让
  // key 提取落空、退回节点计数，虚拟列表卸载旧回答时序号抖动 → 永不稳定。
  // key 带「属性名:值」前缀，防止自身属性与祖先属性的不同来源撞 key。
  // 一个 turn 容器可能包含多个 answer 节点——同一次调用内同一 key 只计一次。
  var keys = []
  var seenInCall = {}
  for (var i = 0; i < nodes.length; i++) {
    var k = ''
    for (var j = 0; j < keyAttrs.length; j++) {
      var v = nodes[i].getAttribute && nodes[i].getAttribute(keyAttrs[j])
      if (v) { k = keyAttrs[j] + ':' + v; break }
    }
    for (var a = 0; a < keyAttrs.length && !k; a++) {
      var anc = nodes[i].closest ? nodes[i].closest('[' + keyAttrs[a] + ']') : null
      if (anc && anc.getAttribute) {
        var av = anc.getAttribute(keyAttrs[a])
        if (av) k = keyAttrs[a] + ':' + av
      }
    }
    if (k && !seenInCall[k]) { seenInCall[k] = true; keys.push(k) }
  }
  if (!window.__bpTurnSeqState) window.__bpTurnSeqState = { seen: {}, max: 0, keyMode: false }
  var st = window.__bpTurnSeqState
  if (keys.length > 0) st.keyMode = true
  for (var m = 0; m < keys.length; m++) {
    if (!(keys[m] in st.seen)) { st.max += 1; st.seen[keys[m]] = st.max }
  }
  // 模式一致性：本次观察过程一旦见过任何 key（keyMode=true），永远用 key
  // 计数——绝不退回节点计数。fallback（节点计数）只在从未见过 key 的页面上
  // 使用；两种模式在同一观察过程内切换正是序号抖动的来源。
  return st.keyMode ? st.max : nodes.length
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
/**
 * 逐行归一化（问题3）：去每行首尾空白、合并连续空行、去首尾空行。
 * 与去全部空白的 __bpNormalize 不同——换行丢失（line1\\nline2 → line1line2）
 * 在这里**一定能被发现**；只容忍空行数量 / 行尾空白的表示差异。
 */
function __bpLineNormalize(text) {
  var lines = String(text == null ? '' : text).replace(/\\r/g, '').split('\\n')
  var out = []
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/^\\s+/, '').replace(/\\s+$/, '')
    var empty = line === ''
    if (empty && (out.length === 0 || out[out.length - 1] === '')) continue
    out.push(line)
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out.join('\\n')
}
/** 写入校验：多行文本逐行比较（换行丢失必败）；单行文本保持原空白容错。 */
function __bpWriteMatches(actual, expected) {
  if (__bpLineNormalize(actual) === __bpLineNormalize(expected)) return true
  if (String(expected || '').indexOf('\\n') === -1) return __bpNormalize(actual) === __bpNormalize(expected)
  return false
}
/**
 * 用户消息追踪（问题2，提交确认与 poll 共用同一套识别规则）。
 * 身份优先用节点稳定属性（keyAttrs：如 data-message-id / data-turn-key）；
 * 没有稳定属性的节点在发送前打上 data-bp-user-seen="old" 标记，之后不是
 * "old" 的节点 = 本轮新出现（发现后改写为 "new"，不重复计数）。
 * seq 单调递增（每个新身份只计一次），不依赖当前 DOM 节点数量——
 * 虚拟列表卸载旧节点不会让 seq 变小、新节点仍能被识别。
 * 本轮补充：fresh 每次扫描都返回**本轮新节点的当前文本**（不是首次发现时的
 * 快照）——节点可能先以空文本出现、稍后才填字，不能在第一次读到空文本时
 * 就把它忽略掉。
 */
/**
 * 用户消息节点选取（2026-12-22 真实页面实测）：ChatGPT 新版把
 * data-conversation-role=user 落在 sr-only 无障碍标签上（innerText 只有
 * 「你说：」，不含消息文本），真实文本在兄弟节点 data-user-message-bubble=true
 * 里，两者同在 data-transcript-key 容器内。候选按新到旧排列，取**首个命中
 * 选择器**的节点集——避免 sr-only 标签与文本容器并存时同一消息被双计。
 * submit / prepare / confirm / poll 必须共用本函数，基线语义才一致。
 */
function __bpPickFirstUserList(cands) {
  for (var i = 0; i < cands.length; i++) {
    try {
      var nodes = document.querySelectorAll(cands[i])
      if (nodes.length > 0) return nodes
    } catch (e) {}
  }
  return []
}
var __BP_USER_SEEN_ATTR = 'data-bp-user-seen'
function __bpUserKey(node, keyAttrs) {
  for (var i = 0; i < keyAttrs.length; i++) {
    var v = node.getAttribute && node.getAttribute(keyAttrs[i])
    if (v) return keyAttrs[i] + ':' + v
  }
  return ''
}
function __bpUserTrackBegin(nodes, keyAttrs) {
  var st = { initialized: true, baseKeys: [], counted: [], seq: 0 }
  for (var i = 0; i < nodes.length; i++) {
    var k = __bpUserKey(nodes[i], keyAttrs)
    if (k) {
      if (st.baseKeys.indexOf(k) === -1) st.baseKeys.push(k)
    } else {
      try { nodes[i].setAttribute(__BP_USER_SEEN_ATTR, 'old') } catch (e) {}
    }
  }
  window.__bpUserTrack = st
  return { seq: 0, keys: st.baseKeys.length }
}
function __bpUserTrackScan(nodes, keyAttrs) {
  var st = window.__bpUserTrack
  if (!st || !st.initialized) {
    // 没有有效基线（页面刚加载 / 追踪状态丢失）：把当前全部节点视为基线，
    // 不产生 fresh、不推进 seq（绝不在没有基线时凭空认领新消息）。
    st = { initialized: true, baseKeys: [], counted: [], seq: 0 }
    for (var j = 0; j < nodes.length; j++) {
      var bk = __bpUserKey(nodes[j], keyAttrs)
      if (bk) {
        if (st.baseKeys.indexOf(bk) === -1) st.baseKeys.push(bk)
      } else {
        try { nodes[j].setAttribute(__BP_USER_SEEN_ATTR, 'old') } catch (e) {}
      }
    }
    window.__bpUserTrack = st
    var lastBase = nodes.length > 0 ? __bpText(nodes[nodes.length - 1]) : ''
    return { seq: 0, lastText: lastBase, fresh: [] }
  }
  var fresh = []
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i]
    var k = __bpUserKey(n, keyAttrs)
    var isNewSinceBaseline = false
    if (k) {
      isNewSinceBaseline = st.baseKeys.indexOf(k) === -1
      if (isNewSinceBaseline && st.counted.indexOf(k) === -1) {
        st.counted.push(k)
        st.seq += 1
      }
    } else {
      var mark = ''
      try { mark = n.getAttribute(__BP_USER_SEEN_ATTR) || '' } catch (e) {}
      if (mark !== 'old') {
        isNewSinceBaseline = true
        if (mark !== 'new') {
          try { n.setAttribute(__BP_USER_SEEN_ATTR, 'new') } catch (e) {}
          st.seq += 1
        }
      }
    }
    // 每次扫描重新读取当前文本：节点先空文本出现、400ms 后才填字时，后续
    // 扫描仍能看到它的文字并完成本轮归属匹配。
    if (isNewSinceBaseline) fresh.push(__bpText(n))
  }
  var last = nodes.length > 0 ? __bpText(nodes[nodes.length - 1]) : ''
  return { seq: st.seq, lastText: last, fresh: fresh }
}
function __bpTypeInto(el, text) {
  // 短路：输入框里已经是对目标文本（上一次主进程 insertText / 可信键盘写好的）时，
  // 直接算写入成功——不重写、不清空，交由调用方直接走发送。
  if (__bpWriteMatches(__bpInputText(el), text)) return true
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
  // 在部分编辑器上会被多写入字符。校验（逐行、能发现换行丢失）一致才算成功。
  // 若「DOM 写进了但框架状态没更新」（发送按钮不出现），主进程会用
  // 可信鼠标点击 + 可信键盘重写一次后重跑本脚本（见 types.ts）。
  try {
    el.focus()
    var sel2 = window.getSelection()
    var range2 = document.createRange()
    range2.selectNodeContents(el)
    range2.collapse(false)
    sel2.removeAllRanges()
    sel2.addRange(range2)
    if (document.execCommand('insertText', false, text)) {
      if (__bpWriteMatches(__bpInputText(el), text)) return true
    }
  } catch (e) {}
  // 路径 2：textContent + input（兜底——框架感知最弱，仅保底）。
  try {
    el.textContent = text
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
    return __bpWriteMatches(__bpInputText(el), text)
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
  /**
   * submitScript(prompt, opts)：opts.trustedTyped=true 表示当前编辑器内容
   * 已由主进程可信键盘写入并校验通过——等待按钮期间**不得再重写文本**
   * （问题3：旧唤醒重写会用 execCommand 覆盖掉逐行精确的多行内容）。
   */
  submitScript: (prompt: string, opts?: { trustedTyped?: boolean }) => string
  pollScript: () => string
  /** 聚焦目标输入框并设置 data-bp-focus-target 标记；返回输入框中心坐标。 */
  focusScript: () => string
  /**
   * 问题1：可信 Enter 兜底前的基线记录脚本——发送前统计回答基线、
   * 建立用户消息追踪（与 submitScript 用同一套 __bpUserTrackBegin），
   * 结果存 window.__bpSendBaseline 供 confirmSubmitScript 读取。
   */
  prepareSendScript?: () => string
  /**
   * 问题1：可信 Enter 已经发出后的**只确认**脚本——等待本轮用户消息节点
   * （节点身份 + 文本归属）出现；确认不了返回 submit_outcome_unknown；
   * 绝不点击也不再次发送。
   */
  confirmSubmitScript?: (prompt: string) => string
}): AIPlatformAdapter {
  const { id, displayName, allowedHosts, homeURL, probeScript, submitScript, pollScript, focusScript, prepareSendScript, confirmSubmitScript } = params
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
      // 问题5：已取消的信号直接返回——不执行任何页面脚本。否则取消标记会先被
      // 置为 true、紧接着又被初始化成 false，提交脚本照常执行、消息照样发出。
      if (signal?.isCancelled()) {
        return { ok: false, reason: 'cancelled_before_submit', baseline: 0, phase: 'cancelled' }
      }
      let off: (() => void) | undefined
      let abortRequested = false
      const pushAbort = () => {
        void page.executeJavaScript('window.__bpSubmitAbort = true; true').catch(() => undefined)
      }
      try {
        try {
          await page.executeJavaScript('window.__bpSubmitAbort = false; true')
        } catch (error) {
          // 标记都写不进去 = 页面已销毁 / 导航中：提交结果未知（发送动作无从谈起，
          // 但也不能假设安全），明确失败并停止当前 Relay，不自动重试。
          return submitOutcomeUnknown(String(error instanceof Error ? error.message : error))
        }
        // P0-2：初始化之后再注册取消监听（反之取消标记会被初始化覆盖）。
        // 页面脚本在自己内部的等待循环里轮询 window.__bpSubmitAbort（executeJavaScript
        // 启动的脚本不会因为主进程不再 await 而停下，必须由页面侧自查）。
        if (signal) {
          off = signal.onCancel(() => {
            abortRequested = true
            pushAbort()
          })
          // 初始化 await 期间发生的取消：补写标记并立刻退出（发送从未发生）。
          if (signal.isCancelled()) {
            abortRequested = true
            pushAbort()
            return { ok: false, reason: 'cancelled_before_submit', baseline: 0, phase: 'cancelled' }
          }
        }

        const runSubmitScript = async (trustedTyped = false): Promise<AISubmitResult> => {
          try {
            return (await page.executeJavaScript(submitScript(prompt, { trustedTyped }))) as AISubmitResult
          } catch (error) {
            // executeJavaScript 级异常（页面销毁 / 导航 / 渲染进程崩溃）：无法知道
            // 发送动作是否已经发生——按结果未知处理，绝不默认「没发出去」而重发。
            return submitOutcomeUnknown(String(error instanceof Error ? error.message : error))
          }
        }

        const first = await runSubmitScript()
        console.error('[adapter] submit first: ok=', first.ok, 'phase=', String((first as { phase?: string }).phase ?? ''), 'reason=', String(first.reason).slice(0, 140))
        if (first.ok) return first
        // P0-1 状态机：只有「发送动作确实从未发生」的失败才允许自动兜底。
        // terminal（submit_outcome_unknown / cancelled_* / input_not_found / 未知）
        // 原样返回——performTurn 会停止当前 Relay，绝不触发第二次提交。
        const classified = classifySubmitFailure(first.reason)
        console.error('[adapter] submit first classified as', classified)
        if (classified === 'terminal') return first
        // 兜底前的最后一道取消检查：此刻发送从未发生，取消即安全退出。
        if (abortRequested || signal?.isCancelled()) {
          return { ok: false, reason: 'cancelled_before_submit', baseline: first.baseline, phase: 'cancelled' }
        }
        // 可信键盘兜底：ProseMirror 对不可信合成事件与部分程序化写入
        // 可能「DOM 变了但框架状态没更新」（输入框有文本、发送按钮不出现）。
        try {
          console.error('[adapter] keyboard fallback begins, first reason=', String(first.reason).slice(0, 80))
          // 聚焦与清空的正确顺序（2026-12-22 真实 Claude 页面 CDP 实验确立）：
          // 程序化鼠标点击（mouseDown/Up 命中编辑器中心）**不能**聚焦
          // contenteditable（activeElement 停在 BODY）；脚本 el.focus() 有效；
          // 聚焦后一次真实键盘输入让 PM 把 DOM 重绘到 doc 状态（孤儿文本清除），
          // 之后 Ctrl+A + Backspace 才能真正清空。focusScript 负责给目标打标记
          // 并确认存在，实际聚焦由清空循环里的 FOCUS_TARGET_SCRIPT 完成。
          const target = (await page.executeJavaScript(focusScript())) as { x: number; y: number } | null
          console.error('[adapter] keyboard fallback focus target=', JSON.stringify(target))
          if (!target) return first
          page.focus()
          await new Promise((r) => setTimeout(r, 150))
          const selectAllModifiers = selectAllModifiersFor(process.platform)
          // —— 清空（校验 + 有界重试）——
          // 2026-12-22 真实故障（editor holds 4286 chars, expected 2054）：PM
          // 框架无感知时，第一次写入的 DOM 孤儿文本对 Ctrl+A/Backspace「不可见」
          // （PM 内部 doc 为空，删除作用在空内容上），旧文本残留 + 逐字符输入
          // 叠加翻倍。因此清空后**必须校验清空结果**，不干净就有界重试；3 轮
          // 仍不干净立即报错——绝不带残留叠加输入。
          const CLEAR_ATTEMPTS = 3
          let cleared = false
          for (let attempt = 0; attempt < CLEAR_ATTEMPTS && !cleared; attempt++) {
            // 步骤 1：脚本聚焦标记编辑器——聚焦后可信键盘事件才路由到编辑器
            // （实测鼠标点击聚焦无效）。
            try {
              await page.executeJavaScript(FOCUS_TARGET_SCRIPT)
            } catch {
              // 标记缺失等异常：组合键路径仍会尝试。
            }
            // 步骤 2：触发字符（真实键盘输入）。PM 在「doc 与 DOM 不一致」（孤儿
            // 文本）状态下，一次真实键盘输入会让 PM 把 DOM 重绘到 doc 状态——
            // 孤儿文本随之清除，之后的全选删除才能生效。
            page.sendInputEvent({ type: 'char', keyCode: ' ' })
            await new Promise((r) => setTimeout(r, 150))
            // 步骤 3：全选 + 删除。平台组合键（macOS Cmd+A 是菜单快捷键，
            // 程序化事件到不了原生菜单；Windows/Linux 由渲染进程处理）+
            // webContents selectAll() 幂等兜底。
            page.sendInputEvent({ type: 'keyDown', keyCode: 'a', modifiers: selectAllModifiers })
            page.sendInputEvent({ type: 'keyUp', keyCode: 'a', modifiers: selectAllModifiers })
            try {
              page.selectAll()
            } catch {
              // 个别环境无 selectAll（测试替身）：组合键仍已尝试。
            }
            await new Promise((r) => setTimeout(r, 80))
            page.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
            page.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
            await new Promise((r) => setTimeout(r, 120))
            // 步骤 4：校验清空结果（忽略纯空白）。
            const checkRaw = (await page.executeJavaScript(CLEAR_EDITOR_SCRIPT)) as string
            const check = JSON.parse(checkRaw) as { text?: string }
            cleared = (check.text ?? '').replace(/\s/g, '') === ''
            console.error('[adapter] clear attempt', attempt + 1, 'cleared=', cleared, 'editor len=', String(check.text ?? '').length)
          }
          if (!cleared) {
            const stillRaw = (await page.executeJavaScript(VERIFY_EDITOR_SCRIPT)) as string
            const still = JSON.parse(stillRaw) as { text?: string }
            console.error('[adapter] keyboard fallback: clear failed after', CLEAR_ATTEMPTS, 'attempts, editor holds', String(still.text ?? '').length, 'chars')
            return {
              ok: false,
              baseline: first.baseline,
              phase: 'write',
              reason: `input_write_failed (keyboard fallback could not clear the editor after ${CLEAR_ATTEMPTS} attempts; editor still holds ${String(still.text ?? '').length} chars — not typing over stale content)`
            }
          }
          for (const event of buildKeyboardInputEvents(prompt)) {
            page.sendInputEvent(event as unknown as Electron.KeyboardInputEvent)
          }
          // PM 的 DOM→state 同步是异步批处理：给足 flush 时间再校验。
          await new Promise((r) => setTimeout(r, 800))
          // 写入验证（问题3）：读取**被聚焦/输入的那个编辑器**（标记元素），
          // 逐行比较——换行丢失一定能发现；绝不因为输入失败进入第二次提交。
          const verifyRaw = (await page.executeJavaScript(VERIFY_EDITOR_SCRIPT)) as string
          const verify = JSON.parse(verifyRaw) as { text?: string }
          if (!textMatchesForWrite(verify.text ?? '', prompt)) {
            console.error('[adapter] keyboard fallback: verify failed, editor holds', String(verify.text ?? '').length, 'chars, expected', prompt.length)
            return {
              ok: false,
              reason: `input_write_failed (keyboard fallback verification failed: editor holds ${String(verify.text ?? '').length} chars, expected ${prompt.length})`,
              baseline: first.baseline,
              phase: 'write'
            }
          }
          console.error('[adapter] keyboard fallback: cleared and typed', prompt.length, 'chars, verify ok')
        } catch (error) {
          console.error('[adapter] keyboard fallback threw', String(error instanceof Error ? error.message : error))
          return first
        }
        // 兜底写入与校验均已通过；发送前最后一道取消检查。
        if (abortRequested || signal?.isCancelled()) {
          return { ok: false, reason: 'cancelled_before_submit', baseline: first.baseline, phase: 'cancelled' }
        }
        // 第二次提交脚本：写入短路（文本已是目标，且 trustedTyped 禁止唤醒重写
        // 覆盖可信键盘写入的逐行内容）→ 校验 → 等待按钮 → 点击 → 确认。
        // 无论第二次结果如何都不再有第三次自动尝试——一轮最多一次自动兜底。
        const second = await runSubmitScript(true)
        console.error('[adapter] submit second(trustedTyped): ok=', second.ok, 'phase=', String((second as { phase?: string }).phase ?? ''), 'reason=', String(second.reason).slice(0, 120))
        if (second.ok) return second
        // 问题1：兜底写入并校验通过，但发送按钮仍不可用（phase send = 发送动作从未
        // 发生）→ 检查取消 → 记录基线 → 用 sendInputEvent 发**一次**可信 Enter →
        // 之后只做确认；确认不了就返回 submit_outcome_unknown，绝不再次发送。
        if (
          classifySubmitFailure(second.reason) === 'retry_send' &&
          prepareSendScript &&
          confirmSubmitScript
        ) {
          if (abortRequested || signal?.isCancelled()) {
            return { ok: false, reason: 'cancelled_before_submit', baseline: second.baseline, phase: 'cancelled' }
          }
          try {
            await page.executeJavaScript(prepareSendScript())
            console.error('[adapter] trusted enter: baseline prepared')
          } catch (error) {
            return submitOutcomeUnknown(String(error instanceof Error ? error.message : error))
          }
          // 基线记录后、真正按下 Enter 之前的最后一道取消检查。
          if (abortRequested || signal?.isCancelled()) {
            return { ok: false, reason: 'cancelled_before_submit', baseline: second.baseline, phase: 'cancelled' }
          }
          // 问题2：按可信 Enter 前再预检——焦点必须仍在目标输入框、内容仍与
          // prompt 一致；否则不发送（发送动作从未发生 → phase 'send' 明确失败，
          // 绝不把 Enter 发给别的元素、也绝不发出被改动过的内容）。
          try {
            const preRaw = (await page.executeJavaScript(TRUSTED_ENTER_PRECHECK_SCRIPT)) as string
            const pre = JSON.parse(preRaw) as { focused?: boolean; text?: string }
            if (!pre.focused) {
              return {
                ok: false,
                reason: 'trusted_enter_precheck_failed (focus is no longer on the target editor; trusted Enter was not sent)',
                baseline: second.baseline,
                phase: 'send'
              }
            }
            if (!textMatchesForWrite(pre.text ?? '', prompt)) {
              return {
                ok: false,
                reason: 'trusted_enter_precheck_failed (editor content no longer matches the prompt; trusted Enter was not sent)',
                baseline: second.baseline,
                phase: 'send'
              }
            }
          } catch (error) {
            return {
              ok: false,
              reason: `trusted_enter_precheck_failed (${String(error instanceof Error ? error.message : error)}; trusted Enter was not sent)`,
              baseline: second.baseline,
              phase: 'send'
            }
          }
          // 预检期间用户可能点停止：按下 Enter 前再查一次取消。
          if (abortRequested || signal?.isCancelled()) {
            return { ok: false, reason: 'cancelled_before_submit', baseline: second.baseline, phase: 'cancelled' }
          }
          console.error('[adapter] trusted enter: precheck passed, sending Enter')
          // 发送动作：只发一次可信 Enter（keyDown + keyUp；实测不会向
          // contenteditable 插入换行，只触发页面的 Enter 发送处理器）。
          page.focus()
          page.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
          page.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
          // 之后只做确认（只读，不再点击/不再输入）。
          try {
            const confirmed = (await page.executeJavaScript(confirmSubmitScript(prompt))) as AISubmitResult
            console.error('[adapter] trusted enter confirm: ok=', confirmed.ok, 'reason=', String(confirmed.reason).slice(0, 120))
            return confirmed
          } catch (error) {
            return submitOutcomeUnknown(String(error instanceof Error ? error.message : error))
          }
        }
        return second
      } finally {
        // P0-2 清理：注销取消监听并移除页面侧标记（取消标记 + 焦点目标标记）。
        off?.()
        void page.executeJavaScript(SUBMIT_CLEANUP_SCRIPT).catch(() => undefined)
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
