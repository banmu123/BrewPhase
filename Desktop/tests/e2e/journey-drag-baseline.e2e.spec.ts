import { test, expect, _electron as electronLauncher } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations } from '../../src/main/database/migrations'
import { pinLocale } from './locale'

/**
 * Batch 5.5.1：真实 Electron 上的确认基线交接回归。
 * - P1：第一次 Group IPC 被 gate 延迟 → 第二次拖动完成并排队 → 释放 gate 后
 *   第二次必须使用第一次成功返回的基线提交（SQLite 最终 = 第二次目标）。
 * - P2：Group 成功后 `canvas:journeys` 重读被延迟 → 立即拖动 Event，
 *   Event 必须使用 Group 同一事务返回的权威基线，不发生 STALE_RECORD 回退。
 */
const CANVAS_ID = 'b5550000-1111-4111-8111-000000000001'
const JOURNEY_ID = 'b5550000-1111-4111-8111-000000000002'
const EVENT_IDS = [1, 2, 3, 4].map((i) => `b5550000-1111-4111-8111-00000000010${i}`)
const RECORD_ID = 'b5550000-1111-4111-8111-000000000021'
const NODE_ID = 'b5550000-1111-4111-8111-000000000022'
const CLIENT_ID = 'b5550000-1111-4111-8111-000000000031'
const ORIGIN = { x: 400, y: 300 }
const EVENT_W = 264
const EVENT_H = 160

type Fixture = { userData: string; dbPath: string }

function makeFixture(name: string): Fixture {
  const userData = mkdtempSync(join(tmpdir(), name))
  return { userData, dbPath: join(userData, 'brewphase.db') }
}

