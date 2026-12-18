import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RecordDraft } from '@shared/contracts'
import { openDatabase, type Db, type DatabaseHandle } from '../../src/main/database/client'
import { migrate, migrations } from '../../src/main/database/migrations'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import * as recordsRepo from '../../src/main/database/repositories/records'
import * as relations from '../../src/main/database/repositories/record-relations'
import { RecordRelationError } from '../../src/main/database/repositories/record-relations'

/**
 * Knowledge Network P0：Record Relation 的真实 SQLite 集成测试。
 *
 * 每个用例一个临时库；不 mock 数据库、不 mock 仓储。覆盖规格里的
 * DB-01~12（约束）、REPO-01~11（仓储）、MIG-01~07（旧库升级），
 * 以及 P1 的 P0-FIX-01（DB-13~16）与 P0-FIX-02（REPO-12）。
 */

const LATEST_MIGRATION_VERSION = migrations[migrations.length - 1].version

let dir = ''
let handle: DatabaseHandle
let db: Db
let recordA = ''
let recordB = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-record-relations-test-'))
  handle = openDatabase(join(dir, 'test.db'))
  db = handle.db
  recordA = makeRecord('record A')
  recordB = makeRecord('record B')
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function makeRecord(title: string): string {
  const draft: RecordDraft = {
    carrier: 'text',
    title,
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
    tagIds: []
  }
  return recordsRepo.createRecord(db, handle.deviceId, draft).id
}

function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source_record_id: recordA,
    target_record_id: recordB,
    relationship_type: 'produces',
    source: 'agent',
    reason: 'A produces B',
    ...overrides
  }
}

function expectValidationError(run: () => unknown): void {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(RecordRelationError)
    expect((error as RecordRelationError).code).toBe('VALIDATION_ERROR')
    return
  }
  throw new Error('expected a VALIDATION_ERROR')
}

function countRelations(): number {
  const row = handle.sqlite.prepare('select count(*) as n from record_relations').get() as { n: number }
  return row.n
}

// ================================================================
// 数据库约束
// ================================================================

