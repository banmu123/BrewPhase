import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RecordDraft } from '@shared/contracts'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import * as journeyRepo from '../../src/main/database/repositories/canvas-journey'
import * as recordsRepo from '../../src/main/database/repositories/records'
import {
  agentJourneyEvents,
  agentJourneys,
  canvasJourneyPlacements,
  canvasNodes,
  canvases
} from '../../src/main/database/schema'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import {
  MigrationStateError,
  probeMigrationState,
  runGuardedMigrations
} from '../../src/main/database/migration-guard'
import {
  LATEST_MIGRATION_VERSION,
  assertValidMigrationRegistry,
  migrations,
  type Migration
} from '../../src/main/database/migrations'

/**
 * Phase 3 Batch 1：Manual Position State（Migration 27 + Repository/Journey/Service 语义）。
 *
 * 全部使用真实 SQLite 文件 / 真实 Repository，不 mock 数据库行为。
 */

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bp-canvas-manual-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function applyToVersion(sqlite: Database.Database, version: number): void {
  for (const migration of migrations) {
    if (migration.version > version) break
    sqlite.exec('BEGIN')
    sqlite.exec(migration.sql)
    sqlite.pragma(`user_version = ${migration.version}`)
    sqlite.exec('COMMIT')
  }
}

function createDbAtVersion(file: string, version: number): Database.Database {
  const sqlite = new Database(file)
  applyToVersion(sqlite, version)
  return sqlite
}

function tableHasColumn(sqlite: Database.Database, table: string, column: string): boolean {
  return (
    sqlite.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>
  ).some((item) => item.name === column)
}

function tableExists(sqlite: Database.Database, name: string): boolean {
  return Boolean(
    sqlite.prepare("select name from sqlite_master where type = 'table' and name = ?").get(name)
  )
}

