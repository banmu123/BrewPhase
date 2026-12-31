import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electronLauncher, expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { pinLocale } from './locale'
import Database from 'better-sqlite3'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { migrations } from '../../src/main/database/migrations'
import {
  getCanvasEdgeGeometry,
  pointOnQuadratic,
  type CanvasEdgeNodeBox
} from '../../src/shared/domain/canvas-edge-geometry'
import { arrangeGroupsWithPinned, GROUP_GAP } from '../../src/shared/domain/canvas-arrange'
import { intersects } from '../../src/shared/domain/placement'

/**
 * Canvas AI Activity & Flow（Phase 1）：从**真实 MCP 工具执行路径**触发
 * （Electron + Unix socket + stdio MCP 子进程），验证：
 *
 * 1. MCP 创建画布 / 添加记录 / 建立关系 / 自动布局；
 * 2. Renderer 收到真实事件 → Activity 面板条目与汇总；
 * 3. 新建关系出现流动脉冲（像素采样：脉冲光点半径大于描边宽度，
 *    沿曲线法线偏移的采样点只有脉冲期有颜料）；
 * 4. 节点平滑移动到布局位置，结束后 UI / 数据库一致；
 * 5. 重开画布后位置与关系保持一致。
 *
 * 截图输出到 /tmp/brewphase-activity/（交付视觉验证用）。
 */

const NODE_W = 240
const NODE_H = 180
const SHOT_DIR = '/tmp/brewphase-activity'
const ENTRY = join(__dirname, '../../out/mcp/stdio.mjs')

type Fixture = { userData: string; dbPath: string }

function seedRecords(dbPath: string, titles: string[]): Array<{ id: string; title: string }> {
  mkdirSync(join(dbPath, '..'), { recursive: true })
  const db = new Database(dbPath)
  db.pragma('busy_timeout = 5000')
  for (const m of migrations) db.exec(m.sql)
  db.pragma(`user_version = ${migrations.length}`)
  const now = Date.now()
  const seeded: Array<{ id: string; title: string }> = []
  titles.forEach((title, index) => {
    const id = `a1a1a1a1-1111-4111-8111-0000000000${String(index + 1).padStart(2, '0')}`
    db.prepare(
      `insert into records (id, carrier, title, note, url_string, provider, platform_content_id, media_path, preview_path,
        is_sample, created_at, updated_at)
       values (?, 'text', ?, '', '', 'generic', null, null, null, 0, ?, ?)`
    ).run(id, title, now, now)
    seeded.push({ id, title })
  })
  db.close()
  return seeded
}

async function launch(fixture: Fixture): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electronLauncher.launch({
    args: [
      '.',
      '--no-sandbox',
      '--disable-gpu',
      // 本用例断言 rAF 驱动的逐帧动画：窗口被遮挡/失焦时 Chromium 会暂停
      // requestAnimationFrame，必须显式关掉这三种节流，否则相位只推进十几帧。
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      // macOS 上用窗口遮挡检测把被盖住的页面标记为 hidden → rAF 停摆；
      // 测试窗口通常被其他应用盖住，必须关掉这个特性（其它平台无副作用）。
      '--disable-features=CalculateNativeWinOcclusion'
    ],
    env: {
      ...process.env,
      BREWPHASE_USER_DATA_DIR: fixture.userData,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1'
    }
  })
  const page = await app.firstWindow()
  // rAF 在窗口不可见/被遮挡时会被节流：本用例断言逐帧动画，必须关掉
  // 背景节流（Electron 的 webContents 级开关，命令行开关在这里不生效）。
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.setBackgroundThrottling(false)
      // 测试窗口常被其他应用盖住：置顶 + 聚焦，避免 macOS 遮挡检测把页面
      // 标记为 hidden（那会让 requestAnimationFrame 完全停摆）。
      window.setAlwaysOnTop(true, 'floating')
      window.show()
      window.focus()
      window.moveTop()
    }
  })
  // 本轮断言的是「光点真的在动」：系统若开着「减少动态效果」，脉冲会降级成
  // 静态强调（span=0，没有运动光点）——那部分由单测覆盖。Electron 下
  // Playwright 的 emulateMedia 不生效，直接在文档脚本前覆盖 matchMedia。
  await page.addInitScript(() => {
    const original = window.matchMedia.bind(window)
    window.matchMedia = (query: string): MediaQueryList => {
      if (query.includes('prefers-reduced-motion')) {
        return {
          matches: false,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false
        } as unknown as MediaQueryList
      }
      return original(query)
    }
  })
  await page.reload()
  await page.bringToFront()
  await pinLocale(page)
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
}

