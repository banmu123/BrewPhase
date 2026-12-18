import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CoffeeLogDraft } from '@shared/contracts'
import { openDatabase, type DatabaseHandle, type Db } from '../../src/main/database/client'
import { migrate, migrations } from '../../src/main/database/migrations'
import { coffeeLogs } from '../../src/main/database/schema'
import {
  digestParams,
  lookupIdempotency,
  recordIdempotency
} from '../../src/main/database/repositories/mcp-idempotency'
import {
  approveProposal,
  claimForExecution,
  createProposal,
  expireProposal,
  getProposal,
  listInterruptedProposals,
  markSucceeded,
  rejectProposal
} from '../../src/main/database/repositories/mcp-write-operations'
import {
  recoverInterruptedWriteOperations,
  runClaimedWriteOperation
} from '../../src/main/application/mcp-tools/write-operation-runner'
import { CoffeeLogService } from '../../src/main/application/coffee/coffee-log-service'

/**
 * Remote 写入提案（L2 持久幂等）的**真实 SQLite** 集成测试。
 *
 * 每个用例一个临时库，不触碰任何用户数据。这里刻意不用 Mock：要证明的是
 * 「条件 UPDATE 的 changes 真的是并发判据」「事务回滚真的会带走业务写入」
 * 这类数据库层行为，Mock 只能证明代码调了自己。
 */
// 最新版本随迁移推进（现为 26：record-relations）；断言"升级到最新"必须动态取值。
const LATEST_VERSION = migrations[migrations.length - 1].version

let dir: string
let handle: DatabaseHandle

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-mcp-write-ops-'))
  handle = openDatabase(join(dir, 'test.db'))
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function countOps(): number {
  return (handle.sqlite.prepare('select count(*) as n from mcp_write_operations').get() as {
    n: number
  }).n
}

function countCoffeeLogs(): number {
  return (handle.sqlite.prepare('select count(*) as n from coffee_logs').get() as { n: number }).n
}

const draft: CoffeeLogDraft = {
  name: '埃塞俄比亚 手冲',
  drinkType: 'pourOver',
  placeName: '测试店',
  tastedAt: 1_735_689_600_000,
  flavorNotes: '花香',
  notes: '事务测试',
  imagePath: null
}

const baseProposal = {
  grantId: 'grant-1',
  clientId: 'client-1',
  toolName: 'create_record',
  paramsDigest: digestParams({ title: 'R2K14' })
}

describe('Migration 021：mcp_write_operations', () => {
  it('空库升级并建出表与索引（升级到当前最新版本）', () => {
    const version = handle.sqlite.pragma('user_version', { simple: true }) as number
    expect(version).toBe(LATEST_VERSION)

    const table = handle.sqlite
      .prepare("select name from sqlite_master where type='table' and name='mcp_write_operations'")
      .get()
    expect(table).toBeTruthy()

    const indexes = (
      handle.sqlite
        .prepare("select name from sqlite_master where type='index' and tbl_name='mcp_write_operations'")
        .all() as { name: string }[]
    ).map((row) => row.name)
    expect(indexes).toContain('mcp_write_ops_window_idx')
    expect(indexes).toContain('mcp_write_ops_status_idx')
  })

  it('已有库（user_version=20）顺序补跑到最新版本，可重复执行', () => {
    const file = join(dir, 'legacy.db')
    const raw = new Database(file)
    raw.pragma('user_version = 20')
    expect(
      raw.prepare("select name from sqlite_master where name='mcp_write_operations'").get()
    ).toBeUndefined()

    migrate(raw)
    expect(raw.pragma('user_version', { simple: true })).toBe(LATEST_VERSION)
    expect(
      raw.prepare("select name from sqlite_master where name='mcp_write_operations'").get()
    ).toBeTruthy()
    // 22 的新列也必须由顺序迁移建出（旧库升级兼容性）。
    expect(
      (raw.prepare('pragma table_info(mcp_write_operations)').all() as { name: string }[]).some(
        (column) => column.name === 'last_error_code'
      )
    ).toBe(true)

    // 23/24 的新列也必须由顺序迁移建出（旧库一路升到最新）。
    const columns = (raw.prepare('pragma table_info(mcp_write_operations)').all() as { name: string }[]).map(
      (column) => column.name
    )
    expect(columns).toContain('invalidation_reason')
    expect(columns).toContain('result_kind')

    // 25 的新表也必须由顺序迁移建出（升级到最新库）。
    expect(
      raw.prepare("select name from sqlite_master where name='mcp_ack_outbox'").get()
    ).toBeTruthy()

    // 重复启动：不应抛错，也不应改版本。
    expect(() => migrate(raw)).not.toThrow()
    expect(raw.pragma('user_version', { simple: true })).toBe(LATEST_VERSION)
    raw.close()
  })

  it('status 只接受枚举值（CHECK 约束在 SQL 层拦截）', () => {
    expect(() =>
      handle.sqlite
        .prepare(
          `insert into mcp_write_operations
             (proposal_id, grant_id, client_id, tool_name, params_digest, status, created_at, updated_at)
           values ('p-bad','g','c','create_record','d','done',1,1)`
        )
        .run()
    ).toThrow(/CHECK/i)
  })
})

