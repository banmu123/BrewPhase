import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electronLauncher, expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { pinLocale } from './locale'
import Database from 'better-sqlite3'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { migrations } from '../../src/main/database/migrations'
import { linkCoverHeight } from '../../src/shared/domain/canvas-card-layout'

/**
 * Canvas 视频节点播放（P0）——真实 Electron + 真实 EmbedHost：
 *
 * 1. YouTube：iframe 走主进程回环包装页（`${embedHostOrigin}/youtube/<id>`），
 *    不是绕过 EmbedHost 的官方直链（错误 153 的根因）；
 * 2. Bilibili：官方播放器地址（不经过 EmbedHost）；
 * 3. 旧记录缺 `platform_content_id`：按 `url_string` 兜底识别后仍能播；
 * 4. 本地视频：`<video controls>` 优先，不走 iframe；
 * 5. 非视频平台：没有播放入口，也不产生播放面；
 * 6. 播放按钮不误触发拖拽 / 打开记录；
 * 7. 播放中 AI 自动布局移动节点 → 播放面跟随新位置（同一份 liveDrag 坐标）。
 *
 * 不依赖 YouTube 外网真的能播：断言的是本地 EmbedHost 路由与 iframe 配置。
 */

const NODE_W = 240
const NODE_H = 180
const ENTRY = join(__dirname, '../../out/mcp/stdio.mjs')
const SHOT_DIR = '/tmp/brewphase-playback'

type Fixture = { userData: string; dbPath: string }
type SeededNode = { nodeId: string; recordId: string; title: string; x: number; y: number }

type SeedInput = {
  key: string
  title: string
  carrier: string
  provider: string
  platformContentId: string | null
  urlString: string
  mediaPath: string | null
  x: number
  y: number
}

/** 五个节点覆盖全部播放分支。 */
const NODES: SeedInput[] = [
  {
    key: 'yt',
    title: 'YouTube 参考',
    carrier: 'link',
    provider: 'youtube',
    platformContentId: 'dQw4w9WgXcQ',
    urlString: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    mediaPath: null,
    x: 0,
    y: 0
  },
  {
    key: 'bili',
    title: 'B 站 参考',
    carrier: 'link',
    provider: 'bilibili',
    platformContentId: 'BV1xx411c7mD',
    urlString: 'https://www.bilibili.com/video/BV1xx411c7mD',
    mediaPath: null,
    x: 300,
    y: 0
  },
  {
    key: 'legacy',
    title: '旧记录无 ID',
    carrier: 'link',
    provider: 'youtube',
    platformContentId: null,
    urlString: 'https://youtu.be/dQw4w9WgXcQ',
    mediaPath: null,
    x: 600,
    y: 0
  },
  {
    key: 'gh',
    title: 'GitHub 仓库',
    carrier: 'link',
    provider: 'github',
    platformContentId: null,
    urlString: 'https://github.com/banmu123/BrewPhase',
    mediaPath: null,
    x: 0,
    y: 240
  },
  {
    key: 'local',
    title: '本地视频',
    carrier: 'video',
    provider: 'generic',
    platformContentId: null,
    urlString: '',
    mediaPath: 'sample-video.mp4',
    x: 300,
    y: 240
  }
]