describe('Migration 27：canvas-manual-pins', () => {
  it('注册表包含 27 canvas-manual-pins，且 SQL 为两表加列（不修改 1–26）', () => {
    assertValidMigrationRegistry(migrations)
    expect(LATEST_MIGRATION_VERSION).toBe(27)
    expect(migrations[26]).toMatchObject({ version: 27, name: 'canvas-manual-pins' })
    expect(migrations[26].sql).toContain('alter table canvas_nodes add column is_position_manual')
    expect(migrations[26].sql).toContain(
      'alter table canvas_journey_placements add column is_position_manual'
    )
    expect(migrations[25]).toMatchObject({ version: 26, name: 'record-relations' })
  })

  it('v26 → v27：历史节点 / Journey 摆位行默认 is_position_manual = 0，数据保留', () => {
    const dir = tempDir()
    const file = join(dir, 'v26.db')
    const sqlite = createDbAtVersion(file, 26)
    // 夹具只需两头表的「历史行」，不构造完整父行链；关闭外键仅用于播种。
    sqlite.pragma('foreign_keys = OFF')
    sqlite
      .prepare(
        `insert into canvas_nodes (id, canvas_id, record_id, position_x, position_y, width, height, z_index, annotation, created_at, updated_at)
         values ('node-1', 'canvas-1', 'record-1', 12, 34, 240, 180, 0, '旧节点', 1, 1)`
      )
      .run()
    sqlite
      .prepare(
        `insert into canvas_journey_placements (id, canvas_id, journey_id, event_id, position_x, position_y, width, height, z_index, collapsed, updated_at)
         values ('group-1', 'canvas-1', 'journey-1', null, 50, 60, 300, 200, 0, 0, 1)`
      )
      .run()

    expect(tableHasColumn(sqlite, 'canvas_nodes', 'is_position_manual')).toBe(false)
    expect(tableHasColumn(sqlite, 'canvas_journey_placements', 'is_position_manual')).toBe(false)

    const result = runGuardedMigrations(sqlite, {
      dbFile: file,
      now: () => 1_800_000_002_000
    })
    expect(result.fromVersion).toBe(26)
    expect(result.toVersion).toBe(27)
    expect(result.appliedVersions).toEqual([27])
    expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(27)
    expect(tableHasColumn(sqlite, 'canvas_nodes', 'is_position_manual')).toBe(true)
    expect(tableHasColumn(sqlite, 'canvas_journey_placements', 'is_position_manual')).toBe(true)

    const node = sqlite.prepare('select * from canvas_nodes where id = ?').get('node-1') as Record<string, unknown>
    expect(node.position_x).toBe(12)
    expect(node.position_y).toBe(34)
    expect(node.annotation).toBe('旧节点')
    expect(node.is_position_manual).toBe(0)

    const placement = sqlite
      .prepare('select * from canvas_journey_placements where id = ?')
      .get('group-1') as Record<string, unknown>
    expect(placement.position_x).toBe(50)
    expect(placement.position_y).toBe(60)
    expect(placement.is_position_manual).toBe(0)

    // 升级后库通过 Guard 探测为 C2
    const probe = probeMigrationState(sqlite)
    expect(probe.kind).toBe('C2')
    expect(probe.pendingVersions).toEqual([])
    sqlite.close()
  })

  it('全新库初始化到 v27：openDatabase 建出两列，默认 false', () => {
    const dir = tempDir()
    const handle = openDatabase(join(dir, 'fresh.db'))
    try {
      expect(Number(handle.sqlite.pragma('user_version', { simple: true }))).toBe(27)
      expect(tableHasColumn(handle.sqlite, 'canvas_nodes', 'is_position_manual')).toBe(true)
      expect(tableHasColumn(handle.sqlite, 'canvas_journey_placements', 'is_position_manual')).toBe(true)
      const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '新库画布')
      const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft())
      const node = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, record.id)
      expect(node.isPositionManual).toBe(false)
      const row = handle.db.select().from(canvasNodes).where(eq(canvasNodes.id, node.id)).get()!
      expect(row.isPositionManual).toBe(false)
    } finally {
      handle.close()
    }
  })

  it('Migration 27 失败：整批回滚到 v26（无新列、版本不前进）', () => {
    const dir = tempDir()
    const file = join(dir, 'rollback.db')
    const sqlite = createDbAtVersion(file, 26)
    try {
      const broken: Migration[] = [
        ...migrations.slice(0, 26),
        { version: 27, name: 'broken-27', sql: 'alter table no_such_table add column x text;' }
      ]
      assertValidMigrationRegistry(broken)
      expect(() =>
        runGuardedMigrations(sqlite, { dbFile: file, migrations: broken, now: () => 1_800_000_002_100 })
      ).toThrow(/migration 27 \(broken-27\) failed/)
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(26)
      expect(tableHasColumn(sqlite, 'canvas_nodes', 'is_position_manual')).toBe(false)
      expect(tableHasColumn(sqlite, 'canvas_journey_placements', 'is_position_manual')).toBe(false)

      // 正常迁移仍可成功
      const ok = runGuardedMigrations(sqlite, { dbFile: file, now: () => 1_800_000_002_200 })
      expect(ok.appliedVersions).toEqual([27])
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(27)
    } finally {
      sqlite.close()
    }
  })

  it('Guard：标称 v27 但只加了 canvas_nodes 一侧列 → C3 拒绝且零 DDL', () => {
    const dir = tempDir()
    const file = join(dir, 'partial-27.db')
    const sqlite = createDbAtVersion(file, 26)
    sqlite.exec('alter table canvas_nodes add column is_position_manual integer not null default 0')
    sqlite.pragma('user_version = 27')
    sqlite.close()

    expect(() => openDatabase(file)).toThrow(MigrationStateError)
    const ro = new Database(file, { readonly: true })
    try {
      const probe = probeMigrationState(ro)
      expect(probe.kind).toBe('C3')
      expect(probe.missingMarkers.some((item) => item.includes('canvas_journey_placements'))).toBe(true)
      expect(tableHasColumn(ro, 'canvas_journey_placements', 'is_position_manual')).toBe(false)
      expect(Number(ro.pragma('user_version', { simple: true }))).toBe(27)
    } finally {
      ro.close()
    }
  })

  it('正确 v26 库探测为 C1，pending 仅有 27', () => {
    const sqlite = createDbAtVersion(':memory:', 26)
    try {
      const probe = probeMigrationState(sqlite)
      expect(probe.kind).toBe('C1')
      expect(probe.pendingVersions).toEqual([27])
      expect(runGuardedMigrations(sqlite).appliedVersions).toEqual([27])
      expect(tableExists(sqlite, 'canvas_nodes')).toBe(true)
    } finally {
      sqlite.close()
    }
  })
})

// ================================================================
// Canvas 节点 manual 状态（Repository / Service）
// ================================================================

let dir: string
let handle: DatabaseHandle

function recordDraft(overrides: Partial<RecordDraft> = {}): RecordDraft {
  return {
    carrier: 'text',
    title: '手动布局测试记录',
    note: '',
    urlString: '',
    canonicalURL: null,
    platformContentID: null,
    provider: 'generic',
    sourceName: '',
    authorName: '',
    summary: '',
    mediaPath: null,
    previewPath: null,
    tagIds: [],
    ...overrides
  }
}

