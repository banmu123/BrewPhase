import { test, expect, _electron as electronLauncher } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pinLocale } from './locale'
import { migrations } from '../../src/main/database/migrations'

/**
 * Journey 事件卡片拖动坐标回归（真实 Electron + 真实 SQLite）。
 *
 * 回归点：EventNodeShape 嵌在 JourneyGroup 的 `<Group x={originX}>` 内，
 * 拖结束 e.target.x() 是**相对分组的局部坐标**；DB 存的是**画布绝对坐标**。
 * 旧实现把局部坐标直接落库 → 重渲染 localOf 再减一次 origin → 卡片跳到分组外。
 *
 * 本测试刻意把分组原点放在非零位置（60,140），这样漏加 origin 时坐标必然错位，
 * 能稳定复现；断言以**直接查库**为准。
 */

const CANVAS_ID = 'c1c1c1c1-1111-4111-8111-000000000001'
const JOURNEY_ID = 'j1j1j1j1-1111-4111-8111-000000000001'
const EVENT_ID = 'e1e1e1e1-1111-4111-8111-000000000001'
const CLIENT_ID = 'm1m1m1m1-1111-4111-8111-000000000001'
const ORIGIN = { x: 60, y: 140 }
const EVENT_ABS = { x: ORIGIN.x + 40, y: ORIGIN.y + 80 } // 事件卡片的画布绝对坐标
const EVENT_W = 264
const EVENT_H = 160
const NOW = Date.now()

type Fixture = { userData: string; dbPath: string }

function seed(fixture: Fixture): void {
  mkdirSync(fixture.userData, { recursive: true })
  const db = new Database(fixture.dbPath)
  db.pragma('busy_timeout = 5000')
  for (const m of migrations) db.exec(m.sql)
  db.pragma(`user_version = ${migrations.length}`)

  db.prepare('insert into canvases (id, name, note, is_sample, created_at, updated_at) values (?,?,?,?,?,?)')
    .run(CANVAS_ID, '拖动坐标回归', '', 0, NOW, NOW)
  db.prepare('insert into mcp_clients (id, name, token_hash, scopes, created_at) values (?,?,?,?,?)')
    .run(CLIENT_ID, 'seed', 'x', '[]', NOW)
  db.prepare(
    `insert into agent_journeys (id, title, goal, status, source_client_id, source_agent, model,
       work_context_id, created_at, started_at, updated_at, completed_at, capture_mode, schema_version)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`
  ).run(JOURNEY_ID, '拖动测试', '', 'running', CLIENT_ID, 'codex', 'gpt-5', null, NOW, NOW, NOW, null, 'workflow_summary')
  db.prepare(
    `insert into agent_journey_events (id, journey_id, sequence, event_type, role, status, evidence_level,
       title, summary, content, reason, source_client_id, source_agent, model, attempt_id, parent_event_id,
       idempotency_key, occurred_at, received_at, updated_at, metadata)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,null)`
  ).run(EVENT_ID, JOURNEY_ID, 1, 'plan', 'agent', 'completed', 'agent_reported',
    '拖动测试事件', '', '', '', CLIENT_ID, 'codex', 'gpt-5', null, null, 'drag-k1', NOW, NOW, NOW)

  const placement = db.prepare(
    `insert into canvas_journey_placements (id, canvas_id, journey_id, event_id,
       position_x, position_y, width, height, z_index, collapsed, updated_at)
     values (?,?,?,?,?,?,?,?,0,0,?)`
  )
  // 分组行（内容原点）放在非零位置，暴露坐标 bug
  placement.run('p1', CANVAS_ID, JOURNEY_ID, null, ORIGIN.x, ORIGIN.y, 360, 260, NOW)
  placement.run('p2', CANVAS_ID, JOURNEY_ID, EVENT_ID, EVENT_ABS.x, EVENT_ABS.y, EVENT_W, EVENT_H, NOW)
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

function readEventPos(dbPath: string): { x: number; y: number } {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.prepare('select position_x as x, position_y as y from canvas_journey_placements where event_id = ?')
      .get(EVENT_ID) as { x: number; y: number }
  } finally {
    db.close()
  }
}

async function worldToScreen(page: Page, world: { x: number; y: number }) {
  const wrapBox = (await page.locator('.canvas-wrap').boundingBox())!
  const [scale, offX, offY] = ((await page.getAttribute('.canvas-wrap', 'data-viewport')) ?? '1,0,0')
    .split(',').map(Number)
  return { x: wrapBox.x + world.x * scale + offX, y: wrapBox.y + world.y * scale + offY }
}

test('Journey 事件卡片拖动：落库为画布绝对坐标，重渲染不跳位', async () => {
  test.setTimeout(120_000)
  const dir = mkdtempSync(join(tmpdir(), 'bp-journey-drag-'))
  const fixture: Fixture = { userData: dir, dbPath: join(dir, 'brewphase.db') }
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await page.getByRole('button', { name: '画布', exact: true }).click()
    await page.locator('.gallery-card__open').click()
    await expect(page.locator('.canvas-topbar')).toBeVisible()
    await page.getByRole('button', { name: '适配全部内容' }).click()
    await page.waitForTimeout(600)

    const before = readEventPos(fixture.dbPath)
    expect(before.x).toBe(EVENT_ABS.x)
    expect(before.y).toBe(EVENT_ABS.y)

    // 拖动位移 +120/+90（屏幕像素按 scale 换算回世界坐标）
    const [scale] = ((await page.getAttribute('.canvas-wrap', 'data-viewport')) ?? '1,0,0').split(',').map(Number)
    const dx = 120
    const dy = 90
    const from = await worldToScreen(page, { x: EVENT_ABS.x + EVENT_W / 2, y: EVENT_ABS.y + EVENT_H / 2 })
    const to = await worldToScreen(page, { x: EVENT_ABS.x + EVENT_W / 2 + dx, y: EVENT_ABS.y + EVENT_H / 2 + dy })
    expect(to.x - from.x).toBeCloseTo(dx * scale, 0)
    expect(to.y - from.y).toBeCloseTo(dy * scale, 0)

    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 14 })
    await page.mouse.up()
    await page.waitForTimeout(800) // dragend → IPC 落库

    const after = readEventPos(fixture.dbPath)
    // 落库必须是绝对坐标 = 原绝对 + 位移；旧 bug 会得到一个 origin 量级（60/140）的错位值。
    // 精度 0（<0.5px）：鼠标位移经 scale 换算有亚像素舍入，但绝不能差出 origin 的大小。
    expect(after.x).toBeCloseTo(EVENT_ABS.x + dx, 0)
    expect(after.y).toBeCloseTo(EVENT_ABS.y + dy, 0)

    // 重开画布：位置不跳变（与落库一致）
    await page.locator('.canvas-back').click()
    await expect(page.locator('.gallery-grid')).toBeVisible()
    await page.locator('.gallery-card__open').click()
    await expect(page.locator('.canvas-topbar')).toBeVisible()
    await page.waitForTimeout(800)
    const reopened = readEventPos(fixture.dbPath)
    expect(reopened.x).toBeCloseTo(after.x, 1)
    expect(reopened.y).toBeCloseTo(after.y, 1)
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
