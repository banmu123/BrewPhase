import { test, expect, _electron as electronLauncher } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations } from '../../src/main/database/migrations'
import { pinLocale } from './locale'

/**
 * Batch 5.3：Journey Group / Event 实时拖动预览验收。
 *
 * 与 `canvas-edge-drag.e2e.spec.ts` 共用同一套真实 Electron + 独立临时 userData +
 * ipcMain 通道计数范式；预览态经 `data-journey-preview` 观测点断言（与 data-viewport
 * 同约定），拖动中零 IPC / 零 SQLite 写入，dragEnd 恰好一次提交并重开保持。
 */
const CANVAS_ID = 'b5530000-1111-4111-8111-000000000001'
const JOURNEY_ID = 'b5530000-1111-4111-8111-000000000002'
const EVENT_IDS = [1, 2, 3, 4].map((i) => `b5530000-1111-4111-8111-00000000010${i}`)
const RECORD_ID = 'b5530000-1111-4111-8111-000000000021'
const NODE_ID = 'b5530000-1111-4111-8111-000000000022'
const CLIENT_ID = 'b5530000-1111-4111-8111-000000000031'
const ORIGIN = { x: 400, y: 300 }
const EVENT_W = 264
const EVENT_H = 160
const DELTA = { x: 90, y: 60 }
const EVENT_DELTA = { x: 60, y: -40 }

type Fixture = { userData: string; dbPath: string }
type PreviewState = {
  journeyId: string
  origin: { x: number; y: number } | null
  events: Record<string, { x: number; y: number }>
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

  db.prepare(
    `insert into canvases (id, name, note, is_sample, created_at, updated_at) values (?,?,?,?,?,?)`
  ).run(CANVAS_ID, 'Batch 5.3 预览验收', '', 0, now, now)
  db.prepare(
    `insert into mcp_clients (id, name, token_hash, scopes, created_at) values (?,?,?,?,?)`
  ).run(CLIENT_ID, 'seed', 'x', '[]', now)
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
  ).run(JOURNEY_ID, 'Batch 5.3 流程', '实时拖动预览', 'running', CLIENT_ID, 'codex', 'gpt-5',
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
      `b53-k${index + 1}`, now, now, now)
  })
  db.prepare(
    `insert into agent_journey_edges (id, journey_id, from_event_id, to_event_id, relationship_type, created_at)
     values (?,?,?,?,?,?)`
  ).run('b5530000-1111-4111-8111-000000000050', JOURNEY_ID, EVENT_IDS[3], EVENT_IDS[0], 'branch_from', now)
  db.prepare(
    `insert into journey_record_links (id, journey_id, event_id, record_id, relationship_type, created_at, updated_at)
     values (?,?,?,?,?,?,?)`
  ).run('b5530000-1111-4111-8111-000000000051', JOURNEY_ID, EVENT_IDS[0], RECORD_ID, 'references', now, now)

  const placement = db.prepare(
    `insert into canvas_journey_placements (id, canvas_id, journey_id, event_id,
       position_x, position_y, width, height, z_index, collapsed, is_position_manual, updated_at)
     values (?,?,?,?,?,?,?,?,0,?,0,?)`
  )
  placement.run('b5530000-1111-4111-8111-000000000300', CANVAS_ID, JOURNEY_ID, null,
    ORIGIN.x, ORIGIN.y, 1320, 308, 0, now)
  EVENT_IDS.forEach((id, index) => {
    placement.run(`b5530000-1111-4111-8111-00000000031${index}`, CANVAS_ID, JOURNEY_ID, id,
      ORIGIN.x + index * 340, ORIGIN.y, EVENT_W, EVENT_H, 0, now)
  })
  db.close()
}

function placementSnapshot(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true })
  const rows = db.prepare('select * from canvas_journey_placements order by id').all()
  db.close()
  return JSON.stringify(rows)
}

function placementRows(dbPath: string): Record<string, { position_x: number; position_y: number; is_position_manual: number }> {
  const db = new Database(dbPath, { readonly: true })
  const rows = db
    .prepare('select event_id, position_x, position_y, is_position_manual from canvas_journey_placements order by id')
    .all() as Array<{ event_id: string | null; position_x: number; position_y: number; is_position_manual: number }>
  db.close()
  const map: Record<string, { position_x: number; position_y: number; is_position_manual: number }> = {}
  for (const row of rows) map[row.event_id ?? 'group'] = row
  return map
}

