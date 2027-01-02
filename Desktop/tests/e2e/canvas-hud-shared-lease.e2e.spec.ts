import { test, expect, _electron as electronLauncher } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations } from '../../src/main/database/migrations'
import { pinLocale } from './locale'

/**
 * Phase 3 Batch 6.3.3.2：HUD 共享 CanvasOperationCoordinator 的真实端到端验收。
 *
 * 与既有 opLockRef 时代不同，操作互斥由 CanvasPage 持有的共享 Coordinator 承载：
 * - HUD 在 Confirm / Undo / Redo 前按 kind 获取 lease，finally 按对象身份释放；
 * - 同 Canvas 重复触发（按钮 + 快捷键）只能产生一次 IPC；
 * - 旧 Canvas 的在途 lease 属于旧 Canvas：不阻塞新 Canvas，也不被切换 effect 清除；
 * - **外部 lease**（相对重新挂载后的 HUD 而言，旧 Canvas 在途操作持有的 lease）
 *   必须让 HUD 历史按钮 / 快捷键禁用，释放后 HUD 恢复可操作——这是「未来
 *   Inspector Unpin 持有 lease 时 HUD 正确禁用」的同一条代码路径的真实证明。
 *
 * 全部断言基于 IPC 通道计数、SQLite 行与 HUD 按钮状态，不依赖动画或颜色。
 */

const CANVAS_ID = 'b5730000-1111-4111-8111-000000000001'
const CANVAS2_ID = 'b5730000-1111-4111-8111-000000000002'
const UNDO_CHANNEL = 'canvas:layout:undo'

type Fixture = { userData: string; dbPath: string }
type SeedNode = {
  nodeId: string
  recordId: string
  title: string
  x: number
  y: number
  width?: number
  height?: number
  manual?: boolean
}
type NodeRow = {
  id: string
  canvas_id: string
  position_x: number
  position_y: number
  width: number
  height: number
  is_position_manual: number
  updated_at: number
}

const NODE_A: SeedNode = {
  nodeId: 'b5730000-2222-4222-8222-000000000101',
  recordId: 'b5730000-3333-4333-8333-000000000101',
  title: '主画布拖动节点',
  x: 300,
  y: 100
}
const NODE_B: SeedNode = {
  nodeId: 'b5730000-2222-4222-8222-000000000102',
  recordId: 'b5730000-3333-4333-8333-000000000102',
  title: '主画布邻近节点',
  x: 40,
  y: 30
}
const SECOND_A: SeedNode = {
  nodeId: 'b5730000-2222-4222-8222-000000000201',
  recordId: 'b5730000-3333-4333-8333-000000000201',
  title: '第二画布拖动节点',
  x: 300,
  y: 100
}

function makeFixture(name: string): Fixture {
  const userData = mkdtempSync(join(tmpdir(), `${name}-`))
  return { userData, dbPath: join(userData, 'brewphase.db') }
}

function seedFixture(name: string, nodes: SeedNode[], secondNodes: SeedNode[]): Fixture {
  const fixture = makeFixture(name)
  mkdirSync(fixture.userData, { recursive: true })
  const db = new Database(fixture.dbPath)
  db.pragma('busy_timeout = 5000')
  for (const migration of migrations) db.exec(migration.sql)
  db.pragma(`user_version = ${migrations.length}`)
  const now = Date.now()
  const insertCanvas = db.prepare(
    'insert into canvases (id, name, created_at, updated_at) values (?,?,?,?)'
  )
  insertCanvas.run(CANVAS_ID, '共享锁验收画布', now, now + 1)
  insertCanvas.run(CANVAS2_ID, '第二画布', now, now)
  const insertRecord = db.prepare(
    `insert into records (id, carrier, title, note, url_string, provider, platform_content_id, media_path, preview_path,
       is_sample, created_at, updated_at)
     values (?, 'text', ?, '', '', 'generic', null, null, null, 0, ?, ?)`
  )
  const insertNode = db.prepare(
    `insert into canvas_nodes (id, canvas_id, record_id, position_x, position_y, width, height,
       z_index, annotation, is_position_manual, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?)`
  )
  const insertNodes = (canvasId: string, list: SeedNode[], baseIndex: number) => {
    list.forEach((node, index) => {
      insertRecord.run(node.recordId, node.title, now, now)
      insertNode.run(
        node.nodeId,
        canvasId,
        node.recordId,
        node.x,
        node.y,
        node.width ?? 240,
        node.height ?? 180,
        node.manual ? 1 : 0,
        now + baseIndex + index,
        now + baseIndex + index
      )
    })
  }
  insertNodes(CANVAS_ID, nodes, 0)
  insertNodes(CANVAS2_ID, secondNodes, 100)
  db.close()
  return fixture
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
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
}

