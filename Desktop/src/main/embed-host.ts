import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { YOUTUBE_VIDEO_ID } from '../shared/link-embed'

/**
 * 内嵌播放器的**回环包装页主机**（YouTube 错误 153）。
 *
 * 背景（2026 年起 YouTube 收紧嵌入策略）：打包版桌面应用的渲染进程是
 * `file://` 页面，origin 为 null——YouTube 要求嵌入它的页面有 http(s) origin，
 * 且与播放器 URL 的 `origin` 参数匹配，否则直接报
 * 「视频播放器配置错误（153）」。Referer 注入在现代 Electron 上不可行
 * （webRequest 对 Referer 的改写被静默丢弃，electron/electron#21374）。
 *
 * 方案：主进程在 **127.0.0.1 随机端口** 上起一台极小 HTTP 主机，为每个视频
 * 提供一张包装页（iframe 指向 youtube-nocookie 并带 `origin` 参数）。渲染
 * 进程仍然留在 file://——它的 origin、localStorage、设置、后端连接统统
 * 不动，只有这张包装页获得 http origin。
 *
 * 收口（与正式发版安全审计同一条标准）：
 * - 只回答 `/youtube/<videoId>` 一种路径，videoId 过 11 位 base64url 白名单；
 * - 只接受数值型 `start` 参数，非数字直接丢弃；
 * - **只响应 Host 头等于自身 origin 的请求**——别的页面就算通过 DNS
 *   rebinding 把域名指到这个端口，也拿不到任何东西；
 * - 响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`，
 *   以及一条**只放行 YouTube 播放器**的 CSP：
 *   `default-src 'none'; frame-src https://www.youtube-nocookie.com; style-src 'unsafe-inline'`。
 */

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  // 不能是 no-referrer——YouTube 校验「嵌入页 origin」用的
  // 就是这个请求里的 Referer；no-referrer 让播放器请求裸奔，黑屏拒播
  // （silent fail）。strict-origin-when-cross-origin 跨域恰好发 origin，
  // 与播放器 URL 的 origin 参数互相印证。
  'Referrer-Policy': 'strict-origin-when-cross-origin'
} as const

const WRAPPER_CSP = "default-src 'none'; frame-src https://www.youtube-nocookie.com; style-src 'unsafe-inline'"

/**
 * 测试缝隙：允许注入 `createServer`。
 *
 * 生产环境永远走 `node:http` 的默认实现；注入只用于**确定性地**制造
 * 「listen 之前 / 之后发生 error」这类在真实内核上无法稳定复现的时序
 * （Phase 4.2-R2C：启动期 error 曾让 Promise 永久 pending，进而卡死 bootstrap）。
 */
export type EmbedHostDeps = {
  createServer?: typeof createServer
}

/** `stop()` 取消了尚未落定的启动时，reject 出来的错误码。 */
export const EMBED_HOST_CANCELLED = 'EMBED_HOST_CANCELLED'

function cancelledError(): Error {
  return Object.assign(new Error('embed host start cancelled by stop()'), {
    code: EMBED_HOST_CANCELLED
  })
}

export class EmbedHost {
  private server: Server | null = null
  private port: number | null = null
  /** 进行中的启动（并发 start 复用同一个 Promise，避免重复 listen 泄漏 server）。 */
  private starting: Promise<string> | null = null
  /**
   * 进行中启动的**取消入口**：`stop()` 在 listening 回调之前被调用时用它
   * 关掉那台还没进入 `this.server` 的 Server，并让 Promise 以
   * `EMBED_HOST_CANCELLED` reject（永不 pending、永不泄漏）。
   */
  private abortPending: ((reason: Error) => void) | null = null

  constructor(private readonly deps: EmbedHostDeps = {}) {}

  /** 启动（幂等）：绑定 127.0.0.1:0（内核分配端口），返回包装页 origin。 */
  start(): Promise<string> {
    if (this.server && this.port) return Promise.resolve(`http://127.0.0.1:${this.port}`)
    if (this.starting) return this.starting
    const starting = this.startOnce()
    this.starting = starting
    // 落定后即清掉引用：失败要能重试，成功由 server/port 承接。
    const clear = (): void => {
      if (this.starting === starting) this.starting = null
    }
    starting.then(clear, clear)
    return starting
  }

