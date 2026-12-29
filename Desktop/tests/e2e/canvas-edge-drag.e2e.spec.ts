import { test, expect, _electron as electronLauncher } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { pinLocale } from './locale'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations } from '../../src/main/database/migrations'
import {
  getCanvasEdgeGeometry,
  pointOnQuadratic,
  type CanvasEdgeNodeBox
} from '../../src/shared/domain/canvas-edge-geometry'
import { CANVAS_SNAP_SCREEN_THRESHOLD_PX, computeCanvasSnap } from '../../src/shared/domain/canvas-snap'

/**
 * Canvas 关联线实时跟随（Drag Synchronization Phase 1）：
 *
 * 核心断言是「pointer 尚未释放时连线已经在画」——在**关联线专属 Konva Layer
 * 的 canvas** 上做像素采样（该层只画曲线与标签，不画节点卡片，采样不受卡片遮挡），
 * 曲线采样点由与渲染层**同一个** getCanvasEdgeGeometry 纯函数算出。
 *
 * 同时覆盖：
 * - 拖动中零 IPC / dragend 恰好一次保存（ipcMain 通道计数）
 * - 多边同步、无关边不动
 * - 缩放 0.2 / 1 / 3（世界坐标几何不随缩放漂移）
 * - 保存失败恢复（通道改成 throw，节点与边一起回到原位）
 * - 连续拖动不残留旧帧
 */

const NODE_W = 240
const NODE_H = 180
const SHOT_DIR = '/tmp/brewphase-edge-drag'

type Fixture = { userData: string; dbPath: string }

type SeededNode = { recordId: string; title: string; nodeId: string; x: number; y: number }

function seedCanvas(
  dbPath: string,
  nodes: Array<{ title: string; x: number; y: number }>,
  edges: Array<[number, number]>
): { canvasId: string; seeded: SeededNode[] } {
  mkdirSync(join(dbPath, '..'), { recursive: true })
  const db = new Database(dbPath)
  db.pragma('busy_timeout = 5000')
  for (const m of migrations) db.exec(m.sql)
  db.pragma(`user_version = ${migrations.length}`)
  const now = Date.now()
  const canvasId = 'a1a1a1a1-3333-4333-8333-000000000003'
  db.prepare('insert into canvases (id, name, created_at, updated_at) values (?,?,?,?)').run(
    canvasId,
    '连线测试画布',
    now,
    now
  )
  const seeded: SeededNode[] = []
  nodes.forEach((node, index) => {
    const recordId = `a1a1a1a1-1111-4111-8111-0000000000${String(index + 1).padStart(2, '0')}`
    const nodeId = `b2b2b2b2-2222-4222-8222-0000000000${String(index + 1).padStart(2, '0')}`
    db.prepare(
      `insert into records (id, carrier, title, note, url_string, provider, platform_content_id, media_path, preview_path,
        is_sample, created_at, updated_at)
       values (?, 'text', ?, '', '', 'generic', null, null, null, 0, ?, ?)`
    ).run(recordId, node.title, now, now)
    db.prepare(
      `insert into canvas_nodes (id, canvas_id, record_id, position_x, position_y, width, height, z_index, annotation, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?)`
    ).run(nodeId, canvasId, recordId, node.x, node.y, NODE_W, NODE_H, now, now)
    seeded.push({ recordId, title: node.title, nodeId, x: node.x, y: node.y })
  })
  edges.forEach(([fromIndex, toIndex], edgeIndex) => {
    const [a, b] = [seeded[fromIndex].nodeId, seeded[toIndex].nodeId].sort()
    db.prepare(
      `insert into canvas_edges (id, canvas_id, from_node_id, to_node_id, relationship_type, created_at, updated_at)
       values (?, ?, ?, ?, 'related', ?, ?)`
    ).run(`c3c3c3c3-3333-4333-8333-0000000000${String(edgeIndex + 1).padStart(2, '0')}`, canvasId, a, b, now, now)
  })
  db.close()
  return { canvasId, seeded }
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

/**
 * 读指定 canvas 上 CSS 坐标处 ±1px 邻域的最大 alpha：线画过 → >0。
 * 取邻域是因为小缩放下 1.5 世界像素宽的线不足 1 设备像素，
 * 单点采样会落在两像素之间读不到。
 */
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
      // ±2 设备像素窗：1.5px 描边的抗锯齿落在亚像素位置时，3×3 窗可能整帧
      // 读不到颜料；5×5 窗对「线在附近」足够宽容，同时与旧位置仍相距 >40px。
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

/**
 * 内容识别 edges Layer 的 canvas：遍历所有 canvas，找「曲线采样点有颜料、
 * 卡片角点无颜料」的那一块。只有关联线层同时满足（节点层角点也是卡片，
 * 点阵层没有曲线，笔迹层两者皆空）。层序在运行期会变，不能硬编码下标。
 */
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
      ;(
        window as unknown as { __canvasProbe?: string }
      ).__canvasProbe = canvases
        .map((canvas, i) => {
          const ctx = canvas.getContext('2d')
          const ratio = canvas.width / canvas.getBoundingClientRect().width
          return `${i}:${canvas.width}x${canvas.height}:${ctx ? readAlpha(canvas, painted.px, painted.py) : 'noctx'}/${ctx ? readAlpha(canvas, clear.px, clear.py) : 'noctx'}`
        })
        .join(' | ')
      return -1
    },
    {
      painted: { px: paintedAtScreen.x - wrapBox.x, py: paintedAtScreen.y - wrapBox.y },
      clear: { px: clearAtScreen.x - wrapBox.x, py: clearAtScreen.y - wrapBox.y }
    }
  )
  if (index < 0) {
    const probe = await page.evaluate(() => (window as unknown as { __canvasProbe?: string }).__canvasProbe)
    throw new Error(`edges layer canvas not found by content; probe=${probe ?? 'n/a'}`)
  }
  return index
}