function seedNode(): { canvasId: string; nodeId: string } {
  const canvas = canvasRepo.createCanvas(handle.db, handle.deviceId, '手动布局画布')
  const record = recordsRepo.createRecord(handle.db, handle.deviceId, recordDraft())
  const node = canvasRepo.addNode(handle.db, handle.deviceId, canvas.id, record.id)
  return { canvasId: canvas.id, nodeId: node.id }
}

function nodeRow(id: string) {
  return handle.db.select().from(canvasNodes).where(eq(canvasNodes.id, id)).get()!
}

describe('Canvas 节点 manual 状态', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bp-canvas-manual-repo-'))
    handle = openDatabase(join(dir, 'test.db'))
  })

  afterEach(() => {
    handle.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('addNode 默认 0；用户拖动 moveNode(manual=true) 写 1；程序化落位 moveNode(manual=false) 写 0', () => {
    const { nodeId } = seedNode()
    expect(nodeRow(nodeId).isPositionManual).toBe(false)

    canvasRepo.moveNode(handle.db, handle.deviceId, nodeId, 300, 400, true)
    expect(nodeRow(nodeId)).toMatchObject({
      positionX: 300,
      positionY: 400,
      isPositionManual: true
    })
    // 读路径一致
    const listed = canvasRepo.listNodes(handle.db, nodeRow(nodeId).canvasId)
    expect(listed.find((item) => item.id === nodeId)?.isPositionManual).toBe(true)

    // 程序化落位：坐标改变但 manual 明确写 0（不是仅因位置变化标 1）
    canvasRepo.moveNode(handle.db, handle.deviceId, nodeId, 120, 140, false)
    expect(nodeRow(nodeId)).toMatchObject({
      positionX: 120,
      positionY: 140,
      isPositionManual: false
    })
  })

  it('非位置属性更新（resize / annotation）不改变 manual（1 与 0 都不变）', () => {
    const { nodeId } = seedNode()
    canvasRepo.moveNode(handle.db, handle.deviceId, nodeId, 10, 20, true)
    canvasRepo.resizeNode(handle.db, handle.deviceId, nodeId, 320, 240)
    canvasRepo.setAnnotation(handle.db, handle.deviceId, nodeId, '改备注')
    expect(nodeRow(nodeId).isPositionManual).toBe(true)

    const second = seedNode()
    canvasRepo.resizeNode(handle.db, handle.deviceId, second.nodeId, 320, 240)
    canvasRepo.setAnnotation(handle.db, handle.deviceId, second.nodeId, '改备注')
    expect(nodeRow(second.nodeId).isPositionManual).toBe(false)
  })

  it('自动布局 moveNodes（MCP arrange 等）写 manual=0，不把自动移动误标为手动；CAS 仍生效', () => {
    const { canvasId, nodeId } = seedNode()
    canvasRepo.moveNode(handle.db, handle.deviceId, nodeId, 10, 20, true)
    expect(nodeRow(nodeId).isPositionManual).toBe(true)

    canvasRepo.moveNodes(handle.db, handle.deviceId, canvasId, [
      { id: nodeId, positionX: 500, positionY: 600, expectedPositionX: 10, expectedPositionY: 20 }
    ])
    expect(nodeRow(nodeId)).toMatchObject({
      positionX: 500,
      positionY: 600,
      isPositionManual: false
    })

    // 并发坐标变化时仍然拒绝且不写
    expect(() =>
      canvasRepo.moveNodes(handle.db, handle.deviceId, canvasId, [
        { id: nodeId, positionX: 700, positionY: 800, expectedPositionX: 10, expectedPositionY: 20 }
      ])
    ).toThrow(/position changed/)
    expect(nodeRow(nodeId).positionX).toBe(500)
  })

  it('Service 返回的节点 DTO 带 is_position_manual', () => {
    const { nodeId } = seedNode()
    canvasRepo.moveNode(handle.db, handle.deviceId, nodeId, 30, 40, true)
    const service = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
    expect(service.getNodeForMcp(nodeId)).toMatchObject({
      id: nodeId,
      is_position_manual: true
    })
  })
})

// ================================================================
// Journey Group / Event manual 语义
// ================================================================

let canvasId: string
let journeyId: string
let eventIds: string[]
let canvas: CanvasService

