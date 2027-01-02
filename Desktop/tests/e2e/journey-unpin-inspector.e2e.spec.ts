import { test, expect, _electron as electronLauncher } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations } from '../../src/main/database/migrations'
import { pinLocale } from './locale'
import { openSpace } from './nav'

/**
 * Phase 3 Batch 6.3.3.4：Journey Inspector Unpin UI 的真实端到端验收。
 *
 * 复用既有基础设施（不重新发明启动 / 建库 / IPC 拦截）：
 * - Electron + 真实 SQLite（migrations 全量执行后直插种子行，同 canvas-hud-shared-lease）；
 * - IPC 闸门沿用 patchChannel / setChannelHold / releaseChannel 的挂起-计数模式，
 *   并扩展「注入失败」模式用于 error 与 casSynced=false 降级文案（同一包装机制）；
 * - Inspector 交互沿用 journey-fusion 的视口坐标换算点击。
 *
 * 断言以直接查库 + HUD 按钮 + Inspector 文本为准，不依赖动画或颜色。
 */

const CANVAS_A = 'c3330000-1111-4111-8111-000000000002'
const CANVAS_B = 'c3330000-1111-4111-8111-000000000003'
const JOURNEY_A = 'c3330000-1111-4111-8111-000000000001'
const EVENT_1 = 'c3330000-1111-4111-8111-000000000011'
const EVENT_2 = 'c3330000-1111-4111-8111-000000000012'
const EVENT_3 = 'c3330000-1111-4111-8111-000000000013'
const RECORD_A = 'c3330000-1111-4111-8111-000000000021'
const NODE_A = 'c3330000-1111-4111-8111-000000000041'
const CLIENT_ID = 'c3330000-1111-4111-8111-000000000031'

const UNPIN_EVENT_CHANNEL = 'canvas:journey:event:unpin'
const UNPIN_GROUP_CHANNEL = 'canvas:journey:unpin'
const UNDO_CHANNEL = 'canvas:layout:undo'
const JOURNEYS_CHANNEL = 'canvas:journeys'

type PinLayout = { group: boolean; e1: boolean; e2: boolean; e3: boolean }

type Fixture = { userData: string; dbPath: string }

type PlacementRow = {
  id: string
  canvas_id: string
  journey_id: string
  event_id: string | null
  position_x: number
  position_y: number
  is_position_manual: number
  updated_at: number
}

type NodeRow = { id: string; position_x: number; position_y: number; is_position_manual: number }

function makeFixture(name: string): Fixture {
  const userData = mkdtempSync(join(tmpdir(), `${name}-`))
  return { userData, dbPath: join(userData, 'brewphase.db') }
}