/** 世界坐标曲线 t 处的采样点（渲染层同一个几何纯函数）。 */
function curvePoint(fromBox: CanvasEdgeNodeBox, toBox: CanvasEdgeNodeBox, t: number): { x: number; y: number } {
  const geometry = getCanvasEdgeGeometry(fromBox, toBox)
  expect(geometry).not.toBeNull()
  return pointOnQuadratic(geometry!.from, geometry!.control, geometry!.to, t)
}

async function expectPainted(
  page: Page,
  canvasIndex: number,
  world: { x: number; y: number }
): Promise<void> {
  const screen = await worldToScreen(page, world)
  await expect
    .poll(() => edgePixelAlpha(page, canvasIndex, screen), { timeout: 5_000, intervals: [80, 160, 320] })
    .toBeGreaterThan(10)
}

async function expectCleared(
  page: Page,
  canvasIndex: number,
  world: { x: number; y: number }
): Promise<void> {
  const screen = await worldToScreen(page, world)
  await expect
    .poll(() => edgePixelAlpha(page, canvasIndex, screen), { timeout: 5_000, intervals: [80, 160, 320] })
    .toBeLessThanOrEqual(10)
}

function boxOf(node: SeededNode): CanvasEdgeNodeBox {
  return { positionX: node.x, positionY: node.y, width: NODE_W, height: NODE_H }
}

function boxAt(node: SeededNode, x: number, y: number): CanvasEdgeNodeBox {
  return { positionX: x, positionY: y, width: NODE_W, height: NODE_H }
}

/**
 * Batch 5.6 起节点拖动带软吸附：用生产同一纯函数算出拖动目标的实际落点，
 * 供边跟随的像素采样与 SQLite 断言使用（不改变本文件「连线实时跟随」的验证目标）。
 */
