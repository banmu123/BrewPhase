import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  RemoteWriteFinishedNotice,
  RemoteWriteInvalidationReason,
  RemoteWriteProposal
} from '@shared/contracts/remote-write'
import { useI18n } from '../../i18n'
import { api } from '../../shared/api'
import { Modal } from '../../shared/Modal'
import {
  countActionable,
  formatRemaining,
  initialApprovalState,
  isExpired,
  proposalCardState,
  reduceApproval,
  refusalKey,
  summarizeWriteTarget,
  type ApprovalAction,
  type ProposalCardState
} from './approval-state'

/**
 * Remote 写入确认卡（P2-A，P2-B1.1 加固）。
 *
 * ## 防误触：两步
 *
 * 第一次点主按钮只进入「复核」态（明确显示将写入什么），第二次点「确认写入」
 * 才调 IPC。判定权在 `reduceApproval`（纯函数，有单测）：组件不允许自己判断
 * 「能不能写」，只有 `effect === 'request-write'` 才发请求。
 *
 * ## 焦点落点
 *
 * 第一步落在「拒绝」，第二步落在「返回」——**从不落在「确认写入」**。因此
 * 挂载、刷新、队列切换、按 Enter 都不会写入。
 *
 * ## 关闭 / Esc 都不写
 *
 * 复核态下退回第一步，第一步下只收起卡片（数据库仍是 `pending_approval`，
 * 到期由主进程作废）。这样「隐藏卡片」永远不会被当成一次状态转换。
 *
 * ## 倒计时
 *
 * 以真实 `expiresAt` 计算，每秒刷新；归零立刻禁用并把卡片退回第一步，再拉
 * 一次 `list()` 与服务端对齐。TTL 只由主进程决定，渲染层改不了也延不了。
 */
/**
 * 把「终态摘要」合成为一张只有结论的卡（P2-B2B-4.3）。
 *
 * 重载后主进程已经不再返回待确认项，但失败结论必须仍然可见；合成项只用于
 * 渲染外壳，不携带任何参数或正文。
 */
function noticeToProposal(notice: RemoteWriteFinishedNotice): RemoteWriteProposal {
  return {
    proposalId: notice.proposalId,
    toolName: notice.toolName,
    status: notice.status,
    clientLabel: '',
    grantLabel: '',
    createdAt: notice.finishedAt,
    expiresAt: null,
    headline: '',
    fields: [],
    warnings: []
  }
}

