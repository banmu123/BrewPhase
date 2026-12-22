import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electronLauncher, type ElectronApplication } from '@playwright/test'
import type { AIWebCardContext } from '../../../src/main/ai-chat/adapters/types'

/**
 * Adapter 真实 DOM 测试底座（Vitest 侧）。
 *
 * 启动一个最小 Electron 应用（support/adapter-harness/main.cjs）承载本地
 * HTML 场景页，并把生产代码使用的 `Electron.WebContents` 通道桥接到该窗口：
 * - `executeJavaScript(script)`：在真实 Chromium 页面里执行**真实 adapter 脚本**；
 * - `sendInputEvent(event)`：经主进程 webContents.sendInputEvent 发**真实**输入事件；
 * - `focus()`：聚焦窗口与 WebContents。
 *
 * 与 mock WebContents 单测的分工：mock 测主进程编排分支与事件序列；这里验证
 * 脚本在真实 DOM / 真实输入管线下的行为（换行、虚拟列表、真实 Enter 键）。
 */

const HERE = dirname(fileURLToPath(import.meta.url))

export type AdapterHarness = {
  /** 打开一个场景页并返回生产形状的 AIWebCardContext（webContents 为真实桥接）。 */
  openPage: (html: string, url?: string) => Promise<{
    context: AIWebCardContext
    /** 在页面里求值（读 window.__sends 等测试现场数据）。 */
    evaluate: <T>(script: string) => Promise<T>
  }>
  close: () => Promise<void>
}

export async function startAdapterHarness(): Promise<AdapterHarness> {
  const pages = new Map<string, string>()
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0]
    const html = pages.get(path)
    if (!html) {
      response.writeHead(404)
      response.end('not found')
      return
    }
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(html)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  let seq = 0

  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'ELECTRON_RUN_AS_NODE') env[key] = value
  }
  const app: ElectronApplication = await electronLauncher.launch({
    args: [join(HERE, 'adapter-harness', 'main.cjs'), '--no-sandbox', '--disable-gpu'],
    env
  })
  // 等主进程创建窗口（launch 返回时 app.whenReady 可能尚未执行完）。
  await app.firstWindow({ timeout: 15_000 })

  // 所有对 WebContents 的调用串行排队，保证「事件发出 → 脚本执行」的先后顺序
  // 与生产一致（sendInputEvent 在 adapter 里是同步调用，这里批量冲刷）。
  let queue: Promise<unknown> = Promise.resolve()
  let pendingInputs: Array<Record<string, unknown>> = []

  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const next = queue.then(job, job)
    queue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  function flushInputs(): Promise<void> {
    if (pendingInputs.length === 0) return Promise.resolve()
    const batch = pendingInputs
    pendingInputs = []
    return app.evaluate(({ BrowserWindow }, events) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents
      for (const event of events) wc.sendInputEvent(event as never)
      return null
    }, batch) as unknown as Promise<void>
  }

  const harness: AdapterHarness = {
    async openPage(html, url = 'https://chatgpt.com/') {
      seq += 1
      const path = `/scenario-${seq}`
      pages.set(path, html)
      await app.evaluate(async ({ BrowserWindow }, target) => {
        const win = BrowserWindow.getAllWindows()[0]
        win.focus()
        await win.webContents.loadURL(target)
        win.webContents.focus()
        return null
      }, `http://127.0.0.1:${port}${path}`)
      // 等一帧，确保页面脚本与焦点就绪。
      await new Promise((r) => setTimeout(r, 120))
      const evaluate = <T>(script: string): Promise<T> =>
        enqueue(async () => {
          await flushInputs()
          return (await app.evaluate(({ BrowserWindow }, s) => {
            return BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(s as string)
          }, script)) as T
        })
      const webContents = {
        focus: () => {
          void enqueue(async () => {
            await app.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0]
              win.focus()
              win.webContents.focus()
              return null
            })
          })
        },
        sendInputEvent: (event: Record<string, unknown>) => {
          pendingInputs.push(event)
        },
        selectAll: () => {
          void enqueue(async () => {
            await flushInputs()
            await app.evaluate(({ BrowserWindow }) => {
              BrowserWindow.getAllWindows()[0].webContents.selectAll()
              return null
            })
          })
        },
        executeJavaScript: (script: string) => evaluate(script)
      } as unknown as Electron.WebContents
      return {
        context: { tabId: `harness-${seq}`, webContents, url, title: 'harness' },
        evaluate
      }
    },
    async close() {
      await app.close().catch(() => undefined)
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
  return harness
}

/** 让 vitest 进程在 Electron 里等真实渲染管线完成（输入事件是异步落到 DOM 的）。 */
export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