function seedJourney(eventCount = 3): void {
  const now = Date.now()
  handle.db
    .insert(canvases)
    .values({
      id: canvasId,
      name: 'Journey 手动布局画布',
      note: '',
      isSample: false,
      createdAt: now,
      updatedAt: now
    })
    .run()
  journeyId = randomUUID()
  handle.db
    .insert(agentJourneys)
    .values({
      id: journeyId,
      title: '手动布局 Journey',
      goal: '',
      status: 'created',
      sourceClientId: randomUUID(),
      sourceAgent: 'codex',
      model: 'test',
      workContextId: null,
      createdAt: now,
      startedAt: null,
      updatedAt: now,
      completedAt: null,
      captureMode: 'workflow_summary',
      schemaVersion: 1
    })
    .run()
  eventIds = []
  for (let index = 0; index < eventCount; index += 1) {
    const id = randomUUID()
    eventIds.push(id)
    handle.db
      .insert(agentJourneyEvents)
      .values({
        id,
        journeyId,
        sequence: index + 1,
        eventType: 'plan',
        role: 'agent',
        status: 'completed',
        evidenceLevel: 'agent_reported',
        title: `事件 ${index + 1}`,
        summary: '',
        content: '',
        reason: '',
        sourceClientId: randomUUID(),
        sourceAgent: 'codex',
        model: 'test',
        attemptId: null,
        parentEventId: null,
        idempotencyKey: randomUUID(),
        occurredAt: now,
        receivedAt: now,
        updatedAt: now,
        metadata: null
      })
      .run()
  }
}

function placementRows() {
  return handle.db
    .select()
    .from(canvasJourneyPlacements)
    .where(eq(canvasJourneyPlacements.canvasId, canvasId))
    .all()
}

function groupRow() {
  const row = placementRows().find((item) => item.eventId === null)
  if (!row) throw new Error('missing journey group placement')
  return row
}

function eventRow(eventId: string) {
  const row = placementRows().find((item) => item.eventId === eventId)
  if (!row) throw new Error(`missing event placement ${eventId}`)
  return row
}

