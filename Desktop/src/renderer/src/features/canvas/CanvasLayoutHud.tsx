import { useEffect, useRef, useState } from 'react'
import type { CanvasActivityMove, CanvasNodeWithRecord } from '@shared/contracts'
import type { CanvasLayoutMode, CanvasLayoutSummary } from '@shared/domain/canvas-layout-plan'
import { api } from '../../shared/api'
import { useI18n } from '../../i18n'
import { LayoutIcon } from '../../shared/icons'

/**
 * Phase 3 Batch 4：Canvas 布局 HUD（自动整理 / 恢复自动布局 / 一步撤销）。
 *
 * 挂在既有 `.canvas-hud` 胶囊内，沿用同一套按钮与配色语言；所有预览、确认、
 * 撤销状态都留在本组件内，不污染 CanvasPage 的画布状态，也不触发 Stage 重建。
 * 预览与确认分离：先把 planId 与摘要交给用户，确认时才提交同一 planId。
 */

type LayoutPhase =
  | 'idle'
  | 'computing'
  | 'confirming'
  | 'applying'
  | 'undoing'
  | 'success'
  | 'nochange'
  | 'stale'
  | 'error'
  | 'undo-success'
  | 'undo-error'

export function CanvasLayoutHud(props: {
  canvasId: string
  nodes: CanvasNodeWithRecord[]
  disabled?: boolean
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
  const [pendingPlan, setPendingPlan] = useState(false)
  const [lastChangedCount, setLastChangedCount] = useState(0)
  const [lastUnpinnedCount, setLastUnpinnedCount] = useState(0)
  /** 请求序号：切换画布或重复操作时丢弃迟到响应。 */
  const seqRef = useRef(0)

  const syncStatus = async (seq: number): Promise<void> => {
    try {
      const status = await api.canvas.layoutStatus(props.canvasId)
      if (seq !== seqRef.current) return
      setCanUndo(status.canUndo)
      setUndoToken(status.undoToken)
      setPendingPlan(status.pendingPlan)
    } catch {
      // 状态恢复失败时保持本地现状，不伪造可撤销状态。
    }
  }

  useEffect(() => {
    const seq = ++seqRef.current
    setMenuOpen(false)
    setSummary(null)
    setPhase('idle')
    setMessage(null)
    setUndoToken(null)
    setCanUndo(false)
    setPendingPlan(false)
    setOverridePinned(false)
    void syncStatus(seq)
    return () => {
      seqRef.current += 1
    }
  }, [props.canvasId])

  const busy = phase === 'computing' || phase === 'applying' || phase === 'undoing'
  const movableCount = props.nodes.filter((node) => !node.isPositionManual).length
  const pinnedCount = props.nodes.length - movableCount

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
    const seq = ++seqRef.current
    setPhase('applying')
    setMessage(null)
    try {
      const result = await api.canvas.layoutApply({ canvasId: props.canvasId, planId })
      if (seq !== seqRef.current) return
      setSummary(null)
      setPendingPlan(false)
      setUndoToken(result.undoToken)
      setCanUndo(result.canUndo)
      setLastChangedCount(result.changed)
      setLastUnpinnedCount(result.unpinnedNodeIds.length)
      setPhase(result.applied === 0 ? 'nochange' : 'success')
      // 无变化计划保留此前 Undo 记录；若主进程状态与返回不一致，以状态查询为准。
      if (result.canUndo && !result.undoToken) void syncStatus(seq)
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
    }
  }

  const undo = async (): Promise<void> => {
    if (!undoToken || !canUndo || busy) return
    const seq = ++seqRef.current
    setPhase('undoing')
    setMessage(null)
    try {
      const result = await api.canvas.layoutUndo({ canvasId: props.canvasId, undoToken })
      if (seq !== seqRef.current) return
      setUndoToken(null)
      setCanUndo(result.canUndo)
      setPhase('undo-success')
      props.onRefresh()
    } catch (cause) {
      if (seq !== seqRef.current) return
      setUndoToken(null)
      setCanUndo(false)
      setPhase('undo-error')
      setMessage((cause as Error).message)
      void syncStatus(seq)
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
      // 同步清除主进程待确认计划，旧 planId 立即无法提交；不影响已有 Undo。
      const status = await api.canvas.layoutCancel({ canvasId: props.canvasId, planId })
      if (seq !== seqRef.current) return
      setCanUndo(status.canUndo)
      setUndoToken(status.undoToken)
    } catch {
      // 主进程仍受 120s TTL 与单画布单槽替换约束。
    }
  }

  const showToast = phase !== 'idle' && phase !== 'confirming'
  const toastText = (() => {
    switch (phase) {
      case 'computing':
        return l.computing
      case 'applying':
      case 'undoing':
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
                disabled={props.disabled || busy}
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
            <button type="button" className="button button--ghost" disabled={busy} onClick={() => void undo()}>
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
