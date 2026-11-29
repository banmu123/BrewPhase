// E2E：验证 preview/打包运行形态下 embed host origin 已就绪且 wrapper 可用。
// 用 Playwright connectOverCDP 连 --remote-debugging-port=9222，读主窗渲染端的
// app.info()，再直接请求 wrapper URL 断言 200 + nocookie iframe + origin 参数。
const { chromium } = require('@playwright/test')

async function main() {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222')
  const ctx = browser.contexts()[0]
  if (!ctx) throw new Error('no browser context over CDP')
  const page = ctx.pages().find((p) => /index\.html|localhost|127\.0\.0\.1/.test(p.url())) || ctx.pages()[0]
  if (!page) throw new Error('no page: ' + ctx.pages().map((p) => p.url()).join(', '))
  console.log('PAGE:', page.url())

  let info = null
  for (let i = 0; i < 30; i++) {
    const value = await page.evaluate(async () => {
      if (!window.brewphase || !window.brewphase.app) return 'not-ready'
      try { return JSON.stringify(await window.brewphase.app.info()) } catch (e) { return 'ERR:' + e.message }
    })
    if (typeof value === 'string' && value !== 'not-ready' && !value.startsWith('ERR:')) {
      info = JSON.parse(value)
      break
    }
    if (typeof value === 'string' && value.startsWith('ERR:')) console.log('info retry:', value)
    await new Promise((r) => setTimeout(r, 500))
  }
  if (!info) throw new Error('app.info() never became available')
  console.log('INFO.embedHostOrigin:', info.embedHostOrigin)

  const origin = info.embedHostOrigin
  if (!origin || origin.includes(':0')) throw new Error('BAD embedHostOrigin: ' + origin)

  const u = new URL(origin + '/youtube/dQw4w9WgXcQ')
  const resp = await fetch(u)
  const body = await resp.text()
  const okIframe = body.includes('youtube-nocookie.com/embed/dQw4w9WgXcQ')
  const okOriginParam = body.includes('origin=' + encodeURIComponent(origin))
  console.log('WRAPPER status:', resp.status, '| nocookie iframe:', okIframe, '| origin param:', okOriginParam)
  if (resp.status !== 200 || !okIframe || !okOriginParam) throw new Error('wrapper verification failed')
  console.log('E2E_OK')
  await browser.close()
  process.exit(0)
}

main().catch((e) => { console.error('E2E_FAIL', e.message); process.exit(1) })