describe('提案身份与状态机', () => {
  it('proposal_id 重复插入由主键拒绝（不是应用层判重）', () => {
    createProposal(handle.db, { proposalId: 'p-dup', ...baseProposal })
    expect(() => createProposal(handle.db, { proposalId: 'p-dup', ...baseProposal })).toThrow(
      /PRIMARY KEY|UNIQUE/i
    )
    expect(countOps()).toBe(1)
  })

  it('合法流转：pending → approved → executing → succeeded', () => {
    createProposal(handle.db, { proposalId: 'p1', ...baseProposal })
    expect(approveProposal(handle.db, 'p1')).toBe(true)
    expect(claimForExecution(handle.db, 'p1')).toBe(true)
    expect(
      markSucceeded(handle.db, 'p1', {
        entityType: 'record',
        entityId: 'rec-1',
        resultDigest: digestParams({ ok: true })
      })
    ).toBe(true)

    const row = getProposal(handle.db, 'p1')!
    expect(row.status).toBe('succeeded')
    expect(row.entityId).toBe('rec-1')
    expect(row.expiresAt).toBeNull()
  })

  it('非法流转一律 changes=0，且不产生副作用', () => {
    createProposal(handle.db, { proposalId: 'p2', ...baseProposal })

    // 未经确认不能直接抢占、不能直接成功
    expect(claimForExecution(handle.db, 'p2')).toBe(false)
    expect(
      markSucceeded(handle.db, 'p2', { entityType: null, entityId: null, resultDigest: null })
    ).toBe(false)
    // 未确认的提案不能被「拒绝后再批准」
    expect(rejectProposal(handle.db, 'p2')).toBe(true)
    expect(approveProposal(handle.db, 'p2')).toBe(false)
    expect(getProposal(handle.db, 'p2')!.status).toBe('rejected')
  })

  it('重复确认只生效一次（changes 判据）', () => {
    createProposal(handle.db, { proposalId: 'p3', ...baseProposal })
    expect(approveProposal(handle.db, 'p3')).toBe(true)
    expect(approveProposal(handle.db, 'p3')).toBe(false)
    expect(claimForExecution(handle.db, 'p3')).toBe(true)
    expect(claimForExecution(handle.db, 'p3')).toBe(false)
  })
})