function snappedTarget(
  scale: number,
  moving: { nodeId: string; x: number; y: number },
  others: Array<{ nodeId: string; x: number; y: number }>
): { x: number; y: number } {
  const threshold = CANVAS_SNAP_SCREEN_THRESHOLD_PX / scale
  const result = computeCanvasSnap({
    moving: { id: moving.nodeId, x: moving.x, y: moving.y, width: NODE_W, height: NODE_H },
    candidates: others.map((node) => ({
      id: node.nodeId,
      x: node.x,
      y: node.y,
      width: NODE_W,
      height: NODE_H
    })),
    thresholdX: threshold,
    thresholdY: threshold
  })
  return { x: result.x, y: result.y }
}

/** 卡片内的角点（关联线不会画到这里）：edges canvas 内容识别的「透明」参照。 */
function cardCorner(node: SeededNode): { x: number; y: number } {
  return { x: node.x + 30, y: node.y + 30 }
}

/** 关联线采样点：靠近端节点的 t（远离 t=0.5 的标签框）。 */
const NEAR_T = 0.15

type MovePatch = { count: () => Promise<number> }

/** 在主进程包一层 `canvas:node:drop`：计数；mode='fail' 时模拟保存失败。 */
async function patchMoveNode(app: ElectronApplication, mode: 'count' | 'fail'): Promise<MovePatch> {
  await app.evaluate(({ ipcMain }, patchMode) => {
    const channel = 'canvas:node:drop'
    const store = ipcMain as unknown as {
      __moveOrig?: (event: unknown, args: unknown) => unknown
      __moveCount?: number
      __moveMode?: string
      __moveError?: string
    }
    // Electron 45：invoke handler 存在 ipcMain._invokeHandlers（Map<channel, {callback} | fn>，随版本形状有差）
    const invokeHandlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers
    const registered = invokeHandlers.get(channel)
    const originalFn =
      typeof registered === 'function'
        ? (registered as (event: unknown, args: unknown) => unknown)
        : ((registered as { callback?: (event: unknown, args: unknown) => unknown } | undefined)?.callback ??
          undefined)
    if (typeof originalFn !== 'function') {
      throw new Error(`canvas:node:drop handler not registered (value type: ${typeof registered})`)
    }
    store.__moveOrig = originalFn
    store.__moveCount = 0
    store.__moveMode = patchMode
    store.__moveError = undefined
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, args) => {
      store.__moveCount = (store.__moveCount ?? 0) + 1
      if (store.__moveMode === 'fail') throw new Error('E2E simulate save failure')
      try {
        return await store.__moveOrig!(event, args)
      } catch (error) {
        store.__moveError = (error as Error)?.message ?? String(error)
        throw error
      }
    })
  }, mode)
  return {
    count: () => app.evaluate(({ ipcMain }) => (ipcMain as unknown as { __moveCount?: number }).__moveCount ?? 0),
    lastError: () =>
      app.evaluate(({ ipcMain }) => (ipcMain as unknown as { __moveError?: string }).__moveError)
  }
}

function nodeRow(
  dbPath: string,
  nodeId: string
): { position_x: number; position_y: number; is_position_manual: number } {
  const db = new Database(dbPath, { readonly: true })
  const row = db
    .prepare('select position_x, position_y, is_position_manual from canvas_nodes where id = ?')
    .get(nodeId) as { position_x: number; position_y: number; is_position_manual: number }
  db.close()
  return row
}

/** 从节点中心按下 → 分步拖到目标屏幕点，**不松手**（调用方采样后再 up）。 */
async function beginDrag(
  page: Page,
  fromScreen: { x: number; y: number },
  toScreen: { x: number; y: number },
  steps = 14
): Promise<void> {
  await page.mouse.move(fromScreen.x, fromScreen.y)
  await page.mouse.down()
  await page.mouse.move(toScreen.x, toScreen.y, { steps })
  await page.waitForTimeout(180) // 等 rAF flush：实时快照已上屏
}