function seed(fixture: Fixture): void {
  mkdirSync(fixture.userData, { recursive: true })
  const db = new Database(fixture.dbPath)
  db.pragma('busy_timeout = 5000')
  for (const migration of migrations) db.exec(migration.sql)
  db.pragma(`user_version = ${migrations.length}`)
  const now = Date.now()
  db.prepare(`insert into canvases (id, name, note, is_sample, created_at, updated_at) values (?,?,?,?,?,?)`)
    .run(CANVAS_ID, 'Batch 5.5.1 基线验收', '', 0, now, now)
  db.prepare(`insert into mcp_clients (id, name, token_hash, scopes, created_at) values (?,?,?,?,?)`)
    .run(CLIENT_ID, 'seed', 'x', '[]', now)
  db.prepare(
    `insert into records (id, carrier, title, note, url_string, provider, source_name, author_name,
       summary, content_kind, link_page, metadata_status, is_sample, created_at, updated_at)
     values (?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`
  ).run(RECORD_ID, 'text', '关联记录', '', '', 'generic', '', '', '', '', 1, 'idle', now, now)
  db.prepare(
    `insert into canvas_nodes (id, canvas_id, record_id, position_x, position_y, width, height,
       z_index, annotation, is_position_manual, created_at, updated_at)
     values (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(NODE_ID, CANVAS_ID, RECORD_ID, 1800, 260, 220, 170, 1, '', 0, now, now)
  db.prepare(
    `insert into agent_journeys (id, title, goal, status, source_client_id, source_agent, model,
       work_context_id, created_at, started_at, updated_at, completed_at, capture_mode, schema_version)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`
  ).run(JOURNEY_ID, 'Batch 5.5.1 流程', '基线交接', 'running', CLIENT_ID, 'codex', 'gpt-5',
    null, now, now, now, null, 'workflow_summary')
  const insertEvent = db.prepare(
    `insert into agent_journey_events (id, journey_id, sequence, event_type, role, status, evidence_level,
       title, summary, content, reason, source_client_id, source_agent, model, attempt_id, parent_event_id,
       idempotency_key, occurred_at, received_at, updated_at, metadata)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,null)`
  )
  EVENT_IDS.forEach((id, index) => {
    insertEvent.run(id, JOURNEY_ID, index + 1, 'plan', 'agent', 'completed', 'agent_reported',
      `事件 ${index + 1}`, '', '', '', CLIENT_ID, 'codex', 'gpt-5', null, null,
      `b551-k${index + 1}`, now, now, now)
  })
  db.prepare(
    `insert into agent_journey_edges (id, journey_id, from_event_id, to_event_id, relationship_type, created_at)
     values (?,?,?,?,?,?)`
  ).run('b5550000-1111-4111-8111-000000000050', JOURNEY_ID, EVENT_IDS[3], EVENT_IDS[0], 'branch_from', now)
  db.prepare(
    `insert into journey_record_links (id, journey_id, event_id, record_id, relationship_type, created_at, updated_at)
     values (?,?,?,?,?,?,?)`
  ).run('b5550000-1111-4111-8111-000000000051', JOURNEY_ID, EVENT_IDS[0], RECORD_ID, 'references', now, now)
  const placement = db.prepare(
    `insert into canvas_journey_placements (id, canvas_id, journey_id, event_id,
       position_x, position_y, width, height, z_index, collapsed, is_position_manual, updated_at)
     values (?,?,?,?,?,?,?,?,0,?,0,?)`
  )
  placement.run('b5550000-1111-4111-8111-000000000300', CANVAS_ID, JOURNEY_ID, null,
    ORIGIN.x, ORIGIN.y, 1320, 308, 0, now)
  EVENT_IDS.forEach((id, index) => {
    placement.run(`b5550000-1111-4111-8111-00000000031${index}`, CANVAS_ID, JOURNEY_ID, id,
      ORIGIN.x + index * 340, ORIGIN.y, EVENT_W, EVENT_H, 0, now)
  })
  db.close()
}

function placementRows(dbPath: string): Record<string, { position_x: number; position_y: number; updated_at: number }> {
  const db = new Database(dbPath, { readonly: true })
  const rows = db
    .prepare('select event_id, position_x, position_y, updated_at from canvas_journey_placements order by id')
    .all() as Array<{ event_id: string | null; position_x: number; position_y: number; updated_at: number }>
  db.close()
  const map: Record<string, { position_x: number; position_y: number; updated_at: number }> = {}
  for (const row of rows) map[row.event_id ?? 'group'] = row
  return map
}

async function launch(fixture: Fixture): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electronLauncher.launch({
    args: ['.', '--no-sandbox', '--disable-gpu'],
    env: { ...process.env, BREWPHASE_USER_DATA_DIR: fixture.userData, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' }
  })
  const page = await app.firstWindow()
  await pinLocale(page)
  await page.bringToFront()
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

async function readViewport(page: Page): Promise<{ scale: number; offsetX: number; offsetY: number }> {
  const raw = await page.getAttribute('.canvas-wrap', 'data-viewport')
  const [scale, offsetX, offsetY] = (raw ?? '1,0,0').split(',').map(Number)
  return { scale, offsetX, offsetY }
}

async function worldToScreen(page: Page, world: { x: number; y: number }): Promise<{ x: number; y: number }> {
  const { scale, offsetX, offsetY } = await readViewport(page)
  const box = (await page.locator('.canvas-wrap').boundingBox())!
  return { x: box.x + world.x * scale + offsetX, y: box.y + world.y * scale + offsetY }
}

async function dragWorld(page: Page, from: { x: number; y: number }, delta: { x: number; y: number }): Promise<void> {
  const scale = (await readViewport(page)).scale
  const fromScreen = await worldToScreen(page, from)
  await page.mouse.move(fromScreen.x, fromScreen.y)
  await page.mouse.down()
  await page.mouse.move(fromScreen.x + delta.x * scale, fromScreen.y + delta.y * scale, { steps: 10 })
  await page.waitForTimeout(120)
  await page.mouse.up()
}

function expectNear(actual: number | undefined, expected: number, tolerance = 2): void {
  expect(actual, `expected ~${expected}, got ${actual}`).toBeGreaterThanOrEqual(expected - tolerance)
  expect(actual, `expected ~${expected}, got ${actual}`).toBeLessThanOrEqual(expected + tolerance)
}

async function patchCrossingChannel(app: ElectronApplication, channel: string) {
  await app.evaluate(({ ipcMain }, target) => {
    const store = ipcMain as unknown as {
      __b551?: { count?: number; release?: () => void; gate?: Promise<void> }
    }
    store.__b551 ??= { count: 0 }
    const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
    const existing = invokeHandlers.get(target)
    if (!existing) throw new Error(`missing ipc handler: ${target}`)
    const callback = typeof existing === 'function' ? existing : existing.callback
    let releaseFirst: (() => void) | null = null
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })
    store.__b551 = { count: 0, release: () => releaseFirst?.(), gate }
    ipcMain.removeHandler(target)
    ipcMain.handle(target, async (...args: unknown[]) => {
      const state = store.__b551!
      const n = (state.count = (state.count ?? 0) + 1)
      if (n === 1) await state.gate
      return callback(...args)
    })
  }, channel)
  return {
    count: () => app.evaluate(({ ipcMain }) => (ipcMain as unknown as { __b551?: { count?: number } }).__b551?.count ?? 0),
    release: () => app.evaluate(({ ipcMain }) => {
      (ipcMain as unknown as { __b551?: { release?: () => void } }).__b551?.release?.()
    })
  }
}

async function patchChannelWithFirstDelay(app: ElectronApplication, channel: string, delayMs: number) {
  await app.evaluate(({ ipcMain }, config: { channel: string; delayMs: number }) => {
    const store = ipcMain as unknown as { __b551Delay?: Record<string, number> }
    store.__b551Delay ??= {}
    const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
    const existing = invokeHandlers.get(config.channel)
    if (!existing) throw new Error(`missing ipc handler: ${config.channel}`)
    const callback = typeof existing === 'function' ? existing : existing.callback
    ipcMain.removeHandler(config.channel)
    ipcMain.handle(config.channel, async (...args: unknown[]) => {
      const n = (store.__b551Delay![config.channel] = (store.__b551Delay![config.channel] ?? 0) + 1)
      if (n === 1) await new Promise((resolve) => setTimeout(resolve, config.delayMs))
      return callback(...args)
    })
  }, { channel, delayMs })
}

async function patchCountingChannel(app: ElectronApplication, channel: string) {
  await app.evaluate(({ ipcMain }, target: string) => {
    const store = ipcMain as unknown as { __b551Counts?: Record<string, number> }
    store.__b551Counts ??= {}
    const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
    const existing = invokeHandlers.get(target)
    if (!existing) throw new Error(`missing ipc handler: ${target}`)
    const callback = typeof existing === 'function' ? existing : existing.callback
    ipcMain.removeHandler(target)
    ipcMain.handle(target, async (...args: unknown[]) => {
      store.__b551Counts![target] = (store.__b551Counts![target] ?? 0) + 1
      return callback(...args)
    })
  }, channel)
  return {
    count: () => app.evaluate(({ ipcMain }, target: string) => {
      const store = ipcMain as unknown as { __b551Counts?: Record<string, number> }
      return store.__b551Counts?.[target] ?? 0
    }, channel)
  }
}

const GROUP_HANDLE = { x: ORIGIN.x - 18 + 80, y: ORIGIN.y - 70 + 30 }

test('P1：首次 Group IPC 在途时完成第二次拖动，第二次使用交接后的确认基线提交', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-b551-p1-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const gate = await patchCrossingChannel(app, 'canvas:journey:move')

    // 第一次拖动（+60,+40），dragEnd 后 IPC #1 被 gate 挂起
    await dragWorld(page, GROUP_HANDLE, { x: 60, y: 40 })
    await page.waitForTimeout(250)
    await expect.poll(() => gate.count()).toBe(1)

    // 第二次拖动（从乐观位置 +60,+40 再拖 +80,+50）：同实体队列等待 IPC #1
    await dragWorld(page, { x: GROUP_HANDLE.x + 60, y: GROUP_HANDLE.y + 40 }, { x: 80, y: 50 })
    await page.waitForTimeout(350)
    await expect.poll(() => gate.count()).toBe(1) // 第二次提交在队列中，尚未发出

    await gate.release()
    await expect.poll(() => gate.count(), { timeout: 5000 }).toBe(2)
    await page.waitForTimeout(600)

    const rows = placementRows(fixture.dbPath)
    expectNear(rows.group.position_x, ORIGIN.x + 140)
    expectNear(rows.group.position_y, ORIGIN.y + 90)
    expect(rows.group.updated_at).toBeGreaterThan(0)
    // 无残留预览、无保存失败状态
    expect(await page.getAttribute('.canvas-wrap', 'data-journey-preview')).toBeNull()
    expect(await page.locator('.canvas-save[data-state="error"]').count()).toBe(0)
  } finally {
    await app.close()
  }
})

test('P2：Group 成功后（重读被延迟）立即拖动 Event，Event 使用权威基线成功提交', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-b551-p2-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    // 延迟 Group 提交后 app:changed 触发的 loadContent（canvas:journeys 首调），
    // 确保 Event 拖动只能依赖 Group 响应交接的基线
    await patchChannelWithFirstDelay(app, 'canvas:journeys', 2500)
    const groupCounter = await patchCountingChannel(app, 'canvas:journey:move')
    const eventCounter = await patchCountingChannel(app, 'canvas:journey:event:move')

    await dragWorld(page, GROUP_HANDLE, { x: 60, y: 40 })
    await expect.poll(() => groupCounter.count(), { timeout: 5000 }).toBe(1)
    await page.waitForTimeout(150)

    // 立即拖动 e1（Group 已平移 +60,+40）
    const eventCenter = {
      x: ORIGIN.x + 60 + EVENT_W / 2,
      y: ORIGIN.y + 40 + EVENT_H / 2
    }
    await dragWorld(page, eventCenter, { x: 50, y: -30 })
    await expect.poll(() => eventCounter.count(), { timeout: 5000 }).toBe(1)
    await page.waitForTimeout(500)

    const rows = placementRows(fixture.dbPath)
    expectNear(rows.group.position_x, ORIGIN.x + 60)
    expectNear(rows.group.position_y, ORIGIN.y + 40)
    expectNear(rows[EVENT_IDS[0]].position_x, ORIGIN.x + 60 + 50)
    expectNear(rows[EVENT_IDS[0]].position_y, ORIGIN.y + 40 - 30)
    expect(rows[EVENT_IDS[0]].updated_at).toBeGreaterThanOrEqual(rows.group.updated_at)
    await expect(eventCounter.count()).resolves.toBe(1)
    expect(await page.getAttribute('.canvas-wrap', 'data-journey-preview')).toBeNull()
  } finally {
    await app.close()
  }
})
