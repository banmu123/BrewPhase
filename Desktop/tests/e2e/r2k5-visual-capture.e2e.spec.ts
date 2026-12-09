import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { pinLocale } from './locale'

/**
 * R2K5 视觉截图取证（本地测试数据，无真实账户 / Token / 业务记录）。
 * 只覆盖可由 state.json 确定性构造的 4 种状态；pending 与「已连接」需要
 * 真实主进程设备凭据，不能伪造，故不在本文件中生成。
 */
const OUT = join(process.cwd(), 'docs/remote-mcp/r2k5/screenshots')

const STATES = [
  { name: 'signed-out', pauseReasons: [] as string[], autoConnect: false },
  { name: 'user-pause', pauseReasons: ['user'], autoConnect: true },
  { name: 'session-pause', pauseReasons: ['session'], autoConnect: true },
  { name: 'security-block', pauseReasons: ['security'], autoConnect: true }
] as const

test('R2K5 截图矩阵：4 状态 × 明/暗 × 中/英 × 宽/窄', async () => {
  test.setTimeout(180_000)
  mkdirSync(OUT, { recursive: true })

  for (const state of STATES) {
    const userData = mkdtempSync(join(tmpdir(), 'brewphase-r2k5-shot-'))
    const remoteDir = join(userData, 'remote')
    mkdirSync(remoteDir, { recursive: true })
    writeFileSync(
      join(remoteDir, 'state.json'),
      JSON.stringify({
        version: 3,
        autoConnect: state.autoConnect,
        pauseReasons: state.pauseReasons,
        cloudOrigin: 'https://cloud.example.com'
      }),
      'utf8'
    )
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BREWPHASE_USER_DATA_DIR: userData,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1'
    }
    delete env.ELECTRON_RUN_AS_NODE
    const app = await electron.launch({ args: ['.', '--no-sandbox', '--disable-gpu'], env })
    try {
      const page = await app.firstWindow()
      for (const locale of ['zh-CN', 'en-US'] as const) {
        await pinLocale(page, locale)
        await page.getByRole('button', { name: locale === 'zh-CN' ? '设置' : 'Settings', exact: true }).click()
        await page
          .getByRole('button', {
            name: locale === 'zh-CN' ? '账户与连接' : 'Account & connections',
            exact: true
          })
          .click()
        await expect(page.locator('section.settings-subsection').first()).toBeVisible()

        for (const theme of ['light', 'dark'] as const) {
          await page.evaluate((value) => {
            document.documentElement.dataset.theme = value
          }, theme)
          for (const size of ['wide', 'narrow'] as const) {
            await page.setViewportSize(size === 'wide' ? { width: 1440, height: 900 } : { width: 900, height: 700 })
            await page
              .screenshot({ path: join(OUT, `${state.name}-${theme}-${locale}-${size}.png`) })
          }
        }
      }
    } finally {
      await app.close()
      rmSync(userData, { recursive: true, force: true })
    }
  }
})
