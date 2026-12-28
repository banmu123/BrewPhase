import { test, expect, _electron as electronLauncher } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations } from '../../src/main/database/migrations'
import { pinLocale } from './locale'

/**
 * Batch 5.4：Journey 拖动取消、并发提交与 Record/Journey Link 联动验收。
 * 真实 Electron + 独立临时 userData + ipcMain 通道计数 + SQLite 断言。
 */
const CANVAS_ID = 'b5540000-1111-4111-8111-000000000001'
const CANVAS2_ID = 'b5540000-1111-4111-8111-000000000002'
const JOURNEY_ID = 'b5540000-1111-4111-8111-000000000003'
const EVENT_IDS = [1, 2, 3, 4].map((i) => `b5540000-1111-4111-8111-00000000010${i}`)
const RECORD_ID = 'b5540000-1111-4111-8111-000000000021'
const NODE_ID = 'b5540000-1111-4111-8111-000000000022'
const CLIENT_ID = 'b5540000-1111-4111-8111-000000000031'
const ORIGIN = { x: 400, y: 300 }
const EVENT_W = 264
const EVENT_H = 160
const NODE = { x: 1800, y: 260, width: 220, height: 170 }
const GROUP_DELTA = { x: 90, y: 60 }
const EVENT_DELTA = { x: 60, y: -40 }
const RECORD_DELTA = { x: 80, y: -50 }

type Fixture = { userData: string; dbPath: string }
type PreviewState = {
  journeyId: string
  origin: { x: number; y: number } | null
  events: Record<string, { x: number; y: number }>
  records?: Record<string, { x: number; y: number }>
}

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

  const canvas = db.prepare(
    `insert into canvases (id, name, note, is_sample, created_at, updated_at) values (?,?,?,?,?,?)`
  )
  // 画廊按 updated_at 倒序：目标画布必须排在第一张
  canvas.run(CANVAS_ID, 'Batch 5.4 验收画布', '', 0, now, now + 2)
  canvas.run(CANVAS2_ID, 'Batch 5.4 第二画布', '', 0, now, now + 1)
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
  ).run(NODE_ID, CANVAS_ID, RECORD_ID, NODE.x, NODE.y, NODE.width, NODE.height, 1, '', 0, now, now)

  db.prepare(
    `insert into agent_journeys (id, title, goal, status, source_client_id, source_agent, model,
       work_context_id, created_at, started_at, updated_at, completed_at, capture_mode, schema_version)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`
  ).run(JOURNEY_ID, 'Batch 5.4 流程', '取消与并发', 'running', CLIENT_ID, 'codex', 'gpt-5',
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
      `b54-k${index + 1}`, now, now, now)
  })
  db.prepare(
    `insert into agent_journey_edges (id, journey_id, from_event_id, to_event_id, relationship_type, created_at)
     values (?,?,?,?,?,?)`
  ).run('b5540000-1111-4111-8111-000000000050', JOURNEY_ID, EVENT_IDS[3], EVENT_IDS[0], 'branch_from', now)
  db.prepare(
    `insert into journey_record_links (id, journey_id, event_id, record_id, relationship_type, created_at, updated_at)
     values (?,?,?,?,?,?,?)`
  ).run('b5540000-1111-4111-8111-000000000051', JOURNEY_ID, EVENT_IDS[0], RECORD_ID, 'references', now, now)

  const placement = db.prepare(
    `insert into canvas_journey_placements (id, canvas_id, journey_id, event_id,
       position_x, position_y, width, height, z_index, collapsed, is_position_manual, updated_at)
     values (?,?,?,?,?,?,?,?,0,?,0,?)`
  )
  placement.run('b5540000-1111-4111-8111-000000000300', CANVAS_ID, JOURNEY_ID, null,
    ORIGIN.x, ORIGIN.y, 1320, 308, 0, now)
  EVENT_IDS.forEach((id, index) => {
    placement.run(`b5540000-1111-4111-8111-00000000031${index}`, CANVAS_ID, JOURNEY_ID, id,
      ORIGIN.x + index * 340, ORIGIN.y, EVENT_W, EVENT_H, 0, now)
  })
  db.close()
}

