import { testLease } from '../helpers/execution-lease'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrate, migrations } from '../../src/main/database/migrations'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { RecordService } from '../../src/main/application/records/record-service'
import { RemoteWriteService, failureClassFor } from '../../src/main/application/remote-write/remote-write-service'
import type { ToolServices } from '../../src/main/application/mcp-tools/tool-services'

// 最新迁移版本随推进变化（现为 26：record-relations）；"升级到最新"断言动态取值。
const LATEST_VERSION = migrations[migrations.length - 1].version
import {
  createProposal,
  getProposal,
  markOutcomeUnknown,
  markSucceeded
} from '../../src/main/database/repositories/mcp-write-operations'
import { mcpWriteOperations, records } from '../../src/main/database/schema'
import { eq } from 'drizzle-orm'

let dir: string
let handle: DatabaseHandle

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-migration22-'))
  handle = openDatabase(join(dir, 'test.db'))
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function makeService(clock = { value: Date.now() }): RemoteWriteService {
  const events = new ApplicationEvents()
  const recordsService = new RecordService(handle.db, handle.deviceId, events, () => undefined)
  const services = {
    records: recordsService,
    coffee: null,
    canvas: null,
    workContexts: null,
    personalDirection: null,
    agentJourneys: null
  } as unknown as ToolServices
  return new RemoteWriteService(handle.db, handle.deviceId, events, services, {
    now: () => clock.value,
    grantGuard: () => ({ ok: true as const }),
    writePolicy: () => ({ known: true, enabled: true, epoch: 0, source: 'cloud' as const })
  })
}

