import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electronLauncher, expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { pinLocale } from './locale'
import { migrations } from '../../src/main/database/migrations'

/**
 * Phase 3 Batch 4：Canvas HUD 自动整理 / 二次确认 / 解除固定 / 会话撤销 真实 Electron E2E。
 *
 * 使用独立临时 userData 目录（绝不污染真实用户数据），预置固定节点与散乱节点，
 * 逐项断言界面反馈与 SQLite 真实落库结果。
 */

const CANVAS_ID = 'b4444444-4444-4444-8444-444444444444'
const PINNED_ID = 'b4444444-4444-4444-8444-000000000001'
const MOVABLE_A = 'b4444444-4444-4444-8444-000000000002'
const MOVABLE_B = 'b4444444-4444-4444-8444-000000000003'

type Fixture = { userData: string; dbPath: string }

function seed(fixture: Fixture): void {
  mkdirSync(fixture.userData, { recursive: true })
  const db = new Database(fixture.dbPath)
  db.pragma('busy_timeout = 5000')
  for (const migration of migrations) db.exec(migration.sql)
  db.pragma(`user_version = ${migrations.length}`)
  const now = Date.now()
  db.prepare(
    `insert into canvases (id, name, note, created_at, updated_at) values (?, 'Batch 4 布局', '', ?, ?)`
  ).run(CANVAS_ID, now, now)
  for (let index = 1; index <= 3; index += 1) {
    db.prepare(
      `insert into records (id, carrier, title, note, url_string, provider, platform_content_id, media_path, preview_path,
        is_sample, created_at, updated_at) values (?, 'text', ?, '', '', 'generic', null, null, null, 0, ?, ?)`
    ).run(`b4444444-4444-4444-8444-10000000000${index}`, `记录 ${index}`, now, now)
  }
  const insertNode = db.prepare(
    `insert into canvas_nodes (id, canvas_id, record_id, position_x, position_y, width, height,
      z_index, annotation, is_position_manual, created_at, updated_at)
     values (?, ?, ?, ?, ?, 220, 170, ?, '', ?, ?, ?)`
  )
  insertNode.run(PINNED_ID, CANVAS_ID, 'b4444444-4444-4444-8444-100000000001', 0, 0, 1, 1, now, now)
  insertNode.run(MOVABLE_A, CANVAS_ID, 'b4444444-4444-4444-8444-100000000002', 1200, 800, 2, 0, now, now)
  insertNode.run(MOVABLE_B, CANVAS_ID, 'b4444444-4444-4444-8444-100000000003', 1620, 800, 3, 0, now, now)
  db.close()
}

function rows(dbPath: string): Record<string, { position_x: number; position_y: number; is_position_manual: number }> {
  const db = new Database(dbPath, { readonly: true })
  const list = db
    .prepare('select id, position_x, position_y, is_position_manual from canvas_nodes')
    .all() as Array<{ id: string; position_x: number; position_y: number; is_position_manual: number }>
  db.close()
  return Object.fromEntries(list.map((row) => [row.id, row]))
}

async function launch(fixture: Fixture): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electronLauncher.launch({
    args: ['.', '--no-sandbox', '--disable-gpu'],
    env: {
      ...process.env,
      BREWPHASE_USER_DATA_DIR: fixture.userData,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1'
    }
  })
  const page = await app.firstWindow()
  await pinLocale(page)
  await page.bringToFront()
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
}

async function openLayoutMenu(page: Page): Promise<void> {
  await expect(page.locator('.canvas-hud')).toBeVisible()
  await page.getByRole('button', { name: '画布布局' }).click()
  await expect(page.locator('.canvas-hud__menu')).toBeVisible()
}

async function openPreview(page: Page, label: '自动整理' | '恢复自动布局'): Promise<void> {
  await openLayoutMenu(page)
  await page.locator('.canvas-hud__menu').getByRole('menuitem', { name: label }).click()
  await expect(page.locator('.canvas-layout-dialog')).toBeVisible()
}

