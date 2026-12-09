import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { pinLocale } from './locale'

/**
 * Phase 4.2-R2K4 Account-first E2E。
 *
 * 覆盖范围（**本地 Mock / 无真实 OAuth**）：
 * - 「账户与连接」入口可见，账户与设备状态来自主进程；
 * - 未登录时展示登录入口，未配对时展示设备信任入口；
 * - pauseReasons 由主进程广播，UI 只展示；
 * - 用户主动暂停可经「恢复连接」解除并落盘为 v3。
 *
 * 不覆盖：真实 Google/GitHub OAuth、真实 Cloud 设备确认、真实 WSS。
 * 这些属于 P1-1 / P1-2 的真实 Staging 验收，不能用本文件的结果替代。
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

function seedState(userData: string, state: unknown): string {
  const remoteDir = join(userData, 'remote')
  mkdirSync(remoteDir, { recursive: true })
  const statePath = join(remoteDir, 'state.json')
  writeFileSync(statePath, JSON.stringify(state), 'utf8')
  return statePath
}

async function openAccountCenter(
  page: Awaited<ReturnType<ReturnType<typeof electron.launch>['firstWindow']>>
): Promise<void> {
  await pinLocale(page, 'zh-CN')
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '账户与连接', exact: true }).click()
}

test('账户中心：未登录时给出登录入口与设备信任入口', async () => {
  test.setTimeout(90_000)
  const userData = mkdtempSync(join(tmpdir(), 'brewphase-account-first-e2e-'))
  seedState(userData, {
    version: 3,
    autoConnect: false,
    pauseReasons: [],
    cloudOrigin: 'https://cloud.example.com'
  })

  const app = await electron.launch({
    args: ['.', '--no-sandbox', '--disable-gpu'],
    env: launchEnv(userData)
  })
  try {
    const page = await app.firstWindow()
    await openAccountCenter(page)

    // 1) 账户分区：未登录 → 两个登录入口
    await expect(page.getByRole('button', { name: '使用 GitHub 登录' })).toBeVisible()
    await expect(page.getByRole('button', { name: '使用 Google 登录' })).toBeVisible()

    // 2) 设备分区已并入账户中心
    await expect(page.getByRole('heading', { name: '我的设备' })).toBeVisible()
    // 未配对：不能谎称已信任 / 已连接
    await expect(page.getByText('尚未配对')).toBeVisible()
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

test('高级安全：pauseReasons 来自主进程，用户暂停可显式恢复并落盘 v3', async () => {
  test.setTimeout(90_000)
  const userData = mkdtempSync(join(tmpdir(), 'brewphase-account-first-e2e-'))
  const statePath = seedState(userData, {
    version: 3,
    autoConnect: true,
    pauseReasons: ['user'],
    cloudOrigin: 'https://cloud.example.com'
  })

  const app = await electron.launch({
    args: ['.', '--no-sandbox', '--disable-gpu'],
    env: launchEnv(userData)
  })
  try {
    const page = await app.firstWindow()
    await openAccountCenter(page)

    // 1) 主进程广播的暂停原因必须原样展示（渲染端不自行推断）
    const callout = page.locator('[data-testid="remote-pause-reasons"]')
    await expect(callout).toBeVisible()
    await expect(callout.getByText('你已主动暂停连接')).toBeVisible()

    // 2) 恢复连接的点击必须经过主进程身份门禁：本机尚未配对 ⇒ 不会清掉 user，
    //    也不会谎称已连接（R2K4：enable() 不是 Renderer 直接改 pauseReasons）。
    await page.getByRole('button', { name: '恢复连接' }).click()
    await expect.poll(() => JSON.parse(readFileSync(statePath, 'utf8')).pauseReasons).toEqual(['user'])
    const after = JSON.parse(readFileSync(statePath, 'utf8')) as { version: number; autoConnect: boolean }
    expect(after.version).toBe(3)
    expect(after.autoConnect).toBe(true)

    // 3) 未配对设备不会因为恢复按钮而谎称连接
    await expect(page.getByText('尚未配对')).toBeVisible()
    await expect(page.getByText('已连接', { exact: true })).toHaveCount(0)
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})
