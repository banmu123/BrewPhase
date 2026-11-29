// 一次性复验：在真实渲染页里注入 wrapper iframe，确认
// ① meta CSP frame-src 放行回环（iframe 真的导航到 127.0.0.1 端口）
// ② will-frame-navigate 守卫放行 youtube-nocookie 子框架
const { chromium } = require('@playwright/test')

async function main() {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222')
  const ctx = browser.contexts()[0]
  const page = ctx.pages().find((p) => /index\.html|localhost|127\.0\.0\.1/.test(p.url())) || ctx.pages()[0]
  if (!page) throw new Error('no page')

  const origin = await page.evaluate(async () => JSON.stringify((await window.brewphase.app.info()).embedHostOrigin))
  const o = JSON.parse(origin)
  console.log('embedHostOrigin:', o)

  const target = o + '/youtube/dQw4w9WgXcQ'
  await page.evaluate((src) => {
    const f = document.createElement('iframe')
    f.id = 'e2e-frame-probe'
    f.src = src
    f.style.cssText = 'width:480px;height:270px'
    document.body.appendChild(f)
  }, target)
  await page.waitForTimeout(5000)

  const frames = page.frames().map((f) => f.url())
  console.log('FRAMES:')
  for (const u of frames) console.log('  -', u)

  const hasWrapper = frames.some((u) => u.startsWith(o + '/youtube/'))
  const hasNocookie = frames.some((u) => /youtube-nocookie\.com\/embed\//.test(u))
  console.log('wrapper frame navigated:', hasWrapper, '| nocookie child frame:', hasNocookie)

  await browser.close()
  if (!hasWrapper || !hasNocookie) {
    console.log('FRAME_CHECK_FAIL')
    process.exit(1)
  }
  console.log('FRAME_CHECK_OK')
  process.exit(0)
}

main().catch((e) => {
  console.error('FRAME_CHECK_ERR', e.message)
  process.exit(1)
})
