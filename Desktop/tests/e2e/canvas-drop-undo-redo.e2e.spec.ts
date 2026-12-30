import { test, expect, _electron as electronLauncher } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations } from '../../src/main/database/migrations'
import {
  getCanvasEdgeGeometry,
  pointOnQuadratic,
  type CanvasEdgeNodeBox
} from '../../src/shared/domain/canvas-edge-geometry'
import { pinLocale } from './locale'

/**
 * Phase 3 Batch 5.7.3.3：Canvas Undo / Redo HUD、快捷键与真实端到端验收。
 *
 * 真实 Electron + 真实 IPC + 真实 SQLite：
 * - Drop（多节点避让）→ 一次 Undo 全组恢复 → 一次 Redo 完整重建 → 新 Token 再 Undo；
 * - Manual / 宽高恢复语义；关联线在 Drop / Undo / Redo 后跟随正确节点位置；
 * - LayoutPlan Undo/Redo 兼容、零变化不覆盖、Drop 覆盖 undone 记录后旧 Redo 失效；
 * - 快速双击只发一次 IPC；STALE_UNDO / STALE_REDO 后 HUD 权威刷新；
 * - 快捷键 + 焦点保护（input / contentEditable / composition）；
 * - 画布切换期间迟到的 Undo 响应不污染新画布 HUD。
 *
 * 所有断言基于 IPC 通道计数、SQLite 行与 Main Registry 状态（HUD 按钮状态），
 * 不以动画或颜色作为正确性证据。
 */

const CANVAS_ID = 'b5730000-1111-4111-8111-000000000001'
const CANVAS2_ID = 'b5730000-1111-4111-8111-000000000002'
const DROP_CHANNEL = 'canvas:node:drop'
const UNDO_CHANNEL = 'canvas:layout:undo'
const REDO_CHANNEL = 'canvas:layout:redo'
const STATUS_CHANNEL = 'canvas:layout:status'

// F1 Journey 拖动保护夹具（沿用 journey-live-drag.e2e.spec.ts 的已验证布局）。
const JOURNEY_ID = 'b5730000-7777-4777-8777-000000000001'
const JOURNEY_EVENT_IDS = [1, 2, 3, 4].map(
  (i) => `b5730000-7777-4777-8777-00000000010${i}`
)
const JOURNEY_CLIENT_ID = 'b5730000-7777-4777-8777-000000000031'
const JOURNEY_ORIGIN = { x: 400, y: 300 }
const JOURNEY_EVENT_W = 264
const JOURNEY_EVENT_H = 160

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
type CoreRow = {
  id: string
  position_x: number
  position_y: number
  width: number
  height: number
  is_position_manual: number
}

const NODE_A: SeedNode = {
  nodeId: 'b5730000-2222-4222-8222-000000000001',
  recordId: 'b5730000-3333-4333-8333-000000000001',
  title: '拖动节点',
  x: 300,
  y: 100
}
const NODE_B: SeedNode = {
  nodeId: 'b5730000-2222-4222-8222-000000000002',
  recordId: 'b5730000-3333-4333-8333-000000000002',
  title: '邻近节点',
  x: 40,
  y: 30
}
const NODE_C: SeedNode = {
  nodeId: 'b5730000-2222-4222-8222-000000000003',
  recordId: 'b5730000-3333-4333-8333-000000000003',
  title: '左侧节点',
  // 右缘 = 40：与 Drop 左缘(0) 相距 40 > 10px 吸附阈值，避免软吸附改写目标坐标。
  x: -200,
  y: 0
}
const NODE_MANUAL: SeedNode = {
  nodeId: 'b5730000-2222-4222-8222-000000000004',
  recordId: 'b5730000-3333-4333-8333-000000000004',
  title: '手动节点',
  x: 900,
  y: 300,
  width: 120,
  height: 90,
  manual: true
}
const NODE_G: SeedNode = {
  nodeId: 'b5730000-2222-4222-8222-000000000091',
  recordId: 'b5730000-3333-4333-8333-000000000091',
  title: '历史建立节点',
  x: 150,
  y: 800
}
const EDGE_ID = 'b5730000-5555-4555-8555-000000000001'
const NOTE_ID = 'b5730000-4444-4444-8444-000000000001'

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
    '撤销重做验收画布',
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
  db.close()
  return fixture
}

/**
 * F1：在已 seed 的画布上追加一个 Journey（组 + 4 个事件），布局与
 * journey-live-drag.e2e.spec.ts 一致（同一套已验证的拖动命中坐标）。
 */
function seedJourney(dbPath: string, canvasId = CANVAS_ID): void {
  const db = new Database(dbPath)
  db.pragma('busy_timeout = 5000')
  const now = Date.now()
  db.prepare(
    `insert into mcp_clients (id, name, token_hash, scopes, created_at) values (?,?,?,?,?)`
  ).run(JOURNEY_CLIENT_ID, 'seed', 'x', '[]', now)
  db.prepare(
    `insert into agent_journeys (id, title, goal, status, source_client_id, source_agent, model,
       work_context_id, created_at, started_at, updated_at, completed_at, capture_mode, schema_version)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`
  ).run(
    JOURNEY_ID,
    'F1 撤销守卫流程',
    'Journey 拖动期间阻止 Undo/Redo',
    'running',
    JOURNEY_CLIENT_ID,
    'codex',
    'gpt-5',
    null,
    now,
    now,
    now,
    null,
    'workflow_summary'
  )
  const insertEvent = db.prepare(
    `insert into agent_journey_events (id, journey_id, sequence, event_type, role, status, evidence_level,
       title, summary, content, reason, source_client_id, source_agent, model, attempt_id, parent_event_id,
       idempotency_key, occurred_at, received_at, updated_at, metadata)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,null)`
  )
  JOURNEY_EVENT_IDS.forEach((id, index) => {
    insertEvent.run(
      id,
      JOURNEY_ID,
      index + 1,
      'plan',
      'agent',
      'completed',
      'agent_reported',
      `事件 ${index + 1}`,
      '',
      '',
      '',
      JOURNEY_CLIENT_ID,
      'codex',
      'gpt-5',
      null,
      null,
      `b573-k${index + 1}`,
      now,
      now,
      now
    )
  })
  const placement = db.prepare(
    `insert into canvas_journey_placements (id, canvas_id, journey_id, event_id,
       position_x, position_y, width, height, z_index, collapsed, is_position_manual, updated_at)
     values (?,?,?,?,?,?,?,?,0,?,0,?)`
  )
  placement.run(
    'b5730000-7777-4777-8777-000000000300',
    canvasId,
    JOURNEY_ID,
    null,
    JOURNEY_ORIGIN.x,
    JOURNEY_ORIGIN.y,
    1320,
    308,
    0,
    now
  )
  JOURNEY_EVENT_IDS.forEach((id, index) => {
    placement.run(
      `b5730000-7777-4777-8777-00000000031${index}`,
      canvasId,
      JOURNEY_ID,
      id,
      JOURNEY_ORIGIN.x + index * 340,
      JOURNEY_ORIGIN.y,
      JOURNEY_EVENT_W,
      JOURNEY_EVENT_H,
      0,
      now
    )
  })
  db.close()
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
  channel: string,
  mode: 'count' | 'delay' = 'count',
  delayMs = 0
): Promise<{ count: () => Promise<number> }> {
  await app.evaluate(
    ({ ipcMain }, args) => {
      const store = ipcMain as unknown as {
        __b573Orig?: Record<string, unknown>
        __b573Count?: Record<string, number>
        __b573Delay?: Record<string, number>
      }
      store.__b573Orig ??= {}
      store.__b573Count ??= {}
      store.__b573Delay ??= {}
      const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
      const registered = invokeHandlers.get(args.channel)
      const original =
        typeof registered === 'function'
          ? registered
          : (registered as { callback?: unknown } | undefined)?.callback
      if (typeof original !== 'function') {
        throw new Error(`${args.channel} handler not registered`)
      }
      // 重复 patch（如先计数再加延迟）时保留最初的原始 handler 与累计计数，避免双层包装。
      if (!(args.channel in store.__b573Orig)) {
        store.__b573Orig[args.channel] = original
        store.__b573Count[args.channel] = 0
      }
      store.__b573Delay[args.channel] = args.delayMs
      ipcMain.removeHandler(args.channel)
      ipcMain.handle(args.channel, async (event, payload) => {
        store.__b573Count![args.channel] = (store.__b573Count![args.channel] ?? 0) + 1
        if ((store.__b573Delay![args.channel] ?? 0) > 0) {
          await new Promise((resolve) => setTimeout(resolve, store.__b573Delay![args.channel]))
        }
        const gate = ipcMain as unknown as {
          __b573Hold?: Record<string, boolean>
          __b573Waiters?: Record<string, Array<{ canvasId: string; resolve: () => void }>>
        }
        if (gate.__b573Hold?.[args.channel]) {
          // 可控闸门：测试显式放行前不调用原 handler（精确制造时序，不依赖固定等待）。
          await new Promise<void>((resolve) => {
            const waiters = (gate.__b573Waiters ??= {})
            ;(waiters[args.channel] ??= []).push({
              canvasId: String((payload as { canvasId?: unknown } | null)?.canvasId ?? ''),
              resolve
            })
          })
        }
        return await (store.__b573Orig![args.channel] as (e: unknown, p: unknown) => unknown)(event, payload)
      })
    },
    { channel, mode, delayMs }
  )
  return {
    count: () =>
      app.evaluate(
        ({ ipcMain }, target) =>
          (ipcMain as unknown as { __b573Count?: Record<string, number> }).__b573Count?.[target] ?? 0,
        channel
      )
  }
}

