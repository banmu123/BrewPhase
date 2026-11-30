import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { pinLocale } from './locale'
import { openSpace } from './nav'

/**
 * CoffeeLog 的真实 Electron 链路：三 Tab、空状态、取消不写、创建 / 编辑 / 删除。
 *
 * 用 `BREWPHASE_USER_DATA_DIR` 指向临时目录，绝不碰用户的真实咖啡数据。
 */
function launchEnv(userDataDir: string): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  env.BREWPHASE_USER_DATA_DIR = userDataDir
  return env
}

test('品饮记录：三 Tab 与 CRUD 全链路', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'brewphase-e2e-coffee-log-'))
  const app = await electron.launch({
    args: ['.', '--no-sandbox', '--disable-gpu'],
    env: launchEnv(userDataDir)
  })

  try {
    const page = await app.firstWindow()
    await pinLocale(page)
    await openSpace(page, '咖啡')

    // 三个 Tab 都在；咖啡豆 Tab 保留原有新增能力。
    await expect(page.getByRole('tab', { name: '全部' })).toBeVisible()
    await page.getByRole('tab', { name: '咖啡豆' }).click()
    await page.getByRole('button', { name: '新增豆子' }).click()
    const beanDialog = page.getByRole('dialog', { name: '新的一包豆' })
    await beanDialog.locator('input').first().fill('测试豆')
    await beanDialog.getByRole('button', { name: '保存' }).click()
    await expect(page.getByRole('button', { name: /测试豆/ })).toBeVisible()

    // 品饮记录为空。
    await page.getByRole('tab', { name: '品饮记录' }).click()
    await expect(page.getByText('还没有品饮记录')).toBeVisible()

    // 取消不产生写入。
    await page.getByRole('button', { name: '记录一杯' }).click()
    const createDialog = page.getByRole('dialog', { name: '记录一杯' })
    await createDialog.locator('input').first().fill('不会保存的拿铁')
    await createDialog.getByRole('button', { name: '取消' }).click()
    await expect(page.getByText('还没有品饮记录')).toBeVisible()

    // 创建：名称必填，其余可选；照片留空走占位。
    await page.getByRole('button', { name: '记录一杯' }).click()
    const dialog = page.getByRole('dialog', { name: '记录一杯' })
    await dialog.locator('input').first().fill('街角拿铁')
    await dialog.locator('select').selectOption('latte')
    await dialog.locator('.field', { hasText: '咖啡厅' }).locator('input').fill('街角咖啡')
    await dialog.getByRole('button', { name: '保存记录' }).click()

    const card = page.getByRole('button', { name: /街角拿铁/ })
    await expect(card).toBeVisible()
    await expect(card).toContainText('拿铁')
    await expect(card).toContainText('街角咖啡')
    await expect(card).toContainText('无照片')

    // 全部 Tab：豆子与品饮同时出现，且有克制的类型标识。
    await page.getByRole('tab', { name: '全部' }).click()
    await expect(page.locator('.shelf .coffee-card-kind', { hasText: '咖啡豆' })).toBeVisible()
    await expect(page.locator('.shelf .coffee-card-kind', { hasText: '品饮' })).toBeVisible()
    await expect(page.getByRole('button', { name: /测试豆/ })).toBeVisible()

    // 页面重载后仍能从 SQLite 读回。
    await page.reload()
    await page.waitForLoadState('domcontentloaded')
    await openSpace(page, '咖啡')
    await page.getByRole('tab', { name: '全部' }).click()
    await expect(page.getByRole('button', { name: /街角拿铁/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /测试豆/ })).toBeVisible()

    // 详情 → 编辑 → 保存。
    await page.getByRole('button', { name: /街角拿铁/ }).click()
    const detail = page.getByRole('dialog', { name: '品饮记录' })
    await expect(detail.getByRole('heading', { name: '街角拿铁' })).toBeVisible()
    await detail.getByRole('button', { name: '编辑记录' }).click()

    const editDialog = page.getByRole('dialog', { name: '编辑品饮记录' })
    await editDialog.locator('input').first().fill('街角燕麦拿铁')
    await editDialog.getByRole('button', { name: '保存记录' }).click()
    await expect(page.getByRole('button', { name: /街角燕麦拿铁/ })).toBeVisible()

    // 删除：现有确认框；删除后回到空状态。
    await page.getByRole('button', { name: /街角燕麦拿铁/ }).click()
    await page.getByRole('dialog', { name: '品饮记录' }).getByRole('button', { name: '删除这条记录' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: '删除这条记录' }).click()
    // 当前在「全部」：品饮卡消失，豆子仍在——旧业务不受影响。
    await expect(page.getByRole('button', { name: /街角燕麦拿铁/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /测试豆/ })).toBeVisible()
  } finally {
    await app.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})