function placementsSnapshot(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true })
  const rows = db.prepare('select * from canvas_journey_placements order by id').all()
  db.close()
  return JSON.stringify(rows)
}

function nodeRow(dbPath: string): { position_x: number; position_y: number } {
  const db = new Database(dbPath, { readonly: true })
  const row = db.prepare('select position_x, position_y from canvas_nodes where id = ?').get(NODE_ID) as {
    position_x: number; position_y: number
  }
  db.close()
  return row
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

async function readPreview(page: Page): Promise<PreviewState | null> {
  const raw = await page.getAttribute('.canvas-wrap', 'data-journey-preview')
  return raw ? (JSON.parse(raw) as PreviewState) : null
}

async function patchChannel(
  app: ElectronApplication,
  channel: string,
  options?: { delayFirstMs?: number; failFirst?: boolean }
): Promise<{ count: () => Promise<number> }> {
  await app.evaluate(({ ipcMain }, config: {
    channel: string
    options?: { delayFirstMs?: number; failFirst?: boolean }
  }) => {
    const { channel: target, options: opts } = config
    const store = ipcMain as unknown as { __b54Counts?: Record<string, number> }
    store.__b54Counts ??= {}
    const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
    const existing = invokeHandlers.get(target)
    if (!existing) throw new Error(`missing ipc handler: ${target}`)
    const callback = typeof existing === 'function' ? existing : existing.callback
    ipcMain.removeHandler(target)
    ipcMain.handle(target, async (...args: unknown[]) => {
      const n = (store.__b54Counts![target] = (store.__b54Counts![target] ?? 0) + 1)
      if (opts?.delayFirstMs && n === 1) {
        await new Promise((resolve) => setTimeout(resolve, opts.delayFirstMs))
      }
      if (opts?.failFirst && n === 1) throw new Error('simulated ipc failure')
      return callback(...args)
    })
  }, { channel, options })
  return {
    count: () => app.evaluate(({ ipcMain }, target) => {
      const store = ipcMain as unknown as { __b54Counts?: Record<string, number> }
      return store.__b54Counts?.[target] ?? 0
    }, channel)
  }
}

function expectNear(actual: number | undefined, expected: number, tolerance = 2): void {
  expect(actual, `expected ~${expected}, got ${actual}`).toBeGreaterThanOrEqual(expected - tolerance)
  expect(actual, `expected ~${expected}, got ${actual}`).toBeLessThanOrEqual(expected + tolerance)
}

async function beginDrag(page: Page, from: { x: number; y: number }, delta: { x: number; y: number }): Promise<void> {
  const scale = (await readViewport(page)).scale
  const fromScreen = await worldToScreen(page, from)
  await page.mouse.move(fromScreen.x, fromScreen.y)
  await page.mouse.down()
  await page.mouse.move(fromScreen.x + delta.x * scale, fromScreen.y + delta.y * scale, { steps: 12 })
  await page.waitForTimeout(180)
}

async function endDrag(page: Page, waitMs = 700): Promise<void> {
  await page.mouse.up()
  await page.waitForTimeout(waitMs)
}

const GROUP_HANDLE = { x: ORIGIN.x - 18 + 80, y: ORIGIN.y - 70 + 30 }
const EVENT_CENTER = { x: ORIGIN.x + EVENT_W / 2, y: ORIGIN.y + EVENT_H / 2 }
const NODE_CENTER = { x: NODE.x + NODE.width / 2, y: NODE.y + NODE.height / 2 }

test('Group Escape 取消 + stopDrag 不触发持久化、不残留预览', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-b54-cancel-group-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const moveCounter = await patchChannel(app, 'canvas:journey:move')
    const before = placementsSnapshot(fixture.dbPath)
    await beginDrag(page, GROUP_HANDLE, GROUP_DELTA)
    const preview = await readPreview(page)
    expectNear(preview?.origin?.x, ORIGIN.x + GROUP_DELTA.x)
    expectNear(preview?.origin?.y, ORIGIN.y + GROUP_DELTA.y)

    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    expect(await readPreview(page)).toBeNull()
    // 取消后继续移动指针也不得重新启动预览（Konva 已 stopDrag）
    const scale = (await readViewport(page)).scale
    await page.mouse.move((await worldToScreen(page, GROUP_HANDLE)).x + 140 * scale, (await worldToScreen(page, GROUP_HANDLE)).y + 100 * scale, { steps: 6 })
    await page.waitForTimeout(120)
    expect(await readPreview(page)).toBeNull()
    await page.mouse.up()
    await page.waitForTimeout(400)
    await expect(moveCounter.count()).resolves.toBe(0)
    expect(placementsSnapshot(fixture.dbPath)).toBe(before)
  } finally {
    await app.close()
  }
})

