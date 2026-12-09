import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { pinLocale } from './locale'

/**
 * Phase 2.1 安全面板 E2E：入口隐藏期间，「已开启」的远程访问必须找得到
 * 关闭入口。
 *
 * 这组用例**刻意不受** `REMOTE_ACCESS_VISIBLE` gate——它钉的恰恰是隐藏
 * 策略下的保底行为。完整面板的配对流程见 remote-pairing.e2e.spec.ts
 * （那里按 flag 跳过，放开后自动恢复）。
 *
 * 预置方式：只写 `<userData>/remote/state.json`（enabled=true），**不写**
 * device.json——没有设备凭据，主进程不会建立任何 socket（身份门禁
 * `no_credentials` → idle），但 `status().enabled` 为 true，安全面板必须
 * 出现且关闭按钮可用。
 *
 * 前置：`pnpm build && pnpm mcp:build`。
 */

function launchEnv(userData: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BREWPHASE_USER_DATA_DIR: userData,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1'
  }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

async function openMcpSettings(
  page: Awaited<ReturnType<ReturnType<typeof electron.launch>['firstWindow']>>
): Promise<void> {
  await pinLocale(page, 'zh-CN')
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: 'AI 连接', exact: true }).click()
}

test('安全面板：入口隐藏时，已开启的远程访问仍能从 UI 找到并关闭', async () => {
  test.setTimeout(90_000)
  const userData = mkdtempSync(join(tmpdir(), 'brewphase-remote-safety-e2e-'))
  const remoteDir = join(userData, 'remote')
  mkdirSync(remoteDir, { recursive: true })
  writeFileSync(
    join(remoteDir, 'state.json'),
    JSON.stringify({ version: 3, autoConnect: true, pauseReasons: [], cloudOrigin: 'https://cloud.example.com' }),
    'utf8'
  )

  const app = await electron.launch({ args: ['.', '--no-sandbox', '--disable-gpu'], env: launchEnv(userData) })
  try {
    const page = await app.firstWindow()
    await pinLocale(page, 'zh-CN')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    // R2K4：设备面板已迁入「账户与连接」，不再挂在 AI 连接下。
    await page.getByRole('button', { name: '账户与连接', exact: true }).click()

    // 1) R2K4：入口已开放，账户中心里显示完整面板（不再是 safety 保底模式）。
    const section = page.locator('section.settings-subsection').filter({
      has: page.getByRole('heading', { name: '远程访问', exact: true })
    })
    await expect(section.getByRole('heading', { name: '远程访问', exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: '我的设备' })).toBeVisible()

    // 2) 关闭入口必须可用（这就是整条用例存在的理由）。
    const turnOff = section.getByRole('button', { name: '关闭', exact: true })
    await expect(turnOff).toBeVisible()
    await expect(turnOff).toBeEnabled()

    // 3) R2K4：入口已开放 → 账户中心里是完整面板，配对入口可见。
    await expect(page.getByTestId('remote-register')).toHaveCount(1)
    await expect(page.getByRole('button', { name: '配对新设备' })).toBeVisible()
    await expect(page.getByRole('button', { name: '诊断信息' })).toHaveCount(1)

    // 3b) 状态变更操作一律不出现（Phase 2.1.1）：
    //     开启（要走范围确认）、解除绑定（needsReauth 补救）都在禁止之列。
    //     「解除绑定」要真实凭据才能进入 needsReauth 态，E2E 造不出来，
    //     该路径由 remote-safety-view.test.ts 的源码接线断言钉住。
    await expect(page.getByRole('button', { name: '恢复连接' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '解除绑定并重新配对' })).toHaveCount(0)

    // 4) R2K4：账户中心入口已随 CLOUD_ACCOUNT_VISIBLE 开放，导航名也改为
    //    「账户与连接」；这里断言它存在，而不是旧的「不存在」。
    await expect(page.getByRole('button', { name: '账户与连接', exact: true })).toHaveCount(1)

    // 5) 点关闭 → 走主进程 IPC（remote:disable）：
    //    a) 磁盘 state.json 升到 v3：写入 pauseReasons=['user']（R2K3 语义），
    //       autoConnect 保留——用户意愿不因暂停被抹掉；
    //    b) 界面闩锁继续显示「已关闭」的真实状态，而不是整块瞬间消失。
    await turnOff.click()
    await expect(page.getByText('关闭中。不建立任何出站连接。')).toBeVisible()
    await expect(section.getByRole('button', { name: '关闭', exact: true })).toHaveCount(0)
    const onDisk = JSON.parse(readFileSync(join(remoteDir, 'state.json'), 'utf8')) as {
      version?: number
      autoConnect?: boolean
      pauseReasons?: string[]
    }
    expect(onDisk.version).toBe(3)
    expect(onDisk.autoConnect).toBe(true)
    expect(onDisk.pauseReasons).toEqual(['user'])
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

test('安全面板：从未开启时不渲染（隐藏策略对普通用户完全不变）', async () => {
  test.setTimeout(90_000)
  const userData = mkdtempSync(join(tmpdir(), 'brewphase-remote-safety-e2e-'))

  const app = await electron.launch({ args: ['.', '--no-sandbox', '--disable-gpu'], env: launchEnv(userData) })
  try {
    const page = await app.firstWindow()
    await openMcpSettings(page)

    // Local MCP 区块照常（安全入口不影响本地 AI 连接）。先等 Bridge 状态
    // 渲染出来（IPC 异步加载），再断言客户端表单——与 settings.e2e 的时序一致。
    await expect(page.getByText(/Bridge：(运行中|未运行)/)).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('新建客户端')).toBeVisible()

    // 远程访问面板完全不出现：既没有完整面板，也没有安全面板。
    await expect(page.getByRole('heading', { name: '远程访问', exact: true })).toHaveCount(0)
    await expect(page.getByText('远程访问当前开启中')).toHaveCount(0)
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})
