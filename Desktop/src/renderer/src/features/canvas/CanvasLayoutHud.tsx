import { useEffect, useRef, useState } from 'react'
import type { CanvasActivityMove, CanvasNodeWithRecord } from '@shared/contracts'
import type {
  CanvasLayoutMode,
  CanvasLayoutStatusResult,
  CanvasLayoutSummary
} from '@shared/domain/canvas-layout-plan'
import { api } from '../../shared/api'
import { useI18n } from '../../i18n'
import { LayoutIcon, RedoIcon, UndoIcon } from '../../shared/icons'

/**
 * Phase 3 Batch 4 / 5.7.3.3：Canvas 布局 HUD（自动整理 / 恢复自动布局 / 统一 Undo / Redo）。
 *
 * 挂在既有 `.canvas-hud` 胶囊内，沿用同一套按钮与配色语言；所有预览、确认、
 * 撤销、重做状态都留在本组件内，不污染 CanvasPage 的画布状态，也不触发 Stage 重建。
 * 预览与确认分离：先把 planId 与摘要交给用户，确认时才提交同一 planId。
 *
 * Batch 5.7.3.3：Main Registry 是唯一事实来源——Undo / Redo 按钮与快捷键只消费
 * `canvas:layout:status` 返回的 canUndo/undoToken/canRedo/redoToken；
 * 任何操作（Drop / LayoutPlan / Undo / Redo / 冲突）之后都重新查询权威状态，
 * 不根据本地上一次点击自行推导。快捷键：Cmd/Ctrl+Z、Cmd/Ctrl+Shift+Z、Ctrl+Y。
 */

type LayoutPhase =
  | 'idle'
  | 'computing'
  | 'confirming'
  | 'applying'
  | 'undoing'
  | 'redoing'
  | 'success'
  | 'nochange'
  | 'stale'
  | 'error'
  | 'undo-success'
  | 'undo-error'
  | 'redo-success'
  | 'redo-error'

/**
 * Batch 5.7.3.3 Final Gate：单次历史操作（Confirm / Undo / Redo）的锁身份。
 * 独立于 seqRef（状态查询会改变 seqRef，不能代表操作所有权），并携带 Canvas 归属。
 */
type HistoryOperationLock = {
  canvasId: string
  id: number
}

/** 焦点保护：输入控件 / 可编辑内容中不接管 Undo / Redo，保留原生编辑撤销。 */
function isEditableTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  if (!element) return false
  if (element.isContentEditable) return true
  return element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT'
}