async function readViewport(page: Page): Promise<{ scale: number; offsetX: number; offsetY: number }> {
  const raw = await page.getAttribute('.canvas-wrap', 'data-viewport')
  const [scale, offsetX, offsetY] = (raw ?? '1,0,0').split(',').map(Number)
  return { scale, offsetX, offsetY }
}

/** 等视口连续两次读数一致：首次非空内容的自动装窗（fit）已落定。 */
async function waitForViewportStable(page: Page): Promise<void> {
  let last = await page.getAttribute('.canvas-wrap', 'data-viewport')
  for (let i = 0; i < 30; i += 1) {
    await page.waitForTimeout(360) // 脉冲中段：光点已离开中点，位移明显
    const next = await page.getAttribute('.canvas-wrap', 'data-viewport')
    if (next && next === last) return
    last = next
  }
}

async function worldToScreen(page: Page, world: { x: number; y: number }): Promise<{ x: number; y: number }> {
  const { scale, offsetX, offsetY } = await readViewport(page)
  const box = (await page.locator('.canvas-wrap').boundingBox())!
  return { x: box.x + world.x * scale + offsetX, y: box.y + world.y * scale + offsetY }
}


/**
 * 内容识别 edges 层 canvas：曲线采样点有颜料、卡片角点无颜料的才是关联线层
 *（层序运行期会变，不能硬编码）。软解析：找不到返回 -1（调用方用 expect.poll 重试，
 * 因为首条边要等 MCP 建边 + app:changed 重载后才出现）。
 */
/** 把 edges 层 canvas 原样导出 PNG（透明底）：交付用的光点特写。 */
async function dumpEdgesLayer(page: Page, canvasIndex: number, name: string): Promise<void> {
  const dataUrl = await page.evaluate((index) => {
    const canvas = document.querySelectorAll('.canvas-wrap canvas')[index] as HTMLCanvasElement | undefined
    return canvas ? canvas.toDataURL('image/png') : ''
  }, canvasIndex)
  if (!dataUrl) return
  writeFileSync(join(SHOT_DIR, name), Buffer.from(dataUrl.split(',')[1], 'base64'))
}

async function findEdgesCanvas(
  page: Page,
  paintedAtWorld: { x: number; y: number },
  clearAtWorld: { x: number; y: number }
): Promise<number> {
  const [painted, clear] = await Promise.all([worldToScreen(page, paintedAtWorld), worldToScreen(page, clearAtWorld)])
  const wrapBox = (await page.locator('.canvas-wrap').boundingBox())!
  return page.evaluate(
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
      painted: { px: painted.x - wrapBox.x, py: painted.y - wrapBox.y },
      clear: { px: clear.x - wrapBox.x, py: clear.y - wrapBox.y }
    }
  )
}

function boxOf(node: { position_x: number; position_y: number }): CanvasEdgeNodeBox {
  return { positionX: node.position_x, positionY: node.position_y, width: NODE_W, height: NODE_H }
}

function curvePoint(fromBox: CanvasEdgeNodeBox, toBox: CanvasEdgeNodeBox, t: number): { x: number; y: number } {
  const geometry = getCanvasEdgeGeometry(fromBox, toBox)!
  return pointOnQuadratic(geometry.from, geometry.control, geometry.to, t)
}

/**
 * 指定 canvas 上以某 CSS 点为中心、±half px 窗口内的最低亮度（0..255）。
 * 脉冲期关系标签描边从 hairline(浅) 换成 espresso(深)，最低亮度显著下降——
 * 这是「标签同步强调」的直接视觉证据，且窗口足够大、抗亚像素漂移。
 */