/** 可控 IPC 闸门：开启后命中 channel 的请求挂起在 handler 之前，直到显式放行。 */
async function setChannelHold(
  app: ElectronApplication,
  channel: string,
  hold: boolean
): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, args) => {
      const store = ipcMain as unknown as {
        __b573Hold?: Record<string, boolean>
        __b573Waiters?: Record<string, Array<{ canvasId: string; resolve: () => void }>>
      }
      ;(store.__b573Hold ??= {})[args.channel] = args.hold
      store.__b573Waiters ??= {}
    },
    { channel, hold }
  )
}

/** 放行挂起请求：指定 canvasId 只放行该画布的；省略则关闭闸门并放行全部。 */
async function releaseChannel(
  app: ElectronApplication,
  channel: string,
  canvasId?: string
): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, args) => {
      const store = ipcMain as unknown as {
        __b573Hold?: Record<string, boolean>
        __b573Waiters?: Record<string, Array<{ canvasId: string; resolve: () => void }>>
      }
      if (args.canvasId === null) (store.__b573Hold ??= {})[args.channel] = false
      const queue = store.__b573Waiters?.[args.channel] ?? []
      const remaining: typeof queue = []
      for (const waiter of queue) {
        if (args.canvasId !== null && waiter.canvasId !== args.canvasId) {
          remaining.push(waiter)
          continue
        }
        waiter.resolve()
      }
      if (store.__b573Waiters) store.__b573Waiters[args.channel] = remaining
    },
    { channel, canvasId: canvasId ?? null }
  )
}