describe('Record Relation 约束（DB）', () => {
  it('DB-01 创建合法的 A produces B', () => {
    const { relation, created } = relations.createRelation(db, input())

    expect(created).toBe(true)
    expect(relation.source_record_id).toBe(recordA)
    expect(relation.target_record_id).toBe(recordB)
    expect(relation.relationship_type).toBe('produces')
    expect(relation.status).toBe('proposed')
    expect(relation.source).toBe('agent')
    expect(relation.reason).toBe('A produces B')
    expect(relation.evidence).toBeNull()
    expect(relation.created_by_client_id).toBeNull()
    expect(relation.reviewed_at).toBeNull()
    expect(relation.created_at).toBeGreaterThan(0)
    expect(relation.updated_at).toBe(relation.created_at)
  })

  it('DB-02 自关联被拒绝', () => {
    expectValidationError(() =>
      relations.createRelation(db, input({ target_record_id: recordA }))
    )
    expect(countRelations()).toBe(0)
  })

  it('DB-03 关联不存在的 Record 被拒绝', () => {
    try {
      relations.createRelation(db, input({ target_record_id: crypto.randomUUID() }))
      throw new Error('expected NOT_FOUND')
    } catch (error) {
      expect(error).toBeInstanceOf(RecordRelationError)
      expect((error as RecordRelationError).code).toBe('NOT_FOUND')
    }
    expect(countRelations()).toBe(0)
  })

  it('DB-04 非法 relationship_type 被拒绝', () => {
    expectValidationError(() =>
      relations.createRelation(db, input({ relationship_type: 'depends_on' }))
    )
    expect(countRelations()).toBe(0)
  })

  it('DB-05 创建接口不接受任何 status 取值', () => {
    // P0-FIX-01 之后 status 不再是创建字段：连合法值也按未知字段拒绝。
    expectValidationError(() => relations.createRelation(db, input({ status: 'pending' })))
    expectValidationError(() => relations.createRelation(db, input({ status: 'proposed' })))
    expect(countRelations()).toBe(0)
  })

  it('DB-06 非法 source 被拒绝', () => {
    expectValidationError(() => relations.createRelation(db, input({ source: 'system' })))
    expect(countRelations()).toBe(0)
  })

  it('DB-07 reason 为空或纯空白被拒绝', () => {
    expectValidationError(() => relations.createRelation(db, input({ reason: '' })))
    expectValidationError(() => relations.createRelation(db, input({ reason: '   \n\t ' })))
    expect(countRelations()).toBe(0)
  })

  it('DB-08 重复创建相同有向关系不产生重复记录', () => {
    const first = relations.createRelation(db, input())
    const second = relations.createRelation(db, input({ reason: '重复请求' }))

    expect(second.created).toBe(false)
    expect(second.relation.id).toBe(first.relation.id)
    // 重复写入不覆盖已有内容。
    expect(second.relation.reason).toBe(first.relation.reason)
    expect(countRelations()).toBe(1)
  })

  it('DB-09 A produces B 与 B produces A 是两条关系', () => {
    const forward = relations.createRelation(db, input())
    const reverse = relations.createRelation(
      db,
      input({ source_record_id: recordB, target_record_id: recordA })
    )

    expect(reverse.created).toBe(true)
    expect(reverse.relation.id).not.toBe(forward.relation.id)
    expect(countRelations()).toBe(2)
    expect(
      relations.findRelationByPair(db, recordA, recordB, 'produces')?.id
    ).toBe(forward.relation.id)
    expect(
      relations.findRelationByPair(db, recordB, recordA, 'produces')?.id
    ).toBe(reverse.relation.id)
  })

  it('DB-10 A related_to B 与 B related_to A 只保留一条', () => {
    const first = relations.createRelation(db, input({ relationship_type: 'related_to' }))
    const second = relations.createRelation(
      db,
      input({ source_record_id: recordB, target_record_id: recordA, relationship_type: 'related_to' })
    )

    expect(second.created).toBe(false)
    expect(second.relation.id).toBe(first.relation.id)
    expect(countRelations()).toBe(1)
    const stored = relations.getRelation(db, first.relation.id)!
    expect([stored.source_record_id, stored.target_record_id].sort()).toEqual(
      [recordA, recordB].sort()
    )
  })

  it('DB-11 证据 JSON 格式非法被拒绝', () => {
    expectValidationError(() =>
      relations.createRelation(db, input({ evidence: 'not-an-array' }))
    )
    expectValidationError(() =>
      relations.createRelation(db, input({ evidence: [{ record_id: recordA, body: '整段正文' }] }))
    )
    expect(countRelations()).toBe(0)
  })

  it('DB-12 证据引用无效 Record ID 被拒绝', () => {
    const third = makeRecord('record C')
    expectValidationError(() =>
      relations.createRelation(
        db,
        input({
          evidence: [{ record_id: third, excerpt: 'not an endpoint' }]
        })
      )
    )
    expect(countRelations()).toBe(0)
  })

  it('DB-13 创建接口不接受 status=confirmed', () => {
    expectValidationError(() => relations.createRelation(db, input({ status: 'confirmed' })))
    expect(countRelations()).toBe(0)
  })

  it('DB-14 创建接口不接受 status=rejected', () => {
    expectValidationError(() => relations.createRelation(db, input({ status: 'rejected' })))
    expect(countRelations()).toBe(0)
  })

  it('DB-15 创建接口不接受 reviewed_at', () => {
    expectValidationError(() =>
      relations.createRelation(db, input({ reviewed_at: Date.now() }))
    )
    expect(countRelations()).toBe(0)
  })

  it('DB-16 普通创建一律 proposed 且 reviewed_at 为 null（agent / user 两种来源）', () => {
    const agentCreated = relations.createRelation(db, input())
    const userCreated = relations.createRelation(
      db,
      input({ relationship_type: 'supports', source: 'user' })
    )

    for (const created of [agentCreated, userCreated]) {
      expect(created.created).toBe(true)
      expect(created.relation.status).toBe('proposed')
      expect(created.relation.reviewed_at).toBeNull()
    }

    // 直接查库：写入路径不可能留下任何非 proposed 的行。
    const rows = handle.sqlite
      .prepare('select status, reviewed_at from record_relations')
      .all() as Array<{ status: string; reviewed_at: number | null }>
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.status === 'proposed' && row.reviewed_at === null)).toBe(true)
  })

  it('证据只引用两端时合法，读出为结构化数组', () => {
    const { relation } = relations.createRelation(
      db,
      input({
        evidence: [
          { record_id: recordA, field: 'note', excerpt: 'A 的片段' },
          { record_id: recordB, field: 'title' }
        ]
      })
    )

    expect(relation.evidence).toEqual([
      { record_id: recordA, field: 'note', excerpt: 'A 的片段' },
      { record_id: recordB, field: 'title' }
    ])
  })
})