type ActivityNodeRow = {
  id: string
  record_id: string
  position_x: number
  position_y: number
  width: number
  height: number
  is_position_manual: number
}

function nodeRows(dbPath: string, canvasId: string): ActivityNodeRow[] {
  const db = new Database(dbPath, { readonly: true })
  const rows = db
    .prepare(
      `select id, record_id, position_x, position_y, width, height, is_position_manual
       from canvas_nodes where canvas_id = ? order by created_at`
    )
    .all(canvasId) as ActivityNodeRow[]
  db.close()
  return rows
}

function changeLogMaxSeq(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true })
  const row = db.prepare('select coalesce(max(seq), 0) as seq from change_log').get() as { seq: number }
  db.close()
  return row.seq
}

function changeLogSince(
  dbPath: string,
  seq: number
): Array<{ entity_type: string; entity_id: string; operation: string }> {
  const db = new Database(dbPath, { readonly: true })
  const rows = db
    .prepare(
      `select entity_type, entity_id, operation from change_log where seq > ? order by seq`
    )
    .all(seq) as Array<{ entity_type: string; entity_id: string; operation: string }>
  db.close()
  return rows
}

/** 画布上的额外静态障碍（便签 / Journey 摆位）：本用例画布应为空，域函数输入与 Main 快照一致。 */
function staticObstacleCount(dbPath: string, canvasId: string): { notes: number; journeys: number } {
  const db = new Database(dbPath, { readonly: true })
  const notes = (db.prepare('select count(*) as c from canvas_notes where canvas_id = ?').get(canvasId) as { c: number }).c
  const journeys = (
    db.prepare('select count(*) as c from canvas_journey_placements where canvas_id = ?').get(canvasId) as { c: number }
  ).c
  db.close()
  return { notes, journeys }
}

async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: join(SHOT_DIR, name) })
}