describe('Migration 22（last_error_code）', () => {
  it('migrations 数组保留 21，22 是下一个合法编号', () => {
    expect(migrations.find((m) => m.version === 21)?.name).toBe('mcp-write-operations')
    expect(migrations.find((m) => m.version === 22)?.name).toBe(
      'mcp-write-operations-error-code'
    )
    expect(migrations.find((m) => m.version === 23)?.name).toBe(
      'mcp-write-operations-invalidation'
    )
    // P2-B2B-4.2：24 是下一个合法编号（结果类型）。
    expect(migrations.find((m) => m.version === 24)?.name).toBe('mcp-write-operations-result-kind')
    expect(migrations.at(-1)?.version).toBe(LATEST_VERSION)
  })

  it('空库升级：user_version 到最新版本且三列都存在、默认 NULL', () => {
    const raw = new Database(join(dir, 'empty.db'))
    migrate(raw)
    expect(raw.pragma('user_version', { simple: true })).toBe(LATEST_VERSION)
    const cols = raw.pragma('table_info(mcp_write_operations)') as Array<{ name: string }>
    expect(cols.some((c) => c.name === 'last_error_code')).toBe(true)
    expect(cols.some((c) => c.name === 'invalidation_reason')).toBe(true)
    expect(cols.some((c) => c.name === 'result_kind')).toBe(true)
    raw.close()
  })

  it('旧库（version 21 + 已有 operation）升级：旧行完整保留，新列 NULL', () => {
    const path = join(dir, 'legacy.db')
    const raw = new Database(path)
    // 只执行 1..21，模拟已经交付 P1 的旧库。
    for (const m of migrations.filter((migration) => migration.version <= 21)) {
      raw.exec(m.sql)
      raw.pragma(`user_version = ${m.version}`)
    }
    raw.prepare(
      `insert into mcp_write_operations
       (proposal_id, grant_id, client_id, tool_name, params_digest, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('op-legacy', 'grt_a', 'cli_a', 'create_record', 'digest-1', 'succeeded', 1000, 2000)
    migrate(raw)
    expect(raw.pragma('user_version', { simple: true })).toBe(LATEST_VERSION)
    const row = raw
      .prepare(
        'select proposal_id, status, last_error_code, invalidation_reason, result_kind from mcp_write_operations'
      )
      .get() as Record<string, unknown>
    expect(row.proposal_id).toBe('op-legacy')
    expect(row.status).toBe('succeeded')
    expect(row.last_error_code).toBeNull()
    expect(row.invalidation_reason).toBeNull()
    expect(row.result_kind).toBeNull()
    raw.close()
  })

  it('Migration 重复执行保护：第二次 migrate() 不改版本、不删数据', () => {
    const path = join(dir, 'repeat.db')
    const raw = new Database(path)
    migrate(raw)
    raw.prepare(
      `insert into mcp_write_operations
       (proposal_id, grant_id, client_id, tool_name, params_digest, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('op-1', 'g', 'c', 'create_tag', 'd', 'pending_approval', 1, 1)
    expect(() => migrate(raw)).not.toThrow()
    expect(raw.pragma('user_version', { simple: true })).toBe(LATEST_VERSION)
    expect(
      raw.prepare('select count(*) as n from mcp_write_operations').get()
    ).toEqual({ n: 1 })
    raw.close()
  })

  it('CHECK 约束：非法 error_code 被 SQLite 拒绝', () => {
    // 通过 Drizzle 写入一个不在枚举里的错误码 → CHECK 应拦截。
    expect(() => {
      handle.db
        .insert(mcpWriteOperations)
        .values({
          proposalId: 'op-bad',
          grantId: 'g',
          clientId: 'c',
          toolName: 'create_tag',
          paramsDigest: 'd',
          status: 'failed',
          lastErrorCode: 'FORGED_CODE',
          createdAt: 1,
          updatedAt: 1,
          expiresAt: null
        })
        .run()
    }).toThrow()
  })
})

describe('失败分类（last_error_code → failure_class）', () => {
  it('固定映射表覆盖四个类别', () => {
    expect(failureClassFor('VALIDATION_ERROR')).toBe('validation_failed')
    expect(failureClassFor('STALE_RECORD')).toBe('validation_failed')
    expect(failureClassFor('MISSING_REFERENCE')).toBe('validation_failed')
    expect(failureClassFor('GRANT_REVOKED')).toBe('rejected_before_execution')
    expect(failureClassFor('EXECUTION_FAILED')).toBe('execution_failed_no_commit')
    expect(failureClassFor('OUTCOME_UNKNOWN')).toBe('outcome_unknown')
  })

  it('getStatus 对 failed 返回落库的错误码与类别，不含正文', () => {
    createProposal(handle.db, {
      proposalId: 'op-f',
      grantId: 'grt_a',
      clientId: 'cli_a',
      toolName: 'create_record',
      paramsDigest: 'd',
      now: 1000
    })
    handle.db
      .update(mcpWriteOperations)
      .set({ status: 'failed', lastErrorCode: 'STALE_RECORD', updatedAt: 2000 })
      .where(eq(mcpWriteOperations.proposalId, 'op-f'))
      .run()
    const status = makeService().getStatus('op-f', { grantId: 'grt_a', clientId: 'cli_a' })
    expect(status.ok).toBe(true)
    if (status.ok) {
      expect(status.error_code).toBe('STALE_RECORD')
      expect(status.failure_class).toBe('validation_failed')
      expect(JSON.stringify(status)).not.toContain('params_digest')
      expect(JSON.stringify(status)).not.toContain('note')
    }
  })

  it('getStatus 归属过滤：别的 grant / client 一律 NOT_FOUND', () => {
    createProposal(handle.db, {
      proposalId: 'op-x',
      grantId: 'grt_a',
      clientId: 'cli_a',
      toolName: 'create_tag',
      paramsDigest: 'd',
      now: 1000
    })
    const service = makeService()
    expect(service.getStatus('op-x', { grantId: 'grt_b', clientId: 'cli_a' })).toMatchObject({
      ok: false,
      code: 'NOT_FOUND'
    })
    expect(service.getStatus('op-x', { grantId: 'grt_a', clientId: 'cli_b' })).toMatchObject({
      ok: false,
      code: 'NOT_FOUND'
    })
  })
})

describe('Approved / outcome_unknown 恢复语义（真实隔离 SQLite）', () => {
  it('pending 重启 → expired；succeeded 保持 succeeded', () => {
    createProposal(handle.db, {
      proposalId: 'op-pending',
      grantId: 'g',
      clientId: 'c',
      toolName: 'create_tag',
      paramsDigest: 'd1',
      now: Date.now() - 1000
    })
    createProposal(handle.db, {
      proposalId: 'op-ok',
      grantId: 'g',
      clientId: 'c',
      toolName: 'create_tag',
      paramsDigest: 'd2',
      now: Date.now() - 1000
    })
    const svc = makeService()
    svc.propose({ grantId: 'g', clientId: 'c', toolName: 'create_tag', params: { name: '临时' } })
    // 用 repo 直接落 succeeded（模拟已完成的历史行）
    handle.db
      .update(mcpWriteOperations)
      .set({ status: 'succeeded', updatedAt: Date.now() })
      .where(eq(mcpWriteOperations.proposalId, 'op-ok'))
      .run()
    const report = svc.recoverOnStartup()
    expect(report.expired).toContain('op-pending')
    expect(getProposal(handle.db, 'op-ok')?.status).toBe('succeeded')
  })

  it('approved 但正文丢失（重启）→ expired，不自动执行', () => {
    createProposal(handle.db, {
      proposalId: 'op-approved',
      grantId: 'g',
      clientId: 'c',
      toolName: 'create_tag',
      paramsDigest: 'd',
      now: Date.now() - 1000
    })
    handle.db
      .update(mcpWriteOperations)
      .set({ status: 'approved' })
      .where(eq(mcpWriteOperations.proposalId, 'op-approved'))
      .run()
    const svc = makeService() // 新实例 = payload Map 为空，模拟重启
    const report = svc.recoverOnStartup()
    expect(report.expired).toContain('op-approved')
    expect(getProposal(handle.db, 'op-approved')?.status).toBe('expired')
    expect(handle.db.select().from(records).all()).toHaveLength(0)
  })

  it('持久 executing → outcome_unknown；confirm 永不重试', () => {
    createProposal(handle.db, {
      proposalId: 'op-exec',
      grantId: 'g',
      clientId: 'c',
      toolName: 'create_tag',
      paramsDigest: 'd',
      now: Date.now() - 1000
    })
    handle.db
      .update(mcpWriteOperations)
      .set({ status: 'executing' })
      .where(eq(mcpWriteOperations.proposalId, 'op-exec'))
      .run()
    const svc = makeService()
    const report = svc.recoverOnStartup()
    expect(report.outcomeUnknown).toContain('op-exec')
    expect(getProposal(handle.db, 'op-exec')?.status).toBe('outcome_unknown')
    const decision = svc.confirm('op-exec', testLease(handle.db, 'op-exec', handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('OUTCOME_UNKNOWN')
    expect(handle.db.select().from(records).all()).toHaveLength(0)
  })

  it('succeeded 重放不增加业务行', () => {
    const svc = makeService()
    const proposed = svc.propose({
      grantId: 'g',
      clientId: 'c',
      toolName: 'create_tag',
      params: { name: '重放标签' }
    })
    if (!proposed.ok) throw new Error('propose failed')
    expect(svc.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId)).kind).toBe('executed')
    const before = handle.db.select().from(records).all().length
    expect(svc.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId)).kind).toBe('replayed')
    expect(handle.db.select().from(records).all().length).toBe(before)
  })
})

