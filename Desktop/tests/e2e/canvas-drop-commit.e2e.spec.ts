import { test, expect, _electron as electronLauncher } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations } from '../../src/main/database/migrations'
import { pinLocale } from './locale'

/**
 * Phase 3 Batch 5.7.2：Record Drop 唯一提交入口、局部避让与状态隔离（真实 Electron / IPC / SQLite）。
 *
 * 断言通道次数、数据库行、manual 状态、全组前后快照与失败回滚；
 * 不依赖 UI 动画或参考线作为持久化证据。
 */

const CANVAS_ID = 'b5700000-1111-4111-8111-000000000001'
const CANVAS2_ID = 'b5700000-1111-4111-8111-000000000002'
const DROP_CHANNEL = 'canvas:node:drop'
const MOVE_CHANNEL = 'canvas:node:move'
const GAP = 16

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
  nodeId: 'b5700000-2222-4222-8222-000000000001',
  recordId: 'b5700000-3333-4333-8333-000000000001',
  title: '拖动节点',
  x: 0,
  y: 0
}
const NODE_B: SeedNode = {
  nodeId: 'b5700000-2222-4222-8222-000000000002',
  recordId: 'b5700000-3333-4333-8333-000000000002',
  title: '邻近节点',
  x: 300,
  y: 0
}
const NODE_MANUAL: SeedNode = {
  nodeId: 'b5700000-2222-4222-8222-000000000003',
  recordId: 'b5700000-3333-4333-8333-000000000003',
  title: '手动节点',
  x: 900,
  y: 0,
  manual: true
}
const NODE_FAR: SeedNode = {
  nodeId: 'b5700000-2222-4222-8222-000000000004',
  recordId: 'b5700000-3333-4333-8333-000000000004',
  title: '范围外节点',
  x: 900,
  y: 0,
  width: 240,
  height: 300
}
const NOTE_ID = 'b5700000-4444-4444-8444-000000000001'
const EDGE_ID = 'b5700000-5555-4555-8555-000000000001'
const JOURNEY_ID = 'b5700000-6666-4666-8666-000000000001'
const PLACEMENT_ID = 'b5700000-7777-4777-8777-000000000001'

function makeFixture(name: string): Fixture {
  const userData = mkdtempSync(join(tmpdir(), `${name}-`))
  return { userData, dbPath: join(userData, 'brewphase.db') }
}