describe('事务编排（BEGIN IMMEDIATE）', () => {
  it('抢占失败时绝不执行 Application Service', () => {
    createProposal(handle.db, { proposalId: 'p-no-approve', ...baseProposal })
    let executed = 0

    const outcome = runClaimedWriteOperation(
      handle.db,
      { proposalId: 'p-no-approve', ...baseProposal },
      () => {
        executed += 1
        return { entityType: 'coffeeLog', entityId: 'x', data: { ok: true } }
      }
    )

    expect(outcome.kind).toBe('not_claimable')
    if (outcome.kind === 'not_claimable') expect(outcome.reason).toBe('terminated')
    expect(executed).toBe(0)
    expect(countCoffeeLogs()).toBe(0)
  })

  it('参数摘要不一致时拒绝执行', () => {
    createProposal(handle.db, { proposalId: 'p-digest', status: 'approved', ...baseProposal })
    let executed = 0
    const outcome = runClaimedWriteOperation(
      handle.db,
      { proposalId: 'p-digest', ...baseProposal, paramsDigest: digestParams({ title: 'other' }) },
      () => {
        executed += 1
        return { entityType: null, entityId: null, data: null }
      }
    )
    expect(outcome.kind).toBe('not_claimable')
    if (outcome.kind === 'not_claimable') expect(outcome.reason).toBe('params_mismatch')
    expect(executed).toBe(0)
  })

  it('业务写入与 operation 成功状态一起提交', () => {
    createProposal(handle.db, { proposalId: 'p-ok', status: 'approved', ...baseProposal })

    const outcome = runClaimedWriteOperation(
      handle.db,
      { proposalId: 'p-ok', ...baseProposal },
      (scoped) => {
        const log = new CoffeeLogService(scoped, handle.deviceId).create(draft)
        return { entityType: 'coffeeLog', entityId: log.id, data: log }
      }
    )

    expect(outcome.kind).toBe('executed')
    expect(countCoffeeLogs()).toBe(1)
    const row = getProposal(handle.db, 'p-ok')!
    expect(row.status).toBe('succeeded')
    expect(row.entityType).toBe('coffeeLog')
    expect(row.resultDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(countOps()).toBe(1)
  })

  it('Application Service 抛错时业务写入与 operation 一起回滚（提案退回 approved 可重试）', () => {
    createProposal(handle.db, { proposalId: 'p-boom', status: 'approved', ...baseProposal })

    expect(() =>
      runClaimedWriteOperation(handle.db, { proposalId: 'p-boom', ...baseProposal }, (scoped) => {
        new CoffeeLogService(scoped, handle.deviceId).create(draft)
        throw new Error('boom')
      })
    ).toThrow('boom')

    // 业务表没有半条数据，状态也没停在 executing——这正是「同事务」的意义。
    expect(countCoffeeLogs()).toBe(0)
    expect(getProposal(handle.db, 'p-boom')!.status).toBe('approved')
  })

  it('提交后重复请求读取 succeeded（replayed），不再写业务数据', () => {
    createProposal(handle.db, { proposalId: 'p-repeat', status: 'approved', ...baseProposal })
    const first = runClaimedWriteOperation(
      handle.db,
      { proposalId: 'p-repeat', ...baseProposal },
      (scoped) => {
        const log = new CoffeeLogService(scoped, handle.deviceId).create(draft)
        return { entityType: 'coffeeLog', entityId: log.id, data: log }
      }
    )
    expect(first.kind).toBe('executed')

    let secondExecuted = 0
    const second = runClaimedWriteOperation(
      handle.db,
      { proposalId: 'p-repeat', ...baseProposal },
      () => {
        secondExecuted += 1
        return { entityType: null, entityId: null, data: null }
      }
    )

    expect(second.kind).toBe('replayed')
    if (second.kind === 'replayed') {
      expect(second.operation.entityId).toBe(
        first.kind === 'executed' ? first.result.entityId : null
      )
    }
    expect(secondExecuted).toBe(0)
    expect(countCoffeeLogs()).toBe(1)
  })

  it('嵌套事务降级为 SAVEPOINT：内层回滚不影响外层提交', () => {
    handle.db.transaction((tx) => {
      const scoped = tx as unknown as Db
      new CoffeeLogService(scoped, handle.deviceId).create({ ...draft, name: '外层' })
      expect(() =>
        handle.db.transaction(() => {
          new CoffeeLogService(handle.db, handle.deviceId).create({ ...draft, name: '内层' })
          throw new Error('inner boom')
        })
      ).toThrow('inner boom')
      new CoffeeLogService(scoped, handle.deviceId).create({ ...draft, name: '外层2' })
    })

    const names = (
      handle.sqlite.prepare('select name from coffee_logs order by name').all() as {
        name: string
      }[]
    ).map((row) => row.name)
    expect(names).toEqual(['外层', '外层2'])
  })

  it('外层回滚时内层写入一起消失', () => {
    expect(() =>
      handle.db.transaction((tx) => {
        const scoped = tx as unknown as Db
        scoped
          .insert(coffeeLogs)
          .values({
            id: 'outer-1',
            name: '外层',
            drinkType: '',
            placeName: '',
            tastedAt: 1,
            flavorNotes: '',
            notes: '',
            imagePath: null,
            createdAt: 1,
            updatedAt: 1
          })
          .run()
        handle.db.transaction(() => {
          new CoffeeLogService(handle.db, handle.deviceId).create({ ...draft, name: '内层' })
        })
        throw new Error('outer boom')
      })
    ).toThrow('outer boom')

    expect(countCoffeeLogs()).toBe(0)
  })

  it('同一条提案在两个连接上只有一个能抢到（跨连接可见性）', () => {
    createProposal(handle.db, { proposalId: 'p-cross', status: 'approved', ...baseProposal })
    const other = openDatabase(join(dir, 'test.db'))
    try {
      expect(claimForExecution(handle.db, 'p-cross')).toBe(true)
      // 另一条连接看到的是已提交的 executing，抢不到。
      expect(claimForExecution(other.db, 'p-cross')).toBe(false)
    } finally {
      other.close()
    }
  })

  it('BEGIN IMMEDIATE 持锁期间，另一连接写入按 busy_timeout 失败（不是静默成功）', () => {
    createProposal(handle.db, { proposalId: 'p-lock', status: 'approved', ...baseProposal })
    const other = openDatabase(join(dir, 'test.db'))
    other.sqlite.pragma('busy_timeout = 50')
    const claimSql =
      "update mcp_write_operations set status='executing' where proposal_id=? and status='approved'"

    try {
      handle.sqlite.exec('BEGIN IMMEDIATE')
      expect(handle.sqlite.prepare(claimSql).run('p-lock').changes).toBe(1)

      // 持锁期间第二个写入必须被挡住，而不是也「成功」。
      // better-sqlite3 把 SQLITE_BUSY 报成 "database is locked"。
      expect(() => other.sqlite.prepare(claimSql).run('p-lock')).toThrow(/locked|busy/i)

      handle.sqlite.exec('COMMIT')
      // 提交后它看到的是 executing，条件不满足 → 0 行。
      expect(other.sqlite.prepare(claimSql).run('p-lock').changes).toBe(0)
    } finally {
      if (handle.sqlite.inTransaction) handle.sqlite.exec('ROLLBACK')
      other.close()
    }
  })
})

describe('启动扫描与恢复', () => {
  it('只过期 pending_approval / approved；succeeded 不动；持久 executing 记为 outcome_unknown', () => {
    const past = Date.now() - 60_000
    createProposal(handle.db, {
      proposalId: 'p-pending',
      status: 'pending_approval',
      expiresAt: past,
      ...baseProposal
    })
    createProposal(handle.db, {
      proposalId: 'p-approved',
      status: 'approved',
      expiresAt: past,
      ...baseProposal
    })
    createProposal(handle.db, {
      proposalId: 'p-succeeded',
      status: 'succeeded',
      expiresAt: past,
      ...baseProposal
    })
    createProposal(handle.db, {
      proposalId: 'p-executing',
      status: 'executing',
      expiresAt: past,
      ...baseProposal
    })

    const report = recoverInterruptedWriteOperations(handle.db)

    expect(report.expired.sort()).toEqual(['p-approved', 'p-pending'])
    expect(report.outcomeUnknown).toEqual(['p-executing'])
    expect(getProposal(handle.db, 'p-pending')!.status).toBe('expired')
    expect(getProposal(handle.db, 'p-approved')!.status).toBe('expired')
    // 已成功的结果不能被时间推移抹掉。
    expect(getProposal(handle.db, 'p-succeeded')!.status).toBe('succeeded')
    expect(getProposal(handle.db, 'p-executing')!.status).toBe('outcome_unknown')
    expect(listInterruptedProposals(handle.db)).toHaveLength(0)
  })

  it('outcome_unknown 不会被自动重试（runner 直接拒绝）', () => {
    createProposal(handle.db, { proposalId: 'p-unknown', status: 'executing', ...baseProposal })
    recoverInterruptedWriteOperations(handle.db)

    let executed = 0
    const outcome = runClaimedWriteOperation(
      handle.db,
      { proposalId: 'p-unknown', ...baseProposal },
      () => {
        executed += 1
        return { entityType: null, entityId: null, data: null }
      }
    )
    expect(outcome.kind).toBe('not_claimable')
    if (outcome.kind === 'not_claimable') expect(outcome.reason).toBe('terminated')
    expect(executed).toBe(0)
  })

  it('未到期的提案不会被扫描动到', () => {
    createProposal(handle.db, {
      proposalId: 'p-fresh',
      status: 'pending_approval',
      expiresAt: Date.now() + 60_000,
      ...baseProposal
    })
    const report = recoverInterruptedWriteOperations(handle.db)
    expect(report.expired).toEqual([])
    expect(getProposal(handle.db, 'p-fresh')!.status).toBe('pending_approval')
  })

  it('expireProposal 不能把 succeeded 改成 expired', () => {
    createProposal(handle.db, { proposalId: 'p-done', status: 'succeeded', ...baseProposal })
    expect(expireProposal(handle.db, 'p-done')).toBe(false)
    expect(getProposal(handle.db, 'p-done')!.status).toBe('succeeded')
  })
})

describe('Local 幂等（mcp_idempotency）回归', () => {
  it('同 key 同摘要 → 读回同一条；同 key 异摘要 → 摘要可判出差异', () => {
    const key = 'local-key-1'
    recordIdempotency(handle.db, {
      clientId: 'local-client',
      key,
      requestDigest: digestParams({ title: 'A' }),
      toolName: 'create_record',
      entityType: 'record',
      entityId: 'rec-A'
    })

    const same = lookupIdempotency(handle.db, 'local-client', key)!
    expect(same.entityId).toBe('rec-A')
    expect(same.requestDigest).toBe(digestParams({ title: 'A' }))
    // 调用方据此判定 IDEMPOTENCY_KEY_REUSE（判定在 router / service，不在仓储）。
    expect(same.requestDigest).not.toBe(digestParams({ title: 'B' }))
  })

  it('同 key 异摘要重复写入不覆盖先到者', () => {
    const key = 'local-key-2'
    recordIdempotency(handle.db, {
      clientId: 'local-client',
      key,
      requestDigest: digestParams({ title: 'first' }),
      toolName: 'create_record',
      entityType: 'record',
      entityId: 'rec-first'
    })
    recordIdempotency(handle.db, {
      clientId: 'local-client',
      key,
      requestDigest: digestParams({ title: 'second' }),
      toolName: 'create_record',
      entityType: 'record',
      entityId: 'rec-second'
    })

    const row = lookupIdempotency(handle.db, 'local-client', key)!
    expect(row.entityId).toBe('rec-first')
  })

  it('跨工具同 key 能识别出工具不同', () => {
    const key = 'local-key-3'
    recordIdempotency(handle.db, {
      clientId: 'local-client',
      key,
      requestDigest: digestParams({ name: 'T' }),
      toolName: 'create_tag',
      entityType: 'tag',
      entityId: 'tag-1'
    })
    const row = lookupIdempotency(handle.db, 'local-client', key)!
    expect(row.toolName).toBe('create_tag')
    expect(row.toolName).not.toBe('create_record')
  })
})