function seedFixture(name: string, pins: PinLayout, withRecordNode = false): Fixture {
  const fixture = makeFixture(name)
  mkdirSync(fixture.userData, { recursive: true })
  const db = new Database(fixture.dbPath)
  db.pragma('busy_timeout = 5000')
  for (const migration of migrations) db.exec(migration.sql)
  db.pragma(`user_version = ${migrations.length}`)
  const now = Date.now()

  const insertCanvas = db.prepare(
    `insert into canvases (id, name, note, is_sample, created_at, updated_at) values (?,?,?,?,?,?)`
  )
  insertCanvas.run(CANVAS_A, 'Unpin 验收画布', '', 0, now, now)
  insertCanvas.run(CANVAS_B, '第二画布', '', 0, now, now)

  db.prepare(
    `insert into mcp_clients (id, name, token_hash, scopes, created_at) values (?,?,?,?,?)`
  ).run(CLIENT_ID, 'seed', 'x', '[]', now)

  db.prepare(
    `insert into agent_journeys (id, title, goal, status, source_client_id, source_agent, model,
       work_context_id, created_at, started_at, updated_at, completed_at, capture_mode, schema_version)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`
  ).run(
    JOURNEY_A,
    'Inspector Unpin 验收 Journey',
    '验证固定状态展示与解除固定',
    'running',
    CLIENT_ID,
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
  const events: Array<[string, number, string]> = [
    [EVENT_1, 1, '第一个事件'],
    [EVENT_2, 2, '第二个事件'],
    [EVENT_3, 3, '第三个事件']
  ]
  for (const [id, sequence, title] of events) {
    insertEvent.run(
      id, JOURNEY_A, sequence, 'execution', 'agent', 'completed', 'agent_reported',
      title, `${title}摘要`, '', '',
      CLIENT_ID, 'codex', 'gpt-5', null, null, `seed-${id}`, now, now, now
    )
  }

  // 直接播种摆位（绕过 Picker 流程）：1 分组 + 3 事件，manual 位按用例设置。
  const insertPlacement = db.prepare(
    `insert into canvas_journey_placements (id, canvas_id, journey_id, event_id, position_x, position_y,
       width, height, z_index, collapsed, is_position_manual, updated_at)
     values (?,?,?,?,?,?,?,?,0,0,?,?)`
  )
  insertPlacement.run(
    'c3330000-2222-4222-8222-000000000001', CANVAS_A, JOURNEY_A, null,
    100, 100, 320, 200, pins.group ? 1 : 0, now + 1
  )
  insertPlacement.run('c3330000-2222-4222-8222-000000000011', CANVAS_A, JOURNEY_A, EVENT_1, 140, 180, 300, 180, pins.e1 ? 1 : 0, now + 2)
  insertPlacement.run('c3330000-2222-4222-8222-000000000012', CANVAS_A, JOURNEY_A, EVENT_2, 480, 180, 300, 180, pins.e2 ? 1 : 0, now + 3)
  insertPlacement.run('c3330000-2222-4222-8222-000000000013', CANVAS_A, JOURNEY_A, EVENT_3, 820, 180, 300, 180, pins.e3 ? 1 : 0, now + 4)

  if (withRecordNode) {
    db.prepare(
      `insert into records (id, carrier, title, note, url_string, provider, platform_content_id, media_path, preview_path,
         is_sample, created_at, updated_at)
       values (?, 'text', ?, '', '', 'generic', null, null, null, 0, ?, ?)`
    ).run(RECORD_A, '基线拖动记录节点', now, now)
    db.prepare(
      `insert into canvas_nodes (id, canvas_id, record_id, position_x, position_y, width, height,
         z_index, annotation, is_position_manual, created_at, updated_at)
       values (?, ?, ?, 200, 900, 240, 180, 0, '', 0, ?, ?)`
    ).run(NODE_A, CANVAS_A, RECORD_A, now + 5, now + 5)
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

async function openCanvas(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: '画布', exact: true }).click()
  await page.locator('.gallery-card', { hasText: name }).locator('.gallery-card__open').click()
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
  await page.waitForTimeout(500)
}

async function worldToScreen(
  page: Page,
  world: { x: number; y: number }
): Promise<{ x: number; y: number }> {
  const viewport = await page.getAttribute('.canvas-wrap', 'data-viewport')
  const [scale, offX, offY] = (viewport ?? '1,0,0').split(',').map(Number)
  const box = (await page.locator('.canvas-wrap').boundingBox())!
  return { x: box.x + world.x * scale + offX, y: box.y + world.y * scale + offY }
}

/** 点击事件卡（世界坐标 + 卡内偏移）直到 Inspector 打开并显示目标事件标题。 */
async function selectEvent(
  page: Page,
  placement: { position_x: number; position_y: number; width?: number; height?: number },
  expectedTitle: string
): Promise<void> {
  const screen = await worldToScreen(page, {
    x: placement.position_x + 30,
    y: placement.position_y + 20
  })
  await expect(async () => {
    await page.mouse.click(screen.x, screen.y)
    await page.waitForTimeout(300)
    await expect(page.locator('.node-panel')).toBeVisible({ timeout: 2_000 })
    await expect(page.locator('.node-panel')).toContainText(expectedTitle, { timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
}

/** 点击分组头部（组原点右侧偏移），选中 Journey 本体（无事件选中）。 */
async function selectJourneyGroup(page: Page, group: { position_x: number; position_y: number }): Promise<void> {
  const screen = await worldToScreen(page, { x: group.position_x + 60, y: group.position_y + 18 })
  await expect(async () => {
    await page.mouse.click(screen.x, screen.y)
    await page.waitForTimeout(300)
    await expect(page.locator('.node-panel .journey-inspector')).toBeVisible({ timeout: 2_000 })
    await expect(page.locator('.node-panel').getByRole('button', { name: '解除整组固定' })).toBeVisible({
      timeout: 2_000
    })
  }).toPass({ timeout: 20_000 })
}

async function dragWorld(
  page: Page,
  from: { x: number; y: number; width?: number; height?: number },
  toX: number,
  toY: number
): Promise<void> {
  const start = await worldToScreen(page, {
    x: from.position_x + (from.width ?? 240) / 2,
    y: from.position_y + (from.height ?? 180) / 2
  })
  const end = await worldToScreen(page, { x: toX + (from.width ?? 240) / 2, y: toY + (from.height ?? 180) / 2 })
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(end.x, end.y, { steps: 10 })
  await page.waitForTimeout(180)
  await page.mouse.up()
  await page.waitForTimeout(500)
}

// ── IPC 包装（沿用 6.3.3.2 的挂起 / 计数模式，扩展注入失败模式） ──────────

type ChannelMode = 'pass' | 'hold' | 'reject'

async function patchChannelWithModes(
  app: ElectronApplication,
  channel: string
): Promise<{ count: () => Promise<number> }> {
  await app.evaluate(
    ({ ipcMain }, args) => {
      const store = ipcMain as unknown as {
        __bp6334Orig?: Record<string, unknown>
        __bp6334Count?: Record<string, number>
        __bp6334Mode?: Record<string, ChannelMode>
        __bp6334Waiters?: Record<string, Array<() => void>>
      }
      store.__bp6334Orig ??= {}
      store.__bp6334Count ??= {}
      store.__bp6334Mode ??= {}
      const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
      const registered = invokeHandlers.get(args.channel)
      const original =
        typeof registered === 'function'
          ? registered
          : (registered as { callback?: unknown } | undefined)?.callback
      if (typeof original !== 'function') throw new Error(`${args.channel} handler not registered`)
      if (!(args.channel in store.__bp6334Orig)) {
        store.__bp6334Orig[args.channel] = original
        store.__bp6334Count[args.channel] = 0
        store.__bp6334Mode[args.channel] = 'pass'
      }
      ipcMain.removeHandler(args.channel)
      ipcMain.handle(args.channel, async (event, payload) => {
        const box = store as Required<Pick<typeof store, '__bp6334Count' | '__bp6334Mode'>> & {
          __bp6334Orig: Record<string, unknown>
          __bp6334Waiters?: Record<string, Array<() => void>>
        }
        box.__bp6334Count![args.channel] = (box.__bp6334Count![args.channel] ?? 0) + 1
        const mode = box.__bp6334Mode![args.channel] ?? 'pass'
        if (mode === 'hold') {
          await new Promise<void>((resolve) => {
            ;(box.__bp6334Waiters ??= {})[args.channel] ??= []
            box.__bp6334Waiters![args.channel]!.push(resolve)
          })
          // 释放后重读模式：允许在挂起期间把通道切换为 reject / pass。
        }
        const effectiveMode = box.__bp6334Mode![args.channel] ?? 'pass'
        if (effectiveMode === 'reject') {
          throw new Error('injected failure for e2e')
        }
        return await (box.__bp6334Orig![args.channel] as (e: unknown, p: unknown) => unknown)(event, payload)
      })
    },
    { channel }
  )
  return {
    count: () =>
      app.evaluate(
        ({ ipcMain }, target) =>
          (ipcMain as unknown as { __bp6334Count?: Record<string, number> }).__bp6334Count?.[target] ?? 0,
        channel
      )
  }
}

async function setChannelMode(app: ElectronApplication, channel: string, mode: ChannelMode): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, args) => {
      const store = ipcMain as unknown as { __bp6334Mode?: Record<string, ChannelMode> }
      ;(store.__bp6334Mode ??= {})[args.channel] = args.mode
    },
    { channel, mode }
  )
}

async function releaseChannel(app: ElectronApplication, channel: string): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, args) => {
      const store = ipcMain as unknown as { __bp6334Waiters?: Record<string, Array<() => void>> }
      const queue = store.__bp6334Waiters?.[args.channel] ?? []
      store.__bp6334Waiters![args.channel] = []
      for (const resolve of queue) resolve()
    },
    { channel }
  )
}

