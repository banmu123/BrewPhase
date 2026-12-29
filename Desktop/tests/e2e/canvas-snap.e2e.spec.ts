import { test, expect, _electron as electronLauncher } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations } from '../../src/main/database/migrations'
import { pinLocale } from './locale'

/**
 * Phase 3 Batch 5.6：Record 节点拖拽软吸附与对齐参考线（真实 Electron / SQLite）。
 *
 * 覆盖：
 * - A 边缘吸附：参考线出现、吸附、松手后 SQLite 与预览一致；
 * - B 水平中心线吸附；
 * - C 超过阈值不吸附、不显示参考线；
 * - D 0.5x / 1x / 2x 下 10 屏幕像素阈值语义一致；
 * - E 持久化边界：拖动中 `canvas:node:drop` = 0、松手 = 1，其他节点 / 便签 / 边 / Journey 表不变；
 * - F 参考线生命周期：松手 / Escape / pointercancel / 切换画布后无残留；
 * - G 缩放手柄回归（Step 0 P1）：拖手柄不改 position、不发 node:move、resize 恰好一次。
 */

const CANVAS_ID = 'b5600000-1111-4111-8111-000000000001'
const CANVAS2_ID = 'b5600000-1111-4111-8111-000000000002'
const NODE_A_ID = 'b5600000-2222-4222-8222-000000000001'
const NODE_B_ID = 'b5600000-2222-4222-8222-000000000002'
const RECORD_A_ID = 'b5600000-3333-4333-8333-000000000001'
const RECORD_B_ID = 'b5600000-3333-4333-8333-000000000002'
const NOTE_ID = 'b5600000-4444-4444-8444-000000000001'
const EDGE_ID = 'b5600000-5555-4555-8555-000000000001'
const NODE_C_ID = 'b5600000-2222-4222-8222-000000000003'
const NODE_D_ID = 'b5600000-2222-4222-8222-000000000004'
const RECORD_C_ID = 'b5600000-3333-4333-8333-000000000003'
const RECORD_D_ID = 'b5600000-3333-4333-8333-000000000004'

const NODE_MOVE = 'canvas:node:drop'
const NODE_RESIZE = 'canvas:node:resize'

type Fixture = { userData: string; dbPath: string }
type SeedNode = {
  nodeId: string
  recordId: string
  title: string
  x: number
  y: number
  width: number
  height: number
}
type Guide = {
  axis: 'x' | 'y'
  position: number
  movingAnchor: string
  candidateAnchor: string
  candidateId: string
  delta: number
}

const NODE_A: SeedNode = {
  nodeId: NODE_A_ID,
  recordId: RECORD_A_ID,
  title: '节点甲',
  x: 100,
  y: 120,
  width: 240,
  height: 180
}
const NODE_B: SeedNode = {
  nodeId: NODE_B_ID,
  recordId: RECORD_B_ID,
  title: '节点乙',
  x: 560,
  y: 120,
  width: 240,
  height: 180
}
const NODE_C: SeedNode = {
  nodeId: NODE_C_ID,
  recordId: RECORD_C_ID,
  title: '节点丙',
  x: 100,
  y: 120,
  width: 240,
  height: 180
}
const NODE_D: SeedNode = {
  nodeId: NODE_D_ID,
  recordId: RECORD_D_ID,
  title: '节点丁',
  x: 500,
  y: 120,
  width: 240,
  height: 180
}

function makeFixture(name: string): Fixture {
  const userData = mkdtempSync(join(tmpdir(), `${name}-`))
  return { userData, dbPath: join(userData, 'brewphase.db') }
}

