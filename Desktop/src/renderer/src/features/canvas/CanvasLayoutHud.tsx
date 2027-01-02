import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { CanvasActivityMove, CanvasNodeWithRecord } from '@shared/contracts'
import type { CanvasOperationCoordinator, CanvasOperationLease } from './canvas-operation-coordinator'
import { createStatusRefreshRequest } from './journey-unpin-handlers'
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
 * Batch 6.3.3.2：单次历史操作（Confirm / Undo / Redo）的互斥迁移到共享
 * CanvasOperationCoordinator——HUD 不再维护私有 opLockRef / opIdRef，每次操作
 * 开始前 `tryAcquire(canvasId, kind)` 获取 lease（kind = layout-confirm /
 * layout-undo / layout-redo），finally 按对象身份 `release(lease)`。
 * Coordinator 的 lease 自带 canvasId / id / kind 身份；跨 Canvas 由
 * Coordinator 按 canvasId 隔离，Canvas 切换不清除其他 Canvas 的 lease。
 * phaseOwnerRef 继续持有「当前 busy phase 的所有者」（现为 lease 对象），
 * seqRef 继续负责异步请求新旧判断——二者职责不变。
 */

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
  /**
   * Batch 6.3.3.2：CanvasPage 持有并传入的共享操作协调器（后续 Inspector
   * Journey Unpin 复用同一实例）。HUD 不自行创建第二个 Coordinator。
   */
  operationCoordinator: CanvasOperationCoordinator
  /**
   * Batch 6.3.3.3：注册 HUD 权威 History 刷新屏障（Journey Unpin Handler 在
   * 释放 Lease 前等待它完成）。注册方返回按函数身份保护的注销闭包——旧 HUD
   * 的 cleanup 绝不误删新 HUD 的注册（G4）。未传时 HUD 不注册，CanvasPage
   * 的屏障请求立即 false（HUD 未挂载场景 fail-closed 于「无 HUD」语义）。
   */
  onRegisterHistoryRefresh?: (
    refresh: (canvasId: string) => Promise<boolean>
  ) => (() => void) | void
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
   * Batch 6.3.3.2：本组件自己持有的操作 lease（对应 Coordinator 中的 lease 对象）。
   * 同一帧内连续触发（双击 / 连按快捷键）时，第二次调用在 React 重新渲染前仍看到
   * 旧的闭包状态——但 Coordinator.tryAcquire 在首次调用入口立即上锁并返回 null，
   * 保证每次用户操作最多发送一个 IPC 请求。lease 带 Coordinator 签发的
   * canvasId / id / kind 身份：Canvas 切换后旧操作持有的仍是旧 Canvas 的 lease，
   * finally 按对象身份释放，不会触碰其他 Canvas / 其他组件的 lease。
   */
  const operationLeaseRef = useRef<CanvasOperationLease | null>(null)
  /**
   * 当前 busy phase（applying / undoing / redoing）的所有者。historyTick 等状态
   * 查询会推进 seqRef 使旧响应失效，但 phase 只能由所属操作的 finally 兜底清理，
   * 且不得覆盖成功/失败反馈 phase，也不得清理新操作/新画布的 phase。
   */
  const phaseOwnerRef = useRef<CanvasOperationLease | null>(null)

  /**
   * 订阅当前 Canvas 的 lease 变化（Batch 6.3.3.2）：Coordinator.subscribe 是实例
   * 方法，这里用 useCallback 绑定后再交给 useSyncExternalStore，避免每次 render
   * 创建新订阅；getSnapshot 绑定当前 canvasId，Canvas 切换时重新观察新 Canvas。
   * 订阅回调只做「触发 React 更新」这一件事——Coordinator 已有同步通知重入守卫，
   * 但 HUD 不依赖守卫驱动业务，通知回调内绝不 tryAcquire / release。
   */
  const subscribeOperationLease = useCallback(
    (listener: () => void) => props.operationCoordinator.subscribe(listener),
    [props.operationCoordinator]
  )
  const getOperationLeaseSnapshot = useCallback(
    () => props.operationCoordinator.snapshot(props.canvasId),
    [props.operationCoordinator, props.canvasId]
  )
  const activeOperationLease = useSyncExternalStore(subscribeOperationLease, getOperationLeaseSnapshot)
  /**
   * 外部组件（后续 Inspector Journey Unpin 等）持有当前 Canvas 的 lease：
   * 作为额外的禁用条件加入历史按钮 / 快捷键 / 预览入口。本组件自己在途操作
   * 持有的 lease（activeOperationLease === operationLeaseRef.current）不算外部，
   * 不会因自身订阅更新而意外中止正在执行的操作。
   */
  const externalLeaseBusy =
    activeOperationLease !== null && activeOperationLease !== operationLeaseRef.current

  /** 仅释放本次操作自己的 lease 与 busy phase；其他操作 / Canvas 持有的状态一律不触碰。 */
  const releaseOperationLock = (lease: CanvasOperationLease): void => {
    props.operationCoordinator.release(lease)
    if (operationLeaseRef.current === lease) operationLeaseRef.current = null
    if (phaseOwnerRef.current === lease) {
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
    // Batch 6.3.3.2：只清本组件的 lease/phase 引用，**绝不清除 Coordinator 中旧
    // Canvas 的 lease**——旧操作的 finally 会按对象身份释放它自己那份 lease。
    operationLeaseRef.current = null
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

  /**
   * Batch 6.3.3.3：注册 History 刷新屏障（任务书 §八）。refresh 复用本组件的
   * seqRef 与 fetchStatus：屏障只等待只读 layoutStatus 查询（D5，不等待任何
   * lease，不会死锁）；Canvas 不匹配立即 false；被更高序列取代返回 false 且
   * 不 fail-closed（更新请求接管状态）；查询失败 fail-closed 清空 Token（D4）。
   * canvasId / 注册回调变化时重新注册；G4 注销经 CanvasPage 的身份保护闭包。
   */
  useEffect(() => {
    const register = props.onRegisterHistoryRefresh
    if (!register) return
    const refresh = createStatusRefreshRequest({
      getCanvasId: () => props.canvasId,
      nextSeq: () => ++seqRef.current,
      isCurrentSeq: (seq) => seq === seqRef.current,
      fetchStatus,
      failClosed: () => {
        setCanUndo(false)
        setUndoToken(null)
        setCanRedo(false)
        setRedoToken(null)
      }
    })
    const unregister = register(refresh)
    return () => {
      if (typeof unregister === 'function') unregister()
    }
    // fetchStatus 为每渲染重建的普通函数，不进入依赖（与既有 effect 同约定；
    // canvasId 变化时本 effect 重跑并以新代次重新注册，闭包一致）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.canvasId, props.onRegisterHistoryRefresh])

  const busy =
    phase === 'computing' ||
    phase === 'applying' ||
    phase === 'undoing' ||
    phase === 'redoing'
  const movableCount = props.nodes.filter((node) => !node.isPositionManual).length
  const pinnedCount = props.nodes.length - movableCount
  /**
   * 历史按钮统一禁用条件：loading/同步中/确认弹窗/外部 disabled（含活动拖动），
   * Batch 6.3.3.2 新增：外部组件持有当前 Canvas 的 lease 时同样禁用（不替代、
   * 不减少任何既有条件）。
   */
  const historyDisabled =
    Boolean(props.disabled) || busy || syncing || phase === 'confirming' || externalLeaseBusy
  const undoDisabled = historyDisabled || !canUndo || !undoToken
  const redoDisabled = historyDisabled || !canRedo || !redoToken

  const startPreview = async (nextMode: CanvasLayoutMode, nextOverride: boolean): Promise<void> => {
    if (busy || props.disabled || externalLeaseBusy) return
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
    // Batch 6.3.3.2：先获取 lease（layout-confirm）再发 IPC；获取失败说明本 Canvas
    // 已有其他操作在途，不执行 IPC、不改 Token、不覆盖 phase。
    const lease = props.operationCoordinator.tryAcquire(props.canvasId, 'layout-confirm')
    if (!lease) return
    operationLeaseRef.current = lease
    phaseOwnerRef.current = lease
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
      releaseOperationLock(lease)
    }
  }

  const undo = async (): Promise<void> => {
    if (!undoToken || !canUndo || busy || props.disabled || syncing || externalLeaseBusy) return
    // Batch 6.3.3.2：先获取 lease（layout-undo）再发 IPC；快捷键与按钮共用此入口。
    const lease = props.operationCoordinator.tryAcquire(props.canvasId, 'layout-undo')
    if (!lease) return
    operationLeaseRef.current = lease
    phaseOwnerRef.current = lease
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
      releaseOperationLock(lease)
    }
  }

  const redo = async (): Promise<void> => {
    if (!redoToken || !canRedo || busy || props.disabled || syncing || externalLeaseBusy) return
    // Batch 6.3.3.2：先获取 lease（layout-redo）再发 IPC；stale_redo / node_missing
    // 语义与 Token 清理保持不变。
    const lease = props.operationCoordinator.tryAcquire(props.canvasId, 'layout-redo')
    if (!lease) return
    operationLeaseRef.current = lease
    phaseOwnerRef.current = lease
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
      releaseOperationLock(lease)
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
          disabled={props.disabled || busy || externalLeaseBusy}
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
              disabled={props.disabled || busy || externalLeaseBusy || movableCount === 0}
              onClick={() => void startPreview('tidy', false)}
            >
              {l.tidy}
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={props.disabled || busy || externalLeaseBusy || props.nodes.length === 0}
              onClick={() => void startPreview('restore', false)}
            >
              {l.restore}
            </button>
            {canUndo && undoToken && (
              <button
                type="button"
                role="menuitem"
                disabled={props.disabled || busy || externalLeaseBusy || syncing}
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
                disabled={busy || externalLeaseBusy || !summary.planId || Boolean(summary.layoutError)}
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
              disabled={busy || externalLeaseBusy || syncing}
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