// ================================================================
// Repository
// ================================================================

describe('Record Relation 仓储（REPO）', () => {
  it('REPO-01 按关系 ID 查询', () => {
    const { relation } = relations.createRelation(db, input())
    expect(relations.getRelation(db, relation.id)).toEqual(relation)
    expect(relations.getRelation(db, crypto.randomUUID())).toBeNull()
  })

  it('REPO-02 按 Record 查入向关系', () => {
    relations.createRelation(db, input())
    const incoming = relations.listRelationsForRecord(db, recordB, { direction: 'incoming' })

    expect(incoming).toHaveLength(1)
    expect(incoming[0].target_record_id).toBe(recordB)
    expect(relations.listRelationsForRecord(db, recordB, { direction: 'outgoing' })).toHaveLength(0)
  })

  it('REPO-03 按 Record 查出向关系', () => {
    relations.createRelation(db, input())
    const outgoing = relations.listRelationsForRecord(db, recordA, { direction: 'outgoing' })

    expect(outgoing).toHaveLength(1)
    expect(outgoing[0].source_record_id).toBe(recordA)
  })

  it('REPO-04 按状态筛选', () => {
    // 写入路径只能创建 proposed（P0-FIX-01），这里直接改库来验证**查询**筛选，
    // 状态推进本身由 P1 的审核状态机测试覆盖。
    const produced = relations.createRelation(db, input())
    relations.createRelation(db, input({ relationship_type: 'supports' }))
    handle.sqlite
      .prepare(`update record_relations set status = 'confirmed', reviewed_at = ? where id = ?`)
      .run(Date.now(), produced.relation.id)

    const confirmed = relations.listRelationsForRecord(db, recordA, { status: 'confirmed' })
    expect(confirmed).toHaveLength(1)
    expect(confirmed[0].relationship_type).toBe('produces')
    expect(relations.listRelationsForRecord(db, recordA, { status: 'proposed' })).toHaveLength(1)
    expect(relations.listRelationsByStatus(db, 'proposed')).toHaveLength(1)
    expect(relations.listRelationsByStatus(db, 'rejected')).toHaveLength(0)
  })

  it('REPO-05 按关系类型筛选', () => {
    relations.createRelation(db, input())
    relations.createRelation(db, input({ relationship_type: 'supports' }))

    const supports = relations.listRelationsForRecord(db, recordA, {
      relationshipType: 'supports'
    })
    expect(supports).toHaveLength(1)
    expect(supports[0].relationship_type).toBe('supports')
  })

  it('REPO-06 按两个 Record ID 查询关系', () => {
    relations.createRelation(db, input())
    relations.createRelation(
      db,
      input({ source_record_id: recordB, target_record_id: recordA })
    )
    const third = makeRecord('record C')
    relations.createRelation(db, input({ target_record_id: third, relationship_type: 'related_to' }))

    const between = relations.listRelationsBetween(db, [recordA, recordB])
    expect(between).toHaveLength(2)
    expect(between.every((item) => [recordA, recordB].includes(item.source_record_id))).toBe(true)
  })

  it('REPO-07 重复写入返回已有关系', () => {
    const first = relations.createRelation(db, input())
    const again = relations.createRelation(db, input())

    expect(again.created).toBe(false)
    expect(again.relation.id).toBe(first.relation.id)
    expect(again.relation).toEqual(first.relation)
  })

  it('REPO-08 并发创建相同关系不产生重复数据', async () => {
    const results = await Promise.all([
      Promise.resolve().then(() => relations.createRelation(db, input())),
      Promise.resolve().then(() => relations.createRelation(db, input())),
      Promise.resolve().then(() => relations.createRelation(db, input()))
    ])

    expect(results.filter((item) => item.created)).toHaveLength(1)
    expect(new Set(results.map((item) => item.relation.id)).size).toBe(1)
    expect(countRelations()).toBe(1)
  })

  it('REPO-09 删除 Canvas 不影响全局关系', () => {
    const canvas = canvasRepo.createCanvas(db, handle.deviceId, 'canvas')
    canvasRepo.addNode(db, handle.deviceId, canvas.id, recordA)
    const { relation } = relations.createRelation(db, input())

    canvasRepo.deleteCanvas(db, handle.deviceId, canvas.id)

    expect(relations.getRelation(db, relation.id)).not.toBeNull()
    expect(countRelations()).toBe(1)
  })

  it('REPO-10 删除 Canvas Node 不影响全局关系', () => {
    const canvas = canvasRepo.createCanvas(db, handle.deviceId, 'canvas')
    const node = canvasRepo.addNode(db, handle.deviceId, canvas.id, recordA)
    const { relation } = relations.createRelation(db, input())

    canvasRepo.removeNode(db, handle.deviceId, node.id)

    expect(relations.getRelation(db, relation.id)).not.toBeNull()
    expect(countRelations()).toBe(1)
  })

  it('REPO-11 Record 删除后关系随物理删除级联清理', () => {
    relations.createRelation(db, input())
    expect(countRelations()).toBe(1)

    recordsRepo.deleteRecord(db, handle.deviceId, recordA)

    expect(countRelations()).toBe(0)
    expect(relations.listRelationsForRecord(db, recordB)).toHaveLength(0)
  })

  it('REPO-12 对称关系在 incoming / outgoing / both 三向都可见且不重复', () => {
    const { relation } = relations.createRelation(
      db,
      input({ relationship_type: 'related_to' })
    )

    for (const recordID of [recordA, recordB]) {
      for (const direction of ['incoming', 'outgoing', 'both'] as const) {
        const rows = relations.listRelationsForRecord(db, recordID, { direction })
        expect(rows.map((row) => row.id)).toEqual([relation.id])
      }
    }

    // 有向关系语义不变：A produces B 只出现在 A 的 outgoing / B 的 incoming。
    relations.createRelation(db, input())
    expect(
      relations
        .listRelationsForRecord(db, recordB, { direction: 'outgoing' })
        .map((row) => row.relationship_type)
    ).toEqual(['related_to'])
    expect(
      relations
        .listRelationsForRecord(db, recordB, { direction: 'incoming' })
        .map((row) => row.relationship_type)
        .sort()
    ).toEqual(['produces', 'related_to'])
  })

  it('查询数量超上限被拒绝，避免无边界读取', () => {
    expectValidationError(() => relations.listRelationsForRecord(db, recordA, { limit: 500 }))
  })
})