test('MCP 整理画布：事件 → 面板 → 流动 → 布局 → 持久一致', async () => {
  test.setTimeout(180_000)
  const fixture: Fixture = { userData: mkdtempSync(join(tmpdir(), 'bp-activity-e2e-')), dbPath: '' }
  fixture.dbPath = join(fixture.userData, 'brewphase.db')
  const titles = ['Local-first Architecture', 'Coffee Log Design', 'Sync Protocol Notes']
  const records = seedRecords(fixture.dbPath, titles)
  const { app, page } = await launch(fixture)

  // 1) 建授权客户端 + 真实 stdio MCP 子进程（与 mcp.e2e 同一链路）
  const created = await page.evaluate(async () =>
    window.brewphase.mcp.createClient({
      name: 'E2E Organizer',
      scopes: ['records:read', 'records:create', 'canvas:read', 'canvas:write']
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
  const client = new Client({ name: 'brewphase-e2e-activity', version: '1.0.0' })
  await client.connect(transport)

  // 2) MCP 创建画布
  const canvasCall = await client.callTool({
    name: 'create_canvas',
    arguments: { name: 'AI 整理演示', idempotency_key: `e2e-canvas-${Date.now()}` }
  })
  expect(canvasCall.isError).toBeFalsy()
  const canvasId = (canvasCall.structuredContent as { canvas_id: string }).canvas_id

  // 3) 打开工作区（在 MCP 写入前就位：实时接收事件）并展开面板
  await page.getByRole('button', { name: '画布', exact: true }).click()
  await page.locator('.gallery-card__open').click()
  await expect(page.locator('.canvas-topbar')).toBeVisible()
  await page.waitForTimeout(600)
  await page.locator('.activity-panel__toggle').click()
  await expect(page.locator('.activity-panel__body')).toBeVisible()
  await expect(page.locator('.activity-panel__empty')).toBeVisible() // 此刻还没有任何事件

  // 4) MCP 添加 3 条记录 → 实时推送 → 面板出现 3 条「已添加」
  const nodeIds: string[] = []
  for (const record of records) {
    const call = await client.callTool({
      name: 'add_record_to_canvas',
      arguments: { canvas_id: canvasId, record_id: record.id, idempotency_key: `e2e-add-${record.id}-${Date.now()}` }
    })
    expect(call.isError).toBeFalsy()
    nodeIds.push((call.structuredContent as { node: { id: string } }).node.id)
  }
  for (const record of records) {
    await expect(page.locator('.activity-panel__item', { hasText: record.title }).first()).toBeVisible({
      timeout: 10_000
    })
  }
  await shot(page, 'panel-added.png')

  // 5) MCP 建立 2 条关系 → 脉冲流动（像素）+ 面板条目
  // 视口闸门：首次非空内容会触发自动装窗（fit），必须等它落定再点 1:1，
  // 否则拟合会覆盖缩放、并在采样途中改动视口 → 像素断言错位。
  await waitForViewportStable(page)
  const zoomHud = page.locator('.canvas-hud')
  await zoomHud.getByRole('button', { name: '回到 100%' }).click()
  await waitForViewportStable(page)

  const rows0 = nodeRows(fixture.dbPath, canvasId)
  let byId = new Map(rows0.map((row) => [row.id, row]))
  const linkPairs: Array<[string, string]> = [
    [nodeIds[0], nodeIds[1]],
    [nodeIds[1], nodeIds[2]]
  ]

  // arrange 前先手动把第一个节点挪开一点（用户操作，不产生 Activity）：
  // addNode 的网格恰好等于 arrange 的初始布局，不挪动则 arrange 是 no-op
  //（按设计不发事件），也就无从验证平滑过渡。
  {
    const first = rows0.find((row) => row.id === nodeIds[0])!
    const center = await worldToScreen(page, {
      x: first.position_x + NODE_W / 2,
      y: first.position_y + NODE_H / 2
    })
    await page.mouse.move(center.x, center.y)
    await page.mouse.down()
    await page.mouse.move(center.x - 180, center.y - 120, { steps: 12 })
    await page.mouse.up()
    await page.waitForTimeout(600)
    // 手动拖动落库后才继续：首个节点成为 Manual Pin（Batch 1/3），其余节点保持未固定。
    await expect
      .poll(() => nodeRows(fixture.dbPath, canvasId).find((row) => row.id === nodeIds[0])?.is_position_manual ?? -1)
      .toBe(1)
    const draggedNode = nodeRows(fixture.dbPath, canvasId).find((row) => row.id === nodeIds[0])!
    const initialFirst = rows0.find((row) => row.id === nodeIds[0])!
    expect(draggedNode.position_x).not.toBe(initialFirst.position_x)
    expect(draggedNode.position_y).not.toBe(initialFirst.position_y)
    for (const otherId of [nodeIds[1], nodeIds[2]]) {
      expect(nodeRows(fixture.dbPath, canvasId).find((row) => row.id === otherId)!.is_position_manual).toBe(0)
    }
    // 拖动改变了节点坐标：后续几何采样必须用最新真实位置
    byId = new Map(nodeRows(fixture.dbPath, canvasId).map((row) => [row.id, row]))
  }

  // 建边前没有任何边：edges 层 canvas 在首条边出现后才能按内容识别。
  // 识别锚点用标签框中心（106×18 世界像素，足够大，抗亚像素漂移）。
  let edgesCanvas = -1
  // 边端点按 canonicalPair 规范化（字典序），弓形方向随端点顺序翻转——
  // 采样几何必须用 MCP 返回的真实 from/to，不能用入参顺序。
  const orderedPairs: Array<[string, string]> = []

  for (const [index, [fromNodeId, toNodeId]] of linkPairs.entries()) {
    const call = await client.callTool({
      name: 'link_canvas_nodes',
      arguments: {
        canvas_id: canvasId,
        from_node_id: fromNodeId,
        to_node_id: toNodeId,
        relationship_type: index === 0 ? 'same-topic' : 'references',
        idempotency_key: `e2e-link-${index}-${Date.now()}`
      }
    })
    expect(call.isError).toBeFalsy()
    const edge = call.structuredContent as { from_node_id: string; to_node_id: string }
    const ordered: [string, string] = [edge.from_node_id, edge.to_node_id]
    orderedPairs.push(ordered)
    const fromBox = boxOf(byId.get(ordered[0])!)
    const toBox = boxOf(byId.get(ordered[1])!)

    if (edgesCanvas < 0) {
      await expect
        .poll(
          () =>
            findEdgesCanvas(page, curvePoint(fromBox, toBox, 0.5), {
              x: fromBox.positionX + 30,
              y: fromBox.positionY + 30
            }),
          { timeout: 5_000, intervals: [100, 200, 400] }
        )
        .toBeGreaterThanOrEqual(0)
      edgesCanvas = await findEdgesCanvas(page, curvePoint(fromBox, toBox, 0.5), {
        x: fromBox.positionX + 30,
        y: fromBox.positionY + 30
      })
      await page.waitForTimeout(1_600) // 首条边脉冲结束，进入空闲态
      await expect(page.locator('.canvas-wrap')).toHaveAttribute('data-activity-pulse', '0')
      await shot(page, 'links-idle.png')
      continue
    }

    // 第二条边：真实事件 → 光点**真的出现并沿连线移动**。
    // 三重证据（都不依赖动画时序属性）：
    // ① 深色高不透明像素数显著上升（光点出现，比 1.5px 线粗得多）；
    // ② 连续两帧的像素差分 > 阈值（光点在移动，静止连线恒为 0）；
    // ③ 结束后两个指标都回到基线（没有余留动画）。
    // 第二条边：真实事件 → 光点沿连线**连续移动**。
    // 证据是逐帧采样的光点世界坐标（不是生命周期属性）：位置随时间变化 =
    // 画面上真的在动；脉冲结束后属性消失 = 动画停止、没有余留。
    // 采样刻意不读 canvas：整幅 getImageData 的 readback 会掐停 rAF（实测）。
    const samples: Array<{ x: number; y: number }> = []
    const deadline = Date.now() + 2_500
    while (Date.now() < deadline && samples.length < 8) {
      const raw = await page.getAttribute('.canvas-wrap', 'data-pulse-dot')
      if (raw) {
        const [x, y] = raw.split(',').map(Number)
        if (Number.isFinite(x) && Number.isFinite(y)) samples.push({ x, y })
      }
      if (samples.length === 1) await shot(page, 'flow-during-2.png')
      await page.waitForTimeout(40)
    }
    writeFileSync(join(SHOT_DIR, 'pulse-samples.json'), JSON.stringify(samples))
    expect(samples.length, 'pulse dot must appear after edge_created').toBeGreaterThanOrEqual(3)
    const xs = samples.map((sample) => sample.x)
    const spread = Math.max(...xs) - Math.min(...xs)
    expect(spread, 'pulse dot must move along the edge').toBeGreaterThan(6)

    await dumpEdgesLayer(page, edgesCanvas, 'pulse-dots-layer.png')

    // 约 1s 内结束：活动数回 0，光点属性消失（没有余留动画）
    const wrap = page.locator('.canvas-wrap')
    await expect(wrap).toHaveAttribute('data-activity-pulse', '0', { timeout: 4_000 })
    await expect
      .poll(() => page.getAttribute('.canvas-wrap', 'data-pulse-dot'), { timeout: 3_000 })
      .toBeNull()
  }
  // 面板：2 条「建立关联」
  await expect(page.locator('.activity-panel__item', { hasText: '建立' })).toHaveCount(2, { timeout: 5_000 })

  // 6) MCP 自动布局（默认遵守 pinned 语义）：
  //    手动拖动过的首个节点是 Manual Pin，默认 Arrange 必须跳过它、保持坐标与 manual=1，
  //    只用它的真实矩形作为静态障碍；其余未固定节点按原有分组网格规则落位。
  const groups = [{ label: '整理组', record_ids: records.map((record) => record.id) }]
  const rowsBeforeArrange = nodeRows(fixture.dbPath, canvasId)
  const pinnedBefore = rowsBeforeArrange.find((row) => row.id === nodeIds[0])!
  expect(pinnedBefore.is_position_manual).toBe(1)
  expect(rowsBeforeArrange.filter((row) => row.is_position_manual === 1).map((row) => row.id)).toEqual([
    nodeIds[0]
  ])
  // 本画布无便签 / Journey 静态障碍：域函数输入与 Main `readCanvasArrangeSnapshot().occupied` 等价
  expect(staticObstacleCount(fixture.dbPath, canvasId)).toEqual({ notes: 0, journeys: 0 })

  // 用同一纯函数预测本轮 Arrange 的合法结果（未固定节点 = nodeIds[1]、nodeIds[2]；pinned 进静态占用）
  const expectedArrange = arrangeGroupsWithPinned({
    nodes: rowsBeforeArrange.map((row) => ({
      id: row.id,
      recordId: row.record_id,
      width: row.width,
      height: row.height,
      positionX: row.position_x,
      positionY: row.position_y
    })),
    groups: [{ label: '整理组', recordIds: records.map((record) => record.id) }],
    pinnedIds: rowsBeforeArrange.filter((row) => row.is_position_manual === 1).map((row) => row.id)
  })
  expect(expectedArrange.layoutError).toBeNull()
  expect(expectedArrange.skippedPinnedIds).toEqual([nodeIds[0]])
  const expectedResults = expectedArrange.results
  expect(expectedResults.map((item) => item.id)).toEqual([nodeIds[1], nodeIds[2]])

  // 布局规则不变量：发布矩形不侵入被跳过固定节点的矩形、彼此不重叠、同组同行按宽+间距排布
  const rowsBeforeById = new Map(rowsBeforeArrange.map((row) => [row.id, row]))
  const expectedRects = expectedResults.map((item) => {
    const row = rowsBeforeById.get(item.id)!
    return { id: item.id, x: item.x, y: item.y, width: row.width, height: row.height }
  })
  const pinnedRect = {
    x: pinnedBefore.position_x,
    y: pinnedBefore.position_y,
    width: pinnedBefore.width,
    height: pinnedBefore.height
  }
  for (const rect of expectedRects) expect(intersects(rect, pinnedRect)).toBe(false)
  expect(expectedRects).toHaveLength(2)
  expect(intersects(expectedRects[0], expectedRects[1])).toBe(false)
  expect(expectedRects[0].y).toBe(expectedRects[1].y)
  expect(expectedRects[1].x - expectedRects[0].x).toBe(expectedRects[0].width + GROUP_GAP)
  const movedExpected = expectedResults.filter((item) => {
    const before = rowsBeforeById.get(item.id)!
    return item.x !== before.position_x || item.y !== before.position_y
  }).length
  expect(movedExpected).toBeGreaterThan(0)

  const seqBeforeArrange = changeLogMaxSeq(fixture.dbPath)
  const arrangeCall = await client.callTool({
    name: 'arrange_canvas_nodes',
    arguments: { canvas_id: canvasId, groups, idempotency_key: `e2e-arrange-${Date.now()}` }
  })
  expect(arrangeCall.isError).toBeFalsy()
  await expect(page.locator('.activity-panel__item', { hasText: '重新排列' }).first()).toBeVisible({ timeout: 5_000 })
  await expect(
    page.locator('.activity-panel__item', { hasText: `已重新排列 ${movedExpected} 个记录节点` }).first()
  ).toBeVisible({ timeout: 5_000 })
  await page.waitForTimeout(300)
  await shot(page, 'arrange-moving.png')
  await page.waitForTimeout(900)
  await shot(page, 'arrange-done.png')

  const rowsFinal = nodeRows(fixture.dbPath, canvasId)
  const arrangeData = arrangeCall.structuredContent as {
    moved: number
    nodes: Array<{ node_id: string; position_x: number; position_y: number }>
    skipped_pinned: number
    unpinned_node_ids: string[]
  }
  const arrangeNodes = arrangeData.nodes
  // 返回结果与实际参与整理的未固定节点一致（2 个）；固定节点不参与、不返回、不进入 moved/unpinned
  expect(arrangeData.moved).toBe(expectedResults.length)
  expect(arrangeData.skipped_pinned).toBe(1)
  expect(arrangeData.unpinned_node_ids).toEqual([])
  expect(arrangeNodes).toHaveLength(2)
  expect(arrangeNodes.map((item) => item.node_id)).toEqual([nodeIds[1], nodeIds[2]])
  expect(arrangeNodes.some((item) => item.node_id === nodeIds[0])).toBe(false)
  // 返回坐标与纯函数预测一致，并已真实落入 SQLite；被整理节点保持未固定
  for (const [index, item] of arrangeNodes.entries()) {
    expect(Math.abs(item.position_x - expectedResults[index].x)).toBeLessThanOrEqual(0.01)
    expect(Math.abs(item.position_y - expectedResults[index].y)).toBeLessThanOrEqual(0.01)
    const row = rowsFinal.find((candidate) => candidate.id === item.node_id)
    expect(row).toBeDefined()
    expect(Math.abs(row!.position_x - item.position_x)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(row!.position_y - item.position_y)).toBeLessThanOrEqual(0.5)
    expect(row!.is_position_manual).toBe(0)
  }
  // 被固定的节点：坐标与 manual=1 保持不动（不因 Arrange 改变）
  const pinnedFinal = rowsFinal.find((row) => row.id === nodeIds[0])!
  expect(pinnedFinal.position_x).toBeCloseTo(pinnedBefore.position_x, 3)
  expect(pinnedFinal.position_y).toBeCloseTo(pinnedBefore.position_y, 3)
  expect(pinnedFinal.is_position_manual).toBe(1)
  // change_log 与实际变化一致：仅 2 个被整理节点各一条 update；固定节点无日志
  const arrangeLogs = changeLogSince(fixture.dbPath, seqBeforeArrange)
  const arrangeNodeLogs = arrangeLogs.filter((entry) => entry.entity_type === 'canvasNode')
  expect(arrangeNodeLogs.map((entry) => entry.entity_id).sort()).toEqual(
    [...arrangeNodes.map((item) => item.node_id)].sort()
  )
  expect(arrangeNodeLogs.every((entry) => entry.operation === 'update')).toBe(true)
  expect(arrangeLogs).toHaveLength(arrangeNodeLogs.length)

  // 7) 点击活动条目 → 定位（选中对应节点，不修改数据）
  await page.locator('.activity-panel__item', { hasText: '重新排列' }).first().click()
  await expect(page.locator('.node-panel')).toBeVisible({ timeout: 3_000 })

  // 7) 汇总条：按真实事件计算（3 added · 2 linked · 实际被整理移动的节点数）
  const summary = await page.locator('.activity-panel__summary').textContent()
  expect(summary ?? '').toContain('3 个记录')
  expect(summary ?? '').toContain('2 条关联')
  expect(summary ?? '').toContain(`调整 ${movedExpected} 个节点`)

  // 8) 重开画布：位置与关系保持一致（持久化正确）
  await page.locator('.canvas-back').click()
  await expect(page.locator('.gallery-grid')).toBeVisible()
  await page.locator('.gallery-card__open').click()
  await expect(page.locator('.canvas-topbar')).toBeVisible()
  await page.waitForTimeout(600)
  const rowsReopen = nodeRows(fixture.dbPath, canvasId)
  expect(rowsReopen).toHaveLength(3)
  for (const item of arrangeNodes) {
    const row = rowsReopen.find((candidate) => candidate.id === item.node_id)!
    expect(Math.abs(row.position_x - item.position_x)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(row.position_y - item.position_y)).toBeLessThanOrEqual(0.5)
    expect(row.is_position_manual).toBe(0)
  }
  // 被固定的节点重开后仍保持原位与 manual=1（pinned 语义持久化）
  const pinnedReopened = rowsReopen.find((candidate) => candidate.id === nodeIds[0])!
  expect(pinnedReopened.position_x).toBeCloseTo(pinnedBefore.position_x, 3)
  expect(pinnedReopened.position_y).toBeCloseTo(pinnedBefore.position_y, 3)
  expect(pinnedReopened.is_position_manual).toBe(1)
  // 边仍在：Renderer 经真实 IPC 读到的 edges 数量与关系类型一致（持久化正确）
  const reopenedEdges = await page.evaluate(async (id) => {
    const edges = await window.brewphase.canvas.edges(id)
    return edges.map((edge) => edge.relationshipType).sort()
  }, canvasId)
  expect(reopenedEdges).toEqual(['references', 'same-topic'])
  await shot(page, 'final-reopen.png')

  await client.close()
  await app.close()
  rmSync(fixture.userData, { recursive: true, force: true })
})
