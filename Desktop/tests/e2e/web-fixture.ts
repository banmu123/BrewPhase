import { createServer } from 'node:http'
import type { Server } from 'node:http'

/**
 * 本地网页夹具。
 *
 * 为什么必须用本地服务：这一阶段的核心验收是「卡片显示真实网页截图」。
 * 用 chatgpt.com 之类的外网站会让测试依赖网络、登录与地区，失败原因无法
 * 归因；本地页面同样经过真实的 Chromium 导航、布局与绘制，截图链路一致。
 */

export type WebFixture = {
  url: (path: string) => string
  close: () => Promise<void>
}

/** AI 夹具：真实链路用的平台仿真页与宿主地址。 */
export type AIFixture = {
  /** 形如 `127.0.0.1:<port>`——BREWPHASE_AI_TEST_HOST 接缝要的就是这个。 */
  host: string
  /** 每次经真实 Adapter 写入并提交的 prompt（按平台），供交叉互答验收消息准确性。 */
  prompts: (platform: 'chatgpt' | 'claude') => string[]
  close: () => Promise<void>
}

const PAGE_STYLE = `
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,'Segoe UI',sans-serif;background:linear-gradient(135deg,#f6f1e7,#e8ddc9);color:#3d2b1f}
  main{padding:48px 56px}
  h1{font-size:54px;margin:0 0 10px;letter-spacing:-.02em}
  p{font-size:22px;color:#7a5c46;margin:0 0 8px}
  .swatches{display:flex;gap:12px;margin-top:28px}
  .swatches i{width:88px;height:88px;border-radius:14px;display:block}
`