export function RemoteWriteApproval(): React.JSX.Element | null {
  const { t } = useI18n()
  const [items, setItems] = useState<RemoteWriteProposal[]>([])
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [approval, setApproval] = useState(initialApprovalState)
  const [busy, setBusy] = useState(false)
  const [errorKey, setErrorKey] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  /**
   * 已失效的提案 → 原因（P2-B2B-3.2）。
   *
   * 由主进程推送（`remote-write:invalidated`），不是渲染层自己推断。卡片**不**
   * 立刻消失，而是切成终态显示原因：远程流程里"请求凭空不见了"比"被作废"
   * 更难让人理解，也更容易被误当成写入成功。
   */
  const [invalidated, setInvalidated] = useState<
    Record<string, RemoteWriteInvalidationReason>
  >({})
  /**
   * 失败终态（P2-B2B-4.3）。
   *
   * 来源是主进程的 `listRecent()`（库里 `failed` / `outcome_unknown` 的近期行），
   * 不是渲染层自己的记忆：确认被拒后立刻取一次，挂载时也取一次——所以重载
   * 界面后卡片仍然是「已结束」，而不是消失或回到可确认。
   */
  const [finished, setFinished] = useState<Record<string, RemoteWriteFinishedNotice>>({})

  /**
   * 初始焦点落在**弹窗容器**上，而不是「拒绝」按钮。
   *
   * 为什么不直接给「拒绝」：按钮获得焦点后按 Enter 会立刻拒绝，把请求静默
   * 丢掉。容器没有默认动作，误按 Enter 什么也不会发生；Tab 的第一个落点才是
   * 「拒绝」，键盘用户仍然两步可达。
   */
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const backRef = useRef<HTMLButtonElement | null>(null)
  /** 弹窗打开前的焦点，关闭后还原（P2-B2B-2 focus trap 收尾）。 */
  const openerRef = useRef<HTMLElement | null>(null)

  const visible = useMemo(() => {
    const pendingIds = new Set(items.map((item) => item.proposalId))
    // 终态卡片在待确认列表里已经没有对应项了（list() 只返回 pending），
    // 用摘要合成一张「只剩结论」的卡，复用同一套渲染外壳。
    const done = Object.values(finished)
      .filter((notice) => !pendingIds.has(notice.proposalId))
      .sort((a, b) => b.finishedAt - a.finishedAt)
      .map(noticeToProposal)
    return [...items, ...done].filter((item) => !hidden.has(item.proposalId))
  }, [items, finished, hidden])
  const current = visible[0]
  const currentId = current?.proposalId ?? null
  /** 有值 = 这张卡已经结束，任何「确认」都不该再出现。 */
  const terminal = current ? finished[current.proposalId] : undefined
  /**
   * 表现态（P2-B2B-4.4）：**唯一**决定「能不能点、显不显示倒计时、算不算待确认」
   * 的判据。规则在 `proposalCardState` 里，组件不再自己拼条件。
   */
  const cardState: ProposalCardState | null = current
    ? proposalCardState({
        status: current.status,
        expiresAt: current.expiresAt,
        now,
        invalidated: invalidated[current.proposalId],
        noticeStatus: terminal?.status ?? null,
        noticeReason: terminal?.invalidationReason ?? null
      })
    : null
  const actionable = cardState === 'actionable'

  /**
   * Focus trap（P2-B2B-2）：只在本组件有可见提案时挂监听，且只改 Tab 的
   * 焦点循环——不改任何确认语义（初始焦点、两步确认、禁用态保持原样）。
   * 不修改共享 Modal：那个组件被很多表单复用，改它会扩大回归面。
   */
  useEffect(() => {
    if (visible.length > 0) {
      if (!openerRef.current) {
        openerRef.current = document.activeElement as HTMLElement | null
      }
      return
    }
    const opener = openerRef.current
    openerRef.current = null
    if (opener && document.contains(opener)) opener.focus()
  }, [visible.length])

  useEffect(() => {
    if (visible.length === 0) return
    const onTab = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab' || event.defaultPrevented) return
      const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')
      if (!dialog) return
      const focusables = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((element) => element.getAttribute('aria-hidden') !== 'true')
      if (focusables.length === 0) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      // 焦点跑到弹窗外（或被浏览器重置到 body）→ 拉回第一项。
      if (!active || !dialog.contains(active)) {
        event.preventDefault()
        first.focus()
        return
      }
      // 容器 tabIndex=-1：浏览器默认从它走到的就是第一项（拒绝），不拦截。
      if (active.getAttribute('tabindex') === '-1') return
      if (event.shiftKey && active === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onTab, true)
    return () => document.removeEventListener('keydown', onTab, true)
  }, [visible.length])

  const dispatch = useCallback((action: ApprovalAction) => {
    setApproval((prev) => reduceApproval(prev, action).state)
  }, [])

  /** 取一次近期失败终态（挂载与确认被拒后各一次）。 */
  const loadFinished = useCallback(async () => {
    try {
      const recent = await api.remoteWrite.listRecent()
      setFinished((prev) => {
        const next = { ...prev }
        for (const notice of recent) next[notice.proposalId] = notice
        return next
      })
    } catch {
      // 取不到就保持现状：写入路径本身不依赖它。
    }
  }, [])

  const refresh = useCallback(async () => {
    try {
      setItems(await api.remoteWrite.list())
    } catch {
      // 列表读不到就保持现状：写入路径本身不依赖它。
    }
  }, [])

  /**
   * 失效事件：把状态机锁死（`block` → `primary` 永远 no-effect）并记下原因。
   * 即便事件到达时用户正停在复核态，也立刻退回第一步——不给第二次点击机会。
   */
  useEffect(() => {
    return api.remoteWrite.onInvalidated((event) => {
      setInvalidated((prev) => {
        const next = { ...prev }
        for (const proposalId of event.proposalIds) next[proposalId] = event.reason
        return next
      })
      setApproval((prev) => reduceApproval(prev, 'block').state)
      setErrorKey(null)
    })
  }, [])

  useEffect(() => {
    void refresh()
    void loadFinished()
    const unsubscribe = api.remoteWrite.onProposal((proposal) => {
      setItems((prev) =>
        prev.some((item) => item.proposalId === proposal.proposalId)
          ? prev.map((item) => (item.proposalId === proposal.proposalId ? proposal : item))
          : [proposal, ...prev]
      )
    })
    return unsubscribe
  }, [refresh, loadFinished])

  // 倒计时：只在有提案时走，避免空转。
  useEffect(() => {
    if (!currentId || !actionable) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [currentId, actionable])

  // 回到前台立刻对齐时间：后台节流期间倒计时可能落后。
  useEffect(() => {
    const sync = (): void => setNow(Date.now())
    window.addEventListener('focus', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      window.removeEventListener('focus', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])

  // 换提案 = 回到第一步；否则上一条的复核态会串到下一条上。
  useEffect(() => {
    dispatch('reset')
    setErrorKey(null)
  }, [currentId, dispatch])

  const expired = !terminal && isExpired(current?.expiresAt ?? null, now)

  useEffect(() => {
    if (!expired || !actionable) return
    if (approval.expired && approval.step === 1) return
    dispatch('expire')
    // 与服务端对齐：若主进程已把它作废，下一轮 list() 就不再返回它。
    void refresh()
  }, [expired, actionable, approval.expired, approval.step, dispatch, refresh])

  // 焦点只落在安全控件上（绝不是「确认写入」）。
  useEffect(() => {
    if (!currentId) return
    if (approval.step === 1) bodyRef.current?.focus()
    else backRef.current?.focus()
  }, [currentId, approval.step])

  const requestWrite = useCallback(async () => {
    if (!current) return
    // 定时器在后台窗口会被 Chromium 节流（约每分钟一次），所以这里用「此刻」
    // 重新判定一次：过期了就不发 IPC，也不依赖上一次 tick 的结论。
    if (isExpired(current.expiresAt, Date.now())) {
      dispatch('expire')
      void refresh()
      return
    }
    if (invalidated[current.proposalId]) return
    setBusy(true)
    setErrorKey(null)
    try {
      const decision = await api.remoteWrite.confirm(current.proposalId)
      if (decision.kind === 'refused') {
        setErrorKey(refusalKey(decision.code))
        // 失败即终态：立刻问主进程要真实状态，卡片切成「已结束」。
        await loadFinished()
        return
      }
      setItems((prev) => prev.filter((item) => item.proposalId !== current.proposalId))
    } catch {
      setErrorKey('unknown')
    } finally {
      setBusy(false)
    }
  }, [current, expired, invalidated])

  const primary = useCallback(() => {
    if (busy || !actionable) return
    if (!current) return
    // 兜底：即使状态机因某种原因没被锁，也不允许对已失效的提案发写入 IPC。
    if (invalidated[current.proposalId]) return
    const next = reduceApproval(approval, 'primary')
    setApproval(next.state)
    if (next.effect === 'request-write') void requestWrite()
  }, [actionable, approval, busy, invalidated, requestWrite])

  const reject = useCallback(async () => {
    if (!current) return
    setBusy(true)
    setErrorKey(null)
    try {
      const decision = await api.remoteWrite.reject(current.proposalId)
      if (decision.kind === 'refused') {
        setErrorKey(refusalKey(decision.code))
        return
      }
      setItems((prev) => prev.filter((item) => item.proposalId !== current.proposalId))
    } catch {
      setErrorKey('unknown')
    } finally {
      setBusy(false)
    }
  }, [current])

  if (!current) return null

  const invalidationReason = invalidated[current.proposalId]

  const dismiss = (): void => {
    // 终态卡没有「返回上一步」的概念，关闭就是关闭。
    if (actionable && approval.step === 2) {
      dispatch('back')
      return
    }
    setHidden((prev) => new Set(prev).add(current.proposalId))
    setErrorKey(null)
  }

  const target = summarizeWriteTarget(current)
  const remaining = formatRemaining(current.expiresAt, now)
  const errors = t.remoteWrite.errors

  /**
   * 待确认数量（P2-B2B-4.4）：只数**当前可操作**的卡。
   *
   * 旧实现是 `visible.length - 1`，把终态卡（失效/失败/过期）也算进去了，
   * 于是「还有 1 条待确认」在只剩一张失败卡时仍然出现。现在统一走
   * `countActionable`，与卡片是否可以点同一个判据。
   */
  const pendingCount = countActionable(
    visible.map((item) =>
      proposalCardState({
        status: item.status,
        expiresAt: item.expiresAt,
        now,
        invalidated: invalidated[item.proposalId],
        noticeStatus: finished[item.proposalId]?.status ?? null,
        noticeReason: finished[item.proposalId]?.invalidationReason ?? null
      })
    )
  )
  // 当前这张若本身可操作，它自己不算「还有」。
  const otherPending = Math.max(0, pendingCount - (actionable ? 1 : 0))

  // 终态：失败 / 结果未知 / 失效 / 过期 / 执行中。
  // 一律没有倒计时、没有确认入口，只保留结论、原因与关闭。
  if (cardState !== 'actionable') {
    const errors = t.remoteWrite.errors
    let title = t.remoteWrite.terminal.title
    let reason = t.remoteWrite.terminal.lead
    let hint: string | null = t.remoteWrite.terminal.hint
    let isError = true

    switch (cardState) {
      case 'failed':
        reason = terminal?.errorCode
          ? (errors[refusalKey(terminal.errorCode) as keyof typeof errors] ?? errors.unknown)
          : t.remoteWrite.terminal.lead
        break
      case 'outcome_unknown':
        // 不说「没有写入」：可能已经提交，必须让人去核实，且不得引导重试。
        reason = t.remoteWrite.terminal.unknown
        hint = t.remoteWrite.terminal.verifyHint
        break
      case 'invalidated': {
        title = t.remoteWrite.invalidated.title
        // 重载后事件早已不在内存里，原因要从主进程的摘要里取——
        // 否则卡片只剩一句「本次没有写入」，说不清是被谁作废的。
        const code = invalidationReason ?? terminal?.invalidationReason
        reason = code
          ? `${t.remoteWrite.invalidated.reasons[code]} ${t.remoteWrite.invalidated.lead}`
          : t.remoteWrite.invalidated.lead
        break
      }
      case 'expired':
        title = t.remoteWrite.expiredCard.title
        reason = t.remoteWrite.expiredCard.lead
        hint = t.remoteWrite.expiredCard.hint
        isError = false
        break
      case 'in_progress':
        title = t.remoteWrite.inProgress.title
        reason = t.remoteWrite.inProgress.lead
        hint = null
        isError = false
        break
      case 'succeeded':
        reason = t.remoteWrite.result.executed
        hint = null
        isError = false
        break
      case 'rejected':
        reason = t.remoteWrite.result.rejected
        hint = null
        isError = false
        break
    }

    return (
      <Modal
        title={title}
        width="md"
        onClose={dismiss}
        footer={
          <button className="button" type="button" onClick={dismiss}>
            {t.remoteWrite.terminal.close}
          </button>
        }
      >
        {current.headline ? (
          <div className="field">
            <label>{current.headline}</label>
            <span style={{ wordBreak: 'break-word' }}>{target}</span>
          </div>
        ) : null}
        <p
          className={isError ? 'field-hint field-hint--error' : 'field-hint'}
          role={isError ? 'alert' : 'status'}
        >
          {reason}
        </p>
        {hint ? <div className="field-hint">{hint}</div> : null}
        {/* 终态卡也要如实告诉用户后面还有几条可操作——数量口径与可操作卡一致。 */}
        {otherPending > 0 ? (
          <div className="field-hint">{t.remoteWrite.pendingMore(otherPending)}</div>
        ) : null}
      </Modal>
    )
  }

  return (
    <Modal
      title={approval.step === 1 ? t.remoteWrite.title : t.remoteWrite.review.title}
      width="md"
      onClose={dismiss}
      footer={
        approval.step === 1 ? (
          <>
            <button
              className="button"
              type="button"
              disabled={busy}
              onClick={() => void reject()}
            >
              {t.remoteWrite.reject}
            </button>
            <button
              className="button"
              type="button"
              data-variant="primary"
              disabled={busy || expired}
              onClick={primary}
            >
              {t.remoteWrite.approve}
            </button>
          </>
        ) : (
          <>
            <button
              className="button"
              type="button"
              ref={backRef}
              disabled={busy}
              onClick={() => dispatch('back')}
            >
              {t.remoteWrite.review.back}
            </button>
            <button
              className="button"
              type="button"
              data-variant="danger"
              disabled={busy || expired}
              onClick={primary}
            >
              {t.remoteWrite.review.confirm}
            </button>
          </>
        )
      }
    >
      {approval.step === 1 ? (
        <div ref={bodyRef} tabIndex={-1} style={{ outline: 'none' }}>
          <div className="field">
            <label>{t.remoteWrite.intro}</label>
          </div>

          <div className="field-row">
            <div className="field">
              <label>{t.remoteWrite.sourceClient}</label>
              <span>{current.clientLabel}</span>
            </div>
            <div className="field">
              <label>{t.remoteWrite.sourceGrant}</label>
              <span>{current.grantLabel}</span>
            </div>
          </div>

          <div className="field">
            <label>{current.headline}</label>
          </div>

          {current.fields.map((field) => (
            <div className="field" key={field.label}>
              <label>{field.label}</label>
              <span
                style={{
                  wordBreak: 'break-word',
                  fontFamily: field.mono ? 'var(--mono)' : undefined
                }}
              >
                {field.value}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="field">
            <label>{t.remoteWrite.review.lead}</label>
            <span style={{ wordBreak: 'break-word' }}>
              {t.remoteWrite.review.detail(current.headline, target)}
            </span>
          </div>
          <div className="field">
            <label>{t.remoteWrite.sourceClient}</label>
            <span>{current.clientLabel}</span>
          </div>
        </>
      )}

      <div className="field">
        <label>{t.remoteWrite.expiresLabel}</label>
        <span style={{ fontFamily: 'var(--mono)' }}>{remaining}</span>
      </div>

      {current.warnings.length > 0 ? (
        <div className="field-hint" role="status">
          <strong>{t.remoteWrite.warningLabel}</strong>
          <ul>
            {current.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {errorKey ? (
        <p className="field-hint field-hint--error" role="alert">
          {errors[errorKey as keyof typeof errors] ?? errors.unknown}
        </p>
      ) : null}

      <div className="field-hint">{t.remoteWrite.privacyNote}</div>

      {otherPending > 0 ? (
        <div className="field-hint">{t.remoteWrite.pendingMore(otherPending)}</div>
      ) : null}
    </Modal>
  )
}
