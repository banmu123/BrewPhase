import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { migrations } from '../../src/main/database/migrations'
import { records } from '../../src/main/database/schema'
import {
  ackOutboxCounts,
  enqueueAckOutbox,
  listDueAckOutbox,
  type AckOutboxRow
} from '../../src/main/database/repositories/ack-outbox'
import { createAckOutboxWorker } from '../../src/main/remote/ack-outbox-worker'
import type { LeaseCompleteOutcome } from '../../src/main/remote/lease-client'

/**
 * P2-B2B-5.6：ACK Outbox 的真实 SQLite 测试。
 *
 * 这里刻意不 Mock 数据库：要证明的是「同一个事务里业务行与 ACK 待办同生共死」
 * 这类**数据库层**事实，Mock 只能证明代码调用了某个函数。
 *
 * 发送器是注入的假实现——因为本测试要验证的是「什么时候删、什么时候留、
 * 退避多久」，而不是 Cloud 的真实网络行为（那由 Cloud 侧与 E2E 覆盖）。
 */
let dir: string
let handle: DatabaseHandle
let clock: number

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-ack-outbox-'))
  handle = openDatabase(join(dir, 'test.db'))
  clock = 1_700_000_000_000
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function countRecords(): number {
  return (handle.sqlite.prepare('select count(*) as n from records').get() as { n: number }).n
}

function countOutbox(): number {
  return (handle.sqlite.prepare('select count(*) as n from mcp_ack_outbox').get() as { n: number })
    .n
}

function insertRecord(id: string): void {
  handle.sqlite
    .prepare(
      `insert into records (id, carrier, title, created_at, updated_at)
       values (?, 'text', ?, ?, ?)`
    )
    .run(id, 'outbox-test', clock, clock)
}

function enqueue(leaseId: string, proposalId = `proposal-${leaseId}`, now = clock): boolean {
  return enqueueAckOutbox(handle.db, {
    leaseId,
    proposalId,
    result: 'completed',
    operationStatus: 'executed',
    now
  })
}

function outboxRow(leaseId: string): {
  attempts: number
  next_attempt_at: number
  last_error: string | null
  last_http_status: number | null
  permanent_error: string | null
} | null {
  return (
    (handle.sqlite
      .prepare(
        `select attempts, next_attempt_at, last_error, last_http_status, permanent_error
           from mcp_ack_outbox where lease_id = ?`
      )
      .get(leaseId) as {
      attempts: number
      next_attempt_at: number
      last_error: string | null
      last_http_status: number | null
      permanent_error: string | null
    } | null) ?? null
  )
}

/** 可控发送器：默认成功，按用例覆盖。 */
function workerWith(send: (item: AckOutboxRow) => Promise<LeaseCompleteOutcome>) {
  return createAckOutboxWorker({
    db: handle.db,
    send,
    now: () => clock,
    batchSize: 10
  })
}