function businessSnapshot(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true })
  const data = {
    events: db.prepare('select * from agent_journey_events order by id').all(),
    edges: db.prepare('select * from agent_journey_edges order by id').all(),
    links: db.prepare('select * from journey_record_links order by id').all(),
    records: db.prepare('select * from records order by id').all()
  }
  db.close()
  return JSON.stringify(data)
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
  await page.locator('.gallery-card__open').click()
  await expect(page.locator('.canvas-topbar')).toBeVisible()
  await page.getByRole('button', { name: '适配全部内容' }).click()
  await page.waitForTimeout(600)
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

async function readPreview(page: Page): Promise<PreviewState | null> {
  const raw = await page.getAttribute('.canvas-wrap', 'data-journey-preview')
  return raw ? (JSON.parse(raw) as PreviewState) : null
}

async function patchChannel(app: ElectronApplication, channel: string): Promise<{ count: () => Promise<number> }> {
  await app.evaluate(({ ipcMain }, target) => {
    const store = ipcMain as unknown as { __b53Counts?: Record<string, number> }
    store.__b53Counts ??= {}
    const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
    const existing = invokeHandlers.get(target)
    if (!existing) throw new Error(`missing ipc handler: ${target}`)
    ipcMain.removeHandler(target)
    ipcMain.handle(target, async (...args: unknown[]) => {
      store.__b53Counts![target] = (store.__b53Counts![target] ?? 0) + 1
      const callback = typeof existing === 'function' ? existing : existing.callback
      return callback(...args)
    })
  }, channel)
  return {
    count: () => app.evaluate(({ ipcMain }, target) => {
      const store = ipcMain as unknown as { __b53Counts?: Record<string, number> }
      return store.__b53Counts?.[target] ?? 0
    }, channel)
  }
}

function expectNear(actual: number | undefined, expected: number, tolerance = 2): void {
  expect(actual, `expected ~${expected}, got ${actual}`).toBeGreaterThanOrEqual(expected - tolerance)
  expect(actual, `expected ~${expected}, got ${actual}`).toBeLessThanOrEqual(expected + tolerance)
}

async function dragWorld(page: Page, from: { x: number; y: number }, delta: { x: number; y: number }): Promise<void> {
  const scale = (await readViewport(page)).scale
  const fromScreen = await worldToScreen(page, from)
  const toScreen = {
    x: fromScreen.x + delta.x * scale,
    y: fromScreen.y + delta.y * scale
  }
  await page.mouse.move(fromScreen.x, fromScreen.y)
  await page.mouse.down()
  await page.mouse.move(toScreen.x, toScreen.y, { steps: 14 })
  await page.waitForTimeout(180) // 等 rAF flush：实时预览已上屏
}

test('Group 拖动：实时预览同步整组，拖动中零 IPC / 零写库，松手一次提交并保持相对位置', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-b53-group-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const counter = await patchChannel(app, 'canvas:journey:move')
    const beforePlacements = placementSnapshot(fixture.dbPath)
    const beforeBusiness = businessSnapshot(fixture.dbPath)

    // 托盘标题条区域（卡片上方、折叠按钮左侧）是 Group 的拖动命中区
    await dragWorld(page, { x: ORIGIN.x - 18 + 80, y: ORIGIN.y - 70 + 30 }, DELTA)
    const preview = await readPreview(page)
    expect(preview).not.toBeNull()
    expect(preview!.journeyId).toBe(JOURNEY_ID)
    expectNear(preview!.origin?.x, ORIGIN.x + DELTA.x)
    expectNear(preview!.origin?.y, ORIGIN.y + DELTA.y)
    // Group 预览不写任何 Event key
    expect(preview!.events).toEqual({})
    await expect(counter.count()).resolves.toBe(0)
    expect(placementSnapshot(fixture.dbPath)).toBe(beforePlacements)

    await page.mouse.up()
    await page.waitForTimeout(700)
    await expect(counter.count()).resolves.toBe(1)
    expect(await readPreview(page)).toBeNull() // 无残留预览

    const rows = placementRows(fixture.dbPath)
    expectNear(rows.group.position_x, ORIGIN.x + DELTA.x)
    expectNear(rows.group.position_y, ORIGIN.y + DELTA.y)
    expect(rows.group.is_position_manual).toBe(1)
    EVENT_IDS.forEach((id, index) => {
      expectNear(rows[id].position_x, ORIGIN.x + index * 340 + DELTA.x)
      expectNear(rows[id].position_y, ORIGIN.y + DELTA.y)
      expect(rows[id].is_position_manual).toBe(1)
    })
    expect(businessSnapshot(fixture.dbPath)).toBe(beforeBusiness)

    // 重开画布：位置保持，无闪回 / 无残留预览
    await page.locator('.canvas-back').click()
    await expect(page.locator('.gallery-grid')).toBeVisible()
    await page.locator('.gallery-card__open').click()
    await expect(page.locator('.canvas-topbar')).toBeVisible()
    await page.waitForTimeout(300)
    expect(await readPreview(page)).toBeNull()
    const reopened = placementRows(fixture.dbPath)
    expectNear(reopened.group.position_x, ORIGIN.x + DELTA.x)
    expectNear(reopened.group.position_y, ORIGIN.y + DELTA.y)
    expectNear(reopened[EVENT_IDS[0]].position_x, ORIGIN.x + DELTA.x)
    expectNear(reopened[EVENT_IDS[0]].position_y, ORIGIN.y + DELTA.y)
  } finally {
    await app.close()
  }
})

