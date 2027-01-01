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
import type {
  JourneyPlacement,
  JourneyPlacementExpected,
  JourneyUnpinExpectedEvent
} from '../../src/main/database/repositories/canvas-journey'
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

// ================================================================
// Batch 6.1：Journey Manual Unpin Repository
// ================================================================

const UNPIN_NOW = 1_900_000_000_000

function casOf(placement: JourneyPlacement): JourneyPlacementExpected {
  return {
    expectedPositionX: placement.positionX,
    expectedPositionY: placement.positionY,
    expectedUpdatedAt: placement.updatedAt,
    expectedIsPositionManual: placement.isPositionManual
  }
}

function currentGroup(): JourneyPlacement {
  const placement = journeyRepo.getGroupPlacement(handle.db, canvasId, journeyId)
  if (!placement) throw new Error('missing journey group placement')
  return placement
}

function currentEvent(eventId: string): JourneyPlacement {
  const placement = journeyRepo
    .listEventPlacements(handle.db, canvasId, journeyId)
    .find((row) => row.eventId === eventId)
  if (!placement) throw new Error(`missing journey event placement ${eventId}`)
  return placement
}

function sortedEventPlacements(): JourneyPlacement[] {
  return journeyRepo.listEventPlacements(handle.db, canvasId, journeyId).sort((a, b) => {
    const left = a.eventId!
    const right = b.eventId!
    return left < right ? -1 : left > right ? 1 : 0
  })
}

function expectedGroupAndEvents(): {
  expectedGroup: JourneyPlacementExpected
  expectedEvents: JourneyUnpinExpectedEvent[]
} {
  return {
    expectedGroup: casOf(currentGroup()),
    expectedEvents: sortedEventPlacements().map(
      (row): JourneyUnpinExpectedEvent => ({ eventId: row.eventId!, ...casOf(row) })
    )
  }
}

function setManual(eventId: string | null, manual: boolean): void {
  handle.sqlite
    .prepare(
      `update canvas_journey_placements
       set is_position_manual = ?
       where canvas_id = ? and journey_id = ? and event_id is ?`
    )
    .run(manual ? 1 : 0, canvasId, journeyId, eventId)
}

function setAllManual(manual: boolean): void {
  handle.sqlite
    .prepare(
      `update canvas_journey_placements set is_position_manual = ?
       where canvas_id = ? and journey_id = ?`
    )
    .run(manual ? 1 : 0, canvasId, journeyId)
}

function setRowUpdatedAt(eventId: string | null, updatedAt: number): void {
  handle.sqlite
    .prepare(
      `update canvas_journey_placements
       set updated_at = ?
       where canvas_id = ? and journey_id = ? and event_id is ?`
    )
    .run(updatedAt, canvasId, journeyId, eventId)
}

function rawRows(): Array<Record<string, unknown>> {
  return handle.sqlite
    .prepare(
      `select * from canvas_journey_placements
       where canvas_id = ? and journey_id = ?
       order by coalesce(event_id, ''), id`
    )
    .all(canvasId, journeyId) as Array<Record<string, unknown>>
}

function changeLogCount(): number {
  return (handle.sqlite.prepare('select count(*) as n from change_log').get() as { n: number }).n
}