describe('Journey Group / Event manual 语义', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bp-journey-manual-'))
    handle = openDatabase(join(dir, 'test.db'))
    canvas = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
    canvasId = randomUUID()
    seedJourney(3)
    canvas.placeJourneyOnCanvas({ canvasId, journeyId })
  })

  afterEach(() => {
    handle.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('放置默认全部 manual=0；DTO 返回 is_position_manual', () => {
    expect(groupRow().isPositionManual).toBe(false)
    for (const row of placementRows()) expect(row.isPositionManual).toBe(false)
    const placed = canvas.journeysForCanvas(canvasId)[0]
    expect(placed.placement.is_position_manual).toBe(false)
    expect(placed.nodes.every((node) => node.is_position_manual === false)).toBe(true)
  })

  it('Event 单独拖动：只把该 Event 标为 manual=1，Group 与其他事件保持 0', () => {
    const before = eventRow(eventIds[1])
    canvas.moveJourneyEventOnCanvas({
      canvasId,
      eventId: eventIds[1],
      positionX: before.positionX + 150,
      positionY: before.positionY + 80
    })

    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(false)
    expect(eventRow(eventIds[2]).isPositionManual).toBe(false)
    // 分组行 manual 绝不被事件拖动连带置 1
    expect(groupRow().isPositionManual).toBe(false)
  })

  it('Group 手动拖动：Group 与全部 Event 都写 manual=1，坐标整体平移', () => {
    const groupBefore = groupRow()
    const eventBefore = eventRow(eventIds[1])
    canvas.moveJourneyGroupOnCanvas({
      canvasId,
      journeyId,
      positionX: groupBefore.positionX + 200,
      positionY: groupBefore.positionY + 100
    })

    expect(groupRow().isPositionManual).toBe(true)
    expect(groupRow().positionX).toBe(groupBefore.positionX + 200)
    for (const row of placementRows()) {
      expect(row.isPositionManual).toBe(true)
    }
    expect(eventRow(eventIds[1]).positionX).toBe(eventBefore.positionX + 200)
    expect(eventRow(eventIds[1]).positionY).toBe(eventBefore.positionY + 100)
  })

  it('Group 自动移动：仅在 Group 与全部 Event 都未固定时允许；有任一 pinned 即拒绝', () => {
    const groupBefore = groupRow()
    // 全部 manual=0：允许自动平移，且不把任何行标成手动
    const autoMoved = journeyRepo.moveJourneyGroup(handle.db, {
      canvasId,
      journeyId,
      positionX: groupBefore.positionX + 40,
      positionY: groupBefore.positionY + 20,
      now: Date.now(),
      manual: false
    })
    expect(autoMoved?.isPositionManual).toBe(false)
    expect(placementRows().every((row) => row.isPositionManual === false)).toBe(true)

    // 用户拖动过整组：Group 自动移动被拒（零写入）
    const movedGroup = groupRow()
    canvas.moveJourneyGroupOnCanvas({
      canvasId,
      journeyId,
      positionX: movedGroup.positionX + 10,
      positionY: movedGroup.positionY + 10
    })
    const pinnedGroup = groupRow()
    expect(pinnedGroup.isPositionManual).toBe(true)
    expect(() =>
      journeyRepo.moveJourneyGroup(handle.db, {
        canvasId,
        journeyId,
        positionX: pinnedGroup.positionX + 50,
        positionY: pinnedGroup.positionY + 50,
        now: Date.now(),
        manual: false
      })
    ).toThrow(/pinned/)
    expect(groupRow().positionX).toBe(pinnedGroup.positionX)
    expect(groupRow().positionY).toBe(pinnedGroup.positionY)
  })

  it('仅有 Event 被固定（Group=0）时组级自动移动也被派生保护拒绝；未固定事件仍可自动整理', () => {
    const target = eventRow(eventIds[1])
    canvas.moveJourneyEventOnCanvas({
      canvasId,
      eventId: eventIds[1],
      positionX: target.positionX + 60,
      positionY: target.positionY + 30
    })
    expect(groupRow().isPositionManual).toBe(false)
    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)

    expect(
      journeyRepo.isJourneyGroupAutoMovable(
        journeyRepo.getGroupPlacement(handle.db, canvasId, journeyId)!,
        journeyRepo.listEventPlacements(handle.db, canvasId, journeyId)
      )
    ).toBe(false)

    const groupBefore = groupRow()
    expect(() =>
      journeyRepo.moveJourneyGroup(handle.db, {
        canvasId,
        journeyId,
        positionX: groupBefore.positionX + 20,
        positionY: groupBefore.positionY + 20,
        now: Date.now(),
        manual: false
      })
    ).toThrow(/pinned/)

    // 未固定的 Event（event[0]）可自动移动且保持 manual=0
    const freeBefore = eventRow(eventIds[0])
    journeyRepo.moveJourneyEvent(handle.db, {
      canvasId,
      eventId: eventIds[0],
      positionX: freeBefore.positionX + 15,
      positionY: freeBefore.positionY + 15,
      now: Date.now(),
      manual: false
    })
    expect(eventRow(eventIds[0]).positionX).toBe(freeBefore.positionX + 15)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(false)

    // 已固定的 Event 不被自动整理覆盖（抛错且坐标不变）
    const pinnedBefore = eventRow(eventIds[1])
    expect(() =>
      journeyRepo.moveJourneyEvent(handle.db, {
        canvasId,
        eventId: eventIds[1],
        positionX: pinnedBefore.positionX + 99,
        positionY: pinnedBefore.positionY + 99,
        now: Date.now(),
        manual: false
      })
    ).toThrow(/pinned/)
    expect(eventRow(eventIds[1]).positionX).toBe(pinnedBefore.positionX)
    expect(eventRow(eventIds[1]).positionY).toBe(pinnedBefore.positionY)
  })

  it('Group 已固定（manual=1）时，已解除固定的 Event 仍可自动整理（tidy）', () => {
    const groupBefore = groupRow()
    canvas.moveJourneyGroupOnCanvas({
      canvasId,
      journeyId,
      positionX: groupBefore.positionX + 30,
      positionY: groupBefore.positionY + 30
    })
    expect(groupRow().isPositionManual).toBe(true)
    expect(placementRows().every((row) => row.isPositionManual === true)).toBe(true)

    // 模拟「仅解除某个 Event 固定」：只把该事件行 manual 置 0
    handle.db
      .update(canvasJourneyPlacements)
      .set({ isPositionManual: false })
      .where(eq(canvasJourneyPlacements.id, eventRow(eventIds[2]).id))
      .run()

    const freeBefore = eventRow(eventIds[2])
    journeyRepo.moveJourneyEvent(handle.db, {
      canvasId,
      eventId: eventIds[2],
      positionX: freeBefore.positionX + 25,
      positionY: freeBefore.positionY + 25,
      now: Date.now(),
      manual: false
    })
    expect(eventRow(eventIds[2]).positionX).toBe(freeBefore.positionX + 25)
    expect(eventRow(eventIds[2]).isPositionManual).toBe(false)
    // 分组与其它固定事件始终不动
    expect(groupRow().isPositionManual).toBe(true)
    expect(eventRow(eventIds[0]).isPositionManual).toBe(true)
    expect(eventRow(eventIds[1]).isPositionManual).toBe(true)
  })
})