async function enterCanvas(page: Page): Promise<void> {
  await page.getByRole('button', { name: '画布', exact: true }).click()
  await page.locator('.gallery-card__open').first().click()
  await expect(page.locator('.canvas-topbar')).toBeVisible()
  await page.getByRole('button', { name: '适配全部内容' }).click()
  await page.waitForTimeout(500)
}

async function switchToCanvas(page: Page, name: string): Promise<void> {
  await page.locator('.switcher-trigger').click()
  await page.waitForTimeout(150)
  await page.evaluate((targetName) => {
    const target = Array.from(document.querySelectorAll('.switcher-item')).find((item) =>
      (item.textContent ?? '').includes(targetName)
    )
    ;(target?.querySelector('.switcher-item__main') as HTMLElement | null)?.click()
  }, name)
  await expect(page.locator('.switcher-trigger__name')).toContainText(name)
  await page.waitForTimeout(400)
}

async function refit(page: Page): Promise<void> {
  await page.getByRole('button', { name: '适配全部内容' }).click()
  await page.waitForTimeout(300)
}

async function readViewport(page: Page): Promise<{ scale: number; offsetX: number; offsetY: number }> {
  const raw = await page.getAttribute('.canvas-wrap', 'data-viewport')
  const [scale, offsetX, offsetY] = (raw ?? '1,0,0').split(',').map(Number)
  return { scale, offsetX, offsetY }
}

async function worldToScreen(
  page: Page,
  world: { x: number; y: number }
): Promise<{ x: number; y: number }> {
  const { scale, offsetX, offsetY } = await readViewport(page)
  const box = (await page.locator('.canvas-wrap').boundingBox())!
  return { x: box.x + world.x * scale + offsetX, y: box.y + world.y * scale + offsetY }
}

async function setZoom(page: Page, targetScale: number, anchorWorld: { x: number; y: number }): Promise<void> {
  if (targetScale === 1) {
    await page.locator('.canvas-hud').getByRole('button', { name: '回到 100%' }).click()
    await page.waitForTimeout(250)
  } else {
    await page.keyboard.down('Control')
    for (let i = 0; i < 90; i += 1) {
      const scale = (await readViewport(page)).scale
      if (Math.abs(scale - targetScale) < 0.01) break
      const anchor = await worldToScreen(page, anchorWorld)
      await page.mouse.move(anchor.x, anchor.y)
      await page.mouse.wheel(0, targetScale > scale ? -240 : 240)
      await page.waitForTimeout(55)
    }
    await page.keyboard.up('Control')
    await page.waitForTimeout(250)
  }
  expect(Math.abs((await readViewport(page)).scale - targetScale)).toBeLessThan(0.05)
}

async function dragNode(
  page: Page,
  node: { x: number; y: number; width?: number; height?: number },
  toX: number,
  toY: number
): Promise<void> {
  const from = await worldToScreen(page, {
    x: node.x + (node.width ?? 240) / 2,
    y: node.y + (node.height ?? 180) / 2
  })
  const to = await worldToScreen(page, {
    x: toX + (node.width ?? 240) / 2,
    y: toY + (node.height ?? 180) / 2
  })
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 12 })
  await page.waitForTimeout(220)
  await page.mouse.up()
  await page.waitForTimeout(600)
}