function insertJourneyRow(id: string): void {
  const now = Date.now()
  handle.db
    .insert(agentJourneys)
    .values({
      id,
      title: `辅助 Journey ${id.slice(0, 6)}`,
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
}

function insertEventRow(id: string, ownerJourneyId: string, sequence: number): void {
  const now = Date.now()
  handle.db
    .insert(agentJourneyEvents)
    .values({
      id,
      journeyId: ownerJourneyId,
      sequence,
      eventType: 'plan',
      role: 'agent',
      status: 'completed',
      evidenceLevel: 'agent_reported',
      title: `辅助事件 ${sequence}`,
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

describe('Batch 6.1：Journey Manual Unpin Repository', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bp-journey-unpin-'))
    handle = openDatabase(join(dir, 'test.db'))
    canvas = new CanvasService(handle.db, handle.deviceId, new ApplicationEvents())
    canvasId = randomUUID()
    seedJourney(3)
    canvas.placeJourneyOnCanvas({ canvasId, journeyId })
    // 确定性 updated_at 基线：分组 1000，事件 1001..1003（与放置时刻解耦）
    setRowUpdatedAt(null, 1_000)
    eventIds.forEach((eventId, index) => setRowUpdatedAt(eventId, 1_001 + index))
  })

  afterEach(() => {
    handle.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('单 Event Unpin：只把目标 Event 的 manual 置 0，坐标 / 分组 / 其他事件全部不变', () => {
    setManual(null, true)
    setManual(eventIds[1], true)
    setManual(eventIds[2], true)
    const targetId = eventIds[1]
    const beforeTarget = currentEvent(targetId)
    const beforeGroup = currentGroup()
    const beforeOthers = [currentEvent(eventIds[0]), currentEvent(eventIds[2])]

    const result = journeyRepo.unpinJourneyEvent(handle.db, {
      canvasId,
      journeyId,
      eventId: targetId,
      ...casOf(beforeTarget),
      now: UNPIN_NOW
    })

    expect(result).not.toBeNull()
    expect(result!.changed).toBe(true)
    expect(result!.before).toEqual(beforeTarget)
    expect(result!.after).toEqual({
      ...beforeTarget,
      isPositionManual: false,
      updatedAt: UNPIN_NOW
    })

    // DB 权威行：只有目标行的 manual 与 updated_at 变化
    const row = currentEvent(targetId)
    expect(row).toEqual(result!.after)
    expect(row.positionX).toBe(beforeTarget.positionX)
    expect(row.positionY).toBe(beforeTarget.positionY)
    expect(row.width).toBe(beforeTarget.width)
    expect(row.height).toBe(beforeTarget.height)
    // 分组与其他事件（含其 manual / 坐标 / updated_at）完全不变
    expect(currentGroup()).toEqual(beforeGroup)
    expect(currentEvent(eventIds[0])).toEqual(beforeOthers[0])
    expect(currentEvent(eventIds[2])).toEqual(beforeOthers[1])
  })

  it('单 Event Unpin：expected=true 但事件已未被固定（并发解除）→ STALE_RECORD 且零写入', () => {
    const snapshot = currentEvent(eventIds[0])
    expect(snapshot.isPositionManual).toBe(false)
    expect(() =>
      journeyRepo.unpinJourneyEvent(handle.db, {
        canvasId,
        journeyId,
        eventId: eventIds[0],
        ...casOf(snapshot),
        expectedIsPositionManual: true,
        now: UNPIN_NOW
      })
    ).toThrow(/STALE_RECORD/)
    expect(currentEvent(eventIds[0])).toEqual(snapshot)
  })

  it('单 Event Unpin：expected=false 但事件已被重新固定 → STALE_RECORD 且零写入', () => {
    setManual(eventIds[0], true)
    const snapshot = currentEvent(eventIds[0])
    expect(snapshot.isPositionManual).toBe(true)
    expect(() =>
      journeyRepo.unpinJourneyEvent(handle.db, {
        canvasId,
        journeyId,
        eventId: eventIds[0],
        ...casOf(snapshot),
        expectedIsPositionManual: false,
        now: UNPIN_NOW
      })
    ).toThrow(/STALE_RECORD/)
    expect(currentEvent(eventIds[0])).toEqual(snapshot)
  })

  it('单 Event Unpin：坐标 CAS 不匹配 → STALE_RECORD 且零写入', () => {
    setManual(eventIds[0], true)
    const snapshot = currentEvent(eventIds[0])
    expect(() =>
      journeyRepo.unpinJourneyEvent(handle.db, {
        canvasId,
        journeyId,
        eventId: eventIds[0],
        ...casOf(snapshot),
        expectedPositionX: snapshot.positionX + 1,
        now: UNPIN_NOW
      })
    ).toThrow(/STALE_RECORD/)
    expect(currentEvent(eventIds[0])).toEqual(snapshot)
  })

  it('单 Event Unpin：updated_at CAS 不匹配 → STALE_RECORD 且零写入', () => {
    setManual(eventIds[0], true)
    const snapshot = currentEvent(eventIds[0])
    expect(() =>
      journeyRepo.unpinJourneyEvent(handle.db, {
        canvasId,
        journeyId,
        eventId: eventIds[0],
        ...casOf(snapshot),
        expectedUpdatedAt: snapshot.updatedAt + 1,
        now: UNPIN_NOW
      })
    ).toThrow(/STALE_RECORD/)
    expect(currentEvent(eventIds[0])).toEqual(snapshot)
  })

  it('单 Event Unpin：事件本就未固定（expected=false）→ changed:false 幂等，零写入', () => {
    const snapshot = currentEvent(eventIds[0])
    const result = journeyRepo.unpinJourneyEvent(handle.db, {
      canvasId,
      journeyId,
      eventId: eventIds[0],
      ...casOf(snapshot),
      now: UNPIN_NOW
    })
    expect(result).toEqual({
      changed: false,
      before: snapshot,
      after: snapshot,
      // Batch 6.3.1：Repository 结果新增事务内权威指纹（无变化时即当前状态指纹）。
      occupiedFingerprint: canvasRepo.canvasArrangeOccupiedFingerprint(handle.db, canvasId, [])
    })
    expect(currentEvent(eventIds[0])).toEqual(snapshot)
    expect(currentEvent(eventIds[0]).updatedAt).toBe(snapshot.updatedAt)
  })

  it('单 Event Unpin：Event 不属于目标 Journey / 跨 Canvas / 已删除 → 返回 null 且零写入', () => {
    // 1) Event 属于同 Canvas 上的另一个 Journey
    const otherJourneyId = randomUUID()
    insertJourneyRow(otherJourneyId)
    const otherEventId = randomUUID()
    insertEventRow(otherEventId, otherJourneyId, 1)
    journeyRepo.placeJourney(handle.db, {
      canvasId,
      journeyId: otherJourneyId,
      group: { positionX: 3000, positionY: 3000, width: 200, height: 100 },
      nodes: [{ eventId: otherEventId, positionX: 3000, positionY: 3000, width: 200, height: 100 }],
      now: 2_000
    })
    handle.sqlite
      .prepare(
        `update canvas_journey_placements set is_position_manual = 1
         where canvas_id = ? and event_id = ?`
      )
      .run(canvasId, otherEventId)
    const otherBefore = handle.sqlite
      .prepare('select * from canvas_journey_placements where canvas_id = ? and event_id = ?')
      .get(canvasId, otherEventId)

    expect(
      journeyRepo.unpinJourneyEvent(handle.db, {
        canvasId,
        journeyId,
        eventId: otherEventId,
        expectedPositionX: 3000,
        expectedPositionY: 3000,
        expectedUpdatedAt: 2_000,
        expectedIsPositionManual: true,
        now: UNPIN_NOW
      })
    ).toBeNull()
    expect(
      handle.sqlite
        .prepare('select * from canvas_journey_placements where canvas_id = ? and event_id = ?')
        .get(canvasId, otherEventId)
    ).toEqual(otherBefore)

    // 2) 跨 Canvas：另一个 Canvas 上没有该 Journey 的摆位
    const otherCanvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '另一块画布').id
    setManual(eventIds[1], true)
    const pinnedTarget = currentEvent(eventIds[1])
    expect(
      journeyRepo.unpinJourneyEvent(handle.db, {
        canvasId: otherCanvasId,
        journeyId,
        eventId: eventIds[1],
        ...casOf(pinnedTarget),
        now: UNPIN_NOW
      })
    ).toBeNull()
    expect(currentEvent(eventIds[1])).toEqual(pinnedTarget)

    // 3) Event 已删除：FK 级联删除摆位行 → 定位不到，零写入
    setManual(eventIds[2], true)
    const beforeDeleted = currentEvent(eventIds[2])
    handle.db.delete(agentJourneyEvents).where(eq(agentJourneyEvents.id, eventIds[2])).run()
    expect(() => currentEvent(eventIds[2])).toThrow(/missing journey event placement/)
    expect(
      journeyRepo.unpinJourneyEvent(handle.db, {
        canvasId,
        journeyId,
        eventId: eventIds[2],
        ...casOf(beforeDeleted),
        now: UNPIN_NOW
      })
    ).toBeNull()
    // 其它行（pinnedTarget 所指事件）未被写入
    expect(currentEvent(eventIds[1])).toEqual(pinnedTarget)
  })

  it('单 Event Unpin：Event 已被转移到其他 Journey → STALE_RECORD 且零写入', () => {
    setManual(eventIds[0], true)
    const snapshot = currentEvent(eventIds[0])
    const otherJourneyId = randomUUID()
    insertJourneyRow(otherJourneyId)
    handle.db
      .update(agentJourneyEvents)
      .set({ journeyId: otherJourneyId })
      .where(eq(agentJourneyEvents.id, eventIds[0]))
      .run()

    expect(() =>
      journeyRepo.unpinJourneyEvent(handle.db, {
        canvasId,
        journeyId,
        eventId: eventIds[0],
        ...casOf(snapshot),
        now: UNPIN_NOW
      })
    ).toThrow(/STALE_RECORD/)
    expect(currentEvent(eventIds[0])).toEqual(snapshot)
  })

  it('单 Event Unpin 后派生的 groupAutoMovable 输入状态正确', () => {
    // Group=0，仅 E1 固定 → 派生为不可自动移动
    setManual(eventIds[1], true)
    expect(
      journeyRepo.isJourneyGroupAutoMovable(
        journeyRepo.getGroupPlacement(handle.db, canvasId, journeyId)!,
        journeyRepo.listEventPlacements(handle.db, canvasId, journeyId)
      )
    ).toBe(false)

    journeyRepo.unpinJourneyEvent(handle.db, {
      canvasId,
      journeyId,
      eventId: eventIds[1],
      ...casOf(currentEvent(eventIds[1])),
      now: UNPIN_NOW
    })
    expect(
      journeyRepo.isJourneyGroupAutoMovable(
        journeyRepo.getGroupPlacement(handle.db, canvasId, journeyId)!,
        journeyRepo.listEventPlacements(handle.db, canvasId, journeyId)
      )
    ).toBe(true)

    // Group 仍固定时，即使全部 Event 已解除固定，派生仍为不可自动移动
    setManual(null, true)
    expect(
      journeyRepo.isJourneyGroupAutoMovable(
        journeyRepo.getGroupPlacement(handle.db, canvasId, journeyId)!,
        journeyRepo.listEventPlacements(handle.db, canvasId, journeyId)
      )
    ).toBe(false)
  })

  it('整组 Unpin：Group 与全部 Event 统一解除固定，坐标 / 尺寸 / 折叠不变', () => {
    setAllManual(true)
    journeyRepo.setJourneyCollapsed(handle.db, {
      canvasId,
      journeyId,
      collapsed: true,
      now: 1_500
    })
    eventIds.forEach((id, index) => setRowUpdatedAt(id, 1_501 + index))
    const beforeGroup = currentGroup()
    const beforeEvents = sortedEventPlacements()

    const result = journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: UNPIN_NOW,
      ...expectedGroupAndEvents()
    })

    expect(result).not.toBeNull()
    expect(result!.changed).toBe(true)
    expect(result!.group).toEqual({
      before: beforeGroup,
      after: { ...beforeGroup, isPositionManual: false, updatedAt: UNPIN_NOW },
      changed: true
    })
    expect(result!.events).toEqual(
      beforeEvents.map((row) => ({
        before: row,
        after: { ...row, isPositionManual: false, updatedAt: UNPIN_NOW },
        changed: true
      }))
    )
    // DB 权威状态与返回值逐行一致
    expect(currentGroup()).toEqual(result!.group.after)
    expect(sortedEventPlacements()).toEqual(result!.events.map((entry) => entry.after))
    // 折叠状态保留
    expect(currentGroup().collapsed).toBe(true)
    // 所有行坐标 / 尺寸未变
    for (const row of [currentGroup(), ...sortedEventPlacements()]) {
      const original = [...beforeEvents, beforeGroup].find((item) => item.id === row.id)!
      expect(row.positionX).toBe(original.positionX)
      expect(row.positionY).toBe(original.positionY)
      expect(row.width).toBe(original.width)
      expect(row.height).toBe(original.height)
    }
  })

  it('整组 Unpin：部分固定（G=1,E0=1,E1=0,E2=1）→ 全部 0，before 准确保留混合原值', () => {
    setManual(null, true)
    setManual(eventIds[0], true)
    setManual(eventIds[1], false)
    setManual(eventIds[2], true)
    const beforeById = new Map(sortedEventPlacements().map((row) => [row.eventId!, row]))
    const freeBefore = beforeById.get(eventIds[1])!
    expect(freeBefore.isPositionManual).toBe(false)
    const expectedBeforeManual: Record<string, boolean> = {
      [eventIds[0]]: true,
      [eventIds[1]]: false,
      [eventIds[2]]: true
    }

    const result = journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: UNPIN_NOW,
      ...expectedGroupAndEvents()
    })!

    expect(result.changed).toBe(true)
    expect(result.group.before.isPositionManual).toBe(true)
    expect(result.group.after.isPositionManual).toBe(false)
    expect(result.group.changed).toBe(true)

    for (const entry of result.events) {
      const eventId = entry.before.eventId!
      expect(entry.before).toEqual(beforeById.get(eventId))
      expect(entry.before.isPositionManual).toBe(expectedBeforeManual[eventId])
      expect(entry.after.isPositionManual).toBe(false)
      expect(entry.changed).toBe(expectedBeforeManual[eventId])
      expect(entry.after.positionX).toBe(entry.before.positionX)
      expect(entry.after.positionY).toBe(entry.before.positionY)
      // 原本未固定的行零写入：updated_at 不推进
      expect(entry.after.updatedAt).toBe(
        entry.changed ? UNPIN_NOW : beforeById.get(eventId)!.updatedAt
      )
    }
    expect(currentGroup().isPositionManual).toBe(false)
    expect(currentGroup().updatedAt).toBe(UNPIN_NOW)
    for (const row of sortedEventPlacements()) expect(row.isPositionManual).toBe(false)
    // 原本未固定的行与调用前完全相等（含 updated_at）
    expect(currentEvent(eventIds[1])).toEqual(freeBefore)
  })

  it('整组 Unpin：Group 固定但 Event 全未固定；Group 未固定但存在固定 Event', () => {
    // A: G=1，E 全 0
    setManual(null, true)
    const a = journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: UNPIN_NOW,
      ...expectedGroupAndEvents()
    })!
    expect(a.changed).toBe(true)
    expect(a.group.changed).toBe(true)
    expect(a.group.before.isPositionManual).toBe(true)
    expect(a.group.after.isPositionManual).toBe(false)
    expect(a.events.every((entry) => entry.changed === false)).toBe(true)
    expect(a.events.every((entry) => entry.before.isPositionManual === false)).toBe(true)
    expect(currentGroup().isPositionManual).toBe(false)

    // B: G=0，E0=1
    setManual(eventIds[0], true)
    const beforeGroup = currentGroup()
    const b = journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: UNPIN_NOW + 10,
      ...expectedGroupAndEvents()
    })!
    expect(b.changed).toBe(true)
    expect(b.group.changed).toBe(false)
    expect(b.group.after).toEqual(beforeGroup)
    // 分组行未写入：updated_at 不推进
    expect(currentGroup().updatedAt).toBe(beforeGroup.updatedAt)
    const pinnedEntry = b.events.find((entry) => entry.before.eventId === eventIds[0])!
    expect(pinnedEntry.changed).toBe(true)
    expect(pinnedEntry.after.isPositionManual).toBe(false)
    expect(pinnedEntry.after.updatedAt).toBe(UNPIN_NOW + 10)
    expect(b.events.filter((entry) => entry.changed).length).toBe(1)
  })

  it('整组 Unpin：全部本就未固定 → changed:false，零 UPDATE（updated_at 不改）', () => {
    const beforeGroup = currentGroup()
    const beforeEvents = sortedEventPlacements()
    const beforeLog = changeLogCount()

    const result = journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: UNPIN_NOW,
      ...expectedGroupAndEvents()
    })!

    expect(result.changed).toBe(false)
    expect(result.group).toEqual({ before: beforeGroup, after: beforeGroup, changed: false })
    expect(result.events).toEqual(
      beforeEvents.map((row) => ({ before: row, after: row, changed: false }))
    )
    expect(currentGroup()).toEqual(beforeGroup)
    expect(sortedEventPlacements()).toEqual(beforeEvents)
    expect(changeLogCount()).toBe(beforeLog)
  })

  it('整组 Unpin：空 Journey（Group 存在、无 Event）安全处理', () => {
    const emptyJourneyId = randomUUID()
    insertJourneyRow(emptyJourneyId)
    journeyRepo.placeJourney(handle.db, {
      canvasId,
      journeyId: emptyJourneyId,
      group: { positionX: 5000, positionY: 5000, width: 300, height: 100 },
      nodes: [],
      now: 3_000
    })
    handle.sqlite
      .prepare(
        `update canvas_journey_placements set is_position_manual = 1
         where canvas_id = ? and journey_id = ? and event_id is null`
      )
      .run(canvasId, emptyJourneyId)
    const group = journeyRepo.getGroupPlacement(handle.db, canvasId, emptyJourneyId)!
    expect(group.isPositionManual).toBe(true)
    expect(journeyRepo.listEventPlacements(handle.db, canvasId, emptyJourneyId)).toEqual([])

    const first = journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId: emptyJourneyId,
      now: UNPIN_NOW,
      expectedGroup: casOf(group),
      expectedEvents: []
    })!
    expect(first.changed).toBe(true)
    expect(first.group.before.isPositionManual).toBe(true)
    expect(first.group.after.isPositionManual).toBe(false)
    expect(first.group.after.updatedAt).toBe(UNPIN_NOW)
    expect(first.events).toEqual([])
    expect(journeyRepo.listEventPlacements(handle.db, canvasId, emptyJourneyId)).toEqual([])

    // 再次调用：已无固定 → changed:false 零写入
    const afterGroup = journeyRepo.getGroupPlacement(handle.db, canvasId, emptyJourneyId)!
    const second = journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId: emptyJourneyId,
      now: UNPIN_NOW + 100,
      expectedGroup: casOf(afterGroup),
      expectedEvents: []
    })!
    expect(second.changed).toBe(false)
    expect(second.group.after).toEqual(afterGroup)
    expect(second.group.after.updatedAt).toBe(UNPIN_NOW)
  })

  it('整组 Unpin：成员集合新增 Event → STALE_RECORD 整体拒绝，零部分解除', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    const bundle = expectedGroupAndEvents()

    // 新增成员：建事件 + placeJourney 幂等补摆位行
    const newEventId = randomUUID()
    insertEventRow(newEventId, journeyId, 99)
    journeyRepo.placeJourney(handle.db, {
      canvasId,
      journeyId,
      group: { positionX: 1, positionY: 1, width: 1, height: 1 },
      nodes: [{ eventId: newEventId, positionX: 4242, positionY: 4242, width: 200, height: 100 }],
      now: 4_000
    })
    expect(currentEvent(newEventId).positionX).toBe(4242)

    expect(() =>
      journeyRepo.unpinJourney(handle.db, {
        canvasId,
        journeyId,
        now: UNPIN_NOW,
        ...bundle
      })
    ).toThrow(/STALE_RECORD/)

    // 原有行全部与调用前逐字段相等（未被部分解除）
    const afterById = new Map(rawRows().map((row) => [String(row.id), row]))
    for (const row of beforeRows) expect(afterById.get(String(row.id))).toEqual(row)
  })

  it('整组 Unpin：成员集合删除 Event → STALE_RECORD 整体拒绝，剩余行零解除', () => {
    setAllManual(true)
    const bundle = expectedGroupAndEvents()
    const removedEventId = eventIds[2]
    const beforeRows = rawRows()

    handle.db.delete(agentJourneyEvents).where(eq(agentJourneyEvents.id, removedEventId)).run()
    expect(() =>
      journeyRepo.unpinJourney(handle.db, {
        canvasId,
        journeyId,
        now: UNPIN_NOW,
        ...bundle
      })
    ).toThrow(/STALE_RECORD/)

    const afterById = new Map(rawRows().map((row) => [String(row.id), row]))
    for (const row of beforeRows.filter((item) => item.event_id !== removedEventId)) {
      expect(afterById.get(String(row.id))).toEqual(row)
    }
  })

  it('整组 Unpin：Event 已转移到其他 Journey → STALE_RECORD 整体拒绝', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    const bundle = expectedGroupAndEvents()
    const otherJourneyId = randomUUID()
    insertJourneyRow(otherJourneyId)
    handle.db
      .update(agentJourneyEvents)
      .set({ journeyId: otherJourneyId })
      .where(eq(agentJourneyEvents.id, eventIds[0]))
      .run()

    expect(() =>
      journeyRepo.unpinJourney(handle.db, {
        canvasId,
        journeyId,
        now: UNPIN_NOW,
        ...bundle
      })
    ).toThrow(/STALE_RECORD/)
    expect(rawRows()).toEqual(beforeRows)
  })

  it('整组 Unpin：任一 expected 快照不匹配（Group / Event 坐标 / updated_at / manual）→ STALE_RECORD 零写入', () => {
    setAllManual(true)
    const mutations: Array<{
      label: string
      mutate: (bundle: {
        expectedGroup: JourneyPlacementExpected
        expectedEvents: JourneyUnpinExpectedEvent[]
      }) => void
    }> = [
      {
        label: 'Group 坐标',
        mutate: (bundle) => {
          bundle.expectedGroup = {
            ...bundle.expectedGroup,
            expectedPositionX: bundle.expectedGroup.expectedPositionX + 1
          }
        }
      },
      {
        label: 'Group manual',
        mutate: (bundle) => {
          bundle.expectedGroup = { ...bundle.expectedGroup, expectedIsPositionManual: false }
        }
      },
      {
        label: 'Group updated_at',
        mutate: (bundle) => {
          bundle.expectedGroup = {
            ...bundle.expectedGroup,
            expectedUpdatedAt: bundle.expectedGroup.expectedUpdatedAt + 1
          }
        }
      },
      {
        label: 'Event 坐标',
        mutate: (bundle) => {
          bundle.expectedEvents[0] = {
            ...bundle.expectedEvents[0],
            expectedPositionY: bundle.expectedEvents[0].expectedPositionY + 1
          }
        }
      },
      {
        label: 'Event manual',
        mutate: (bundle) => {
          bundle.expectedEvents[1] = {
            ...bundle.expectedEvents[1],
            expectedIsPositionManual: false
          }
        }
      },
      {
        label: 'Event updated_at',
        mutate: (bundle) => {
          bundle.expectedEvents[2] = {
            ...bundle.expectedEvents[2],
            expectedUpdatedAt: bundle.expectedEvents[2].expectedUpdatedAt + 1
          }
        }
      }
    ]

    for (const { label, mutate } of mutations) {
      const before = rawRows()
      const bundle = expectedGroupAndEvents()
      mutate(bundle)
      expect(
        () =>
          journeyRepo.unpinJourney(handle.db, {
            canvasId,
            journeyId,
            now: UNPIN_NOW,
            ...bundle
          }),
        label
      ).toThrow(/STALE_RECORD/)
      expect(rawRows(), `${label} 零写入`).toEqual(before)
    }
  })

  it('整组 Unpin：Journey 不在目标 Canvas / 不存在目标 Journey → 返回 null 且零写入', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    const bundle = expectedGroupAndEvents()
    const otherCanvasId = canvasRepo.createCanvas(handle.db, handle.deviceId, '另一块画布').id

    expect(
      journeyRepo.unpinJourney(handle.db, {
        canvasId: otherCanvasId,
        journeyId,
        now: UNPIN_NOW,
        ...bundle
      })
    ).toBeNull()
    expect(
      journeyRepo.unpinJourney(handle.db, {
        canvasId,
        journeyId: randomUUID(),
        now: UNPIN_NOW,
        ...bundle
      })
    ).toBeNull()
    expect(rawRows()).toEqual(beforeRows)
  })

  it('整组 Unpin：expectedEvents 含重复 eventId → 拒绝且零写入', () => {
    setAllManual(true)
    const beforeRows = rawRows()
    const bundle = expectedGroupAndEvents()
    expect(() =>
      journeyRepo.unpinJourney(handle.db, {
        canvasId,
        journeyId,
        now: UNPIN_NOW,
        expectedGroup: bundle.expectedGroup,
        expectedEvents: [...bundle.expectedEvents, bundle.expectedEvents[0]]
      })
    ).toThrow(/duplicate eventId/)
    expect(rawRows()).toEqual(beforeRows)
  })

  it('整组 Unpin：expectedEvents 顺序不影响成员集合比较，返回按 eventId 稳定排序', () => {
    setAllManual(true)
    const bundle = expectedGroupAndEvents()
    const result = journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: UNPIN_NOW,
      expectedGroup: bundle.expectedGroup,
      expectedEvents: [...bundle.expectedEvents].reverse()
    })!
    expect(result.changed).toBe(true)
    const ids = result.events.map((entry) => entry.before.eventId!)
    expect(ids).toEqual([...ids].sort())
    expect(currentGroup().isPositionManual).toBe(false)
    for (const row of sortedEventPlacements()) expect(row.isPositionManual).toBe(false)
  })

  it('单 Event 与整组 Unpin 均不写 change_log、不 touch Canvas', () => {
    setAllManual(true)
    const logBefore = changeLogCount()
    const canvasBefore = handle.db
      .select()
      .from(canvases)
      .where(eq(canvases.id, canvasId))
      .get()!

    journeyRepo.unpinJourneyEvent(handle.db, {
      canvasId,
      journeyId,
      eventId: eventIds[0],
      ...casOf(currentEvent(eventIds[0])),
      now: UNPIN_NOW
    })
    journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: UNPIN_NOW + 1,
      ...expectedGroupAndEvents()
    })

    expect(changeLogCount()).toBe(logBefore)
    const canvasAfter = handle.db
      .select()
      .from(canvases)
      .where(eq(canvases.id, canvasId))
      .get()!
    expect(canvasAfter.updatedAt).toBe(canvasBefore.updatedAt)
    expect(currentGroup().isPositionManual).toBe(false)
    expect(currentEvent(eventIds[0]).isPositionManual).toBe(false)
    expect(currentEvent(eventIds[1]).isPositionManual).toBe(false)
    expect(currentEvent(eventIds[2]).isPositionManual).toBe(false)
  })

  it('整组 Unpin 后 groupAutoMovable 恢复，自动移动重新被允许且不重新固定', () => {
    setAllManual(true)
    journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: UNPIN_NOW,
      ...expectedGroupAndEvents()
    })
    const group = currentGroup()
    expect(
      journeyRepo.isJourneyGroupAutoMovable(
        group,
        journeyRepo.listEventPlacements(handle.db, canvasId, journeyId)
      )
    ).toBe(true)

    const moved = journeyRepo.moveJourneyGroup(handle.db, {
      canvasId,
      journeyId,
      positionX: group.positionX + 25,
      positionY: group.positionY + 15,
      now: UNPIN_NOW + 5,
      manual: false
    })
    expect(moved).not.toBeNull()
    expect(moved!.isPositionManual).toBe(false)
    expect(moved!.positionX).toBe(group.positionX + 25)
    expect(
      journeyRepo
        .listEventPlacements(handle.db, canvasId, journeyId)
        .every((row) => row.isPositionManual === false)
    ).toBe(true)
  })

  it('整组 Unpin 回滚：Group 更新后末位 Event 被并发篡改 → STALE_RECORD，全部行连同触发器修改一并回滚', () => {
    setAllManual(true)
    const lastEventId = [...eventIds].sort().at(-1)!
    const beforeRows = rawRows()
    handle.sqlite.exec(`
      create trigger bp_test_unpin_tamper
      after update on canvas_journey_placements
      when new.event_id is null
      begin
        update canvas_journey_placements
        set position_x = position_x + 5000
        where canvas_id = '${canvasId}' and event_id = '${lastEventId}';
      end;
    `)
    const bundle = expectedGroupAndEvents()

    expect(() =>
      journeyRepo.unpinJourney(handle.db, {
        canvasId,
        journeyId,
        now: UNPIN_NOW,
        ...bundle
      })
    ).toThrow(/STALE_RECORD/)

    // 所有行（含 Group 已执行的 UPDATE 与触发器对末位 Event 的坐标篡改）全部回到调用前
    expect(rawRows()).toEqual(beforeRows)
    expect(currentGroup().isPositionManual).toBe(true)
    expect(currentEvent(lastEventId).isPositionManual).toBe(true)
  })

  it('整组 Unpin 回滚：末位 Event 触发器 RAISE(ABORT) → 全部行原样，无部分解除 / 无 change_log', () => {
    setAllManual(true)
    const lastEventId = [...eventIds].sort().at(-1)!
    const beforeRows = rawRows()
    const canvasBefore = handle.db
      .select()
      .from(canvases)
      .where(eq(canvases.id, canvasId))
      .get()!
    const logBefore = changeLogCount()
    handle.sqlite.exec(`
      create trigger bp_test_unpin_abort
      after update on canvas_journey_placements
      when new.event_id = '${lastEventId}'
      begin
        select raise(abort, 'forced unpin failure');
      end;
    `)
    const bundle = expectedGroupAndEvents()

    expect(() =>
      journeyRepo.unpinJourney(handle.db, {
        canvasId,
        journeyId,
        now: UNPIN_NOW,
        ...bundle
      })
    ).toThrow(/forced unpin failure/)

    expect(rawRows()).toEqual(beforeRows)
    expect(changeLogCount()).toBe(logBefore)
    expect(
      handle.db
        .select()
        .from(canvases)
        .where(eq(canvases.id, canvasId))
        .get()!.updatedAt
    ).toBe(canvasBefore.updatedAt)
  })

  it('Unpin 后旧拖动路径兼容：moveJourneyEvent(manual:true) 可重新固定；无 manual 的旧 CAS 语义不变', () => {
    setAllManual(true)
    journeyRepo.unpinJourney(handle.db, {
      canvasId,
      journeyId,
      now: UNPIN_NOW,
      ...expectedGroupAndEvents()
    })

    const row = currentEvent(eventIds[0])
    const legacyCas = {
      expectedPositionX: row.positionX,
      expectedPositionY: row.positionY,
      expectedUpdatedAt: row.updatedAt
    }
    const moved = journeyRepo.moveJourneyEvent(handle.db, {
      canvasId,
      eventId: eventIds[0],
      positionX: row.positionX + 40,
      positionY: row.positionY + 30,
      now: UNPIN_NOW + 50,
      manual: true,
      expected: legacyCas
    })
    expect(moved).not.toBeNull()
    expect(moved!.isPositionManual).toBe(true)
    expect(moved!.positionX).toBe(row.positionX + 40)

    // 基于旧快照的 Unpin 必须 STALE（updated_at 已变）
    expect(() =>
      journeyRepo.unpinJourneyEvent(handle.db, {
        canvasId,
        journeyId,
        eventId: eventIds[0],
        expectedPositionX: row.positionX,
        expectedPositionY: row.positionY,
        expectedUpdatedAt: row.updatedAt,
        expectedIsPositionManual: false,
        now: UNPIN_NOW + 60
      })
    ).toThrow(/STALE_RECORD/)

    // 重新固定后的当前快照可再次解除
    const repinned = currentEvent(eventIds[0])
    const result = journeyRepo.unpinJourneyEvent(handle.db, {
      canvasId,
      journeyId,
      eventId: eventIds[0],
      ...casOf(repinned),
      now: UNPIN_NOW + 70
    })
    expect(result?.changed).toBe(true)
    expect(currentEvent(eventIds[0]).isPositionManual).toBe(false)
  })
})
