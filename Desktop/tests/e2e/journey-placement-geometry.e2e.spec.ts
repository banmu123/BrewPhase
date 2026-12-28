import { _electron as electronLauncher, expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations } from '../../src/main/database/migrations'
import { pinLocale } from './locale'
import { computeCanvasJourneyGeometry } from '../../src/shared/domain/journey-placement-geometry'
import { fitViewport } from '../../src/shared/domain/placement'
import { CANVAS_LIMITS } from '../../src/shared/contracts'

/**
 * Batch 5.2：真实 Electron + 独立临时 userData 的 Journey 视觉几何 / 视口适配 / LayoutPlan 失效验收。
 * 无任何 mock 或 LiveDrag 事件处理；视口断言用与生产同一份 Geometry Domain + fitViewport 计算。
 */
const CANVAS_ID = 'b5520000-1111-4111-8111-000000000001'
const JOURNEY_ID = 'b5520000-1111-4111-8111-000000000002'
const EVENT_IDS = [1, 2, 3, 4].map((i) => `b5520000-1111-4111-8111-00000000010${i}`)
const RECORD_ID = 'b5520000-1111-4111-8111-000000000021'
const NODE_ID = 'b5520000-1111-4111-8111-000000000022'
const NOTE_ID = 'b5520000-1111-4111-8111-000000000023'
const MOVABLE_RECORD_ID = 'b5520000-1111-4111-8111-000000000024'
const MOVABLE_NODE_ID = 'b5520000-1111-4111-8111-000000000025'
const CLIENT_ID = 'b5520000-1111-4111-8111-000000000031'

const ORIGIN_X = 400
const ORIGIN_Y = 300
const EVENT_W = 264
const EVENT_H = 160

type Fixture = { userData: string; dbPath: string }

function movableRect(stress: boolean) {
  return stress
    ? { x: 2200, y: 1200, width: 220, height: 170 }
    : { x: 1850, y: 270, width: 220, height: 70 }
}

const STATIC_RECTS = [
  { x: 1800, y: 260, width: 220, height: 80 },
  { x: 1800, y: 285, width: 220, height: 55 }
]