async function endDrag(page: Page): Promise<void> {
  await page.mouse.up()
  await page.waitForTimeout(700) // dragend → setNodes → IPC 保存落库
}

/** 把 edges Layer 的场景 canvas 导出为 PNG（调试采样问题用）。 */
async function dumpEdgesCanvas(page: Page, canvasIndex: number, name: string): Promise<void> {
  const dataUrl = await page.evaluate((index) => {
    const canvas = document.querySelectorAll('.canvas-wrap canvas')[index] as HTMLCanvasElement | undefined
    return canvas ? canvas.toDataURL('image/png') : ''
  }, canvasIndex)
  if (dataUrl) {
    mkdirSync(SHOT_DIR, { recursive: true })
    writeFileSync(join(SHOT_DIR, name), Buffer.from(dataUrl.split(',')[1], 'base64'))
  }
}

function makeFixture(name: string): Fixture {
  const userData = mkdtempSync(join(tmpdir(), `${name}-`))
  return { userData, dbPath: join(userData, 'brewphase.db') }
}

/** 截图保存到 /tmp/brewphase-edge-drag（人工视觉验证用，测试自身不清理）。 */
async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: join(SHOT_DIR, name) })
}

// ---------------------------------------------------------------------------
// 场景 1 + 3：单条关联边——pointer 未释放时线已跟随；dragend 一次性保存；
// 重开画布仍一致。
// ---------------------------------------------------------------------------
test('单边：拖动中线实时跟随，dragend 一次保存，重开一致', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-edge-1')
  const { seeded } = seedCanvas(fixture.dbPath, [
    { title: '节点甲', x: 200, y: 200 },
    { title: '节点乙', x: 760, y: 420 }
  ], [[0, 1]])
  const [na, nb] = seeded
  const { app, page } = await launch(fixture)
  await enterCanvas(page)

  // 初始几何可见；edges canvas 由内容识别（曲线点有颜料、卡片角点无）
  const from0 = boxOf(na)
  const to0 = boxOf(nb)
  const edges = await resolveEdgesCanvas(page, curvePoint(from0, to0, NEAR_T), cardCorner(na))
  await expectPainted(page, edges, curvePoint(from0, to0, NEAR_T))
  await shot(page, 'before.png')

  // 种子节点默认 manual=0；用户拖拽结束后必须变 1
  expect(nodeRow(fixture.dbPath, na.nodeId).is_position_manual).toBe(0)
  const patch = await patchMoveNode(app, 'count')
  const scale = (await readViewport(page)).scale
  // 向远离乙节点的方向拖：拖动中曲线完全离开卡片遮挡，截图能直接看到跟随
  const targetWorld = { x: na.x + 120, y: na.y - 80 }
  const fromScreen = await worldToScreen(page, { x: na.x + NODE_W / 2, y: na.y + NODE_H / 2 })
  const toScreen = await worldToScreen(page, { x: targetWorld.x + NODE_W / 2, y: targetWorld.y + NODE_H / 2 })
  expect(toScreen.x - fromScreen.x).toBeCloseTo(120 * scale, 0)
  expect(toScreen.y - fromScreen.y).toBeCloseTo(-80 * scale, 0)

  // 拖动中（未松手）：新几何采样点已画、旧几何采样点已消失
  await beginDrag(page, fromScreen, toScreen)
  const liveFrom = boxAt(na, targetWorld.x, targetWorld.y)
  await expectPainted(page, edges, curvePoint(liveFrom, to0, NEAR_T))
  await expectCleared(page, edges, curvePoint(from0, to0, NEAR_T))
  await shot(page, 'during.png')
  await expect(patch.count()).resolves.toBe(0) // 拖动中零 IPC

  await endDrag(page)
  await expect(patch.count()).resolves.toBe(1) // dragend 恰好一次
  await page.waitForTimeout(400)
  await expect(patch.count()).resolves.toBe(1) // 之后不再追加
  await shot(page, 'after.png')

  const row = nodeRow(fixture.dbPath, na.nodeId)
  expect(row.is_position_manual).toBe(1)
  if (Math.abs(row.position_x - targetWorld.x) > 2 || Math.abs(row.position_y - targetWorld.y) > 2) {
    throw new Error(
      `save did not persist: moveError=${await patch.lastError()}, row=${JSON.stringify(row)}, target=${JSON.stringify(targetWorld)}`
    )
  }

  // 重开画布：节点与线仍在最终位置
  await page.locator('.canvas-back').click()
  await expect(page.locator('.gallery-grid')).toBeVisible()
  await page.locator('.gallery-card__open').click()
  await expect(page.locator('.canvas-topbar')).toBeVisible()
  await page.getByRole('button', { name: '适配全部内容' }).click()
  await page.waitForTimeout(600)
  await expectPainted(page, edges, curvePoint(liveFrom, to0, NEAR_T))

  await app.close()
  rmSync(fixture.userData, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 场景 2：多条关联边（1 个中心节点连 20 个卫星 + 1 条无关边）——
// 拖中心节点全部同步、无关边不动、整体一次保存。
// ---------------------------------------------------------------------------
test('多边（20 条）：中心节点拖动全部同步，无关边不动', async () => {
  test.setTimeout(150_000)
  const fixture = makeFixture('bp-edge-2')
  const nodesSpec = [{ title: '中心', x: 500, y: 400 }]
  for (let i = 0; i < 20; i += 1) {
    const angle = (i / 20) * Math.PI * 2
    nodesSpec.push({
      title: `卫星${i}`,
      x: Math.round(500 + 560 * Math.cos(angle)),
      y: Math.round(400 + 430 * Math.sin(angle))
    })
  }
  nodesSpec.push({ title: '无关甲', x: 1500, y: 1100 }, { title: '无关乙', x: 1900, y: 1100 })
  const edgeSpec: Array<[number, number]> = []
  for (let i = 0; i < 20; i += 1) edgeSpec.push([0, i + 1])
  edgeSpec.push([21, 22])
  const { seeded } = seedCanvas(fixture.dbPath, nodesSpec, edgeSpec)
  const center = seeded[0]
  const unrelatedFrom = seeded[21]
  const unrelatedTo = seeded[22]
  const { app, page } = await launch(fixture)
  await enterCanvas(page)

  const to0 = boxOf(seeded[1])
  const from0 = boxOf(center)
  const edges = await resolveEdgesCanvas(page, curvePoint(from0, to0, NEAR_T), cardCorner(unrelatedFrom))
  await expectPainted(page, edges, curvePoint(from0, to0, NEAR_T))
  const unrelated0 = curvePoint(boxOf(unrelatedFrom), boxOf(unrelatedTo), NEAR_T)
  await expectPainted(page, edges, unrelated0)
  await shot(page, 'multi-before.png')

  const patch = await patchMoveNode(app, 'count')
  const targetWorld = { x: center.x + 140, y: center.y + 90 }
  const expectedWorld = snappedTarget(
    (await readViewport(page)).scale,
    { nodeId: center.nodeId, x: targetWorld.x, y: targetWorld.y },
    seeded.filter((node) => node.nodeId !== center.nodeId)
  )
  const fromScreen = await worldToScreen(page, { x: center.x + NODE_W / 2, y: center.y + NODE_H / 2 })
  const toScreen = await worldToScreen(page, { x: targetWorld.x + NODE_W / 2, y: targetWorld.y + NODE_H / 2 })

  await beginDrag(page, fromScreen, toScreen, 18)
  const liveCenter = boxAt(center, expectedWorld.x, expectedWorld.y)
  for (const index of [0, 5, 10, 15]) {
    await expectPainted(page, edges, curvePoint(liveCenter, boxOf(seeded[index + 1]), NEAR_T))
  }
  await expectPainted(page, edges, unrelated0) // 无关边没有被动过
  await shot(page, 'multi-during.png')
  await expect(patch.count()).resolves.toBe(0)

  await endDrag(page)
  await expect(patch.count()).resolves.toBe(1)
  const row = nodeRow(fixture.dbPath, center.nodeId)
  expect(
    Math.abs(row.position_x - expectedWorld.x) <= 2 && Math.abs(row.position_y - expectedWorld.y) <= 2,
    `center node row=${JSON.stringify(row)} target=${JSON.stringify(expectedWorld)} moveError=${await patch.lastError()}`
  ).toBe(true)

  await app.close()
  rmSync(fixture.userData, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 场景 5：保存失败——节点与关联线一起恢复原位，数据库是事实来源。
// ---------------------------------------------------------------------------
test('保存失败：节点与关联线一起恢复原位', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-edge-3')
  const { seeded } = seedCanvas(fixture.dbPath, [
    { title: '节点甲', x: 200, y: 200 },
    { title: '节点乙', x: 760, y: 420 }
  ], [[0, 1]])
  const [na, nb] = seeded
  const { app, page } = await launch(fixture)
  await enterCanvas(page)

  const from0 = boxOf(na)
  const to0 = boxOf(nb)
  const edges = await resolveEdgesCanvas(page, curvePoint(from0, to0, NEAR_T), cardCorner(na))
  await expectPainted(page, edges, curvePoint(from0, to0, NEAR_T))

  await patchMoveNode(app, 'fail')
  const targetWorld = { x: na.x + 260, y: na.y + 160 }
  const fromScreen = await worldToScreen(page, { x: na.x + NODE_W / 2, y: na.y + NODE_H / 2 })
  const toScreen = await worldToScreen(page, { x: targetWorld.x + NODE_W / 2, y: targetWorld.y + NODE_H / 2 })

  await beginDrag(page, fromScreen, toScreen)
  const liveFrom = boxAt(na, targetWorld.x, targetWorld.y)
  await expectPainted(page, edges, curvePoint(liveFrom, to0, NEAR_T)) // 失败前照样实时跟随
  await shot(page, 'fail-during.png')
  await endDrag(page)
  await page.waitForTimeout(600)

  // 数据库没变（事实来源），边随节点一起回到原几何
  const row = nodeRow(fixture.dbPath, na.nodeId)
  expect(row.position_x).toBeCloseTo(na.x, 0)
  expect(row.position_y).toBeCloseTo(na.y, 0)
  // 保存失败整事务回滚：坐标与 manual 都保持原值（0）
  expect(row.is_position_manual).toBe(0)
  await expectPainted(page, edges, curvePoint(from0, to0, NEAR_T))
  await expectCleared(page, edges, curvePoint(liveFrom, to0, NEAR_T))
  await shot(page, 'fail-restore.png')

  await app.close()
  rmSync(fixture.userData, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 场景 4：缩放 0.2 / 1 / 3——三种缩放下拖动连线都实时跟随（世界坐标几何）。
// ---------------------------------------------------------------------------
async function zoomFollowTest(targetScale: number): Promise<void> {
  // 每个缩放档独立 fixture：节点布局干净、不累积历史拖拽位移
  const fixture = makeFixture(`bp-edge-zoom-${String(targetScale).replace('.', '-')}`)
  const { seeded } = seedCanvas(fixture.dbPath, [
    { title: '节点甲', x: 200, y: 200 },
    { title: '节点乙', x: 360, y: 260 } // 中心距 ~171 世界像素：3x 下两端同屏
  ], [[0, 1]])
  const [na, nb] = seeded
  const { app, page } = await launch(fixture)
  await enterCanvas(page)
  const zoomHud = page.locator('.canvas-hud')

  await page.getByRole('button', { name: '适配全部内容' }).click()
  await page.waitForTimeout(400)
  if (targetScale === 1) {
    // 1:1 按钮精确回到 100%（乘法步进凑不出精确值）
    await zoomHud.getByRole('button', { name: '回到 100%' }).click()
    await page.waitForTimeout(200)
  } else {
    // ctrl+滚轮以**指针为锚**缩放：指针钉在甲节点中心，缩放全程节点可见。
    await page.keyboard.down('Control')
    for (let i = 0; i < 60; i += 1) {
      const scale = (await readViewport(page)).scale
      if (Math.abs(scale - targetScale) < 0.001) break
      const anchor = await worldToScreen(page, { x: na.x + NODE_W / 2, y: na.y + NODE_H / 2 })
      await page.mouse.move(anchor.x, anchor.y)
      await page.mouse.wheel(0, targetScale > scale ? -240 : 240)
      await page.waitForTimeout(90)
    }
    await page.keyboard.up('Control')
    await page.waitForTimeout(300)
  }
  const scale = (await readViewport(page)).scale
  expect(Math.abs(scale - targetScale), `zoom to ${targetScale}x got ${scale}`).toBeLessThan(0.04)

  const to0 = boxOf(nb)
  const edges = await resolveEdgesCanvas(page, curvePoint(boxOf(na), to0, NEAR_T), cardCorner(na))
  // 高倍缩放用小拖距，保证目标点留在视口内；
  // Batch 5.7.2 起 Drop 触发局部避让，落点与 B 保持 > gap(16) 的净距，
  // 使本用例专注验证连线实时跟随与落库一致性，不被邻居避让改写 B 的位置。
  const delta = scale > 1.5 ? { x: -110, y: 0 } : { x: 260, y: -260 }
  const targetWorld = { x: na.x + delta.x, y: na.y + delta.y }
  // Batch 5.6：拖动预览与落库都经软吸附，用同一纯函数算出实际落点再采样连线。
  const expectedWorld = snappedTarget(scale, { nodeId: na.nodeId, x: targetWorld.x, y: targetWorld.y }, [
    { nodeId: nb.nodeId, x: nb.x, y: nb.y }
  ])
  const fromScreen = await worldToScreen(page, { x: na.x + NODE_W / 2, y: na.y + NODE_H / 2 })
  const toScreen = await worldToScreen(page, { x: targetWorld.x + NODE_W / 2, y: targetWorld.y + NODE_H / 2 })
  const wrapBox = (await page.locator('.canvas-wrap').boundingBox())!
  for (const point of [fromScreen, toScreen]) {
    expect(
      point.x > wrapBox.x + 20 && point.x < wrapBox.x + wrapBox.width - 20,
      `drag point ${JSON.stringify(point)} outside viewport`
    ).toBe(true)
    expect(
      point.y > wrapBox.y + 20 && point.y < wrapBox.y + wrapBox.height - 20,
      `drag point ${JSON.stringify(point)} outside viewport`
    ).toBe(true)
  }

  await beginDrag(page, fromScreen, toScreen)
  try {
    await expectPainted(page, edges, curvePoint(boxAt(na, expectedWorld.x, expectedWorld.y), to0, NEAR_T))
    await expectCleared(page, edges, curvePoint(boxOf(na), to0, NEAR_T))
  } catch (error) {
    await shot(page, `zoom-fail-${scale.toFixed(2)}.png`)
    await dumpEdgesCanvas(page, edges, `zoom-${scale.toFixed(2)}-edges.png`)
    throw error
  }
  await endDrag(page)
  await expectPainted(page, edges, curvePoint(boxAt(na, expectedWorld.x, expectedWorld.y), to0, NEAR_T))

  const row = nodeRow(fixture.dbPath, na.nodeId)
  expect(Math.abs(row.position_x - expectedWorld.x)).toBeLessThanOrEqual(2)
  expect(Math.abs(row.position_y - expectedWorld.y)).toBeLessThanOrEqual(2)

  await app.close()
  rmSync(fixture.userData, { recursive: true, force: true })
}

test('缩放 0.2：拖动连线实时跟随', async () => {
  test.setTimeout(120_000)
  await zoomFollowTest(0.2)
})

test('缩放 1：拖动连线实时跟随', async () => {
  test.setTimeout(120_000)
  await zoomFollowTest(1)
})

test('缩放 3：拖动连线实时跟随', async () => {
  test.setTimeout(120_000)
  await zoomFollowTest(3)
})

// ---------------------------------------------------------------------------
// 场景 6：连续拖动——两次快速拖动后无旧帧残留、无旧请求覆盖新位置。
// ---------------------------------------------------------------------------
test('连续拖动：无旧帧残留，最终位置与数据库一致', async () => {
  test.setTimeout(120_000)
  const fixture = makeFixture('bp-edge-5')
  const { seeded } = seedCanvas(fixture.dbPath, [
    { title: '节点甲', x: 200, y: 200 },
    { title: '节点乙', x: 760, y: 420 }
  ], [[0, 1]])
  const [na, nb] = seeded
  const { app, page } = await launch(fixture)
  await enterCanvas(page)
  const to0 = boxOf(nb)
  const edges = await resolveEdgesCanvas(page, curvePoint(boxOf(na), to0, NEAR_T), cardCorner(na))
  const patch = await patchMoveNode(app, 'count')

  const target1 = { x: na.x + 220, y: na.y + 40 }
  // 第二次落点与 B 保持 100px 水平净距（> gap 16），避免局部避让移动邻居而改变最终连线几何
  const target2 = { x: na.x + 220, y: na.y + 260 }
  const screenOf = (world: { x: number; y: number }) =>
    worldToScreen(page, { x: world.x + NODE_W / 2, y: world.y + NODE_H / 2 })

  // 第一次拖动（Batch 5.6 起 Y 方向会吸附到 B 顶边，X 保留指针落点）
  await beginDrag(page, await screenOf({ x: na.x, y: na.y }), await screenOf(target1))
  await endDrag(page)
  await expect(patch.count()).resolves.toBe(1)
  const firstRow = nodeRow(fixture.dbPath, na.nodeId)
  expect(Math.abs(firstRow.position_x - target1.x)).toBeLessThanOrEqual(1.5)
  expect(Math.abs(firstRow.position_y - target1.y)).toBeLessThanOrEqual(1.5)

  // 紧接着第二次拖动（从数据库实际落点起拖；两次 dragend 各一次 IPC，第二次保存不能被第一次的迟到结果覆盖）
  const expected2 = {
    x: firstRow.position_x + (target2.x - target1.x),
    y: firstRow.position_y + (target2.y - target1.y)
  }
  await beginDrag(
    page,
    await screenOf({ x: firstRow.position_x, y: firstRow.position_y }),
    await screenOf(target2)
  )
  await expectPainted(page, edges, curvePoint(boxAt(na, expected2.x, expected2.y), to0, NEAR_T))
  await endDrag(page)
  await expect(patch.count()).resolves.toBe(2)

  // RAF 清理：若干帧后旧目标位置的曲线已消失，只剩最终几何
  await page.waitForTimeout(400)
  await expectCleared(page, edges, curvePoint(boxAt(na, target1.x, target1.y), to0, NEAR_T))
  await expectPainted(page, edges, curvePoint(boxAt(na, expected2.x, expected2.y), to0, NEAR_T))
  const row = nodeRow(fixture.dbPath, na.nodeId)
  expect(Math.abs(row.position_x - expected2.x)).toBeLessThanOrEqual(1.5)
  expect(Math.abs(row.position_y - expected2.y)).toBeLessThanOrEqual(1.5)

  await app.close()
  rmSync(fixture.userData, { recursive: true, force: true })
})