function seedFixture(
  name: string,
  nodes: SeedNode[],
  options?: { withNoteAndEdge?: boolean; withSecondCanvas?: boolean; secondNodes?: SeedNode[] }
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
    '吸附验收画布',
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
     values (?, ?, ?, ?, ?, ?, ?, 0, '', 0, ?, ?)`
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
        node.width,
        node.height,
        now + baseIndex + index,
        now + baseIndex + index
      )
    })
  }
  insertNodes(CANVAS_ID, nodes, 0)
  insertNodes(CANVAS2_ID, options?.secondNodes ?? [], 100)
  if (options?.withNoteAndEdge && nodes.length >= 2) {
    db.prepare(
      `insert into canvas_notes (id, canvas_id, title, body, position_x, position_y, width, height, created_at, updated_at)
       values (?, ?, '便签', '保持不动', 100, 420, 220, 180, ?, ?)`
    ).run(NOTE_ID, CANVAS_ID, now, now)
    const [first, second] = nodes
    const [fromId, toId] = [first.nodeId, second.nodeId].sort()
    db.prepare(
      `insert into canvas_edges (id, canvas_id, from_node_id, to_node_id, relationship_type, created_at, updated_at)
       values (?, ?, ?, ?, 'related', ?, ?)`
    ).run(EDGE_ID, CANVAS_ID, fromId, toId, now, now)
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
  const scale = (await readViewport(page)).scale
  expect(Math.abs(scale - targetScale), `zoom ${targetScale}x got ${scale}`).toBeLessThan(0.05)
}

async function readSnapGuides(page: Page): Promise<Guide[] | null> {
  const raw = await page.getAttribute('.canvas-wrap', 'data-snap-guides')
  if (!raw) return null
  return JSON.parse(raw) as Guide[]
}

/** 在主进程包一层指定 IPC 通道：统计调用次数（不改变原 handler 行为）。 */
async function patchChannelCount(
  app: ElectronApplication,
  channel: string
): Promise<{ count: () => Promise<number> }> {
  await app.evaluate(({ ipcMain }, target) => {
    const store = ipcMain as unknown as {
      __b56Counts?: Record<string, number>
      __b56Handlers?: Record<string, unknown>
    }
    store.__b56Counts ??= {}
    store.__b56Handlers ??= {}
    const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
    const registered = invokeHandlers.get(target)
    const original =
      typeof registered === 'function'
        ? registered
        : (registered as { callback?: unknown } | undefined)?.callback
    if (typeof original !== 'function') {
      throw new Error(`${target} handler not registered (value type: ${typeof registered})`)
    }
    store.__b56Handlers[target] = original
    store.__b56Counts[target] = 0
    ipcMain.removeHandler(target)
    ipcMain.handle(target, async (event, args) => {
      store.__b56Counts![target] = (store.__b56Counts![target] ?? 0) + 1
      return (store.__b56Handlers![target] as (event: unknown, args: unknown) => unknown)(event, args)
    })
  }, channel)
  return {
    count: () =>
      app.evaluate(
        ({ ipcMain }, target) =>
          (ipcMain as unknown as { __b56Counts?: Record<string, number> }).__b56Counts?.[target] ?? 0,
        channel
      )
  }
}

type NodeRow = {
  id: string
  position_x: number
  position_y: number
  width: number
  height: number
  is_position_manual: number
}

function nodeRows(dbPath: string): NodeRow[] {
  const db = new Database(dbPath, { readonly: true })
  const rows = db
    .prepare(
      `select id, position_x, position_y, width, height, is_position_manual
       from canvas_nodes order by id`
    )
    .all() as NodeRow[]
  db.close()
  return rows
}

function nodeRow(dbPath: string, nodeId: string): NodeRow {
  const db = new Database(dbPath, { readonly: true })
  const row = db
    .prepare(
      `select id, position_x, position_y, width, height, is_position_manual
       from canvas_nodes where id = ?`
    )
    .get(nodeId) as NodeRow
  db.close()
  return row
}

/** 与本次拖拽无关的数据快照：便签 / 边 / Journey 全部表 / 原始记录。 */
function snapshotUnrelatedTables(dbPath: string): Record<string, unknown[]> {
  const db = new Database(dbPath, { readonly: true })
  const tables = [
    'canvas_notes',
    'canvas_edges',
    'canvas_journey_placements',
    'agent_journey_events',
    'agent_journey_edges',
    'journey_record_links',
    'records'
  ]
  const snapshot: Record<string, unknown[]> = {}
  for (const table of tables) {
    snapshot[table] = db.prepare(`select * from ${table} order by id`).all()
  }
  db.close()
  return snapshot
}

async function beginWorldDrag(
  page: Page,
  fromWorld: { x: number; y: number },
  toWorld: { x: number; y: number },
  steps = 14
): Promise<void> {
  const from = await worldToScreen(page, fromWorld)
  const to = await worldToScreen(page, toWorld)
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps })
  await page.waitForTimeout(240)
}

async function endDrag(page: Page): Promise<void> {
  await page.mouse.up()
  await page.waitForTimeout(750)
}

// ---------------------------------------------------------------------------
// 场景 A + E：左边缘吸附、参考线、单次持久化、其他数据边界
// ---------------------------------------------------------------------------
test('A+E：左边缘吸附、参考线与单次持久化边界', async () => {
  test.setTimeout(120_000)
  const fixture = seedFixture('bp-snap-a', [NODE_A, NODE_B], { withNoteAndEdge: true })
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 380, y: 210 })
    const move = await patchChannelCount(app, NODE_MOVE)
    const beforeUnrelated = snapshotUnrelatedTables(fixture.dbPath)
    const beforeRows = nodeRows(fixture.dbPath)

    // 原始位置：A.x = B.x + 6（左边缘在阈值 10 内）。
    // Batch 5.7.2 起 Drop 会触发局部避让：将 A 落在 B 下方 40px（> gap 16），
    // 使本次「吸附 + 单次持久化 + 其他节点/表不变」边界用例不被邻居避让干扰。
    const rawX = NODE_B.x + 6
    const rawY = NODE_B.y + NODE_B.height + 40
    const fromWorld = { x: NODE_A.x + NODE_A.width / 2, y: NODE_A.y + NODE_A.height / 2 }
    const toWorld = { x: rawX + NODE_A.width / 2, y: rawY + NODE_A.height / 2 }
    await beginWorldDrag(page, fromWorld, toWorld)

    await expect.poll(async () => (await readSnapGuides(page))?.length ?? 0).toBeGreaterThan(0)
    const guides = (await readSnapGuides(page))!
    expect(guides).toHaveLength(1)
    expect(guides[0]).toMatchObject({
      axis: 'x',
      position: NODE_B.x,
      movingAnchor: 'start',
      candidateAnchor: 'start',
      candidateId: NODE_B_ID
    })
    expect(guides[0].delta).toBeLessThan(0)
    await expect(move.count()).resolves.toBe(0)
    expect(nodeRow(fixture.dbPath, NODE_A_ID).position_x).toBe(NODE_A.x)

    await endDrag(page)
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    await expect(move.count()).resolves.toBe(1)

    const rowA = nodeRow(fixture.dbPath, NODE_A_ID)
    expect(Math.abs(rowA.position_x - NODE_B.x)).toBeLessThan(0.02)
    expect(Math.abs(rowA.position_y - rawY)).toBeLessThan(1.5)
    expect(rowA.is_position_manual).toBe(1)

    const afterRows = nodeRows(fixture.dbPath)
    expect(afterRows.find((row) => row.id === NODE_B_ID)).toEqual(
      beforeRows.find((row) => row.id === NODE_B_ID)
    )
    expect(afterRows.find((row) => row.id === NODE_A_ID)!.position_x).not.toBe(NODE_A.x)
    expect(snapshotUnrelatedTables(fixture.dbPath)).toEqual(beforeUnrelated)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 场景 B：水平中心线吸附（不同宽度，排除边缘对齐巧合）
// ---------------------------------------------------------------------------
test('B：水平中心线吸附', async () => {
  test.setTimeout(120_000)
  const wideB: SeedNode = { ...NODE_B, width: 300 }
  const fixture = seedFixture('bp-snap-b', [NODE_A, wideB])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 380, y: 210 })
    const move = await patchChannelCount(app, NODE_MOVE)

    // B 中心 x = 560 + 150 = 710；A 宽 240 → A.x = 590 时中心对齐。
    // 原始放 594：中心距对齐线 4px；左右边缘分别差 34 / 26px，不满足阈值。
    const rawX = 594
    const rawY = NODE_A.y + 40
    await beginWorldDrag(
      page,
      { x: NODE_A.x + NODE_A.width / 2, y: NODE_A.y + NODE_A.height / 2 },
      { x: rawX + NODE_A.width / 2, y: rawY + NODE_A.height / 2 }
    )
    await expect.poll(async () => (await readSnapGuides(page))?.length ?? 0).toBeGreaterThan(0)
    const guides = (await readSnapGuides(page))!
    expect(guides).toHaveLength(1)
    expect(guides[0]).toMatchObject({
      axis: 'x',
      position: NODE_B.x + wideB.width / 2,
      movingAnchor: 'center',
      candidateAnchor: 'center',
      candidateId: NODE_B_ID
    })
    await expect(move.count()).resolves.toBe(0)
    await endDrag(page)
    await expect(move.count()).resolves.toBe(1)
    const rowA = nodeRow(fixture.dbPath, NODE_A_ID)
    expect(Math.abs(rowA.position_x - 590)).toBeLessThan(0.02)
    expect(Math.abs(rowA.position_y - rawY)).toBeLessThan(1.5)
    expect(rowA.is_position_manual).toBe(1)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 场景 C：超过阈值不吸附、不显示参考线
// ---------------------------------------------------------------------------
test('C：超过阈值不吸附、不显示参考线', async () => {
  test.setTimeout(120_000)
  const fixture = seedFixture('bp-snap-c', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 380, y: 210 })
    const move = await patchChannelCount(app, NODE_MOVE)

    const rawX = NODE_B.x + 30 // 30px > 10px 阈值
    const rawY = NODE_A.y + 40
    await beginWorldDrag(
      page,
      { x: NODE_A.x + NODE_A.width / 2, y: NODE_A.y + NODE_A.height / 2 },
      { x: rawX + NODE_A.width / 2, y: rawY + NODE_A.height / 2 }
    )
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    await expect(move.count()).resolves.toBe(0)
    await endDrag(page)
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    await expect(move.count()).resolves.toBe(1)
    const rowA = nodeRow(fixture.dbPath, NODE_A_ID)
    expect(Math.abs(rowA.position_x - rawX)).toBeLessThan(1.5)
    expect(Math.abs(rowA.position_y - rawY)).toBeLessThan(1.5)
    expect(rowA.is_position_manual).toBe(1)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 场景 D：缩放 0.5x / 1x / 2x —— 相同屏幕距离 7px 吸附、12px 不吸附
// ---------------------------------------------------------------------------
async function zoomSnapCase(scale: number): Promise<void> {
  const zoomA: SeedNode = { ...NODE_A, x: -300, y: -90 }
  // Batch 5.7.2 起 Drop 会触发局部避让：B 与首次吸附后的 A 保持 50px 垂直间距（> gap 16），
  // 使本用例专注验证缩放下的吸附阈值与屏幕像素语义，不被避让位移改写候选集合。
  const zoomB: SeedNode = { ...NODE_B, x: 20, y: 140 }
  const fixture = seedFixture(`bp-snap-zoom-${String(scale).replace('.', '-')}`, [zoomA, zoomB])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, scale, { x: -20, y: 25 })
    const move = await patchChannelCount(app, NODE_MOVE)

    // 第一次：A 左边缘距 B 左边缘 6.5~6.75 屏幕像素（= 7/scale - 0.5 世界坐标）→ 吸附到 B.x。
    // 减 0.5 世界单位用于打破等宽节点 start/center/end 完全并列时的浮点噪声。
    const insideRawX = zoomB.x + 7 / scale - 0.5
    await beginWorldDrag(
      page,
      { x: zoomA.x + zoomA.width / 2, y: zoomA.y + zoomA.height / 2 },
      { x: insideRawX + zoomA.width / 2, y: zoomA.y + zoomA.height / 2 }
    )
    await expect.poll(async () => (await readSnapGuides(page))?.length ?? 0).toBeGreaterThan(0)
    const guides = (await readSnapGuides(page))!
    expect(guides[0]).toMatchObject({
      axis: 'x',
      position: zoomB.x,
      movingAnchor: 'start',
      candidateAnchor: 'start',
      candidateId: NODE_B_ID
    })
    await expect(move.count()).resolves.toBe(0)
    await endDrag(page)
    await expect(move.count()).resolves.toBe(1)
    const afterFirst = nodeRow(fixture.dbPath, NODE_A_ID)
    expect(Math.abs(afterFirst.position_x - zoomB.x)).toBeLessThan(0.05)
    expect(Math.abs(afterFirst.position_y - zoomA.y)).toBeLessThan(1.5)

    // 第二次：从吸附位置挪到 12 屏幕像素外（= 12/scale 世界坐标）→ 不吸附
    const outsideRawX = zoomB.x + 12 / scale
    // 第一次吸附后 A 与 B 在 x 上重合，从 A 顶部未与 B 重叠的窄条按下，避免命中上层 B
    await beginWorldDrag(
      page,
      { x: afterFirst.position_x + 40, y: zoomA.y + 15 },
      { x: outsideRawX + 40, y: zoomA.y + 15 }
    )
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    await expect(move.count()).resolves.toBe(1)
    await endDrag(page)
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    await expect(move.count()).resolves.toBe(2)
    const afterSecond = nodeRow(fixture.dbPath, NODE_A_ID)
    expect(Math.abs(afterSecond.position_x - outsideRawX)).toBeLessThan(1.5)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
}

test('D：缩放 0.5x 下 10 屏幕像素阈值一致', async () => {
  test.setTimeout(150_000)
  await zoomSnapCase(0.5)
})

test('D：缩放 1x 下 10 屏幕像素阈值一致', async () => {
  test.setTimeout(150_000)
  await zoomSnapCase(1)
})

test('D：缩放 2x 下 10 屏幕像素阈值一致', async () => {
  test.setTimeout(150_000)
  await zoomSnapCase(2)
})

// ---------------------------------------------------------------------------
// 场景 F：参考线生命周期（松手 / Escape / pointercancel / 切换画布）
// ---------------------------------------------------------------------------
test('F：参考线生命周期：松手、Escape、pointercancel、切换画布均无残留', async () => {
  test.setTimeout(150_000)
  const fixture = seedFixture('bp-snap-f', [NODE_A, NODE_B], { withSecondCanvas: true })
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 380, y: 210 })
    const move = await patchChannelCount(app, NODE_MOVE)

    /**
     * 从 A 底部未与 B 重叠的窄条按下（A 吸附到 B 左边缘后会在 x 上重合，
     * 必须避开被 B 覆盖的区域，否则会命中上层节点 B）；指针只横向移动 dx，
     * 得到目标原始 A.x = NODE_B.x + offsetX。
     */
    const beginAEdgeDrag = async (offsetX: number, extraDy = 0) => {
      const current = nodeRow(fixture.dbPath, NODE_A_ID)
      const start = { x: current.position_x + 40, y: current.position_y + NODE_A.height - 20 }
      const dx = NODE_B.x + offsetX - current.position_x
      await beginWorldDrag(
        page,
        start,
        { x: start.x + dx, y: start.y + extraDy }
      )
    }

    // 1) Escape：拖动中出现参考线 → Escape 清除 → 继续移动不重新出现 → 松手仍无
    const firstStart = { x: NODE_A.x + 40, y: NODE_A.y + NODE_A.height - 20 }
    const firstDx = NODE_B.x + 6 - NODE_A.x
    await beginWorldDrag(
      page,
      firstStart,
      { x: firstStart.x + firstDx, y: firstStart.y + 40 }
    )
    const firstScreen = await worldToScreen(page, {
      x: firstStart.x + firstDx,
      y: firstStart.y + 40
    })
    await expect.poll(async () => (await readSnapGuides(page))?.length ?? 0).toBeGreaterThan(0)
    await page.keyboard.press('Escape')
    await expect.poll(async () => await readSnapGuides(page)).toBeNull()
    const viewport = await readViewport(page)
    await page.mouse.move(firstScreen.x + 5 * viewport.scale, firstScreen.y + 5 * viewport.scale, {
      steps: 4
    })
    await page.waitForTimeout(200)
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    await endDrag(page)
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    const afterEscape = nodeRow(fixture.dbPath, NODE_A_ID)
    expect(afterEscape.is_position_manual).toBe(1)

    // 2) pointercancel：重新拖到吸附区 → 参考线出现 → 事件中断清除
    await beginAEdgeDrag(6)
    await expect.poll(async () => (await readSnapGuides(page))?.length ?? 0).toBeGreaterThan(0)
    await page.evaluate(() => window.dispatchEvent(new Event('pointercancel')))
    await expect.poll(async () => await readSnapGuides(page)).toBeNull()
    await endDrag(page)
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    const afterCancel = nodeRow(fixture.dbPath, NODE_A_ID)
    expect(afterCancel.is_position_manual).toBe(1)
    const rowsBeforeSwitch = nodeRows(fixture.dbPath)

    // 3) 切换画布：参考线出现时切到第二画布 → 无残留
    await beginAEdgeDrag(-6)
    await expect.poll(async () => (await readSnapGuides(page))?.length ?? 0).toBeGreaterThan(0)
    await page.evaluate(() => {
      const trigger = document.querySelector('.switcher-trigger') as HTMLElement | null
      trigger?.click()
    })
    await page.waitForTimeout(150)
    await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.switcher-item'))
      const target = items.find((item) => item.textContent?.includes('第二画布'))
      ;(target?.querySelector('.switcher-item__main') as HTMLElement | null)?.click()
    })
    await expect.poll(async () => await readSnapGuides(page)).toBeNull()
    await expect(page.locator('.switcher-trigger__name')).toContainText('第二画布')
    await page.mouse.up()
    await page.waitForTimeout(300)
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    // 切换画布中断第三次拖动：不应产生额外位置写入或数据变化
    expect(nodeRows(fixture.dbPath)).toEqual(rowsBeforeSwitch)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 场景 G：缩放手柄回归（Step 0 P1）
// ---------------------------------------------------------------------------
test('G：拖缩放手柄只改尺寸、不改位置、不发 node:move', async () => {
  test.setTimeout(120_000)
  const fixture = seedFixture('bp-snap-g', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 380, y: 210 })
    const move = await patchChannelCount(app, NODE_MOVE)
    const resize = await patchChannelCount(app, NODE_RESIZE)

    // 选中节点 A，右下角出现缩放手柄
    await expect(async () => {
      const corner = await worldToScreen(page, { x: NODE_A.x + 18, y: NODE_A.y + 18 })
      await page.mouse.click(corner.x, corner.y)
      await page.waitForTimeout(260)
      await expect(page.locator('.node-panel')).toBeVisible({ timeout: 400 })
    }).toPass({ timeout: 15_000 })

    // 手柄矩形：x = width - 8, y = height - 8, 13×13 → 中心 (width - 1.5, height - 1.5)
    const handleWorld = {
      x: NODE_A.x + NODE_A.width - 1.5,
      y: NODE_A.y + NODE_A.height - 1.5
    }
    const delta = { x: 60, y: 40 }
    await beginWorldDrag(
      page,
      handleWorld,
      { x: handleWorld.x + delta.x, y: handleWorld.y + delta.y },
      10
    )
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    await expect(move.count()).resolves.toBe(0)
    await endDrag(page)

    await expect(move.count()).resolves.toBe(0)
    await expect(resize.count()).resolves.toBe(1)
    const rowA = nodeRow(fixture.dbPath, NODE_A_ID)
    expect(rowA.position_x).toBe(NODE_A.x)
    expect(rowA.position_y).toBe(NODE_A.y)
    expect(Math.abs(rowA.width - (NODE_A.width + delta.x))).toBeLessThanOrEqual(2)
    expect(Math.abs(rowA.height - (NODE_A.height + delta.y))).toBeLessThanOrEqual(2)
    expect(rowA.is_position_manual).toBe(0)
    expect(nodeRow(fixture.dbPath, NODE_B_ID)).toMatchObject({
      position_x: NODE_B.x,
      position_y: NODE_B.y,
      width: NODE_B.width,
      height: NODE_B.height,
      is_position_manual: 0
    })
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 场景 H（Batch 5.6.1）：切换画布期间的迟到 dragend 隔离
// ---------------------------------------------------------------------------
test('H：切换画布期间的迟到 dragend 不持久化旧画布、不污染新画布会话', async () => {
  test.setTimeout(150_000)
  const fixture = seedFixture('bp-snap-h', [NODE_A, NODE_B], {
    withSecondCanvas: true,
    secondNodes: [NODE_C, NODE_D]
  })
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 380, y: 210 })
    const move = await patchChannelCount(app, NODE_MOVE)
    const beforeAll = nodeRows(fixture.dbPath)

    // 1) 在旧画布拖动 A 进入吸附区（参考线出现、保持按住鼠标）
    const rawX = NODE_B.x + 6
    const rawY = NODE_A.y + 40
    const targetScreen = await worldToScreen(page, {
      x: rawX + NODE_A.width / 2,
      y: rawY + NODE_A.height / 2
    })
    await beginWorldDrag(
      page,
      { x: NODE_A.x + NODE_A.width / 2, y: NODE_A.y + NODE_A.height / 2 },
      { x: rawX + NODE_A.width / 2, y: rawY + NODE_A.height / 2 }
    )
    await expect.poll(async () => (await readSnapGuides(page))?.length ?? 0).toBeGreaterThan(0)
    expect(await move.count()).toBe(0)

    // 2) 打开第二画布入口
    await page.evaluate(() => {
      ;(document.querySelector('.switcher-trigger') as HTMLElement | null)?.click()
    })
    await page.waitForTimeout(150)

    // 3) 同一任务内切换画布 + 派发 window mouseup：模拟「切画布后旧 Konva 拖动收到迟到 dragend」。
    //    微任务后切换已渲染、activeId effect 已清掉 snapSession / 参考线，但旧节点尚未随下一帧
    //    渲染卸载、Konva 拖动仍存活。旧实现会在 snapSession 缺失时用本地 nodes 重建候选并提交
    //    旧节点；修复后必须在会话缺失 / 画布不符时整段丢弃，且不触碰新画布状态。
    const probe = await page.evaluate(
      async ({ x, y }) => {
        const items = Array.from(document.querySelectorAll('.switcher-item'))
        const target = items.find((item) => item.textContent?.includes('第二画布'))
        ;(target?.querySelector('.switcher-item__main') as HTMLElement | null)?.click()
        // 让 React 提交切换画布的渲染与 effect（activeIdRef 更新、snapSession 清理），
        // 但下一帧尚未渲染卸载旧节点。
        await Promise.resolve()
        const state = {
          popupClosed: document.querySelector('.switcher-pop') === null,
          switcherName: document.querySelector('.switcher-trigger__name')?.textContent ?? null
        }
        window.dispatchEvent(
          new MouseEvent('mouseup', {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: x,
            clientY: y
          })
        )
        return state
      },
      { x: targetScreen.x, y: targetScreen.y }
    )
    expect(probe.popupClosed).toBe(true)
    expect(probe.switcherName).toContain('第二画布')
    await expect(page.locator('.switcher-trigger__name')).toContainText('第二画布')
    await expect.poll(async () => await readSnapGuides(page)).toBeNull()
    await page.waitForTimeout(400)

    // 不经任何持久化：旧画布两节点、新画布两节点数据全部不变
    expect(await move.count()).toBe(0)
    expect(nodeRows(fixture.dbPath)).toEqual(beforeAll)
    await page.mouse.up()
    await page.waitForTimeout(300)
    expect(await move.count()).toBe(0)
    expect(nodeRows(fixture.dbPath)).toEqual(beforeAll)
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()

    // 4) 新画布会话/参考线未被旧事件污染：正常拖动 C 到 D 左边缘仍吸附并落库一次
    await setZoom(page, 1, { x: 420, y: 210 })
    const cToD = NODE_D.x + 6
    await beginWorldDrag(
      page,
      { x: NODE_C.x + NODE_C.width / 2, y: NODE_C.y + NODE_C.height / 2 },
      { x: cToD + NODE_C.width / 2, y: NODE_C.y + 40 + NODE_C.height / 2 }
    )
    await expect.poll(async () => (await readSnapGuides(page))?.length ?? 0).toBeGreaterThan(0)
    const guides = (await readSnapGuides(page))!
    // C 与 D 等宽，start/center/end 三组锚点在等距时同时成立（数学上同一 delta）；
    // 浮点舍入可能让任一锚点胜出，故只断言吸附对象与结果，不把锚点标签写死。
    expect(guides[0].axis).toBe('x')
    expect(guides[0].candidateId).toBe(NODE_D_ID)
    expect(guides[0].delta).toBeLessThan(0)
    expect(await move.count()).toBe(0)
    await endDrag(page)
    await expect(page.getAttribute('.canvas-wrap', 'data-snap-guides')).resolves.toBeNull()
    expect(await move.count()).toBe(1)
    const rowC = nodeRow(fixture.dbPath, NODE_C_ID)
    expect(Math.abs(rowC.position_x - NODE_D.x)).toBeLessThan(0.02)
    expect(Math.abs(rowC.position_y - (NODE_C.y + 40))).toBeLessThan(1.5)
    expect(rowC.is_position_manual).toBe(1)
    // 旧画布节点仍保持原值（只有新画布 C 变化）
    expect(nodeRow(fixture.dbPath, NODE_A_ID)).toMatchObject({
      position_x: NODE_A.x,
      position_y: NODE_A.y,
      is_position_manual: 0
    })
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})