async function patchChannel(
  app: ElectronApplication,
  channel: string
): Promise<{ count: () => Promise<number> }> {
  await app.evaluate(
    ({ ipcMain }, args) => {
      const store = ipcMain as unknown as {
        __bp6332Orig?: Record<string, unknown>
        __bp6332Count?: Record<string, number>
      }
      store.__bp6332Orig ??= {}
      store.__bp6332Count ??= {}
      const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
      const registered = invokeHandlers.get(args.channel)
      const original =
        typeof registered === 'function'
          ? registered
          : (registered as { callback?: unknown } | undefined)?.callback
      if (typeof original !== 'function') {
        throw new Error(`${args.channel} handler not registered`)
      }
      if (!(args.channel in store.__bp6332Orig)) {
        store.__bp6332Orig[args.channel] = original
        store.__bp6332Count[args.channel] = 0
      }
      ipcMain.removeHandler(args.channel)
      ipcMain.handle(args.channel, async (event, payload) => {
        store.__bp6332Count![args.channel] = (store.__bp6332Count![args.channel] ?? 0) + 1
        const gate = ipcMain as unknown as {
          __bp6332Hold?: Record<string, boolean>
          __bp6332Waiters?: Record<string, Array<{ canvasId: string; resolve: () => void }>>
        }
        if (gate.__bp6332Hold?.[args.channel]) {
          await new Promise<void>((resolve) => {
            const waiters = (gate.__bp6332Waiters ??= {})
            ;(waiters[args.channel] ??= []).push({
              canvasId: String((payload as { canvasId?: unknown } | null)?.canvasId ?? ''),
              resolve
            })
          })
        }
        return await (store.__bp6332Orig![args.channel] as (e: unknown, p: unknown) => unknown)(event, payload)
      })
    },
    { channel }
  )
  return {
    count: () =>
      app.evaluate(
        ({ ipcMain }, target) =>
          (ipcMain as unknown as { __bp6332Count?: Record<string, number> }).__bp6332Count?.[target] ?? 0,
        channel
      )
  }
}

async function setChannelHold(app: ElectronApplication, channel: string, hold: boolean): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, args) => {
      const store = ipcMain as unknown as {
        __bp6332Hold?: Record<string, boolean>
        __bp6332Waiters?: Record<string, Array<{ canvasId: string; resolve: () => void }>>
      }
      ;(store.__bp6332Hold ??= {})[args.channel] = args.hold
      store.__bp6332Waiters ??= {}
    },
    { channel, hold }
  )
}

async function releaseChannel(app: ElectronApplication, channel: string, canvasId?: string): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, args) => {
      const store = ipcMain as unknown as {
        __bp6332Hold?: Record<string, boolean>
        __bp6332Waiters?: Record<string, Array<{ canvasId: string; resolve: () => void }>>
      }
      if (args.canvasId === null) (store.__bp6332Hold ??= {})[args.channel] = false
      const queue = store.__bp6332Waiters?.[args.channel] ?? []
      const remaining: typeof queue = []
      for (const waiter of queue) {
        if (args.canvasId !== null && waiter.canvasId !== args.canvasId) {
          remaining.push(waiter)
          continue
        }
        waiter.resolve()
      }
      if (store.__bp6332Waiters) store.__bp6332Waiters[args.channel] = remaining
    },
    { channel, canvasId: canvasId ?? null }
  )
}

async function waitingRequests(app: ElectronApplication, channel: string): Promise<number> {
  return app.evaluate(({ ipcMain }, target) => {
    const store = ipcMain as unknown as { __bp6332Waiters?: Record<string, unknown[]> }
    return store.__bp6332Waiters?.[target]?.length ?? 0
  }, channel)
}

function nodeRow(dbPath: string, nodeId: string): NodeRow {
  const db = new Database(dbPath, { readonly: true })
  const row = db
    .prepare(
      `select id, canvas_id, position_x, position_y, width, height, is_position_manual, updated_at
       from canvas_nodes where id = ?`
    )
    .get(nodeId) as NodeRow
  db.close()
  return row
}

function undoButton(page: Page) {
  return page.locator('.canvas-hud__history').getByRole('button', { name: '撤销', exact: true })
}

function redoButton(page: Page) {
  return page.locator('.canvas-hud__history').getByRole('button', { name: '重做', exact: true })
}