// ================================================================
// Migration
// ================================================================

function openAtVersion(file: string, version: number): Database.Database {
  const sqlite = new Database(file)
  sqlite.pragma('foreign_keys = ON')
  for (const migration of migrations) {
    if (migration.version > version) break
    sqlite.exec('BEGIN')
    sqlite.exec(migration.sql)
    sqlite.pragma(`user_version = ${migration.version}`)
    sqlite.exec('COMMIT')
  }
  return sqlite
}

function tableExists(sqlite: Database.Database, name: string): boolean {
  const row = sqlite
    .prepare(`select name from sqlite_master where type='table' and name = ?`)
    .get(name) as { name: string } | undefined
  return Boolean(row)
}

function indexExists(sqlite: Database.Database, name: string): boolean {
  const row = sqlite
    .prepare(`select name from sqlite_master where type='index' and name = ?`)
    .get(name) as { name: string } | undefined
  return Boolean(row)
}

describe('Migration 21：record-relations', () => {
  it('MIG-01 从 v20 旧库升级成功，user_version 到达最新', () => {
    const file = join(dir, 'migrate21.db')
    const sqlite = openAtVersion(file, 20)
    expect(sqlite.pragma('user_version', { simple: true })).toBe(20)
    expect(tableExists(sqlite, 'record_relations')).toBe(false)

    migrate(sqlite)

    expect(sqlite.pragma('user_version', { simple: true })).toBe(LATEST_MIGRATION_VERSION)
    expect(tableExists(sqlite, 'record_relations')).toBe(true)
    sqlite.close()
  })

  it('MIG-02~05 升级后旧 Records / Canvas / Canvas Edges / Journey 数据不丢', () => {
    const file = join(dir, 'migrate21-legacy.db')
    const sqlite = openAtVersion(file, 20)
    const now = 1_735_689_600_000
    const client = 'client-aaaaaaaa-0000-4000-8000-0000000000e1'
    const journeyId = 'dddddddd-0000-4000-8000-000000000021'
    const eventId = 'eeeeeeee-0000-4000-8000-000000000021'

    sqlite
      .prepare(`insert into records (id, carrier, title, created_at, updated_at) values (?,?,?,?,?)`)
      .run(recordA, 'text', 'A', now, now)
    sqlite
      .prepare(`insert into records (id, carrier, title, created_at, updated_at) values (?,?,?,?,?)`)
      .run(recordB, 'text', 'B', now, now)
    sqlite
      .prepare(`insert into canvases (id, name, created_at, updated_at) values (?,?,?,?)`)
      .run('cccccccc-0000-4000-8000-000000000021', 'legacy canvas', now, now)
    sqlite
      .prepare(
        `insert into canvas_nodes (id, canvas_id, record_id, created_at, updated_at) values (?,?,?,?,?)`
      )
      .run(
        '11111111-0000-4000-8000-000000000021',
        'cccccccc-0000-4000-8000-000000000021',
        recordA,
        now,
        now
      )
    sqlite
      .prepare(
        `insert into canvas_nodes (id, canvas_id, record_id, created_at, updated_at) values (?,?,?,?,?)`
      )
      .run(
        '11111111-0000-4000-8000-000000000022',
        'cccccccc-0000-4000-8000-000000000021',
        recordB,
        now,
        now
      )
    sqlite
      .prepare(
        `insert into canvas_edges (id, canvas_id, from_node_id, to_node_id, created_at, updated_at)
         values (?,?,?,?,?,?)`
      )
      .run(
        '22222222-0000-4000-8000-000000000021',
        'cccccccc-0000-4000-8000-000000000021',
        '11111111-0000-4000-8000-000000000021',
        '11111111-0000-4000-8000-000000000022',
        now,
        now
      )
    sqlite
      .prepare(
        `insert into agent_journeys (id, title, source_client_id, created_at, updated_at)
         values (?,?,?,?,?)`
      )
      .run(journeyId, 'legacy journey', client, now, now)
    sqlite
      .prepare(
        `insert into agent_journey_events
           (id, journey_id, sequence, event_type, title, source_client_id, idempotency_key, occurred_at, received_at, updated_at)
         values (?,?,?,?,?,?,?,?,?,?)`
      )
      .run(eventId, journeyId, 1, 'observation', 'event', client, 'idem-21', now, now, now)
    sqlite
      .prepare(
        `insert into journey_record_links
           (id, journey_id, event_id, record_id, relationship_type, created_at, updated_at)
         values (?,?,?,?,?,?,?)`
      )
      .run(
        '33333333-0000-4000-8000-000000000021',
        journeyId,
        eventId,
        recordA,
        'references',
        now,
        now
      )

    migrate(sqlite)

    const count = (table: string): number =>
      Number((sqlite.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n)
    expect(count('records')).toBe(2)
    expect(count('canvases')).toBe(1)
    expect(count('canvas_nodes')).toBe(2)
    expect(count('canvas_edges')).toBe(1)
    expect(count('agent_journeys')).toBe(1)
    expect(count('agent_journey_events')).toBe(1)
    expect(count('journey_record_links')).toBe(1)
    // 旧画布边不被转换成全局关系。
    expect(count('record_relations')).toBe(0)
    sqlite.close()
  })

  it('MIG-06 新表、索引、外键与约束均正确', () => {
    const file = join(dir, 'migrate21-constraints.db')
    const sqlite = openAtVersion(file, 20)
    migrate(sqlite)

    expect(tableExists(sqlite, 'record_relations')).toBe(true)
    for (const index of [
      'record_relations_source_idx',
      'record_relations_target_idx',
      'record_relations_status_idx',
      'record_relations_pair_type_uidx'
    ]) {
      expect(indexExists(sqlite, index)).toBe(true)
    }

    const foreignKeys = sqlite
      .pragma('foreign_key_list(record_relations)') as Array<{
      table: string
      from: string
      on_delete: string
    }>
    expect(foreignKeys).toHaveLength(2)
    expect(foreignKeys.every((fk) => fk.table === 'records' && fk.on_delete === 'CASCADE')).toBe(
      true
    )

    const now = 1_735_689_600_000
    sqlite
      .prepare(`insert into records (id, carrier, created_at, updated_at) values (?,?,?,?)`)
      .run(recordA, 'text', now, now)
    sqlite
      .prepare(`insert into records (id, carrier, created_at, updated_at) values (?,?,?,?)`)
      .run(recordB, 'text', now, now)

    const insert = sqlite.prepare(
      `insert into record_relations
         (id, source_record_id, target_record_id, relationship_type, status, source, reason, created_at, updated_at)
       values (?,?,?,?,?,?,?,?,?)`
    )

    // 合法行可写入。
    insert.run(crypto.randomUUID(), recordA, recordB, 'produces', 'proposed', 'agent', 'ok', now, now)

    // 自关联
    expect(() =>
      insert.run(crypto.randomUUID(), recordA, recordA, 'produces', 'proposed', 'agent', 'ok', now, now)
    ).toThrow()
    // 非法类型
    expect(() =>
      insert.run(crypto.randomUUID(), recordA, recordB, 'depends_on', 'proposed', 'agent', 'ok', now, now)
    ).toThrow()
    // 非法状态
    expect(() =>
      insert.run(crypto.randomUUID(), recordA, recordB, 'produces', 'pending', 'agent', 'ok', now, now)
    ).toThrow()
    // 非法来源
    expect(() =>
      insert.run(crypto.randomUUID(), recordA, recordB, 'produces', 'proposed', 'system', 'ok', now, now)
    ).toThrow()
    // 空白原因（空格 / 制表 / 换行都算空白）
    expect(() =>
      insert.run(
        crypto.randomUUID(),
        recordA,
        recordB,
        'produces',
        'proposed',
        'agent',
        ' \t\n ',
        now,
        now
      )
    ).toThrow()
    // 端点 + 类型唯一
    expect(() =>
      insert.run(crypto.randomUUID(), recordA, recordB, 'produces', 'confirmed', 'user', 'dup', now, now)
    ).toThrow()
    // 证据必须是合法 JSON（数据库层兜底，仓储层还会约束数组形状）
    expect(() =>
      sqlite
        .prepare(
          `insert into record_relations
             (id, source_record_id, target_record_id, relationship_type, status, source, reason, evidence_json, created_at, updated_at)
           values (?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          crypto.randomUUID(),
          recordA,
          recordB,
          'supports',
          'proposed',
          'agent',
          'bad evidence',
          'not-json',
          now,
          now
        )
    ).toThrow()
    // 外键：不存在的记录
    expect(() =>
      insert.run(
        crypto.randomUUID(),
        recordA,
        crypto.randomUUID(),
        'produces',
        'proposed',
        'agent',
        'orphan',
        now,
        now
      )
    ).toThrow()

    sqlite.close()
  })

  it('MIG-07 迁移幂等，版本号连续且不重复（既有迁移测试由全量套件覆盖）', () => {
    const file = join(dir, 'migrate21-idempotent.db')
    const sqlite = openAtVersion(file, 20)
    migrate(sqlite)
    migrate(sqlite)
    expect(sqlite.pragma('user_version', { simple: true })).toBe(LATEST_MIGRATION_VERSION)

    expect(migrations.map((item) => item.version)).toEqual(
      Array.from({ length: LATEST_MIGRATION_VERSION }, (_, index) => index + 1)
    )
    sqlite.close()
  })

  it('MIG-08 从当前 test 的 v25 库升级到 v26（record-relations），顺序不改', () => {
    // 版本 25 是整合前 test 的最高版本（mcp-ack-outbox）；本迁移必须接在其后为 26。
    expect(migrations.find((m) => m.version === 25)?.name).toBe('mcp-ack-outbox')
    expect(migrations.find((m) => m.version === 26)?.name).toBe('record-relations')

    const file = join(dir, 'migrate25-to-26.db')
    const sqlite = openAtVersion(file, 25)
    expect(sqlite.pragma('user_version', { simple: true })).toBe(25)
    expect(tableExists(sqlite, 'record_relations')).toBe(false)
    expect(tableExists(sqlite, 'mcp_write_operations')).toBe(true)
    expect(tableExists(sqlite, 'mcp_ack_outbox')).toBe(true)

    migrate(sqlite)

    expect(sqlite.pragma('user_version', { simple: true })).toBe(26)
    expect(tableExists(sqlite, 'record_relations')).toBe(true)
    sqlite.close()
  })

  it('MIG-09 v25→v26 升级后 Remote Write 数据不丢失', () => {
    const file = join(dir, 'migrate25-remote-write.db')
    const sqlite = openAtVersion(file, 25)
    const now = 1_735_689_600_000
    const proposalId = 'proposal-keep-0001'

    // v25 时这些列都已在（migration 21-24 累加），写入一条真实提案
    sqlite
      .prepare(
        `insert into mcp_write_operations
           (proposal_id, grant_id, client_id, tool_name, params_digest, status,
            last_error_code, invalidation_reason, result_kind, created_at, updated_at)
         values (?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(proposalId, 'grant-1', 'client-1', 'create_record', 'digest-abc', 'succeeded',
        null, null, 'created', now, now)

    migrate(sqlite)

    const row = sqlite
      .prepare('select proposal_id, status, result_kind, params_digest from mcp_write_operations where proposal_id = ?')
      .get(proposalId) as { proposal_id: string; status: string; result_kind: string; params_digest: string } | undefined
    expect(row, 'Remote Write 提案必须在迁移后仍存在').toBeDefined()
    expect(row!.status).toBe('succeeded')
    expect(row!.result_kind).toBe('created')
    expect(row!.params_digest).toBe('digest-abc')
    expect(sqlite.pragma('user_version', { simple: true })).toBe(26)
    sqlite.close()
  })
})