export async function startWebFixture(): Promise<WebFixture> {
  const hits = new Map<string, number>()
  const server: Server = createServer((request, response) => {
    const path = request.url ?? '/'
    const seen = (hits.get(path) ?? 0) + 1
    hits.set(path, seen)
    if (path === '/slow') {
      setTimeout(() => {
        response.setHeader('content-type', 'text/html; charset=utf-8')
        response.end(render(path, seen))
      }, 2_500)
      return
    }
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(render(path, seen))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  return {
    url: (path: string) => `http://127.0.0.1:${port}${path}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
  }
}

function render(path: string, seen: number): string {
  const label = path.replace(/^\//, '') || 'home'
  return `<!doctype html><html><head><meta charset="utf-8">
<title>fixture ${label}</title>
<style>${PAGE_STYLE}</style></head>
<body><main>
  <h1>fixture ${label}</h1>
  <p>real chromium page · visit ${seen}</p>
  <div class="swatches">
    <i style="background:#6f7f5c"></i><i style="background:#b07a4a"></i>
    <i style="background:#3d2b1f"></i><i style="background:#d9c9ae"></i>
  </div>
</main>
<script>
  window.__born = performance.timeOrigin
  window.__path = ${JSON.stringify(path)}
  window.__ticks = 0
  setInterval(() => { window.__ticks++ }, 200)
</script></body></html>`
}

/* ============================================================
 * AI 平台夹具。
 *
 * 通过 BREWPHASE_AI_TEST_HOST 接缝，ChatGPT / Claude 的 Adapter 会在
 * 这两个页面上跑**真实的** probe → submit → poll 链路：
 * - DOM 结构按平台当前已知选择器仿真（#prompt-textarea / ProseMirror…）；
 * - 点发送后先显示「停止生成」按钮（生成中），随后追加一条助手消息；
 * - 助手消息带 Markdown（标题 + 列表），正文回显真实输入——证明
 *   文本确实经 Adapter 写进了编辑器，而不是页面自己编的数据；
 * - Claude 刻意慢 4 秒：验证「先完成者先显示」与取消同步。
 * ============================================================ */

const GPT_PAGE_SCRIPT_HEAD = `function __bpEscape(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
var __MODE = __BP_MODE__
// 用户消息渲染（2026-12-22 真实页面结构实测）：data-conversation-role=user 落在
// sr-only 无障碍标签（innerText 只有「你说：」，不含消息文本），真实文本在兄弟
// 节点 data-user-message-bubble=true 上，两者同在 transcript-key 容器内。
// Adapter 用 __bpPickFirstUserList 首选 bubble——fixture 完整仿真三层结构。
// 提升为全局：needs-keyboard 模式的 keydown 监听器也要用它渲染消息。
var __bpAppendUser = function (content) {
  var turn = document.createElement('div')
  turn.setAttribute('data-transcript-key', 'user-message-fx-' + Date.now() + '-' + Math.random().toString(36).slice(2))
  var sr = document.createElement('h4')
  sr.setAttribute('data-conversation-role', 'user')
  sr.className = 'sr-only'
  sr.innerText = '你说：'
  var bubble = document.createElement('div')
  bubble.setAttribute('data-user-message-bubble', 'true')
  bubble.innerText = content
  turn.appendChild(sr)
  turn.appendChild(bubble)
  document.body.appendChild(turn)
  return bubble
}
function __bpFixtureSend() {
  var input = document.getElementById('prompt-textarea')
  var text = (input.innerText || '').trim()
  window.__lastPrompt = text
  fetch('/__record?platform=chatgpt&text=' + encodeURIComponent(text))
  var appendUser = __bpAppendUser
  var appendStop = function () {
    var stop = document.createElement('button')
    stop.setAttribute('data-testid', 'stop-button')
    document.body.appendChild(stop)
    return stop
  }
  var appendAnswer = function () {
    var answer = document.createElement('div')
    // 2026-12 新版容器：data-message-author-role 已消失，adapter 用
    // data-turn-response="answer" + data-turn-key（虚拟列表下的稳定序号）；
    // 正文包在 markdown 容器里（验证正文提取路径）。
    answer.setAttribute('data-message-author-role', 'assistant')
    answer.setAttribute('data-turn-response', 'answer')
    answer.setAttribute('data-turn-key', 'fixture-gpt-' + Date.now() + '-' + Math.random().toString(36).slice(2))
    // 平台真实回答是富文本渲染：<br> 才能让 innerText 提取出换行
    // （textContent 里的 \\n 会被 white-space:normal 折叠成空格）。
    answer.innerHTML = '<div data-markdown-text-style="assistant-message">## GPT 观点<br><br>- 收到的问题：' + __bpEscape(text) + '<br>- 来自 GPT-FIXTURE 的并行回答</div>'
    document.body.appendChild(answer)
  }
  if (__MODE === 'submit-unknown') {
    // P0-1 仿真：send 已点击、输入框已清空，但用户消息节点**永远不出现**
    // → 提交结果未知。适配器必须只记录一次发送且绝不自动重发。
    input.textContent = ''
    return
  }
  if (__MODE === 'broken-user-text') {
    // 2026-12-22 真实故障仿真：发送后只渲染 sr-only 标签（transcript-key 容器
    // 内），消息文本容器（bubble）不出现——识别到的节点文本不含本轮 prompt，
    // 适配器必须报 submit_outcome_unknown 并中止，绝不盲目确认、绝不重发。
    input.textContent = ''
    var brokenTurn = document.createElement('div')
    brokenTurn.setAttribute('data-transcript-key', 'user-message-broken')
    var brokenSr = document.createElement('h4')
    brokenSr.setAttribute('data-conversation-role', 'user')
    brokenSr.innerText = '你说：'
    brokenTurn.appendChild(brokenSr)
    document.body.appendChild(brokenTurn)
    return
  }
  if (__MODE === 'late-user-node') {
    // P0-3 仿真：先清空输入框，本轮用户消息节点延迟 900ms 才出现
    // （真实页面「先清框、后异步渲染节点」），文本归属本轮 prompt。
    input.textContent = ''
    var lateStop = appendStop()
    setTimeout(function () { appendUser(text) }, 900)
    setTimeout(function () { lateStop.remove(); appendAnswer() }, 1200)
    return
  }
  // 默认与 manual-interject：提交确认信号（user 节点 + 清空输入框）。
  appendUser(text)
  input.textContent = ''
  var stop = appendStop()
  if (__MODE === 'manual-interject') {
    // P0-3 仿真：生成期间用户手动发送了一条新消息——文本与本轮系统
    // 提交完全无关。poll 端必须识别为手动插话并中止，不进下一轮。
    setTimeout(function () {
      appendUser('用户在生成期间手动敲入的插话')
    }, 800)
  }
  setTimeout(function () { stop.remove(); appendAnswer() }, 300)
}
var __sendBtn = document.querySelector('[data-testid="send-button"]')
if (__MODE === 'slow-send-button') {
  // P0-2 仿真：写入后发送按钮 4 秒后才出现（SPA 水合慢）——在等待窗口内
  // 点击停止，页面侧取消标记应让等待循环退出，绝不点击发送。
  __sendBtn.style.display = 'none'
  setTimeout(function () { __sendBtn.style.display = '' }, 4000)
}
if (__MODE === 'needs-keyboard') {
  // 键盘兜底全链路仿真：发送按钮**永不**出现 → 第一次 submit 必然
  // send_button_not_found → 主进程键盘兜底（清空校验 + 逐字符重打 + 写入校验）
  // → 第二次 submit 仍无按钮 → 主进程发一次可信 Enter（真实 keyDown 到达本页
  // 监听器）→ 本页用真实输入框内容渲染用户消息并清空 → confirm 通过。
  // 之后与默认路径一致：stop 按钮 + 300ms 后回答出现（否则 poll 永远等不到）。
  // 顺带验证清空校验：普通 div 上 execCommand/Ctrl+A/Backspace 均有效，
  // 清空循环应一次成功，编辑器内容恰为本轮 prompt（无叠加）。
  __sendBtn.style.display = 'none'
  document.addEventListener('keydown', function (e) {
    // Shift+Enter 是可信键盘写入的软换行（buildKeyboardInputEvents），不是发送——
    // 真实页面（PM）同样语义。只有无修饰键的裸 Enter 才触发发送。
    if (e.key !== 'Enter' || e.shiftKey) return
    var input = document.getElementById('prompt-textarea')
    var text = (input.innerText || '').trim()
    if (!text) return
    window.__enterSeen = true
    fetch('/__record?platform=chatgpt&text=' + encodeURIComponent(text))
    __bpAppendUser(text)
    input.textContent = ''
    var stop = document.createElement('button')
    stop.setAttribute('data-testid', 'stop-button')
    document.body.appendChild(stop)
    setTimeout(function () {
      stop.remove()
      var answer = document.createElement('div')
      answer.setAttribute('data-message-author-role', 'assistant')
      answer.setAttribute('data-turn-response', 'answer')
      answer.setAttribute('data-turn-key', 'fixture-gpt-' + Date.now() + '-' + Math.random().toString(36).slice(2))
      answer.innerHTML = '<div data-markdown-text-style="assistant-message">## GPT 观点<br><br>- 收到的问题：' + __bpEscape(text) + '<br>- 来自 GPT-FIXTURE 的并行回答</div>'
      document.body.appendChild(answer)
    }, 300)
  })
}
`

function renderGptPage(mode: string): string {
  const script = GPT_PAGE_SCRIPT_HEAD.replace('__BP_MODE__', JSON.stringify(mode))
  return `<!doctype html><html><head><meta charset="utf-8"><title>ChatGPT fixture</title></head>
<body>
<div id="prompt-textarea" contenteditable="true" style="width:480px;height:64px;border:1px solid #999"></div>
<button data-testid="send-button" onclick="__bpFixtureSend()">Send</button>
<script>
${script}
</script></body></html>`
}

const GPT_LOGIN_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>ChatGPT fixture · login</title></head>
<body>
<main>
  <h1>Sign in to ChatGPT fixture</h1>
  <a href="/auth/login">Log in</a>
</main>
</body></html>`

/**
 * Claude 夹具：模拟真实受控编辑器的异步发送按钮时序。
 *
 * 关键：发送按钮初始 disabled，输入内容后延迟 350ms 才变为可用；aria-label
 * 用中文（真实中文界面）。这样能抓住「写入后立即点击 disabled 按钮」的回归——
 * 旧实现同步点击、不判断 disabled，会误报 ok:true 却什么都没发出去。
 * 发送时追加 user-message 节点（提交确认信号）并清空编辑器，与真实 Claude 一致。
 *
 * mode=broken-answer：回答节点用陌生 class，验证「读取失败」被明确识别，
 * 而不是把历史回答当成新回答。
 */
const CLAUDE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Claude fixture</title></head>
<body>
<div id="stream" data-is-streaming="false">
  <div class="ProseMirror" contenteditable="true" style="width:480px;height:64px;border:1px solid #999"></div>
  <button aria-label="发送消息" data-testid="send-button" disabled onclick="__bpFixtureSend()">发送</button>
</div>
<script>
var __mode = ''
try { __mode = new URLSearchParams(location.search).get('mode') || '' } catch (e) {}
var __sendBtn = document.querySelector('[data-testid="send-button"]')
// 受控渲染仿真：输入内容后按钮延迟变为可用；清空后回到 disabled。
var __input = document.querySelector('.ProseMirror')
function __bpRefreshButton() {
  var has = (__input.innerText || '').trim().length > 0
  __sendBtn.disabled = !has
  __sendBtn.setAttribute('aria-disabled', has ? 'false' : 'true')
}
__input.addEventListener('input', function () {
  __bpRefreshButton()
  // 异步可用：真实 Claude 受控编辑器写入后按钮不是立刻就绪。
  __sendBtn.disabled = true
  __sendBtn.setAttribute('aria-disabled', 'true')
  setTimeout(__bpRefreshButton, 350)
})
__bpRefreshButton()
function __bpEscape(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
function __bpFixtureSend() {
  if (__sendBtn.disabled) return
  var text = (__input.innerText || '').trim()
  window.__lastPrompt = text
  fetch('/__record?platform=claude&text=' + encodeURIComponent(text))
  // 提交确认：用户消息节点出现 + 编辑器清空（真实 Claude 发送后即如此）。
  var userMsg = document.createElement('div')
  userMsg.setAttribute('data-testid', 'user-message')
  userMsg.innerText = text
  document.body.appendChild(userMsg)
  __input.textContent = ''
  __bpRefreshButton()
  var stream = document.getElementById('stream')
  stream.setAttribute('data-is-streaming', 'true')
  // 刻意比 ChatGPT 夹具慢得多：先完成者先显示、取消同步都要这个时间窗。
  setTimeout(function () {
    stream.removeAttribute('data-is-streaming')
    var answer = document.createElement('div')
    if (__mode === 'broken-answer') {
      answer.className = 'unexpected-answer-node'
    } else {
      answer.setAttribute('data-testid', 'assistant-message')
    }
    answer.innerHTML = '## Claude 观点<br><br>- 收到的问题：' + __bpEscape(text) + '<br>- 来自 CLAUDE-FIXTURE 的并行回答'
    document.body.appendChild(answer)
  }, 4000)
}
</script></body></html>`

export async function startAIFixture(): Promise<AIFixture> {
  const recorded = { chatgpt: [] as string[], claude: [] as string[] }
  const server: Server = createServer((request, response) => {
    const parsed = new URL(request.url ?? '/', 'http://fixture.local')
    const path = parsed.pathname
    const mode = parsed.searchParams.get('mode')
    if (path === '/__record') {
      const platform = parsed.searchParams.get('platform')
      const text = parsed.searchParams.get('text') ?? ''
      if (platform === 'chatgpt' || platform === 'claude') recorded[platform].push(text)
      response.writeHead(204)
      response.end()
      return
    }
    response.setHeader('content-type', 'text/html; charset=utf-8')
    if (path.startsWith('/chatgpt')) response.end(mode === 'login' ? GPT_LOGIN_PAGE : renderGptPage(mode ?? ''))
    else if (path.startsWith('/claude')) response.end(mode === 'login' ? GPT_LOGIN_PAGE : CLAUDE_PAGE)
    else response.end('<!doctype html><html><body><main>ai fixture root</main></body></html>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    host: `127.0.0.1:${port}`,
    prompts: (platform) => [...recorded[platform]],
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
  }
}