  private startOnce(): Promise<string> {
    const makeServer = this.deps.createServer ?? createServer
    return new Promise((resolve, reject) => {
      /**
       * 启动是否已落定（resolve 或 reject 过）。
       *
       * 这是本类的**关键状态**：`this.server` 只有 listen 成功后才赋值，
       * 所以不能再用 `this.server !== server` 判断「这是不是当前这台」——
       * listen 之前的 error 会被那个判断当成「历史 server 的事件」直接丢掉，
       * Promise 永远 pending，`index.ts` 里 await 它的 bootstrap 就卡死。
       */
      let settled = false
      /** 这台 Server 是否已被关过（close 只做一次，避免重复 close 的回调竞争）。 */
      let closed = false
      const server = makeServer((request, response) => {
        void this.handle(request, response)
      })

      const closeServer = (): void => {
        if (closed) return
        closed = true
        try {
          server.close()
        } catch {
          /* 关闭失败不影响落定结果 */
        }
      }

      /** 落定**且只落定一次**；同时清掉取消入口。 */
      const settle = (fn: () => void): void => {
        if (settled) return
        settled = true
        this.abortPending = null
        fn()
      }

      const onError = (error: Error): void => {
        // 只有「当前这台」才清状态：历史 server 的延迟事件不能污染新 server。
        if (this.server === server) {
          this.server = null
          this.port = null
        }
        if (settled) return
        settle(() => reject(error))
        closeServer()
      }

      // 取消入口：listen 之前 stop() 也能关掉这台 Server 并落定 Promise。
      this.abortPending = (reason: Error): void => {
        if (settled) return
        settle(() => reject(reason))
        closeServer()
        if (this.server === server) {
          this.server = null
          this.port = null
        }
      }

      server.on('error', onError)
      server.listen(0, '127.0.0.1', () => {
        if (settled) {
          // 已经因 error / stop 落定：晚到的 listening 回调不能再把状态写成「已启动」。
          closeServer()
          return
        }
        const address = server.address()
        const port = typeof address === 'object' && address ? address.port : 0
        if (!port) {
          settle(() => reject(new Error('embed host 分配端口失败')))
          closeServer()
          return
        }
        settle(() => {
          this.server = server
          this.port = port
          resolve(`http://127.0.0.1:${port}`)
        })
      })
    })
  }

  /**
   * 停止。
   *
   * - 启动已成功：关闭当前 Server、清空 origin；
   * - 启动**尚未落定**：本次启动被取消——关掉那台还没登记的 Server，Promise 以
   *   `code = EMBED_HOST_CANCELLED` reject（不伪装成网络错误），`starting` 同步清空，
   *   因此紧接着再 `start()` 会创建**新的** Server 而不是复用已取消的 Promise；
   * - 幂等：连续调用不产生额外副作用。
   */
  stop(): void {
    const abort = this.abortPending
    if (abort) {
      this.abortPending = null
      // 同步清空，允许 stop() 之后立即重新 start()。
      this.starting = null
      abort(cancelledError())
      return
    }
    this.server?.close()
    this.server = null
    this.port = null
  }

  /**
   * 当前可用的包装页 origin；**未就绪（start 未完成或已 stop）返回 null**。
   * 返回伪 origin（如 `127.0.0.1:0`）会让渲染端把它固化进 iframe src、
   * CSP 白名单永远对不上号（desktop-v0.2.4 之前 YouTube 内嵌灰屏的根因
   * 就是启动快照拿到了 `:0`）——宁可 null 让调用方走「未运行」回退。
   */
  origin(): string | null {
    if (this.port === null || this.server === null) return null
    return `http://127.0.0.1:${this.port}`
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const send = (status: number, body: string, extraHeaders: Record<string, string> = {}): void => {
      response.writeHead(status, {
        ...NO_STORE_HEADERS,
        ...extraHeaders,
        'Content-Type': 'text/html; charset=utf-8'
      })
      response.end(body)
    }
    try {
      // server 活着才有请求；stop 之后 origin 为 null，直接断开即可。
      const currentOrigin = this.origin()
      if (!currentOrigin) return
      const url = new URL(request.url ?? '/', currentOrigin)
      // DNS rebinding 防御：只认自己的 Host。
      const host = (request.headers.host ?? '').toLowerCase()
      if (host !== `127.0.0.1:${this.port}`) {
        send(403, 'forbidden')
        return
      }
      if (request.method !== 'GET') {
        send(405, 'method not allowed')
        return
      }
      // `/youtube`（无 ID）与其它路径一样 404；只有 `/youtube/<id>` 有意义。
      if (url.pathname !== '/youtube/' && !url.pathname.startsWith('/youtube/')) {
        send(404, 'not found', { 'Content-Security-Policy': WRAPPER_CSP })
        return
      }
      const videoId = decodeURIComponent(url.pathname.slice('/youtube/'.length))
      if (!YOUTUBE_VIDEO_ID.test(videoId)) {
        send(400, 'bad video id', { 'Content-Security-Policy': WRAPPER_CSP })
        return
      }
      // 只透传数值型 start（断点续播；非数字一律丢弃）。
      const startRaw = url.searchParams.get('start') ?? ''
      const start = /^\d{1,6}$/.test(startRaw) ? `&start=${startRaw}` : ''
      const selfOrigin = currentOrigin
      const playerUrl =
        `https://www.youtube-nocookie.com/embed/${videoId}?rel=0&playsinline=1` +
        `&origin=${encodeURIComponent(selfOrigin)}${start}`
      const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>BrewPhase</title>
<style>html,body{margin:0;padding:0;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style>
</head>
<body>
<iframe src="${playerUrl}"
  title="YouTube player"
  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
  allowfullscreen></iframe>
</body>
</html>`
      send(200, html, { 'Content-Security-Policy': WRAPPER_CSP })
    } catch {
      try {
        send(500, 'error')
      } catch {
        // socket 已断
      }
    }
  }
}