/**
 * Migration 23（P2-B2B-3.2）：`invalidation_reason`。
 *
 * 三条必须成立：历史行不丢、旧库能升上来、CHECK 真的拦得住垃圾值。
 * 这里用真实临时 SQLite 文件（不是 Drizzle 内存替身），升级路径与用户机器一致。
 */
describe('Migration 23（invalidation_reason）', () => {
  it('旧库（version 22 + 已有 operation）升级：旧行完整保留，新列 NULL', () => {
    const path = join(dir, 'legacy23.db')
    const raw = new Database(path)
    for (const m of migrations.filter((migration) => migration.version <= 22)) {
      raw.exec(m.sql)
      raw.pragma(`user_version = ${m.version}`)
    }
    raw
      .prepare(
        `insert into mcp_write_operations
         (proposal_id, grant_id, client_id, tool_name, params_digest, status, last_error_code, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('op-v22', 'grt_a', 'cli_a', 'create_record', 'digest-v22', 'failed', 'STALE_RECORD', 10, 20)

    migrate(raw)

    expect(raw.pragma('user_version', { simple: true })).toBe(LATEST_VERSION)
    const row = raw
      .prepare('select status, last_error_code, invalidation_reason, result_kind from mcp_write_operations')
      .get() as Record<string, unknown>
    expect(row.status).toBe('failed')
    expect(row.last_error_code).toBe('STALE_RECORD')
    expect(row.invalidation_reason).toBeNull()
    raw.close()
  })

  it('CHECK 拒绝未定义的原因码（垃圾数据进不了库）', () => {
    const raw = new Database(join(dir, 'check23.db'))
    migrate(raw)
    expect(() =>
      raw
        .prepare(
          `insert into mcp_write_operations
           (proposal_id, grant_id, client_id, tool_name, params_digest, status, invalidation_reason, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run('op-bad', 'g', 'c', 'create_tag', 'd', 'expired', 'made_up_reason', 1, 1)
    ).toThrow(/CHECK/i)

    // 合法值可以写入；NULL 也可以（未失效的行）。
    expect(() =>
      raw
        .prepare(
          `insert into mcp_write_operations
           (proposal_id, grant_id, client_id, tool_name, params_digest, status, invalidation_reason, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run('op-good', 'g', 'c', 'create_tag', 'd', 'expired', 'remote_write_disabled', 1, 1)
    ).not.toThrow()
    raw.close()
  })
})

/**
 * Migration 24（P2-B2B-4.2）：`result_kind`。
 *
 * 与 23 同一套纪律：旧行不丢、旧库能升、CHECK 拦得住垃圾值。
 */
describe('Migration 24（result_kind）', () => {
  it('旧库（version 23 + 已有 operation）升级：旧行完整保留，新列 NULL', () => {
    const path = join(dir, 'legacy24.db')
    const raw = new Database(path)
    for (const migration of migrations.filter((m) => m.version <= 23)) {
      raw.exec(migration.sql)
      raw.pragma(`user_version = ${migration.version}`)
    }
    raw
      .prepare(
        `insert into mcp_write_operations
         (proposal_id, grant_id, client_id, tool_name, params_digest, status, entity_type, entity_id, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('op-v23', 'grt_a', 'cli_a', 'create_tag', 'digest-v23', 'succeeded', 'tag', 'tag-1', 10, 20)

    migrate(raw)

    expect(raw.pragma('user_version', { simple: true })).toBe(LATEST_VERSION)
    const row = raw
      .prepare('select status, entity_id, result_kind from mcp_write_operations')
      .get() as Record<string, unknown>
    expect(row.status).toBe('succeeded')
    expect(row.entity_id).toBe('tag-1')
    // 历史行没有这个结论：NULL 表示「不知道」，不是「created」。
    expect(row.result_kind).toBeNull()
    raw.close()
  })

  it('CHECK 只接受两个枚举值；NULL 合法', () => {
    const raw = new Database(join(dir, 'check24.db'))
    migrate(raw)
    const insert = (kind: string | null): void => {
      raw
        .prepare(
          `insert into mcp_write_operations
           (proposal_id, grant_id, client_id, tool_name, params_digest, status, result_kind, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(`op-${String(kind)}`, 'g', 'c', 'create_tag', 'd', 'succeeded', kind, 1, 1)
    }

    expect(() => insert('made_up_kind')).toThrow(/CHECK/i)
    expect(() => insert('created')).not.toThrow()
    expect(() => insert('existing_reused')).not.toThrow()
    expect(() => insert(null)).not.toThrow()

    const kinds = raw
      .prepare('select result_kind from mcp_write_operations order by result_kind')
      .all() as { result_kind: string | null }[]
    // SQLite 的 ASC 把 NULL 排在最前。
    expect(kinds.map((row) => row.result_kind)).toEqual([null, 'created', 'existing_reused'])
    raw.close()
  })
})
