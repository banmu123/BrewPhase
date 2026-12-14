import { test, expect, type Page } from '@playwright/test'
import { pinLocale } from './locale'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electronLauncher } from '@playwright/test'
import { migrations } from '../../src/main/database/migrations'
import { encodeArtifactRef } from '../../src/main/application/agent-journey/evidence-artifact-codec'

/**
 * P6：Canvas Journey Inspector 的 Workspace Evidence 区域——真实界面验收。
 *
 * 真实 Electron + 真实 Konva 画布 + 真实 SQLite（fixture 在测试进程种子），
 * Canvas 与 Records 共用同一组证据组件（`JourneyEvidenceRows`）与同一条
 * 按需读取链路（`agent-journey:evidence:artifact`）：
 *
 *  1. 选中画布上的 Journey 事件 → Inspector 的证据区出现计数与文件行
 *  2. Agent 报告与工作区观察分块展示（`src/reported.ts` 仅报告；
 *     观察行来自快照文件）
 *  3. 点「查看证据」→ 才读取正文，弹层渲染 unified diff
 *  4. 零证据的旧 Journey → 明确「没有采集工作区证据」，不冒充「无详情」
 *
 * 「未选中事件」的 no-selection 态由纯函数单测覆盖
 * （`tests/unit/journey-evidence-section.test.ts`）——Konva 标题条的像素
 * 坐标对缩放与布局敏感，不在 E2E 里做脆弱断言。
 */

const CANVAS_ID = 'e2e00000-0000-4000-8000-000000000201'
const J_EVIDENCE = 'e2e00000-0000-4000-8000-000000000211'
const J_EMPTY = 'e2e00000-0000-4000-8000-000000000212'
const EVENT_EXEC = 'e2e00000-0000-4000-8000-000000000221'
const EVENT_PLAN = 'e2e00000-0000-4000-8000-000000000222'
const SNAP_START = 'e2e00000-0000-4000-8000-000000000231'
const SNAP_END = 'e2e00000-0000-4000-8000-000000000232'
const FILE_VIEWER = 'e2e00000-0000-4000-8000-000000000241'
const FILE_BIG = 'e2e00000-0000-4000-8000-000000000242'
const PLACE_EVIDENCE = 'e2e00000-0000-4000-8000-000000000251'
const PLACE_EMPTY = 'e2e00000-0000-4000-8000-000000000252'
const PLACE_EVENT_EXEC = 'e2e00000-0000-4000-8000-000000000253'
const PLACE_EVENT_PLAN = 'e2e00000-0000-4000-8000-000000000254'

const TITLE_EVIDENCE = '画布证据任务'
const TITLE_EMPTY = '画布空证据任务'

/** 带辨识字符串的 unified diff（点击前绝不能出现在 DOM 里）。 */
const DIFF_TEXT = [
  'diff --git a/src/viewer.ts b/src/viewer.ts',
  '--- a/src/viewer.ts',
  '+++ b/src/viewer.ts',
  '@@ -1,2 +1,2 @@',
  '-const old = 1',
  '+const answer = 42'
].join('\n')

type Fixture = { userData: string; dbPath: string }

function withDb(fixture: Fixture, run: (db: Database.Database) => void): void {
  const db = new Database(fixture.dbPath)
  db.pragma('busy_timeout = 5000')
  try {
    run(db)
  } finally {
    db.close()
  }
}