export function CanvasLayoutHud(props: {
  canvasId: string
  nodes: CanvasNodeWithRecord[]
  disabled?: boolean
  /** CanvasPage 在 Drop 等画布写操作完成后自增，触发一次 Main 权威历史状态同步。 */
  historyTick?: number
  onRefresh: () => void
  onTransition: (moves: CanvasActivityMove[]) => void
}) {
  const { t } = useI18n()
  const l = t.canvas.layout
  const [menuOpen, setMenuOpen] = useState(false)
  const [mode, setMode] = useState<CanvasLayoutMode>('tidy')
  const [overridePinned, setOverridePinned] = useState(false)
  const [summary, setSummary] = useState<CanvasLayoutSummary | null>(null)
  const [phase, setPhase] = useState<LayoutPhase>('idle')
  const [message, setMessage] = useState<string | null>(null)
  const [undoToken, setUndoToken] = useState<string | null>(null)
  const [canUndo, setCanUndo] = useState(false)
  const [redoToken, setRedoToken] = useState<string | null>(null)
  const [canRedo, setCanRedo] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [pendingPlan, setPendingPlan] = useState(false)
  const [lastChangedCount, setLastChangedCount] = useState(0)
  const [lastUnpinnedCount, setLastUnpinnedCount] = useState(0)
  /** 请求序号：切换画布或重复操作时丢弃迟到响应。 */
  const seqRef = useRef(0)
  /** 上次处理过的 historyTick：首次挂载由 canvasId effect 负责同步，不重复查询。 */
  const tickRef = useRef<number | undefined>(props.historyTick)
  /**
   * 同步操作锁：同一帧内连续触发（双击 / 连按快捷键）时，第二次调用在 React
   * 重新渲染前仍看到旧的闭包状态——用 ref 在首次调用入口立即上锁，保证
   * 每次用户操作最多发送一个 IPC 请求。锁带 Canvas 归属与独立身份：Canvas 切换后
   * 旧锁失去当前 UI 所有权，finally 仅在仍持有同一锁时才释放。
   */
  const opLockRef = useRef<HistoryOperationLock | null>(null)
  const opIdRef = useRef(0)
  /**
   * 当前 busy phase（applying / undoing / redoing）的所有者。historyTick 等状态
   * 查询会推进 seqRef 使旧响应失效，但 phase 只能由所属操作的 finally 兜底清理，
   * 且不得覆盖成功/失败反馈 phase，也不得清理新操作/新画布的 phase。
   */
  const phaseOwnerRef = useRef<HistoryOperationLock | null>(null)

  const acquireOperationLock = (): HistoryOperationLock | null => {
    const current = opLockRef.current
    // 同一 Canvas 已有有效操作在执行：拒绝重复发起。
    if (current && current.canvasId === props.canvasId) return null
    const lock: HistoryOperationLock = { canvasId: props.canvasId, id: ++opIdRef.current }
    opLockRef.current = lock
    return lock
  }

  /** 仅释放本次操作自己的锁与 busy phase；其他操作 / Canvas 持有的状态一律不触碰。 */
  const releaseOperationLock = (lock: HistoryOperationLock): void => {
    if (opLockRef.current === lock) opLockRef.current = null
    if (phaseOwnerRef.current === lock) {
      phaseOwnerRef.current = null
      // 成功/失败路径已写入的 phase 保持不动；仅兜底清理仍挂在 busy 上的旧操作
      //（如 historyTick 使 seq 失配后提前返回、或异常结束时）。
      setPhase((current) =>
        current === 'applying' || current === 'undoing' || current === 'redoing' ? 'idle' : current
      )
    }
  }

  /**
   * 查询 Main 权威历史状态并回填全部字段（canUndo/undoToken/canRedo/redoToken/pendingPlan）。
   * 仅当响应仍属于当前请求序号（同画布 + 无更新操作）时写入；返回 null 表示响应已过期或失败。
   */
  const fetchStatus = async (seq: number): Promise<CanvasLayoutStatusResult | null> => {
    setSyncing(true)
    try {
      const status = await api.canvas.layoutStatus(props.canvasId)
      if (seq !== seqRef.current) return null
      setCanUndo(status.canUndo)
      setUndoToken(status.undoToken)
      setCanRedo(status.canRedo)
      setRedoToken(status.redoToken)
      setPendingPlan(status.pendingPlan)
      return status
    } catch {
      // 状态恢复失败时保持本地现状，不伪造可操作状态。
      return null
    } finally {
      if (seq === seqRef.current) setSyncing(false)
    }
  }

  useEffect(() => {
    const seq = ++seqRef.current
    // Canvas 切换：旧 Canvas 的在途操作失去当前 UI 所有权（不取消 Main 已接受的请求），
    // 新 Canvas 立即可发起自己的历史操作；旧操作 finally 因锁身份不匹配不会再清理新状态。
    opLockRef.current = null
    phaseOwnerRef.current = null
    setMenuOpen(false)
    setSummary(null)
    setPhase('idle')
    setMessage(null)
    setUndoToken(null)
    setCanUndo(false)
    setRedoToken(null)
    setCanRedo(false)
    setSyncing(false)
    setPendingPlan(false)
    setOverridePinned(false)
    void fetchStatus(seq)
    return () => {
      seqRef.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.canvasId])

  // Drop 等画布写操作完成后，重新查询 Main 权威历史状态（不自行推导按钮可用性）。
  useEffect(() => {
    if (tickRef.current === props.historyTick) return
    tickRef.current = props.historyTick
    const seq = ++seqRef.current
    void fetchStatus(seq)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.historyTick])

  const busy =
    phase === 'computing' ||
    phase === 'applying' ||
    phase === 'undoing' ||
    phase === 'redoing'
  const movableCount = props.nodes.filter((node) => !node.isPositionManual).length
  const pinnedCount = props.nodes.length - movableCount
  /** 历史按钮统一禁用条件：loading/同步中/确认弹窗/外部 disabled（含活动拖动）。 */
  const historyDisabled =
    Boolean(props.disabled) || busy || syncing || phase === 'confirming'
  const undoDisabled = historyDisabled || !canUndo || !undoToken
  const redoDisabled = historyDisabled || !canRedo || !redoToken

  const startPreview = async (nextMode: CanvasLayoutMode, nextOverride: boolean): Promise<void> => {
    if (busy || props.disabled) return
    const seq = ++seqRef.current
    setMenuOpen(false)
    setMode(nextMode)
    setOverridePinned(nextOverride)
    setSummary(null)
    setMessage(null)
    setPendingPlan(true)
    setPhase('computing')
    try {
      const result = await api.canvas.layoutPreview({
        canvasId: props.canvasId,
        mode: nextMode,
        overridePinned: nextOverride
      })
      if (seq !== seqRef.current) return
      setSummary(result)
      setCanUndo(result.canUndo)
      setPendingPlan(Boolean(result.planId))
      setPhase('confirming')
    } catch (cause) {
      if (seq !== seqRef.current) return
      setPendingPlan(false)
      setPhase('error')
      setMessage((cause as Error).message)
    }
  }

  const confirm = async (): Promise<void> => {
    const planId = summary?.planId
    if (!planId || phase !== 'confirming' || busy) return
    const lock = acquireOperationLock()
    if (!lock) return
    phaseOwnerRef.current = lock
    const seq = ++seqRef.current
    setPhase('applying')
    setMessage(null)
    try {
      const result = await api.canvas.layoutApply({ canvasId: props.canvasId, planId })
      if (seq !== seqRef.current) return
      // Main Registry 为唯一事实来源：Apply 后重新查询 canUndo/undoToken/canRedo/redoToken。
      const status = await fetchStatus(seq)
      if (seq !== seqRef.current) return
      setSummary(null)
      setPendingPlan(false)
      setLastChangedCount(result.changed)
      setLastUnpinnedCount(result.unpinnedNodeIds.length)
      setPhase(result.applied === 0 ? 'nochange' : 'success')
      if (!status) {
        // 状态未知：禁用全部历史操作，等待下一次权威同步。
        setCanUndo(false)
        setUndoToken(null)
        setCanRedo(false)
        setRedoToken(null)
      }
      if (result.moves.length > 0) props.onTransition(result.moves)
      props.onRefresh()
    } catch (cause) {
      if (seq !== seqRef.current) return
      const reason = (cause as Error).message
      setSummary(null)
      setPendingPlan(false)
      if (reason.includes('STALE_PLAN') || reason.includes('PLAN_EXPIRED')) {
        setPhase('stale')
      } else {
        setPhase('error')
        setMessage(reason)
      }
      void fetchStatus(seq)
    } finally {
      releaseOperationLock(lock)
    }
  }

  const undo = async (): Promise<void> => {
    if (!undoToken || !canUndo || busy || props.disabled || syncing) return
    const lock = acquireOperationLock()
    if (!lock) return
    phaseOwnerRef.current = lock
    const seq = ++seqRef.current
    setPhase('undoing')
    setMessage(null)
    try {
      await api.canvas.layoutUndo({ canvasId: props.canvasId, undoToken })
      if (seq !== seqRef.current) return
      // 成功响应后不自行翻转本地状态：以 Main 最新状态为准（Undo→Redo 槽切换、新 Token）。
      const status = await fetchStatus(seq)
      if (seq !== seqRef.current) return
      if (!status) {
        setCanUndo(false)
        setUndoToken(null)
        setCanRedo(false)
        setRedoToken(null)
      }
      setPhase('undo-success')
      props.onRefresh()
    } catch (cause) {
      if (seq !== seqRef.current) return
      // STALE_UNDO / 节点缺失 / 指纹冲突：旧 Token 作废，权威同步 + 受保护重载画布数据。
      setUndoToken(null)
      setCanUndo(false)
      setPhase('undo-error')
      setMessage((cause as Error).message)
      void fetchStatus(seq)
      props.onRefresh()
    } finally {
      releaseOperationLock(lock)
    }
  }

  const redo = async (): Promise<void> => {
    if (!redoToken || !canRedo || busy || props.disabled || syncing) return
    const lock = acquireOperationLock()
    if (!lock) return
    phaseOwnerRef.current = lock
    const seq = ++seqRef.current
    setPhase('redoing')
    setMessage(null)
    try {
      const result = await api.canvas.layoutRedo({ canvasId: props.canvasId, redoToken })
      if (seq !== seqRef.current) return
      if (result.status !== 'applied') {
        // stale_redo / node_missing：旧 Redo Token 不可重用；权威同步 + 受保护重载。
        setRedoToken(null)
        setCanRedo(false)
        setPhase('redo-error')
        setMessage(result.status)
        void fetchStatus(seq)
        props.onRefresh()
        return
      }
      // 成功：以 Main 最新状态为准（Redo→Undo 槽切换、新签发的 undoToken）。
      const status = await fetchStatus(seq)
      if (seq !== seqRef.current) return
      if (!status) {
        setCanUndo(false)
        setUndoToken(null)
        setCanRedo(false)
        setRedoToken(null)
      }
      setPhase('redo-success')
      props.onRefresh()
    } catch (cause) {
      if (seq !== seqRef.current) return
      setRedoToken(null)
      setCanRedo(false)
      setPhase('redo-error')
      setMessage((cause as Error).message)
      void fetchStatus(seq)
      props.onRefresh()
    } finally {
      releaseOperationLock(lock)
    }
  }

  const cancel = async (): Promise<void> => {
    const planId = summary?.planId
    const seq = ++seqRef.current
    setSummary(null)
    setPendingPlan(false)
    setPhase('idle')
    setMessage(null)
    if (!planId) return
    try {
      // 同步清除主进程待确认计划，旧 planId 立即无法提交；不影响已有 Undo / Redo。
      await api.canvas.layoutCancel({ canvasId: props.canvasId, planId })
      if (seq !== seqRef.current) return
      await fetchStatus(seq)
    } catch {
      // 主进程仍受 120s TTL 与单画布单槽替换约束。
    }
  }

  // ---------------------------------------------------------------------------
  // 键盘快捷键（Batch 5.7.3.3）：Cmd/Ctrl+Z 撤销；Cmd/Ctrl+Shift+Z 或 Ctrl+Y 重做。
  // 只注册一次全局监听（HUD 随画布活跃期挂载）；经 ref 读取最新状态，避免重复注册。
  // ---------------------------------------------------------------------------
  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => {})
  keyHandlerRef.current = (event: KeyboardEvent) => {
    // 事件已被其他编辑器 / 对话框消费（defaultPrevented）：不重复处理、不 preventDefault。
    if (event.defaultPrevented) return
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return
    const key = event.key.toLowerCase()
    const isUndo = key === 'z' && !event.shiftKey
    const isRedo = (key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)
    if (!isUndo && !isRedo) return
    // 焦点保护：输入框 / contentEditable / 输入法组合期间一律不接管。
    if (isEditableTarget(event.target)) return
    if (event.isComposing || event.keyCode === 229) return
    // 按住快捷键的重复事件不重复提交。
    if (event.repeat) return
    if (phase === 'confirming') return
    if (isUndo) {
      if (undoDisabled) return
      event.preventDefault()
      void undo()
    } else {
      if (redoDisabled) return
      event.preventDefault()
      void redo()
    }
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => keyHandlerRef.current(event)
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const showToast = phase !== 'idle' && phase !== 'confirming'
  const toastText = (() => {
    switch (phase) {
      case 'computing':
        return l.computing
      case 'applying':
      case 'undoing':
      case 'redoing':
        return l.computing
      case 'nochange':
        return l.noChange
      case 'stale':
        return l.stale
      case 'success':
        return lastUnpinnedCount > 0
          ? l.successUnpin(lastChangedCount, lastUnpinnedCount)
          : l.success(lastChangedCount)
      case 'undo-success':
        return l.undoSuccess
      case 'undo-error':
        return l.undoFailed
      case 'redo-success':
        return l.redoSuccess
      case 'redo-error':
        return l.redoFailed
      case 'error':
        return message ? l.failed(message) : l.failed('')
      default:
        return null
    }
  })()

  const affectedUnpinCount = overridePinned
    ? (summary?.unpinnedNodeIds.length ?? 0)
    : (summary?.skippedPinned ?? 0)

  return (
    <>
      <span className="canvas-hud__divider" />
      <div className="canvas-hud__layout">
        <div className="canvas-hud__history" role="group" aria-label={l.historyLabel}>
          <button
            type="button"
            className="canvas-hud__icon"
            aria-label={l.undo}
            title={l.undoTitle}
            disabled={undoDisabled}
            onClick={() => void undo()}
          >
            <UndoIcon size={15} />
          </button>
          <button
            type="button"
            className="canvas-hud__icon"
            aria-label={l.redo}
            title={l.redoTitle}
            disabled={redoDisabled}
            onClick={() => void redo()}
          >
            <RedoIcon size={15} />
          </button>
        </div>
        <button
          type="button"
          className="canvas-hud__action"
          aria-label={l.menuLabel}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={props.disabled || busy}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <LayoutIcon size={15} />
          {l.tidy}
        </button>
        {menuOpen && (
          <div className="canvas-hud__menu" role="menu" aria-label={l.menuLabel}>
            <div className="canvas-hud__menu-status">{l.status(movableCount, pinnedCount)}</div>
            <button
              type="button"
              role="menuitem"
              disabled={props.disabled || busy || movableCount === 0}
              onClick={() => void startPreview('tidy', false)}
            >
              {l.tidy}
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={props.disabled || busy || props.nodes.length === 0}
              onClick={() => void startPreview('restore', false)}
            >
              {l.restore}
            </button>
            {canUndo && undoToken && (
              <button
                type="button"
                role="menuitem"
                disabled={props.disabled || busy || syncing}
                onClick={() => void undo()}
              >
                {l.undoLast}
              </button>
            )}
          </div>
        )}
      </div>

      {phase === 'confirming' && summary && (
        <div className="dialog-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) void cancel()
        }}>
          <div
            className="dialog dialog--confirm canvas-layout-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-label={mode === 'tidy' ? l.confirmTidy : l.confirmRestore}
          >
            <div className="dialog__head">
              <h2 className="dialog__title">{mode === 'tidy' ? l.confirmTidy : l.confirmRestore}</h2>
            </div>
            <div className="dialog__body">
              <p className="dialog__note">{l.plannedCount(summary.changedCount)}</p>
              <p className="dialog__note">{l.skippedPinned(summary.skippedPinned)}</p>
              <p className="dialog__note">{l.unchangedCount(summary.unchangedCount)}</p>
              {mode === 'restore' && (
                <label className="canvas-layout-dialog__option">
                  <input
                    type="checkbox"
                    checked={overridePinned}
                    disabled={
                      busy ||
                      (overridePinned
                        ? summary.unpinnedNodeIds.length === 0
                        : summary.skippedPinned === 0)
                    }
                    onChange={(event) => void startPreview('restore', event.target.checked)}
                  />
                  <span>
                    {l.unpinOption}
                    {affectedUnpinCount > 0 && (
                      <span className="canvas-layout-dialog__hint">{l.unpinHint(affectedUnpinCount)}</span>
                    )}
                  </span>
                </label>
              )}
              <p className="dialog__note">{overridePinned ? l.unpinHint(affectedUnpinCount) : l.keepPinnedNote}</p>
              <p className="dialog__note">{l.protectedNote}</p>
              <p className="dialog__note">{l.undoAvailable}</p>
              {summary.layoutError && (
                <p className="dialog__note canvas-layout-dialog__error">{summary.layoutError}</p>
              )}
            </div>
            <div className="dialog__foot">
              <button type="button" className="button" onClick={() => void cancel()}>
                {l.cancel}
              </button>
              <button
                type="button"
                className="button button--primary"
                disabled={busy || !summary.planId || Boolean(summary.layoutError)}
                onClick={() => void confirm()}
              >
                {l.confirm}
              </button>
            </div>
          </div>
        </div>
      )}

      {showToast && toastText && (
        <div className="canvas-layout-toast" role="status" aria-live="polite">
          <span>{toastText}</span>
          {phase === 'success' && canUndo && undoToken && (
            <button
              type="button"
              className="button button--ghost"
              disabled={busy || syncing}
              onClick={() => void undo()}
            >
              {l.undoLast}
            </button>
          )}
          {phase === 'stale' && (
            <button
              type="button"
              className="button button--ghost"
              onClick={() => void startPreview(mode, overridePinned)}
            >
              {l.regenerate}
            </button>
          )}
          <button type="button" className="button button--ghost" aria-label={l.dismiss} onClick={() => void cancel()}>
            ✕
          </button>
        </div>
      )}
    </>
  )
}
