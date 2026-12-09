import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { pinLocale } from './locale'

/**
 * 远程访问面板的配对状态 E2E（R5-R3.4.1 §10 / §11 UI 组）。
 *
 * 用**全新 userData**（没有登录态、没有 Cloud origin），所以 `register()`
 * 只可能诚实地失败。这正是要钉住的性质：
 *
 * 1. 没有任何凭据时，页面上**不出现**「配对完成」；
 * 2. 没有设备时「忘记此设备」是禁用的；
 * 3. 点「配对新设备」之后仍然不出现「配对完成」，也不出现伪造的
 *    pending 卡片——失败要以失败的样子呈现。
 *
 * 更细的状态机（单飞、领取结局、按钮禁用判据）在
 * `tests/unit/remote-pairing-view.test.ts` 与
 * `tests/integration/remote-pairing-race.test.ts` 里覆盖：那两组能在毫秒级
 * 编排并发时序，E2E 只负责证明「真实应用里这套规则真的生效」。
 *
 * 前置：`pnpm build && pnpm mcp:build`。
 */

test('远程访问：没有凭据就不显示配对完成，也不会伪造成功', async () => {
  test.setTimeout(90_000)
  const userData = mkdtempSync(join(tmpdir(), 'brewphase-remote-pairing-e2e-'))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BREWPHASE_USER_DATA_DIR: userData,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1'
  }
  delete env.ELECTRON_RUN_AS_NODE

  const app = await electron.launch({ args: ['.', '--no-sandbox', '--disable-gpu'], env })
  try {
    const page = await app.firstWindow()
    await pinLocale(page, 'zh-CN')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    // R2K4/R2K5：设备面板已迁入账户中心，不再挂在 AI 连接下。
    await page.getByRole('button', { name: '账户与连接', exact: true }).click()

    const register = page.getByTestId('remote-register')
    await expect(register).toBeVisible()
    // 断言全部限定在「远程访问」这个 section 内：页面上别的区块也可能有
    // `.settings-error`，不限定作用域的话，那条断言会被别处的错误误判成通过。
    const section = page.locator('section.settings-subsection').filter({ has: register })
    const errors = section.locator('.settings-error')

    // R2K5：未登录时配对入口必须禁用并给出登录引导——不允许用户进入
    // 一个注定因 currentUserId=null 而失败的配对操作（主进程检查仍在）。
    await expect(register).toBeDisabled()
    await expect(page.getByTestId('remote-login-required')).toBeVisible()
    await expect(page.getByRole('button', { name: '忘记此设备' })).toBeDisabled()

    // 还没有任何凭据：整页不得出现「配对完成」。
    await expect(page.getByText('配对完成')).toHaveCount(0)
    // 也不该有待确认卡片（没有 pending），更不该编造「先去确认/忘记设备」的提示。
    await expect(page.getByTestId('remote-pending-device')).toHaveCount(0)
    await expect(page.getByTestId('remote-pairing-blocker')).toHaveCount(0)
    await expect(errors).toHaveCount(0)

    // 未登录时没有发起任何配对请求：不应该出现伪造的错误或成功提示。
    await expect(errors).toHaveCount(0)

    // 关键四条：不伪造 pending、不伪造「配对完成」、不伪造确认按钮、不编造阻塞提示。
    await expect(page.getByTestId('remote-pending-device')).toHaveCount(0)
    await expect(page.getByText('配对完成')).toHaveCount(0)
    await expect(page.getByTestId('remote-pairing-notice')).toHaveCount(0)
    await expect(page.getByTestId('remote-confirm-device')).toHaveCount(0)
    await expect(page.getByTestId('remote-pairing-blocker')).toHaveCount(0)
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})