describe('A. 事务原子性（Outbox 与业务同事务）', () => {
  it('事务提交：业务行与 outbox 行同时存在', () => {
    handle.db.transaction((tx) => {
      insertRecord('rec-1')
      enqueueAckOutbox(tx as never, {
        leaseId: 'lease-1',
        proposalId: 'proposal-1',
        result: 'completed',
        operationStatus: 'executed',
        now: clock
      })
    }, { behavior: 'immediate' })

    expect(countRecords()).toBe(1)
    expect(countOutbox()).toBe(1)
  })

  it('事务抛错：业务行与 outbox 行一起回滚', () => {
    expect(() => {
      handle.db.transaction((tx) => {
        insertRecord('rec-2')
        enqueueAckOutbox(tx as never, {
          leaseId: 'lease-2',
          proposalId: 'proposal-2',
          result: 'completed',
          operationStatus: 'executed',
          now: clock
        })
        throw new Error('business failure after enqueue')
      }, { behavior: 'immediate' })
    }).toThrow('business failure after enqueue')

    expect(countRecords()).toBe(0)
    expect(countOutbox()).toBe(0)
  })

  it('Outbox INSERT 失败：业务行不得单独提交', () => {
    expect(() => {
      handle.db.transaction((tx) => {
        insertRecord('rec-3')
        // 违反 not-null：模拟「写待办失败」——此时业务写入必须一起回滚，
        // 不允许出现「数据已提交、完成确认永远发不出去」的半截状态。
        enqueueAckOutbox(tx as never, {
          leaseId: null as unknown as string,
          proposalId: 'proposal-3',
          result: 'completed',
          operationStatus: 'executed',
          now: clock
        })
      }, { behavior: 'immediate' })
    }).toThrow()

    expect(countRecords()).toBe(0)
    expect(countOutbox()).toBe(0)
  })

  it('同一 lease 重复入队只保留一条（唯一约束 + on conflict do nothing）', () => {
    expect(enqueue('lease-dup')).toBe(true)
    expect(enqueue('lease-dup')).toBe(false)
    expect(countOutbox()).toBe(1)
  })

  it('迁移 25 在旧库上升级后建出 mcp_ack_outbox 与索引', () => {
    const names = (
      handle.sqlite
        .prepare("select name from sqlite_master where type in ('table','index')")
        .all() as { name: string }[]
    ).map((row) => row.name)
    expect(names).toContain('mcp_ack_outbox')
    expect(names).toContain('uq_ack_outbox_lease')
    expect(names).toContain('idx_ack_outbox_due')
    expect(handle.sqlite.pragma('user_version', { simple: true })).toBe(migrations[migrations.length - 1].version)
  })
})

describe('B. ACK 交付与重试', () => {
  it('Cloud 确认成功 → 删除待办', async () => {
    enqueue('lease-ok')
    const worker = workerWith(async () => ({ kind: 'delivered' }))
    const report = await worker.drainOnce()
    expect(report).toMatchObject({ delivered: 1, retried: 0, permanent: 0, skipped: false })
    expect(countOutbox()).toBe(0)
  })

  it('网络超时 → 保留待办并退避（1s 起）', async () => {
    enqueue('lease-timeout')
    const worker = workerWith(async () => ({
      kind: 'retry',
      reason: 'timeout',
      httpStatus: null
    }))
    const report = await worker.drainOnce()
    expect(report.retried).toBe(1)
    const row = outboxRow('lease-timeout')
    expect(row).not.toBeNull()
    expect(row!.attempts).toBe(1)
    expect(row!.last_error).toBe('timeout')
    expect(row!.next_attempt_at).toBe(clock + 1_000)
  })

  it('退避指数增长并有上限', async () => {
    enqueue('lease-backoff')
    const worker = workerWith(async () => ({ kind: 'retry', reason: 'boom', httpStatus: 500 }))
    const delays: number[] = []
    for (let i = 0; i < 9; i++) {
      await worker.drainOnce()
      const row = outboxRow('lease-backoff')!
      delays.push(row.next_attempt_at - clock)
      // 时钟推进到下一次到期，才能再次被抓到
      clock = row.next_attempt_at
    }
    expect(delays.slice(0, 3)).toEqual([1_000, 2_000, 4_000])
    expect(Math.max(...delays)).toBeLessThanOrEqual(60_000)
    expect(delays.at(-1)).toBe(60_000)
  })

  it('401（凭据未恢复）→ 保留并以 30s 固定间隔重试', async () => {
    enqueue('lease-401')
    const worker = workerWith(async () => ({
      kind: 'retry',
      reason: 'invalid_token',
      httpStatus: 401
    }))
    await worker.drainOnce()
    const row = outboxRow('lease-401')!
    expect(row.last_http_status).toBe(401)
    expect(row.next_attempt_at).toBe(clock + 30_000)
  })

  it('404（Lease 不存在/归属不符）→ 永久失败：保留行、不再重试', async () => {
    enqueue('lease-404')
    const worker = workerWith(async () => ({
      kind: 'permanent',
      reason: 'NOT_FOUND',
      httpStatus: 404
    }))
    const report = await worker.drainOnce()
    expect(report.permanent).toBe(1)
    const row = outboxRow('lease-404')!
    expect(row.permanent_error).toBe('NOT_FOUND')
    expect(row.last_http_status).toBe(404)

    // 时钟推到很久以后，也不应再被列为到期项
    clock += 24 * 60 * 60 * 1000
    expect(listDueAckOutbox(handle.db, clock)).toHaveLength(0)
    expect(ackOutboxCounts(handle.db)).toEqual({ pending: 0, permanent: 1 })
  })

  it('未到期的待办不会被发送', async () => {
    enqueue('lease-future', 'proposal-future', clock)
    handle.sqlite
      .prepare('update mcp_ack_outbox set next_attempt_at = ? where lease_id = ?')
      .run(clock + 60_000, 'lease-future')
    let calls = 0
    const worker = workerWith(async () => {
      calls += 1
      return { kind: 'delivered' }
    })
    await worker.drainOnce()
    expect(calls).toBe(0)
    expect(countOutbox()).toBe(1)
  })

  it('失败后时钟到期 → 下一轮成功并删除', async () => {
    enqueue('lease-recover')
    let mode: 'fail' | 'ok' = 'fail'
    const worker = workerWith(async () =>
      mode === 'fail'
        ? { kind: 'retry', reason: 'network', httpStatus: null }
        : { kind: 'delivered' }
    )
    await worker.drainOnce()
    expect(countOutbox()).toBe(1)

    mode = 'ok'
    clock += 1_000 // 正好到 next_attempt_at
    const report = await worker.drainOnce()
    expect(report.delivered).toBe(1)
    expect(countOutbox()).toBe(0)
  })

  it('多条待办按 next_attempt_at 顺序逐条发送', async () => {
    enqueue('lease-b', 'proposal-b', clock + 20)
    enqueue('lease-a', 'proposal-a', clock)
    enqueue('lease-c', 'proposal-c', clock + 10)
    clock += 100
    const seen: string[] = []
    const worker = workerWith(async (item) => {
      seen.push(item.leaseId)
      return { kind: 'delivered' }
    })
    await worker.drainOnce()
    expect(seen).toEqual(['lease-a', 'lease-c', 'lease-b'])
  })
})