function seedCanvas(dbPath: string, userData: string): { canvasId: string; nodes: Map<string, SeededNode> } {
  // 本地视频是真实文件：<video> 才不会 onError 回退
  mkdirSync(join(userData, 'media'), { recursive: true })
  copyFileSync(
    join(__dirname, '..', 'fixtures', 'sample-video.mp4'),
    join(userData, 'media', 'sample-video.mp4')
  )

  mkdirSync(join(dbPath, '..'), { recursive: true })
  const db = new Database(dbPath)
  db.pragma('busy_timeout = 5000')
  for (const migration of migrations) db.exec(migration.sql)
  db.pragma(`user_version = ${migrations.length}`)

  const now = Date.now()
  const canvasId = 'd4d4d4d4-4444-4444-8444-000000000004'
  db.prepare('insert into canvases (id, name, created_at, updated_at) values (?,?,?,?)').run(
    canvasId,
    '播放测试画布',
    now,
    now
  )

  const nodes = new Map<string, SeededNode>()
  NODES.forEach((node, index) => {
    const recordId = `d4d4d4d4-1111-4111-8111-0000000000${String(index + 1).padStart(2, '0')}`
    const nodeId = `d4d4d4d4-2222-4222-8222-0000000000${String(index + 1).padStart(2, '0')}`
    db.prepare(
      `insert into records (id, carrier, title, note, url_string, provider, platform_content_id, media_path, preview_path,
        is_sample, created_at, updated_at)
       values (?, ?, ?, '', ?, ?, ?, ?, null, 0, ?, ?)`
    ).run(
      recordId,
      node.carrier,
      node.title,
      node.urlString,
      node.provider,
      node.platformContentId,
      node.mediaPath,
      now,
      now
    )
    db.prepare(
      `insert into canvas_nodes (id, canvas_id, record_id, position_x, position_y, width, height, z_index, annotation, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?)`
    ).run(nodeId, canvasId, recordId, node.x, node.y, NODE_W, NODE_H, now, now)
    nodes.set(node.key, { nodeId, recordId, title: node.title, x: node.x, y: node.y })
  })
  db.close()
  return { canvasId, nodes }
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
  await page.locator('.gallery-card__open').click()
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

function nodeRow(dbPath: string, nodeId: string): { position_x: number; position_y: number } {
  const db = new Database(dbPath, { readonly: true })
  const row = db
    .prepare('select position_x, position_y from canvas_nodes where id = ?')
    .get(nodeId) as { position_x: number; position_y: number }
  db.close()
  return row
}

/**
 * 点卡片左上角（避开中央 44px 的 PlayBadge）：只选中并打开 Inspector。
 *
 * 前置 520ms：Chromium 的双击窗口约 500ms，若与上一次点击挨得太近会被
 * 判成 dblclick（Konva 会转成「打开记录」）——测试要验证的是单击语义。
 */
async function selectNode(page: Page, node: SeededNode): Promise<void> {
  await page.waitForTimeout(520)
  const point = await worldToScreen(page, { x: node.x + 40, y: node.y + 30 })
  await page.mouse.click(point.x, point.y)
  await expect(page.locator('.node-panel')).toBeVisible({ timeout: 5_000 })
  await expect(page.locator('.node-panel')).toContainText(node.title)
}

/**
 * 点节点上的 PlayBadge。
 *
 * 按钮位置随载体不同（见 CanvasPage 的 PlayBadge 调用）：
 * - 视频卡：卡片正中心；
 * - 链接卡：**封面区中心**（`centerY = coverHeight / 2`），不是卡片中心。
 *
 * 前置 520ms 拉开与上一次点击的距离：Chromium 的双击窗口约 500ms，
 * 挨太近会被判成 dblclick（Konva 转成「打开记录」）。
 */
async function clickPlayBadge(page: Page, node: SeededNode, carrier: 'link' | 'video'): Promise<void> {
  await page.waitForTimeout(520)
  // 与实现同源（shared/domain/canvas-card-layout）：改比例时这里自动跟上
  const coverHeight = linkCoverHeight(NODE_H, true)
  const centerY = carrier === 'link' ? coverHeight / 2 : NODE_H / 2
  const point = await worldToScreen(page, { x: node.x + NODE_W / 2, y: node.y + centerY })
  await page.mouse.click(point.x, point.y)
}

async function playFromInspector(page: Page): Promise<void> {
  await page.locator('.node-panel').getByRole('button', { name: '▶ 播放' }).click()
  await expect(page.locator('.node-play-surface')).toBeVisible({ timeout: 5_000 })
}

async function stopPlayback(page: Page): Promise<void> {
  await page.locator('.node-play-surface__stop').click()
  await expect(page.locator('.node-play-surface')).toHaveCount(0)
}

test('Canvas 视频节点：EmbedHost / B站官方 / URL 兜底 / 本地视频 / 不可播 / 布局跟随', async () => {
  test.setTimeout(240_000)
  mkdirSync(SHOT_DIR, { recursive: true })
  const fixture: Fixture = { userData: mkdtempSync(join(tmpdir(), 'bp-playback-e2e-')), dbPath: '' }
  fixture.dbPath = join(fixture.userData, 'brewphase.db')
  const seeded = seedCanvas(fixture.dbPath, fixture.userData)
  const { app, page } = await launch(fixture)
  // Canvas 卡片此前只读本地预览文件：YouTube/链接节点是空占位。现在没有本地
  // 预览时用记录自带的远程封面（YouTube 走官方缩略图兜底）——这里验证请求真的发出。
  const coverRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('i.ytimg.com')) coverRequests.push(request.url())
  })

  await enterCanvas(page)
  expect(
    coverRequests.some((url) => url.includes('/vi/dQw4w9WgXcQ/')),
    'canvas must load the remote cover for a YouTube node without local preview'
  ).toBe(true)
  // 等远程封面加载完成后截图（交付用视觉确认）
  await page.waitForTimeout(1_800)
  await page.screenshot({ path: join(SHOT_DIR, 'covers.png') })

  // EmbedHost 是本轮修复的核心：必须真的在跑
  const info = await page.evaluate(() => window.brewphase.app.info())
  expect(info.embedHostOrigin, 'embed host origin').toBeTruthy()
  const embedOrigin = info.embedHostOrigin!

  // ===== 1) YouTube：iframe 必须走 EmbedHost 包装页 =====
  const yt = seeded.nodes.get('yt')!
  await selectNode(page, yt)
  await playFromInspector(page)
  const ytFrame = page.locator('.node-play-surface iframe')
  await expect(ytFrame).toHaveCount(1)
  await expect(ytFrame).toHaveAttribute('src', `${embedOrigin}/youtube/dQw4w9WgXcQ`)
  await expect(page.locator('.node-play-surface')).toHaveAttribute('data-via-embed-host', '1')
  await expect(page.locator('.node-play-surface')).toHaveAttribute('data-playback', 'embed')
  await page.screenshot({ path: join(SHOT_DIR, 'youtube-embedhost.png') })

  // 停止：iframe 立即卸载
  await stopPlayback(page)
  await expect(page.locator('.node-play-surface iframe')).toHaveCount(0)

  // ===== 2) Bilibili：官方播放器地址，不经 EmbedHost =====
  const bili = seeded.nodes.get('bili')!
  await selectNode(page, bili)
  await playFromInspector(page)
  await expect(page.locator('.node-play-surface iframe')).toHaveAttribute(
    'src',
    'https://player.bilibili.com/player.html?bvid=BV1xx411c7mD&page=1&high_quality=1&danmaku=0'
  )
  await expect(page.locator('.node-play-surface')).toHaveAttribute('data-via-embed-host', '0')
  await page.screenshot({ path: join(SHOT_DIR, 'bilibili.png') })
  await stopPlayback(page)

  // ===== 3) 旧记录缺 platform_content_id：URL 兜底识别 =====
  const legacy = seeded.nodes.get('legacy')!
  await selectNode(page, legacy)
  await playFromInspector(page)
  await expect(page.locator('.node-play-surface iframe')).toHaveAttribute(
    'src',
    `${embedOrigin}/youtube/dQw4w9WgXcQ`
  )
  await stopPlayback(page)

  // ===== 4) 本地视频：<video controls> 优先，不是 iframe =====
  const local = seeded.nodes.get('local')!
  await selectNode(page, local)
  await playFromInspector(page)
  await expect(page.locator('.node-play-surface video')).toHaveCount(1)
  await expect(page.locator('.node-play-surface iframe')).toHaveCount(0)
  await expect(page.locator('.node-play-surface')).toHaveAttribute('data-playback', 'local')
  await page.screenshot({ path: join(SHOT_DIR, 'local-video.png') })
  await stopPlayback(page)

  // ===== 5) 非视频平台：Inspector 没有播放入口，点中心也不出播放面 =====
  const gh = seeded.nodes.get('gh')!
  await selectNode(page, gh)
  await expect(page.locator('.node-panel').getByRole('button', { name: '▶ 播放' })).toHaveCount(0)
  const ghBefore = nodeRow(fixture.dbPath, gh.nodeId)
  await clickPlayBadge(page, gh, 'link')
  await page.waitForTimeout(400)
  await expect(page.locator('.node-play-surface')).toHaveCount(0)
  // 播放按钮不误触发拖拽：位置未变
  const ghAfter = nodeRow(fixture.dbPath, gh.nodeId)
  expect(ghAfter.position_x).toBe(ghBefore.position_x)
  expect(ghAfter.position_y).toBe(ghBefore.position_y)
  // 诊断：此时是否还在画布工作区
  await page.screenshot({ path: join(SHOT_DIR, 'probe-after-gh.png') })

  // ===== 6) PlayBadge 直接播放，且不误开记录 / 不误拖拽 =====
  const ytBefore = nodeRow(fixture.dbPath, yt.nodeId)
  await clickPlayBadge(page, yt, 'link')
  await page.waitForTimeout(700)
  await page.screenshot({ path: join(SHOT_DIR, 'probe-after-playbadge.png') })
  await expect(page.locator('.node-play-surface iframe')).toHaveCount(1, { timeout: 5_000 })
  // 仍在画布工作区（没有双击打开记录 / 没有导航）
  await expect(page.locator('.canvas-topbar')).toBeVisible()
  const ytAfterClick = nodeRow(fixture.dbPath, yt.nodeId)
  expect(ytAfterClick.position_x).toBe(ytBefore.position_x)
  expect(ytAfterClick.position_y).toBe(ytBefore.position_y)

  // ===== 7) 播放中 AI 自动布局：节点移动，播放面跟随 =====
  const created = await page.evaluate(async () =>
    window.brewphase.mcp.createClient({
      name: 'E2E Playback Organizer',
      scopes: ['records:read', 'canvas:read', 'canvas:write']
    })
  )
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: {
      ...process.env,
      BREWPHASE_MCP_TOKEN: created.token,
      BREWPHASE_MCP_USER_DATA_DIR: fixture.userData
    },
    stderr: 'inherit'
  })
  const client = new Client({ name: 'brewphase-e2e-playback', version: '1.0.0' })
  await client.connect(transport)
  const beforeArrange = nodeRow(fixture.dbPath, yt.nodeId)
  try {
    // 把 YouTube 单独放第二组：确保它**真的换行**——如果 arrange 后原地不动，
    // 「播放面跟随」的断言就退化成「一直在原位」，等于没测。
    const arrange = await client.callTool({
      name: 'arrange_canvas_nodes',
      arguments: {
        canvas_id: seeded.canvasId,
        groups: [
          {
            label: 'Links',
            record_ids: [seeded.nodes.get('bili')!, seeded.nodes.get('legacy')!, seeded.nodes.get('gh')!].map(
              (node) => node.recordId
            )
          },
          { label: 'Playback', record_ids: [yt.recordId] },
          { label: 'Local', record_ids: [seeded.nodes.get('local')!.recordId] }
        ]
      }
    })
    expect(arrange.isError).toBeFalsy()
    const moved = (arrange.structuredContent as { moved: number }).moved
    expect(moved).toBeGreaterThan(0)
  } finally {
    await client.close()
  }

  // 节点确实换了位置（第二行），否则下面的跟随断言没有意义
  const afterArrange = nodeRow(fixture.dbPath, yt.nodeId)
  expect(
    Math.abs(afterArrange.position_y - beforeArrange.position_y),
    'arrange must actually move the playing node'
  ).toBeGreaterThan(40)

  // 播放面始终贴着节点最终位置（数据库 → 世界坐标 → 屏幕）
  await expect
    .poll(
      async () => {
        const row = nodeRow(fixture.dbPath, yt.nodeId)
        const target = await worldToScreen(page, { x: row.position_x, y: row.position_y })
        const box = await page.locator('.node-play-surface').boundingBox()
        if (!box) return -1
        return Math.max(Math.abs(box.x - target.x), Math.abs(box.y - target.y))
      },
      { timeout: 8_000, intervals: [100, 200, 400] }
    )
    .toBeLessThanOrEqual(2)

  // 整段过程中同一时刻只有一个播放面
  await expect(page.locator('.node-play-surface')).toHaveCount(1)
  await page.screenshot({ path: join(SHOT_DIR, 'after-arrange.png') })

  await app.close()
  rmSync(fixture.userData, { recursive: true, force: true })
})