async function waitingRequests(app: ElectronApplication, channel: string): Promise<number> {
  return app.evaluate(({ ipcMain }, target) => {
    const store = ipcMain as unknown as { __b573Waiters?: Record<string, unknown[]> }
    return store.__b573Waiters?.[target]?.length ?? 0
  }, channel)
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

function coreRows(dbPath: string, canvasId = CANVAS_ID): CoreRow[] {
  return nodeRows(dbPath, canvasId).map((row) => ({
    id: row.id,
    position_x: row.position_x,
    position_y: row.position_y,
    width: row.width,
    height: row.height,
    is_position_manual: row.is_position_manual
  }))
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

function undoButton(page: Page) {
  return page.locator('.canvas-hud__history').getByRole('button', { name: '撤销', exact: true })
}

function redoButton(page: Page) {
  return page.locator('.canvas-hud__history').getByRole('button', { name: '重做', exact: true })
}

async function waitDBPosition(dbPath: string, nodeId: string, x: number, y: number): Promise<void> {
  // 拖拽落点经鼠标像素取整与吸附换算，允许 ≤0.01 世界的浮点尾差。
  await expect
    .poll(() => {
      const row = nodeRow(dbPath, nodeId)
      return Math.abs(row.position_x - x) <= 0.01 && Math.abs(row.position_y - y) <= 0.01
    })
    .toBe(true)
}

/** 从 SQLite 行构造边几何盒（世界坐标），用于连线像素采样。 */
function boxFromRow(row: NodeRow): CanvasEdgeNodeBox {
  return { positionX: row.position_x, positionY: row.position_y, width: row.width, height: row.height }
}

function curvePoint(fromBox: CanvasEdgeNodeBox, toBox: CanvasEdgeNodeBox, t: number): { x: number; y: number } {
  const geometry = getCanvasEdgeGeometry(fromBox, toBox)
  expect(geometry).not.toBeNull()
  return pointOnQuadratic(geometry!.from, geometry!.control, geometry!.to, t)
}

async function edgePixelAlpha(page: Page, canvasIndex: number, css: { x: number; y: number }): Promise<number> {
  const wrapBox = (await page.locator('.canvas-wrap').boundingBox())!
  return page.evaluate(
    ({ index, px, py }) => {
      const canvas = document.querySelectorAll('.canvas-wrap canvas')[index] as HTMLCanvasElement | undefined
      if (!canvas) return -1
      const ctx = canvas.getContext('2d')
      if (!ctx) return -1
      const ratio = canvas.width / canvas.getBoundingClientRect().width
      const cx = Math.round(px * ratio)
      const cy = Math.round(py * ratio)
      let max = 0
      for (let dx = -2; dx <= 2; dx += 1) {
        for (let dy = -2; dy <= 2; dy += 1) {
          max = Math.max(max, ctx.getImageData(cx + dx, cy + dy, 1, 1).data[3])
        }
      }
      return max
    },
    { index: canvasIndex, px: css.x - wrapBox.x, py: css.y - wrapBox.y }
  )
}

async function resolveEdgesCanvas(
  page: Page,
  paintedAtWorld: { x: number; y: number },
  clearAtWorld: { x: number; y: number }
): Promise<number> {
  const [paintedAtScreen, clearAtScreen] = await Promise.all([
    worldToScreen(page, paintedAtWorld),
    worldToScreen(page, clearAtWorld)
  ])
  const wrapBox = (await page.locator('.canvas-wrap').boundingBox())!
  const index = await page.evaluate(
    ({ painted, clear }) => {
      const canvases = Array.from(document.querySelectorAll('.canvas-wrap canvas')) as HTMLCanvasElement[]
      const readAlpha = (canvas: HTMLCanvasElement, px: number, py: number): number => {
        const ctx = canvas.getContext('2d')
        if (!ctx) return -1
        const ratio = canvas.width / canvas.getBoundingClientRect().width
        return ctx.getImageData(Math.round(px * ratio), Math.round(py * ratio), 1, 1).data[3]
      }
      for (let i = 0; i < canvases.length; i += 1) {
        if (readAlpha(canvases[i], painted.px, painted.py) > 10 && readAlpha(canvases[i], clear.px, clear.py) <= 10) {
          return i
        }
      }
      return -1
    },
    {
      painted: { px: paintedAtScreen.x - wrapBox.x, py: paintedAtScreen.y - wrapBox.y },
      clear: { px: clearAtScreen.x - wrapBox.x, py: clearAtScreen.y - wrapBox.y }
    }
  )
  expect(index, 'edges layer canvas found by content').toBeGreaterThanOrEqual(0)
  return index
}

async function expectEdgePainted(page: Page, canvasIndex: number, world: { x: number; y: number }): Promise<void> {
  const screen = await worldToScreen(page, world)
  await expect
    .poll(() => edgePixelAlpha(page, canvasIndex, screen), { timeout: 5_000, intervals: [80, 160, 320] })
    .toBeGreaterThan(10)
}

async function expectEdgeCleared(page: Page, canvasIndex: number, world: { x: number; y: number }): Promise<void> {
  const screen = await worldToScreen(page, world)
  await expect
    .poll(() => edgePixelAlpha(page, canvasIndex, screen), { timeout: 5_000, intervals: [80, 160, 320] })
    .toBeLessThanOrEqual(10)
}

// ===========================================================================
// 8.1 Drop Undo / Redo 完整链
// ===========================================================================
test('8.1 Drop 全链：三节点避让 → 一次 Undo 全组恢复 → 一次 Redo 完整重建 → 新 Token 再 Undo', async () => {
  test.setTimeout(180_000)
  const fixture = seedFixture('bp-b573-chain', [NODE_A, NODE_B, NODE_C])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const dropPatch = await patchChannel(app, DROP_CHANNEL)
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)
    const redoPatch = await patchChannel(app, REDO_CHANNEL)

    const initial = coreRows(fixture.dbPath)
    expect(await undoButton(page).isDisabled()).toBe(true)
    expect(await redoButton(page).isDisabled()).toBe(true)

    // 拖 A 到 (0,0)：与 B(40,30) 和 C(-230,0) 同时冲突 → resolved 整组提交。
    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    expect(await dropPatch.count()).toBe(1)
    const afterDrop = coreRows(fixture.dbPath)
    expect(afterDrop).toHaveLength(3)
    expect(afterDrop.filter((row) => row.id !== NODE_A.nodeId).every((row) => {
      const before = initial.find((item) => item.id === row.id)!
      return before.position_x !== row.position_x || before.position_y !== row.position_y
    })).toBe(true)
    expect(afterDrop.find((row) => row.id === NODE_A.nodeId)!.is_position_manual).toBe(1)
    for (const row of afterDrop) {
      if (row.id !== NODE_A.nodeId) expect(row.is_position_manual).toBe(0)
    }
    expect(changeLogCount(fixture.dbPath)).toBe(3)

    // Drop 后：Undo 可用、Redo 禁用（来自 Main Registry 状态）。
    await expect(undoButton(page)).toBeEnabled()
    expect(await redoButton(page).isDisabled()).toBe(true)

    // 一次 Undo：A、B、C 全部恢复，manual 一并恢复。
    await undoButton(page).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已撤销上一步操作')
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(initial)
    expect(await undoPatch.count()).toBe(1)
    expect(changeLogCount(fixture.dbPath)).toBe(6)
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeEnabled()

    // 一次 Redo：按原始 after 快照完整重建（不重跑避让算法）。
    await redoButton(page).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已重做上一步操作')
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(afterDrop)
    expect(await redoPatch.count()).toBe(1)
    expect(changeLogCount(fixture.dbPath)).toBe(9)
    await expect(undoButton(page)).toBeEnabled()
    await expect(redoButton(page)).toBeDisabled()

    // 再次 Undo：使用 Redo 后新签发的 Undo Token，仍能成功。
    await undoButton(page).click()
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(initial)
    expect(await undoPatch.count()).toBe(2)
    expect(await redoPatch.count()).toBe(1)
    await expect(redoButton(page)).toBeEnabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// 8.2 Manual / 宽高
// ===========================================================================
test('8.2 Manual 与尺寸：false→true→Undo false→Redo true；Manual 邻居不动；宽高不变', async () => {
  test.setTimeout(180_000)
  const fixture = seedFixture('bp-b573-manual', [NODE_A, NODE_B, NODE_MANUAL])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const manualRowBefore = nodeRow(fixture.dbPath, NODE_MANUAL.nodeId)
    const sizesBefore = coreRows(fixture.dbPath).map((row) => `${row.id}:${row.width}x${row.height}`)

    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).is_position_manual).toBe(1)
    expect(nodeRow(fixture.dbPath, NODE_MANUAL.nodeId)).toEqual(manualRowBefore)
    const afterDrop = coreRows(fixture.dbPath)

    await undoButton(page).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已撤销上一步操作')
    await expect
      .poll(() => nodeRow(fixture.dbPath, NODE_A.nodeId).is_position_manual)
      .toBe(0)
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x).toBe(NODE_A.x)
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).position_y).toBe(NODE_A.y)
    expect(nodeRow(fixture.dbPath, NODE_MANUAL.nodeId)).toEqual(manualRowBefore)

    await redoButton(page).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已重做上一步操作')
    await expect
      .poll(() => nodeRow(fixture.dbPath, NODE_A.nodeId).is_position_manual)
      .toBe(1)
    expect(coreRows(fixture.dbPath)).toEqual(afterDrop)

    // 全过程宽高未变，Manual 邻居始终未被移动/改 manual。
    expect(coreRows(fixture.dbPath).map((row) => `${row.id}:${row.width}x${row.height}`)).toEqual(sizesBefore)
    expect(nodeRow(fixture.dbPath, NODE_MANUAL.nodeId)).toEqual(manualRowBefore)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// 8.2b 关联线跟随