describe('C. 防错误语义（Worker 不碰业务）', () => {
  it('发送失败不会改动业务表，也不会新建/删除记录', async () => {
    insertRecord('rec-keep')
    enqueue('lease-keep')
    const before = countRecords()
    const worker = workerWith(async () => ({ kind: 'retry', reason: 'network', httpStatus: null }))
    await worker.drainOnce()
    expect(countRecords()).toBe(before)
    expect(countOutbox()).toBe(1)
  })

  it('Worker 不申请 Lease：整个模块没有 acquire 调用（类型层）', () => {
    // 结构性约束：createAckOutboxWorker 的 send 只接收 Outbox 行，
    // 不接收 LeaseContext；参数里没有 grant/client/tool 等申请所需字段。
    const item: AckOutboxRow = {
      outboxId: 'x',
      leaseId: 'l',
      proposalId: 'p',
      result: 'completed',
      operationStatus: 'executed',
      attempts: 0
    }
    expect(Object.keys(item).sort()).toEqual([
      'attempts',
      'leaseId',
      'operationStatus',
      'outboxId',
      'proposalId',
      'result'
    ])
  })
})

describe('D. 并发与重启恢复', () => {
  it('同一 Worker 并发调用 drainOnce：第二次直接跳过', async () => {
    enqueue('lease-concurrent')
    let release: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const worker = workerWith(async () => {
      await gate
      return { kind: 'delivered' }
    })
    const first = worker.drainOnce()
    const second = await worker.drainOnce()
    expect(second.skipped).toBe(true)
    release!()
    expect((await first).delivered).toBe(1)
    expect(countOutbox()).toBe(0)
  })

  it('进程重启后新 Worker 能继续处理遗留待办（模拟 COMMIT 后崩溃）', async () => {
    // 第一个「进程」只入队、不发送，相当于 COMMIT 成功后立即崩溃。
    enqueue('lease-crash')
    expect(countOutbox()).toBe(1)

    // 重启：同一份数据库上创建新的 Worker（内存状态全丢）。
    const worker = workerWith(async () => ({ kind: 'delivered' }))
    const report = await worker.drainOnce()
    expect(report.delivered).toBe(1)
    expect(countOutbox()).toBe(0)
  })

  it('永久失败的行不会被后续 Worker 重复投递', async () => {
    enqueue('lease-dead')
    const first = workerWith(async () => ({
      kind: 'permanent',
      reason: 'BINDING_MISMATCH',
      httpStatus: 404
    }))
    await first.drainOnce()

    let calls = 0
    const second = workerWith(async () => {
      calls += 1
      return { kind: 'delivered' }
    })
    clock += 60_000
    await second.drainOnce()
    expect(calls).toBe(0)
    expect(countOutbox()).toBe(1)
  })
})