function seedFixture(
  name: string,
  nodes: SeedNode[],
  options?: {
    withSecondCanvas?: boolean
    secondNodes?: SeedNode[]
    withNote?: { x: number; y: number; width: number; height: number }
    withJourney?: { x: number; y: number }
    withEdge?: boolean
  }
): Fixture {
  const fixture = makeFixture(name)
  mkdirSync(fixture.userData, { recursive: true })
  const db = new Database(fixture.dbPath)
  db.pragma('busy_timeout = 5000')
  for (const migration of migrations) db.exec(migration.sql)
  db.pragma(`user_version = ${migrations.length}`)
  const now = Date.now()
  db.prepare('insert into canvases (id, name, created_at, updated_at) values (?,?,?,?)').run(
    CANVAS_ID,
    '避让验收画布',
    now,
    now + 1
  )
  if (options?.withSecondCanvas) {
    db.prepare('insert into canvases (id, name, created_at, updated_at) values (?,?,?,?)').run(
      CANVAS2_ID,
      '第二画布',
      now,
      now
    )
  }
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
  insertNodes(CANVAS2_ID, options?.secondNodes ?? [], 100)
  if (options?.withNote) {
    const note = options.withNote
    db.prepare(
      `insert into canvas_notes (id, canvas_id, title, body, position_x, position_y, width, height, created_at, updated_at)
       values (?, ?, '阻挡便签', '', ?, ?, ?, ?, ?, ?)`
    ).run(NOTE_ID, CANVAS_ID, note.x, note.y, note.width, note.height, now, now)
  }
  if (options?.withEdge && nodes.length >= 2) {
    db.prepare(
      `insert into canvas_edges (id, canvas_id, from_node_id, to_node_id, relationship_type, created_at, updated_at)
       values (?, ?, ?, ?, 'related', ?, ?)`
    ).run(
      EDGE_ID,
      CANVAS_ID,
      [nodes[0].nodeId, nodes[1].nodeId].sort()[0],
      [nodes[0].nodeId, nodes[1].nodeId].sort()[1],
      now,
      now
    )
  }
  if (options?.withJourney) {
    db.prepare(
      `insert into agent_journeys (id, title, goal, status, source_client_id, source_agent, model, work_context_id,
         created_at, started_at, updated_at, completed_at, capture_mode, schema_version)
       values (?, 'Journey 障碍', '占用', 'created', ?, 'codex', 'test', null, ?, null, ?, null, 'workflow_summary', 1)`
    ).run(JOURNEY_ID, JOURNEY_ID, now, now)
    db.prepare(
      `insert into canvas_journey_placements (id, canvas_id, journey_id, event_id, position_x, position_y,
         width, height, collapsed, is_position_manual, updated_at)
       values (?, ?, ?, null, ?, ?, 320, 180, 0, 0, ?)`
    ).run(PLACEMENT_ID, CANVAS_ID, JOURNEY_ID, options.withJourney.x, options.withJourney.y, now)
  }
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

async function switchToSecondCanvas(page: Page): Promise<void> {
  await page.locator('.switcher-trigger').click()
  await page.waitForTimeout(150)
  await page.evaluate(() => {
    const target = Array.from(document.querySelectorAll('.switcher-item')).find((item) =>
      (item.textContent ?? '').includes('第二画布')
    )
    ;(target?.querySelector('.switcher-item__main') as HTMLElement | null)?.click()
  })
  await expect(page.locator('.switcher-trigger__name')).toContainText('第二画布')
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
    await page.waitForTimeout(300)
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
  toY: number,
  hold = false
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
  if (!hold) await endDrag(page)
}

async function endDrag(page: Page): Promise<void> {
  await page.mouse.up()
  await page.waitForTimeout(600)
}

async function patchChannel(
  app: ElectronApplication,
  channel: string,
  mode: 'count' | 'fail' | 'delay' = 'count',
  delayMs = 0
): Promise<{ count: () => Promise<number>; lastError: () => Promise<string | undefined> }> {
  await app.evaluate(
    ({ ipcMain }, args) => {
      const store = ipcMain as unknown as {
        __b57Orig?: Record<string, unknown>
        __b57Count?: Record<string, number>
        __b57Error?: Record<string, string | undefined>
        __b57Mode?: Record<string, string>
        __b57Delay?: Record<string, number>
      }
      store.__b57Orig ??= {}
      store.__b57Count ??= {}
      store.__b57Error ??= {}
      store.__b57Mode ??= {}
      store.__b57Delay ??= {}
      const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
      const registered = invokeHandlers.get(args.channel)
      const original =
        typeof registered === 'function'
          ? registered
          : (registered as { callback?: unknown } | undefined)?.callback
      if (typeof original !== 'function') {
        throw new Error(`${args.channel} handler not registered`)
      }
      store.__b57Orig[args.channel] = original
      store.__b57Count[args.channel] = 0
      store.__b57Mode[args.channel] = args.mode
      store.__b57Delay[args.channel] = args.delayMs
      ipcMain.removeHandler(args.channel)
      ipcMain.handle(args.channel, async (event, payload) => {
        store.__b57Count![args.channel] = (store.__b57Count![args.channel] ?? 0) + 1
        if (store.__b57Mode![args.channel] === 'fail') {
          store.__b57Error![args.channel] = 'E2E simulate drop failure'
          throw new Error('E2E simulate drop failure')
        }
        if ((store.__b57Delay![args.channel] ?? 0) > 0) {
          await new Promise((resolve) => setTimeout(resolve, store.__b57Delay![args.channel]))
        }
        try {
          return await (store.__b57Orig![args.channel] as (e: unknown, p: unknown) => unknown)(event, payload)
        } catch (error) {
          store.__b57Error![args.channel] = (error as Error)?.message ?? String(error)
          throw error
        }
      })
    },
    { channel, mode, delayMs }
  )
  return {
    count: () =>
      app.evaluate(
        ({ ipcMain }, target) =>
          (ipcMain as unknown as { __b57Count?: Record<string, number> }).__b57Count?.[target] ?? 0,
        channel
      ),
    lastError: () =>
      app.evaluate(
        ({ ipcMain }, target) =>
          (ipcMain as unknown as { __b57Error?: Record<string, string | undefined> }).__b57Error?.[target],
        channel
      )
  }
}

function nodeRows(dbPath: string, canvasId = CANVAS_ID): NodeRow[] {
  const db = new Database(dbPath, { readonly: true })
  const rows = db
    .prepare(
      `select id, canvas_id, position_x, position_y, width, height, is_position_manual, updated_at
       from canvas_nodes where canvas_id = ? order by id`
    )
    .all(canvasId) as NodeRow[]
  db.close()
  return rows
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

function changeLogCount(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true })
  const count = (db.prepare('select count(*) as c from change_log').get() as { c: number }).c
  db.close()
  return count
}

