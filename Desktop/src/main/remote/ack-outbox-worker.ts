import type { Db } from '../database/client'
import {
  deleteAckOutbox,
  listDueAckOutbox,
  markAckPermanent,
  recordAckAttempt,
  type AckOutboxRow
} from '../database/repositories/ack-outbox'
import type { LeaseCompleteOutcome } from './lease-client'

/**
 * P2-B2B-5.6：ACK Outbox 的后台发送器。
 *
 * ## 它只做一件事
 *
 * 把「已经 COMMIT 的业务操作」的 Lease 完成确认送到 Cloud，然后删掉本地待办。
 *
 * 它**不做**的事（每一条都是刻意的）：
 *
 * - 不申请 Lease（没有 `acquire` 调用）；
 * - 不重放业务写入（没有任何业务表/工具调用）；
 * - 不因为超时重新执行原操作；
 * - 不把 Composer 的失败当成业务失败（只改本表的 attempts）。
 *
 * ## 为什么是单循环
 *
 * 同一设备上并发发 ACK 没有收益（Cloud 端是行锁串行），却会让「同一条
 * 待办被两个协程同时抓走」。这里用 `draining` 标志做进程内互斥；跨进程
 * 的重复投递由 Cloud 的幂等（终态不改）兜底，且删除是主键精确删除。
 *
 * ## 退避
 *
 * `1s * 2^attempts`，上限 60s。401/403（凭据未恢复）用固定 30s，避免在
 * 用户重新登录前刷屏。时间全部可注入，测试不依赖真实等待。
 */

export type AckOutboxDrainReport = {
  /** 本轮真的发出并被 Cloud 确认的条数。 */
  delivered: number
  /** 本轮失败、保留待办等待下次重试的条数。 */
  retried: number
  /** 本轮被判为永久失败（保留行、不再重试）的条数。 */
  permanent: number
  /** 是否因为已有一个 drain 在跑而跳过。 */
  skipped: boolean
}

export type AckOutboxWorker = {
  /** 扫描并发送到期项。可随时调用；内部串行、幂等。 */
  drainOnce(): Promise<AckOutboxDrainReport>
}

export type AckOutboxWorkerOptions = {
  db: Db
  /** 注入的发送器：只允许实现 `/device/leases/:id/complete`。 */
  send: (item: AckOutboxRow) => Promise<LeaseCompleteOutcome>
  now?: () => number
  log?: (line: string) => void
  /** 每轮最多处理多少条（默认 10），避免长时间占用主进程。 */
  batchSize?: number
  /** 退避基数（默认 1000ms）。 */
  backoffBaseMs?: number
  /** 退避上限（默认 60s）。 */
  backoffMaxMs?: number
}

const AUTH_RETRY_MS = 30_000

export function createAckOutboxWorker(options: AckOutboxWorkerOptions): AckOutboxWorker {
  const now = options.now ?? Date.now
  const log = options.log ?? (() => undefined)
  const batchSize = options.batchSize ?? 10
  const base = options.backoffBaseMs ?? 1_000
  const max = options.backoffMaxMs ?? 60_000
  let draining = false

  const backoffFor = (attempts: number): number =>
    Math.min(max, base * 2 ** Math.min(attempts, 10))

  return {
    async drainOnce(): Promise<AckOutboxDrainReport> {
      if (draining) return { delivered: 0, retried: 0, permanent: 0, skipped: true }
      draining = true
      const report: AckOutboxDrainReport = { delivered: 0, retried: 0, permanent: 0, skipped: false }
      try {
        const due = listDueAckOutbox(options.db, now(), batchSize)
        for (const item of due) {
          const outcome = await options.send(item)
          const at = now()
          if (outcome.kind === 'delivered') {
            // 只有 Cloud 明确 200 才删。删之前不做别的写——删是本轮唯一副作用。
            deleteAckOutbox(options.db, item.outboxId)
            report.delivered += 1
            log(`[ack-outbox] delivered lease=${item.leaseId.slice(0, 8)} attempt=${item.attempts + 1}`)
            continue
          }
          if (outcome.kind === 'permanent') {
            markAckPermanent(options.db, item.outboxId, {
              error: outcome.reason,
              httpStatus: outcome.httpStatus,
              now: at
            })
            report.permanent += 1
            log(`[ack-outbox] permanent lease=${item.leaseId.slice(0, 8)} reason=${outcome.reason}`)
            continue
          }
          const isAuth = outcome.httpStatus === 401 || outcome.httpStatus === 403
          const delay = isAuth ? AUTH_RETRY_MS : backoffFor(item.attempts)
          recordAckAttempt(options.db, item.outboxId, {
            nextAttemptAt: at + delay,
            error: outcome.reason,
            httpStatus: outcome.httpStatus,
            now: at
          })
          report.retried += 1
          log(
            `[ack-outbox] retry lease=${item.leaseId.slice(0, 8)} reason=${outcome.reason} in=${delay}ms`
          )
        }
        return report
      } finally {
        draining = false
      }
    }
  }
}