test('Event 拖动：仅该 Event 预览且 Group 不动，拖动中零 IPC / 零写库，松手一次提交', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-b53-event-')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const counter = await patchChannel(app, 'canvas:journey:event:move')
    const beforePlacements = placementSnapshot(fixture.dbPath)
    const beforeBusiness = businessSnapshot(fixture.dbPath)

    // 首个 Event 卡片中心
    await dragWorld(page, { x: ORIGIN.x + EVENT_W / 2, y: ORIGIN.y + EVENT_H / 2 }, EVENT_DELTA)
    const preview = await readPreview(page)
    expect(preview).not.toBeNull()
    expect(preview!.journeyId).toBe(JOURNEY_ID)
    expect(preview!.origin).toBeNull() // 未写 Group key
    expectNear(preview!.events[EVENT_IDS[0]]?.x, ORIGIN.x + EVENT_DELTA.x)
    expectNear(preview!.events[EVENT_IDS[0]]?.y, ORIGIN.y + EVENT_DELTA.y)
    expect(Object.keys(preview!.events)).toEqual([EVENT_IDS[0]])
    await expect(counter.count()).resolves.toBe(0)
    expect(placementSnapshot(fixture.dbPath)).toBe(beforePlacements)

    await page.mouse.up()
    await page.waitForTimeout(700)
    await expect(counter.count()).resolves.toBe(1)
    expect(await readPreview(page)).toBeNull()

    const rows = placementRows(fixture.dbPath)
    expectNear(rows.group.position_x, ORIGIN.x)
    expectNear(rows.group.position_y, ORIGIN.y)
    expect(rows.group.is_position_manual).toBe(0)
    expectNear(rows[EVENT_IDS[0]].position_x, ORIGIN.x + EVENT_DELTA.x)
    expectNear(rows[EVENT_IDS[0]].position_y, ORIGIN.y + EVENT_DELTA.y)
    expect(rows[EVENT_IDS[0]].is_position_manual).toBe(1)
    EVENT_IDS.slice(1).forEach((id, index) => {
      expectNear(rows[id].position_x, ORIGIN.x + (index + 1) * 340)
      expectNear(rows[id].position_y, ORIGIN.y)
      expect(rows[id].is_position_manual).toBe(0)
    })
    expect(businessSnapshot(fixture.dbPath)).toBe(beforeBusiness)

    // 重开画布：位置保持，无残留预览
    await page.locator('.canvas-back').click()
    await expect(page.locator('.gallery-grid')).toBeVisible()
    await page.locator('.gallery-card__open').click()
    await expect(page.locator('.canvas-topbar')).toBeVisible()
    await page.waitForTimeout(300)
    expect(await readPreview(page)).toBeNull()
    const reopened = placementRows(fixture.dbPath)
    expectNear(reopened[EVENT_IDS[0]].position_x, ORIGIN.x + EVENT_DELTA.x)
    expectNear(reopened[EVENT_IDS[0]].position_y, ORIGIN.y + EVENT_DELTA.y)
  } finally {
    await app.close()
  }
})