// ── 读取辅助 ────────────────────────────────────────────────────────────────

function read(dbPath: string, sql: string, ...params: unknown[]): unknown[] {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.prepare(sql).all(...(params as never[]))
  } finally {
    db.close()
  }
}

function placementRow(dbPath: string, eventId: string): PlacementRow {
  const rows = read(
    dbPath,
    `select id, canvas_id, journey_id, event_id, position_x, position_y, is_position_manual, updated_at
     from canvas_journey_placements where event_id = ?`,
    eventId
  ) as PlacementRow[]
  return rows[0]!
}

function groupRow(dbPath: string, canvasId: string): PlacementRow {
  const rows = read(
    dbPath,
    `select id, canvas_id, journey_id, event_id, position_x, position_y, is_position_manual, updated_at
     from canvas_journey_placements where canvas_id = ? and event_id is null`,
    canvasId
  ) as PlacementRow[]
  return rows[0]!
}

function nodeRow(dbPath: string, nodeId: string): NodeRow {
  const rows = read(
    dbPath,
    `select id, position_x, position_y, is_position_manual from canvas_nodes where id = ?`,
    nodeId
  ) as NodeRow[]
  return rows[0]!
}

function unpinButton(page: Page) {
  return page.locator('.node-panel').getByRole('button', { name: '解除固定', exact: true })
}

function groupUnpinButton(page: Page) {
  return page.locator('.node-panel').getByRole('button', { name: '解除整组固定', exact: true })
}

function undoButton(page: Page) {
  return page.locator('.canvas-hud__history').getByRole('button', { name: '撤销', exact: true })
}

function redoButton(page: Page) {
  return page.locator('.canvas-hud__history').getByRole('button', { name: '重做', exact: true })
}