function seed(fixture: Fixture): void {
  mkdirSync(fixture.userData, { recursive: true })
  withDb(fixture, (db) => {
    for (const m of migrations) db.exec(m.sql)
    db.pragma(`user_version = ${migrations.length}`)
    const now = Date.now()

    db.prepare('insert into canvases (id, name, created_at, updated_at) values (?,?,?,?)').run(
      CANVAS_ID,
      '证据画布',
      now,
      now
    )

    const insertJourney = db.prepare(
      `insert into agent_journeys (id, title, goal, status, source_client_id, source_agent, model,
         work_context_id, workspace_id, created_at, started_at, updated_at, completed_at,
         capture_mode, schema_version)
       values (?,?,?,?,?,?,?,?,?,?,?,?,?, 'workflow_summary', 1)`
    )
    insertJourney.run(
      J_EVIDENCE,
      TITLE_EVIDENCE,
      '画布上查看工作区证据',
      'completed',
      'e2e-client',
      'codex',
      'gpt-5',
      null,
      null,
      now - 2_000,
      now - 1_500,
      now - 500,
      now - 500
    )
    insertJourney.run(
      J_EMPTY,
      TITLE_EMPTY,
      '没有证据的旧 Journey',
      'created',
      'e2e-client',
      'codex',
      'gpt-5',
      null,
      null,
      now - 1_000,
      null,
      now - 1_000,
      null
    )

    const insertEvent = db.prepare(
      `insert into agent_journey_events (id, journey_id, sequence, event_type, role, status,
         evidence_level, title, summary, content, reason, source_client_id, source_agent, model,
         attempt_id, parent_event_id, idempotency_key, occurred_at, received_at, updated_at, metadata)
       values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    // Agent Reported 只报了 src/reported.ts（工作区没有该路径 → reported_only 一行）
    const metadata = JSON.stringify({
      journey_detail_v1: {
        version: 1,
        changes: [
          {
            file_path: 'src/reported.ts',
            change_type: 'modified',
            change_summary: '调整了路由分发逻辑',
            before_behavior: '原先直接返回匹配结果',
            after_behavior: '现在经过缓存层再返回',
            why_this_location: '路由模块拥有所有请求分发的唯一决策权'
          }
        ]
      }
    })
    insertEvent.run(
      EVENT_EXEC,
      J_EVIDENCE,
      1,
      'execution',
      'agent',
      'completed',
      'agent_reported',
      '执行并生成证据',
      '窗口内产生了观察结果',
      '',
      '',
      'e2e-client',
      'codex',
      'gpt-5',
      null,
      null,
      'seed-canvas-evidence-1',
      now - 1_500,
      now - 1_500,
      now - 500,
      metadata
    )
    insertEvent.run(
      EVENT_PLAN,
      J_EMPTY,
      1,
      'plan',
      'agent',
      'completed',
      'agent_reported',
      '空证据计划',
      '没有工作区观察',
      '',
      '',
      'e2e-client',
      'codex',
      'gpt-5',
      null,
      null,
      'seed-canvas-evidence-2',
      now - 900,
      now - 900,
      now - 900,
      null
    )

    const insertSnapshot = db.prepare(
      `insert into journey_workspace_snapshots (id, journey_id, workspace_id, execution_event_id,
         snapshot_type, trigger_key, capture_status, comparison_status, captured_at, head_sha)
       values (?,?,?,?,?,?,?,?,?,?)`
    )
    insertSnapshot.run(SNAP_START, J_EVIDENCE, null, EVENT_EXEC, 'execution_start', 'start:c', 'ok', 'not_applicable', now - 1_400, 'sha-same')
    insertSnapshot.run(SNAP_END, J_EVIDENCE, null, EVENT_EXEC, 'execution_end', 'end:c', 'ok', 'complete', now - 600, 'sha-same')

    const insertFile = db.prepare(
      `insert into journey_snapshot_files (id, snapshot_id, repo_relative_path, change_kind,
         status_origin, content_hash_before, content_hash_after, insertions, deletions,
         artifact_ref, observation_status)
       values (?,?,?,?,?,?,?,?,?,?,?)`
    )
    insertFile.run(
      FILE_VIEWER,
      SNAP_END,
      'src/viewer.ts',
      'modified',
      'worktree',
      'hash-1',
      'hash-2',
      1,
      1,
      encodeArtifactRef({ kind: 'diff', text: DIFF_TEXT, insertions: 1, deletions: 1, byte_size: 0 }),
      'changed'
    )
    insertFile.run(
      FILE_BIG,
      SNAP_END,
      'src/big.ts',
      'modified',
      'worktree',
      'hash-3',
      'hash-4',
      7,
      0,
      encodeArtifactRef({ kind: 'over_budget', reason: 'file_budget', insertions: 7, deletions: 0 }),
      'changed'
    )

    // 两个分组摆位 + 两个事件卡摆位（事件卡缺摆位行 = 不渲染）。
    const insertPlacement = db.prepare(
      `insert into canvas_journey_placements (id, canvas_id, journey_id, event_id, position_x,
         position_y, width, height, z_index, collapsed, updated_at)
       values (?,?,?,?,?,?,?,?,?,?,?)`
    )
    insertPlacement.run(PLACE_EVIDENCE, CANVAS_ID, J_EVIDENCE, null, 100, 100, 240, 140, 0, 0, now)
    insertPlacement.run(PLACE_EMPTY, CANVAS_ID, J_EMPTY, null, 900, 100, 240, 140, 0, 0, now)
    insertPlacement.run(PLACE_EVENT_EXEC, CANVAS_ID, J_EVIDENCE, EVENT_EXEC, 118, 170, 264, 160, 0, 0, now)
    insertPlacement.run(PLACE_EVENT_PLAN, CANVAS_ID, J_EMPTY, EVENT_PLAN, 918, 170, 264, 160, 0, 0, now)
  })
}

async function launch(fixture: Fixture) {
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

/** 画布视口（`data-viewport` 约定：scale,offsetX,offsetY）。 */
async function readViewport(page: Page): Promise<{ scale: number; offsetX: number; offsetY: number }> {
  const raw = await page.getAttribute('.canvas-wrap', 'data-viewport')
  const [scale, offsetX, offsetY] = (raw ?? '1,0,0').split(',').map(Number)
  return { scale, offsetX, offsetY }
}

/** 世界坐标 → 页面坐标（与画布容器的变换一致，事件卡点击已实测命中）。 */
async function worldToScreen(
  page: Page,
  world: { x: number; y: number }
): Promise<{ x: number; y: number }> {
  const { scale, offsetX, offsetY } = await readViewport(page)
  const box = (await page.locator('.canvas-wrap').boundingBox())!
  return { x: box.x + world.x * scale + offsetX, y: box.y + world.y * scale + offsetY }
}

/** 打开 seed 好的画布并适配全部内容（视口稳定后坐标可算）。 */
async function openCanvas(page: Page): Promise<void> {
  await page.getByRole('button', { name: '画布', exact: true }).click()
  await expect(page.locator('.gallery-grid')).toBeVisible()
  await page.locator('.gallery-card', { hasText: '证据画布' }).locator('.gallery-card__open').click()
  await expect(page.locator('.canvas-wrap')).toBeVisible()
  await page.getByRole('button', { name: '适配全部内容' }).click()
  await page.waitForTimeout(300) // 等 fit 后的视口落定（data-viewport 更新）
}

/** 分组内第一个事件卡片中心（布局常量：left 18 / top 70 / 卡片 264×160）。 */
function firstEventCardCenter(group: { x: number; y: number }) {
  return { x: group.x + 18 + 132, y: group.y + 70 + 80 }
}

test('Canvas Journey Inspector：工作区证据区域与按需 Diff、空证据', async () => {
  test.setTimeout(180_000)

  const root = mkdtempSync(join(tmpdir(), 'bp-canvas-evidence-e2e-'))
  const fixture: Fixture = { userData: join(root, 'user'), dbPath: join(root, 'user', 'brewphase.db') }
  seed(fixture)

  const { app, page } = await launch(fixture)
  try {
    await openCanvas(page)

    // 画布已有 Journey 分组/事件卡，空状态引导不得继续占位。
    await expect(page.locator('.canvas-empty--guide')).toHaveCount(0)

    // ── 1：选中证据 Journey 的执行事件节点 → Inspector 打开 ─────────────
    const execPoint = await worldToScreen(page, firstEventCardCenter({ x: 100, y: 100 }))
    await page.mouse.click(execPoint.x, execPoint.y)
    await expect(page.locator('.node-panel')).toBeVisible()
    await expect(page.locator('.journey-inspector')).toBeVisible()

    // 面板滚到底部后，标题与关闭按钮仍须常驻可见。
    const panelClose = page.locator('.node-panel').getByRole('button', { name: '关闭面板' })
    await page.locator('.node-panel').evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await expect(panelClose).toBeVisible()

    // ── 2：证据区常驻计数与文件行（expanded=true，无需再展开）──────────
    const evidenceBlock = page.locator('.journey-event__evidence')
    await expect(evidenceBlock).toBeVisible()
    await expect(evidenceBlock).toContainText('工作区观察')
    // 观察文件 2 行（viewer + big）+ 仅报告 1 行（reported.ts）
    await expect(page.locator('.journey-evidence-file')).toHaveCount(3)
    await expect(page.locator('.journey-evidence-file', { hasText: 'src/viewer.ts' })).toBeVisible()
    // 关键语义：正文在点击前不在 DOM 里。
    await expect(page.locator('.journey-diff-modal')).toHaveCount(0)

    // ── 3：点「查看证据」才读取正文 ────────────────────────────────────
    await page
      .locator('.journey-evidence-file', { hasText: 'src/viewer.ts' })
      .locator('.journey-evidence-file__view')
      .click()
    const modal = page.locator('.journey-diff-modal')
    await expect(modal).toBeVisible()
    await expect(modal).toContainText('+const answer = 42')
    await expect(modal).toContainText('-const old = 1')
    await page.locator('.journey-diff-modal__close').click()
    await expect(page.locator('.journey-diff-modal')).toHaveCount(0)

    // ── 4：零证据的旧 Journey → 明确「没有采集工作区证据」──────────────
    // Inspector 是不透明侧栏，会遮住画布右侧 —— 先关闭再点目标分组。
    await page.locator('.node-panel').getByRole('button', { name: '关闭面板' }).click()
    await expect(page.locator('.node-panel')).toHaveCount(0)
    const emptyPoint = await worldToScreen(page, firstEventCardCenter({ x: 900, y: 100 }))
    await page.mouse.click(emptyPoint.x, emptyPoint.y)
    await expect(page.locator('.node-panel')).toBeVisible()
    await expect(page.locator('.journey-inspector')).toContainText('没有采集工作区证据')
    // 绝不出现「读取失败」文案（那是另一个状态）。
    await expect(page.locator('.journey-inspector')).not.toContainText('工作区证据查询失败')
  } finally {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  }
})