// ===========================================================================
test('8.2b 关联线在 Drop / Undo / Redo 后跟随正确节点位置', async () => {
  test.setTimeout(180_000)
  const fixture = seedFixture('bp-b573-edge', [NODE_A, NODE_B], { withEdge: true })
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })

    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    const dropA = nodeRow(fixture.dbPath, NODE_A.nodeId)
    const dropB = nodeRow(fixture.dbPath, NODE_B.nodeId)
    const dropCurve = curvePoint(boxFromRow(dropA), boxFromRow(dropB), 0.15)
    const edgesCanvas = await resolveEdgesCanvas(page, dropCurve, {
      x: dropA.position_x + 6,
      y: dropA.position_y + 6
    })
    await expectEdgePainted(page, edgesCanvas, dropCurve)

    // Undo：连线回到撤销后的节点几何。
    await undoButton(page).click()
    await expect.poll(() => nodeRow(fixture.dbPath, NODE_A.nodeId).position_x).toBe(NODE_A.x)
    const undoA = nodeRow(fixture.dbPath, NODE_A.nodeId)
    const undoB = nodeRow(fixture.dbPath, NODE_B.nodeId)
    const undoCurve = curvePoint(boxFromRow(undoA), boxFromRow(undoB), 0.15)
    await expectEdgePainted(page, edgesCanvas, undoCurve)
    if (Math.hypot(dropCurve.x - undoCurve.x, dropCurve.y - undoCurve.y) > 80) {
      await expectEdgeCleared(page, edgesCanvas, dropCurve)
    }

    // Redo：连线重新跟随 Drop 后的几何。
    await redoButton(page).click()
    await expect.poll(() => nodeRow(fixture.dbPath, NODE_A.nodeId).position_x).toBe(0)
    const redoA = nodeRow(fixture.dbPath, NODE_A.nodeId)
    const redoB = nodeRow(fixture.dbPath, NODE_B.nodeId)
    const redoCurve = curvePoint(boxFromRow(redoA), boxFromRow(redoB), 0.15)
    await expectEdgePainted(page, edgesCanvas, redoCurve)
    if (Math.hypot(redoCurve.x - undoCurve.x, redoCurve.y - undoCurve.y) > 80) {
      await expectEdgeCleared(page, edgesCanvas, undoCurve)
    }
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// 8.3 LayoutPlan 兼容
// ===========================================================================
test('8.3 LayoutPlan Undo→Redo 兼容、零变化保留历史、Drop 覆盖 undone 后旧 Redo 失效', async () => {
  test.setTimeout(180_000)
  const far: SeedNode = {
    nodeId: 'b5730000-2222-4222-8222-000000000012',
    recordId: 'b5730000-3333-4333-8333-000000000012',
    title: '远端节点',
    x: 1200,
    y: 800
  }
  const near: SeedNode = {
    nodeId: 'b5730000-2222-4222-8222-000000000011',
    recordId: 'b5730000-3333-4333-8333-000000000011',
    title: '近端节点',
    x: 0,
    y: 0
  }
  const fixture = seedFixture('bp-b573-plan', [near, far])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const seedCore = coreRows(fixture.dbPath)

    // 1) LayoutPlan 自动整理 → Undo 可用。
    await page.getByRole('button', { name: '画布布局' }).click()
    await page.locator('.canvas-hud__menu').getByRole('menuitem', { name: '自动整理' }).click()
    await page.locator('.canvas-layout-dialog').getByRole('button', { name: '确认执行' }).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已整理')
    await expect(undoButton(page)).toBeEnabled()
    const afterPlan = coreRows(fixture.dbPath)
    expect(afterPlan).not.toEqual(seedCore)

    // 2) Undo → Redo 可用。
    await undoButton(page).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已撤销上一步操作')
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(seedCore)
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeEnabled()

    // 3) Redo → 恢复 LayoutPlan after 快照。
    await redoButton(page).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('已重做上一步操作')
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(afterPlan)
    await expect(undoButton(page)).toBeEnabled()
    await expect(redoButton(page)).toBeDisabled()

    // 4) 零变化计划：不覆盖已有历史（Undo 仍可用）。
    await page.getByRole('button', { name: '画布布局' }).click()
    await page.locator('.canvas-hud__menu').getByRole('menuitem', { name: '自动整理' }).click()
    await page.locator('.canvas-layout-dialog').getByRole('button', { name: '确认执行' }).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('布局已无需移动')
    await expect(undoButton(page)).toBeEnabled()
    expect(await redoButton(page).isDisabled()).toBe(true)

    // 5) Undo（进入 undone）后执行新 Drop：覆盖 undone 记录，旧 Redo 失效。
    await undoButton(page).click()
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(seedCore)
    await expect(redoButton(page)).toBeEnabled()

    // 仅 fitAll（保持两节点均在视口内），按当前缩放换算拖拽坐标。
    await refit(page)
    const p1 = nodeRow(fixture.dbPath, near.nodeId)
    await dragNode(page, { x: p1.position_x, y: p1.position_y }, 260, 140)
    await expect.poll(() => nodeRow(fixture.dbPath, near.nodeId).position_x).toBeGreaterThan(0)
    await expect(undoButton(page)).toBeEnabled()
    await expect.poll(async () => redoButton(page).isDisabled()).toBe(true)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// 8.4 快速双击 & Token
// ===========================================================================
test('8.4 快速双击 Undo / Redo 只发送一次 IPC、零重复写库', async () => {
  test.setTimeout(180_000)
  const fixture = seedFixture('bp-b573-burst', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)
    const redoPatch = await patchChannel(app, REDO_CHANNEL)

    const initial = coreRows(fixture.dbPath)
    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    const afterDrop = coreRows(fixture.dbPath)
    const changesAfterDrop = changeLogCount(fixture.dbPath)
    await expect(undoButton(page)).toBeEnabled()

    // 同一帧内连续两次点击（模拟快速双击）：只允许一次 IPC、一次写库。
    await page.evaluate(() => {
      const btn = document.querySelector(
        '.canvas-hud__history button[aria-label="撤销"]'
      ) as HTMLButtonElement
      btn.click()
      btn.click()
    })
    await expect(page.locator('.canvas-layout-toast')).toContainText('已撤销上一步操作')
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(initial)
    expect(await undoPatch.count()).toBe(1)
    expect(changeLogCount(fixture.dbPath)).toBe(changesAfterDrop + 2)
    await expect(redoButton(page)).toBeEnabled()

    // 计数清零后重复验证 Redo 双击。
    await app.evaluate(({ ipcMain }) => {
      const store = ipcMain as unknown as { __b573Count?: Record<string, number> }
      if (store.__b573Count) store.__b573Count['canvas:layout:redo'] = 0
    })
    await page.evaluate(() => {
      const btn = document.querySelector(
        '.canvas-hud__history button[aria-label="重做"]'
      ) as HTMLButtonElement
      btn.click()
      btn.click()
    })
    await expect(page.locator('.canvas-layout-toast')).toContainText('已重做上一步操作')
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(afterDrop)
    expect(await redoPatch.count()).toBe(1)
    expect(changeLogCount(fixture.dbPath)).toBe(changesAfterDrop + 4)

    // did 阶段再次双击“撤销”前的旧位置：Undo 可用，但 Redo 已禁用不再触发。
    await page.evaluate(() => {
      const btn = document.querySelector(
        '.canvas-hud__history button[aria-label="重做"]'
      ) as HTMLButtonElement
      btn.click()
      btn.click()
    })
    await page.waitForTimeout(300)
    expect(await redoPatch.count()).toBe(1)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// 8.4b STALE_UNDO / STALE_REDO
// ===========================================================================
test('8.4b 外部移动使 Undo 失效、Notes 变化使 Redo 失效：HUD 权威刷新且 SQLite 一致', async () => {
  test.setTimeout(180_000)
  const fixture = seedFixture('bp-b573-stale', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)

    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    await expect(undoButton(page)).toBeEnabled()

    // 外部写入：直接改 SQLite 移动 B（模拟 MCP / Sync 旁路修改）。
    const db = new Database(fixture.dbPath)
    db.pragma('busy_timeout = 5000')
    db.prepare('update canvas_nodes set position_x = position_x + 777, position_y = position_y + 777 where id = ?').run(NODE_B.nodeId)
    db.close()
    const movedB = nodeRow(fixture.dbPath, NODE_B.nodeId)

    await undoButton(page).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('画布已被修改，无法安全撤销')
    expect(await undoPatch.count()).toBe(1)
    // 整组拒绝：A 保持 Drop 后位置，B 保持外部位置；记录已清除，两个按钮禁用。
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x).toBeCloseTo(0, 3)
    expect(nodeRow(fixture.dbPath, NODE_B.nodeId).position_x).toBe(movedB.position_x)
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeDisabled()

    // 重新建立历史：再次 Drop A（B 已被外部移动，落点无冲突 → clear）。
    await refit(page)
    // 节点当前在 (0,0)（第一次 Drop 后位置）：从数据库实际坐标起拖。
    const currentA = nodeRow(fixture.dbPath, NODE_A.nodeId)
    await dragNode(page, { x: currentA.position_x, y: currentA.position_y }, 120, 140)
    // fit 缩放下 1 屏幕像素 ≈ 2.4 世界像素（鼠标坐标取整），落点容差 ≤3 世界像素。
    await expect.poll(() => Math.abs(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x - 120)).toBeLessThanOrEqual(3)
    await expect(undoButton(page)).toBeEnabled()

    // Undo → undone（Redo 可用）。
    await undoButton(page).click()
    await expect.poll(() => Math.abs(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x)).toBeLessThanOrEqual(0.01)
    await expect(redoButton(page)).toBeEnabled()

    // Notes 变化使指纹失效：Redo 被拒绝并刷新为不可用。
    const now = Date.now()
    const db2 = new Database(fixture.dbPath)
    db2.pragma('busy_timeout = 5000')
    db2
      .prepare(
        `insert into canvas_notes (id, canvas_id, title, body, position_x, position_y, width, height, created_at, updated_at)
         values (?, ?, '后置便签', '', 2000, 2000, 200, 100, ?, ?)`
      )
      .run(NOTE_ID, CANVAS_ID, now, now)
    db2.close()

    await redoButton(page).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('画布已被修改，无法安全重做')
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x).toBeCloseTo(0, 3)
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeDisabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// 8.5 快捷键 + 焦点保护
// ===========================================================================
test('8.5 快捷键：Cmd/Ctrl+Z、Shift+Z、Ctrl+Y；input / contentEditable / composition 不触发', async () => {
  test.setTimeout(180_000)
  const fixture = seedFixture('bp-b573-keys', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)
    const redoPatch = await patchChannel(app, REDO_CHANNEL)
    const undoChord = process.platform === 'darwin' ? 'Meta+z' : 'Control+z'
    const redoChord = process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+Shift+z'

    const initial = coreRows(fixture.dbPath)
    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    const afterDrop = coreRows(fixture.dbPath)
    await expect(undoButton(page)).toBeEnabled()

    // 准备焦点保护目标：原生输入框 + contentEditable。
    await page.evaluate(() => {
      const input = document.createElement('input')
      input.id = 'b573-focus-input'
      document.body.appendChild(input)
      const editable = document.createElement('div')
      editable.id = 'b573-focus-ce'
      editable.setAttribute('contenteditable', 'true')
      editable.textContent = 'abc'
      document.body.appendChild(editable)
    })

    // input 中按撤销：不触发 Canvas Undo。
    await page.locator('#b573-focus-input').focus()
    await page.keyboard.press(undoChord)
    await page.waitForTimeout(250)
    expect(await undoPatch.count()).toBe(0)
    expect(coreRows(fixture.dbPath)).toEqual(afterDrop)

    // contentEditable 中按撤销：不触发。
    await page.locator('#b573-focus-ce').focus()
    await page.keyboard.press(undoChord)
    await page.waitForTimeout(250)
    expect(await undoPatch.count()).toBe(0)

    // 输入法 composition 期间：不触发（合成 KeyboardEvent，isComposing=true）。
    await page.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur()
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'z',
          metaKey: true,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
          isComposing: true
        })
      )
    })
    await page.waitForTimeout(250)
    expect(await undoPatch.count()).toBe(0)

    // 画布上下文：Cmd/Ctrl+Z 触发 Undo。
    await page.locator('.canvas-wrap').click({ position: { x: 40, y: 40 } })
    await page.keyboard.press(undoChord)
    await expect(page.locator('.canvas-layout-toast')).toContainText('已撤销上一步操作')
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(initial)
    expect(await undoPatch.count()).toBe(1)
    await expect(redoButton(page)).toBeEnabled()

    // Ctrl+Y（非 mac 习惯亦被接受）触发 Redo。
    await page.keyboard.press('Control+y')
    await expect(page.locator('.canvas-layout-toast')).toContainText('已重做上一步操作')
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(afterDrop)
    expect(await redoPatch.count()).toBe(1)

    // 再次 Undo 后，用平台 Redo 快捷键（Cmd/Ctrl+Shift+Z）触发 Redo。
    await page.keyboard.press(undoChord)
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(initial)
    expect(await undoPatch.count()).toBe(2)
    // 等 HUD 完成权威状态同步（Redo 可用）后再按重做快捷键。
    await expect(redoButton(page)).toBeEnabled()
    await page.keyboard.press(redoChord)
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(afterDrop)
    expect(await redoPatch.count()).toBe(2)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// 8.6 画布切换隔离
// ===========================================================================
test('8.6 画布切换：快捷键只作用于当前画布，延迟 Undo 响应不污染新画布 HUD', async () => {
  test.setTimeout(180_000)
  const secondA: SeedNode = {
    nodeId: 'b5730000-2222-4222-8222-000000000021',
    recordId: 'b5730000-3333-4333-8333-000000000021',
    title: '第二画布拖动节点',
    x: 300,
    y: 100
  }
  const secondB: SeedNode = {
    nodeId: 'b5730000-2222-4222-8222-000000000022',
    recordId: 'b5730000-3333-4333-8333-000000000022',
    title: '第二画布邻近节点',
    x: 40,
    y: 30
  }
  const fixture = seedFixture('bp-b573-switch', [NODE_A, NODE_B], {
    withSecondCanvas: true,
    secondNodes: [secondA, secondB]
  })
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)

    // A 画布 Drop，建立 A 的 Undo 历史。
    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    await expect(undoButton(page)).toBeEnabled()

    // 切到 B 画布：B 无历史 → 两按钮禁用；快捷键不触发任何 IPC。
    await switchToCanvas(page, '第二画布')
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeDisabled()
    await refit(page)
    await setZoom(page, 1, { x: 120, y: 90 })

    // B 画布 Drop，建立 B 自己的历史。
    await dragNode(page, secondA, 0, 0)
    await waitDBPosition(fixture.dbPath, secondA.nodeId, 0, 0)
    await expect(undoButton(page)).toBeEnabled()
    const bAfterDrop = coreRows(fixture.dbPath, CANVAS2_ID)

    // 切回 A：A 的 Undo 仍可用（自有记录）。
    await switchToCanvas(page, '撤销重做验收画布')
    await refit(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    await expect(undoButton(page)).toBeEnabled()

    // 给 layout:undo 加 1500ms 延迟，点击 A 的 Undo 后立刻切换到 B。
    await patchChannel(app, UNDO_CHANNEL, 'delay', 1500)
    await undoButton(page).click()
    await page.waitForTimeout(120)
    await switchToCanvas(page, '第二画布')
    await refit(page)
    await setZoom(page, 1, { x: 120, y: 90 })

    // B 的 HUD 显示自己的状态（Undo 可用、Redo 禁用），不被 A 的迟到响应覆盖。
    await expect(undoButton(page)).toBeEnabled()
    expect(await redoButton(page).isDisabled()).toBe(true)
    // 等 A 的延迟响应到达后，B 状态与数据仍不受影响。
    await page.waitForTimeout(1900)
    await expect(undoButton(page)).toBeEnabled()
    expect(await redoButton(page).isDisabled()).toBe(true)
    expect(coreRows(fixture.dbPath, CANVAS2_ID)).toEqual(bAfterDrop)
    expect(nodeRow(fixture.dbPath, secondA.nodeId).position_x).toBeCloseTo(0, 3)
    // B 画布上的 Undo 请求只作用于 B（IPC 共 2 次：A 一次 + 接下来 B 一次）。
    expect(await undoPatch.count()).toBe(1)

    await undoButton(page).click()
    await expect.poll(() => nodeRow(fixture.dbPath, secondA.nodeId).position_x).toBe(secondA.x)
    expect(await undoPatch.count()).toBe(2)

    // 切回 A：A 的 Undo 已在 Main 完成 → HUD 显示 Redo 可用、Undo 禁用。
    await switchToCanvas(page, '撤销重做验收画布')
    await expect(page.locator('.switcher-trigger__name')).toContainText('撤销重做验收画布')
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeEnabled()
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x).toBe(NODE_A.x)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// Final Gate F1（P1）：Journey Group / Event 拖动期间禁用 Undo / Redo
// ===========================================================================

function journeyGroupXY(dbPath: string, canvasId = CANVAS_ID): { x: number; y: number } {
  const db = new Database(dbPath, { readonly: true })
  const row = db
    .prepare(
      `select position_x as x, position_y as y from canvas_journey_placements
       where canvas_id = ? and journey_id = ? and event_id is null`
    )
    .get(canvasId, JOURNEY_ID) as { x: number; y: number }
  db.close()
  return row
}

test('F1 Journey Group / Event 拖动期间禁用 Undo / Redo（按钮 + 快捷键），松手与 Escape 取消后恢复', async () => {
  test.setTimeout(180_000)
  const fixture = seedFixture('bp-b573-f1-journey', [NODE_G])
  seedJourney(fixture.dbPath)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)
    const redoPatch = await patchChannel(app, REDO_CHANNEL)
    const undoChord = process.platform === 'darwin' ? 'Meta+z' : 'Control+z'

    // 建立可撤销的 Record 历史（clear Drop）。
    await dragNode(page, NODE_G, 550, 800)
    await expect.poll(() => nodeRow(fixture.dbPath, NODE_G.nodeId).position_x).toBeGreaterThan(300)
    await expect(undoButton(page)).toBeEnabled()
    const afterDrop = coreRows(fixture.dbPath)

    const scale = (await readViewport(page)).scale
    const group = journeyGroupXY(fixture.dbPath)
    const groupTray = await worldToScreen(page, {
      x: group.x - 18 + 80,
      y: group.y - 70 + 30
    })

    // Group 拖动：进行中按钮禁用，Cmd/Ctrl+Z 不产生 IPC、不改 SQLite。
    await page.mouse.move(groupTray.x, groupTray.y)
    await page.mouse.down()
    await page.mouse.move(groupTray.x + 40 * scale, groupTray.y + 24 * scale, { steps: 10 })
    await page.waitForTimeout(180)
    expect(await page.getAttribute('.canvas-wrap', 'data-journey-preview')).not.toBeNull()
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeDisabled()
    await page.keyboard.press(undoChord)
    await page.waitForTimeout(240)
    expect(await undoPatch.count()).toBe(0)
    expect(coreRows(fixture.dbPath)).toEqual(afterDrop)
    await page.mouse.up()
    await page.waitForTimeout(700)
    await expect(undoButton(page)).toBeEnabled()
    expect(await undoPatch.count()).toBe(0)
    expect(await redoPatch.count()).toBe(0)
    // 等 Group 移动提交落库后再用真实组位置定位 Event。
    await expect.poll(() => journeyGroupXY(fixture.dbPath).x - group.x).toBeGreaterThan(10)

    // Event 拖动：同样禁用按钮并阻止快捷键（Group 已移动，按最新组位置计算事件中心）。
    const movedGroup = journeyGroupXY(fixture.dbPath)
    const eventCenter = await worldToScreen(page, {
      x: movedGroup.x + JOURNEY_EVENT_W / 2,
      y: movedGroup.y + JOURNEY_EVENT_H / 2
    })
    await page.mouse.move(eventCenter.x, eventCenter.y)
    await page.mouse.down()
    await page.mouse.move(eventCenter.x + 36 * scale, eventCenter.y - 24 * scale, { steps: 10 })
    await page.waitForTimeout(180)
    expect(await page.getAttribute('.canvas-wrap', 'data-journey-preview')).not.toBeNull()
    await expect(undoButton(page)).toBeDisabled()
    await page.keyboard.press(undoChord)
    await page.waitForTimeout(240)
    expect(await undoPatch.count()).toBe(0)
    expect(coreRows(fixture.dbPath)).toEqual(afterDrop)
    await page.mouse.up()
    await page.waitForTimeout(700)
    await expect(undoButton(page)).toBeEnabled()
    expect(await undoPatch.count()).toBe(0)

    // Escape 取消 Group 拖动：活动状态释放，历史按钮恢复可用。
    const group2 = journeyGroupXY(fixture.dbPath)
    const tray2 = await worldToScreen(page, {
      x: group2.x - 18 + 80,
      y: group2.y - 70 + 30
    })
    await page.mouse.move(tray2.x, tray2.y)
    await page.mouse.down()
    await page.mouse.move(tray2.x + 30 * scale, tray2.y + 16 * scale, { steps: 8 })
    await page.waitForTimeout(160)
    await expect(undoButton(page)).toBeDisabled()
    await page.keyboard.press('Escape')
    await page.waitForTimeout(260)
    await expect(undoButton(page)).toBeEnabled()
    await page.mouse.up()
    await page.waitForTimeout(300)
    expect(await undoPatch.count()).toBe(0)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('F1 画布切换清除 Journey 活动拖动状态：新画布不被残留禁用', async () => {
  test.setTimeout(180_000)
  const secondG: SeedNode = {
    nodeId: 'b5730000-2222-4222-8222-000000000092',
    recordId: 'b5730000-3333-4333-8333-000000000092',
    title: '第二画布历史节点',
    x: 300,
    y: 100
  }
  const fixture = seedFixture('bp-b573-f1-switch', [NODE_G], {
    withSecondCanvas: true,
    secondNodes: [secondG]
  })
  seedJourney(fixture.dbPath)
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)

    // 在第二画布建立独立 Undo 历史。
    await switchToCanvas(page, '第二画布')
    await refit(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    await dragNode(page, secondG, 600, 400)
    await expect.poll(() => nodeRow(fixture.dbPath, secondG.nodeId).position_x).toBeGreaterThan(450)
    await expect(undoButton(page)).toBeEnabled()

    // 回到第一画布（无历史）：开始 Journey Group 拖动。
    await switchToCanvas(page, '撤销重做验收画布')
    await refit(page)
    await expect(undoButton(page)).toBeDisabled()
    const scale = (await readViewport(page)).scale
    const group = journeyGroupXY(fixture.dbPath)
    const tray = await worldToScreen(page, { x: group.x - 18 + 80, y: group.y - 70 + 30 })
    await page.mouse.move(tray.x, tray.y)
    await page.mouse.down()
    await page.mouse.move(tray.x + 30 * scale, tray.y + 16 * scale, { steps: 10 })
    await page.waitForTimeout(180)
    expect(await page.getAttribute('.canvas-wrap', 'data-journey-preview')).not.toBeNull()

    // 拖动未松手即通过 UI swticher 切回第二画布。
    await page.evaluate(() => {
      ;(document.querySelector('.switcher-trigger') as HTMLElement | null)?.click()
    })
    await page.waitForTimeout(150)
    await page.evaluate(() => {
      const target = Array.from(document.querySelectorAll('.switcher-item')).find((item) =>
        (item.textContent ?? '').includes('第二画布')
      )
      ;(target?.querySelector('.switcher-item__main') as HTMLElement | null)?.click()
    })
    await expect(page.locator('.switcher-trigger__name')).toContainText('第二画布')
    await page.waitForTimeout(500)
    await page.mouse.up()

    // 第二画布有自身历史：按钮必须可用（上一画布 Journey 活动状态不得残留）。
    await expect(undoButton(page)).toBeEnabled()
    expect(await redoButton(page).isDisabled()).toBe(true)
    expect(await undoPatch.count()).toBe(0)
    await undoButton(page).click()
    await expect
      .poll(() => Math.abs(nodeRow(fixture.dbPath, secondG.nodeId).position_x - secondG.x))
      .toBeLessThanOrEqual(0.01)
    expect(await undoPatch.count()).toBe(1)
    await expect(redoButton(page)).toBeEnabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// Final Gate F2（P2）：已消费 keydown 不重复处理
// ===========================================================================

test('F2 event.defaultPrevented：前置消费者已 preventDefault 时 HUD 不执行 Undo', async () => {
  test.setTimeout(180_000)
  const fixture = seedFixture('bp-b573-f2-prevented', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)
    const undoChord = process.platform === 'darwin' ? 'Meta+z' : 'Control+z'
    const initial = coreRows(fixture.dbPath)
    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    const afterDrop = coreRows(fixture.dbPath)
    await expect(undoButton(page)).toBeEnabled()

    // document capture 阶段先消费 Cmd/Ctrl+Z（HUD 的 window 冒泡监听随后收到同一事件）。
    await page.evaluate(() => {
      const holder = window as unknown as {
        __b573PreventHandler?: (event: KeyboardEvent) => void
      }
      const handler = (event: KeyboardEvent): void => {
        if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
          event.preventDefault()
        }
      }
      holder.__b573PreventHandler = handler
      document.addEventListener('keydown', handler, true)
    })
    await page.locator('.canvas-wrap').click({ position: { x: 40, y: 40 } })
    await page.keyboard.press(undoChord)
    await page.waitForTimeout(300)
    expect(await undoPatch.count()).toBe(0)
    expect(coreRows(fixture.dbPath)).toEqual(afterDrop)
    await expect(undoButton(page)).toBeEnabled()

    // 移除前置消费者后，同样的快捷键恢复正常 Undo。
    await page.evaluate(() => {
      const holder = window as unknown as {
        __b573PreventHandler?: (event: KeyboardEvent) => void
      }
      if (holder.__b573PreventHandler) {
        document.removeEventListener('keydown', holder.__b573PreventHandler, true)
      }
    })
    await page.keyboard.press(undoChord)
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(initial)
    expect(await undoPatch.count()).toBe(1)
    await expect(redoButton(page)).toBeEnabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// Final Gate F3（P2）：旧画布在途操作锁 / finally 归属
// ===========================================================================

test('F3 旧画布在途操作锁不阻塞新画布，旧 finally 不释放新操作锁', async () => {
  test.setTimeout(240_000)
  const secondA: SeedNode = {
    nodeId: 'b5730000-2222-4222-8222-000000000023',
    recordId: 'b5730000-3333-4333-8333-000000000023',
    title: '第二画布节点',
    x: 300,
    y: 100
  }
  const fixture = seedFixture('bp-b573-f3-lock', [NODE_A, NODE_B], {
    withSecondCanvas: true,
    secondNodes: [secondA]
  })
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)

    // A 画布建立 Undo 历史。
    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    await expect(undoButton(page)).toBeEnabled()

    // B 画布建立自己的 Undo 历史。
    await switchToCanvas(page, '第二画布')
    await refit(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    await dragNode(page, secondA, 0, 0)
    await waitDBPosition(fixture.dbPath, secondA.nodeId, 0, 0)
    await expect(undoButton(page)).toBeEnabled()

    // 回 A：开启 Undo 闸门，A 的 Undo 请求挂起在 Main handler 之前。
    await switchToCanvas(page, '撤销重做验收画布')
    await refit(page)
    await expect(undoButton(page)).toBeEnabled()
    await setChannelHold(app, UNDO_CHANNEL, true)
    await undoButton(page).click()
    await expect.poll(() => undoPatch.count()).toBe(1)
    await expect.poll(() => waitingRequests(app, UNDO_CHANNEL)).toBe(1)

    // A 的 Undo 在途期间切到 B：B 的 Undo 必须立即可用（旧 Canvas 锁不得阻塞新画布）。
    await switchToCanvas(page, '第二画布')
    await refit(page)
    await expect(undoButton(page)).toBeEnabled()
    await undoButton(page).click()
    await expect.poll(() => undoPatch.count()).toBe(2)
    await expect.poll(() => waitingRequests(app, UNDO_CHANNEL)).toBe(2)
    // B 处于撤销中：按钮禁用。
    await expect(undoButton(page)).toBeDisabled()

    // 放行 A 的旧请求：A 的 Undo 完成（DB 恢复种子）；其 finally 不得释放 B 的锁。
    await releaseChannel(app, UNDO_CHANNEL, CANVAS_ID)
    await expect
      .poll(() => Math.abs(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x - NODE_A.x))
      .toBeLessThanOrEqual(0.01)
    await expect.poll(() => waitingRequests(app, UNDO_CHANNEL)).toBe(1)
    // B 仍持有自己的操作锁与 busy phase：按钮保持禁用。
    await expect(undoButton(page)).toBeDisabled()
    // 再次触发 B 的 Undo：不产生重复 IPC（锁未被释放 + busy 保护）。
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z')
    await page.waitForTimeout(220)
    expect(await undoPatch.count()).toBe(2)
    expect(await waitingRequests(app, UNDO_CHANNEL)).toBe(1)
    // B 的请求仍挂在闸门后，尚未写库。
    expect(nodeRow(fixture.dbPath, secondA.nodeId).position_x).toBeCloseTo(0, 3)

    // 放行 B 的请求：B 的 Undo 完成，DB 恢复 B 种子；两侧 Registry 一致。
    await releaseChannel(app, UNDO_CHANNEL, CANVAS2_ID)
    await expect
      .poll(() => Math.abs(nodeRow(fixture.dbPath, secondA.nodeId).position_x - secondA.x))
      .toBeLessThanOrEqual(0.01)
    await expect.poll(() => waitingRequests(app, UNDO_CHANNEL)).toBe(0)
    await expect(redoButton(page)).toBeEnabled()
    await expect(undoButton(page)).toBeDisabled()
    expect(await undoPatch.count()).toBe(2)

    // 切回 A：A 的 Registry 已是 undone（Redo 可用），与 DB 一致。
    await switchToCanvas(page, '撤销重做验收画布')
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeEnabled()
    expect(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x).toBeCloseTo(NODE_A.x, 3)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ===========================================================================
// Final Gate F4（P2）：historyTick 竞争后 HUD 不永久 busy
// ===========================================================================

test('F4 Undo 在途发生新 Drop：historyTick 竞争后 HUD 恢复可操作，最新历史可撤销', async () => {
  test.setTimeout(240_000)
  const fixture = seedFixture('bp-b573-f4-undo', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const undoPatch = await patchChannel(app, UNDO_CHANNEL)
    const statusPatch = await patchChannel(app, STATUS_CHANNEL)

    // Drop1 建立历史。
    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    const afterDrop1 = coreRows(fixture.dbPath)
    await expect(undoButton(page)).toBeEnabled()

    // 挂起 Undo：点击后进入 undoing。
    await setChannelHold(app, UNDO_CHANNEL, true)
    await undoButton(page).click()
    await expect.poll(() => undoPatch.count()).toBe(1)
    await expect.poll(() => waitingRequests(app, UNDO_CHANNEL)).toBe(1)
    await expect(undoButton(page)).toBeDisabled()
    await expect(page.locator('.canvas-layout-toast')).toContainText('正在计算布局')

    // 挂起期间完成新的 Record Drop（覆盖历史槽）并触发 historyTick 状态同步。
    const statusBefore = await statusPatch.count()
    await dragNode(page, { x: 0, y: 0 }, 300, 250)
    await expect
      .poll(() => Math.abs(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x - 300))
      .toBeLessThanOrEqual(3)
    await expect.poll(() => statusPatch.count()).toBeGreaterThan(statusBefore)
    const afterDrop2 = coreRows(fixture.dbPath)
    const changesAfterDrop2 = changeLogCount(fixture.dbPath)

    // 放行旧 Undo（旧 Token 已被新 Drop 覆盖，且 seq 已因 historyTick 失配）。
    await releaseChannel(app, UNDO_CHANNEL)
    // HUD 不得停留在 undoing/busy：toast 消失，按钮按最新 Drop 记录恢复。
    await expect(page.locator('.canvas-layout-toast')).toHaveCount(0)
    await expect(undoButton(page)).toBeEnabled()
    await expect(redoButton(page)).toBeDisabled()
    // 旧 Undo 没有产生任何写库：新 Drop 结果与 change_log 保持。
    expect(coreRows(fixture.dbPath)).toEqual(afterDrop2)
    expect(changeLogCount(fixture.dbPath)).toBe(changesAfterDrop2)
    expect(await undoPatch.count()).toBe(1)

    // 最新历史记录仍可操作：撤销新 Drop 回到 Drop1 后状态。
    await undoButton(page).click()
    await expect.poll(() => coreRows(fixture.dbPath)).toEqual(afterDrop1)
    await expect(redoButton(page)).toBeEnabled()
    await expect(undoButton(page)).toBeDisabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('F4 Redo 在途发生新 Drop：旧响应丢弃后 finally 清理 busy，新历史仍可撤销', async () => {
  test.setTimeout(240_000)
  const fixture = seedFixture('bp-b573-f4-redo', [NODE_A, NODE_B])
  const { app, page } = await launch(fixture)
  try {
    await enterCanvas(page)
    await setZoom(page, 1, { x: 120, y: 90 })
    const redoPatch = await patchChannel(app, REDO_CHANNEL)
    const statusPatch = await patchChannel(app, STATUS_CHANNEL)

    // Drop1 → Undo：进入 undone，Redo 可用。
    await dragNode(page, NODE_A, 0, 0)
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, 0, 0)
    await expect(undoButton(page)).toBeEnabled()
    await undoButton(page).click()
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, NODE_A.x, NODE_A.y)
    await expect(redoButton(page)).toBeEnabled()

    // 挂起 Redo：点击后进入 redoing。
    await setChannelHold(app, REDO_CHANNEL, true)
    await redoButton(page).click()
    await expect.poll(() => redoPatch.count()).toBe(1)
    await expect.poll(() => waitingRequests(app, REDO_CHANNEL)).toBe(1)
    await expect(redoButton(page)).toBeDisabled()
    await expect(page.locator('.canvas-layout-toast')).toContainText('正在计算布局')

    // 挂起期间完成新的 Record Drop（覆盖 undone 记录）并触发 historyTick。
    const statusBefore = await statusPatch.count()
    await dragNode(page, NODE_A, 0, 0)
    await expect
      .poll(() => Math.abs(nodeRow(fixture.dbPath, NODE_A.nodeId).position_x))
      .toBeLessThanOrEqual(0.01)
    await expect.poll(() => statusPatch.count()).toBeGreaterThan(statusBefore)
    const afterDrop2 = coreRows(fixture.dbPath)
    const changesAfterDrop2 = changeLogCount(fixture.dbPath)

    // 放行旧 Redo：记录已被新 Drop 覆盖（旧 redoToken 失效），响应被 seq 丢弃。
    await releaseChannel(app, REDO_CHANNEL)
    await expect(page.locator('.canvas-layout-toast')).toHaveCount(0)
    await expect(undoButton(page)).toBeEnabled()
    await expect(redoButton(page)).toBeDisabled()
    expect(coreRows(fixture.dbPath)).toEqual(afterDrop2)
    expect(changeLogCount(fixture.dbPath)).toBe(changesAfterDrop2)

    // 新 Drop 记录可撤销：回到 Undo 后（种子）位置。
    await undoButton(page).click()
    await waitDBPosition(fixture.dbPath, NODE_A.nodeId, NODE_A.x, NODE_A.y)
    await expect(redoButton(page)).toBeEnabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})