test('6.3.3.2 共享 lease：在途操作禁用 HUD、旧画布外部 lease 禁用重挂载 HUD、释放后恢复', async () => {
  test.setTimeout(240_000)
  const fixture = seedFixture('bp-b6332-shared-lease', [NODE_A, NODE_B], [SECOND_A])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)

    // A 画布建立 Undo 历史；B 画布建立自己的 Undo 历史。
    await dragNode(page, NODE_A, 0, 0)
    await expect(undoButton(page)).toBeEnabled()
    await switchToCanvas(page, '第二画布')
    await refit(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    await dragNode(page, SECOND_A, 0, 0)
    await expect(undoButton(page)).toBeEnabled()

    // 回 A：开启 Undo 闸门，A 的 Undo 请求挂起（HUD 自己持有 layout-undo lease）。
    await switchToCanvas(page, '共享锁验收画布')
    await refit(page)
    await expect(undoButton(page)).toBeEnabled()
    await setChannelHold(app, UNDO_CHANNEL, true)
    await undoButton(page).click()
    await expect.poll(() => undoPatch.count()).toBe(1)
    await expect.poll(() => waitingRequests(app, UNDO_CHANNEL)).toBe(1)
    // 自己的在途操作期间：按钮禁用（busy + 自持 lease）。
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeDisabled()

    // 快捷键重复触发：Coordinator.tryAcquire 返回 null → 不产生第二次 IPC。
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z')
    await page.waitForTimeout(220)
    expect(await undoPatch.count()).toBe(1)
    expect(await waitingRequests(app, UNDO_CHANNEL)).toBe(1)

    // A 在途期间切到 B：A 的 lease 属于 A，不阻塞 B；B 立即可发起自己的 Undo。
    await switchToCanvas(page, '第二画布')
    await refit(page)
    await expect(undoButton(page)).toBeEnabled()
    await undoButton(page).click()
    await expect.poll(() => undoPatch.count()).toBe(2)
    await expect.poll(() => waitingRequests(app, UNDO_CHANNEL)).toBe(2)
    // B 处于撤销中：按钮禁用（B 自己的 lease）。
    await expect(undoButton(page)).toBeDisabled()

    // 关键验收：B 的 Undo 仍在途时切回 A——重挂载后的 A HUD 自己没有 lease，
    // 但 A 的旧在途操作仍持有 A 的 lease（外部 lease）→ 历史按钮必须禁用。
    await switchToCanvas(page, '共享锁验收画布')
    await refit(page)
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeDisabled()
    // 外部 lease 期间快捷键同样不产生第二次 IPC。
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z')
    await page.waitForTimeout(220)
    expect(await undoPatch.count()).toBe(2)
    expect(await waitingRequests(app, UNDO_CHANNEL)).toBe(2)

    // 放行 A 的旧请求：A 的 Undo 完成（DB 恢复种子）→ A 的 lease 被其 finally 按身份释放
    // → A HUD 的外部 lease 禁用解除（恢复可操作状态；Token 状态由下一次权威刷新纠正）。
    await releaseChannel(app, UNDO_CHANNEL, CANVAS_ID)
    await expect
      .poll(() => Math.abs(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x - NODE_A.x))
      .toBeLessThanOrEqual(0.01)
    await expect.poll(() => waitingRequests(app, UNDO_CHANNEL)).toBe(1)
    await expect(undoButton(page)).toBeEnabled()

    // 切到 B 再切回 A：重挂载触发权威 fetchStatus → A 的 Registry 已 undone（Redo 可用）。
    await switchToCanvas(page, '第二画布')
    await refit(page)
    await switchToCanvas(page, '共享锁验收画布')
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeEnabled()
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x).toBeCloseTo(NODE_A.x, 3)

    // 放行 B 的请求：B 的 Undo 完成，DB 恢复 B 种子。
    await releaseChannel(app, UNDO_CHANNEL, CANVAS2_ID)
    await expect
      .poll(() => Math.abs(nodeRow(fixture.dbPath, SECOND_A.nodeId).position_x - SECOND_A.x))
      .toBeLessThanOrEqual(0.01)
    await expect.poll(() => waitingRequests(app, UNDO_CHANNEL)).toBe(0)
    expect(await undoPatch.count()).toBe(2)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})