test('Event Escape 取消：仅清该事件预览，零 SQLite 写入', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-b54-cancel-event-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const moveCounter = await patchChannel(app, 'canvas:journey:event:move')
    const before = placementsSnapshot(fixture.dbPath)
    await beginDrag(page, EVENT_CENTER, EVENT_DELTA)
    const preview = await readPreview(page)
    expectNear(preview?.events[EVENT_IDS[0]]?.x, ORIGIN.x + EVENT_DELTA.x)
    expect(preview?.origin).toBeNull()

    await page.keyboard.press('Escape')
    await page.mouse.up()
    await page.waitForTimeout(400)
    expect(await readPreview(page)).toBeNull()
    await expect(moveCounter.count()).resolves.toBe(0)
    expect(placementsSnapshot(fixture.dbPath)).toBe(before)
  } finally {
    await app.close()
  }
})

test('Pointer Cancel / 窗口 blur / visibilitychange 均可安全取消', async () => {
  test.setTimeout(180_000)
  const fixture = makeFixture('bp-b54-cancel-lifecycle-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const moveCounter = await patchChannel(app, 'canvas:journey:move')
    const before = placementsSnapshot(fixture.dbPath)

    for (const trigger of ['pointercancel', 'blur', 'visibilitychange'] as const) {
      await beginDrag(page, GROUP_HANDLE, GROUP_DELTA)
      expect(await readPreview(page)).not.toBeNull()
      await page.evaluate((kind) => {
        if (kind === 'visibilitychange') {
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
          document.dispatchEvent(new Event('visibilitychange'))
        } else {
          window.dispatchEvent(kind === 'blur' ? new Event('blur') : new Event('pointercancel'))
        }
      }, trigger)
      await page.waitForTimeout(150)
      expect(await readPreview(page)).toBeNull()
      await page.mouse.up()
      await page.waitForTimeout(200)
    }
    await expect(moveCounter.count()).resolves.toBe(0)
    expect(placementsSnapshot(fixture.dbPath)).toBe(before)
  } finally {
    await app.close()
  }
})

test('画布切换时清理预览且零持久化', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-b54-cancel-switch-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const moveCounter = await patchChannel(app, 'canvas:journey:move')
    const before = placementsSnapshot(fixture.dbPath)
    await beginDrag(page, GROUP_HANDLE, GROUP_DELTA)
    expect(await readPreview(page)).not.toBeNull()

    // 切到第二块画布（程序化点击绕过鼠标仍按住的状态）
    await page.evaluate(() => {
      (document.querySelector('.canvas-back') as HTMLElement | null)?.click()
    })
    await expect(page.locator('.gallery-grid')).toBeVisible()
    await page.locator('.gallery-card__open').nth(1).click()
    await expect(page.locator('.canvas-topbar')).toBeVisible()
    await page.mouse.up()
    await page.waitForTimeout(400)
    expect(await readPreview(page)).toBeNull()
    await expect(moveCounter.count()).resolves.toBe(0)
    expect(placementsSnapshot(fixture.dbPath)).toBe(before)
  } finally {
    await app.close()
  }
})