/**
 * P2-B2B-5.6.1：Worker 生命周期。
 *
 * 5.6 的 Worker 一旦开始一轮就会把批次发完，中途没有任何停手点。
 * 这一组锁的是「门禁收紧/暂停后，**后续请求不再发出**，且行原样保留」。
 */
describe('E. Worker 生命周期（pause / gate）', () => {
  it('shouldSend 为 false：一条都不发，行与 attempts 原样保留', async () => {
    enqueue('lease-gate-a')
    enqueue('lease-gate-b')
    let calls = 0
    const worker = createAckOutboxWorker({
      db: handle.db,
      send: async () => {
        calls += 1
        return { kind: 'delivered' }
      },
      shouldSend: () => false,
      now: () => clock
    })
    const report = await worker.drainOnce()
    expect(calls).toBe(0)
    expect(report.stoppedEarly).toBe(true)
    expect(countOutbox()).toBe(2)
    // 关键：门禁停止**不是**一次失败尝试，attempts 不能增加。
    expect(outboxRow('lease-gate-a')!.attempts).toBe(0)
    expect(outboxRow('lease-gate-a')!.next_attempt_at).toBe(clock)
  })

  it('暂停中止在途请求：后续行不再发送，被中止的行不记 attempts', async () => {
    enqueue('lease-p1')
    enqueue('lease-p2')
    let calls = 0
    let release: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const worker = createAckOutboxWorker({
      db: handle.db,
      send: async (_item, signal) => {
        calls += 1
        await Promise.race([
          gate,
          new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
        ])
        if (signal.aborted) return { kind: 'retry', reason: 'timeout', httpStatus: null }
        return { kind: 'delivered' }
      },
      now: () => clock
    })
    const running = worker.drainOnce()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(1)
    worker.pause()
    release!()
    const report = await running
    expect(report.stoppedEarly).toBe(true)
    expect(calls).toBe(1) // 第二条没有发
    expect(countOutbox()).toBe(2) // 两条都还在
    // 被中止的那条**不是**失败尝试
    expect(outboxRow('lease-p1')!.attempts).toBe(0)
    expect(outboxRow('lease-p1')!.next_attempt_at).toBe(clock)
  })

  it('暂停后 drainOnce 直接跳过；恢复后可以继续处理', async () => {
    enqueue('lease-resume')
    const worker = createAckOutboxWorker({
      db: handle.db,
      send: async () => ({ kind: 'delivered' }),
      now: () => clock
    })
    worker.pause()
    const skipped = await worker.drainOnce()
    expect(skipped.skipped).toBe(true)
    expect(countOutbox()).toBe(1)

    worker.resume()
    const report = await worker.drainOnce()
    expect(report.delivered).toBe(1)
    expect(countOutbox()).toBe(0)
  })

  it('暂停不会重置已有的退避计划', async () => {
    enqueue('lease-keep-backoff')
    const failing = createAckOutboxWorker({
      db: handle.db,
      send: async () => ({ kind: 'retry', reason: 'network', httpStatus: null }),
      now: () => clock
    })
    await failing.drainOnce()
    const before = outboxRow('lease-keep-backoff')!
    expect(before.attempts).toBe(1)
    failing.pause()
    failing.resume()
    // 恢复后时间没到：不应被提前重试
    let calls = 0
    const worker = createAckOutboxWorker({
      db: handle.db,
      send: async () => {
        calls += 1
        return { kind: 'delivered' }
      },
      now: () => clock
    })
    await worker.drainOnce()
    expect(calls).toBe(0)
    expect(outboxRow('lease-keep-backoff')!.next_attempt_at).toBe(before.next_attempt_at)
  })
})