const PANEL = '.node-panel'

// ═══════════════════════════════════════════════════════════════════════════
// A. 单 Event Unpin 全链
// ═══════════════════════════════════════════════════════════════════════════

test('6.3.3.4 A 单 Event Unpin：状态展示、解除、HUD Undo/Redo 多轮', async () => {
  test.setTimeout(240_000)
  const fixture = seedFixture('bp-b6334-event', { group: false, e1: true, e2: true, e3: true })
  const { app, page } = await launch(fixture)
  try {
    await openCanvas(page, 'Unpin 验收画布')
    await expect(undoButton(page)).toBeDisabled()
    await selectEvent(page, { position_x: 140, position_y: 180, width: 300, height: 180 }, '第一个事件')

    // 固定状态展示来自真实 DTO；HUD 尚无历史。
    await expect(page.locator(PANEL).getByText('已固定', { exact: true })).toBeVisible()
    await expect(unpinButton(page)).toBeVisible()
    await expect(unpinButton(page)).toBeEnabled()
    await expect(groupUnpinButton(page)).toBeVisible()
    await expect(page.locator(PANEL).getByText('3 个事件已固定')).toBeVisible()
    await expect(undoButton(page)).toBeDisabled()

    // 解除固定：只有目标 Event 的 manual 置 0，其余行不变；HUD Undo 立即可用。
    await unpinButton(page).click()
    await expect
      .poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual, { timeout: 10_000 })
      .toBe(0)
    await expect(page.locator(PANEL).getByText('已解除固定。')).toBeVisible()
    expect(placementRow(fixture.dbPath, EVENT_2).is_position_manual).toBe(1)
    expect(placementRow(fixture.dbPath, EVENT_3).is_position_manual).toBe(1)
    expect(groupRow(fixture.dbPath, CANVAS_A).is_position_manual).toBe(0)
    await expect(undoButton(page)).toBeEnabled()

    // 权威 DTO 刷新后：固定 chip 与按钮消失（不可再解除）。
    await expect(unpinButton(page)).toHaveCount(0)
    await expect(page.locator(PANEL).getByText('已固定', { exact: true })).toHaveCount(0)

    // 关闭面板后做 HUD 回归（面板会遮挡 HUD 历史按钮）。
    await page.locator(PANEL).getByRole('button', { name: '关闭面板' }).click()
    await expect(page.locator(PANEL)).toHaveCount(0)

    // HUD Undo / Redo 多轮：manual 位随 token 轮换精确翻转。
    await undoButton(page).click()
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(1)
    await expect(redoButton(page)).toBeEnabled()
    await redoButton(page).click()
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(0)
    await undoButton(page).click()
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(1)
    await redoButton(page).click()
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(0)
    await expect(undoButton(page)).toBeEnabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// B. 整组 Unpin：摘要计数、确认取消、确认执行、混合状态恢复
// ═══════════════════════════════════════════════════════════════════════════

test('6.3.3.4 B 整组 Unpin：确认弹层计数、取消零写入、确认后混合状态精确解除与恢复', async () => {
  test.setTimeout(240_000)
  // 混合固定：分组 + 事件1/3 固定，事件2 未固定。
  const fixture = seedFixture('bp-b6334-group', { group: true, e1: true, e2: false, e3: true })
  const { app, page } = await launch(fixture)
  try {
    await openCanvas(page, 'Unpin 验收画布')
    const group = groupRow(fixture.dbPath, CANVAS_A)
    await selectJourneyGroup(page, { position_x: group.position_x, position_y: group.position_y })

    // 摘要计数区分固定成员：分组与 2 个事件。
    await expect(page.locator(PANEL).getByText('分组与 2 个事件已固定')).toBeVisible()
    await expect(groupUnpinButton(page)).toBeEnabled()

    // 确认弹层准确说明影响范围；取消零写入。
    await groupUnpinButton(page).click()
    const dialog = page.locator('.dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('解除整组固定？')
    await expect(dialog).toContainText('分组与 2 个事件')
    const before = read(
      fixture.dbPath,
      `select event_id, is_position_manual, updated_at from canvas_journey_placements order by event_id`
    ) as Array<{ event_id: string | null; is_position_manual: number; updated_at: number }>
    const event2UpdatedAtBefore = before.find((row) => row.event_id === EVENT_2)!.updated_at
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toHaveCount(0)
    await page.waitForTimeout(400)
    const afterCancel = read(
      fixture.dbPath,
      `select event_id, is_position_manual, updated_at from canvas_journey_placements order by event_id`
    )
    expect(afterCancel).toEqual(before)

    // 确认执行：固定成员解除，未固定的事件2 不发生任何变化（updated_at 不动）。
    await groupUnpinButton(page).click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: '解除整组固定' }).click()
    await expect
      .poll(() => groupRow(fixture.dbPath, CANVAS_A).is_position_manual, { timeout: 10_000 })
      .toBe(0)
    expect(placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(0)
    expect(placementRow(fixture.dbPath, EVENT_3).is_position_manual).toBe(0)
    const event2 = placementRow(fixture.dbPath, EVENT_2)
    expect(event2.is_position_manual).toBe(0)
    expect(event2.updated_at).toBe(event2UpdatedAtBefore)
    await expect(page.locator(PANEL).getByText('已解除固定。')).toBeVisible()

    // 关闭面板后做 HUD 回归（面板会遮挡 HUD 历史按钮）。
    await page.locator(PANEL).getByRole('button', { name: '关闭面板' }).click()
    await expect(page.locator(PANEL)).toHaveCount(0)
    await expect(undoButton(page)).toBeEnabled()

    // HUD Undo 精确恢复混合状态（含事件2 的 updated_at 仍不动）。
    await undoButton(page).click()
    await expect.poll(() => groupRow(fixture.dbPath, CANVAS_A).is_position_manual).toBe(1)
    expect(placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(1)
    expect(placementRow(fixture.dbPath, EVENT_3).is_position_manual).toBe(1)
    expect(placementRow(fixture.dbPath, EVENT_2).updated_at).toBe(event2UpdatedAtBefore)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// C1. unchanged：外部已解除固定后点击 → 幂等提示、零写入、零历史
// ═══════════════════════════════════════════════════════════════════════════

test('6.3.3.4 C1 unchanged：Main 已无固定时点击返回幂等提示且不产生历史', async () => {
  test.setTimeout(240_000)
  const fixture = seedFixture('bp-b6334-unchanged', { group: false, e1: true, e2: true, e3: true })
  const { app, page } = await launch(fixture)
  const unpinPatch = await patchChannelWithModes(app, UNPIN_EVENT_CHANNEL)
  try {
    await openCanvas(page, 'Unpin 验收画布')
    await selectEvent(page, { position_x: 140, position_y: 180, width: 300, height: 180 }, '第一个事件')
    await expect(unpinButton(page)).toBeEnabled()

    // 外部直写 DB 解除固定（UI DTO 未刷新，按钮仍在）。
    const db = new Database(fixture.dbPath)
    db.prepare('update canvas_journey_placements set is_position_manual = 0 where event_id = ?').run(EVENT_1)
    db.close()
    const before = placementRow(fixture.dbPath, EVENT_1)

    await unpinButton(page).click()
    await expect(page.locator(PANEL).getByText('该内容本就没有固定。')).toBeVisible({ timeout: 10_000 })
    expect(await unpinPatch.count()).toBe(1)
    const after = placementRow(fixture.dbPath, EVENT_1)
    expect(after.is_position_manual).toBe(0)
    expect(after.updated_at).toBe(before.updated_at) // changed=false 零写入
    await expect(undoButton(page)).toBeDisabled() // 无历史产生
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// C2. stale：外部移动坐标后点击 → STALE 反馈、Main 拒绝不重试
// ═══════════════════════════════════════════════════════════════════════════

test('6.3.3.4 C2 stale：外部数据变化后点击显示 stale 反馈且不自动重试', async () => {
  test.setTimeout(240_000)
  const fixture = seedFixture('bp-b6334-stale', { group: false, e1: true, e2: true, e3: true })
  const { app, page } = await launch(fixture)
  const unpinPatch = await patchChannelWithModes(app, UNPIN_EVENT_CHANNEL)
  try {
    await openCanvas(page, 'Unpin 验收画布')
    await selectEvent(page, { position_x: 140, position_y: 180, width: 300, height: 180 }, '第一个事件')
    await expect(unpinButton(page)).toBeEnabled()

    // 外部直写：只移动坐标（manual/updated_at 不变）→ expected 坐标失配 → STALE。
    const db = new Database(fixture.dbPath)
    db.prepare('update canvas_journey_placements set position_x = position_x + 77 where event_id = ?').run(EVENT_1)
    db.close()

    await unpinButton(page).click()
    await expect(page.locator(PANEL).getByText('画布数据已变化，本次未按旧状态提交', { exact: false })).toBeVisible({
      timeout: 10_000
    })
    expect(await unpinPatch.count()).toBe(1) // Handler 不自动重试
    // Main 拒绝：manual 仍为 1，未被旧快照覆盖。
    expect(placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(1)
    // Handler 的权威重读已刷新 DTO：外部新坐标展示在画布上（不可见），至少按钮仍可用。
    await expect(unpinButton(page)).toBeEnabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// C3. busy：HUD Undo 持有 lease 期间 Inspector 入口禁用
// ═══════════════════════════════════════════════════════════════════════════

test('6.3.3.4 C3 busy：HUD 布局操作持有 lease 时 Inspector Unpin 入口禁用', async () => {
  test.setTimeout(240_000)
  const fixture = seedFixture('bp-b6334-busy', { group: false, e1: true, e2: true, e3: true })
  const { app, page } = await launch(fixture)
  const undoPatch = await patchChannelWithModes(app, UNDO_CHANNEL)
  try {
    await openCanvas(page, 'Unpin 验收画布')
    await selectEvent(page, { position_x: 140, position_y: 180, width: 300, height: 180 }, '第一个事件')
    // 先产生一次真实历史（HUD Undo 可用），再挂起 Undo 通道。
    await unpinButton(page).click()
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(0)
    await expect(undoButton(page)).toBeEnabled()

    await setChannelMode(app, UNDO_CHANNEL, 'hold')
    // 面板遮挡 HUD 按钮：改用全局快捷键触发同一 Undo 入口（焦点在 body）。
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z')
    await expect(undoButton(page)).toBeDisabled() // HUD 自持 lease
    // 共享 lease 投影：Inspector 的入口同步禁用。
    await expect(groupUnpinButton(page)).toBeDisabled()
    // 事件已解除固定后按钮消失；用整组按钮作为 lease 禁用的观测点（事件1 可经 HUD 之外重新固定？
    // 不引入额外入口——这里断言可见的整组入口禁用即可）。
    await releaseChannel(app, UNDO_CHANNEL)
    await expect
      .poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual)
      .toBe(1)
    await expect(redoButton(page)).toBeEnabled()
    await expect(groupUnpinButton(page)).toBeEnabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// C4. error：注入 Unpin IPC 失败 → 原始错误反馈、零写入
// ═══════════════════════════════════════════════════════════════════════════

test('6.3.3.4 C4 error：IPC 注入失败时显示错误反馈且不伪装成成功', async () => {
  test.setTimeout(240_000)
  const fixture = seedFixture('bp-b6334-error', { group: false, e1: true, e2: true, e3: true })
  const { app, page } = await launch(fixture)
  await patchChannelWithModes(app, UNPIN_EVENT_CHANNEL)
  try {
    await openCanvas(page, 'Unpin 验收画布')
    await selectEvent(page, { position_x: 140, position_y: 180, width: 300, height: 180 }, '第一个事件')
    await setChannelMode(app, UNPIN_EVENT_CHANNEL, 'reject')
    await unpinButton(page).click()
    // Electron invoke 会把主进程异常包装为 "Error invoking remote method ..."，
    // 断言改按两段关键子文本匹配。
    await expect(page.locator(PANEL).getByText('解除固定失败：', { exact: false })).toBeVisible({
      timeout: 10_000
    })
    await expect(page.locator(PANEL).getByText('injected failure for e2e', { exact: false })).toBeVisible()
    // Handler 的恢复链已做权威重读，但 Main 拒绝 → 数据不变。
    expect(placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(1)
    await expect(undoButton(page)).toBeDisabled()
    // 恢复通道后按钮重新可用（finally 已释放 lease）。
    await setChannelMode(app, UNPIN_EVENT_CHANNEL, 'pass')
    await expect(unpinButton(page)).toBeEnabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// C5. casSynced=false：权威刷新挂起时不提前报成功；刷新连续失败时降级文案
// ═══════════════════════════════════════════════════════════════════════════

test('6.3.3.4 C5 casSynced：刷新挂起期间保持 pending，连续失败后降级文案并最终收敛', async () => {
  test.setTimeout(300_000)
  const fixture = seedFixture('bp-b6334-cassync', { group: false, e1: true, e2: true, e3: true })
  const { app, page } = await launch(fixture)
  await patchChannelWithModes(app, JOURNEYS_CHANNEL)
  try {
    await openCanvas(page, 'Unpin 验收画布')
    await selectEvent(page, { position_x: 140, position_y: 180, width: 300, height: 180 }, '第一个事件')
    await expect(unpinButton(page)).toBeEnabled()

    // Phase 1（pending）：挂起 canvas:journeys → Unpin IPC 已提交，但权威刷新在途——
    // 不允许提前显示「已解除固定。」成功文案，按钮保持 pending 文案。
    await setChannelMode(app, JOURNEYS_CHANNEL, 'hold')
    await unpinButton(page).click()
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(0)
    await page.waitForTimeout(600)
    await expect(page.locator(PANEL).getByText('已解除固定。')).toHaveCount(0)
    await expect(page.locator(PANEL).getByText('正在解除固定…')).toBeVisible()

    // Phase 2（fail）：释放挂起并注入失败 → 三次权威重读全部失败 → casSynced=false 降级文案。
    await setChannelMode(app, JOURNEYS_CHANNEL, 'reject')
    await releaseChannel(app, JOURNEYS_CHANNEL)
    await expect(page.locator(PANEL).getByText('已解除固定，但画布数据刷新尚未确认。')).toBeVisible({
      timeout: 15_000
    })
    await expect(page.locator(PANEL).getByText('已解除固定。')).toHaveCount(0)

    // Phase 3（recover）：恢复通道后「重新加载」收敛权威状态，HUD Undo 可用。
    await setChannelMode(app, JOURNEYS_CHANNEL, 'pass')
    await page.locator('.canvas-failure').getByRole('button', { name: '重新加载' }).click()
    await expect(undoButton(page)).toBeEnabled({ timeout: 15_000 })
    expect(placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(0)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// D. Konva 拖动与 Lease
// ═══════════════════════════════════════════════════════════════════════════

test('6.3.3.4 D Konva：lease 在途期间 Journey 拖动被禁、Record 节点行为不变、释放后恢复', async () => {
  test.setTimeout(300_000)
  const fixture = seedFixture(
    'bp-b6334-konva',
    { group: false, e1: true, e2: true, e3: true },
    true
  )
  const { app, page } = await launch(fixture)
  const unpinPatch = await patchChannelWithModes(app, UNPIN_EVENT_CHANNEL)
  await patchChannelWithModes(app, UNDO_CHANNEL)
  try {
    await openCanvas(page, 'Unpin 验收画布')
    await selectEvent(page, { position_x: 140, position_y: 180, width: 300, height: 180 }, '第一个事件')

    // Unpin 在途（hold）：事件2 卡片拖动不产生位移与提交。
    await setChannelMode(app, UNPIN_EVENT_CHANNEL, 'hold')
    await unpinButton(page).click()
    await expect.poll(() => unpinPatch.count()).toBe(1)
    const event2Before = placementRow(fixture.dbPath, EVENT_2)
    await dragWorld(
      page,
      { position_x: event2Before.position_x, position_y: event2Before.position_y, width: 300, height: 180 },
      event2Before.position_x + 200,
      event2Before.position_y + 120
    )
    await page.waitForTimeout(400)
    const event2After = placementRow(fixture.dbPath, EVENT_2)
    expect(event2After.position_x).toBe(event2Before.position_x)
    expect(event2After.updated_at).toBe(event2Before.updated_at)

    // 释放：Unpin 完成（event1 解除），HUD Undo 立即可用。
    await releaseChannel(app, UNPIN_EVENT_CHANNEL)
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(0)
    await expect(undoButton(page)).toBeEnabled()

    // HUD 布局 lease 在途期间 Journey 拖动同样被禁止（本批明确接受的收紧）。
    // 注意：本节先于任何拖动提交，保证 Unpin 历史的几何指纹未被外部写操作改变。
    await setChannelMode(app, UNDO_CHANNEL, 'hold')
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z')
    await expect(undoButton(page)).toBeDisabled()
    const event3Before = placementRow(fixture.dbPath, EVENT_3)
    await dragWorld(
      page,
      { position_x: event3Before.position_x, position_y: event3Before.position_y, width: 300, height: 180 },
      event3Before.position_x + 150,
      event3Before.position_y + 100
    )
    await page.waitForTimeout(400)
    expect(placementRow(fixture.dbPath, EVENT_3).position_x).toBe(event3Before.position_x)
    // 释放 Undo：历史完整（期间无指纹写入）→ event1 恢复固定。
    await releaseChannel(app, UNDO_CHANNEL)
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(1)

    // lease 全部释放后：Journey 拖动恢复 + Record 节点拖动行为不变（基线放最后，
    // 避免其指纹写入干扰上面的 Undo 断言）。
    const event2Target = placementRow(fixture.dbPath, EVENT_2)
    await dragWorld(
      page,
      { position_x: event2Target.position_x, position_y: event2Target.position_y, width: 300, height: 180 },
      event2Target.position_x + 200,
      event2Target.position_y + 120
    )
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_2).position_x).not.toBe(event2Target.position_x)
    const nodeBefore = nodeRow(fixture.dbPath, NODE_A)
    await dragWorld(page, { position_x: nodeBefore.position_x, position_y: nodeBefore.position_y }, 620, 1050)
    await expect
      .poll(() => nodeRow(fixture.dbPath, NODE_A).position_x)
      .not.toBe(nodeBefore.position_x)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// E. 生命周期：A→B→A 与模块卸载、Inspector 目标切换
// ═══════════════════════════════════════════════════════════════════════════

test('6.3.3.4 E 生命周期：A 挂起 → B 正常 → 切回 A 外部 lease → 放行收敛；模块卸载安全', async () => {
  test.setTimeout(300_000)
  const fixture = seedFixture('bp-b6334-lifecycle', { group: false, e1: true, e2: true, e3: true })
  const { app, page } = await launch(fixture)
  const unpinPatch = await patchChannelWithModes(app, UNPIN_EVENT_CHANNEL)
  try {
    await openCanvas(page, 'Unpin 验收画布')
    await selectEvent(page, { position_x: 140, position_y: 180, width: 300, height: 180 }, '第一个事件')
    await setChannelMode(app, UNPIN_EVENT_CHANNEL, 'hold')
    await unpinButton(page).click()
    await expect.poll(() => unpinPatch.count()).toBe(1)

    // 切到 B：B 正常展示与操作（无 Journey）；A 的 lease 不阻塞 B。
    await switchToCanvas(page, '第二画布')
    await expect(page.locator('.canvas-wrap')).toBeVisible()
    await expect(page.locator('.node-panel')).toHaveCount(0)

    // 切回 A：画布切换清空选中（面板关闭）；A 的在途 lease 使 HUD 历史禁用。
    await switchToCanvas(page, 'Unpin 验收画布')
    await expect(page.locator('.node-panel')).toHaveCount(0)
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeDisabled()

    // 放行：A 的 Handler 正确完成；屏障刷新后 HUD Undo 可用；无交叉污染。
    await releaseChannel(app, UNPIN_EVENT_CHANNEL)
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(0)
    await expect(undoButton(page)).toBeEnabled({ timeout: 15_000 })

    // 模块卸载：再次挂起并触发，经 Studio 首页切到记录模块卸载 CanvasPage，放行后无崩溃。
    await setChannelMode(app, UNPIN_EVENT_CHANNEL, 'hold')
    await switchToCanvas(page, '第二画布')
    await switchToCanvas(page, 'Unpin 验收画布')
    await page.getByRole('button', { name: '适配全部内容' }).click()
    await page.waitForTimeout(400)
    await selectEvent(page, { position_x: 480, position_y: 180, width: 300, height: 180 }, '第二个事件')
    await unpinButton(page).click()
    await expect.poll(() => unpinPatch.count()).toBe(2)
    await openSpace(page, '记录')
    await expect(page.locator('.canvas-topbar')).toHaveCount(0)
    await releaseChannel(app, UNPIN_EVENT_CHANNEL)
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_2).is_position_manual).toBe(0)
    // 重新进入 Canvas：状态由权威读取恢复，lease 已释放，Undo 可用。
    await openSpace(page, '画布')
    await page.locator('.gallery-card', { hasText: 'Unpin 验收画布' }).locator('.gallery-card__open').click()
    await expect(page.locator('.canvas-topbar')).toBeVisible()
    await expect(undoButton(page)).toBeEnabled({ timeout: 15_000 })
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('6.3.3.4 F Inspector 目标切换：旧操作的反馈不落到新选中目标', async () => {
  test.setTimeout(240_000)
  const fixture = seedFixture('bp-b6334-target', { group: false, e1: true, e2: true, e3: true })
  const { app, page } = await launch(fixture)
  const unpinPatch = await patchChannelWithModes(app, UNPIN_EVENT_CHANNEL)
  try {
    await openCanvas(page, 'Unpin 验收画布')
    await selectEvent(page, { position_x: 140, position_y: 180, width: 300, height: 180 }, '第一个事件')
    await setChannelMode(app, UNPIN_EVENT_CHANNEL, 'hold')
    await unpinButton(page).click()
    await expect.poll(() => unpinPatch.count()).toBe(1)

    // 切换选中到事件2：面板显示事件2，无事件1 的 pending 残留。
    await selectEvent(page, { position_x: 480, position_y: 180, width: 300, height: 180 }, '第二个事件')
    await expect(page.locator(PANEL).getByText('正在解除固定…')).toHaveCount(0)
    await expect(page.locator(PANEL).getByText('已解除固定。')).toHaveCount(0)

    // 放行：事件1 的操作按 Handler 原有语义完成（DB 落库）；
    // 事件2 的面板不出现事件1 的成功/错误/stale 反馈，也不会触发对事件2 的 Unpin。
    await releaseChannel(app, UNPIN_EVENT_CHANNEL)
    await expect.poll(() => placementRow(fixture.dbPath, EVENT_1).is_position_manual).toBe(0)
    await page.waitForTimeout(600)
    expect(await unpinPatch.count()).toBe(1)
    expect(placementRow(fixture.dbPath, EVENT_2).is_position_manual).toBe(1)
    await expect(page.locator(PANEL).getByText('已解除固定。')).toHaveCount(0)
    await expect(page.locator(PANEL).getByText('解除固定失败：', { exact: false })).toHaveCount(0)
    // 事件2 仍固定：其入口按钮保持可用（未被旧操作干扰）。
    await expect(unpinButton(page)).toBeEnabled()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})