test('连续快速拖动与旧 IPC 延迟：SQLite 最终为最新位置，无旧响应覆盖', async () => {
  test.setTimeout(180_000)
  const fixture = makeFixture('bp-b54-concurrent-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const moveCounter = await patchChannel(app, 'canvas:journey:move', { delayFirstMs: 500 })
    await beginDrag(page, GROUP_HANDLE, { x: 60, y: 40 })
    await page.mouse.up() // 不等待第一次提交返回即开始第二次拖动
    // 乐观位置已平移 (+60,+40)：第二次拖动手柄跟着移动
    await beginDrag(page, { x: GROUP_HANDLE.x + 60, y: GROUP_HANDLE.y + 40 }, { x: 80, y: 50 })
    await page.mouse.up()
    await page.waitForTimeout(1800)
    await expect(moveCounter.count()).resolves.toBe(2)
    expect(await readPreview(page)).toBeNull()
    const db = new Database(fixture.dbPath, { readonly: true })
    const row = db.prepare('select position_x, position_y, is_position_manual from canvas_journey_placements where canvas_id = ? and event_id is null')
      .get(CANVAS_ID) as { position_x: number; position_y: number; is_position_manual: number }
    db.close()
    expectNear(row.position_x, ORIGIN.x + 140)
    expectNear(row.position_y, ORIGIN.y + 90)
    expect(row.is_position_manual).toBe(1)
  } finally {
    await app.close()
  }
})

test('IPC 失败后恢复：失败回滚，随后提交成功', async () => {
  test.setTimeout(180_000)
  const fixture = makeFixture('bp-b54-ipc-fail-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const moveCounter = await patchChannel(app, 'canvas:journey:move', { failFirst: true })
    const before = placementsSnapshot(fixture.dbPath)
    await beginDrag(page, GROUP_HANDLE, GROUP_DELTA)
    await endDrag(page)
    await expect(moveCounter.count()).resolves.toBe(1)
    expect(placementsSnapshot(fixture.dbPath)).toBe(before)

    // 第二次拖动正常提交（并行 CAS 基线未被污染）
    await beginDrag(page, GROUP_HANDLE, { x: 50, y: 30 })
    await endDrag(page)
    await expect(moveCounter.count()).resolves.toBe(2)
    expect(await readPreview(page)).toBeNull()
    const db = new Database(fixture.dbPath, { readonly: true })
    const row = db.prepare('select position_x, position_y from canvas_journey_placements where canvas_id = ? and event_id is null')
      .get(CANVAS_ID) as { position_x: number; position_y: number }
    db.close()
    expectNear(row.position_x, ORIGIN.x + 50)
    expectNear(row.position_y, ORIGIN.y + 30)
  } finally {
    await app.close()
  }
})

test('Record 拖动期间 Journey Link 实时跟随，松手后零 Journey 写入', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-b54-link-follow-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const journeyMove = await patchChannel(app, 'canvas:journey:move')
    const journeyEventMove = await patchChannel(app, 'canvas:journey:event:move')
    const beforePlacements = placementsSnapshot(fixture.dbPath)
    const beforeNode = nodeRow(fixture.dbPath)

    await beginDrag(page, NODE_CENTER, RECORD_DELTA)
    const preview = await readPreview(page)
    expectNear(preview?.records?.[NODE_ID]?.x, NODE.x + RECORD_DELTA.x)
    expectNear(preview?.records?.[NODE_ID]?.y, NODE.y + RECORD_DELTA.y)
    expect(nodeRow(fixture.dbPath)).toEqual(beforeNode) // 拖动中零 SQLite 写入

    await endDrag(page)
    expect(await readPreview(page)).toBeNull()
    await expect(journeyMove.count()).resolves.toBe(0)
    await expect(journeyEventMove.count()).resolves.toBe(0)
    expect(placementsSnapshot(fixture.dbPath)).toBe(beforePlacements)
    const afterNode = nodeRow(fixture.dbPath)
    expectNear(afterNode.position_x, NODE.x + RECORD_DELTA.x)
    expectNear(afterNode.position_y, NODE.y + RECORD_DELTA.y)
  } finally {
    await app.close()
  }
})