test('1. 无冲突 Drop：一次 canvas:node:drop、零 canvas:node:move', async () => {
  test.setTimeout(120_000)
  const fixture = seedFixture('bp-b57-clear', [NODE_A, NODE_MANUAL])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const dropPatch = await patchChannel(app, DROP_CHANNEL)
    const movePatch = await patchChannel(app, MOVE_CHANNEL)
    const before = nodeRows(fixture.dbPath)
    const beforeChanges = changeLogCount(fixture.dbPath)
    await dragNode(page, NODE_A, 300, 400)
    expect(await dropPatch.count()).toBe(1)
    expect(await movePatch.count()).toBe(0)
    const afterA = nodeRow(fixture.dbPath, NODE_A.nodeId)
    expect(Math.abs(afterA.position_x - 300)).toBeLessThan(1.5)
    expect(Math.abs(afterA.position_y - 400)).toBeLessThan(1.5)
    expect(afterA.is_position_manual).toBe(1)
    expect(nodeRow(fixture.dbPath, NODE_MANUAL.nodeId)).toEqual(before.find((row) => row.id === NODE_MANUAL.nodeId))
    expect(changeLogCount(fixture.dbPath)).toBe(beforeChanges + 1)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('2+9. 冲突避让：一次 IPC、两行同事务更新与精确 change_log', async () => {
  test.setTimeout(120_000)
  const fixture = seedFixture('bp-b57-resolved', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const dropPatch = await patchChannel(app, DROP_CHANNEL)
    const movePatch = await patchChannel(app, MOVE_CHANNEL)
    const beforeChanges = changeLogCount(fixture.dbPath)
    await dragNode(page, NODE_A, 260, 20)
    expect(await dropPatch.count()).toBe(1)
    expect(await movePatch.count()).toBe(0)
    const rows = nodeRows(fixture.dbPath)
    expect(rows).toHaveLength(2)
    expect(rows[0].updated_at).toBe(rows[1].updated_at)
    expect(changeLogCount(fixture.dbPath)).toBe(beforeChanges + 2)
    const movedB = rows.find((row) => row.id === NODE_B.nodeId)!
    expect(Math.hypot(movedB.position_x - NODE_B.x, movedB.position_y - NODE_B.y)).toBeLessThanOrEqual(320)
    expect(movedB.is_position_manual).toBe(0)
    expect(rows.find((row) => row.id === NODE_A.nodeId)!.is_position_manual).toBe(1)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('3+5. Manual 邻居与局部范围外节点不移动', async () => {
  test.setTimeout(120_000)
  const fixture = seedFixture('bp-b57-manual', [NODE_A, NODE_MANUAL, NODE_FAR])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const dropPatch = await patchChannel(app, DROP_CHANNEL)
    const before = nodeRows(fixture.dbPath)
    await dragNode(page, NODE_A, 20, 20)
    expect(await dropPatch.count()).toBe(1)
    const after = nodeRows(fixture.dbPath)
    for (const id of [NODE_MANUAL.nodeId, NODE_FAR.nodeId]) {
      expect(after.find((row) => row.id === id)).toEqual(before.find((row) => row.id === id))
    }
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('4. Notes 与 Journey 静态障碍不被穿越', async () => {
  test.setTimeout(120_000)
  const obstacleNode: SeedNode = { ...NODE_B, x: 248, y: 0, width: 100, height: 100 }
  const fixture = seedFixture('bp-b57-obstacle', [NODE_A, obstacleNode], {
    withNote: { x: 240, y: 196, width: 200, height: 100 },
    withJourney: { x: -260, y: -100 }
  })
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const dropPatch = await patchChannel(app, DROP_CHANNEL)
    await dragNode(page, NODE_A, 20, 20)
    expect(await dropPatch.count()).toBe(1)
    const moved = nodeRow(fixture.dbPath, obstacleNode.nodeId)
    const note = { x: 240, y: 196, width: 200, height: 100 }
    const overlapsNote =
      moved.position_x < note.x + note.width + GAP &&
      note.x < moved.position_x + moved.width + GAP &&
      moved.position_y < note.y + note.height + GAP &&
      note.y < moved.position_y + moved.height + GAP
    expect(overlapsNote).toBe(false)
    // Journey 托盘 [origin-18, origin-70, 320, 88] = [-278,-170,320,88]
    const tray = { x: -278, y: -170, width: 320, height: 88 }
    const overlapsJourney =
      moved.position_x < tray.x + tray.width + GAP &&
      tray.x < moved.position_x + moved.width + GAP &&
      moved.position_y < tray.y + tray.height + GAP &&
      tray.y < moved.position_y + moved.height + GAP
    expect(overlapsJourney).toBe(false)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('6. degraded：完全封闭时用户 Drop 仍成功且只移动被拖节点', async () => {
  test.setTimeout(120_000)
  const blockers: SeedNode[] = [
    { ...NODE_A, nodeId: 'b5700000-2222-4222-8222-000000000011', recordId: 'b5700000-3333-4333-8333-000000000011', x: 256, y: 0, width: 100, height: 100, manual: true },
    { ...NODE_A, nodeId: 'b5700000-2222-4222-8222-000000000012', recordId: 'b5700000-3333-4333-8333-000000000012', x: 0, y: 196, width: 100, height: 100, manual: true },
    { ...NODE_A, nodeId: 'b5700000-2222-4222-8222-000000000013', recordId: 'b5700000-3333-4333-8333-000000000013', x: -116, y: 0, width: 100, height: 100, manual: true },
    { ...NODE_A, nodeId: 'b5700000-2222-4222-8222-000000000014', recordId: 'b5700000-3333-4333-8333-000000000014', x: 0, y: -116, width: 100, height: 100, manual: true },
    { ...NODE_A, nodeId: 'b5700000-2222-4222-8222-000000000015', recordId: 'b5700000-3333-4333-8333-000000000015', x: -232, y: 0, width: 100, height: 100, manual: true },
    { ...NODE_A, nodeId: 'b5700000-2222-4222-8222-000000000016', recordId: 'b5700000-3333-4333-8333-000000000016', x: 0, y: 312, width: 100, height: 100, manual: true },
    { ...NODE_A, nodeId: 'b5700000-2222-4222-8222-000000000017', recordId: 'b5700000-3333-4333-8333-000000000017', x: 0, y: -232, width: 100, height: 100, manual: true }
  ]
  const movable: SeedNode = { ...NODE_B, x: 0, y: 0, width: 100, height: 100 }
  const fixture = seedFixture('bp-b57-degraded', [NODE_A, movable, ...blockers])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const dropPatch = await patchChannel(app, DROP_CHANNEL)
    await dragNode(page, NODE_A, 20, 20)
    expect(await dropPatch.count()).toBe(1)
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).is_position_manual).toBe(1)
    expect(nodeRow(fixture.dbPath, movable.nodeId)).toMatchObject({ position_x: 0, position_y: 0, is_position_manual: 0 })
    expect(changeLogCount(fixture.dbPath)).toBe(1)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('7. CAS 冲突：过期 DragStart 基线返回 stale_drop 且零部分写入', async () => {
  test.setTimeout(120_000)
  const fixture = seedFixture('bp-b57-cas', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    await patchChannel(app, DROP_CHANNEL)
    const before = nodeRows(fixture.dbPath)
    const beforeChanges = changeLogCount(fixture.dbPath)
    // 直接以过期基线调用 Main Handler（模拟拖动期间外部修改了同一个节点）。
    const status = await app.evaluate(async ({ ipcMain }, payload) => {
      const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
      const registered = invokeHandlers.get('canvas:node:drop')
      const handler =
        typeof registered === 'function'
          ? registered
          : (registered as { callback?: (e: unknown, p: unknown) => unknown } | undefined)?.callback
      const result = (await handler!({ senderFrame: { parent: null, url: 'file://' } }, payload)) as {
        status: string
        applied: unknown[]
      }
      return { status: result.status, applied: result.applied.length }
    }, {
      canvasId: CANVAS_ID,
      nodeId: NODE_A.nodeId,
      operationId: 'b5700000-8888-4888-8888-000000000001',
      targetX: 300,
      targetY: 400,
      expectedPositionX: NODE_A.x + 1,
      expectedPositionY: NODE_A.y,
      expectedIsPositionManual: false,
      expectedWidth: 240,
      expectedHeight: 180
    })
    expect(status).toEqual({ status: 'stale_drop', applied: 0 })
    expect(nodeRows(fixture.dbPath)).toEqual(before)
    expect(changeLogCount(fixture.dbPath)).toBe(beforeChanges)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('8. 持久化失败：整组恢复到数据库权威快照', async () => {
  test.setTimeout(120_000)
  const fixture = seedFixture('bp-b57-fail', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const dropPatch = await patchChannel(app, DROP_CHANNEL, 'fail')
    const before = nodeRows(fixture.dbPath)
    const beforeChanges = changeLogCount(fixture.dbPath)
    await dragNode(page, NODE_A, 260, 20)
    expect(await dropPatch.count()).toBe(1)
    expect(nodeRows(fixture.dbPath)).toEqual(before)
    expect(changeLogCount(fixture.dbPath)).toBe(beforeChanges)
    expect(await dropPatch.lastError()).toContain('E2E simulate drop failure')
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('10+13. 连续 Drop 与关联线保持正确', async () => {
  test.setTimeout(150_000)
  const fixture = seedFixture('bp-b57-chain', [NODE_A, NODE_B], { withEdge: true })
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const dropPatch = await patchChannel(app, DROP_CHANNEL)
    await dragNode(page, NODE_A, 260, 20)
    expect(await dropPatch.count()).toBe(1)
    const first = nodeRows(fixture.dbPath)
    await dragNode(
      page,
      {
        x: first.find((row) => row.id === NODE_A.nodeId)!.position_x,
        y: first.find((row) => row.id === NODE_A.nodeId)!.position_y
      },
      600,
      500
    )
    expect(await dropPatch.count()).toBe(2)
    const db = new Database(fixture.dbPath, { readonly: true })
    const edgeRow = db.prepare('select from_node_id, to_node_id from canvas_edges where id = ?').get(EDGE_ID)
    db.close()
    expect(edgeRow).toBeDefined()
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).is_position_manual).toBe(1)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('12. Drop 响应延迟期间切换画布：旧响应不污染新画布', async () => {
  test.setTimeout(150_000)
  const secondA: SeedNode = {
    nodeId: 'b5700000-2222-4222-8222-000000000021',
    recordId: 'b5700000-3333-4333-8333-000000000021',
    title: '第二画布节点',
    x: 100,
    y: 100
  }
  const fixture = seedFixture('bp-b57-switch', [NODE_A, NODE_B], {
    withSecondCanvas: true,
    secondNodes: [secondA]
  })
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const dropPatch = await patchChannel(app, DROP_CHANNEL, 'delay', 900)
    await dragNode(page, NODE_A, 260, 20)
    expect(await dropPatch.count()).toBe(1)
    // 响应尚未返回即切换画布。
    await switchToSecondCanvas(page)
    await page.waitForTimeout(1200)
    expect(await dropPatch.count()).toBe(1)
    // 旧画布落库完成，新画布节点与几何完全不受影响。
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).is_position_manual).toBe(1)
    expect(nodeRow(fixture.dbPath, secondA.nodeId)).toMatchObject({
      canvas_id: CANVAS2_ID,
      position_x: 100,
      position_y: 100,
      is_position_manual: 0
    })
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('14. 0.5x / 1x / 2x 缩放下结果一致', async () => {
  test.setTimeout(240_000)
  for (const scale of [0.5, 1, 2]) {
    const fixture = seedFixture(`bp-b57-zoom-${scale}`, [NODE_A, NODE_B])
    const { app, page } = await launch(fixture)
    try {
      await enterCanvas(page)
      await setZoom(page, scale, { x: 100, y: 100 })
      const dropPatch = await patchChannel(app, DROP_CHANNEL)
      await dragNode(page, NODE_A, 260, 20)
      expect(await dropPatch.count()).toBe(1)
      const rows = nodeRows(fixture.dbPath)
      expect(rows[0].updated_at).toBe(rows[1].updated_at)
      expect(
        rows.some(
          (row) =>
            row.id === NODE_B.nodeId &&
            (row.position_x !== NODE_B.x || row.position_y !== NODE_B.y)
        )
      ).toBe(true)
    } finally {
      await app.close()
      rmSync(fixture.userData, { recursive: true, force: true })
    }
  }
})
