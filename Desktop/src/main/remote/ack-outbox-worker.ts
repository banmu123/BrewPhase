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
 * P2-B2B-5.6 / 5.6.1：ACK Outbox 的后台发送器。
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
 * ## 5.6.1：生命周期与门禁
 *
 * 5.6 的实现只有进程内 `draining` 互斥——一旦开始一轮，就会把批次里剩下的
 * 行全部发完，**即使中途账户被切换、origin 变了、用户关掉了远程访问**。
 * 那些请求仍然会带着旧 deviceToken 出站，这是本阶段要修的核心问题。
 *
 * 现在多了三件事：
 *
 * 1. `shouldSend()`：**每一条**发送前重新问一次「现在允许出站吗」。false 就
 *    立刻停止本轮，不改任何行（不增 attempts、不动 next_attempt_at）；
 * 2. `pause()`：停止后续请求，并 abort 在途请求；
 * 3. `AbortSignal`：传给发送器，用来真正取消 fetch（不是只把标志位翻一下）。
 *
 * 关于 abort 的**能力边界**：AbortController 只能让本地不再等待响应，
 * **不能撤回已经到达 Cloud 的请求**。所以被中止的行必须保留，重发依赖
 * Cloud 的 completion 幂等（终态不改）。不能靠 abort 假装「没发过」。
 *
 * ## 为什么是单循环
 *
 * 同一设备上并发发 ACK 没有收益（Cloud 端是行锁串行），却会让「同一条
 * 待办被两个协程同时抓走」。这里用 `draining` 标志做进程内互斥；跨进程
 * 的重复投递由 Cloud 的幂等兜底，且删除是主键精确删除。
 *
 * ## 退避
 *
 * `1s * 2^attempts`，上限 60s。凭据类（401/403）固定 30s。
 * 发送器可以给出 `retryAfterMs`（例如「无法识别的 404」用 5 分钟），
 * 这种明确的长间隔优先于默认退避——用来避免对未知错误快速无限重试。
 * 时间全部可注入，测试不依赖真实等待。
 */

export type AckOutboxDrainReport = {
  /** 本轮真的发出并被 Cloud 确认的条数。 */
  delivered: number
  /** 本轮失败、保留待办等待下次重试的条数。 */
  retried: number
  /** 本轮被判为永久失败（保留行、不再重试）的条数。 */
  permanent: number
  /**
   * 本轮是否被提前停止（`shouldSend()` 返回 false，或 `pause()` 中断）。
   * 被停止时**没有**处理完批次里的所有行。
   */
  stoppedEarly: boolean
  /** 是否因为已有一个 drain 在跑（或已暂停）而跳过。 */
  skipped: boolean
}

export type AckOutboxWorker = {
  /** 扫描并发送到期项。可随时调用；内部串行、幂等。 */
  drainOnce(): Promise<AckOutboxDrainReport>
  /**
   * 暂停：不再启动后续请求，并中止在途请求。
   *
   * 与「停止并清空」的区别：暂停是**可恢复**的（`resume()` 后重新扫描持久化
   * 记录）；待办永远在库里，不存在「暂停就丢」的语义。
   */
  pause(): void
  /** 恢复。只清暂停标志，不自动开始发送（由调用方决定何时 drain）。 */
  resume(): void
  isPaused(): boolean
}

export type AckOutboxWorkerOptions = {
  db: Db
  /**
   * 注入的发送器：只允许实现 `/device/leases/:id/complete`。
   *
   * `signal` 由 Worker 传入。实现方必须把它交给 `fetch`，否则「中止」只是
   * 本地标志位，请求还在飞。
   */
  send: (item: AckOutboxRow, signal: AbortSignal) => Promise<LeaseCompleteOutcome>
  /**
   * 发送前的门禁：**每一条**都问一次。
   *
   * 返回 false 表示当前不允许出站（账户不匹配、origin 不匹配、开关关闭、
   * 凭据不可用等）。本轮立即停止，且**不修改任何行**——这些待办等门禁
   * 恢复后应当以原来的状态继续，而不是先被记一次失败。
   */
  shouldSend?: () => boolean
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
  let paused = false
  /** 当前这一轮的取消器；`pause()` 用它中止在途请求。 */
  let currentAbort: AbortController | null = null

  const backoffFor = (attempts: number): number =>
    Math.min(max, base * 2 ** Math.min(attempts, 10))

  return {
    pause() {
      paused = true
      // abort 在途 fetch：本地不再等待响应。已经到达 Cloud 的请求撤不回来，
      // 因此对应的行必须按「未确认」保留。
      currentAbort?.abort()
    },

    resume() {
      paused = false
    },

    isPaused() {
      return paused
    },

    async drainOnce(): Promise<AckOutboxDrainReport> {
      if (paused || draining) {
        return { delivered: 0, retried: 0, permanent: 0, stoppedEarly: false, skipped: true }
      }
      draining = true
      const abort = new AbortController()
      currentAbort = abort
      const report: AckOutboxDrainReport = {
        delivered: 0,
        retried: 0,
        permanent: 0,
        stoppedEarly: false,
        skipped: false
      }
      try {
        const due = listDueAckOutbox(options.db, now(), batchSize)
        for (const item of due) {
          // 每一条之前都重新问：批次可能很长，而账户切换 / 关闭开关
          // 可以发生在两条之间。
          if (paused || abort.signal.aborted) {
            report.stoppedEarly = true
            break
          }
          if (options.shouldSend && !options.shouldSend()) {
            report.stoppedEarly = true
            log('[ack-outbox] stopped: outbound not allowed by the current gate')
            break
          }

          const outcome = await options.send(item, abort.signal)
          const at = now()

          // 1) 成功：无论此刻是否已 abort，Cloud 的 200 都是既成事实，删行。
          if (outcome.kind === 'delivered') {
            deleteAckOutbox(options.db, item.outboxId)
            report.delivered += 1
            log(`[ack-outbox] delivered lease=${item.leaseId.slice(0, 8)} attempt=${item.attempts + 1}`)
            continue
          }

          // 2) 被中止：**不记录、不删除**。
          //
          // 关键区分：中止时不知道 Cloud 收没收到，所以行必须原样保留，
          // 连 attempts 都不加——这不是一次「失败的尝试」，而是一次
          // 「未完成的尝试」。恢复后按原计划重发。
          if (abort.signal.aborted || paused) {
            report.stoppedEarly = true
            log(`[ack-outbox] paused mid-flight lease=${item.leaseId.slice(0, 8)}`)
            break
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
          // 发送器可以指定更长的等待（例如无法识别的 404 用 5 分钟）。
          const delay = outcome.retryAfterMs ?? (isAuth ? AUTH_RETRY_MS : backoffFor(item.attempts))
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
        if (currentAbort === abort) currentAbort = null
      }
    }
  }
}