test('HUD 预览 / 取消 / 确认 / 撤销 / 解除固定与状态反馈', async () => {
  test.setTimeout(180_000)
  const fixture: Fixture = {
    userData: mkdtempSync(join(tmpdir(), 'bp-b4-hud-')),
    dbPath: ''
  }
  fixture.dbPath = join(fixture.userData, 'brewphase.db')
  seed(fixture)
  const initial = rows(fixture.dbPath)
  const { app, page } = await launch(fixture)
  try {
    await page.getByRole('button', { name: '画布', exact: true }).click()
    await page.locator('.gallery-card__open').first().click()
    await expect(page.locator('.canvas-hud')).toBeVisible()
    await expect(page.getByRole('button', { name: '画布布局' })).toBeVisible()

    // HUD 不遮挡中心画布区域；缩放与平移控件仍保持原有能力。
    const hudBox = (await page.locator('.canvas-hud').boundingBox())!
    const wrapBox = (await page.locator('.canvas-wrap').boundingBox())!
    expect(hudBox.x + hudBox.width).toBeLessThanOrEqual(wrapBox.x + wrapBox.width + 2)
    expect(hudBox.y + hudBox.height).toBeLessThanOrEqual(wrapBox.y + wrapBox.height + 2)
    const zoomBefore = await page.locator('.canvas-hud__zoom').textContent()
    await page.getByRole('button', { name: '放大' }).click()
    await expect(page.locator('.canvas-hud__zoom')).not.toHaveText(zoomBefore ?? '')

    // 1) 预览后取消：不写任何数据库行。
    await openPreview(page, '自动整理')
    await expect(page.locator('.canvas-layout-dialog')).toContainText('本次跳过固定节点 1 个')
    await expect(page.locator('.canvas-layout-dialog')).toContainText('默认不会擅自解除任何手动固定')
    await page.locator('.canvas-layout-dialog').getByRole('button', { name: '取消' }).click()
    expect(rows(fixture.dbPath)).toEqual(initial)

    // 2) 自动整理：二次确认后移动未固定节点，pinned 节点不动。
    await openPreview(page, '自动整理')
    await page.locator('.canvas-layout-dialog').getByRole('button', { name: '确认执行' }).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已整理')
    const afterArrange = rows(fixture.dbPath)
    expect(afterArrange[PINNED_ID]).toEqual(initial[PINNED_ID])
    expect(afterArrange[MOVABLE_A].position_x).not.toBe(initial[MOVABLE_A].position_x)
    expect(afterArrange[MOVABLE_B].is_position_manual).toBe(0)

    // 3) 会话内撤销：恢复到整理前坐标。
    await page.locator('.canvas-layout-toast').getByRole('button', { name: '撤销上次整理' }).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已撤销上次自动整理')
    expect(rows(fixture.dbPath)).toEqual(initial)

    // 4) 恢复自动布局：显式勾选解除固定后才清除 pinned manual，且可撤销。
    await openPreview(page, '恢复自动布局')
    const checkbox = page.locator('.canvas-layout-dialog__option input[type="checkbox"]')
    await expect(checkbox).not.toBeChecked()
    await checkbox.check()
    await expect(checkbox).toBeEnabled()
    await expect(page.locator('.canvas-layout-dialog')).toContainText('将解除 1 个节点的手动固定状态')
    // 勾选后仍可取消勾选并重新生成 overridePinned=false 的计划，全程零数据库写入。
    await checkbox.uncheck()
    await expect(checkbox).not.toBeChecked()
    await expect(checkbox).toBeEnabled()
    await expect(page.locator('.canvas-layout-dialog')).toContainText('本次跳过固定节点 1 个')
    expect(rows(fixture.dbPath)).toEqual(initial)
    await checkbox.check()
    await expect(page.locator('.canvas-layout-dialog')).toContainText('将解除 1 个节点的手动固定状态')
    await page.locator('.canvas-layout-dialog').getByRole('button', { name: '确认执行' }).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('解除固定 1 个')
    expect(rows(fixture.dbPath)[PINNED_ID].is_position_manual).toBe(0)

    await page.locator('.canvas-layout-toast').getByRole('button', { name: '撤销上次整理' }).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已撤销上次自动整理')
    expect(rows(fixture.dbPath)).toEqual(initial)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('HUD 卸载重挂载恢复 Undo Token、无变化计划保留撤销、取消计划不可提交', async () => {
  test.setTimeout(180_000)
  const fixture: Fixture = {
    userData: mkdtempSync(join(tmpdir(), 'bp-b41-hud-')),
    dbPath: ''
  }
  fixture.dbPath = join(fixture.userData, 'brewphase.db')
  seed(fixture)
  const initial = rows(fixture.dbPath)
  const { app, page } = await launch(fixture)
  try {
    await page.getByRole('button', { name: '画布', exact: true }).click()
    await page.locator('.gallery-card__open').first().click()
    await expect(page.locator('.canvas-hud')).toBeVisible()

    // 1) 完成一次真实自动整理。
    await openPreview(page, '自动整理')
    await page.locator('.canvas-layout-dialog').getByRole('button', { name: '确认执行' }).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已整理')
    const afterArrange = rows(fixture.dbPath)
    expect(afterArrange[MOVABLE_A].position_x).not.toBe(initial[MOVABLE_A].position_x)

    // 2) 返回 Gallery 再进入同一 Canvas：HUD 重新挂载并从 layoutStatus 恢复 Undo Token。
    await page.getByRole('button', { name: '返回画布集合' }).click()
    await expect(page.locator('.gallery-card__open').first()).toBeVisible()
    await page.locator('.gallery-card__open').first().click()
    await expect(page.locator('.canvas-hud')).toBeVisible()
    await openLayoutMenu(page)
    await expect(
      page.locator('.canvas-hud__menu').getByRole('menuitem', { name: '撤销上次整理' })
    ).toBeVisible()

    // 3) 执行无变化计划：之前的有效 Undo 必须保留。
    await page.locator('.canvas-hud__menu').getByRole('menuitem', { name: '自动整理' }).click()
    await expect(page.locator('.canvas-layout-dialog')).toContainText('准备移动 0 个节点')
    await page.locator('.canvas-layout-dialog').getByRole('button', { name: '确认执行' }).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('布局已无需移动')
    expect(rows(fixture.dbPath)).toEqual(afterArrange)

    await openLayoutMenu(page)
    await page.locator('.canvas-hud__menu').getByRole('menuitem', { name: '撤销上次整理' }).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已撤销上次自动整理')
    expect(rows(fixture.dbPath)).toEqual(initial)

    // 4) 通过真实 IPC 取消待确认计划，旧 planId 立即无法提交且零数据库写入。
    const cancelCheck = await page.evaluate(async ({ canvasId }) => {
      type LayoutBridge = {
        layoutPreview: (input: { canvasId: string; mode: 'tidy' }) => Promise<{ planId: string | null }>
        layoutCancel: (input: { canvasId: string; planId: string }) => Promise<{ cancelled: boolean }>
        layoutApply: (input: { canvasId: string; planId: string }) => Promise<unknown>
      }
      const bridge = (window as unknown as { brewphase: { canvas: LayoutBridge } }).brewphase.canvas
      const preview = await bridge.layoutPreview({ canvasId, mode: 'tidy' })
      const planId = preview.planId!
      const cancel = await bridge.layoutCancel({ canvasId, planId })
      let error = ''
      try {
        await bridge.layoutApply({ canvasId, planId })
      } catch (cause) {
        error = String((cause as Error).message ?? cause)
      }
      return { cancelled: cancel.cancelled, error }
    }, { canvasId: CANVAS_ID })
    expect(cancelCheck.cancelled).toBe(true)
    expect(cancelCheck.error).toContain('PLAN_EXPIRED')
    expect(rows(fixture.dbPath)).toEqual(initial)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})