function seed(fixture: Fixture, stressNode = false): void {
  mkdirSync(fixture.userData, { recursive: true })
  const db = new Database(fixture.dbPath)
  db.pragma('busy_timeout = 5000')
  for (const migration of migrations) db.exec(migration.sql)
  db.pragma(`user_version = ${migrations.length}`)
  const now = Date.now()

  db.prepare(
    `insert into canvases (id, name, note, is_sample, created_at, updated_at) values (?,?,?,?,?,?)`
  ).run(CANVAS_ID, 'Batch 5.2 几何验收', '', 0, now, now)
  db.prepare(
    `insert into mcp_clients (id, name, token_hash, scopes, created_at) values (?,?,?,?,?)`
  ).run(CLIENT_ID, 'seed', 'x', '[]', now)
  const record = db.prepare(
    `insert into records (id, carrier, title, note, url_string, provider, source_name, author_name,
       summary, content_kind, link_page, metadata_status, is_sample, created_at, updated_at)
     values (?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`
  )
  record.run(RECORD_ID, 'text', 'Journey 关联记录', '', '', 'generic', '', '', '', '', 1, 'idle', now, now)
  record.run(MOVABLE_RECORD_ID, 'text', '待整理记录', '', '', 'generic', '', '', '', '', 1, 'idle', now, now)

  const node = db.prepare(
    `insert into canvas_nodes (id, canvas_id, record_id, position_x, position_y, width, height,
       z_index, annotation, is_position_manual, created_at, updated_at)
     values (?,?,?,?,?,?,?,?,?,?,?,?)`
  )
  node.run(NODE_ID, CANVAS_ID, RECORD_ID, 1800, 260, 220, 80, 1, '', 0, now, now)
  const movable = movableRect(stressNode)
  node.run(MOVABLE_NODE_ID, CANVAS_ID, MOVABLE_RECORD_ID, movable.x, movable.y, movable.width, movable.height, 2, '', 0, now, now)
  db.prepare(
    `insert into canvas_notes (id, canvas_id, title, body, color, position_x, position_y, width, height, created_at, updated_at)
     values (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(NOTE_ID, CANVAS_ID, '便签', '内容', '#f6f2df', 1800, 285, 220, 55, now, now)

  db.prepare(
    `insert into agent_journeys (id, title, goal, status, source_client_id, source_agent, model,
       work_context_id, created_at, started_at, updated_at, completed_at, capture_mode, schema_version)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`
  ).run(JOURNEY_ID, 'Batch 5.2 流程', '几何验收', 'running', CLIENT_ID, 'codex', 'gpt-5',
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
      `b52-k${index + 1}`, now, now, now)
  })

  const placement = db.prepare(
    `insert into canvas_journey_placements (id, canvas_id, journey_id, event_id,
       position_x, position_y, width, height, z_index, collapsed, is_position_manual, updated_at)
     values (?,?,?,?,?,?,?,?,0,?,0,?)`
  )
  // 分组行宽高为创建时快照；实际视觉几何由统一 Geometry Domain 从事件摆位重算。
  placement.run('b5520000-1111-4111-8111-000000000300', CANVAS_ID, JOURNEY_ID, null,
    ORIGIN_X, ORIGIN_Y, 640, 248, 0, now)
  // 首个事件刻意移到托盘左侧之外（托盘左边界 = ORIGIN_X - 18 = 382）；
  // 末个事件向下拉开，使折叠前后真实视觉高度显著变化。
  const eventXY = [
    [ORIGIN_X - 160, ORIGIN_Y],
    [ORIGIN_X + 340, ORIGIN_Y],
    [ORIGIN_X + 680, ORIGIN_Y],
    [ORIGIN_X + 1020, ORIGIN_Y + 600]
  ]
  EVENT_IDS.forEach((id, index) => {
    placement.run(`b5520000-1111-4111-8111-00000000031${index}`, CANVAS_ID, JOURNEY_ID, id,
      eventXY[index][0], eventXY[index][1], EVENT_W, EVENT_H, 0, now)
  })
  db.close()
}

function snapshot(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true })
  const data = {
    nodes: db.prepare('select * from canvas_nodes order by id').all(),
    notes: db.prepare('select * from canvas_notes order by id').all(),
    placements: db.prepare('select * from canvas_journey_placements order by id').all(),
    changes: (db.prepare('select count(*) as c from change_log').get() as { c: number }).c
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

type CanvasJourneyDto = Parameters<typeof computeCanvasJourneyGeometry>[0]

async function expectedFitZoom(page: Page, journeys: CanvasJourneyDto[], stressNode = false): Promise<number> {
  const wrap = (await page.locator('.canvas-wrap').boundingBox())!
  const rects = [
    ...STATIC_RECTS,
    movableRect(stressNode),
    ...journeys.map((journey) => {
      const bounds = computeCanvasJourneyGeometry(journey).visualBounds
      return { x: bounds.x - 6, y: bounds.y - 6, width: bounds.width + 12, height: bounds.height + 12 }
    })
  ]
  return Math.round(
    fitViewport(rects, { width: wrap.width, height: wrap.height }, 80, CANVAS_LIMITS).scale * 100
  )
}

async function currentZoom(page: Page): Promise<number> {
  const text = await page.locator('.canvas-hud__zoom').textContent()
  return Number((text ?? '').replace('%', ''))
}

async function journeysFromBridge(page: Page): Promise<CanvasJourneyDto[]> {
  return page.evaluate((canvasId) => {
    const bridge = (window as unknown as {
      brewphase: { canvas: { journeys: (id: string) => Promise<CanvasJourneyDto[]> } }
    }).brewphase.canvas
    return bridge.journeys(canvasId)
  }, CANVAS_ID)
}

test('Journey/Event 实际位置、Event 越界适配视口、折叠展开与缩放', async () => {
  test.setTimeout(180_000)
  const fixture: Fixture = {
    userData: mkdtempSync(join(tmpdir(), 'bp-b52-e2e-')),
    dbPath: ''
  }
  fixture.dbPath = join(fixture.userData, 'brewphase.db')
  seed(fixture)
  const { app, page } = await launch(fixture)
  try {
    await page.getByRole('button', { name: '画布', exact: true }).click()
    await page.locator('.gallery-card__open').first().click()
    await expect(page.locator('.canvas-hud')).toBeVisible()

    const expanded = await journeysFromBridge(page)
    expect(expanded).toHaveLength(1)
    const geometry = computeCanvasJourneyGeometry(expanded[0])
    expect(geometry.tray.x).toBe(ORIGIN_X - 18)
    expect(geometry.tray.y).toBe(ORIGIN_Y - 70)
    expect(geometry.outsideRects.length).toBeGreaterThan(0)
    expect(geometry.visualBounds.x).toBe(ORIGIN_X - 160)
    expect(expanded[0].nodes.find((item) => item.event_id === EVENT_IDS[0])!.position_x).toBe(ORIGIN_X - 160)

    await page.getByRole('button', { name: '适配全部内容' }).click()
    await expect.poll(() => currentZoom(page)).toBe(await expectedFitZoom(page, expanded))
    // 若按旧口径只取托盘（忽略越界 Event），缩放会更大 → 反证越界 Event 已纳入适配
    const wrap = (await page.locator('.canvas-wrap').boundingBox())!
    const zoomIfTrayOnly = Math.round(fitViewport(
      [
        { x: geometry.tray.x - 6, y: geometry.tray.y - 6, width: geometry.tray.width + 12, height: geometry.tray.height + 12 },
        ...STATIC_RECTS,
        movableRect(false)
      ],
      wrap,
      80,
      CANVAS_LIMITS
    ).scale * 100)
    expect(await currentZoom(page)).toBeLessThan(zoomIfTrayOnly)

    const zoomBefore = await currentZoom(page)
    await page.getByRole('button', { name: '放大' }).click()
    await expect.poll(() => currentZoom(page)).not.toBe(zoomBefore)
    await page.getByRole('button', { name: '适配全部内容' }).click()
    await expect.poll(() => currentZoom(page)).toBe(await expectedFitZoom(page, expanded))

    await page.evaluate(({ canvasId, journeyId }) => {
      const bridge = (window as unknown as {
        brewphase: { canvas: { collapseJourney: (c: string, j: string, collapsed: boolean) => Promise<unknown> } }
      }).brewphase.canvas
      return bridge.collapseJourney(canvasId, journeyId, true)
    }, { canvasId: CANVAS_ID, journeyId: JOURNEY_ID })
    await page.waitForTimeout(250)
    const collapsed = await journeysFromBridge(page)
    expect(collapsed[0].placement.collapsed).toBe(true)
    await page.getByRole('button', { name: '适配全部内容' }).click()
    await expect.poll(() => currentZoom(page)).toBe(await expectedFitZoom(page, collapsed))
    expect(await currentZoom(page)).toBeGreaterThan(zoomBefore)

    await page.evaluate(({ canvasId, journeyId }) => {
      const bridge = (window as unknown as {
        brewphase: { canvas: { collapseJourney: (c: string, j: string, collapsed: boolean) => Promise<unknown> } }
      }).brewphase.canvas
      return bridge.collapseJourney(canvasId, journeyId, false)
    }, { canvasId: CANVAS_ID, journeyId: JOURNEY_ID })
    await page.waitForTimeout(250)
    const reExpanded = await journeysFromBridge(page)
    await page.getByRole('button', { name: '适配全部内容' }).click()
    await expect.poll(() => currentZoom(page)).toBe(await expectedFitZoom(page, reExpanded))
    expect(await currentZoom(page)).toBe(zoomBefore)
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})

test('自动布局预览后 Event 位置变化：旧 Plan 被拒绝且零部分写入', async () => {
  test.setTimeout(180_000)
  const fixture: Fixture = {
    userData: mkdtempSync(join(tmpdir(), 'bp-b52-e2e-plan-')),
    dbPath: ''
  }
  fixture.dbPath = join(fixture.userData, 'brewphase.db')
  seed(fixture, true)
  const { app, page } = await launch(fixture)
  try {
    await page.getByRole('button', { name: '画布', exact: true }).click()
    await page.locator('.gallery-card__open').first().click()
    await expect(page.locator('.canvas-hud')).toBeVisible()

    await page.getByRole('button', { name: '画布布局' }).click()
    await page.locator('.canvas-hud__menu').getByRole('menuitem', { name: '自动整理' }).click()
    await expect(page.locator('.canvas-layout-dialog')).toBeVisible()
    const beforeMutation = snapshot(fixture.dbPath)

    // 预览后移动 Event 到托盘外：分组行未变，但静态占用与指纹必须变化
    const db = new Database(fixture.dbPath)
    db.pragma('busy_timeout = 5000')
    db.prepare(
      `update canvas_journey_placements set position_x = position_x - 120
       where canvas_id = ? and event_id = ?`
    ).run(CANVAS_ID, EVENT_IDS[1])
    db.close()
    const afterMutation = snapshot(fixture.dbPath)
    expect(afterMutation).not.toBe(beforeMutation)

    await page.locator('.canvas-layout-dialog').getByRole('button', { name: '确认执行' }).click()
    await expect(page.locator('.canvas-layout-toast')).toContainText('画布已发生变化，旧预览已过期')
    expect(snapshot(fixture.dbPath)).toBe(afterMutation)
    await expect(page.locator('.canvas-wrap')).toBeVisible()
  } finally {
    await app.close()
    rmSync(fixture.userData, { recursive: true, force: true })
  }
})
